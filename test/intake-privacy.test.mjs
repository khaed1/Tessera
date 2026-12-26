import assert from "node:assert/strict";
import { realpath, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { format } from "node:util";
import { createIntakeService, DEFAULT_INTAKE_LIMITS, intakePolicyDigest } from "../dist/intake/index.js";
import {
  createAuthorizer, createMemoryStore, createOperations, openPostgresStore, PersistenceError,
} from "../dist/persistence/index.js";
import { dump } from "./support/persistence/conformance.mjs";
import { openPglite } from "./support/persistence/pglite.mjs";
import { farFuture, noReader, pending, privateCheck, roundTrip } from "./support/intake-privacy.mjs";

const sealedAt = "2027-02-01T03:04:05.678Z";
const early = "2027-02-02T23:59:59.999Z";
const due = "2027-02-03T00:00:00.000Z";
const late = "2027-02-03T00:00:00.001Z";
const future = "2028-06-05T12:31:04.999Z";
const packages = [
  { ref: "alpha", module: "CobaltModule71", name: "HiddenCall95", sealId: "Envelope873", releaseAt: due },
  { ref: "beta", module: "AmberModule63", name: "PrivateCall42", sealId: "Envelope649", releaseAt: future },
];
const actor = { id: "privacy-worker" };
const grant = (id, ...actions) => ({ id, actorId: actor.id, actions, recordTypes: "*" });
const run = grant("scanner", "intake.run");
const publish = grant("publisher", "intake.release");
const backup = grant("backup", "archive.export", "archive.import");
const ordinary = grant("ordinary", "records.create", "records.revise");
const authorizer = createAuthorizer([run, publish, backup, ordinary]);
const scannerVersion = "privacy-1";
const policyDigest = intakePolicyDigest(DEFAULT_INTAKE_LIMITS);

async function exercise(t, open) {
  const store = await open();
  t.after(() => store.close());
  const root = await mkdtemp(join(await realpath(tmpdir()), "intake-privacy-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const logs = [];
  for (const method of ["log", "debug", "info", "warn", "error", "trace", "dir"]) {
    t.mock.method(console, method, (...args) => logs.push(format(...args)));
  }
  let now = sealedAt;
  const clock = () => now;
  const service = (target, time = clock) => createIntakeService({
    store: target, clock: time, owner: "privacy-test", scannerVersion, authorizer,
  });
  const api = service(store);
  const outputs = [];
  for (const { ref, module, name, sealId, releaseAt } of packages) {
    const path = join(root, ref);
    await mkdir(path);
    await writeFile(join(path, "sample.pkl"), `c${module}\n${name}\n.`);
    const descriptor = { operationRef: ref, path, embargo: { sealId, releaseAt } };
    const status = { ...descriptor, scannerVersion, policyDigest };
    const request = { ...descriptor, kind: "directory" };
    // Sample the live status between completed store transactions. The real
    // session, child, publication and authorization are unchanged.
    const samples = [];
    const observing = service({ ...store, async transact(fn) {
      const result = await store.transact(fn);
      samples.push(await api.status(actor, run, status));
      return result;
    } });
    const started = await observing.start(actor, run, request);
    assert.equal(started.status, "succeeded", started.error?.code ?? started.code);
    assert.equal(started.profile, "process");
    assert.equal(started.receipt.revisions.length, 3);
    assert.ok(samples.some(sample => sample.status === "active" && sample.files.length > 0));
    const settled = await api.status(actor, run, status);
    assert.deepEqual(settled, { status: "settled", settledAt: sealedAt });
    const denied = await api.status(actor, publish, status);
    assert.equal(denied.status, "denied");
    const conflict = await api.start(actor, run, { ...request, embargo: { sealId: name, releaseAt } });
    assert.equal(conflict.status, "conflict");
    outputs.push(started, samples, settled, denied, conflict);
  }

  await noReader(store, api);
  const all = await pending(store);
  for (const pkg of packages) {
    const rows = all.filter(row => row.operationRef === pkg.ref);
    assert.ok(rows.some(row => [pkg.module, pkg.name].every(token => row.payload.finding.result.conclusion.includes(token))));
    assert.ok(rows.every(row => row.sealedAt === sealedAt && row.releaseAt === pkg.releaseAt));
  }
  const dueRows = all.filter(row => row.releaseAt === due);
  assert.ok(dueRows.length >= 2, "GLOBAL reports multiple independently releasable facts");
  const visible = [];
  function checkForPhase() {
    const hidden = all.filter(row => !visible.includes(row.payload));
    // The first public commit time equals the embargo boundary.
    const secrets = [...packages.map(pkg => pkg.sealId), future];
    if (!visible.length) secrets.push(due);
    for (const { payload } of hidden) {
      secrets.push(payload.findingId, payload.revisionId);
      for (const pkg of packages) {
        for (const token of [pkg.module, pkg.name]) {
          if (payload.finding.result.conclusion.includes(token)) secrets.push(token);
        }
      }
    }
    if (!visible.length) secrets.push("urn:tessera:finding:", "pickle-import", "pickle-opcodes", "pickle-dangerous-opcode");
    return privateCheck(secrets);
  }
  const before = checkForPhase();
  before("start, conflict and status", outputs);
  const snapshot = async label => {
    const check = checkForPhase();
    await roundTrip({
      store, open, all, visible, check, dir: join(root, label), actor, backup, authorizer, clock,
      release: target => service(target, () => farFuture).release(actor, publish, { operationRef: "restore-release" }),
    });
    before("service logs", logs);
  };
  const ref = { operationRef: "exact-release" };
  const initial = await store.read(dump);
  now = early;
  const empty = await api.release(actor, publish, ref);
  assert.deepEqual(empty, { status: "nothing-due", ...ref });
  now = due;
  for (const capability of [null, run, ordinary, backup]) {
    const denied = await api.release(actor, capability, ref);
    before("denied release", denied);
    assert.equal(denied.status, "denied");
  }
  let staged = false;
  const failing = service({ ...store, transact: fn => store.transact(async tx => {
    const result = await fn(tx);
    staged = result.status === "succeeded" && !!(await tx.operation(ref.operationRef));
    throw new PersistenceError("unavailable", packages[0].module, { private: all[0].payload });
  }) });
  const failed = await failing.release(actor, publish, ref);
  assert.ok(staged, "rollback must happen after the write");
  before("rollback error", failed);
  assert.equal(failed.status, "unavailable");
  assert.deepEqual(await store.read(dump), initial);
  assert.deepEqual(await pending(store), all);
  assert.deepEqual(await createOperations({ store, authorizer }).status(ref.operationRef), { status: "unknown" });
  await snapshot("before");

  for (const [i, row] of dueRows.entries()) {
    now = i === 0 ? due : late;
    const request = i === 0 ? ref : { operationRef: `late-release-${i}` };
    const result = await api.release(actor, publish, request);
    assert.equal(result.status, "succeeded");
    assert.equal(result.replayed, false);
    assert.equal(result.receipt.committedAt, now);
    assert.equal(result.receipt.capabilityId, publish.id);
    assert.deepEqual(result.receipt.revisions.map(r => r.subjectId), [row.payload.findingId]);
    visible.push(row.payload);
    const replay = await api.release(actor, publish, request);
    assert.deepEqual(replay, { ...result, replayed: true });
    const denied = await api.release(actor, run, request);
    assert.equal(denied.status, "denied");
    const state = await store.read(dump);
    assert.equal(state.events.length, initial.events.length + visible.length);
    assert.equal(state.events.at(-1).evidenceRef, `urn:tessera:intake-sealed-at:${sealedAt}`);
    assert.deepEqual(state.revisions.at(-1).record, row.payload);
    assert.deepEqual(await pending(store), all.slice(i + 1));
    before("denied replay", denied);
    checkForPhase()("release, replay and ledger", [result, replay, state]);
    if (i === 0) await snapshot("exact");
  }
  const remaining = await api.release(actor, publish, { operationRef: "no-more-due" });
  assert.equal(remaining.status, "nothing-due");
  checkForPhase()("empty release", remaining);
  await snapshot("late");
}

test("sealed intake through release and restore on memory", async t => {
  await exercise(t, createMemoryStore);
});

test("sealed intake through release and restore on PostgreSQL (PGlite)", async t => {
  await exercise(t, async () => openPostgresStore({ client: await openPglite(), ownsClient: true }));
});

if (!process.env.TESSERA_OFFLINE_CHECK && process.env.TESSERA_PG_URL?.trim()) {
  test("sealed intake through release and restore on live PostgreSQL", async t => {
    const { sandbox } = await import("./support/persistence/real-postgres.mjs");
    await exercise(t, async () => (await sandbox(t)).store());
  });
}
