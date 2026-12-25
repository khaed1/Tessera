import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { validateRecordSet } from "../../../dist/contracts/canonical/index.js";
import {
  canonicalBytes, createAuthorizer, createOperations, DEFAULT_LIMITS, subjectIdOf,
} from "../../../dist/persistence/index.js";

const fixture = path => JSON.parse(readFileSync(
  new URL(`../../../fixtures/canonical/${path}.json`, import.meta.url), "utf8"));
const minimal = kind => fixture(`${kind}/valid/minimal`);
const source = minimal("source");
const base = minimal("artifact");
const actor = { id: "editor" };
const grant = { id: "edit", actorId: actor.id, recordTypes: "*", actions: ["records.create", "records.revise"] };
const authorizer = createAuthorizer([grant]);

function artifact(id, n, parent) {
  return {
    ...base, artifactId: id, revisionId: base.revisionId.slice(0, -2) + String(n).padStart(2, "0"),
    ...(parent && { derivation: "derived",
      derivedFrom: [{ artifactId: parent, sourceId: source.sourceId, status: "observed" }] }),
  };
}

const a = artifact("a", 1);
const b = artifact("b", 2, "a");
const c = artifact("c", 3, "b");
const d = artifact("d", 4, "c");
const independent = artifact("independent", 5);
const stored = [c, b, a, source]; // Forward references within the seed operation.
const batch = [independent, d];
const closure = [...stored, ...batch];

function write(store, operationRef, records, options = {}) {
  const type = records[0].previousRevisionId ? "records.revise" : "records.create";
  const expectedHeads = Object.fromEntries(records.map(r => [subjectIdOf(r), r.previousRevisionId ?? null]));
  return createOperations({ store, authorizer, ...options }).write(actor, grant,
    { operationRef, type, records, expectedHeads });
}

async function accept(store, ref, records, options) {
  const result = await write(store, ref, records, options);
  assert.equal(result.status, "succeeded", JSON.stringify(result.error));
  await store.read(async reader => {
    for (const record of records) {
      assert.equal((await reader.head(subjectIdOf(record))).revisionId, record.revisionId);
      assert.deepEqual((await reader.revision(record.revisionId)).record, record);
    }
    assert.ok(await reader.operation(ref));
  });
}

// Check the fixture independently. In particular a schema error must never
// masquerade as a relationship error or an exhausted graph traversal.
function keywords(records, expected, options) {
  const result = validateRecordSet(records, options);
  assert.deepEqual(result.errors.map(issue => issue.keyword), expected);
  assert.equal(result.valid, expected.length === 0);
}

export function validationWrites(it, { dump, writeOne }) {
  async function reject(store, records, options) {
    const snapshot = () => store.read(async reader => ({
      ...await dump(reader),
      targets: [...await reader.heads(records.map(subjectIdOf))],
      rows: await Promise.all(records.map(r => reader.revision(r.revisionId))),
      receipt: await reader.operation("attempt"),
    }));
    const before = await snapshot();
    const result = await write(store, "attempt", records, options);
    const after = await snapshot();
    assert.deepEqual({ status: result.status, unchanged: isDeepStrictEqual(after, before) },
      { status: "invalid", unchanged: true });
    assert.ok(["invalid-record", "limit-exceeded"].includes(result.error.code), result.error.code);
    return result;
  }

  it("validated writes accept forward references and stored multi-hop derivation", async store => {
    keywords(closure, []);
    await accept(store, "seed", stored);
    await accept(store, "extend", batch);
    assert.deepEqual((await store.read(dump)).counts, { subjects: 6, revisions: 6, operations: 2, events: 6 });
  });

  for (const [issue, parent] of [["dangling-reference", "missing"], ["wrong-kind", source.sourceId]]) {
    it(`validated writes reject a mixed batch with a ${issue} parent`, async store => {
      await accept(store, "seed", stored);
      const records = [independent, artifact("d", 4, parent)];
      keywords([...stored, ...records], [issue]);
      await reject(store, records);
      await accept(store, "attempt", batch);
    });
  }

  for (const stale of [false, true]) {
    it(`validated writes share the subject and pin limit with a ${stale ? "stale" : "fresh"} head`, async store => {
      await accept(store, "seed", stale ? [source, a] : [source]);
      const child = artifact("a", 6, "missing");
      const record = fixture("change/valid/correction");
      const correction = { ...record, scope: "whole-record", sourceId: source.sourceId,
        assertedAt: { ...record.assertedAt, sourceId: source.sourceId },
        evidenceRevisionIds: [record.targetRevisionId] };
      // Two proposals, one stored source, one absent parent and one repeated missing pin.
      for (const records of [[child, correction], [correction, child]]) {
        const { error } = await reject(store, records, { limits: { maxValidationRecords: 4 } });
        assert.equal(error.code, "limit-exceeded");
        assert.deepEqual(error.details, { limit: "maxValidationRecords", max: 4, actual: 5 });
        const exact = await write(store, "attempt", records, { limits: { maxValidationRecords: 5 } });
        assert.equal(exact.error.code, stale ? "stale-revision" : "invalid-record");
      }
    });
  }

  it("validated writes count a stored artifact reached by subject and pin once", async store => {
    await accept(store, "seed", [source, a]);
    const { evidenceRevisionIds, ...record } = fixture("change/valid/correction");
    const correction = { ...record, scope: "whole-record", targetRevisionId: a.revisionId,
      sourceId: source.sourceId, assertedAt: { ...record.assertedAt, sourceId: source.sourceId } };
    await accept(store, "attempt", [correction, b], { limits: { maxValidationRecords: 4 } });
  });

  it("validated writes do not charge a missing pin that names an included subject", async store => {
    const { evidenceRevisionIds, ...record } = fixture("change/valid/correction");
    const correction = { ...record, scope: "whole-record", sourceId: source.sourceId,
      assertedAt: { ...record.assertedAt, sourceId: source.sourceId } };
    const id = correction.targetRevisionId;
    await accept(store, "seed", [source, artifact(id, 6)]);
    for (const records of [[artifact("b", 2, id), correction], [correction, artifact("b", 2, id)]]) {
      const { error } = await reject(store, records, { limits: { maxValidationRecords: 4 } });
      assert.equal(error.code, "invalid-record");
      assert.deepEqual(error.details.issues.map(issue => issue.keyword), ["wrong-kind"]);
    }
  });

  it("validated writes reject a dangling reference beyond the first stored hop", async store => {
    await accept(store, "seed", [source]);
    // Legacy writes could leave a locally valid artifact with a missing parent.
    for (const record of [b, c]) {
      await store.transact(tx => writeOne(tx, {
        subjectId: record.artifactId, revisionId: record.revisionId, extra: record,
      }));
    }
    keywords([source, b, c, ...batch], ["dangling-reference"]);
    await reject(store, batch);
    await accept(store, "repair", [a]);
    await accept(store, "attempt", batch);
  });

  it("validated writes reject a revision closing a cycle through stored heads", async store => {
    await accept(store, "seed", stored);
    const revise = parent => ({ ...artifact("a", 6, parent), previousRevisionId: a.revisionId });
    keywords([...stored, revise("c")], ["derivation-cycle"]);
    await reject(store, [revise("c")]);
    await accept(store, "attempt", [revise()]);
  });

  it("validated writes reject an ambiguous model across revisions with both models present", async store => {
    const model = minimal("model");
    const other = { ...model, modelId: model.modelId.slice(0, -1) + "2", revisionId: a.revisionId };
    const version = minimal("model-version");
    const next = { ...version, revisionId: b.revisionId, previousRevisionId: version.revisionId };
    const changed = { ...next, modelId: other.modelId };
    const seed = [model, other, version];
    await accept(store, "seed", seed);
    keywords([...seed, changed], ["ambiguous-model"]);
    await reject(store, [changed]);
    await accept(store, "attempt", [next]);
  });

  it("validated writes reject a real revision pinned to the wrong artifact", async store => {
    const occurrence = fixture("occurrence/valid-partial-capture");
    const seed = [a, independent, { ...source, sourceId: occurrence.originSourceId }];
    const pin = artifactRevisionId => ({ ...occurrence, artifact: { artifactId: "a", artifactRevisionId } });
    await accept(store, "seed", seed);
    keywords([...seed, pin(independent.revisionId)], ["wrong-subject"]);
    keywords([...seed, pin(a.revisionId)], []);
    await reject(store, [pin(independent.revisionId)]);
    await accept(store, "attempt", [pin(a.revisionId)]);
  });

  const opaque = base.revisionId.slice(0, -2) + "09";
  for (const [direction, seed, record] of [
    ["an artifact ID that is a stored revision ID", stored, artifact(a.revisionId, 6)],
    ["a revision ID that is a stored artifact ID", [source, artifact(opaque, 6)], artifact("e", 9)],
  ]) {
    it(`validated writes reject ${direction}`, async store => {
      await accept(store, "seed", seed);
      keywords([...seed, record], ["duplicate-id"]);
      const { error } = await reject(store, [record]);
      assert.deepEqual(error.details.issues.map(issue => issue.keyword), ["duplicate-id"]);
      await accept(store, "attempt", [artifact("e", 8)]);
    });
  }

  it("validated writes reject a change whose scope is absent from its stored target", async store => {
    const model = minimal("model");
    const { evidenceRevisionIds, ...record } = fixture("change/valid/correction");
    const correction = scope => ({ ...record, targetRevisionId: model.revisionId, scope, sourceId: source.sourceId,
      assertedAt: { ...record.assertedAt, sourceId: source.sourceId } });
    await accept(store, "seed", [source, model]);
    keywords([source, model, correction(["/absent"])], ["consistency"]);
    const { error } = await reject(store, [correction(["/absent"])]);
    assert.deepEqual(error.details.issues.map(issue => issue.keyword), ["consistency"]);
    await accept(store, "attempt", [correction(["/name"])]);
  });

  it("validated writes reject a revision closing a predecessor cycle with a stored row", async store => {
    await accept(store, "seed", [source]);
    const next = { ...artifact("p", 8), previousRevisionId: artifact("p", 7).revisionId };
    // Legacy writes could leave a head whose predecessor did not exist yet.
    const head = { ...artifact("p", 7), previousRevisionId: next.revisionId };
    await store.transact(tx => writeOne(tx, { subjectId: "p", revisionId: head.revisionId, record: head }));
    keywords([source, head, next], ["predecessor-cycle", "predecessor-cycle"]);
    const { error } = await reject(store, [next]);
    assert.deepEqual(error.details.issues.map(issue => issue.keyword), ["predecessor-cycle", "predecessor-cycle"]);
  });

  const models = [1, 2, 3].map(n => ({ ...minimal("model"),
    modelId: minimal("model").modelId.slice(0, -1) + n, revisionId: base.revisionId.slice(0, -2) + "1" + n }));
  const claim = (id, n, child, parent, more) => {
    const record = fixture("lineage-assertion/valid/fork");
    return { ...record, lineageAssertionId: record.lineageAssertionId.slice(0, -1) + id,
      revisionId: base.revisionId.slice(0, -2) + "2" + n, sourceId: source.sourceId,
      assertedAt: { ...record.assertedAt, sourceId: source.sourceId },
      child: { kind: "model", modelId: models[child].modelId },
      parents: [{ kind: "model", modelId: models[parent].modelId }], ...more };
  };
  const forward = claim(1, 1, 0, 1);
  const reverse = claim(2, 2, 1, 0);
  const change = evidence => {
    const { evidenceRevisionIds, ...record } = fixture("change/valid/correction");
    return { ...record, targetRevisionId: forward.revisionId, scope: "whole-record", sourceId: source.sourceId,
      assertedAt: { ...record.assertedAt, sourceId: source.sourceId },
      ...(evidence && { evidenceRevisionIds: evidence }) };
  };

  it("validated writes keep a pinned lineage claim superseded by its stored head", async store => {
    // The head is two revisions on, so the whole predecessor chain is needed.
    const next = claim(1, 3, 0, 2, { previousRevisionId: forward.revisionId });
    const chain = [next, claim(1, 4, 0, 2, { previousRevisionId: next.revisionId })];
    const proposed = [change([reverse.revisionId])];
    keywords([source, ...models, forward, ...chain, reverse, ...proposed], []);
    await accept(store, "seed", [source, ...models, forward]);
    for (const [index, record] of chain.entries()) await accept(store, "revise-" + index, [record]);
    await accept(store, "reverse", [reverse]);
    await accept(store, "attempt", proposed);
  });

  it("validated writes keep a pinned lineage claim retired by a stored dispute", async store => {
    const disputed = claim(1, 3, 0, 1, { previousRevisionId: forward.revisionId, status: "disputed" });
    await accept(store, "seed", [source, ...models, forward]);
    keywords([source, ...models, forward, reverse], ["lineage-cycle"]);
    await reject(store, [reverse]);
    await accept(store, "dispute", [disputed]);
    keywords([source, ...models, forward, disputed, reverse, change()], []);
    await accept(store, "attempt", [reverse, change()]);
  });

  it("validated writes reject a change pinned into a stored lineage cycle", async store => {
    await accept(store, "seed", [source, ...models]);
    // Legacy writes could leave a cycle of individually valid assertions.
    for (const record of [forward, reverse]) {
      await store.transact(tx => writeOne(tx, {
        subjectId: record.lineageAssertionId, revisionId: record.revisionId, record }));
    }
    keywords([source, ...models, forward, reverse, change()], ["lineage-cycle"]);
    const { error } = await reject(store, [change()]);
    assert.deepEqual(error.details.issues.map(issue => issue.keyword), ["lineage-cycle"]);
    await accept(store, "repair", [claim(2, 3, 1, 0, { previousRevisionId: reverse.revisionId, status: "disputed" })]);
    await accept(store, "attempt", [change()]);
  });

  // closingEdges spends once per edge and once per popped vertex.
  // d -> c -> b -> a has three edges and four vertices in one source.
  const job2Steps = 7;
  const steps = 19; // 12 collection/reference steps plus Job 2 graph work (7).
  const closureSteps = 21; // The entire same-batch graph has six references and costs more to collect.
  const key = Object.keys(DEFAULT_LIMITS).find(name => /work|steps/i.test(name));
  const budget = workLimit => key ? { limits: { [key]: workLimit } } : { workLimit };

  for (const over of [0, 1]) {
    const boundary = over ? "reject one beyond" : "accept exactly at";
    const check = (store, options) => over ? reject(store, batch, options) : accept(store, "attempt", batch, options);

    it(`validated writes ${boundary} the record limit including stored ancestors`, async store => {
      // Shared source counts once. An unrelated seventh record must stay out.
      await accept(store, "seed", [...stored, artifact("unrelated", 7)]);
      keywords(closure, []);
      await check(store, { limits: { maxValidationRecords: closure.length - over } });
    });

    it(`validated writes ${boundary} the byte limit for a stored record`, async store => {
      const large = { ...b, limitations: ["x".repeat(512)] };
      keywords([source, a, large, c, ...batch], []);
      await accept(store, "seed", [source, a, large, c]);
      const size = canonicalBytes(large).length;
      assert.ok([...batch, source, a, c].every(r => canonicalBytes(r).length < size));
      await check(store, { limits: { maxRecordBytes: size - over } });
    });

    it(`validated writes ${boundary} the work limit including stored edges`, async store => {
      const workLimit = steps - over;
      keywords(closure, over ? ["validation-budget-exceeded"] : [], { workLimit: job2Steps - over });
      await accept(store, "seed", stored);
      await check(store, budget(workLimit));
    });
  }

  it("validated writes apply the limits and the budget before a stale head", async store => {
    const revise = (n, parent) => ({ ...artifact("a", n, parent), previousRevisionId: a.revisionId });
    await accept(store, "seed", stored);
    await accept(store, "revise", [revise(6)]);
    for (const [options, limit] of [[budget(1), key ?? "workLimit"],
      [{ limits: { maxValidationRecords: 1 } }, "maxValidationRecords"]]) {
      const { error } = await reject(store, [revise(7)], options);
      assert.deepEqual([error.code, error.details.limit], ["limit-exceeded", limit]);
    }
    // Within them the stale head still wins, also over another validation issue.
    for (const record of [revise(7), revise(7, "missing")]) {
      const { status, error } = await write(store, "attempt", [record]);
      assert.deepEqual([status, error.code], ["conflict", "stale-revision"]);
    }
  });

  it("validated writes accept 4096 records and reject 4097 without changing storage", async store => {
    const records = (count, offset = 0) => Array.from({ length: count }, (_, index) => ({ ...base,
      artifactId: "limit-" + (index + offset),
      revisionId: "urn:tessera:revision:00000001-0000-4000-8000-" + String(index + offset).padStart(12, "0"),
    }));
    const options = { limits: { maxRecordsPerOperation: 4097, maxRequestBytes: 4 * 1024 * 1024 } };
    await accept(store, "limit-4096", records(4096), options);
    await reject(store, records(4097, 4096), options);
  });

  it("validated writes reject budget exhaustion even for an acyclic same-batch graph", async store => {
    keywords(closure, []);
    keywords(closure, ["validation-budget-exceeded"], { workLimit: 1 });
    await reject(store, closure, budget(1));
    await accept(store, "attempt", closure, budget(closureSteps));
  });
}
