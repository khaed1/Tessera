// Leases of private intake state (src/persistence/intake-state.ts, claimIntake.lease) on the
// memory store and on the PostgreSQL adapter over PGlite. Every clock here is the test's own:
// `at` is a deterministic instant, never Date.now().
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import * as intakeState from "../dist/persistence/intake-state.js";
import { createMemoryStore } from "../dist/persistence/memory-store.js";
import { openPostgresStore } from "../dist/persistence/postgres/index.js";
import { sha256Hex } from "../dist/persistence/jcs.js";
import { openPglite } from "./support/persistence/pglite.mjs";

const {
  claimIntake, consumeDueIntakeFindings, intakeClaim, intakeProgress, recordIntakeProgress, reusableIntakeCheckpoint,
  saveIntakeCheckpoint, sealIntakeFinding, settleIntake,
} = intakeState;
const L = claimIntake.lease;

const MARKER = "LEASE-MARKER-41c2";
const OWNERS = ["worker-a", "worker-b", "worker-c", "worker-1", "worker-2", "worker-3", "worker-4", "worker-5", "worker-6"];
const REF = "op-l";
const BASE = Date.UTC(2026, 0, 1);
const T = (ms) => new Date(BASE + ms).toISOString();
const D = (text) => sha256Hex(text);
const TTL = 60_000;
const HOLD = (36 * 60 + 20) * 60_000;

const dirs = [];
after(async () => { for (const dir of dirs) await rm(dir, { recursive: true, force: true }); });

/** A PersistenceError with the given code whose text and details carry no marker and no owner token. */
const failsWith = (code, message = /./) => (error) => {
  assert.equal(error?.name, "PersistenceError");
  assert.equal(error.code, code);
  assert.match(error.message, message);
  const text = JSON.stringify([error.message, error.details ?? null]);
  assert.ok(!text.includes(MARKER), "an error quoted private content");
  for (const owner of OWNERS) assert.ok(!text.includes(owner), "an error named a lease owner");
  return true;
};

const claimRef = (store, ref = REF) => store.transact((tx) => claimIntake(tx, { operationRef: ref, requestDigest: D(ref), at: T(0) }));
const acq = (store, owner, ms, extra = {}, ref = REF) => store.transact((tx) =>
  L.acquire(tx, { operationRef: ref, requestDigest: D(ref), owner, at: T(ms), ...extra }));
const hold = (owner, fence, ms, ref = REF) => ({ operationRef: ref, requestDigest: D(ref), owner, fence, at: T(ms) });
const run = (store, method, input) => store.transact((tx) => L[method](tx, input));
const progressAt = (owner, fence, ms, path = "a.bin", bytesDone = 1) =>
  ({ ...hold(owner, fence, ms), path, state: "hashing", bytesDone, bytesTotal: 2 ** 42 });
const checkpointAt = (owner, fence, ms, extra = {}) => ({
  ...hold(owner, fence, ms), path: "a.bin", sha256: D("content"), size: 7, scannerVersion: "scanner-1.0.0",
  policyDigest: D("policy"), result: { imports: ["os.system"], note: MARKER }, ...extra,
});
const reusable = (store, extra = {}) => store.read((reader) => reusableIntakeCheckpoint(reader, {
  operationRef: REF, requestDigest: D(REF), path: "a.bin", sha256: D("content"), scannerVersion: "scanner-1.0.0",
  policyDigest: D("policy"), ...extra,
}));

function suite(name, open) {
  const it = (title, body) => test(`${name}: ${title}`, async (t) => {
    const store = await open(t);
    t.after(() => store.close());
    return body(store, t);
  });

  it("the bounds are fixed and a first acquire grants fence 1 with the default ttl, showing only the grant", async (store) => {
    assert.deepEqual(L.limits, { defaultTtlMs: TTL, minTtlMs: 1000, maxTtlMs: 300_000, maxHoldMs: HOLD });
    await claimRef(store);
    const got = await acq(store, "worker-a", 0);
    assert.deepEqual(got, {
      outcome: "acquired", resumed: false, takenOver: false,
      lease: { operationRef: REF, owner: "worker-a", fence: 1, expiresAt: T(TTL) },
    });
    assert.deepEqual(Object.keys(await store.read((r) => intakeClaim(r, REF))).sort(),
      ["claimedAt", "operationRef", "requestDigest", "settledAt"]);
  });

  it("another owner sees only the expiry until the exact expiry instant, then takes over with the next fence", async (store) => {
    await claimRef(store);
    await acq(store, "worker-a", 0);
    assert.deepEqual(await acq(store, "worker-b", TTL - 1), { outcome: "active", expiresAt: T(TTL) });
    const taken = await acq(store, "worker-b", TTL);
    assert.equal(taken.outcome, "acquired");
    assert.equal(taken.takenOver, true);
    assert.equal(taken.resumed, false);
    assert.equal(taken.lease.fence, 2);
  });

  it("the holder is refused at the exact expiry instant for every write it could make", async (store) => {
    await claimRef(store);
    await acq(store, "worker-a", 0);
    await store.read((r) => L.assert(r,hold("worker-a", 1, TTL - 1)));
    await assert.rejects(store.read((r) => L.assert(r,hold("worker-a", 1, TTL))), failsWith("operation-ref-reused"));
    await assert.rejects(run(store, "renew", hold("worker-a", 1, TTL)), failsWith("operation-ref-reused"));
    await assert.rejects(run(store, "recordProgress", progressAt("worker-a", 1, TTL)), failsWith("operation-ref-reused"));
    await assert.rejects(run(store, "saveCheckpoint", checkpointAt("worker-a", 1, TTL)), failsWith("operation-ref-reused"));
    await assert.rejects(run(store, "settle", hold("worker-a", 1, TTL)), failsWith("operation-ref-reused"));
    assert.equal(await run(store, "relinquish", hold("worker-a", 1, TTL)), false);
  });

  it("a superseded holder cannot settle, write progress or checkpoints; racing settles have one winner", async (store) => {
    await claimRef(store);
    await acq(store, "worker-a", 0);
    await run(store, "recordProgress", progressAt("worker-a", 1, 1));
    await run(store, "saveCheckpoint", checkpointAt("worker-a", 1, 1));
    await acq(store, "worker-b", TTL);
    const late = TTL + 1;
    await assert.rejects(run(store, "recordProgress", progressAt("worker-a", 1, late)), failsWith("operation-ref-reused"));
    await assert.rejects(run(store, "saveCheckpoint", checkpointAt("worker-a", 1, late)), failsWith("operation-ref-reused"));
    await assert.rejects(store.read((r) => L.assert(r,hold("worker-a", 1, late))), failsWith("operation-ref-reused"));
    const [stale, current] = await Promise.allSettled([
      run(store, "settle", hold("worker-a", 1, TTL + 2)), run(store, "settle", hold("worker-b", 2, TTL + 2)),
    ]);
    assert.equal(stale.status, "rejected");
    failsWith("operation-ref-reused")(stale.reason);
    assert.equal(current.status, "fulfilled");
    assert.equal(current.value.settledAt, T(TTL + 2));
    assert.deepEqual(await store.read((r) => intakeProgress(r, REF)), []);
  });

  it("racing acquires have one grant and the rest see the live holder, across transactions and inside one", async (store) => {
    await claimRef(store);
    const owners = ["worker-1", "worker-2", "worker-3", "worker-4", "worker-5", "worker-6"];
    const got = await Promise.all(owners.map((owner) => acq(store, owner, 0)));
    assert.equal(got.filter((g) => g.outcome === "acquired").length, 1);
    assert.deepEqual(got.filter((g) => g.outcome === "active").map((g) => Object.keys(g).sort()),
      Array(5).fill(["expiresAt", "outcome"]));
    await claimRef(store, "op-l2");
    const inside = await store.transact((tx) => Promise.all(["worker-1", "worker-2"].map((owner) =>
      L.acquire(tx, { operationRef: "op-l2", requestDigest: D("op-l2"), owner, at: T(0) }))));
    assert.deepEqual(inside.map((g) => g.outcome), ["acquired", "active"]);
  });

  it("a retry by the holder resumes with the same fence and a new expiry", async (store) => {
    await claimRef(store);
    await acq(store, "worker-a", 0);
    const again = await acq(store, "worker-a", TTL / 2);
    assert.equal(again.outcome, "acquired");
    assert.equal(again.resumed, true);
    assert.equal(again.takenOver, false);
    assert.equal(again.lease.fence, 1);
    assert.equal(again.lease.expiresAt, T(TTL / 2 + TTL));
  });

  it("renewal keeps the fence and extends from its own time; the ttl bounds are inclusive and refuse outside", async (store) => {
    await claimRef(store);
    await acq(store, "worker-a", 0);
    assert.deepEqual(await run(store, "renew", hold("worker-a", 1, 30_000)),
      { operationRef: REF, owner: "worker-a", fence: 1, expiresAt: T(90_000) });
    for (const ttlMs of [999, 300_001, 1.5, "60000", 0, -1, null]) {
      await assert.rejects(run(store, "renew", { ...hold("worker-a", 1, 31_000), ttlMs }), failsWith("invalid-request"));
    }
    assert.equal((await run(store, "renew", { ...hold("worker-a", 1, 31_000), ttlMs: 1000 })).expiresAt, T(32_000));
    // 32 000 is the expiry instant of that renewal, so the holder must renew strictly before it.
    assert.equal((await run(store, "renew", { ...hold("worker-a", 1, 31_999), ttlMs: 300_000 })).expiresAt, T(331_999));
    await assert.rejects(run(store, "renew", { ...hold("worker-a", 1, 331_999), ttlMs: 300_000 }), failsWith("operation-ref-reused"));
  });

  it("the hold cap ends a lease 36 h 20 min after its first acquisition, however often it is renewed", async (store) => {
    await claimRef(store);
    const first = await acq(store, "worker-a", 0, { ttlMs: 300_000 });
    assert.equal(first.lease.expiresAt, T(300_000));
    let last = null;
    for (let ms = 240_000; ms <= HOLD - 240_000; ms += 240_000) {
      last = await run(store, "renew", { ...hold("worker-a", 1, ms), ttlMs: 300_000 });
      assert.ok(Date.parse(last.expiresAt) <= BASE + ms + 300_000 && Date.parse(last.expiresAt) <= BASE + HOLD);
    }
    assert.equal(last.expiresAt, T(HOLD));
    await assert.rejects(run(store, "renew", { ...hold("worker-a", 1, HOLD), ttlMs: 300_000 }), failsWith("operation-ref-reused"));
    await assert.rejects(acq(store, "worker-b", HOLD), failsWith("operation-ref-reused"));
  });

  it("the original deadline survives takeover and voluntary release", async (store) => {
    await claimRef(store);
    await acq(store, "worker-a", 0);
    const next = await acq(store, "worker-b", HOLD - 500);
    assert.equal(next.lease.expiresAt, T(HOLD));
    assert.equal(await run(store, "relinquish", hold("worker-b", 2, HOLD - 400)), true);
    assert.equal((await acq(store, "worker-c", HOLD - 300)).lease.expiresAt, T(HOLD));
    assert.equal((await run(store, "renew", hold("worker-c", 3, HOLD - 1))).expiresAt, T(HOLD));
    await assert.rejects(acq(store, "worker-c", HOLD), failsWith("operation-ref-reused"));
  });

  it("receipt pin, cleanup and settlement roll back together and replay immutably", async (store) => {
    await claimRef(store);
    await acq(store, "worker-a", 0);
    await run(store, "saveCheckpoint", checkpointAt("worker-a", 1, 1));
    const input = { ...hold("worker-a", 1, 2), receiptDigest: D("receipt") };
    await assert.rejects(run(store, "settle", { ...input, receiptDigest: "bad" }), failsWith("invalid-request"));
    await assert.rejects(store.transact(async tx => {
      await L.settle(tx, input);
      assert.equal((await intakeClaim(tx, REF)).receiptDigest, input.receiptDigest);
      throw new Error("abort");
    }), /abort/);
    assert.equal((await store.read(r => intakeClaim(r, REF))).receiptDigest, undefined);
    assert.equal((await reusable(store)).size, 7);
    const settled = await run(store, "settle", input);
    assert.equal(settled.requestDigest, D(REF));
    assert.equal(settled.receiptDigest, D("receipt"));
    assert.deepEqual(await run(store, "settle", input), settled);
    assert.deepEqual((await claimRef(store)).claim, settled);
    assert.equal((await acq(store, "worker-b", 3)).receiptDigest, D("receipt"));
    await assert.rejects(run(store, "settle", { ...input, receiptDigest: D("another") }), failsWith("operation-ref-reused"));
    await assert.rejects(run(store, "settle", { ...input, owner: "worker-b" }), failsWith("operation-ref-reused"));
    assert.equal(await reusable(store), null);
  });

  it("all writes advance the trusted clock and seals require a live grant", async (store) => {
    await claimRef(store);
    await assert.rejects(acq(store, "worker-a", -1), failsWith("invalid-request", /clock/));
    await acq(store, "worker-a", 0);
    await run(store, "recordProgress", progressAt("worker-a", 1, 10));
    await assert.rejects(run(store, "saveCheckpoint", checkpointAt("worker-a", 1, 9)), failsWith("invalid-request", /clock/));
    await run(store, "saveCheckpoint", checkpointAt("worker-a", 1, 20));
    await assert.rejects(run(store, "renew", hold("worker-a", 1, 19)), failsWith("invalid-request", /clock/));
    await run(store, "assert", hold("worker-a", 1, 21));
    await assert.rejects(run(store, "settle", hold("worker-a", 1, 20)), failsWith("invalid-request", /clock/));
    const seal = extra => store.transact(tx => sealIntakeFinding(tx, {
      operationRef: REF, sealId: "seal", sealedAt: T(TTL), releaseAt: T(TTL + 1), payload: MARKER, ...extra,
    }));
    await assert.rejects(seal({}), failsWith("operation-ref-reused"));
    const stale = { requestDigest: D(REF), owner: "worker-a", fence: 1 };
    await assert.rejects(seal(stale), failsWith("operation-ref-reused"));
    await acq(store, "worker-a", TTL);
    await assert.rejects(seal(stale), failsWith("operation-ref-reused"));
    assert.equal(await seal({ ...stale, fence: 2 }), "sealed");
  });

  it("a settled claim replays as settled for any caller and refuses every later lease write", async (store) => {
    await claimRef(store);
    await acq(store, "worker-a", 0);
    const settled = await run(store, "settle", hold("worker-a", 1, 1000));
    assert.deepEqual(settled, { operationRef: REF, requestDigest: D(REF), claimedAt: T(0), settledAt: T(1000) });
    assert.deepEqual(await acq(store, "worker-b", 2000), { outcome: "settled", settledAt: T(1000) });
    assert.deepEqual(await run(store, "settle", hold("worker-a", 1, 3000)), settled);
    await assert.rejects(store.transact((tx) => L.acquire(tx, {
      operationRef: REF, requestDigest: D("other"), owner: "worker-b", at: T(2000),
    })), failsWith("operation-ref-reused"));
    await assert.rejects(run(store, "recordProgress", progressAt("worker-a", 1, 3000)), failsWith("invalid-request", /settled/));
    await assert.rejects(run(store, "saveCheckpoint", checkpointAt("worker-a", 1, 3000)), failsWith("invalid-request", /settled/));
  });

  it("the unfenced helpers are refused even once a lease lapses", async (store) => {
    const plain = (ms) => ({ operationRef: REF, requestDigest: D(REF), at: T(ms) });
    await claimRef(store);
    await acq(store, "worker-a", 0);
    await assert.rejects(store.transact((tx) => recordIntakeProgress(tx, {
      ...plain(1), path: "a.bin", state: "hashing", bytesDone: 1, bytesTotal: 2,
    })), failsWith("operation-ref-reused", /leased/));
    await assert.rejects(store.transact((tx) => saveIntakeCheckpoint(tx, {
      ...plain(1), path: "a.bin", sha256: D("content"), size: 7, scannerVersion: "scanner-1.0.0",
      policyDigest: D("policy"), result: { note: MARKER },
    })), failsWith("operation-ref-reused", /leased/));
    await assert.rejects(store.transact((tx) => settleIntake(tx, plain(1))), failsWith("operation-ref-reused", /leased/));
    await assert.rejects(store.transact((tx) => recordIntakeProgress(tx, {
      ...plain(TTL), path: "a.bin", state: "hashing", bytesDone: 1, bytesTotal: 2,
    })), failsWith("operation-ref-reused"));
    await assert.rejects(store.transact((tx) => settleIntake(tx, plain(TTL + 1))), failsWith("operation-ref-reused"));
  });

  it("a claim that was never made cannot be leased", async (store) => {
    await assert.rejects(acq(store, "worker-a", 0), failsWith("invalid-request", /not been claimed/));
  });

  it("a time earlier than one already seen is refused, so a rolled-back clock cannot revive a superseded holder", async (store) => {
    await claimRef(store);
    await acq(store, "worker-a", 0);
    await acq(store, "worker-b", TTL);
    await assert.rejects(store.read((r) => L.assert(r,hold("worker-a", 1, 1000))), failsWith("invalid-request", /clock/));
    await assert.rejects(acq(store, "worker-c", TTL - 5), failsWith("invalid-request", /clock/));
    await assert.rejects(run(store, "relinquish", hold("worker-b", 2, TTL - 1)), failsWith("invalid-request", /clock/));
  });

  it("relinquish releases only for the holder and keeps progress and checkpoints for a successor", async (store) => {
    await claimRef(store);
    await acq(store, "worker-a", 0);
    await run(store, "recordProgress", progressAt("worker-a", 1, 1));
    await run(store, "saveCheckpoint", checkpointAt("worker-a", 1, 1));
    assert.equal(await run(store, "relinquish", hold("worker-b", 1, 2)), false);
    assert.equal(await run(store, "relinquish", hold("worker-a", 1, 2)), true);
    assert.equal(await run(store, "relinquish", hold("worker-a", 1, 3)), false);
    assert.equal((await store.read((r) => intakeProgress(r, REF))).length, 1);
    assert.equal((await reusable(store))?.sha256, D("content"));
    const next = await acq(store, "worker-b", 3);
    assert.deepEqual([next.outcome, next.takenOver, next.lease.fence], ["acquired", false, 2]);
    await assert.rejects(store.read((r) => L.assert(r,hold("worker-a", 1, 3))), failsWith("operation-ref-reused"));
  });

  it("a successor resumes from checkpoints, which are reused only when hash, scanner and policy all still match", async (store) => {
    await claimRef(store);
    await acq(store, "worker-a", 0);
    await run(store, "saveCheckpoint", checkpointAt("worker-a", 1, 1));
    await acq(store, "worker-b", TTL);
    assert.equal((await reusable(store)).result.note, MARKER);
    assert.equal(await reusable(store, { sha256: D("other") }), null);
    assert.equal(await reusable(store, { scannerVersion: "scanner-2.0.0" }), null);
    assert.equal(await reusable(store, { policyDigest: D("other-policy") }), null);
  });

  it("a superseded holder's checkpoint cannot replace the successor's", async (store) => {
    await claimRef(store);
    await acq(store, "worker-a", 0);
    await acq(store, "worker-b", TTL);
    await run(store, "saveCheckpoint", checkpointAt("worker-b", 2, TTL + 1, { sha256: D("content-b"), result: { n: "b" } }));
    await assert.rejects(run(store, "saveCheckpoint", checkpointAt("worker-a", 1, TTL + 2, { result: { n: "a" } })),
      failsWith("operation-ref-reused"));
    const kept = await store.read((r) => reusableIntakeCheckpoint(r, {
      operationRef: REF, requestDigest: D(REF), path: "a.bin", sha256: D("content-b"), scannerVersion: "scanner-1.0.0",
      policyDigest: D("policy"),
    }));
    assert.deepEqual(kept.result, { n: "b" });
  });

  it("a transaction that fails takes its lease with it", async (store) => {
    await claimRef(store);
    await assert.rejects(store.transact(async (tx) => {
      await L.acquire(tx, { operationRef: REF, requestDigest: D(REF), owner: "worker-a", at: T(0) });
      throw new Error("boom");
    }), /boom/);
    const got = await acq(store, "worker-b", 0);
    assert.deepEqual([got.outcome, got.takenOver, got.lease.fence], ["acquired", false, 1]);
  });

  it("publication and settlement commit or roll back together, so a superseded holder publishes nothing", async (store) => {
    await claimRef(store);
    await acq(store, "worker-a", 0);
    assert.equal(await store.transact((tx) => sealIntakeFinding(tx, {
      requestDigest: D(REF), owner: "worker-a", fence: 1, sealId: "seal-l", operationRef: REF, payload: { note: MARKER }, sealedAt: T(0), releaseAt: T(0),
    })), "sealed");
    await acq(store, "worker-b", TTL);
    await assert.rejects(store.transact(async (tx) => {
      assert.equal((await consumeDueIntakeFindings(tx, { now: T(TTL + 1) })).length, 1);
      await L.settle(tx, hold("worker-a", 1, TTL + 1));
    }), failsWith("operation-ref-reused"));
    assert.equal((await store.transact((tx) => consumeDueIntakeFindings(tx, { now: T(TTL + 1) }))).length, 1);
    await store.transact(async (tx) => {
      assert.equal((await consumeDueIntakeFindings(tx, { now: T(TTL + 2) })).length, 0);
      await L.settle(tx, hold("worker-b", 2, TTL + 2));
    });
    assert.equal((await store.read((r) => intakeClaim(r, REF))).settledAt, T(TTL + 2));
  });

  it("reads: assert works on a snapshot; acquire is refused on one; bad requests are refused", async (store) => {
    await claimRef(store);
    await acq(store, "worker-a", 0);
    await store.read((r) => L.assert(r,hold("worker-a", 1, 1)));
    await assert.rejects(store.read((r) => L.acquire(r, {
      operationRef: REF, requestDigest: D(REF), owner: "worker-b", at: T(1),
    })), failsWith("invalid-request", /writer/));
    const bad = [
      { ...hold("worker-a", 1, 1), owner: "" }, { ...hold("worker-a", 1, 1), owner: "not valid!" },
      { ...hold("worker-a", 0, 1) }, { ...hold("worker-a", 1.5, 1) }, { ...hold("worker-a", "1", 1) },
      { ...hold("worker-a", 1, 1), fence: undefined }, { ...hold("worker-a", 1, 1), at: "2026-01-01" },
      { ...hold("worker-a", 1, 1), extra: true }, null,
    ];
    for (const input of bad) {
      await assert.rejects(store.transact((tx) => L.relinquish(tx, input)), failsWith("invalid-request"));
    }
    await assert.rejects(store.transact((tx) => L.acquire(tx, {
      operationRef: REF, requestDigest: D(REF), owner: "worker-b", at: T(1), ttlMs: 999,
    })), failsWith("invalid-request"));
    await assert.rejects(store.transact((tx) => L.acquire(tx, {
      operationRef: REF, requestDigest: D(REF), owner: "worker-b", at: T(1), ttlMs: 300_001,
    })), failsWith("invalid-request"));
  });

  it("no leakage: grants, outcomes and claim views carry no marker, and claims show no lease fields", async (store) => {
    await claimRef(store);
    const grant = await acq(store, "worker-a", 0);
    await run(store, "saveCheckpoint", checkpointAt("worker-a", 1, 1));
    const active = await acq(store, "worker-b", 1);
    assert.deepEqual(Object.keys(active).sort(), ["expiresAt", "outcome"]);
    assert.ok(!JSON.stringify([grant, active]).includes(MARKER));
    const view = await store.read((r) => intakeClaim(r, REF));
    assert.ok(!JSON.stringify(view).includes("worker-a") && !JSON.stringify(view).includes("fence"));
    await store.transact((tx) => L.settle(tx, hold("worker-a", 1, 2)));
    assert.equal(await reusable(store), null);
  });
}

suite("memory", async () => createMemoryStore());

suite("postgres (PGlite)", async (t) => {
  const client = await openPglite();
  t.after(() => client.close());
  return openPostgresStore({ client });
});

test("postgres restart: a lease, its checkpoints and the order of fences survive closing the database", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tessera-lease-"));
  dirs.push(dir);
  let client = await openPglite(dir);
  let store = await openPostgresStore({ client, ownsClient: true });
  await claimRef(store);
  assert.equal((await acq(store, "worker-a", 0)).lease.fence, 1);
  await run(store, "saveCheckpoint", checkpointAt("worker-a", 1, 1));
  await store.close();

  client = await openPglite(dir);
  store = await openPostgresStore({ client, ownsClient: true });
  assert.deepEqual(await acq(store, "worker-b", TTL - 1), { outcome: "active", expiresAt: T(TTL) });
  await assert.rejects(run(store, "saveCheckpoint", checkpointAt("worker-a", 1, TTL)), failsWith("operation-ref-reused"));
  const taken = await acq(store, "worker-b", TTL);
  assert.deepEqual([taken.outcome, taken.takenOver, taken.lease.fence], ["acquired", true, 2]);
  await assert.rejects(run(store, "settle", hold("worker-a", 1, TTL)), failsWith("operation-ref-reused"));
  assert.equal((await reusable(store))?.result.note, MARKER);
  await run(store, "settle", { ...hold("worker-b", 2, TTL), receiptDigest: D("receipt") });
  await store.close();
  client = await openPglite(dir);
  store = await openPostgresStore({ client, ownsClient: true });
  assert.equal((await store.read(r => intakeClaim(r, REF))).receiptDigest, D("receipt"));
  await assert.rejects(run(store, "settle", { ...hold("worker-b", 2, TTL), receiptDigest: D("other") }),
    failsWith("operation-ref-reused"));
  await store.close();
});
