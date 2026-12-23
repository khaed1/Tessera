import assert from "node:assert/strict";
import test from "node:test";
import { parseRecordSet, validateRecordSet } from "../dist/contracts/canonical/index.js";
import { assertIssue, assertValid, deepFreeze, id } from "./support/canonical/index.mjs";

const source = id("source", 1);
const rev = (n) => id("revision", n);
const time = { value: null, qualifier: "unknown", sourceId: source };
const known = { state: "known", value: "v", sourceId: source };
const record = (recordType, n, fields) => ({ schemaVersion: "1", recordType, revisionId: rev(n), ...fields });
const assertion = { sourceId: source, status: "asserted", assertedAt: time };
const artifact = (artifactId, n, fields = {}) => record("artifact", n, {
  artifactId, scope: "whole-file", fingerprints: "unknown", byteLength: null, memberships: [],
  derivation: "unknown", derivedFrom: [], disclosureClassification: "unknown", ...fields,
});
const derived = (...parents) => ({
  derivation: "derived", derivedFrom: parents.map((artifactId) => ({ artifactId, sourceId: source, status: "asserted" })),
});
const change = (n, fields) => record("change", n, {
  changeId: id("change", n), action: "dispute", targetRevisionId: rev(4), scope: "whole-record",
  sourceId: source, assertedAt: time, disclosure: "public", ...fields,
});

/** One valid set holding all eleven kinds. Revision numbers are the array positions. */
function records() {
  const model = id("model", 1);
  const version = id("model-version", 1);
  const eventCommon = {
    attribution: { sourceId: source, status: "asserted" }, time, disclosureClassification: "public",
  };
  return [
    record("source", 1, { sourceId: source, sourceType: "repository" }),
    record("model", 2, { modelId: model, name: "Child" }),
    record("model", 3, { modelId: id("model", 2), name: "Parent" }),
    record("model-version", 4, { modelVersionId: version, modelId: model }),
    artifact("a", 5),
    artifact("b", 6, derived("a")),
    record("release-assertion", 7, {
      releaseAssertionId: id("release-assertion", 1), ...assertion, eventTime: time,
      modelVersionId: version, artifactIds: ["a"],
    }),
    record("lineage-assertion", 8, {
      lineageAssertionId: id("lineage-assertion", 1), ...assertion, relation: "fork",
      child: { kind: "model", modelId: model }, parents: [{ kind: "model", modelId: id("model", 2) }],
    }),
    record("package-manifest", 9, {
      manifestId: id("manifest", 1), sourceId: source, version: { kind: "resolved", modelVersionId: version },
      scope: { description: "Upload", coverage: "unknown", qualification: "Not declared" },
      basis: "intake-observed", dependencyState: "unknown", disclosure: { classification: "public" },
      components: [{
        entryKey: "weights", reference: { kind: "resolved", artifactId: "a" }, role: "weights",
        presence: "present", basis: "observed", sourceId: source, requirement: "required",
      }],
    }),
    record("completeness-assessment", 10, {
      assessmentId: id("completeness-assessment", 1),
      manifest: { manifestId: id("manifest", 1), manifestRevisionId: rev(9) },
      scope: { description: "All", qualification: "Archive only" },
      criteria: { description: "Listed", qualification: "Presence only" },
      entries: [{ entryKey: "weights", result: "satisfied" }],
      assessor: { kind: "source", sourceId: source }, method: { name: "listing" }, assessedAt: time,
      evidence: [id("evidence", 1)], outcome: "complete-within-scope", limitations: [],
    }),
    record("occurrence", 11, {
      occurrenceId: id("occurrence", 1), artifact: { artifactId: "a", artifactRevisionId: rev(5) },
      originSourceId: source, acquisitionId: "external-key", location: known, capture: known,
      extent: "complete", observedScope: "whole file", ...eventCommon,
    }),
    record("transformation", 12, {
      transformationId: id("transformation", 1),
      inputs: [{ kind: "exact", pin: { artifactId: "a", artifactRevisionId: rev(5) } }],
      output: { artifactId: "b", artifactRevisionId: rev(6) },
      occurrences: [{ occurrenceId: id("occurrence", 1), occurrenceRevisionId: rev(11) }],
      operation: "quantization", tool: known, toolVersion: known, implementation: known, configuration: known,
      actor: known, effect: "lossy", lineage: "derived", ...eventCommon,
    }),
    change(13, { scope: ["/modelId"], evidenceRevisionIds: [rev(5)] }),
    change(14, { action: "supersession", targetRevisionId: rev(5), reason: "r", purpose: "p", replacementRevisionId: rev(15) }),
    artifact("a", 15, { previousRevisionId: rev(5) }),
  ];
}

/** The index of a kind's first record in records(). */
const at = (set, kind) => set.findIndex((item) => item.recordType === kind);

test("integration: a set of all eleven kinds is accepted unchanged in any order", () => {
  const set = deepFreeze(records());
  assert.equal(new Set(set.map((item) => item.recordType)).size, 11);
  const result = validateRecordSet(set);
  assertValid(result);
  assert.equal(result.value, set);
  assertValid(validateRecordSet(set.toReversed()));
  assert.equal(parseRecordSet(set), set);
});

test("integration: conflicting and disputed records are all kept", () => {
  const set = records();
  set.push(change(16, {}), change(17, { targetRevisionId: rev(16) }));
  set.push({ ...set[at(set, "lineage-assertion")], lineageAssertionId: id("lineage-assertion", 2), revisionId: rev(18),
    status: "disputed", child: set[7].parents[0], parents: [set[7].child] });
  assertValid(validateRecordSet(set));
});

function accepts(set) {
  deepFreeze(set);
  const result = validateRecordSet(set);
  assertValid(result);
  assert.equal(result.value, set);
  assertValid(validateRecordSet(set.toReversed()));
}

function rejects(set, path, keyword) {
  const result = validateRecordSet(deepFreeze(set));
  assertIssue(result, path, keyword);
  assert.equal(result.errors.length, 1, JSON.stringify(result.errors));
  assert.equal(result.errors[0].instancePath, path);
}

function replacementSet(action, target = rev(5), replacement = rev(15)) {
  const set = records();
  set[13] = change(14, {
    action, targetRevisionId: target, replacementRevisionId: replacement, reason: "r",
    ...(action === "supersession" ? { purpose: "p" } : {}),
  });
  return set;
}

for (const action of ["correction", "clarification", "reassessment", "supersession"]) {
  test(`change: ${action} accepts a same-kind, same-subject replacement`, () => {
    accepts(replacementSet(action));
  });
  test(`change: ${action} rejects a replacement of another kind`, () => {
    // The original integration supersession paired a model-version with an artifact.
    rejects(replacementSet(action, rev(4), rev(15)), "/13/replacementRevisionId", "wrong-kind");
  });
}

for (const action of ["correction", "clarification", "reassessment"]) {
  test(`change: ${action} rejects another subject of the same kind`, () => {
    rejects(replacementSet(action, rev(5), rev(6)), "/13/replacementRevisionId", "wrong-subject");
  });
  test(`change: ${action} may omit the replacement`, () => {
    const set = replacementSet(action);
    delete set[13].replacementRevisionId;
    accepts(set);
  });
}

test("change: supersession may identify another subject of the same kind", () => {
  accepts(replacementSet("supersession", rev(5), rev(6)));
});

test("change: supersession may not omit the replacement", () => {
  // Unlike the other replacing actions, the record schema requires it.
  const set = replacementSet("supersession");
  delete set[13].replacementRevisionId;
  const result = validateRecordSet(deepFreeze(set));
  assertIssue(result, "/13/replacementRevisionId", "required");
  assert.ok(result.errors.every(({ path }) => path.startsWith("/13")), JSON.stringify(result.errors));
});

test("change: lineage assertions with identical endpoints retain distinct canonical subjects", () => {
  const set = replacementSet("correction", rev(8), rev(16));
  set.push({ ...set[7], revisionId: rev(16), lineageAssertionId: id("lineage-assertion", 2) });
  rejects(set, "/13/replacementRevisionId", "wrong-subject");
  const sameSubject = structuredClone(set);
  sameSubject[15] = { ...sameSubject[7], revisionId: rev(16), previousRevisionId: rev(8) };
  accepts(sameSubject);
});

test("change: an unresolved target retains its original pin diagnostic", () => {
  rejects(replacementSet("correction", rev(99), rev(15)), "/13/targetRevisionId", "dangling-reference");
});

function addOccurrence(set, n, artifact) {
  const occurrence = { ...set[10], occurrenceId: id("occurrence", n), revisionId: rev(n), artifact };
  set.push(occurrence);
  set[11].occurrences.push({ occurrenceId: occurrence.occurrenceId, occurrenceRevisionId: occurrence.revisionId });
}

test("transformation: an occurrence can pin the exact input or the exact output", () => {
  accepts(records());
  const set = records();
  set[10].artifact = { ...set[11].output };
  accepts(set);
});

test("transformation: multiple occurrences can pin exact inputs and output", () => {
  const set = records();
  set.push(artifact("c", 16));
  const input = { artifactId: "c", artifactRevisionId: rev(16) };
  const laterInput = { artifactId: "a", artifactRevisionId: rev(15) };
  set[11].inputs.push({ kind: "exact", pin: input }, { kind: "exact", pin: laterInput });
  addOccurrence(set, 17, input);
  addOccurrence(set, 18, { ...set[11].output });
  addOccurrence(set, 19, { ...set[11].inputs[0].pin });
  addOccurrence(set, 20, laterInput);
  accepts(set);
});

test("transformation: two inputs may be different revisions of one artifact, each with its own occurrence", () => {
  const set = records();
  const later = { artifactId: "a", artifactRevisionId: rev(15) };
  set[11].inputs.push({ kind: "exact", pin: later });
  addOccurrence(set, 16, later);
  assert.deepEqual(set[11].inputs.map(({ pin }) => pin), [set[10].artifact, set[15].artifact]);
  accepts(set);
  const third = structuredClone(set);
  third.push(artifact("a", 17, { previousRevisionId: rev(15) }));
  third[15].artifact = { artifactId: "a", artifactRevisionId: rev(17) };
  rejects(third, "/11/occurrences/1/occurrenceRevisionId", "consistency");
});

test("transformation: unresolved inputs can coexist with occurrences of exact inputs and output", () => {
  const set = records();
  set[11].inputs.push({ kind: "unresolved", reason: "No exact input identity" });
  addOccurrence(set, 16, { ...set[11].output });
  accepts(set);
});

test("transformation: only the output supplies a match when all inputs are unresolved", () => {
  const set = records();
  set[11].inputs = [{ kind: "unresolved", description: "a", reason: "No exact input revision" }];
  rejects(set, "/11/occurrences/0/occurrenceRevisionId", "consistency");
  const outputOnly = structuredClone(set);
  outputOnly[10].artifact = { ...outputOnly[11].output };
  accepts(outputOnly);
  const noOccurrences = structuredClone(set);
  delete noOccurrences[11].occurrences;
  accepts(noOccurrences);
});

test("transformation: mismatched artifact identity keeps the occurrence's pin diagnostic", () => {
  const set = records();
  set[10].artifact.artifactId = "b";
  rejects(set, "/10/artifact/artifactRevisionId", "wrong-subject");
  rejects(set.toReversed(), "/4/artifact/artifactRevisionId", "wrong-subject");
});

test("transformation: a different revision of the same input or output does not match", () => {
  const input = records();
  input[10].artifact.artifactRevisionId = rev(15);
  rejects(input, "/11/occurrences/0/occurrenceRevisionId", "consistency");
  const output = records();
  output.push(artifact("b", 16, { previousRevisionId: rev(6) }));
  output[10].artifact = { artifactId: "b", artifactRevisionId: rev(16) };
  rejects(output, "/11/occurrences/0/occurrenceRevisionId", "consistency");
});

test("transformation: an unrelated occurrence cannot fill even a described unresolved input", () => {
  const set = records();
  set.push(artifact("c", 16));
  set[11].inputs.push({ kind: "unresolved", reason: "Input is unpinned", description: "c" });
  set[10].artifact = { artifactId: "c", artifactRevisionId: rev(16) };
  rejects(set, "/11/occurrences/0/occurrenceRevisionId", "consistency");
});

test("transformation: each occurrence must match independently", () => {
  const set = records();
  set.push(artifact("c", 16));
  addOccurrence(set, 17, { artifactId: "c", artifactRevisionId: rev(16) });
  rejects(set, "/11/occurrences/1/occurrenceRevisionId", "consistency");
});

test("transformation: the pinned occurrence revision is used even after it is superseded", () => {
  const set = records();
  set.push({ ...set[10], revisionId: rev(16), previousRevisionId: rev(11),
    artifact: { artifactId: "a", artifactRevisionId: rev(15) } });
  accepts(set);
  const later = structuredClone(set);
  later[11].occurrences[0].occurrenceRevisionId = rev(16);
  rejects(later, "/11/occurrences/0/occurrenceRevisionId", "consistency");
});

test("transformation: dangling or wrong-subject occurrence pins retain their diagnostics", () => {
  const dangling = records();
  dangling[11].occurrences[0].occurrenceRevisionId = rev(99);
  rejects(dangling, "/11/occurrences/0/occurrenceRevisionId", "dangling-reference");
  const wrongSubject = records();
  wrongSubject.push(artifact("c", 16));
  addOccurrence(wrongSubject, 17, { artifactId: "c", artifactRevisionId: rev(16) });
  wrongSubject[11].occurrences = [{
    occurrenceId: id("occurrence", 1), occurrenceRevisionId: rev(17),
  }];
  rejects(wrongSubject, "/11/occurrences/0/occurrenceRevisionId", "wrong-subject");
});

test("transformation: an occurrence's unresolved artifact pin keeps its dangling-reference diagnostic", () => {
  const set = records();
  set[10].artifact.artifactRevisionId = rev(99);
  rejects(set, "/10/artifact/artifactRevisionId", "dangling-reference");
});

const missing = rev(99);
/** [name, kind, mutation of that record, path after the index, keyword] */
const negatives = [
  ["nested source", "source", (r) => { r.affiliations = [{ relation: "funded-by", sourceId: id("source", 9), assertedBy: source }]; }, "/affiliations/0/sourceId", "dangling-reference"],
  ["verifier", "source", (r) => { r.verifiedIdentity = { value: "v", verifiedBy: id("source", 9), evidence: { evidenceId: id("evidence", 1) } }; }, "/verifiedIdentity/verifiedBy", "dangling-reference"],
  ["time source", "release-assertion", (r) => { r.eventTime = { ...time, sourceId: id("source", 9) }; }, "/eventTime/sourceId", "dangling-reference"],
  ["component source", "package-manifest", (r) => { r.components[0].sourceId = id("source", 9); }, "/components/0/sourceId", "dangling-reference"],
  ["context source", "occurrence", (r) => { r.location = { ...known, sourceId: id("source", 9) }; }, "/location/sourceId", "dangling-reference"],
  ["origin source", "occurrence", (r) => { r.originSourceId = id("source", 9); }, "/originSourceId", "dangling-reference"],
  ["release artifact", "release-assertion", (r) => { r.artifactIds = ["gone"]; }, "/artifactIds/0", "dangling-reference"],
  ["release version kind", "release-assertion", (r) => { r.modelVersionId = id("model-version", 9); }, "/modelVersionId", "dangling-reference"],
  ["lineage parent", "lineage-assertion", (r) => { r.parents = [{ kind: "model", modelId: id("model", 9) }]; }, "/parents/0/modelId", "dangling-reference"],
  ["manifest component", "package-manifest", (r) => { r.components[0].reference.artifactId = source; }, "/components/0/reference/artifactId", "wrong-kind"],
  ["manifest version", "package-manifest", (r) => { r.version.modelVersionId = id("model-version", 9); }, "/version/modelVersionId", "dangling-reference"],
  ["manifest pin", "completeness-assessment", (r) => { r.manifest.manifestRevisionId = missing; }, "/manifest/manifestRevisionId", "dangling-reference"],
  ["manifest pin kind", "completeness-assessment", (r) => { r.manifest.manifestRevisionId = rev(5); }, "/manifest/manifestRevisionId", "wrong-kind"],
  ["coverage", "completeness-assessment", (r) => { r.entries.push({ entryKey: "other", result: "satisfied" }); }, "/entries/1/entryKey", "consistency"],
  ["artifact pin", "occurrence", (r) => { r.artifact.artifactRevisionId = rev(6); }, "/artifact/artifactRevisionId", "wrong-subject"],
  ["input pin", "transformation", (r) => { r.inputs[0].pin.artifactRevisionId = missing; }, "/inputs/0/pin/artifactRevisionId", "dangling-reference"],
  ["output pin", "transformation", (r) => { r.output.artifactRevisionId = rev(2); }, "/output/artifactRevisionId", "wrong-kind"],
  ["occurrence pin", "transformation", (r) => { r.occurrences[0].occurrenceRevisionId = rev(5); }, "/occurrences/0/occurrenceRevisionId", "wrong-kind"],
  ["change target", "change", (r) => { r.targetRevisionId = missing; }, "/targetRevisionId", "dangling-reference"],
  ["change replacement", "change", (r) => { r.action = "correction"; r.reason = "r"; r.replacementRevisionId = missing; }, "/replacementRevisionId", "dangling-reference"],
  ["change evidence", "change", (r) => { r.evidenceRevisionIds = [missing]; }, "/evidenceRevisionIds/0", "dangling-reference"],
  ["change pointer", "change", (r) => { r.scope = ["/nothing"]; }, "/scope/0", "consistency"],
  ["predecessor", "release-assertion", (r) => { r.previousRevisionId = rev(8); }, "/previousRevisionId", "wrong-kind"],
  ["record-local rule", "lineage-assertion", (r) => { r.parents = [{ ...r.child }]; }, "/parents/0/modelId", "consistency"],
];

for (const [name, kind, mutate, path, keyword] of negatives) {
  test(`integration: ${name} is reported at ${path}`, () => {
    const set = structuredClone(records());
    const index = at(set, kind);
    mutate(set[index]);
    const result = validateRecordSet(set);
    assertIssue(result, `/${index}${path}`, keyword);
    assert.equal(result.errors.length, 1, JSON.stringify(result.errors));
  });
}

test("integration: one identity cannot serve two records or two kinds", () => {
  const set = records();
  set.push(change(16, { changeId: id("change", 13) }));
  assertIssue(validateRecordSet(set), `/${set.length - 1}/changeId`, "duplicate-id");
  const release = records();
  release.push({ ...release[6], revisionId: rev(16) });
  assertIssue(validateRecordSet(release), `/${release.length - 1}/releaseAssertionId`, "duplicate-id");
});

test("integration: artifact derivedFrom cycles are checked on current artifact heads", () => {
  const set = records();
  set[4] = artifact("a", 5, derived("b"));
  set.splice(set.length - 1, 1, artifact("a", 15, { previousRevisionId: rev(5), ...derived("b") }));
  // Reported on the current head of "a"; the superseded revision is history.
  assertIssue(validateRecordSet(set), "/14/derivedFrom/0/artifactId", "derivation-cycle");
});
