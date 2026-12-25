/** node-postgres transport for the PostgreSQL store's SqlClient port. */
import { Pool, type PoolClient } from "pg";
import type { SqlClient, SqlQueryable } from "./contracts.js";

/** Time bounds for one pool. All values are milliseconds and positive safe integers. */
export interface PgSqlClientOptions {
  /**
   * Longest a transaction may hold its connection, from checkout to COMMIT or
   * ROLLBACK, lock waits included. On expiry the socket is destroyed: no COMMIT
   * is sent afterwards, the connection never returns to the pool, and the
   * transaction rejects. Default 60000.
   */
  readonly leaseTimeoutMs?: number;
  /**
   * Sent to the server as `idle_in_transaction_session_timeout`: the server ends
   * a session that holds an open transaction and receives nothing for this long,
   * which releases its locks even when the client's network has gone silent.
   * A value already set in the connection string takes precedence. Default 30000.
   */
  readonly idleInTransactionTimeoutMs?: number;
  /** Longest wait to open a connection or obtain one from a full pool. Default 30000. */
  readonly connectionTimeoutMs?: number;
}

function bound(name: string, value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${name} must be a positive safe integer`);
  return value;
}

/**
 * The host supplies the connection string and owns this pool. Pass the client to
 * openPostgresStore with ownsClient: true, or call close() when finished.
 * SQLSTATE errors pass through unchanged for the store's retry policy.
 */
export function createPgSqlClient(connectionString: string,
  options: PgSqlClientOptions = {}): SqlClient & { close(): Promise<void> } {
  const leaseTimeoutMs = bound("leaseTimeoutMs", options.leaseTimeoutMs, 60_000);
  const idleInTransactionTimeoutMs = bound("idleInTransactionTimeoutMs", options.idleInTransactionTimeoutMs, 30_000);
  const connectionTimeoutMillis = bound("connectionTimeoutMs", options.connectionTimeoutMs, 30_000);
  const pool = new Pool({
    connectionString,
    connectionTimeoutMillis,
    idle_in_transaction_session_timeout: idleInTransactionTimeoutMs,
  });
  let closing: Promise<void> | undefined;
  const assertOpen = (): void => {
    if (closing !== undefined) throw new Error("the SQL client is closed");
  };

  // pg-pool removes a broken idle connection before emitting this event. There
  // is no caller to reject; the next checkout obtains a fresh connection. Do not
  // let EventEmitter turn an idle disconnect into an uncaught process error.
  pool.on("error", () => {});

  function queryable(connection: Pool | PoolClient, check: () => void,
    lost: () => unknown = () => undefined): SqlQueryable {
    return {
      async query<R = Record<string, unknown>>(sql: string, params: unknown[] = []) {
        check();
        try {
          const result = await connection.query(sql, params);
          return { rows: result.rows as R[] };
        } catch (error) {
          // Once the server has ended a leased connection, pg rejects each later
          // statement with a message only. Report the server's own error instead,
          // so the store still receives the SQLSTATE.
          const cause = lost();
          const coded = (error as { code?: unknown } | null | undefined)?.code !== undefined;
          throw cause === undefined || coded ? error : cause;
        }
      },
    };
  }

  return {
    ...queryable(pool, assertOpen),
    async transaction<T>(fn: (tx: SqlQueryable) => Promise<T>): Promise<T> {
      assertOpen();
      // Pool.query must never be used for transaction statements: every one,
      // including COMMIT and ROLLBACK, goes through this checked-out connection.
      const connection = await pool.connect();
      let active = true;
      let discard = false;
      let lost: unknown;
      // pg-pool takes its own listener off a connection it hands out. With none
      // here, a backend that ends during the lease (shutdown, termination, a
      // session timeout) emits an unhandled 'error' and Node exits. The socket
      // is dead, so the connection is destroyed at release, never reused.
      const onError = (error: unknown): void => {
        discard = true;
        lost ??= error;
      };
      connection.on("error", onError);
      // A connection can go silent without an error (no FIN or RST reaches us):
      // then no statement settles and the lease would be held forever. On expiry,
      // destroy the socket so every pending statement rejects at once and nothing,
      // COMMIT included, can be sent after the deadline. The server side is bounded
      // by idle_in_transaction_session_timeout, which releases the writer lock.
      let expired = false;
      const deadline = setTimeout(() => {
        expired = true;
        discard = true;
        lost ??= new Error("the SQL transaction exceeded its lease deadline");
        (connection as unknown as { connection?: { stream?: { destroy(): void } } }).connection?.stream?.destroy();
      }, leaseTimeoutMs);
      try {
        await connection.query("BEGIN");
        const result = await fn(queryable(connection, () => {
          if (!active) throw new Error("the SQL transaction has ended");
          if (expired) throw lost;
        }, () => lost));
        active = false;
        if (lost !== undefined) throw lost;
        await connection.query("COMMIT");
        // A COMMIT that settled after the deadline fired may not be trusted.
        if (expired) throw lost;
        return result;
      } catch (error) {
        active = false;
        // Decide by the state when the failure happened; a deadline that fires
        // during ROLLBACK only discards the connection, never replaces the error.
        const timedOut = expired;
        if (!timedOut) {
          try {
            await connection.query("ROLLBACK");
          } catch {
            // A connection whose rollback failed cannot safely reenter the pool.
            discard = true;
          }
        }
        // Keep the original error (and code), even if rollback also failed.
        throw timedOut ? lost : error;
      } finally {
        clearTimeout(deadline);
        active = false;
        // The pool attaches its idle listener again inside release().
        connection.removeListener("error", onError);
        connection.release(discard);
      }
    },
    close() {
      // pg rejects a second end(); share the first completion instead.
      return closing ??= pool.end();
    },
  };
}
