// Private intake state (src/persistence/intake-state.ts) on the memory store, on the
// PostgreSQL adapter over PGlite, and on a live PostgreSQL when TESSERA_PG_URL is set.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import * as publicApi from "../dist/persistence/index.js";
import * as intakeState from "../dist/persistence/intake-state.js";
import { createArchiveService } from "../dist/persistence/export.js";
import { createMemoryStore } from "../dist/persistence/memory-store.js";
import { MIGRATIONS, openPostgresStore } from "../dist/persistence/postgres/index.js";
import { PRIVATE_MIGRATIONS } from "../dist/persistence/postgres/migrations.js";
import { sha256Hex } from "../dist/persistence/jcs.js";
import { dump, writeOne } from "./support/persistence/conformance.mjs";
import { openPglite } from "./support/persistence/pglite.mjs";

const {
  claimIntake, consumeDueIntakeFindings, intakeClaim, intakeProgress, INTAKE_STATE_LIMITS, recordIntakeProgress,
  reusableIntakeCheckpoint, saveIntakeCheckpoint, sealIntakeFinding, settleIntake,
} = intakeState;

const MARKER = "EMBARGO-MARKER-7f3a91";
const BASE = Date.UTC(2026, 0, 1);
const T = (ms) => new Date(BASE + ms).toISOString();
const D = (text) => sha256Hex(text);
const failsWith = (code, message = /./) => (error) => {
  assert.equal(error?.name, "PersistenceError");
  assert.equal(error.code, code);
  assert.match(error.message, message);
  assert.ok(!JSON.stringify([error.message, error.details ?? null]).includes(MARKER), "an error quoted private content");
  return true;
};
const claimOf = (operationRef, seed = operationRef, at = T(0)) => ({ operationRef, requestDigest: D(seed), at });
const claim = (store, ...args) => store.transact((tx) => claimIntake(tx, claimOf(...args)));
const consume = (store, input) => store.transact((tx) => consumeDueIntakeFindings(tx, input));
const sealOf = (sealId, releaseAt, payload = { note: MARKER, sealId }) =>
  ({ sealId, operationRef: "op-seal", payload, sealedAt: T(0), releaseAt });
const progressOf = (operationRef, path, bytesDone = 1, extra = {}) =>
  ({ ...claimOf(operationRef), path, state: "hashing", bytesDone, bytesTotal: 2 ** 42, ...extra });
const checkpointOf = (operationRef, path, extra = {}) => ({
  ...claimOf(operationRef), path, sha256: D("content"), size: 7, scannerVersion: "scanner-1.0.0", policyDigest: D("policy"),
  result: { imports: ["os.system"], note: MARKER }, ...extra,
});
const lookupOf = (operationRef, path, extra = {}) => ({
  operationRef, requestDigest: D(operationRef), path, sha256: D("content"), scannerVersion: "scanner-1.0.0",
  policyDigest: D("policy"), ...extra,
});

const dirs = [];
after(async () => { for (const dir of dirs) await rm(dir, { recursive: true, force: true }); });

const HANDLE_KEYS = ["appendEvents", "appendOperation", "appendRevisions", "counts", "discover", "existingRevisions", "head",
  "heads", "listEvents", "listOperations", "listRevisions", "operation", "revision"];
const EXPORTS = ["INTAKE_STATE_LIMITS", "INTAKE_TOKEN_PATTERN", "bindIntakeState", "claimIntake", "consumeDueIntakeFindings",
  "copyMemoryIntakeState", "emptyMemoryIntakeState", "intakeCallsSettled", "intakeClaim", "intakeProgress", "memoryIntakeBackend",
  "recordIntakeProgress", "reusableIntakeCheckpoint", "saveIntakeCheckpoint", "sealIntakeFinding", "settleIntake"];

test("intake state: the module offers no way to read or list seals and nothing is exported publicly", () => {
  assert.deepEqual(Object.keys(intakeState).sort(), [...EXPORTS].sort());
  assert.deepEqual(Object.keys(publicApi).filter((name) => /intake|seal|private/i.test(name)), []);
  assert.deepEqual(MIGRATIONS.map((m) => m.name), ["records-ledger-history", "discovery", "target-ordered-inbound"]);
  assert.ok(Object.isFrozen(INTAKE_STATE_LIMITS));
  assert.deepEqual(INTAKE_STATE_LIMITS, {
    maxFilesPerClaim: 100_000, maxPathBytes: 4096, maxCheckpointResultBytes: 65_536, maxSealedPayloadBytes: 1_048_576,
    maxConsume: 1000, defaultConsume: 100,
  });
});

/**
 * open(t) returns { store, fill?, leaked? }.
 * fill(operationRef, n) creates n progress rows quickly; leaked() counts public rows naming MARKER.
 */
function suite(name, open) {
  const it = (title, body) => test(`${name}: ${title}`, async (t) => body(await open(t), t));

  it("a reference is claimed once, replayed for the same digest and refused for another", async ({ store }) => {
    const first = await claim(store, "op-1");
    assert.deepEqual(first, { outcome: "claimed", claim: { operationRef: "op-1", requestDigest: D("op-1"), claimedAt: T(0), settledAt: null } });
    assert.deepEqual(await claim(store, "op-1", "op-1", T(5)), { outcome: "existing", claim: first.claim });
    await assert.rejects(claim(store, "op-1", "other"), failsWith("operation-ref-reused"));
    assert.deepEqual(await store.read((reader) => intakeClaim(reader, "op-1")), first.claim);
    assert.equal(await store.read((reader) => intakeClaim(reader, "op-none")), null);
    for (const bad of [{ operationRef: "", requestDigest: D("x"), at: T(0) }, { operationRef: "op", requestDigest: "x", at: T(0) },
      { operationRef: "op", requestDigest: D("x"), at: "2026-01-01" }, { operationRef: "op", requestDigest: D("x"), at: "2026-02-30T00:00:00.000Z" },
      { operationRef: "op", requestDigest: D("x"), at: T(0), extra: 1 }, null]) {
      await assert.rejects(store.transact((tx) => claimIntake(tx, bad)), failsWith("invalid-request"));
    }
  });

  it("concurrent claims have one winner, across transactions and inside one", async ({ store }) => {
    const same = await Promise.all(Array.from({ length: 8 }, (_, i) => claim(store, "op-c", "op-c", T(i))));
    assert.equal(same.filter((r) => r.outcome === "claimed").length, 1);
    assert.equal(new Set(same.map((r) => r.claim.claimedAt)).size, 1);
    const rivals = await Promise.allSettled(["a", "b", "c"].map((seed) => claim(store, "op-d", seed)));
    assert.deepEqual(rivals.map((r) => r.status).sort(), ["fulfilled", "rejected", "rejected"]);
    for (const r of rivals) if (r.status === "rejected") failsWith("operation-ref-reused")(r.reason);
    const inside = await store.transact((tx) => Promise.all([claimIntake(tx, claimOf("op-e")), claimIntake(tx, claimOf("op-e"))]));
    assert.deepEqual(inside.map((r) => r.outcome), ["claimed", "existing"]);
  });

  it("a failed transaction leaves no claim, progress, checkpoint, seal or consumption behind", async ({ store }) => {
    const before = await store.read(dump);
    await assert.rejects(store.transact(async (tx) => {
      await claimIntake(tx, claimOf("op-r"));
      await recordIntakeProgress(tx, { ...progressOf("op-r", "a.bin"), at: T(1) });
      await saveIntakeCheckpoint(tx, { ...checkpointOf("op-r", "a.bin"), at: T(1) });
      await sealIntakeFinding(tx, sealOf("seal-r", T(0)));
      await writeOne(tx);
      assert.equal((await intakeProgress(tx, "op-r")).length, 1);
      const settled = await settleIntake(tx, { ...claimOf("op-r", "op-r", T(2)), receiptDigest: D("receipt") });
      assert.equal(settled.receiptDigest, D("receipt"));
      throw new Error("boom");
    }), /boom/);
    assert.deepEqual(await store.read(dump), before);
    assert.equal(await store.read((reader) => intakeClaim(reader, "op-r")), null);
    assert.deepEqual(await store.read((reader) => intakeProgress(reader, "op-r")), []);
    assert.deepEqual(await consume(store, { now: T(10 ** 9) }), []);
    assert.equal((await claim(store, "op-r")).outcome, "claimed");
    assert.equal(await store.read((reader) => reusableIntakeCheckpoint(reader, lookupOf("op-r", "a.bin"))), null);

    // A consume that is rolled back took nothing out.
    assert.equal(await store.transact((tx) => sealIntakeFinding(tx, sealOf("seal-r", T(0)))), "sealed");
    await assert.rejects(store.transact(async (tx) => {
      assert.equal((await consumeDueIntakeFindings(tx, { now: T(0) })).length, 1);
      assert.deepEqual(await consumeDueIntakeFindings(tx, { now: T(0) }), []);
      throw new Error("publish failed");
    }), /publish failed/);
    assert.deepEqual((await consume(store, { now: T(0) })).map((s) => s.sealId), ["seal-r"]);
    assert.deepEqual(await consume(store, { now: T(0) }), []);
  });

  it("per-file progress is replaced per path, validated and bounded", async ({ store, fill }) => {
    await claim(store, "op-p");
    const edge = "é".repeat(INTAKE_STATE_LIMITS.maxPathBytes / 2);
    await store.transact(async (tx) => {
      for (const path of ["b/model.safetensors", "a.gguf", edge]) await recordIntakeProgress(tx, { ...progressOf("op-p", path), at: T(1) });
      await recordIntakeProgress(tx, { ...progressOf("op-p", "a.gguf", 2 ** 42, { state: "scanned" }), at: T(2) });
    });
    const rows = await store.read((reader) => intakeProgress(reader, "op-p"));
    assert.equal(rows.length, 3);
    assert.deepEqual(rows.find((row) => row.path === "a.gguf"),
      { path: "a.gguf", state: "scanned", bytesDone: 2 ** 42, bytesTotal: 2 ** 42, at: T(2) });
    assert.deepEqual(rows.map((row) => D(row.path)), rows.map((row) => D(row.path)).sort());
    const record = (input) => store.transact((tx) => recordIntakeProgress(tx, { ...input, at: T(3) }));
    await assert.rejects(record(progressOf("op-p", edge + "a")), failsWith("limit-exceeded"));
    await assert.rejects(record(progressOf("op-p", "x".repeat(4097))), (error) =>
      failsWith("limit-exceeded")(error) && assert.deepEqual(error.details, { limit: "maxPathBytes", max: 4096 }) === undefined);
    for (const bad of [progressOf("op-p", "a\0b"), progressOf("op-p", ""), progressOf("op-p", "\ud800"), progressOf("op-p", "a", 2 ** 42 + 1),
      progressOf("op-p", "a", -1), progressOf("op-p", "a", 1.5), progressOf("op-p", "a", 1, { bytesTotal: 2 ** 53 }),
      progressOf("op-p", "a", 1, { state: "not a token" }), progressOf("op-unclaimed", "a"), progressOf("op-p", "a", 1, { more: 1 })]) {
      await assert.rejects(record(bad), failsWith("invalid-request"));
    }
    await assert.rejects(record({ ...progressOf("op-p", "a"), requestDigest: D("other") }), failsWith("operation-ref-reused"));
    assert.equal((await store.read((reader) => intakeProgress(reader, "op-p"))).length, 3);

    // The row limit: the last allowed row is stored, the next new path is refused, an existing one still updates.
    const max = INTAKE_STATE_LIMITS.maxFilesPerClaim;
    await fill("op-p", max - 4);
    await record(progressOf("op-p", "last"));
    await assert.rejects(record(progressOf("op-p", "one-too-many")), (error) =>
      failsWith("limit-exceeded")(error) && assert.deepEqual(error.details, { limit: "maxFilesPerClaim", max }) === undefined);
    await record(progressOf("op-p", "last", 2));
    assert.equal((await store.read((reader) => intakeProgress(reader, "op-p"))).length, max);
  });

  it("a checkpoint is reused only for the same hash, scanner version and policy", async ({ store }) => {
    await claim(store, "op-k");
    await store.transact((tx) => saveIntakeCheckpoint(tx, { ...checkpointOf("op-k", "w.pkl"), at: T(1) }));
    const lookup = (extra, handle = "read") => store[handle]((h) => reusableIntakeCheckpoint(h, lookupOf("op-k", "w.pkl", extra)));
    const stored = { path: "w.pkl", sha256: D("content"), size: 7, scannerVersion: "scanner-1.0.0", policyDigest: D("policy"),
      result: { imports: ["os.system"], note: MARKER }, at: T(1) };
    assert.deepEqual(await lookup({}), stored);
    assert.deepEqual(await lookup({}, "transact"), stored);
    assert.equal(await lookup({ sha256: D("changed") }), null);
    assert.equal(await lookup({ scannerVersion: "scanner-1.0.1" }), null);
    assert.equal(await lookup({ policyDigest: D("policy-2") }), null);
    assert.equal(await lookup({ path: "other.pkl" }), null);
    assert.equal(await store.read((h) => reusableIntakeCheckpoint(h, lookupOf("op-unknown", "w.pkl"))), null);
    await assert.rejects(lookup({ requestDigest: D("other") }), failsWith("operation-ref-reused"));
    await assert.rejects(lookup({ sha256: "nope" }), failsWith("invalid-request"));

    // Saving again replaces: the old identity no longer matches.
    await store.transact((tx) => saveIntakeCheckpoint(tx, { ...checkpointOf("op-k", "w.pkl", { sha256: D("changed"), result: [1] }), at: T(2) }));
    assert.equal(await lookup({}), null);
    assert.deepEqual((await lookup({ sha256: D("changed") })).result, [1]);

    const save = (extra) => store.transact((tx) => saveIntakeCheckpoint(tx, { ...checkpointOf("op-k", "big", extra), at: T(3) }));
    await save({ result: "a".repeat(INTAKE_STATE_LIMITS.maxCheckpointResultBytes - 2) });
    await assert.rejects(save({ result: "a".repeat(INTAKE_STATE_LIMITS.maxCheckpointResultBytes - 1) }), failsWith("limit-exceeded"));
    await assert.rejects(save({ result: undefined }), failsWith("invalid-request"));
    await assert.rejects(save({ size: -1 }), failsWith("invalid-request"));
    await assert.rejects(save({ requestDigest: D("other") }), failsWith("operation-ref-reused"));

    // Settling deletes progress and checkpoints, keeps the claim, and is idempotent.
    await store.transact((tx) => recordIntakeProgress(tx, { ...progressOf("op-k", "w.pkl"), at: T(3) }));
    const settled = await store.transact((tx) => settleIntake(tx, claimOf("op-k", "op-k", T(4))));
    assert.equal(settled.settledAt, T(4));
    // A legacy settlement cannot be retroactively bound to a supplied receipt.
    await assert.rejects(store.transact(tx => settleIntake(tx, {
      ...claimOf("op-k", "op-k", T(5)), receiptDigest: D("late"),
    })), failsWith("operation-ref-reused"));
    assert.deepEqual(await store.transact((tx) => settleIntake(tx, claimOf("op-k", "op-k", T(9)))), settled);
    assert.deepEqual(await store.read((reader) => intakeProgress(reader, "op-k")), []);
    assert.equal(await lookup({ sha256: D("changed") }), null);
    assert.deepEqual(await claim(store, "op-k"), { outcome: "existing", claim: settled });
    await assert.rejects(save({}), failsWith("invalid-request", /settled/));
    await assert.rejects(store.transact((tx) => settleIntake(tx, claimOf("op-k", "other"))), failsWith("operation-ref-reused"));
    await assert.rejects(store.transact((tx) => settleIntake(tx, claimOf("op-never"))), failsWith("invalid-request"));
  });

  it("a seal leaves only at or after its release time, once, in release order", async ({ store }) => {
    const seal = (...args) => store.transact((tx) => sealIntakeFinding(tx, sealOf(...args)));
    assert.equal(await seal("seal-1", T(1000)), "sealed");
    assert.deepEqual(await consume(store, { now: T(999) }), []);
    assert.deepEqual(await consume(store, { now: T(999), sealId: "seal-1" }), []);
    assert.deepEqual(await consume(store, { now: T(1000), sealId: "seal-unknown" }), []);
    assert.deepEqual(await consume(store, { now: T(1000) }), [{
      sealId: "seal-1", operationRef: "op-seal", payload: { note: MARKER, sealId: "seal-1" }, sealedAt: T(0), releaseAt: T(1000),
    }]);
    assert.deepEqual(await consume(store, { now: T(10 ** 9) }), []);

    // A replay of the same seal neither fails nor makes it consumable again; other content is refused.
    assert.equal(await seal("seal-1", T(1000)), "existing");
    assert.deepEqual(await consume(store, { now: T(10 ** 9) }), []);
    await assert.rejects(seal("seal-1", T(1000), { note: MARKER, other: true }), failsWith("operation-ref-reused"));
    await assert.rejects(seal("seal-1", T(1001)), failsWith("operation-ref-reused"));
    assert.equal(await seal("seal-2", T(50)), "sealed");
    assert.equal(await store.transact((tx) => sealIntakeFinding(tx, { ...sealOf("seal-2", T(50)), sealedAt: T(7) })), "existing");
    assert.deepEqual((await consume(store, { now: T(50), sealId: "seal-2" })).map((s) => s.sealedAt), [T(0)]);

    for (const [id, at] of [["seal-a", 30], ["seal-b", 10], ["seal-c", 20], ["seal-d", 10]]) await seal(id, T(at));
    assert.deepEqual((await consume(store, { now: T(25), limit: 2 })).map((s) => s.sealId), ["seal-b", "seal-d"]);
    assert.deepEqual((await consume(store, { now: T(25), limit: 2 })).map((s) => s.sealId), ["seal-c"]);
    assert.deepEqual((await consume(store, { now: T(29) })).map((s) => s.sealId), []);
    assert.deepEqual((await consume(store, { now: T(30), limit: 1 })).map((s) => s.sealId), ["seal-a"]);

    for (const limit of [0, 1.5, INTAKE_STATE_LIMITS.maxConsume + 1, "1"]) {
      await assert.rejects(consume(store, { now: T(0), limit }), failsWith("invalid-request"));
    }
    assert.deepEqual(await consume(store, { now: T(0), limit: INTAKE_STATE_LIMITS.maxConsume }), []);
    await assert.rejects(consume(store, { now: "now" }), failsWith("invalid-request"));
    await assert.rejects(consume(store, { now: T(0), sealId: "bad id" }), failsWith("invalid-request"));
    const size = INTAKE_STATE_LIMITS.maxSealedPayloadBytes;
    assert.equal(await seal("seal-big", T(0), "p".repeat(size - 2)), "sealed");
    assert.equal((await consume(store, { now: T(0) }))[0].payload.length, size - 2);
    await assert.rejects(seal("seal-over", T(0), "p".repeat(size - 1)), failsWith("limit-exceeded"));
    await assert.rejects(seal("seal-bad", T(0), () => MARKER), failsWith("invalid-request"));
    await assert.rejects(seal("seal-bad", "tomorrow"), failsWith("invalid-request"));
  });

  it("sealed and in-flight state is invisible to every public read and unreachable from a snapshot", async ({ store, leaked }) => {
    await store.transact((tx) => writeOne(tx));
    const before = await store.read(dump);
    const keys = { store: Object.keys(store).sort(), tx: [], reader: [] };
    await store.transact(async (tx) => {
      keys.tx = Object.keys(tx).sort();
      await claimIntake(tx, claimOf("op-n"));
      await recordIntakeProgress(tx, { ...progressOf("op-n", `${MARKER}/a.bin`), at: T(1) });
      await saveIntakeCheckpoint(tx, { ...checkpointOf("op-n", `${MARKER}/a.bin`), at: T(1) });
      await sealIntakeFinding(tx, sealOf("seal-n", T(10 ** 6)));
      // Inside the sealing transaction too, nothing public changes.
      assert.deepEqual(await dump(tx), before);
    });
    assert.deepEqual(keys.store, ["close", "kind", "read", "transact"]);
    assert.deepEqual(keys.tx, HANDLE_KEYS);
    const after = await store.read(async (reader) => {
      keys.reader = Object.keys(reader).sort();
      // A snapshot can neither seal nor consume, even when a seal is due.
      await assert.rejects(async () => consumeDueIntakeFindings(reader, { now: T(10 ** 7) }), failsWith("invalid-request", /writer/));
      await assert.rejects(async () => sealIntakeFinding(reader, sealOf("seal-x", T(0))), failsWith("invalid-request", /writer/));
      await assert.rejects(async () => claimIntake(reader, claimOf("op-x")), failsWith("invalid-request", /writer/));
      await assert.rejects(async () => settleIntake(reader, claimOf("op-n")), failsWith("invalid-request", /writer/));
      const found = [];
      for (const query of [{ kind: "head", id: "seal-n" }, { kind: "head", id: "op-n" }, { kind: "head", id: MARKER }]) {
        found.push(await reader.discover(query).catch((error) => ({ refused: error.code })));
      }
      return { dump: await dump(reader), found, operation: await reader.operation("op-n"), sealOperation: await reader.operation("op-seal") };
    });
    assert.deepEqual(keys.reader, HANDLE_KEYS.filter((key) => !key.startsWith("append")));
    assert.deepEqual(after.dump, before);
    assert.equal(after.operation, null);
    assert.equal(after.sealOperation, null);
    assert.ok(!JSON.stringify(after).includes(MARKER));
    assert.ok(!JSON.stringify(after).includes("seal-n"));
    if (leaked) assert.equal(await leaked(), 0);
    // Not due: still nothing comes out, and the conflict error names no content.
    assert.deepEqual(await consume(store, { now: T(10 ** 6 - 1) }), []);
    await assert.rejects(store.transact((tx) => sealIntakeFinding(tx, sealOf("seal-n", T(10 ** 6), MARKER))), failsWith("operation-ref-reused"));
    assert.deepEqual((await consume(store, { now: T(10 ** 6) })).map((s) => s.payload.note), [MARKER]);
    assert.deepEqual(await store.read(dump), before);
  });

  it("an archive export of a store holding private state carries none of it", async ({ store }) => {
    await store.transact(async (tx) => {
      await claimIntake(tx, claimOf("op-n"));
      await recordIntakeProgress(tx, { ...progressOf("op-n", `${MARKER}/a.bin`), at: T(1) });
      await saveIntakeCheckpoint(tx, { ...checkpointOf("op-n", `${MARKER}/a.bin`), at: T(1) });
      await sealIntakeFinding(tx, sealOf("seal-n", T(0)));
      await sealIntakeFinding(tx, sealOf("seal-later", T(10 ** 6)));
    });
    const actor = { id: "operator" };
    const grant = { actorId: actor.id, id: "backup", recordTypes: "*", actions: ["archive.export"] };
    const exported = await createArchiveService({ store, authorizer: publicApi.createAuthorizer([grant]), clock: () => T(5) })
      .exportArchive(actor, grant);
    assert.equal(exported.status, "succeeded", JSON.stringify(exported.error));
    assert.deepEqual(JSON.parse(exported.archive.manifest).files.map((file) => [file.lines, file.bytes]), [[0, 0], [0, 0], [0, 0]]);
    assert.deepEqual(Object.values(exported.archive.files), ["", "", ""]);
    for (const word of [MARKER, "seal-n", "seal-later", "op-n", "op-seal", "intake"]) {
      assert.ok(!JSON.stringify(exported).includes(word), word);
    }
    assert.deepEqual(await store.read((reader) => reader.counts()), { revisions: 0, subjects: 0, operations: 0, events: 0 });
  });

  it("a helper the transaction did not wait for still completes as a unit before the commit", async ({ store }) => {
    await claim(store, "op-u");
    await store.transact((tx) => recordIntakeProgress(tx, { ...progressOf("op-u", "a.bin"), at: T(1) }));
    await store.transact(async (tx) => {
      void settleIntake(tx, claimOf("op-u", "op-u", T(2)));
      void sealIntakeFinding(tx, sealOf("seal-u", T(0)));
    });
    assert.equal((await store.read((reader) => intakeClaim(reader, "op-u"))).settledAt, T(2));
    assert.deepEqual(await store.read((reader) => intakeProgress(reader, "op-u")), []);
    assert.deepEqual((await consume(store, { now: T(0) })).map((s) => s.sealId), ["seal-u"]);
  });

  it("helpers refuse a handle whose transaction has ended and anything that is not a handle", async ({ store }) => {
    let kept;
    await store.transact(async (tx) => { kept = tx; await claimIntake(tx, claimOf("op-h")); });
    await assert.rejects(async () => claimIntake(kept, claimOf("op-h2")), failsWith("unavailable"));
    await assert.rejects(async () => consumeDueIntakeFindings(kept, { now: T(0) }), failsWith("unavailable"));
    let snapshot;
    await store.read(async (reader) => { snapshot = reader; });
    await assert.rejects(async () => intakeClaim(snapshot, "op-h"), failsWith("unavailable"));
    for (const fake of [{}, null, store, { ...kept }]) {
      await assert.rejects(async () => intakeClaim(fake, "op-h"), failsWith("unavailable"));
      await assert.rejects(async () => consumeDueIntakeFindings(fake, { now: T(0) }), failsWith("unavailable"));
    }
    assert.equal(await store.read((reader) => intakeClaim(reader, "op-h2")), null);
    await store.close();
    await assert.rejects(async () => claim(store, "op-h3"), failsWith("unavailable"));
  });
}

// ---------------------------------------------------------------------------
// Adapters
// ---------------------------------------------------------------------------

const fillWithHelpers = (store) => async (operationRef, n) => {
  await store.transact(async (tx) => {
    for (let i = 0; i < n; i++) await recordIntakeProgress(tx, { ...progressOf(operationRef, `fill/${i}`), at: T(2) });
  });
};
// Seeding 10,000 rows statement by statement is slow on a database; the limit itself is still crossed through the helper.
const fillWithSql = (client) => (operationRef, n) => client.query(`INSERT INTO tessera_intake_files (kind, operation_ref, path_key, canonical)
SELECT 'progress', $1, 'fill-' || g, '{"at":"${T(1)}","bytesDone":0,"bytesTotal":0,"path":"fill/' || g || '","state":"hashing"}'
FROM generate_series(1, $2::int) AS g`, [operationRef, n]);
const leakedIn = (client) => async () => {
  let found = 0;
  for (const table of ["tessera_revisions", "tessera_operations", "tessera_events"]) {
    found += Number((await client.query(`SELECT count(*) AS n FROM ${table} WHERE canonical LIKE $1 OR operation_ref IN ('op-n', 'op-seal', 'seal-n')`,
      [`%${MARKER}%`])).rows[0].n);
  }
  for (const [table, column] of [["tessera_heads", "subject_id"], ["tessera_names", "name_key"], ["tessera_links", "target_key"]]) {
    found += Number((await client.query(`SELECT count(*) AS n FROM ${table} WHERE ${column} LIKE $1`, [`%${MARKER}%`])).rows[0].n);
  }
  return found;
};

suite("memory", async (t) => {
  const store = createMemoryStore();
  t.after(() => store.close());
  return { store, fill: fillWithHelpers(store) };
});

async function pglite(t, dir) {
  const client = await openPglite(dir);
  t.after(() => client.close());
  return client;
}
suite("postgres (PGlite)", async (t) => {
  const client = await pglite(t);
  const store = await openPostgresStore({ client });
  return { store, fill: fillWithSql(client), leaked: leakedIn(client) };
});

if (process.env.TESSERA_PG_URL?.trim()) {
  const { sandbox } = await import("./support/persistence/real-postgres.mjs");
  suite("postgres (live)", async (t) => {
    const fixture = await sandbox(t);
    const client = fixture.client();
    return { store: await fixture.store(), fill: fillWithSql(client), leaked: leakedIn(client) };
  });
}

test("memory: the helpers fill the row limit themselves and state is per store", async () => {
  const [store, other] = [createMemoryStore(), createMemoryStore()];
  await claim(store, "op-m");
  await fillWithHelpers(store)("op-m", INTAKE_STATE_LIMITS.maxFilesPerClaim);
  await assert.rejects(store.transact((tx) => recordIntakeProgress(tx, { ...progressOf("op-m", "extra"), at: T(2) })), failsWith("limit-exceeded"));
  // Checkpoints are counted separately from progress.
  await store.transact((tx) => saveIntakeCheckpoint(tx, { ...checkpointOf("op-m", "extra"), at: T(2) }));
  assert.equal(await other.read((reader) => intakeClaim(reader, "op-m")), null);
  assert.equal((await claim(other, "op-m", "different")).outcome, "claimed");
});

// ---------------------------------------------------------------------------
// PostgreSQL: restart and migration
// ---------------------------------------------------------------------------

const tables = async (client) => (await client.query(
  "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name")).rows.map((r) => r.table_name);
const PRIVATE_TABLES = ["tessera_intake_claims", "tessera_intake_files", "tessera_intake_sealed", "tessera_private_migrations"];
const privateOf = (names) => names.filter((n) => /intake|private/.test(n));
const recorded = async (client, table) => (await client.query(`SELECT version, name, sha256 FROM ${table} ORDER BY version`)).rows;

test("postgres restart: claims, progress, checkpoints, seals and consumption survive closing the database", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "tessera-intake-"));
  dirs.push(dir);
  let client = await openPglite(dir);
  let store = await openPostgresStore({ client, ownsClient: true });
  await store.transact(async (tx) => {
    await claimIntake(tx, claimOf("op-d"));
    await recordIntakeProgress(tx, { ...progressOf("op-d", "a.bin", 5), at: T(1) });
    await saveIntakeCheckpoint(tx, { ...checkpointOf("op-d", "a.bin"), at: T(1) });
    await sealIntakeFinding(tx, sealOf("seal-early", T(10)));
    await sealIntakeFinding(tx, sealOf("seal-late", T(20)));
  });
  assert.deepEqual((await consume(store, { now: T(10) })).map((s) => s.sealId), ["seal-early"]);
  await store.close();

  for (const migrate of [true, false]) {
    client = await openPglite(dir);
    store = await openPostgresStore({ client, ownsClient: true, migrate });
    assert.deepEqual(await claim(store, "op-d"), { outcome: "existing", claim: { operationRef: "op-d", requestDigest: D("op-d"), claimedAt: T(0), settledAt: null } });
    await assert.rejects(claim(store, "op-d", "other"), failsWith("operation-ref-reused"));
    assert.deepEqual((await store.read((reader) => intakeProgress(reader, "op-d"))).map((r) => [r.path, r.bytesDone]), [["a.bin", 5]]);
    assert.equal((await store.read((reader) => reusableIntakeCheckpoint(reader, lookupOf("op-d", "a.bin")))).size, 7);
    assert.equal(await store.read((reader) => reusableIntakeCheckpoint(reader, lookupOf("op-d", "a.bin", { scannerVersion: "scanner-2" }))), null);
    assert.equal(await store.transact((tx) => sealIntakeFinding(tx, sealOf("seal-early", T(10)))), "existing");
    assert.deepEqual(await consume(store, { now: T(19) }), []);
    if (!migrate) assert.deepEqual((await consume(store, { now: T(20) })).map((s) => [s.sealId, s.sealedAt]), [["seal-late", T(0)]]);
    await store.close();
  }
  client = await openPglite(dir);
  t.after(() => client.close());
  store = await openPostgresStore({ client });
  assert.deepEqual(await consume(store, { now: T(10 ** 9) }), []);
  // A consumed seal keeps no payload at rest.
  assert.deepEqual((await client.query("SELECT seal_id, canonical FROM tessera_intake_sealed ORDER BY seal_id")).rows,
    [{ seal_id: "seal-early", canonical: null }, { seal_id: "seal-late", canonical: null }]);
});

test("postgres migration: private tables appear with the first committed use, recorded on their own track", async (t) => {
  const client = await pglite(t);
  const store = await openPostgresStore({ client });
  const publicTables = await tables(client);
  const history = await recorded(client, "tessera_schema_migrations");
  assert.deepEqual(privateOf(publicTables), []);
  assert.equal(history.length, MIGRATIONS.length);

  // Reading creates nothing and sees empty state.
  assert.equal(await store.read((reader) => intakeClaim(reader, "op-1")), null);
  assert.deepEqual(await store.read((reader) => intakeProgress(reader, "op-1")), []);
  assert.equal(await store.read((reader) => reusableIntakeCheckpoint(reader, lookupOf("op-1", "a"))), null);
  assert.deepEqual(await tables(client), publicTables);

  // A first use that fails takes its DDL with it.
  await assert.rejects(store.transact(async (tx) => { await claimIntake(tx, claimOf("op-1")); throw new Error("boom"); }), /boom/);
  assert.deepEqual(await tables(client), publicTables);
  // So does one that only failed validation or found nothing to do.
  await assert.rejects(store.transact((tx) => claimIntake(tx, { operationRef: "op-1" })), failsWith("invalid-request"));
  assert.deepEqual(await tables(client), publicTables);

  assert.equal((await claim(store, "op-1")).outcome, "claimed");
  assert.deepEqual(privateOf(await tables(client)), PRIVATE_TABLES);
  assert.deepEqual((await tables(client)).filter((n) => !PRIVATE_TABLES.includes(n)), publicTables);
  assert.deepEqual(await recorded(client, "tessera_private_migrations"), PRIVATE_MIGRATIONS.map(({ version, name, sql }) =>
    ({ version, name, sha256: sha256Hex(sql) })));
  assert.deepEqual(await recorded(client, "tessera_schema_migrations"), history);
  assert.deepEqual(PRIVATE_MIGRATIONS.map((m) => [m.version, m.name]), [[1, "intake-private-state"]]);
  assert.equal(sha256Hex(PRIVATE_MIGRATIONS[0].sql), "4a82693056b339deeb90aa2c98a0696aad5eef49f9ded4deae49c6317ed071f0");
  assert.ok(Object.isFrozen(PRIVATE_MIGRATIONS) && Object.isFrozen(PRIVATE_MIGRATIONS[0]));
  for (const query of [
    "SELECT tgname FROM pg_trigger WHERE NOT tgisinternal",
    "SELECT proname FROM pg_proc WHERE pronamespace = 'public'::regnamespace",
    "SELECT relname FROM pg_class WHERE relkind IN ('S', 'v', 'm') AND relnamespace = 'public'::regnamespace",
    "SELECT rulename FROM pg_rules WHERE schemaname = 'public'",
  ]) assert.deepEqual((await client.query(query)).rows, [], query);

  // Opening again, with or without migrate, accepts the database and changes nothing.
  for (const migrate of [true, false]) {
    const again = await openPostgresStore({ client, migrate });
    assert.equal((await claim(again, "op-1")).outcome, "existing");
    assert.equal((await claim(again, `op-new-${migrate}`)).outcome, "claimed");
    assert.deepEqual(await recorded(client, "tessera_schema_migrations"), history);
    assert.equal((await recorded(client, "tessera_private_migrations")).length, 1);
  }
});

test("postgres migration: with migrate false an unapplied private schema refuses writers and reads as empty", async (t) => {
  const client = await pglite(t);
  await openPostgresStore({ client });
  const store = await openPostgresStore({ client, migrate: false });
  const before = await tables(client);
  await assert.rejects(claim(store, "op-1"), failsWith("integrity", /private migration 1 has not been applied/));
  await assert.rejects(consume(store, { now: T(0) }), failsWith("integrity", /not been applied/));
  assert.equal(await store.read((reader) => intakeClaim(reader, "op-1")), null);
  assert.deepEqual(await tables(client), before);
  // A snapshot that sees the history table but no row in it, as one older than the creating commit does, reads empty.
  await client.query("CREATE TABLE tessera_private_migrations (version integer PRIMARY KEY, name text NOT NULL, sha256 text NOT NULL)");
  assert.equal(await store.read((reader) => intakeClaim(reader, "op-1")), null);
  assert.deepEqual(await store.read((reader) => intakeProgress(reader, "op-1")), []);
  await assert.rejects(claim(store, "op-1"), failsWith("integrity", /not been applied/));
  assert.equal((await claim(await openPostgresStore({ client }), "op-1")).outcome, "claimed");
  assert.deepEqual(await store.read((reader) => intakeClaim(reader, "op-1")), { operationRef: "op-1", requestDigest: D("op-1"), claimedAt: T(0), settledAt: null });
  // The public store is unaffected by the refusal.
  await store.transact((tx) => writeOne(tx));
  assert.equal((await store.read((reader) => reader.counts())).revisions, 1);
});

test("postgres migration: a changed, newer or missing private migration record is refused", async (t) => {
  const client = await pglite(t);
  await claim(await openPostgresStore({ client }), "op-1");
  const [first] = await recorded(client, "tessera_private_migrations");
  // Each check uses a store that has not yet verified the private schema.
  const refused = async (message) => {
    for (const migrate of [true, false]) {
      const store = await openPostgresStore({ client, migrate });
      await assert.rejects(claim(store, "op-1"), failsWith("integrity", message));
      await assert.rejects(store.read((reader) => intakeClaim(reader, "op-1")), failsWith("integrity", message));
      await assert.rejects(consume(store, { now: T(0) }), failsWith("integrity", message));
    }
  };
  await client.query("UPDATE tessera_private_migrations SET sha256 = $1 WHERE version = 1", ["0".repeat(64)]);
  await refused(/private migration 1 differs/);
  await client.query("UPDATE tessera_private_migrations SET sha256 = $1 WHERE version = 1", [first.sha256]);
  await client.query("INSERT INTO tessera_private_migrations VALUES (2, 'future', $1)", [first.sha256]);
  await refused(/newer than this code/);
  await client.query("DELETE FROM tessera_private_migrations WHERE version = 1");
  await refused(/not contiguous/);
  await client.query("UPDATE tessera_private_migrations SET version = 1, name = $1", [first.name]);
  assert.equal((await claim(await openPostgresStore({ client }), "op-1")).outcome, "existing");
});

test("postgres rollback: a statement the database rejects fails the whole transaction", async (t) => {
  const client = await pglite(t);
  const store = await openPostgresStore({ client });
  await claim(store, "op-1");
  await client.query("ALTER TABLE tessera_intake_sealed ADD CONSTRAINT no_seals CHECK (seal_id <> 'seal-blocked')");
  await assert.rejects(store.transact(async (tx) => {
    await claimIntake(tx, claimOf("op-2"));
    await writeOne(tx);
    // Swallowing the failure must not let the rest commit.
    await sealIntakeFinding(tx, sealOf("seal-blocked", T(0))).catch(() => {});
  }), failsWith("integrity", /database rejected/));
  assert.equal(await store.read((reader) => intakeClaim(reader, "op-2")), null);
  assert.equal((await store.read((reader) => reader.counts())).revisions, 0);
  assert.equal((await claim(store, "op-2")).outcome, "claimed");
});
