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

  function queryable(connection: Pool | PoolClient, check: () => void): SqlQueryable {
    return {
      async query<R = Record<string, unknown>>(sql: string, params: unknown[] = []) {
        check();
        const result = await connection.query(sql, params);
        return { rows: result.rows as R[] };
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
      try {
        await connection.query("BEGIN");
        const result = await fn(queryable(connection, () => {
          if (!active) throw new Error("the SQL transaction has ended");
        }));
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
        connection.release(discard);
      }
    },
    close() {
      // pg rejects a second end(); share the first completion instead.
      return closing ??= pool.end();
    },
  };
}
