/**
 * PostgreSQL backend of the private intake state (../intake-state.ts).
 *
 * The rows live in their own tables, created by the private migration track in
 * migrations.ts the first time a writer transaction touches intake state. Every
 * statement runs on the session of the caller's transaction, after the writer
 * lock, so it commits or rolls back with the caller's other writes. No statement
 * of the public store reads these tables.
 */
import type { Migration } from "../contracts.js";
import { PersistenceError } from "../contracts.js";
import { bindIntakeState, type IntakeBackend, type IntakeRows } from "../intake-state.js";
import { applyPrivateSchema, PRIVATE_MIGRATIONS, privateSchemaState } from "./migrations.js";
import { integrity, type Session } from "./sql.js";

type Run = <T>(body: (session: Session) => Promise<T>) => Promise<T>;

const one = async (session: Session, sql: string, params: unknown[]): Promise<string | null> => {
  const [row] = await session.query<{ value: string | null }>(sql, params);
  return row === undefined ? null : row.value;
};

/** Ids and path keys are ASCII, so the "C" collation orders them as the memory store does. */
function rowsOf(session: Session): IntakeRows {
  return {
    claim: (operationRef) =>
      one(session, "SELECT canonical AS value FROM tessera_intake_claims WHERE operation_ref = $1", [operationRef]),
    async putClaim(operationRef, requestDigest, text) {
      await session.query(`INSERT INTO tessera_intake_claims (operation_ref, request_digest, canonical) VALUES ($1, $2, $3)
ON CONFLICT (operation_ref) DO UPDATE SET request_digest = EXCLUDED.request_digest, canonical = EXCLUDED.canonical`,
      [operationRef, requestDigest, text]);
    },
    file: (kind, operationRef, pathKey) => one(session,
      "SELECT canonical AS value FROM tessera_intake_files WHERE kind = $1 AND operation_ref = $2 AND path_key = $3",
      [kind, operationRef, pathKey]),
    async putFile(kind, operationRef, pathKey, text) {
      await session.query(`INSERT INTO tessera_intake_files (kind, operation_ref, path_key, canonical) VALUES ($1, $2, $3, $4)
ON CONFLICT (kind, operation_ref, path_key) DO UPDATE SET canonical = EXCLUDED.canonical`,
      [kind, operationRef, pathKey, text]);
    },
    async countFiles(kind, operationRef) {
      const [row] = await session.query<{ files: unknown }>(
        "SELECT count(*) AS files FROM tessera_intake_files WHERE kind = $1 AND operation_ref = $2", [kind, operationRef]);
      const files = Number(row.files);
      if (!Number.isSafeInteger(files) || files < 0) throw integrity("the database returned a count that is not an integer");
      return files;
    },
    async listFiles(kind, operationRef, limit) {
      return (await session.query<{ canonical: string }>(`SELECT canonical FROM tessera_intake_files
WHERE kind = $1 AND operation_ref = $2 ORDER BY path_key COLLATE "C" LIMIT $3`, [kind, operationRef, limit]))
        .map((row) => row.canonical);
    },
    async clearFiles(operationRef) {
      await session.query("DELETE FROM tessera_intake_files WHERE operation_ref = $1", [operationRef]);
    },
    sealDigest: (sealId) => one(session, "SELECT digest AS value FROM tessera_intake_sealed WHERE seal_id = $1", [sealId]),
    async putSeal(sealId, releaseMs, digest, text) {
      await session.query("INSERT INTO tessera_intake_sealed (seal_id, release_ms, digest, canonical) VALUES ($1, $2, $3, $4)",
        [sealId, releaseMs, digest, text]);
    },
    // The writer lock is held, so nothing changes between the two statements.
    async takeDue(nowMs, limit, sealId) {
      const due = await session.query<{ seal_id: string; canonical: string }>(`SELECT seal_id, canonical FROM tessera_intake_sealed
WHERE canonical IS NOT NULL AND release_ms <= $1 AND ($2::text IS NULL OR seal_id = $2::text)
ORDER BY release_ms, seal_id COLLATE "C" LIMIT $3`, [nowMs, sealId, limit]);
      if (due.length === 0) return [];
      await session.query(`UPDATE tessera_intake_sealed SET canonical = NULL
WHERE seal_id IN (SELECT value FROM json_array_elements_text($1::text::json))`, [JSON.stringify(due.map((row) => row.seal_id))]);
      return due.map((row) => row.canonical);
    },
  };
}

const refused = (): PersistenceError =>
  new PersistenceError("invalid-request", "intake state can only be changed or unsealed in a writer transaction");

/** What a snapshot sees before the private tables exist: nothing, and nothing to write to. */
const ABSENT: IntakeRows = {
  claim: async () => null,
  putClaim: async () => { throw refused(); },
  file: async () => null,
  putFile: async () => { throw refused(); },
  countFiles: async () => 0,
  listFiles: async () => [],
  clearFiles: async () => { throw refused(); },
  sealDigest: async () => { throw refused(); },
  putSeal: async () => { throw refused(); },
  takeDue: async () => { throw refused(); },
};

export interface PostgresIntakeState {
  /** Binds a handle of one transaction; `run` executes a body on that transaction's session. */
  bind<H extends object>(handle: H, run: Run, writable: boolean): H;
}

/**
 * One per open store. With `migrate` true the private tables are created inside the
 * first writer transaction that uses intake state, and with it rolled back if that
 * transaction fails; with `migrate` false such a transaction is refused instead.
 * A read snapshot never writes: without the tables it sees empty state.
 */
export function createPostgresIntakeState(
  migrate: boolean, migrations: readonly Migration[] = PRIVATE_MIGRATIONS,
): PostgresIntakeState {
  /** A committed transaction was seen with every private migration applied; tables are never dropped. */
  let ready = false;
  return {
    bind(handle, run, writable) {
      let rows: IntakeRows | undefined;
      const prepare = async (session: Session): Promise<IntakeRows> => {
        if (!ready) {
          const state = await privateSchemaState(session, migrations);
          if (state.pending === undefined) {
            ready = true;
          } else if (!writable) {
            // Nothing applied in this snapshot: nothing was ever stored as far as it can see. That includes a
            // snapshot older than the commit that created the tables, which sees the table but none of its rows.
            if (state.pending !== migrations[0]) {
              throw integrity(`private migration ${state.pending.version} has not been applied`);
            }
            return ABSENT;
          } else if (!migrate) {
            throw integrity(`private migration ${state.pending.version} has not been applied`);
          } else {
            await applyPrivateSchema(session, migrations);
          }
        }
        return rowsOf(session);
      };
      const backend: IntakeBackend = {
        writable,
        exec: (fn) => run(async (session) => fn(rows ??= await prepare(session))),
      };
      return bindIntakeState(handle, backend);
    },
  };
}

