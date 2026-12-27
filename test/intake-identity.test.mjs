// Job 5 target "identity": the shared intake request, claim and replay
// helpers of src/intake/identity.ts, and their use from persistence/operations.ts.
import assert from "node:assert/strict";
import test from "node:test";
import { createAuthorizer } from "../dist/persistence/authz.js";
import { PersistenceError } from "../dist/persistence/contracts.js";
import {
  authorizedIntakeReplay, authorizeIntakeAction, canonicalIntakeRequest, INTAKE_ACTIONS,
  intakeRequestDigest, isIntakeAction,
} from "../dist/intake/identity.js";

const actor = { id: "intake-worker" };
const capability = { id: "intake-capability", actorId: actor.id, actions: ["intake.run"], recordTypes: "*" };
const identity = { actorId: actor.id, capabilityId: capability.id };
const NOW = "2026-03-01T10:00:00.000Z";
const digest64 = "a".repeat(64);
const base = { path: "weights.safetensors", scannerVersion: "scanner-1", policyDigest: digest64 };
const fails = code => error => {
  assert.ok(error instanceof PersistenceError);
  assert.equal(error.code, code);
  return true;
};

test("INTAKE_ACTIONS is exactly intake.run and intake.release", () => {
  assert.deepEqual([...INTAKE_ACTIONS], ["intake.run", "intake.release"]);
  assert.equal(isIntakeAction("intake.run"), true);
  assert.equal(isIntakeAction("intake.release"), true);
  assert.equal(isIntakeAction("records.create"), false);
  assert.equal(isIntakeAction("intake.run "), false);
});

test("a canonical request binds action, actor, capability and every bounded field", () => {
  const request = canonicalIntakeRequest("intake.run", identity, base);
  assert.deepEqual(request, {
    action: "intake.run", actorId: actor.id, capabilityId: capability.id,
    path: base.path, embargo: null, scannerVersion: base.scannerVersion, policyDigest: base.policyDigest, totalBytes: null,
  });
  const digest = intakeRequestDigest(request);
  assert.match(digest, /^[0-9a-f]{64}$/);
  assert.equal(digest, intakeRequestDigest(canonicalIntakeRequest("intake.run", identity, { ...base })));
  for (const changed of [
    canonicalIntakeRequest("intake.release", identity, base),
    canonicalIntakeRequest("intake.run", { ...identity, actorId: "another-worker" }, base),
    canonicalIntakeRequest("intake.run", { ...identity, capabilityId: "another-capability" }, base),
    canonicalIntakeRequest("intake.run", identity, { ...base, path: "other.safetensors" }),
    canonicalIntakeRequest("intake.run", identity, { ...base, scannerVersion: "scanner-2" }),
    canonicalIntakeRequest("intake.run", identity, { ...base, policyDigest: "b".repeat(64) }),
    canonicalIntakeRequest("intake.run", identity, { ...base, embargo: { sealId: "seal-1", releaseAt: NOW } }),
    canonicalIntakeRequest("intake.run", identity, { ...base, totalBytes: 0n }),
  ]) {
    assert.notEqual(intakeRequestDigest(changed), digest);
  }
});

test("bigint is encoded as a deterministic decimal string, never a JSON number or bigint", () => {
  for (const bytes of [0n, 1n, 2n ** 64n]) {
    const request = canonicalIntakeRequest("intake.run", identity, { ...base, totalBytes: bytes });
    assert.equal(request.totalBytes, bytes.toString(10));
    assert.equal(typeof request.totalBytes, "string");
  }
  assert.throws(() => canonicalIntakeRequest("intake.run", identity, { ...base, totalBytes: -1n }), fails("invalid-request"));
  assert.throws(() => canonicalIntakeRequest("intake.run", identity, { ...base, totalBytes: 1 }), fails("invalid-request"));
});

test("an embargo is validated and closed; present with the same content canonicalizes identically", () => {
  const embargo = { sealId: "seal-1", releaseAt: NOW };
  const request = canonicalIntakeRequest("intake.run", identity, { ...base, embargo });
  assert.deepEqual(request.embargo, embargo);
  assert.equal(intakeRequestDigest(request), intakeRequestDigest(canonicalIntakeRequest("intake.run", identity, { ...base, embargo: { ...embargo } })));
  for (const bad of [{ sealId: "seal-1" }, { sealId: "seal-1", releaseAt: NOW, extra: 1 }, { sealId: "!", releaseAt: NOW }, { sealId: "seal-1", releaseAt: "not-a-time" }]) {
    assert.throws(() => canonicalIntakeRequest("intake.run", identity, { ...base, embargo: bad }), fails("invalid-request"));
  }
});

test("canonicalIntakeRequest rejects an invalid action, identity or unexpected field", () => {
  assert.throws(() => canonicalIntakeRequest("intake.other", identity, base), fails("invalid-request"));
  assert.throws(() => canonicalIntakeRequest("intake.run", { actorId: "!", capabilityId: capability.id }, base), fails("invalid-request"));
  assert.throws(() => canonicalIntakeRequest("intake.run", { actorId: actor.id, capabilityId: "" }, base), fails("invalid-request"));
  assert.throws(() => canonicalIntakeRequest("intake.run", identity, { ...base, extra: 1 }), fails("invalid-request"));
  assert.throws(() => canonicalIntakeRequest("intake.run", identity, { ...base, path: "" }), fails("invalid-request"));
  assert.throws(() => canonicalIntakeRequest("intake.run", identity, { ...base, path: "\0" }), fails("invalid-request"));
});

const authorizer = createAuthorizer([capability]);

test("authorizeIntakeAction denies by default and requires a real grant for a registered action", () => {
  const got = authorizeIntakeAction(authorizer, actor, capability, "intake.run", NOW);
  assert.deepEqual(got, identity);
  assert.throws(() => authorizeIntakeAction(authorizer, actor, { ...capability }, "intake.run", NOW), fails("denied"));
  assert.throws(() => authorizeIntakeAction(authorizer, actor, capability, "intake.release", NOW), fails("denied"));
  assert.throws(() => authorizeIntakeAction(authorizer, actor, { id: "unknown" }, "intake.run", NOW), fails("denied"));
});

test("authorizedIntakeReplay authorizes before reading, then binds digest and identity on one snapshot", async () => {
  const digest = "c".repeat(64);
  const entry = { operationRef: "op-1", requestDigest: digest, actorId: actor.id, capabilityId: capability.id };
  let reads = 0;
  const reader = { async operation(ref) { reads++; return ref === "op-1" ? entry : null; } };
  const verify = async (_reader, found) => ({ receipt: found });

  await assert.rejects(authorizedIntakeReplay(
    reader, { authorize: () => ({ allowed: false, reason: "expired", message: "x" }) },
    actor, capability, "intake.run", NOW, "op-1", digest, verify,
  ), fails("denied"));
  assert.equal(reads, 0, "a denied authorization never touches the store");

  const ok = await authorizedIntakeReplay(reader, authorizer, actor, capability, "intake.run", NOW, "op-1", digest, verify);
  assert.deepEqual(ok, { receipt: entry });

  assert.equal(
    await authorizedIntakeReplay(reader, authorizer, actor, capability, "intake.run", NOW, "unknown-ref", digest, verify),
    null,
  );

  await assert.rejects(authorizedIntakeReplay(
    reader, authorizer, actor, capability, "intake.run", NOW, "op-1", "d".repeat(64), verify,
  ), fails("operation-ref-reused"));

  const otherIdentityEntry = { ...entry, actorId: "another-worker" };
  const otherReader = { async operation() { return otherIdentityEntry; } };
  await assert.rejects(authorizedIntakeReplay(
    otherReader, authorizer, actor, capability, "intake.run", NOW, "op-1", digest, verify,
  ), fails("operation-ref-reused"));
});

test("private request digest and receipt pin are independently required for service replay", async () => {
  const { canonicalDigest } = await import("../dist/persistence/jcs.js");
  const receipt = { operationRef: "pinned", requestDigest: "b".repeat(64) };
  const entry = { ...identity, ...receipt };
  const reader = { operation: async () => entry };
  const claim = { requestDigest: digest64, settledAt: NOW, receiptDigest: canonicalDigest(receipt) };
  const replay = row => authorizedIntakeReplay(reader, authorizer, actor, capability, "intake.run",
    NOW, receipt.operationRef, digest64, async () => receipt, async () => row);
  assert.deepEqual(await replay(claim), receipt);
  await assert.rejects(replay(null), fails("operation-ref-reused"));
  await assert.rejects(replay({ ...claim, requestDigest: receipt.requestDigest }), fails("operation-ref-reused"));
  await assert.rejects(replay({ ...claim, receiptDigest: digest64 }), fails("incomplete"));
  await assert.rejects(replay({ ...claim, settledAt: null }), fails("incomplete"));
});
