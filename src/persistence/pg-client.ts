/** node-postgres transport for the PostgreSQL store's SqlClient port. */
import { Pool, type PoolClient } from "pg";
import type { SqlClient, SqlQueryable } from "./contracts.js";

/**
 * The host supplies the connection string and owns this pool. Pass the client to
 * openPostgresStore with ownsClient: true, or call close() when finished.
 * SQLSTATE errors pass through unchanged for the store's retry policy.
 */
export function createPgSqlClient(connectionString: string): SqlClient & { close(): Promise<void> } {
  const pool = new Pool({ connectionString });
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
      try {
        await connection.query("BEGIN");
        const result = await fn(queryable(connection, () => {
          if (!active) throw new Error("the SQL transaction has ended");
        }, () => lost));
        active = false;
        await connection.query("COMMIT");
        return result;
      } catch (error) {
        active = false;
        try {
          await connection.query("ROLLBACK");
        } catch {
          // A connection whose rollback failed cannot safely reenter the pool.
          discard = true;
        }
        // Keep the original error (and code), even if rollback also failed.
        throw error;
      } finally {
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
