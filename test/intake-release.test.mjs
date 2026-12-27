import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { validateFindingRecord } from "../dist/contracts/canonical/index.js";
import { projectIntake } from "../dist/intake/projection.js";
import { createIntakeRelease, sealedAtEvidenceRef } from "../dist/intake/release.js";
import * as publicApi from "../dist/persistence/index.js";
import { createAuthorizer } from "../dist/persistence/authz.js";
import { PersistenceError } from "../dist/persistence/contracts.js";
import { discover } from "../dist/persistence/discovery.js";
import { createArchiveService, readArchive } from "../dist/persistence/export.js";
import { claimIntake, consumeDueIntakeFindings, intakeClaim, sealIntakeFinding } from "../dist/persistence/intake-state.js";
import { canonicalDigest } from "../dist/persistence/jcs.js";
import { createMemoryStore } from "../dist/persistence/memory-store.js";
import { applyIntakeCreate, createOperations, verifyOperationReceipt } from "../dist/persistence/operations.js";
import { openPostgresStore } from "../dist/persistence/postgres/index.js";
import { dump } from "./support/persistence/conformance.mjs";
import { openPglite } from "./support/persistence/pglite.mjs";

const hash = text => createHash("sha256").update(text).digest("hex");
const SEALED = "2026-03-01T10:00:00.000Z";
const DUE = "2026-03-05T00:00:00.000Z";
const BEFORE = "2026-03-04T23:59:59.999Z";
const AFTER = "2026-03-05T00:00:00.001Z";
const DUE_2 = "2026-03-06T00:00:00.000Z";
const LONG_AFTER = "2026-04-01T00:00:00.000Z";
const MARKER = "PRIVATE-FINDING-5d1c";

const actor = { id: "releaser" };
const grant = (id, actions, rest = {}) => ({ id, actorId: actor.id, actions, recordTypes: "*", ...rest });
const release = grant("release-grant", ["intake.release"]);
const run = grant("run-grant", ["intake.run"]);
const records = grant("records-grant", ["records.create", "records.revise"]);
const archive = grant("archive-grant", ["archive.export", "archive.import"]);
const expiring = grant("expiring-grant", ["intake.release"], { expiresAt: DUE_2 });
const authorizer = createAuthorizer([release, run, records, archive, expiring,
  { ...grant("other-grant", ["intake.release"]), actorId: "other-releaser" }]);

const service = (store, at = AFTER, options = {}) => createIntakeRelease({
  store, authorizer, clock: typeof at === "function" ? at : () => at, ...options,
});
const code = (result, status, name) => {
  assert.equal(result.status, status);
  assert.deepEqual(result.error, { code: name, message: "Intake release failed" });
  assert.ok(!JSON.stringify(result).includes(MARKER));
};

/** One observed intake whose scanner facts are sealed until `releaseAt`. Returns the sealed records. */
async function intake(store, ref, { facts = [MARKER], releaseAt = DUE, publish = true } = {}) {
  const projected = projectIntake({
    files: [{ path: `${ref}.pkl`, size: 3n, sha256: hash(ref), incomplete: false,
      findings: facts.map(detail => ({ kind: "pickle-import", detail })) }],
    scannerVersion: "scanner-1", policyDigest: hash("policy"), timestamp: SEALED, embargoUntil: releaseAt,
    operationRef: ref, outcome: "observed",
  });
  const subject = record => record.sourceId && record.recordType === "source" ? record.sourceId
    : record.recordType === "package-manifest" ? record.manifestId : record.intakeId;
  await store.transact(async tx => {
    for (const [i, { payload }] of projected.sealed.entries()) {
      await sealIntakeFinding(tx, { sealId: `${ref}-seal-${i}`, operationRef: ref, payload, sealedAt: SEALED, releaseAt });
    }
    if (publish) await applyIntakeCreate(tx, {
      operationRef: ref, type: "records.create", records: projected.publicRecords, evidenceRef: null,
      expectedHeads: Object.fromEntries(projected.publicRecords.map(record => [subject(record), null])),
    }, { authorizer, actor, capability: run, action: "intake.run",
      identity: { actorId: actor.id, capabilityId: run.id }, clock: () => SEALED });
  });
  return projected.sealed.map(row => row.payload);
}

/** What is still sealed, seen by taking it out and rolling that back. Tests only: no such API exists. */
async function sealed(store) {
  let ids;
  const undo = new Error("undo");
  await assert.rejects(store.transact(async tx => {
    ids = (await consumeDueIntakeFindings(tx, { now: LONG_AFTER })).map(row => row.payload.findingId ?? row.sealId);
    throw undo;
  }), error => error === undo);
  return ids;
}
async function published(store) {
  return (await store.read(reader => reader.listRevisions(0, 1000))).filter(row => row.recordType === "finding").map(row => row.record);
}
const claimOf = (store, ref) => store.read(reader => intakeClaim(reader, ref));

/** The store commits, but its reply is lost. */
const lossy = store => ({ ...store, async transact(fn) {
  await store.transact(fn);
  throw new PersistenceError("unavailable", MARKER, { private: MARKER });
} });

const adapters = [
  ["memory", async () => createMemoryStore()],
  ["PGlite", async () => openPostgresStore({ client: await openPglite(), ownsClient: true })],
];
if (process.env.TESSERA_PG_URL?.trim()) {
  const { sandbox } = await import("./support/persistence/real-postgres.mjs");
  adapters.push(["PostgreSQL", async t => (await sandbox(t)).store()]);
}

function suite(name, open) {
  const it = (title, body) => test(`intake release ${name}: ${title}`, async t => {
    const store = await open(t);
    if (name !== "PostgreSQL") t.after(() => store.close());
    await body(store, t);
  });

  it("nothing is released before the date; on the exact date and after it one is, naming its seal time", async store => {
    const [first] = await intake(store, "exact");
    const [second] = await intake(store, "after");
    const before = await store.read(dump);
    assert.deepEqual(await service(store, BEFORE).release(actor, release, { operationRef: "r-1" }),
      { status: "nothing-due", operationRef: "r-1" });
    assert.deepEqual(await store.read(dump), before);
    assert.equal(await claimOf(store, "r-1"), null, "an empty answer leaves no claim");

    // The same reference is still free, and works at the exact instant.
    const exact = await service(store, DUE).release(actor, release, { operationRef: "r-1" });
    const later = await service(store, AFTER).release(actor, release, { operationRef: "r-2" });
    for (const [result, ref, at] of [[exact, "r-1", DUE], [later, "r-2", AFTER]]) {
      assert.equal(result.status, "succeeded");
      assert.equal(result.replayed, false);
      const { receipt } = result;
      assert.equal(receipt.type, "records.create");
      assert.equal(receipt.actorId, actor.id);
      assert.equal(receipt.capabilityId, release.id);
      assert.equal(receipt.committedAt, at);
      assert.equal(receipt.revisions.length, 1, "one Finding per operation");
      const [event] = await store.read(reader => reader.listEvents(receipt.events.first - 1, 1));
      assert.equal(event.evidenceRef, sealedAtEvidenceRef(SEALED));
      assert.equal(event.evidenceRef, `urn:tessera:intake-sealed-at:${SEALED}`);
      assert.equal(event.type, "record.created");
      const claim = await claimOf(store, ref);
      assert.equal(claim.settledAt, at);
      assert.equal(claim.receiptDigest, canonicalDigest(receipt), "the receipt is pinned on the claim");
      await store.read(async reader => assert.deepEqual(
        await verifyOperationReceipt(reader, await reader.operation(ref)), receipt));
    }
    const out = await published(store);
    assert.deepEqual(new Set(out.map(canonicalDigest)), new Set([first, second].map(canonicalDigest)), "published unchanged");
    assert.ok(out.every(record => validateFindingRecord(record).valid));
    assert.deepEqual(await sealed(store), []);
  });

  it("denial touches neither store nor queue, and no other grant substitutes for intake.release", async store => {
    await intake(store, "denied");
    let touched = 0;
    const guarded = { ...store, read() { touched++; throw new Error(MARKER); }, transact() { touched++; throw new Error(MARKER); } };
    for (const [who, what] of [
      [actor, run], [actor, records], [actor, archive], [actor, null], [actor, { ...release, id: "unknown" }],
      [{ id: "other-releaser" }, release], [undefined, release],
    ]) {
      code(await service(guarded).release(who, what, { operationRef: "d" }), "denied", "denied");
    }
    code(await service(guarded, DUE_2).release(actor, expiring, { operationRef: "d" }), "denied", "denied");
    const loud = { authorize() { throw new Error(MARKER); } };
    code(await service(guarded, AFTER, { authorizer: loud }).release(actor, release, { operationRef: "d" }), "failed", "internal");
    assert.equal(touched, 0);
    assert.equal((await sealed(store)).length, 1);
  });

  it("the grant is required again inside the transaction and at publication", async store => {
    await intake(store, "expiring");
    const before = await store.read(dump);
    // Expiry seen by the 2nd (transaction) and by the 3rd (publication) decision.
    for (const allowed of [1, 2]) {
      let reads = 0;
      const clock = () => ++reads <= allowed ? AFTER : DUE_2;
      code(await service(store, clock).release(actor, expiring, { operationRef: "e" }), "denied", "denied");
      assert.equal(reads, allowed + 1);
      assert.deepEqual(await store.read(dump), before);
      assert.equal(await claimOf(store, "e"), null);
      assert.equal((await sealed(store)).length, 1);
    }
    // An authorizer that changes its mind about who is calling.
    for (const allowed of [1, 2]) {
      let calls = 0;
      const shifting = { authorize: () => ({ allowed: true, actorId: ++calls <= allowed ? "a" : "b", capabilityId: "c" }) };
      code(await service(store, AFTER, { authorizer: shifting }).release(actor, release, { operationRef: "e" }), "denied", "denied");
      assert.equal((await sealed(store)).length, 1);
    }
  });

  it("time is the service's alone: requests are closed and a bad or backward clock releases nothing", async store => {
    await intake(store, "clock");
    const now = service(store, BEFORE);
    for (const bad of [
      null, [], "r", {}, { operationRef: "" }, { operationRef: "-r" }, { operationRef: "r\n" }, { operationRef: 1 },
      { operationRef: "r", now: LONG_AFTER }, { operationRef: "r", at: LONG_AFTER }, { operationRef: "r", sealId: "clock-seal-0" },
      { operationRef: "r", [Symbol("now")]: LONG_AFTER }, { get operationRef() { throw new Error(MARKER); } },
    ]) {
      const result = await now.release(actor, release, bad);
      code(result, "invalid", "invalid-request");
      assert.equal(result.operationRef, null);
    }
    for (const bad of ["", "2026-03-05", "2026-02-30T00:00:00.000Z", LONG_AFTER + "\n", 5, undefined]) {
      code(await service(store, () => bad).release(actor, release, { operationRef: "r" }), "failed", "integrity");
    }
    let reads = 0;
    code(await service(store, () => ++reads < 3 ? AFTER : BEFORE).release(actor, release, { operationRef: "r" }), "unavailable", "unavailable");
    assert.equal(reads, 3);
    assert.equal((await sealed(store)).length, 1);
    assert.deepEqual(await published(store), []);
  });

  it("an empty queue, a pending one and an emptied one are indistinguishable", async store => {
    const ask = (operationRef, at = BEFORE) => service(store, at).release(actor, release, { operationRef });
    const answers = [await ask("q")];
    await intake(store, "queue");
    const snapshot = await store.read(dump);
    answers.push(await ask("q"));
    assert.deepEqual(await store.read(dump), snapshot);
    assert.equal((await ask("taken", AFTER)).status, "succeeded");
    answers.push(await ask("q", AFTER));
    for (const answer of answers) assert.deepEqual(answer, { status: "nothing-due", operationRef: "q" });
    assert.equal(await claimOf(store, "q"), null);
  });

  it("each operation takes one Finding, oldest date first, and a repeat takes none", async store => {
    const [late] = await intake(store, "late", { releaseAt: DUE_2 });
    const early = await intake(store, "early", { facts: ["a", "b"] });
    const api = service(store, LONG_AFTER);
    const results = [];
    for (const operationRef of ["o-1", "o-2", "o-3"]) {
      results.push(await api.release(actor, release, { operationRef }));
      const state = await store.read(dump);
      const queue = await sealed(store);
      assert.equal(queue.length, 3 - results.length);
      assert.deepEqual(await api.release(actor, release, { operationRef }), { ...results.at(-1), replayed: true });
      assert.deepEqual(await store.read(dump), state);
      assert.deepEqual(await sealed(store), queue);
    }
    assert.deepEqual(results.map(result => result.receipt.revisions[0].subjectId), [...early.map(r => r.findingId), late.findingId]);
    assert.equal((await api.release(actor, release, { operationRef: "o-4" })).status, "nothing-due");
  });

  it("two concurrent releases never share or lose a Finding", async store => {
    const race = refs => Promise.all(refs.map(operationRef => service(store).release(actor, release, { operationRef })));
    await intake(store, "single");
    const one = await race(["c-1", "c-2"]);
    assert.deepEqual(one.map(result => result.status).sort(), ["nothing-due", "succeeded"]);
    await intake(store, "double", { facts: ["a", "b"] });
    const two = await race(["c-3", "c-4"]);
    assert.deepEqual(two.map(result => result.status), ["succeeded", "succeeded"]);
    assert.notEqual(two[0].receipt.revisions[0].subjectId, two[1].receipt.revisions[0].subjectId);
    // The same reference twice: one release and its replay, and the second Finding stays sealed.
    await intake(store, "same", { facts: ["a", "b"] });
    const same = await race(["c-5", "c-5"]);
    assert.deepEqual(same.map(result => result.replayed).sort(), [false, true]);
    assert.deepEqual(same[0].receipt, same[1].receipt);
    assert.equal((await sealed(store)).length, 1);
    assert.equal((await published(store)).length, 4);
  });

  it("any failure before COMMIT returns the Finding to the sealed area", async store => {
    const [finding] = await intake(store, "rollback");
    const before = await store.read(dump);
    const injected = [
      // After all public and private writes, before COMMIT.
      { ...store, transact: fn => store.transact(async tx => { await fn(tx); throw new Error(MARKER); }) },
      { ...store, transact: fn => store.transact(async tx => {
        await fn(tx);
        throw new PersistenceError("unavailable", MARKER, { private: MARKER });
      }) },
    ];
    for (const [i, broken] of injected.entries()) {
      code(await service(broken).release(actor, release, { operationRef: "b" }), ["failed", "unavailable"][i], ["internal", "unavailable"][i]);
      assert.deepEqual(await store.read(dump), before);
      assert.equal(await claimOf(store, "b"), null);
      assert.deepEqual(await sealed(store), [finding.findingId]);
    }
    // Limits refuse publication after consumption.
    code(await service(store, AFTER, { limits: { maxRecordBytes: 10 } }).release(actor, release, { operationRef: "b" }), "invalid", "limit-exceeded");
    code(await service(store, AFTER, { workLimit: 1 }).release(actor, release, { operationRef: "b" }), "invalid", "limit-exceeded");
    assert.deepEqual(await store.read(dump), before);
    assert.deepEqual(await sealed(store), [finding.findingId]);
    const retry = await service(store).release(actor, release, { operationRef: "b" });
    assert.equal(retry.replayed, false);
    assert.equal(retry.receipt.revisions[0].subjectId, finding.findingId);
  });

  it("a payload that is not a publishable Finding Record stays sealed and is not quoted", async store => {
    await store.transact(tx => sealIntakeFinding(tx,
      { sealId: "bad", operationRef: "bad", payload: { note: MARKER }, sealedAt: SEALED, releaseAt: DUE }));
    const before = await store.read(dump);
    code(await service(store).release(actor, release, { operationRef: "v" }), "failed", "integrity");
    assert.deepEqual(await store.read(dump), before);
    assert.deepEqual(await sealed(store), ["bad"]);
  });

  it("a Finding whose manifest was never published stays sealed", async store => {
    const [finding] = await intake(store, "unpinned", { publish: false });
    code(await service(store).release(actor, release, { operationRef: "u" }), "invalid", "invalid-record");
    assert.deepEqual(await sealed(store), [finding.findingId]);
    assert.deepEqual(await store.read(reader => reader.counts()), { revisions: 0, subjects: 0, operations: 0, events: 0 });
  });

  it("a seal time after the trusted clock is refused", async store => {
    await store.transact(async tx => {
      const [{ payload }] = projectIntake({ files: [], scannerVersion: "s", policyDigest: hash("p"), timestamp: SEALED,
        embargoUntil: DUE, outcome: "observed" }).sealed;
      await sealIntakeFinding(tx, { sealId: "future", operationRef: "future", payload, sealedAt: DUE_2, releaseAt: DUE });
    });
    code(await service(store, AFTER).release(actor, release, { operationRef: "f" }), "failed", "integrity");
    assert.equal((await sealed(store)).length, 1);
  });

  it("references of another caller, claim or operation conflict without consuming", async store => {
    const [first, second] = await intake(store, "conflict", { facts: ["a", "b"] });
    const done = await service(store).release(actor, release, { operationRef: "k" });
    const before = await store.read(dump);
    const other = { ...grant("other-grant", ["intake.release"]), actorId: "other-releaser" };
    const otherAuth = createAuthorizer([other, release, grant("second-grant", ["intake.release"])]);
    const asOther = service(store, AFTER, { authorizer: otherAuth });
    code(await asOther.release({ id: "other-releaser" }, other, { operationRef: "k" }), "conflict", "operation-ref-reused");
    code(await asOther.release(actor, grant("second-grant", ["intake.release"]), { operationRef: "k" }), "denied", "denied");
    // The intake's own public operation, and a claim made for something else.
    code(await service(store).release(actor, release, { operationRef: "conflict" }), "conflict", "operation-ref-reused");
    await store.transact(tx => claimIntake(tx, { operationRef: "running", requestDigest: hash("running"), at: SEALED }));
    code(await service(store).release(actor, release, { operationRef: "running" }), "conflict", "operation-ref-reused");
    assert.deepEqual(await store.read(dump), before);
    assert.equal(done.receipt.revisions[0].subjectId, first.findingId);
    assert.deepEqual(await sealed(store), [second.findingId]);
  });

  it("a Finding already in the public store conflicts and stays sealed", async store => {
    const [finding] = await intake(store, "twice");
    await store.transact(tx => applyIntakeCreate(tx, {
      operationRef: "early", type: "records.create", records: [finding], expectedHeads: { [finding.findingId]: null },
    }, { authorizer, actor, capability: run, action: "intake.run", identity: { actorId: actor.id, capabilityId: run.id }, clock: () => SEALED }));
    const before = await store.read(dump);
    code(await service(store).release(actor, release, { operationRef: "t" }), "conflict", "revision-exists");
    assert.deepEqual(await store.read(dump), before);
    assert.equal(await claimOf(store, "t"), null);
    assert.deepEqual(await sealed(store), [finding.findingId]);
  });

  it("a lost COMMIT reply is read back, and a repeat never takes the next Finding", async store => {
    const [first, second] = await intake(store, "lost", { facts: ["a", "b"] });
    const recovered = await service(lossy(store)).release(actor, release, { operationRef: "l" });
    assert.equal(recovered.status, "succeeded");
    assert.equal(recovered.replayed, true);
    assert.equal(recovered.receipt.revisions[0].subjectId, first.findingId);
    const before = await store.read(dump);
    // The caller lost the reply as well, much later and after a clock change.
    assert.deepEqual(await service(store, LONG_AFTER).release(actor, release, { operationRef: "l" }), recovered);
    assert.deepEqual(await service(lossy(store)).release(actor, release, { operationRef: "l" }), recovered);
    assert.deepEqual(await store.read(dump), before);
    assert.deepEqual(await sealed(store), [second.findingId]);

    // Read-back also unavailable: the outcome is unknown, and repeating the reference settles it.
    const blind = { ...lossy(store), read: async () => { throw new PersistenceError("unavailable", MARKER); } };
    code(await service(blind).release(actor, release, { operationRef: "m" }), "unavailable", "unavailable");
    assert.deepEqual(await sealed(store), []);
    const [third] = await intake(store, "third");
    const settled = await service(store).release(actor, release, { operationRef: "m" });
    assert.equal(settled.replayed, true);
    assert.equal(settled.receipt.revisions[0].subjectId, second.findingId);
    assert.deepEqual(await sealed(store), [third.findingId]);
  });

  it("read-back and replay need a current grant", async store => {
    await intake(store, "replay-auth");
    let reads = 0;
    // The grant expires between COMMIT and the read-back: the write's own uncertain answer stands.
    const clock = () => ++reads <= 3 ? AFTER : DUE_2;
    code(await service(lossy(store), clock).release(actor, expiring, { operationRef: "p" }), "unavailable", "unavailable");
    assert.equal(reads, 4);
    code(await service(store, DUE_2).release(actor, expiring, { operationRef: "p" }), "denied", "denied");
    assert.equal((await service(store, AFTER).release(actor, expiring, { operationRef: "p" })).replayed, true);
  });

  it("replay refuses a receipt whose public effects were changed", async store => {
    await intake(store, "tamper");
    await service(store).release(actor, release, { operationRef: "x" });
    const { read } = store;
    const corrupt = { ...lossy(store), read: fn => read(reader => fn(new Proxy(reader, {
      get: (target, key) => key === "listEvents"
        ? async (...args) => (await target.listEvents(...args)).map(event => ({ ...event, evidenceRef: null })) : target[key],
    }))) };
    const result = await service(corrupt).release(actor, release, { operationRef: "x" });
    assert.notEqual(result.status, "succeeded");
    assert.ok(!JSON.stringify(result).includes(MARKER));
  });

  it("nothing sealed is visible before release; afterwards it is a normal archived record", async (store, t) => {
    const [finding] = await intake(store, "visible");
    const backup = () => createArchiveService({ store, authorizer, clock: () => AFTER }).exportArchive(actor, archive);
    const search = () => store.read(async reader => [
      await discover(reader, { kind: "head", id: finding.findingId }),
      await discover(reader, { kind: "type", recordType: "finding" }),
      await discover(reader, { kind: "inbound", targetKind: "subject", id: finding.manifest.manifestId }),
    ]);
    const status = ref => createOperations({ store, authorizer }).status(ref);
    const leaks = async () => {
      await service(store, BEFORE).release(actor, release, { operationRef: "s" });
      const seen = JSON.stringify([await search(), await backup(), await store.read(dump), await status("s")]);
      return [MARKER, finding.findingId, finding.revisionId, "visible-seal-0", DUE, "sealed"].filter(text => seen.includes(text));
    };
    // The queried ids are not echoed by an empty page.
    assert.deepEqual(await leaks(), []);
    assert.equal((await service(store).release(actor, release, { operationRef: "s" })).status, "succeeded");
    const [head, type] = await search();
    assert.deepEqual(head.items[0].record, finding);
    assert.equal(type.items.length, 1);
    const result = await backup();
    const contents = readArchive(result.archive);
    assert.equal(contents.events.at(-1).evidenceRef, sealedAtEvidenceRef(SEALED));
    assert.ok(!JSON.stringify(contents).includes("visible-seal-0"), "the seal id stays private");

    // In a restored store the reference belongs to the public operation; it never takes another Finding.
    const target = createMemoryStore();
    t.after(() => target.close());
    assert.equal((await createArchiveService({ store: target, authorizer, clock: () => AFTER }).importArchive(actor, archive, result.archive)).status, "succeeded");
    await intake(target, "restored");
    code(await service(target).release(actor, release, { operationRef: "s" }), "conflict", "operation-ref-reused");
    assert.equal((await sealed(target)).length, 1);
  });

  it("the service exposes release alone and no public module exports it", async store => {
    assert.deepEqual(Object.keys(service(store)), ["release"]);
    for (const key of ["createIntakeRelease", "sealedAtEvidenceRef"]) assert.equal(Object.hasOwn(publicApi, key), false);
    assert.throws(() => service(store, AFTER, { workLimit: 0 }), RangeError);
    assert.throws(() => service(store, AFTER, { limits: { maxRecordBytes: 0 } }), RangeError);
    await assert.rejects(async () => sealedAtEvidenceRef("yesterday"), { code: "integrity" });
  });
}

for (const [name, open] of adapters) suite(name, open);

test("a serialization retry decides and claims again and still releases one Finding", async t => {
  const client = await openPglite();
  let fail = 0;
  const flaky = { ...client, transaction: fn => client.transaction(async tx => {
    const result = await fn(tx);
    if (fail > 0) { fail--; throw Object.assign(new Error(MARKER), { code: "40001" }); }
    return result;
  }) };
  const store = await openPostgresStore({ client: flaky, ownsClient: true });
  t.after(() => store.close());
  const [, second] = await intake(store, "flaky", { facts: ["a", "b"] });
  fail = 2;
  let reads = 0;
  const result = await service(store, () => { reads++; return AFTER; }).release(actor, release, { operationRef: "z" });
  assert.equal(result.replayed, false);
  assert.equal(reads, 1 + 3 * 2, "every attempt authorizes twice");
  assert.deepEqual(await sealed(store), [second.findingId]);
});
