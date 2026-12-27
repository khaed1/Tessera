import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createAuthorizer } from "../dist/persistence/authz.js";
import { createMemoryStore } from "../dist/persistence/memory-store.js";
import { canonicalDigest } from "../dist/persistence/jcs.js";
import { claimIntake, intakeClaim, claimIntake as claims } from "../dist/persistence/intake-state.js";
import { createIntakePublication } from "../dist/intake/publication.js";
import { projectIntake } from "../dist/intake/projection.js";
import { canonicalIntakeRequest, intakeRequestDigest } from "../dist/intake/identity.js";

const actor = { id: "publisher" };
const capability = { id: "run", actorId: actor.id, actions: ["intake.run"], recordTypes: "*" };
const authorizer = createAuthorizer([capability]);
const at = "2026-03-04T00:00:00.000Z";
const hash = value => createHash("sha256").update(value).digest("hex");
const base = { operationRef: "publish-1", path: "model", scannerVersion: "scanner-1", policyDigest: hash("policy"), totalBytes: 9n };

async function setup({ embargo } = {}) {
  const store = createMemoryStore();
  const canonical = canonicalIntakeRequest("intake.run", { actorId: actor.id, capabilityId: capability.id }, {
    path: base.path, scannerVersion: base.scannerVersion, policyDigest: base.policyDigest,
    totalBytes: base.totalBytes, ...(embargo ? { embargo } : {}),
  });
  const requestDigest = intakeRequestDigest(canonical);
  await store.transact(async tx => {
    await claimIntake(tx, { operationRef: base.operationRef, requestDigest, at });
    const lease = await claims.lease.acquire(tx, { operationRef: base.operationRef, requestDigest, owner: "worker", at });
    assert.equal(lease.outcome, "acquired");
  });
  const projection = projectIntake({ files: [{ path: "weights.bin", size: 9n, sha256: hash("weights!"), findings: [
    { kind: "tensor-header", detail: "header bounded" }, { kind: "pickle-import", detail: "posix.system" },
  ], incomplete: false }], scannerVersion: base.scannerVersion, policyDigest: base.policyDigest, timestamp: at,
  operationRef: base.operationRef, ...(embargo ? { embargoUntil: embargo.releaseAt } : {}), outcome: "observed" });
  // Use the canonical claim digest computed by the same public helper in the publication API.
  const req = { ...base, ...(embargo ? { embargo } : {}), projection, owner: "worker", fence: 1 };
  return { store, projection, req, publication: createIntakePublication({ store, authorizer, clock: () => at }) };
}

test("one fenced transaction seals embargoed facts and publishes public records only", async () => {
  const embargo = { sealId: "seal-set", releaseAt: "2026-03-06T00:00:00.000Z" };
  const { store, projection, req, publication } = await setup({ embargo });
  const result = await publication.publish(actor, capability, req);
  assert.equal(result.status, "succeeded", JSON.stringify(result));
  assert.equal(result.receipt.revisions.length, projection.publicRecords.length);
  const stored = await store.read(async reader => {
    const rows = await reader.listRevisions(0, 256);
    const claim = await intakeClaim(reader, req.operationRef);
    return { rows, claim };
  });
  assert.deepEqual(stored.rows.map(row => row.record.recordType), ["source", "package-manifest", "intake-disposition"]);
  assert.equal(stored.claim.settledAt, at);
  assert.equal(stored.claim.receiptDigest, canonicalDigest(result.receipt));
  const publicJson = JSON.stringify(stored.rows);
  assert.doesNotMatch(publicJson, /pickle-import|posix\.system|tensor-header/);
  assert.equal((await publication.publish(actor, capability, req)).replayed, true);
});

test("public findings are ordinary records and an embargo-free replay creates no new ids", async () => {
  const { store, projection, req, publication } = await setup();
  const first = await publication.publish(actor, capability, req);
  assert.equal(first.status, "succeeded");
  assert.equal(first.receipt.revisions.length, projection.publicRecords.length);
  const second = await publication.publish(actor, capability, req);
  assert.equal(second.replayed, true);
  assert.deepEqual(second.receipt, first.receipt);
  assert.equal((await store.read(reader => reader.counts())).operations, 1);
});

test("a stale fence or request conflict writes nothing and error text carries no private data", async () => {
  const embargo = { sealId: "seal-set", releaseAt: "2026-03-06T00:00:00.000Z" };
  const { store, req, publication } = await setup({ embargo });
  const result = await publication.publish(actor, capability, { ...req, fence: 2 });
  assert.equal(result.status, "conflict");
  assert.doesNotMatch(JSON.stringify(result), /weights|posix|pickle|tensor/);
  assert.equal((await store.read(reader => reader.counts())).revisions, 0);
  const otherCapability = { id: "other" };
  assert.equal((await publication.publish(actor, otherCapability, req)).status, "denied");
});

test("transaction failure rolls back records, seals, and settlement", async () => {
  const embargo = { sealId: "seal-set", releaseAt: "2026-03-06T00:00:00.000Z" };
  const { store, req, publication } = await setup({ embargo });
  const brokenStore = { ...store, async transact(fn) { return store.transact(async tx => { await fn(tx); throw Error("private"); }); } };
  const result = await createIntakePublication({ store: brokenStore, authorizer, clock: () => at }).publish(actor, capability, req);
  assert.equal(result.status, "failed");
  assert.doesNotMatch(JSON.stringify(result), /private|weights|posix/);
  assert.equal((await store.read(reader => reader.counts())).revisions, 0);
  assert.equal((await store.read(reader => intakeClaim(reader, req.operationRef))).settledAt, null);
  // The failed transaction left the same lease and reference available for retry.
  assert.equal((await publication.publish(actor, capability, req)).status, "succeeded");
});

test("invalid dates and clock rollback cannot authorize or commit a publication", async () => {
  for (const readings of [
    ["2026-02-30T00:00:00.000Z"],
    [at, "invalid"],
    ["2026-03-04T00:00:01.000Z", at],
    [at, "2026-03-04T00:00:01.000Z", at],
  ]) {
    const { store, req } = await setup();
    const publication = createIntakePublication({ store, authorizer, clock: () => readings.shift() ?? at });
    assert.equal((await publication.publish(actor, capability, req)).status, "unavailable");
    assert.equal((await store.read(reader => reader.counts())).revisions, 0);
    assert.equal((await store.read(reader => intakeClaim(reader, req.operationRef))).settledAt, null);
  }
});

test("a failed second Finding batch rolls back the first, and a lost reply replays every batch", async t => {
  const { store, req, publication } = await setup();
  t.after(() => store.close());
  const files = Array.from({ length: 127 }, (_, i) => ({
    path: i + ".pkl", sha256: hash("x"), size: 1, incomplete: false,
    findings: [{ kind: "pickle-import", detail: "math.sqrt" }, { kind: "pickle-opcodes", detail: "GLOBAL" }],
  }));
  const input = { ...base, files, timestamp: at, outcome: "observed" };
  assert.equal(projectIntake({ ...input, files: files.slice(1) }).publicRecords.length, 255);
  const limit = { maxRecordsPerOperation: 128 };
  const projection = projectIntake(input, limit);
  assert.equal(projection.publicRecords.length, 257);
  const request = { ...req, projection };
  let staged, calls = 0;
  const failed = { ...store, transact: fn => store.transact(async tx => {
    try { return await fn(tx); }
    catch (error) { staged = await tx.counts(); throw error; }
  }) };
  const publish = (target, clock = () => at) => createIntakePublication({ store: target, limits: limit, authorizer, clock })
    .publish(actor, capability, request);
  const refusal = await publish(failed, () => {
    if (++calls === 5) throw Error("interrupted");
    return at;
  });
  assert.notEqual(refusal.status, "succeeded");
  assert.equal(staged.revisions, 2 + limit.maxRecordsPerOperation);
  assert.equal((await store.read(r => r.counts())).revisions, 0);
  const lost = { ...store, async transact(fn) { await store.transact(fn); throw Error("lost reply"); } };
  const recovered = await publish(lost);
  assert.equal(recovered.replayed, true);
  assert.deepEqual((await publication.publish(actor, capability, request)).receipt, recovered.receipt);
  assert.equal((await store.read(r => r.counts())).revisions, 257);
});

test("a large embargo stores all Findings privately and leaves only three public records", async t => {
  const embargo = { sealId: "all", releaseAt: "2026-03-06T00:00:00.000Z" };
  const { store, req, publication } = await setup({ embargo });
  t.after(() => store.close());
  const files = Array.from({ length: 130 }, (_, i) => ({
    path: i + ".pkl", sha256: hash("x"), size: 1, incomplete: false,
    findings: [{ kind: "pickle-import", detail: "math.sqrt" }, { kind: "pickle-opcodes", detail: "GLOBAL" }],
  }));
  const projection = projectIntake({ ...base, files, timestamp: at, outcome: "observed", embargoUntil: embargo.releaseAt });
  assert.equal(projection.sealed.length, 260);
  const request = { ...req, projection };
  assert.equal((await publication.publish(actor, capability, request)).status, "succeeded");
  assert.equal((await publication.publish(actor, capability, request)).replayed, true);
  assert.equal((await store.read(r => r.counts())).revisions, 3);
  const { consumeDueIntakeFindings } = await import("../dist/persistence/intake-state.js");
  const due = await store.transact(tx => consumeDueIntakeFindings(tx, { now: embargo.releaseAt, limit: 300 }));
  assert.equal(due.length, 260);
});
