import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import {
  validateReleaseAssertionRecord, validateLineageAssertionRecord,
} from "../dist/contracts/canonical/release-lineage.js";

const read = (file) => JSON.parse(readFileSync(new URL(file, import.meta.url), "utf8"));
const schema = (name) => read(`../schemas/${name}.v1.schema.json`);
function fixture(kind, name) {
  const directory = name.startsWith("invalid-") ? "invalid" : "valid";
  return read(`../fixtures/canonical/${kind}/${directory}/${name}.json`);
}

const release = (name = "first-publication") => fixture("release-assertion", name);
const lineage = (name = "fork") => fixture("lineage-assertion", name);

const ajv = new Ajv2020({ strict: true, allErrors: true, ownProperties: true });
addFormats(ajv, ["date-time"]);
ajv.addSchema(schema("artifact-reference"));
ajv.addSchema(schema("record-common"));
const releaseSchema = ajv.compile(schema("release-assertion-record"));
const lineageSchema = ajv.compile(schema("lineage-assertion-record"));

function accept(input, checkSchema, validate) {
  const snapshot = structuredClone(input);
  assert.equal(checkSchema(input), true, JSON.stringify(checkSchema.errors));
  const result = validate(input);
  assert.deepEqual(result, { valid: true, value: snapshot, errors: [] });
  assert.equal(result.value, input);
}

function reject(input, checkSchema, validate, path) {
  assert.equal(checkSchema(input), false, JSON.stringify(input));
  rejectAt(input, validate, path);
}

function rejectAt(input, validate, path) {
  const result = validate(input);
  assert.equal(result.valid, false, JSON.stringify(input));
  assert.ok(result.errors.some((issue) => issue.path === path), JSON.stringify(result.errors));
}

const acceptRelease = (input) => accept(input, releaseSchema, validateReleaseAssertionRecord);
const acceptLineage = (input) => accept(input, lineageSchema, validateLineageAssertionRecord);
const rejectRelease = (input, path) => reject(input, releaseSchema, validateReleaseAssertionRecord, path);
const rejectLineage = (input, path) => reject(input, lineageSchema, validateLineageAssertionRecord, path);

test("release claims retain identity when their label, artifact, version and event time coincide", () => {
  const first = release();
  const disputed = release("disputed-publication");
  const differentTime = release("different-event-time");
  for (const claim of [first, disputed, differentTime]) acceptRelease(claim);
  for (const field of ["label", "artifactIds", "modelVersionId", "eventTime"]) {
    assert.deepEqual(disputed[field], first[field]);
  }
  assert.notEqual(disputed.sourceId, first.sourceId);
  assert.notEqual(disputed.releaseAssertionId, first.releaseAssertionId);
  assert.notEqual(differentTime.eventTime.value, first.eventTime.value);
  assert.notEqual(first.assertedAt.value, first.eventTime.value);
});

test("release accepts artifact-only and version-only targets", () => {
  acceptRelease(release("artifact-only-unknown-times"));
  const versionOnly = release();
  delete versionOnly.artifactIds;
  delete versionOnly.label;
  acceptRelease(versionOnly);
  delete versionOnly.modelVersionId;
  rejectRelease(versionOnly, "");
});

test("release rejects bad targets, identity, and extra fields", () => {
  rejectRelease(release("invalid-artifact-count"), "/artifactIds");
  rejectRelease(release("invalid-id"), "/releaseAssertionId");
  rejectRelease({ ...release(), artifactIds: [" \n"] }, "/artifactIds/0");
  rejectRelease({ ...release(), modelVersionId: lineage().child.modelId }, "/modelVersionId");
  rejectRelease({ ...release(), label: "" }, "/label");
  rejectRelease({ ...release(), "extra/~": true }, "/extra~1~0");
  rejectRelease({ ...release(), correction: {} }, "/correction");
});

for (const relation of ["fork", "continuation", "fine-tune", "adapter-of", "merge-of", "reimplementation"]) {
  test(`lineage accepts ${relation} with attributed, same-kind endpoints`, () => {
    const claim = lineage(relation);
    assert.equal(claim.relation, relation);
    acceptLineage(claim);
  });
}

test("competing lineage relations remain separately attributed", () => {
  const fork = lineage();
  const continuation = lineage("continuation");
  acceptLineage(fork);
  acceptLineage(continuation);
  assert.deepEqual(fork.child, continuation.child);
  assert.deepEqual(fork.parents, continuation.parents);
  for (const field of ["sourceId", "relation", "status", "lineageAssertionId", "revisionId"]) {
    assert.notEqual(fork[field], continuation[field]);
  }
});

test("lineage rejects invalid relations, multiplicities and endpoint tags or IDs", () => {
  const fork = lineage();
  const merge = lineage("merge-of");
  rejectLineage(lineage("invalid-merge-count"), "/parents");
  rejectLineage(lineage("invalid-endpoint-id"), "/parents/0/modelId");
  rejectLineage({ ...fork, parents: [] }, "/parents");
  rejectLineage({ ...merge, relation: "fork" }, "/parents");
  rejectLineage({ ...merge, parents: [merge.parents[0], merge.parents[0]] }, "/parents");
  rejectLineage({ ...fork, relation: "derived-from" }, "/relation");
  rejectLineage({ ...fork, parents: [merge.parents[0]] }, "/parents/0/kind");
  rejectLineage({ ...merge, parents: [merge.parents[0], fork.parents[0]] }, "/parents/1/kind");
  rejectLineage({ ...fork, child: { ...fork.child, note: "extra" } }, "/child/note");
  rejectLineage({ ...fork, lineageAssertionId: fork.revisionId }, "/lineageAssertionId");
});

test("lineage runtime rejects the child as a parent for either endpoint kind", () => {
  for (const name of ["fork", "merge-of"]) {
    const claim = lineage(name);
    claim.parents[0] = claim.child;
    assert.equal(lineageSchema(claim), true);
    const field = name === "fork" ? "modelId" : "modelVersionId";
    rejectAt(claim, validateLineageAssertionRecord, `/parents/0/${field}`);
  }
});

for (const [load, checkSchema, validate] of [
  [release, releaseSchema, validateReleaseAssertionRecord],
  [lineage, lineageSchema, validateLineageAssertionRecord],
]) {
  const type = load().recordType;
  test(`${type} requires valid attribution, assertion status and revision IDs`, () => {
    const claim = load();
    reject({ ...claim, sourceId: claim.revisionId }, checkSchema, validate, "/sourceId");
    reject({ ...claim, status: "unknown" }, checkSchema, validate, "/status");
    reject({ ...claim, schemaVersion: 1 }, checkSchema, validate, "/schemaVersion");
    reject({ ...claim, revisionId: claim.revisionId + "\n" }, checkSchema, validate, "/revisionId");
    reject({ ...claim, revisionId: claim.revisionId.replace("-4000-", "-5000-") }, checkSchema, validate, "/revisionId");
    reject({ ...claim, previousRevisionId: claim.sourceId }, checkSchema, validate, "/previousRevisionId");

    const next = { ...claim, previousRevisionId: claim.revisionId, revisionId: claim.revisionId.replace(/.$/, "9") };
    accept(next, checkSchema, validate);
    assert.equal(checkSchema({ ...claim, previousRevisionId: claim.revisionId }), true);
    rejectAt({ ...claim, previousRevisionId: claim.revisionId }, validate, "/previousRevisionId");
  });

  for (const field of type === "release-assertion" ? ["assertedAt", "eventTime"] : ["assertedAt"]) {
    test(`${type} ${field} requires an attributed qualifier and a valid instant or explicit null`, () => {
      const claim = load();
      const original = claim[field];
      for (const qualifier of ["exact", "approximate", "disputed", "inferred"]) {
        accept({ ...claim, [field]: { ...original, qualifier } }, checkSchema, validate);
      }
      accept({ ...claim, [field]: { ...original, value: null, qualifier: "unknown" } }, checkSchema, validate);

      const missing = { ...claim };
      delete missing[field];
      reject(missing, checkSchema, validate, `/${field}`);
      for (const [change, path] of [
        [{ qualifier: "unknown" }, "value"],
        [{ qualifier: "sometime" }, "qualifier"],
        [{ value: null }, "value"],
        [{ value: "2025-02-29T00:00:00Z" }, "value"],
        [{ value: "2026-01-01T25:00:00Z" }, "value"],
        [{ value: "2026-01-01" }, "value"],
        [{ value: "2026-01-01T00:00:00" }, "value"],
        [{ value: "2026-01-01 00:00:00Z" }, "value"],
        [{ value: "2026-01-01T00:00:00+0300" }, "value"],
        [{ value: "2026-01-01T00:00:00+24:00" }, "value"],
        [{ sourceId: claim.revisionId }, "sourceId"],
        [{ note: "extra" }, "note"],
      ]) {
        reject({ ...claim, [field]: { ...original, ...change } }, checkSchema, validate, `/${field}/${path}`);
      }
    });
  }
}
