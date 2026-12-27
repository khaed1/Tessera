import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import Ajv2020 from "ajv/dist/2020.js";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createIntakeService, DEFAULT_INTAKE_LIMITS } from "../dist/intake/index.js";
import {
  createArchiveService, createAuthorizer, createMemoryStore, discover, readArchive, writeArchiveDir,
} from "../dist/persistence/index.js";
import { canonicalDigest } from "../dist/persistence/jcs.js";
import { projectIntake } from "../dist/intake/projection.js";
import { createIntakePublication } from "../dist/intake/publication.js";
import { canonicalIntakeRequest, intakeRequestDigest } from "../dist/intake/identity.js";
import { claimIntake } from "../dist/persistence/intake-state.js";
import { verifyOperationReceipt } from "../dist/persistence/operations.js";
import { parseIntakeDispositionRecord, parseVersionedIntakeDispositionRecord, validateRecordSet } from "../dist/contracts/canonical/index.js";

const actor = { id: "large" };
const grant = { id: "scan", actorId: actor.id, recordTypes: "*", actions: ["intake.run"] };
const backup = { ...grant, id: "backup", actions: ["archive.export", "archive.import"] };
const authorizer = createAuthorizer([grant, backup]);
const service = store => createIntakeService({ store, authorizer, owner: "worker", scannerVersion: "large-1" });
const archive = store => createArchiveService({ store, authorizer });
const live = !process.env.TESSERA_OFFLINE_CHECK && Boolean(process.env.TESSERA_PG_URL);
async function open(t) {
  if (live) return (await (await import("./support/persistence/real-postgres.mjs")).sandbox(t)).store();
  const store = createMemoryStore();
  t.after(() => store.close());
  return store;
}

async function directory(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "large-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  return root;
}

const list = store => store.read(reader => discover(reader, { kind: "type", recordType: "intake-disposition" }));
test(`10,000 process measurements through ${live ? "PostgreSQL" : "memory"} and archive`, async t => {
  const store = await open(t);
  const api = service(store);
  const root = await directory(t);
  const path = join(root, "input");
  await mkdir(path);
  const expected = new Map();
  assert.equal(DEFAULT_INTAKE_LIMITS.maxEntries, 10000);
  for (let start = 0; start < 10000; start += 50) {
    await Promise.all(Array.from({ length: 50 }, async (_, j) => {
      const i = start + j;
      const name = `block-${String(i).padStart(5, "0")}.raw`;
      const bytes = Buffer.alloc(4097, 65);
      bytes.writeUInt32BE(i, 100);
      expected.set(name, createHash("sha256").update(bytes).digest("hex"));
      await writeFile(join(path, name), bytes);
    }));
  }
  const request = { operationRef: "ten-thousand", kind: "directory", path };
  const result = await api.start(actor, grant, request);
  assert.equal(result.status, "succeeded", JSON.stringify(result.error ?? result.code));
  assert.equal(result.profile, "process");
  await rm(path, { recursive: true });
  const replay = await api.start(actor, grant, request);
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.receipt, result.receipt);
  assert.equal((await api.start(actor, grant, { ...request, path: root })).status, "conflict");

  function check(items) {
    assert.equal(items.length, 1);
    const [{ record, manifestParts }] = items;
    assert.equal(record.status.intakeDisposition, "accepted-for-review");
    assert.equal(record.schemaVersion, "2");
    assert.ok(manifestParts.length > 3);
    assert.deepEqual(record.partRevisionIds, manifestParts.map(p => p.revisionId));
    assert.equal(record.partsDigest, canonicalDigest(manifestParts.map(p => canonicalDigest(p.record))));
    const remaining = new Map(expected);
    let ordinal = 0;
    for (const part of manifestParts) {
      assert.ok(part.sequence < items[0].sequence);
      assert.ok(Buffer.byteLength(JSON.stringify(part.record)) <= 262144);
      for (const c of part.record.components) {
        const name = c.reference.description.slice(5);
        assert.equal(c.entryKey, `file-${++ordinal}`);
        assert.equal(c.relationship, "byteLength=4097");
        assert.equal(c.fingerprints[0].digest, remaining.get(name));
        assert.ok(remaining.delete(name));
      }
    }
    assert.equal(remaining.size, 0);
  }
  const { items } = await list(store);
  check(items);
  const exported = await archive(store).exportArchive(actor, backup);
  assert.equal(exported.status, "succeeded", JSON.stringify(exported.error));
  const { revisions, operations } = readArchive(exported.archive);
  assert.equal(operations.length, items[0].manifestParts.length + 1);
  assert.equal(canonicalDigest(revisions.filter(r => r.recordType === "package-manifest")), canonicalDigest(items[0].manifestParts));
  const dir = join(root, "archive");
  await mkdir(dir);
  await writeArchiveDir(dir, exported.archive);
  const cli = fileURLToPath(new URL("../dist/cli/inspect.js", import.meta.url));
  const output = spawnSync(process.execPath, [cli, "--archive", dir, "--type", "intake-disposition", "--json"],
    { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, env: {} });
  assert.equal(output.status, 0, output.stderr);
  check(JSON.parse(output.stdout).items);
  const restored = await open(t);
  const imported = await archive(restored).importArchive(actor, backup, exported.archive);
  assert.equal(imported.status, "succeeded", JSON.stringify(imported.error));
  check((await list(restored)).items);
});

test("part and disposition failures roll back every prefix, lost COMMIT replays the whole listing", async t => {
  const store = await open(t);
  const at = "2028-01-01T00:00:00.000Z";
  const operationRef = "multi";
  const identity = { actorId: actor.id, capabilityId: grant.id };
  const descriptor = { path: "package", scannerVersion: "multi-1", policyDigest: canonicalDigest("policy") };
  const requestDigest = intakeRequestDigest(canonicalIntakeRequest("intake.run", identity, descriptor));
  const owner = "worker";
  const lease = await store.transact(async tx => {
    await claimIntake(tx, { operationRef, requestDigest, at });
    return claimIntake.lease.acquire(tx, { operationRef, requestDigest, owner, at });
  });
  const files = Array.from({ length: 32 }, (_, i) => ({
    path: String(i) + "\u0001".repeat(4090), size: 1, sha256: canonicalDigest(i), incomplete: false, findings: [],
  }));
  const projection = projectIntake({ ...descriptor, operationRef, timestamp: at, files, outcome: "observed" });
  const [source, first, disposition] = projection.publicRecords;
  const parts = [first, ...projection.continuations];
  assert.equal(parts.length, 4);
  const schema = JSON.parse(readFileSync(new URL("../schemas/intake-disposition-record.v2.schema.json", import.meta.url)));
  const validate = new Ajv2020().compile(schema);
  assert.ok(validate(disposition));
  assert.throws(() => parseIntakeDispositionRecord(disposition));
  assert.equal(parseVersionedIntakeDispositionRecord(disposition), disposition);
  assert.equal(validate({ ...disposition, partRevisionIds: [] }), false);
  assert.equal(validate({ ...disposition, partsDigest: "invalid" }), false);
  const request = { ...descriptor, operationRef, owner, fence: lease.lease.fence, projection };
  const publish = (target, clock = () => at, req = request) =>
    createIntakePublication({ store: target, authorizer, clock }).publish(actor, grant, req);

  // The publication clock is consulted on entry, at the fence and
  // immediately before each create. Check actual staged ledger counts.
  for (let completed = 1; completed <= parts.length; completed++) {
    let calls = 0;
    let staged;
    const fault = { ...store, transact: fn => store.transact(async tx => {
      try { return await fn(tx); }
      catch (error) { staged = await tx.counts(); throw error; }
    }) };
    const failed = await publish(fault, () => {
      if (++calls === completed + 3) throw Error("interrupted");
      return at;
    });
    assert.notEqual(failed.status, "succeeded");
    assert.equal(staged?.operations, completed, JSON.stringify(failed));
    assert.equal((await list(store)).items.length, 0);
    assert.equal((await store.read(r => r.counts())).revisions, 0);
  }
  assert.equal((await publish(store, undefined, { ...request, path: "changed" })).status, "conflict");
  for (const change of [
    d => d.partRevisionIds.splice(1, 1),
    d => d.partRevisionIds.reverse(),
    d => { d.partRevisionIds[2] = d.partRevisionIds[1]; },
    d => { d.partRevisionIds[1] = source.revisionId; },
    d => { d.partsDigest = canonicalDigest("tampered"); },
  ]) {
    const bad = structuredClone(disposition);
    change(bad);
    assert.equal(validateRecordSet([source, ...parts, bad]).valid, false);
    const invalid = { ...projection, publicRecords: [source, first, bad] };
    assert.notEqual((await publish(store, undefined, { ...request, projection: invalid })).status, "succeeded");
    assert.equal((await store.read(r => r.counts())).revisions, 0);
  }
  const beforeCommit = { ...store, transact: fn => store.transact(async tx => {
    await fn(tx);
    throw Error("rollback after settlement");
  }) };
  assert.notEqual((await publish(beforeCommit)).status, "succeeded");
  assert.equal((await store.read(r => r.counts())).revisions, 0);
  const lost = { ...store, async transact(fn) { await store.transact(fn); throw Error("lost commit reply"); } };
  const recovered = await publish(lost);
  assert.equal(recovered.status, "succeeded", JSON.stringify(recovered.error));
  assert.equal(recovered.replayed, true);
  assert.deepEqual((await publish(store)).receipt, recovered.receipt);
  assert.equal((await store.read(r => r.counts())).operations, parts.length + 1);
  assert.equal((await list(store)).items[0].manifestParts.length, parts.length);

  await store.read(async reader => {
    const entry = await reader.operation(operationRef);
    for (const missing of parts) {
      const truncated = { ...reader, revision: id => id === missing.revisionId ? null : reader.revision(id) };
      await assert.rejects(verifyOperationReceipt(truncated, entry));
      await assert.rejects(discover(truncated, { kind: "head", id: disposition.intakeId }));
    }
    const altered = { ...reader, async revision(id) {
      const row = await reader.revision(id);
      row.record.components[0].relationship = "byteLength=2";
      row.sha256 = canonicalDigest(row.record);
      return row;
    } };
    await assert.rejects(verifyOperationReceipt(altered, entry));
    await assert.rejects(discover(altered, { kind: "head", id: disposition.intakeId }));
  });
});

test("100,000-entry policy is accepted, an unreportable combination never launches", async t => {
  const limits = { ...DEFAULT_INTAKE_LIMITS, maxEntries: 100000 };
  const store = createMemoryStore();
  t.after(() => store.close());
  let launches = 0;
  const options = { store, limits, authorizer, owner: "worker", scannerVersion: "policy-1",
    runner: { async run() { launches++; throw Error("unexpected launch"); } } };
  assert.doesNotThrow(() => createIntakeService(options));
  const oversized = createIntakeService({ ...options, limits: { ...limits, maxMetadataBytes: 512n * 1024n ** 2n } });
  const result = await oversized.start(actor, grant, { operationRef: "early", kind: "directory", path: await directory(t) });
  assert.equal(launches, 0);
  assert.equal(result.error.code, "limit-exceeded");
  assert.match(result.error.message, /intake\/result-too-large/);
});

test("publication refuses impossible validation work before launching the inspector", async t => {
  const store = createMemoryStore();
  t.after(() => store.close());
  let calls = 0;
  const api = createIntakeService({ store, authorizer, owner: "worker", scannerVersion: "v", workLimit: 1,
    runner: { async run() { calls++; throw Error("unexpected launch"); } } });
  const path = await directory(t);
  await writeFile(join(path, "a.raw"), "abc");
  const result = await api.start(actor, grant, { path, kind: "directory", operationRef: "budget" });
  assert.equal(result.status, "invalid");
  assert.equal(result.error.code, "limit-exceeded");
  assert.match(result.error.message, /intake\/validation-budget.*workLimit/);
  assert.equal(calls, 0);
  assert.equal((await store.read(r => r.counts())).operations, 0);
});

for (const [label, n, bytes] of [
  ["count", 130, "cmath\nsqrt\n."],
  ["bytes", 70, "c" + ("\x01".repeat(600) + "\n").repeat(2) + "."],
]) test("Finding batches preserve every measurement and observation at the " + label + " boundary", async t => {
  const store = await open(t);
  const path = await directory(t);
  for (let i = 0; i < n; i++) await writeFile(join(path, i + ".pkl"), bytes);
  const request = { operationRef: "facts-" + label, kind: "directory", path };
  const api = service(store);
  const result = await api.start(actor, grant, request);
  assert.equal(result.status, "succeeded", JSON.stringify(result.error));
  const exported = await archive(store).exportArchive(actor, backup);
  assert.equal(exported.status, "succeeded", JSON.stringify(exported.error));
  const { revisions, operations } = readArchive(exported.archive);
  assert.ok(operations.length >= 4);
  assert.ok(operations.every(op => op.revisions.length <= 256));
  assert.equal(revisions[1].record.components.length, n);
  assert.equal(revisions.at(-1).record.status.intakeDisposition, "accepted-for-review");
  const facts = revisions.filter(r => r.recordType === "finding");
  assert.equal(facts.length, n * 3);
  assert.equal(facts.filter(r => r.record.finding.result.conclusion.includes("pickle-import")).length, n);
  await rm(path, { recursive: true });
  assert.deepEqual((await api.start(actor, grant, request)).receipt, result.receipt);
  const restored = await open(t);
  assert.equal((await archive(restored).importArchive(actor, backup, exported.archive)).status, "succeeded");
  await restored.read(async reader => {
    const last = await reader.operation(request.operationRef);
    assert.deepEqual(await verifyOperationReceipt(reader, last), result.receipt);
    const missing = { ...reader, operation: ref => ref === operations[1].operationRef ? null : reader.operation(ref) };
    await assert.rejects(verifyOperationReceipt(missing, last));
  });
});

test("an inspection rejection retains its original code across Finding batches", async t => {
  const store = createMemoryStore();
  t.after(() => store.close());
  const path = await directory(t);
  for (let i = 0; i < 254; i++) await writeFile(join(path, i + ".pkl"), "N.");
  const api = createIntakeService({ store, authorizer, owner: "worker", scannerVersion: "v",
    limits: { ...DEFAULT_INTAKE_LIMITS, maxEntries: 253 } });
  const result = await api.start(actor, grant, { operationRef: "cause", kind: "directory", path });
  assert.equal(result.status, "succeeded");
  const { revisions } = readArchive((await archive(store).exportArchive(actor, backup)).archive);
  assert.equal(revisions[1].record.components.length, 253);
  assert.equal(revisions.at(-1).record.status.intakeDisposition, "rejected-at-intake");
  assert.match(revisions.at(-2).record.finding.result.conclusion, /intake\/too-many-entries/);
});

for (const sealed of [false, true]) test("later Finding pins survive publication, sealed=" + sealed, async t => {
  const store = await open(t);
  const release = { ...grant, id: "release", actions: ["intake.release"] };
  const authorizer = createAuthorizer([grant, release]);
  const at = "2028-01-01T00:00:00.000Z";
  const options = { store, authorizer, owner: "worker", scannerVersion: "later", clock: () => at };
  const operationRef = "later-" + sealed;
  const descriptor = { path: "package", scannerVersion: "later", policyDigest: canonicalDigest("policy"),
    ...(sealed ? { embargo: { sealId: "pending", releaseAt: at } } : {}) };
  const identity = { actorId: actor.id, capabilityId: grant.id };
  const requestDigest = intakeRequestDigest(canonicalIntakeRequest("intake.run", identity, descriptor));
  const owner = options.owner;
  const lease = await store.transact(async tx => {
    await claimIntake(tx, { operationRef, requestDigest, at });
    return claimIntake.lease.acquire(tx, { operationRef, requestDigest, owner, at });
  });
  const files = Array.from({ length: 1500 }, (_, i) => ({ path: "opaque-" + String(i).padStart(4, "0") + ".raw",
    size: 4097, sha256: "b".repeat(64), incomplete: false, findings: [] }));
  files.push({ path: "z-last.pkl", size: 12, sha256: createHash("sha256").update("cos\nsystem\n.").digest("hex"),
    findings: [{ kind: "pickle-import", detail: "os.system" }], incomplete: false });
  const projection = projectIntake({ ...descriptor, operationRef, timestamp: at, files, outcome: "observed",
    ...(sealed ? { embargoUntil: at } : {}) });
  const request = { ...descriptor, operationRef, owner, fence: lease.lease.fence, projection };
  const result = await createIntakePublication(options).publish(actor, grant, request);
  assert.equal(result.status, "succeeded", JSON.stringify(result.error));
  const facts = () => store.read(reader => discover(reader, { kind: "type", recordType: "finding" }));
  if (sealed) {
    assert.equal((await facts()).items.length, 0);
    const released = await createIntakeService(options).release(actor, release, { operationRef: "due" });
    assert.equal(released.status, "succeeded", JSON.stringify(released.error));
  }
  const parts = (await list(store)).items[0].manifestParts;
  assert.deepEqual(parts.map(r => r.record.components.length), [665, 664, 172]);
  const { record: page } = parts[2];
  const [{ record: fact }] = (await facts()).items;
  assert.equal(page.components.at(-1).entryKey, "file-1501");
  assert.equal(fact.manifest.manifestRevisionId, page.revisionId);
  assert.equal(fact.manifest.manifestId, page.manifestId);
  assert.equal(fact.finding.scope.subject.recordId, page.manifestId);
  assert.ok(fact.finding.scope.coverage.includes(page.revisionId + ", entry file-1501,"));
  assert.deepEqual(fact.finding.evidence, [page.revisionId.replace(":revision:", ":evidence:")]);
});
