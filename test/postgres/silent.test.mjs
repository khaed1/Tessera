// Live: a connection that goes silent without FIN or RST (finding F1 of the Job 3 R3
// review). A TCP relay forwards one session until a trigger statement has been sent,
// then holds both directions open and silent. The server must release the writer
// lock (idle_in_transaction_session_timeout), the client must give up its lease
// (lease deadline) and nothing may commit after the deadline.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import net from "node:net";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createAuthorizer, createOperations } from "../../dist/persistence/index.js";
import { createPgSqlClient } from "../../dist/persistence/pg-client.js";
import { openPostgresStore } from "../../dist/persistence/postgres/index.js";
import { dump } from "../support/persistence/conformance.mjs";
import { bounded, sandbox } from "../support/persistence/real-postgres.mjs";

const options = { timeout: 60_000 };
const artifact = JSON.parse(await readFile(new URL("../../fixtures/canonical/artifact/valid/minimal.json", import.meta.url)));
const actor = { id: "pg-silent-editor" };
const grant = { id: "pg-silent-grant", actorId: actor.id, recordTypes: ["artifact"],
  actions: ["records.create", "records.revise"] };
const authorizer = createAuthorizer([grant]);
const clock = () => "2026-12-25T00:00:00.000Z";
const operations = (store, timeoutMs = 20_000) => createOperations({ store, authorizer, clock, timeoutMs });
const seed = { operationRef: "seed", type: "records.create", records: [artifact],
  expectedHeads: { [artifact.artifactId]: null } };
function branch(n) {
  return { operationRef: `branch-${n}`, type: "records.revise",
    records: [{ ...artifact, revisionId: artifact.revisionId.slice(0, -1) + n,
      previousRevisionId: artifact.revisionId }],
    expectedHeads: { [artifact.artifactId]: artifact.revisionId } };
}
const LEASE_MS = 3_000;
const STATEMENT_MS = 1_500;
const IDLE_MS = 1_000;
const bounds = { leaseTimeoutMs: LEASE_MS, statementTimeoutMs: STATEMENT_MS, idleInTransactionTimeoutMs: IDLE_MS,
  connectionTimeoutMs: 5_000 };

/**
 * Forwards TCP. Once armed, the first connection that sends `after` (when given) and then
 * `trigger` goes silent right after forwarding the trigger.
 */
async function silentRelay(t, target, trigger, after) {
  const sockets = new Set();
  let silenced = false, armed = false;
  const fired = Promise.withResolvers();
  const server = net.createServer((inbound) => {
    const outbound = net.connect(target.port, target.host);
    sockets.add(inbound).add(outbound);
    let silent = false, primed = after === undefined;
    // Silence = stop forwarding both ways and keep both sockets open: no FIN, no RST.
    inbound.on("data", (chunk) => {
      if (silent) return;
      outbound.write(chunk);
      if (!armed || silenced) return;
      if (!primed) {
        primed = chunk.includes(after);
        if (!primed || !chunk.includes(trigger, chunk.indexOf(after) + after.length)) return;
      } else if (!chunk.includes(trigger)) return;
      {
        silenced = silent = true;
        fired.resolve();
      }
    });
    outbound.on("data", (chunk) => { if (!silent) inbound.write(chunk); });
    for (const [a, b] of [[inbound, outbound], [outbound, inbound]]) {
      a.on("error", () => {});
      a.on("close", () => { if (!silent) b.destroy(); });
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  });
  return { port: server.address().port, fired: fired.promise, arm: () => { armed = true; } };
}

function relayUrl(schema, port) {
  const url = new URL(process.env.TESSERA_PG_URL);
  url.hostname = "127.0.0.1";
  url.port = String(port);
  // Hostile session settings: the client's SET LOCAL bounds must still apply.
  url.searchParams.set("options",
    `-c search_path=${schema} -c statement_timeout=0 -c idle_in_transaction_session_timeout=0`);
  return url.href;
}

async function setup(t, trigger, after) {
  const f = await sandbox(t);
  const healthy = await f.store();
  assert.equal((await operations(healthy).write(actor, grant, seed)).status, "succeeded");
  const real = new URL(process.env.TESSERA_PG_URL);
  if (!real.hostname) return t.skip("TESSERA_PG_URL names no TCP host");
  const relay = await silentRelay(t, { host: real.hostname, port: Number(real.port || 5432) }, Buffer.from(trigger),
    after === undefined ? undefined : Buffer.from(after));
  const client = createPgSqlClient(relayUrl(f.schema, relay.port), bounds);
  const silent = await openPostgresStore({ client, migrate: false, ownsClient: true });
  t.after(() => silent.close());
  return { f, healthy, silent, relay, client };
}

test("real PostgreSQL: silence after the writer lock frees the lock, ends the lease and commits nothing", options, async t => {
  const { f, healthy, silent, relay } = await setup(t, "LOCK TABLE tessera_lock");
  relay.arm();
  const started = Date.now();
  const stuck = f.track(operations(silent).write(actor, grant, branch(4)));
  await bounded(relay.fired, "relay silenced after LOCK");
  // Another pool can take the writer lock once the server ends the silent session.
  const other = await bounded(operations(healthy).write(actor, grant, branch(5)), "healthy writer", 10_000);
  assert.equal(other.status, "succeeded");
  assert.ok(Date.now() - started < IDLE_MS + 4_000, "the writer lock was released by the server");
  const result = await bounded(stuck, "silent writer result", 10_000);
  assert.ok(Date.now() - started < LEASE_MS + 4_000, "the silent lease ended at its deadline");
  assert.equal(result.status, "unavailable");
  // Nothing from the silent writer commits later.
  await sleep(IDLE_MS + 500);
  const after = await healthy.read(dump);
  assert.deepEqual(after.operations.map(o => o.operationRef), ["seed", "branch-5"]);
  assert.equal(await healthy.read(r => r.revision(branch(4).records[0].revisionId)), null);
  // The pool is usable again and closes in bounded time.
  assert.deepEqual((await silent.read(dump)).counts, after.counts);
  await bounded(silent.close(), "close after a silent lease");
});

test("real PostgreSQL: silence after COMMIT ends the lease and the outcome is read back once", options, async t => {
  // Readers also COMMIT: only the writer's COMMIT, after its LOCK, silences the link.
  const { f, healthy, silent, relay } = await setup(t, "COMMIT", "LOCK TABLE tessera_lock");
  relay.arm();
  const started = Date.now();
  const write = f.track(operations(silent).write(actor, grant, branch(6)));
  await bounded(relay.fired, "relay silenced after COMMIT");
  const result = await bounded(write, "silent commit result", 10_000);
  assert.ok(Date.now() - started < LEASE_MS + 4_000, "the silent lease ended at its deadline");
  // The commit reached the server; the service reads its receipt back on a fresh lease.
  assert.equal(result.status, "succeeded");
  const after = await healthy.read(dump);
  assert.deepEqual(after.operations.map(o => o.operationRef), ["seed", "branch-6"]);
  assert.equal(after.counts.revisions, 2);
  assert.equal((await operations(healthy).write(actor, grant, branch(6))).replayed, true);
  await bounded(silent.close(), "close after a silent COMMIT");
});

test("real PostgreSQL: silence during a running statement that holds the writer lock", options, async t => {
  const { f, healthy, relay, client } = await setup(t, "pg_sleep");
  const observer = f.client();
  relay.arm();
  const started = Date.now();
  // The statement keeps running on the server after the network goes silent; the
  // server-side statement_timeout must end it even though the session asked for none.
  const stuck = f.track(client.transaction(async tx => {
    await tx.query("LOCK TABLE tessera_lock IN EXCLUSIVE MODE");
    await tx.query("SELECT pg_sleep(600)");
  }));
  await bounded(relay.fired, "relay silenced during pg_sleep");
  const other = await bounded(operations(healthy).write(actor, grant, branch(7)), "healthy writer", 10_000);
  assert.equal(other.status, "succeeded");
  const freed = Date.now() - started;
  assert.ok(freed >= STATEMENT_MS - 200 && freed < STATEMENT_MS + IDLE_MS + 3_000, `writer lock freed after ${freed} ms`);
  await assert.rejects(bounded(stuck, "silent statement result", 10_000), /lease deadline/);
  assert.ok(Date.now() - started < LEASE_MS + 3_000, "the silent lease ended at its deadline");
  // The server ended the silent session: no backend of this schema still sleeps.
  const { rows: [row] } = await observer.query(
    "SELECT count(*)::int AS n FROM pg_stat_activity WHERE query LIKE 'SELECT pg_sleep(600)%'");
  assert.equal(row.n, 0);
  const after = await healthy.read(dump);
  assert.deepEqual(after.operations.map(o => o.operationRef), ["seed", "branch-7"]);
  await bounded(client.close(), "close after a silent statement");
});
