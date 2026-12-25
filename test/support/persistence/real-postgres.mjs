// Live-only fixtures. Each case owns a random schema; no shared/public tables
// are modified. The URL is never logged. All pools use the delivered driver.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { createPgSqlClient } from "../../../dist/persistence/pg-client.js";
import { openPostgresStore } from "../../../dist/persistence/postgres/index.js";

const WAIT_MS = 5_000;
export async function bounded(work, label, ms = WAIT_MS) {
  let timer;
  try {
    return await Promise.race([work, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out: ${label}`)), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

function connectionString(schema) {
  assert.ok(process.env.TESSERA_PG_URL?.trim(), "TESSERA_PG_URL is required for live PostgreSQL tests");
  const url = new URL(process.env.TESSERA_PG_URL);
  // Only our generated schema is searched. A missing migration must never pick
  // up an existing Tessera installation through public or a role's search_path.
  url.searchParams.set("options", `-c search_path=${schema} -c statement_timeout=10000 -c lock_timeout=8000 -c idle_in_transaction_session_timeout=15000`);
  url.searchParams.set("connect_timeout", "10");
  return url.href;
}

function managedClient(url) {
  const client = createPgSqlClient(url);
  assert.equal(typeof client.close, "function", "the pg driver must expose close()");
  let closing;
  return {
    query: (sql, params) => client.query(sql, params),
    transaction: fn => client.transaction(fn),
    close: () => closing ??= client.close(),
  };
}

export async function sandbox(t) {
  const schema = `tessera_test_${randomUUID().replaceAll("-", "")}`;
  const admin = managedClient(connectionString("pg_catalog"));
  const clients = [], stores = [], pending = [], releases = [];
  // Register before the first SQL statement, so partial setup is cleaned up too.
  t.after(async () => {
    for (const release of releases) release();
    await Promise.allSettled(pending);
    const failures = [];
    for (const group of [stores, clients]) {
      for (const result of await Promise.allSettled(group.map(resource => Promise.resolve().then(() => resource.close())))) {
        if (result.status === "rejected") failures.push(result.reason);
      }
    }
    try {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } catch (error) {
      failures.push(error);
    } finally {
      try { await admin.close(); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, "PostgreSQL test resource cleanup failed");
  });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  const fixture = {
    schema,
    client() {
      const client = managedClient(connectionString(schema));
      clients.push(client);
      return client;
    },
    async store(migrate = true, client = fixture.client()) {
      const store = await openPostgresStore({ client, migrate, ownsClient: true });
      stores.push(store);
      return store;
    },
    gate(label) {
      let release;
      const promise = new Promise(resolve => { release = resolve; });
      releases.push(release);
      return { release, wait: () => bounded(promise, label) };
    },
    track(work) {
      pending.push(work);
      // A failure before a later barrier is reached must not be an unhandled rejection.
      work.catch(() => {});
      return work;
    },
  };
  return fixture;
}

// Inspect only locks on this case's own table. A non-granted ExclusiveLock is
// server evidence of contention, unlike a promise merely remaining unsettled.
export async function waitForWriterLock(client, schema) {
  const deadline = Date.now() + WAIT_MS;
  do {
    const { rows: [row] } = await client.query(`SELECT
      count(*) FILTER (WHERE granted)::int AS holders,
      count(*) FILTER (WHERE NOT granted)::int AS waiters
      FROM pg_locks WHERE locktype = 'relation'
      AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
      AND relation = $1::regclass AND mode = 'ExclusiveLock'`, [`${schema}.tessera_lock`]);
    if (row.holders === 1 && row.waiters === 1) return;
    await sleep(20);
  } while (Date.now() < deadline);
  assert.fail("No granted writer lock with a waiting writer was observed on the test table");
}
