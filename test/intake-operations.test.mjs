// These tests use existing Job 2 artifacts to exercise the Job 3 internal port.
// Use the assembled registry. Also exercise an unknown action when both names are present.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import * as publicApi from "../dist/persistence/index.js";
import { createAuthorizer } from "../dist/persistence/authz.js";
import { CAPABILITY_ACTIONS, PersistenceError } from "../dist/persistence/contracts.js";
import { discover } from "../dist/persistence/discovery.js";
import { createArchiveService, readArchive } from "../dist/persistence/export.js";
import {
  claimIntake, consumeDueIntakeFindings, intakeClaim, intakeProgress,
  recordIntakeProgress, sealIntakeFinding, settleIntake,
} from "../dist/persistence/intake-state.js";
import { canonicalBytes, canonicalDigest } from "../dist/persistence/jcs.js";
import { createMemoryStore } from "../dist/persistence/memory-store.js";
import {
  applyIntakeCreate, createOperations, requestDigest, verifyIntakeOperation, verifyOperationReceipt,
} from "../dist/persistence/operations.js";
import { openPostgresStore } from "../dist/persistence/postgres/index.js";
import { dump } from "./support/persistence/conformance.mjs";
import { openPglite } from "./support/persistence/pglite.mjs";

const fixture = JSON.parse(readFileSync(new URL("../fixtures/canonical/artifact/valid/minimal.json", import.meta.url)));
const MARKER = "PRIVATE-INTAKE-CONTENT-83a6";
const NOW = "2026-03-01T10:00:00.000Z";
const LATER = "2026-03-02T10:00:00.000Z";
const actor = { id: "intake-worker" };
const capability = { id: "intake-capability" };
const identity = { actorId: actor.id, capabilityId: capability.id };
const EMPTY = { revisions: 0, subjects: 0, events: 0, operations: 0 };
const registered = action => CAPABILITY_ACTIONS.some(name => name === action);
const needs = action => registered(action) ? false : `${action} is not registered by the capability component`;
const artifact = (n, subject = `artifact-${n}`) => ({
  ...structuredClone(fixture), artifactId: subject,
  revisionId: `urn:tessera:revision:00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
});
const request = (operationRef = "intake-op", records = [artifact(1), artifact(2, "__proto__")]) => ({
  operationRef, type: "records.create", records,
  expectedHeads: Object.fromEntries(records.map(record => [record.artifactId, null])),
  evidenceRef: "urn:tessera:evidence:intake-test",
});

// A synthetic host Authorizer: the real registry is still required by the port.
// Identity is supplied only by this decision; actor/capability fields are opaque.
function authorization(action = "intake.run", decide = () => ({ allowed: true, ...identity }), at = NOW) {
  const calls = [];
  const options = {
    action, actor, capability, identity, clock: () => at,
    authorizer: { authorize(input) {
      calls.push(input);
      assert.equal(input.actor, actor);
      assert.equal(input.capability, capability);
      assert.equal(input.action, action);
      assert.deepEqual(input.targets, []);
      assert.equal(input.at, at);
      return decide(input);
    } },
  };
  return { options, calls };
}
const fails = code => error => {
  assert.ok(error instanceof PersistenceError);
  assert.equal(error.code, code);
  assert.ok(!JSON.stringify(error.toInfo()).includes(MARKER));
  assert.equal(error.details, undefined, "internal errors must not quote private paths or IDs");
  assert.equal(error.cause, undefined);
  return true;
};
const claimInput = operationRef => ({ operationRef, requestDigest: canonicalDigest({ operationRef, note: MARKER }), at: NOW });
const sealInput = operationRef => ({
  sealId: `seal-${operationRef}`, operationRef, sealedAt: NOW, releaseAt: LATER,
  payload: { note: MARKER },
});
async function stage(tx, operationRef) {
  await claimIntake(tx, claimInput(operationRef));
  await recordIntakeProgress(tx, {
    ...claimInput(operationRef), path: "weights.bin", state: "scanned", bytesDone: 3, bytesTotal: 3,
  });
  await sealIntakeFinding(tx, sealInput(operationRef));
}
async function noEffects(store, operationRef, before) {
  assert.deepEqual(await store.read(dump), before);
  assert.equal(await store.read(reader => intakeClaim(reader, operationRef)), null);
  assert.deepEqual(await store.read(reader => intakeProgress(reader, operationRef)), []);
  assert.deepEqual(await store.transact(tx => consumeDueIntakeFindings(tx, { now: LATER })), []);
}
const archiveGrant = { id: "backup", actorId: actor.id, recordTypes: "*", actions: ["archive.export", "archive.import"] };
const archiveAuth = createAuthorizer([archiveGrant]);
const archives = store => createArchiveService({ store, authorizer: archiveAuth, clock: () => NOW });
async function exported(store) {
  const result = await archives(store).exportArchive(actor, archiveGrant);
  assert.equal(result.status, "succeeded");
  return result.archive;
}

const adapters = [
  ["memory", async () => createMemoryStore()],
  ["PGlite", async () => openPostgresStore({ client: await openPglite(), ownsClient: true })],
];
function suite(name, open) {
  function it(title, run, skip = false) {
    test(`intake operations ${name}: ${title}`, { skip }, async t => {
      const store = await open();
      t.after(() => store.close());
      await run(store, t);
    });
  }

  it("the internal ports are absent from the public API", async () => {
    assert.equal(Object.hasOwn(publicApi, "applyIntakeCreate"), false);
    assert.equal(Object.hasOwn(publicApi, "verifyOperationReceipt"), false);
    assert.equal(Object.hasOwn(publicApi, "verifyIntakeOperation"), false);
  });

  it("a status/replay check denies by default, requires a fresh grant and rejects a digest or identity collision", async store => {
    const input = request();
    await store.transact(tx => applyIntakeCreate(tx, input, authorization().options));
    const base = {
      actor, capability, action: "intake.run", operationRef: input.operationRef,
      requestDigest: requestDigest(actor.id, input), clock: () => NOW,
    };
    await store.read(async reader => {
      await assert.rejects(verifyIntakeOperation(reader, {
        ...base, authorizer: { authorize: () => ({ allowed: false, reason: "action-not-granted", message: MARKER }) },
      }), fails("denied"));
      const { authorize } = authorization().options.authorizer;
      assert.deepEqual(await verifyIntakeOperation(reader, { ...base, authorizer: { authorize } }),
        await verifyOperationReceipt(reader, await reader.operation(input.operationRef)));
      await assert.rejects(verifyIntakeOperation(reader, { ...base, authorizer: { authorize }, requestDigest: "0".repeat(64) }),
        fails("operation-ref-reused"));
      await assert.rejects(verifyIntakeOperation(reader, {
        ...base, authorizer: { authorize: req => ({ ...authorize(req), actorId: "another-worker" }) },
      }), fails("operation-ref-reused"));
      assert.equal(await verifyIntakeOperation(reader, { ...base, operationRef: "never-claimed", authorizer: { authorize } }), null);
    });
  }, needs("intake.run"));

  it("generic create and revise deny both exact reserved names before authorization or storage", async store => {
    let accessed = 0;
    const api = createOperations({
      store: { ...store, transact() { accessed++; throw new Error(MARKER); } },
      authorizer: { authorize() { accessed++; return { allowed: true, ...identity }; } },
    });
    for (const recordType of ["intake-disposition", "finding"]) {
      for (const type of ["records.create", "records.revise"]) {
        // The gate does not depend on the peer schemas existing yet.
        const input = { ...request(), type };
        input.records[1] = { ...input.records[1], recordType, privateText: MARKER };
        const result = await api.write(actor, capability, input);
        assert.equal(result.status, "denied");
        assert.equal(result.error.code, "denied");
        assert.ok(!JSON.stringify(result).includes(MARKER));
      }
    }
    assert.equal(accessed, 0);
    assert.deepEqual(await store.read(reader => reader.counts()), EMPTY);
    // Near matches still take the existing validation path; no broad name match.
    for (const recordType of ["Finding", "finding ", "intake-disposition-extra"]) {
      const result = await api.write(actor, capability, request("near", [{ ...artifact(4), recordType }]));
      assert.equal(result.error.code, "invalid-record");
    }
  });

  it("ordinary wildcard records grants cannot enter intake or write reserved types", async store => {
    const grant = { id: "ordinary", actorId: actor.id, recordTypes: "*", actions: ["records.create", "records.revise"] };
    const authorizer = createAuthorizer([grant]);
    const options = { ...authorization().options, authorizer, capability: grant, identity: { actorId: actor.id, capabilityId: grant.id } };
    const before = await store.read(dump);
    await assert.rejects(store.transact(async tx => {
      await stage(tx, "ordinary");
      await applyIntakeCreate(tx, request("ordinary"), options);
    }), fails("denied"));
    await noEffects(store, "ordinary", before);
    const api = createOperations({ store, authorizer, clock: () => NOW });
    for (const recordType of ["finding", "intake-disposition"]) {
      const input = request("reserved", [{ ...artifact(1), recordType }]);
      assert.equal((await api.write(actor, grant, input)).status, "denied");
    }
    assert.equal((await api.write(actor, grant, { ...request(), type: "intake.run" })).error.code, "invalid-request");
    assert.equal((await api.write(actor, grant, request())).status, "succeeded", "ordinary artifacts keep their behavior");
  });

  it("an intake-only grant adds no permission to ordinary write", async store => {
    const grant = { id: "intake-only", actorId: actor.id, actions: ["intake.run"], recordTypes: "*" };
    const authorizer = createAuthorizer([grant]);
    const result = await createOperations({ store, authorizer, clock: () => NOW }).write(actor, grant, request());
    assert.equal(result.status, "denied");
    assert.equal(result.error.details.reason, "action-not-granted");
    assert.deepEqual(await store.read(reader => reader.counts()), EMPTY);
  }, needs("intake.run"));

  for (const action of ["intake.run", "intake.release"]) {
    it(`${action} is deny by default and uses empty targets when registered`, async store => {
      const auth = authorization(action, () => ({ allowed: false, reason: "action-not-granted", message: MARKER }));
      const before = await store.read(dump);
      await assert.rejects(store.transact(async tx => {
        await stage(tx, "denied");
        await applyIntakeCreate(tx, request("denied"), auth.options);
      }), fails("denied"));
      assert.equal(auth.calls.length, registered(action) ? 1 : 0);
      await noEffects(store, "denied", before);
    });
  }

  it("missing actions cannot be bypassed even by an always-allow authorizer", async store => {
    const action = ["intake.run", "intake.release"].find(name => !registered(name)) ?? "intake.unknown";
    const auth = authorization(action);
    const before = await store.read(dump);
    await assert.rejects(store.transact(async tx => {
      await stage(tx, "absent");
      await applyIntakeCreate(tx, request("absent"), auth.options);
    }), fails("denied"));
    assert.equal(auth.calls.length, 0);
    await noEffects(store, "absent", before);
  });

  it("authentication is repeated at commit and requires stable actor and capability IDs", async store => {
    for (const decision of [
      { allowed: true, ...identity, actorId: "other-worker" },
      { allowed: true, ...identity, capabilityId: "other-capability" },
      { allowed: false, reason: "expired", message: MARKER },
    ]) {
      const before = await store.read(dump);
      await assert.rejects(store.transact(async tx => {
        await stage(tx, "changed-identity");
        await applyIntakeCreate(tx, request("changed-identity"), authorization("intake.run", () => decision).options);
      }), fails("denied"));
      await noEffects(store, "changed-identity", before);
    }
    for (const badIdentity of [{}, { actorId: "!", capabilityId: "cap" }, { actorId: actor.id, capabilityId: "" }]) {
      await assert.rejects(store.transact(tx => applyIntakeCreate(tx, request(), {
        ...authorization().options, identity: badIdentity,
      })), fails("denied"));
    }
    const auth = authorization("records.create");
    await assert.rejects(store.transact(tx => applyIntakeCreate(tx, request(), auth.options)), fails("denied"));
    assert.equal(auth.calls.length, 0);
  }, needs("intake.run"));

  it("create, exact replay, current authorization and private settlement share one transaction", async store => {
    const auth = authorization();
    const input = request();
    const first = await store.transact(async tx => {
      await stage(tx, input.operationRef);
      const result = await applyIntakeCreate(tx, input, auth.options);
      await settleIntake(tx, claimInput(input.operationRef));
      assert.deepEqual(result.receipt.events, { first: 1, last: 2 });
      assert.equal((await tx.counts()).operations, 1);
      return result;
    });
    assert.equal(first.replayed, false);
    assert.equal(first.receipt.type, "records.create");
    assert.equal(first.receipt.actorId, actor.id);
    assert.equal(first.receipt.capabilityId, capability.id);
    assert.equal(first.receipt.requestDigest, requestDigest(actor.id, input));
    const before = await store.read(dump);
    assert.deepEqual(await store.transact(tx => applyIntakeCreate(tx, structuredClone(input), auth.options)), { ...first, replayed: true });
    assert.equal(auth.calls.length, 2);
    await assert.rejects(store.transact(tx => applyIntakeCreate(tx, input,
      authorization("intake.run", () => ({ allowed: false, reason: "expired", message: MARKER })).options)), fails("denied"));
    assert.deepEqual(await store.read(dump), before);
    await store.read(async reader => {
      assert.deepEqual(await verifyOperationReceipt(reader, await reader.operation(input.operationRef)), first.receipt);
      assert.equal((await intakeClaim(reader, input.operationRef)).settledAt, NOW);
      assert.deepEqual(await intakeProgress(reader, input.operationRef), []);
    });
  }, needs("intake.run"));

  it("replay rejects changed content, evidence, order, actor or capability without private side effects", async store => {
    const input = request();
    await store.transact(tx => applyIntakeCreate(tx, input, authorization().options));
    const before = await store.read(dump);
    for (const changed of [
      { ...input, evidenceRef: "urn:tessera:evidence:changed" },
      { ...input, records: [...input.records].reverse() },
      { ...input, records: [{ ...input.records[0], byteLength: 9 }, input.records[1]] },
    ]) {
      await assert.rejects(store.transact(async tx => {
        await stage(tx, "conflict");
        await applyIntakeCreate(tx, changed, authorization().options);
      }), fails("operation-ref-reused"));
      await noEffects(store, "conflict", before);
    }
    for (const nextIdentity of [{ ...identity, actorId: "another-worker" }, { ...identity, capabilityId: "another-capability" }]) {
      const auth = authorization("intake.run", () => ({ allowed: true, ...nextIdentity }));
      await assert.rejects(store.transact(tx => applyIntakeCreate(tx, input,
        { ...auth.options, identity: nextIdentity })), fails("operation-ref-reused"));
    }
    assert.deepEqual(await store.read(dump), before);
  }, needs("intake.run"));

  it("concurrent transactions commit one receipt and replay the other", async store => {
    const input = request("concurrent", [artifact(1)]);
    const results = await Promise.all([0, 1].map(() => store.transact(async tx => {
      const { claim } = await claimIntake(tx, claimInput(input.operationRef));
      const result = await applyIntakeCreate(tx, input, authorization().options);
      if (claim.settledAt !== null) {
        assert.equal(result.replayed, true);
        assert.deepEqual(await verifyOperationReceipt(tx, await tx.operation(input.operationRef)), result.receipt);
        return result;
      }
      await sealIntakeFinding(tx, sealInput(input.operationRef));
      await settleIntake(tx, claimInput(input.operationRef));
      return result;
    })));
    assert.deepEqual(results.map(result => result.replayed).sort(), [false, true]);
    assert.deepEqual(results[0].receipt, results[1].receipt);
    await assert.rejects(store.transact(tx => sealIntakeFinding(tx, sealInput(input.operationRef))), fails("invalid-request"));
    assert.deepEqual(await store.read(reader => reader.counts()), { revisions: 1, subjects: 1, operations: 1, events: 1 });
    assert.equal((await store.transact(tx => consumeDueIntakeFindings(tx, { now: LATER }))).length, 1);
  }, needs("intake.run"));

  it("omitted and null evidence replay identically, and changed evidence does not", async store => {
    const input = request();
    delete input.evidenceRef;
    const first = await store.transact(tx => applyIntakeCreate(tx, input, authorization().options));
    assert.deepEqual(await store.transact(tx => applyIntakeCreate(tx, { ...input, evidenceRef: null }, authorization().options)),
      { ...first, replayed: true });
    await assert.rejects(store.transact(tx => applyIntakeCreate(tx, { ...input, evidenceRef: "urn:changed" }, authorization().options)),
      fails("operation-ref-reused"));
  }, needs("intake.run"));

  it("bounded copy and shared shape, record, count, byte, depth and work validation", async store => {
    const input = request();
    const auth = authorization();
    const byteLimits = { maxRequestBytes: canonicalBytes(input).length,
      maxRecordsPerOperation: input.records.length, maxRecordBytes: Math.max(...input.records.map(r => canonicalBytes(r).length)) };
    const version = JSON.parse(readFileSync(new URL("../fixtures/canonical/model-version/valid/minimal.json", import.meta.url)));
    const dangling = { ...request("dangling"), records: [version], expectedHeads: { [version.modelVersionId]: null } };
    const cases = [
      [dangling, {}, "invalid-record"],
      [dangling, { limits: { maxValidationRecords: 1 } }, "limit-exceeded"],
      [{ ...input, type: "records.revise" }, {}, "invalid-request"],
      [{ ...input, expectedHeads: {} }, {}, "invalid-request"],
      [{ ...input, evidenceRef: MARKER }, {}, "invalid-request"],
      [{ ...input, records: [{ ...artifact(1), revisionId: MARKER }] }, {}, "invalid-record"],
      [request("duplicate-subject", [artifact(1), artifact(2, "artifact-1")]), {}, "invalid-request"],
      [request("duplicate-revision", [artifact(1), artifact(1, "another")]), {}, "invalid-request"],
      [input, { workLimit: 1 }, "limit-exceeded"],
      [input, { workLimit: 0 }, "invalid-request"],
      [input, { limits: { maxDepth: 1 } }, "limit-exceeded"],
      ...Object.keys(byteLimits).map(key => [input, { limits: { ...byteLimits, [key]: byteLimits[key] - 1 } }, "limit-exceeded"]),
    ];
    for (const [bad, options, code] of cases) {
      const before = await store.read(dump);
      await assert.rejects(store.transact(async tx => {
        await stage(tx, "invalid");
        await applyIntakeCreate(tx, bad, { ...auth.options, ...options });
      }), fails(code));
      await noEffects(store, "invalid", before);
    }
    let getterCalled = false;
    const accessor = { ...input };
    Object.defineProperty(accessor, "evidenceRef", { enumerable: true, get() { getterCalled = true; throw new Error(MARKER); } });
    await assert.rejects(store.transact(tx => applyIntakeCreate(tx, accessor, auth.options)), fails("invalid-request"));
    assert.equal(getterCalled, false);
    const original = structuredClone(input);
    const result = await store.transact(async tx => {
      const writing = applyIntakeCreate(tx, input, { ...auth.options, limits: byteLimits });
      input.records[0].artifactId = MARKER;
      input.expectedHeads = {};
      return writing;
    });
    assert.equal(result.receipt.requestDigest, requestDigest(actor.id, original));
    assert.deepEqual((await store.read(reader => reader.revision(original.records[0].revisionId))).record, original.records[0]);
  }, needs("intake.run"));

  it("existing revisions and expected heads use the shared conflict path", async store => {
    const input = request("original", [artifact(1)]);
    await store.transact(tx => applyIntakeCreate(tx, input, authorization().options));
    const before = await store.read(dump);
    for (const [changed, code] of [
      [request("duplicate", [artifact(1)]), "revision-exists"],
      [request("stale", [artifact(3, input.records[0].artifactId)]), "stale-revision"],
    ]) {
      await assert.rejects(store.transact(async tx => {
        await stage(tx, "stale-claim");
        await applyIntakeCreate(tx, changed, authorization().options);
      }), fails(code));
      await noEffects(store, "stale-claim", before);
    }
  }, needs("intake.run"));

  it("failure after all public effects and before COMMIT rolls back public and private effects", async store => {
    const input = request();
    const before = await store.read(dump);
    let staged;
    await assert.rejects(store.transact(async tx => {
      await stage(tx, input.operationRef);
      await applyIntakeCreate(tx, input, authorization().options);
      await settleIntake(tx, claimInput(input.operationRef));
      staged = await tx.counts();
      assert.ok(await tx.operation(input.operationRef));
      throw new Error("injected failure before COMMIT");
    }), /injected failure before COMMIT/);
    assert.deepEqual(staged, { revisions: 2, subjects: 2, events: 2, operations: 1 });
    await noEffects(store, input.operationRef, before);
    const retry = await store.transact(async tx => {
      assert.equal((await claimIntake(tx, claimInput(input.operationRef))).outcome, "claimed");
      return applyIntakeCreate(tx, input, authorization().options);
    });
    assert.equal(retry.replayed, false);
  }, needs("intake.run"));

  it("an append failure throws a sanitized error and rolls back earlier public and private writes", async store => {
    const before = await store.read(dump);
    await assert.rejects(store.transact(async tx => {
      await stage(tx, "append-failure");
      const broken = { ...tx, async appendOperation(entry) {
        await tx.appendOperation(entry);
        throw new PersistenceError("unavailable", MARKER, { private: MARKER });
      } };
      await applyIntakeCreate(broken, request("append-failure"), authorization().options);
    }), fails("unavailable"));
    await noEffects(store, "append-failure", before);
  }, needs("intake.run"));

  it("verified replay detects absent effects and consistent evidence tampering", async store => {
    const input = request();
    await store.transact(tx => applyIntakeCreate(tx, input, authorization().options));
    const corruptions = [
      () => ({ listEvents: async () => [] }),
      () => ({ listRevisions: async () => [] }),
      () => ({ existingRevisions: async () => new Set() }),
      reader => ({ listEvents: async (...args) => (await reader.listEvents(...args)).map(e => ({ ...e, evidenceRef: `urn:${MARKER}` })) }),
      reader => ({ listRevisions: async (...args) => (await reader.listRevisions(...args)).map(row => ({ ...row, sha256: "0".repeat(64) })) }),
    ];
    for (const corrupt of corruptions) {
      await store.read(async reader => {
        await assert.rejects(verifyOperationReceipt({ ...reader, ...corrupt(reader) }, await reader.operation(input.operationRef)), fails("incomplete"));
      });
      await assert.rejects(store.transact(tx => applyIntakeCreate({ ...tx, ...corrupt(tx) }, input, authorization().options)),
        fails("incomplete"));
    }
    await store.read(async reader => {
      const broken = { ...reader, listEvents() { throw new Error(MARKER); } };
      await assert.rejects(verifyOperationReceipt(broken, await reader.operation(input.operationRef)), fails("internal"));
    });
  }, needs("intake.run"));

  it("archive round trip keeps Job 3 receipts and evidence but excludes claims and seals", async (store, t) => {
    const input = request();
    const original = await store.transact(async tx => {
      await stage(tx, input.operationRef);
      return applyIntakeCreate(tx, input, authorization().options);
    });
    const archive = await exported(store);
    assert.ok(!JSON.stringify(archive).includes(MARKER));
    assert.equal(readArchive(archive).operations[0].type, "records.create");
    assert.equal(readArchive(archive).events[0].evidenceRef, input.evidenceRef);
    assert.ok(!JSON.stringify(await store.read(dump)).includes(MARKER));
    for (const query of [{ kind: "head", id: MARKER }, { kind: "history", id: MARKER },
      { kind: "inbound", targetKind: "subject", id: MARKER }, { kind: "type", recordType: "artifact" }]) {
      const page = await store.read(reader => discover(reader, query));
      assert.ok(!JSON.stringify(page).includes(MARKER));
    }
    for (const [, targetOpen] of adapters) {
      const target = await targetOpen();
      t.after(() => target.close());
      const imported = await archives(target).importArchive(actor, archiveGrant, archive);
      assert.equal(imported.status, "succeeded");
      assert.deepEqual(await exported(target), archive);
      assert.deepEqual(await target.transact(tx => applyIntakeCreate(tx, input, authorization().options)), { ...original, replayed: true });
      assert.equal(await target.read(reader => intakeClaim(reader, input.operationRef)), null);
      assert.deepEqual(await target.transact(tx => consumeDueIntakeFindings(tx, { now: LATER })), []);
    }
  }, needs("intake.run"));

  it("release consumption and publication roll back together and replay publishes once", async store => {
    await store.transact(tx => sealIntakeFinding(tx, sealInput("release")));
    assert.deepEqual(await store.transact(tx => consumeDueIntakeFindings(tx, { now: NOW })), []);
    const input = request("released", [artifact(3)]);
    const options = authorization("intake.release", undefined, LATER).options;
    await assert.rejects(store.transact(async tx => {
      assert.equal((await consumeDueIntakeFindings(tx, { now: LATER })).length, 1);
      await applyIntakeCreate(tx, input, options);
      throw new Error("release failed before COMMIT");
    }), /release failed before COMMIT/);
    assert.deepEqual(await store.read(reader => reader.counts()), EMPTY);
    const result = await store.transact(async tx => {
      const due = await consumeDueIntakeFindings(tx, { now: LATER });
      assert.equal(due[0].payload.note, MARKER);
      assert.equal(due[0].sealedAt, NOW);
      return applyIntakeCreate(tx, input, options);
    });
    assert.equal(result.replayed, false);
    assert.deepEqual(await store.transact(tx => consumeDueIntakeFindings(tx, { now: LATER })), []);
    assert.deepEqual(await store.transact(tx => applyIntakeCreate(tx, input, options)), { ...result, replayed: true });
    assert.equal((await store.read(reader => reader.counts())).operations, 1);
  }, needs("intake.release"));
}

for (const [name, open] of adapters) suite(name, open);
