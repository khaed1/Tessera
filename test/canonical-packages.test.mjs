import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assessmentCoverageIssues, PackageRecordValidationError,
  parseCompletenessAssessmentRecord, parsePackageManifestRecord,
  validateCompletenessAssessmentRecord, validatePackageManifestRecord,
} from "../dist/contracts/canonical/packages.js";
import { validateCanonicalRecord } from "../dist/contracts/canonical/records.js";
import { assertIssue, compileSchema, deepFreeze, listJson, readJson, readSchema } from "./support/canonical/index.mjs";

const contracts = [
  {
    kind: "package-manifest", name: "PackageManifestRecord", subject: "manifestId",
    validate: validatePackageManifestRecord, parse: parsePackageManifestRecord,
    invalid: {
      "wrong-record-type.json": ["/recordType", "const"],
      "wrong-version.json": ["/schemaVersion", "const"],
      "unknown-property.json": ["/trusted", "additionalProperties"],
      "uppercase-id.json": ["/manifestId", "pattern"],
      "wrong-kind-id.json": ["/manifestId", "pattern"],
      "self-predecessor.json": ["/previousRevisionId", "consistency"],
      "missing-revision-context.json": ["/revisionContext", "dependentRequired"],
      "context-without-predecessor.json": ["/previousRevisionId", "dependentRequired"],
      "blank-revision-reason.json": ["/revisionContext/reason", "pattern"],
      "unknown-time-with-value.json": ["/revisionContext/time", "oneOf"],
      "known-time-null.json": ["/revisionContext/time", "oneOf"],
      "missing-version.json": ["/version", "required"],
      "partial-without-qualification.json": ["/scope/qualification", "required"],
      "unknown-basis.json": ["/basis", "enum"],
      "empty-dependency-state.json": ["/dependencyState", "enum"],
      "blank-artifact-id.json": ["/components/0/reference/artifactId", "pattern"],
      "external-present.json": ["/components/0/presence", "not"],
      "conditional-without-condition.json": ["/components/0/condition", "required"],
      "condition-without-conditional.json": ["/components/0", "not"],
      "verified-presence.json": ["/components/0/presence", "enum"],
      "repeated-algorithm.json": ["/components/0/fingerprints/1/algorithm", "consistency"],
      "duplicate-entry-key.json": ["/components/1/entryKey", "consistency"],
      "repeated-claim.json": ["/components/1", "consistency"],
      "none-with-own-external.json": ["/components/0/requirement", "consistency"],
      "listed-without-external.json": ["/dependencyState", "consistency"],
      "unknown-disclosure.json": ["/disclosure/classification", "enum"],
    },
  },
  {
    kind: "completeness-assessment", name: "CompletenessAssessmentRecord", subject: "assessmentId",
    validate: validateCompletenessAssessmentRecord, parse: parseCompletenessAssessmentRecord,
    invalid: {
      "wrong-record-type.json": ["/recordType", "const"],
      "wrong-version.json": ["/schemaVersion", "const"],
      "unknown-property.json": ["/complete", "additionalProperties"],
      "uppercase-id.json": ["/assessmentId", "pattern"],
      "self-predecessor.json": ["/previousRevisionId", "consistency"],
      "missing-revision-context.json": ["/revisionContext", "dependentRequired"],
      "context-without-predecessor.json": ["/previousRevisionId", "dependentRequired"],
      "missing-manifest-revision.json": ["/manifest/manifestRevisionId", "required"],
      "wrong-kind-manifest.json": ["/manifest/manifestId", "pattern"],
      "unqualified-scope.json": ["/scope/qualification", "required"],
      "unqualified-criteria.json": ["/criteria/qualification", "required"],
      "unknown-outcome.json": ["/outcome", "enum"],
      "unknown-entry-result.json": ["/entries/0/result", "enum"],
      "known-time-null.json": ["/assessedAt", "oneOf"],
      "unknown-time-with-value.json": ["/assessedAt", "oneOf"],
      "process-without-source.json": ["/assessor/sourceId", "required"],
      "duplicate-entry-key.json": ["/entries/1/entryKey", "consistency"],
      "complete-with-missing.json": ["/entries/1/result", "consistency"],
      "complete-with-external.json": ["/entries/1/result", "consistency"],
      "complete-without-entries.json": ["/outcome", "consistency"],
      "external-outcome-without-external.json": ["/outcome", "consistency"],
      "incomplete-without-gap.json": ["/outcome", "consistency"],
      "not-assessed-with-result.json": ["/outcome", "consistency"],
      "conflicting-without-conflict.json": ["/outcome", "consistency"],
    },
  },
];

for (const contract of contracts) {
  const { kind, name, subject, validate, parse } = contract;
  const dir = `fixtures/canonical/${kind}`;
  const schema = readSchema(`${kind}-record`);
  const raw = compileSchema(`${kind}-record`);

  test(`${name}: closed, versioned 2020-12 schema and complete fixture catalogs`, () => {
    assert.equal(schema.$schema, "https://json-schema.org/draft/2020-12/schema");
    assert.equal(schema.$id, `https://github.com/khaed1/Tessera/schemas/${kind}-record.v1.schema.json`);
    assert.equal(schema.additionalProperties, false);
    assert.equal(schema.properties.schemaVersion.const, "1");
    assert.equal(schema.properties.recordType.const, kind);
    assert.ok(schema.required.includes(subject) && schema.required.includes("revisionId"));
    assert.ok(!schema.required.includes("previousRevisionId"));
    // This historical fixture becomes locally valid: omitted keys may supply
    // the partial gap. Its coverage behavior is tested below against a manifest.
    const coverageFixtures = kind === "completeness-assessment" ? ["partially-assessed-without-gap.json"] : [];
    assert.deepEqual(listJson(`${dir}/invalid`), [...Object.keys(contract.invalid), ...coverageFixtures].sort());
    // full.json shows every field and minimal.json only the required ones.
    assert.deepEqual(Object.keys(readJson(`${dir}/valid/full.json`)).sort(), Object.keys(schema.properties).sort());
    assert.deepEqual(Object.keys(readJson(`${dir}/valid/minimal.json`)).sort(), [...schema.required].sort());
  });

  for (const file of listJson(`${dir}/valid`)) {
    test(`${name}: valid fixture ${file} is accepted unchanged and round-trips`, () => {
      const value = deepFreeze(readJson(`${dir}/valid/${file}`));
      assert.equal(raw(value), true, JSON.stringify(raw.errors));
      const result = validate(value);
      assert.deepEqual(result, { valid: true, value, errors: [] });
      assert.equal(result.value, value, "return the supplied value itself");
      assert.equal(parse(value), value);
      assert.deepEqual(validate(JSON.parse(JSON.stringify(value))).valid, true);
    });
  }

  for (const [file, [path, keyword]] of Object.entries(contract.invalid)) {
    test(`${name}: invalid fixture ${file} is rejected at ${path || "<root>"} [${keyword}]`, () => {
      const value = deepFreeze(readJson(`${dir}/invalid/${file}`));
      const before = JSON.stringify(value);
      assertIssue(validate(value), path, keyword);
      assert.equal(JSON.stringify(value), before);
      assert.throws(() => parse(value), (error) => error instanceof PackageRecordValidationError &&
        error.contract === name && error.errors.some((issue) => issue.path === path && issue.keyword === keyword));
    });
  }

  test(`${name}: rejects non-objects and inherited keys`, () => {
    for (const value of [null, [], "record", 1, true]) assertIssue(validate(value), "", "type");
    const inherited = Object.create(readJson(`${dir}/valid/minimal.json`));
    assert.equal(validate(inherited).valid, false);
  });
}

const manifest = () => readJson("fixtures/canonical/package-manifest/valid/full.json");
const assessment = () => readJson("fixtures/canonical/completeness-assessment/valid/full.json");

test("the literal package-manifest record type leaves the unsupported 'manifest' type rejected", () => {
  assertIssue(validateCanonicalRecord({ ...manifest(), recordType: "manifest" }), "/recordType", "enum");
  assertIssue(validatePackageManifestRecord({ ...manifest(), recordType: "manifest" }), "/recordType", "const");
});

test("conflicting declarations from different sources and bases are retained, not resolved", () => {
  const value = manifest();
  const [declared, observed] = value.components;
  assert.equal(declared.reference.artifactId, observed.reference.artifactId);
  assert.notEqual(declared.presence, observed.presence);
  assert.equal(validatePackageManifestRecord(value).valid, true);
  // A second source declaring the same thing differently is also kept.
  const other = { ...structuredClone(declared), entryKey: "weights-other", sourceId: observed.sourceId, presence: "unknown" };
  assert.equal(validatePackageManifestRecord({ ...value, components: [...value.components, other] }).valid, true);
});

test("an external-dependency component from another source does not contradict the manifest source's 'none'", () => {
  const value = readJson("fixtures/canonical/package-manifest/valid/no-dependencies.json");
  const external = { ...structuredClone(value.components[0]), entryKey: "base-model", requirement: "external-dependency",
    presence: "unavailable", basis: "observed", sourceId: "urn:tessera:source:12345678-1234-4234-8234-123456789ab2" };
  assert.equal(validatePackageManifestRecord({ ...value, components: [...value.components, external] }).valid, true);
});

test("explicit unknown dependency state is distinct from none", () => {
  const unknown = readJson("fixtures/canonical/package-manifest/valid/minimal.json");
  assert.equal(unknown.dependencyState, "unknown");
  assert.equal(validatePackageManifestRecord(unknown).valid, true);
  for (const value of [null, "", undefined]) {
    assert.equal(validatePackageManifestRecord({ ...unknown, dependencyState: value }).valid, false);
  }
});

test("external dependencies are never present bytes, for every non-present presence they are accepted", () => {
  const value = manifest();
  for (const presence of ["missing", "unavailable", "restricted", "not-inspected", "unknown"]) {
    const components = value.components.map((c) => c.requirement === "external-dependency" ? { ...c, presence } : c);
    assert.equal(validatePackageManifestRecord({ ...value, components }).valid, true, presence);
  }
});

test("presence carries no integrity status and fingerprints stay assertions", () => {
  const value = manifest();
  for (const field of ["verified", "integrity", "verificationResult"]) {
    assertIssue(validatePackageManifestRecord({ ...value, components: [{ ...value.components[0], [field]: true }] }),
      `/components/0/${field}`, "additionalProperties");
  }
  const { fingerprints, ...unfingerprinted } = value.components[0];
  assert.ok(fingerprints);
  assert.equal(validatePackageManifestRecord({ ...value, components: [unfingerprinted, ...value.components.slice(1)] }).valid, true);
});

test("time context: null value if and only if the qualifier is unknown", () => {
  const sourceId = "urn:tessera:source:12345678-1234-4234-8234-123456789ab3";
  for (const qualifier of ["exact", "approximate", "disputed", "inferred"]) {
    assert.equal(validateCompletenessAssessmentRecord({ ...assessment(), assessedAt: { value: "2026", qualifier, sourceId } }).valid, true);
    assert.equal(validateCompletenessAssessmentRecord({ ...assessment(), assessedAt: { value: null, qualifier, sourceId } }).valid, false);
  }
  assert.equal(validateCompletenessAssessmentRecord({ ...assessment(), assessedAt: { value: null, qualifier: "unknown", sourceId } }).valid, true);
  assert.equal(validateCompletenessAssessmentRecord({ ...assessment(), assessedAt: { value: "2026", qualifier: "unknown", sourceId } }).valid, false);
  assertIssue(validateCompletenessAssessmentRecord({ ...assessment(), assessedAt: { value: "2026", qualifier: "exact" } }),
    "/assessedAt/sourceId", "required");
});

test("an assessment pins an exact manifest revision and is validated without the manifest", () => {
  const value = assessment();
  assert.deepEqual(Object.keys(value.manifest).sort(), ["manifestId", "manifestRevisionId"]);
  // Entry keys that no manifest declares are a set-level finding, not a record error.
  const entries = [...value.entries, { entryKey: "not-in-any-manifest", result: "satisfied" }];
  assert.equal(validateCompletenessAssessmentRecord({ ...value, entries }).valid, true);
});

test("every permitted outcome has an accepted fixture", () => {
  const outcomes = new Set(listJson("fixtures/canonical/completeness-assessment/valid")
    .map((file) => readJson(`fixtures/canonical/completeness-assessment/valid/${file}`).outcome));
  assert.deepEqual([...outcomes].sort(), readSchema("completeness-assessment-record").properties.outcome.enum.slice().sort());
});

// The full fixtures intentionally disagree about a declared/observed component.
// Explicitly include that independent observation in full-coverage assessments.
const coveredAssessment = () => {
  const value = assessment();
  value.entries.push({ entryKey: "weights-observed", result: "satisfied" });
  return value;
};
const coverage = (value, pinned = manifest()) => assessmentCoverageIssues(deepFreeze(structuredClone(value)), deepFreeze(structuredClone(pinned)));
const coverageIssue = (issues, path, entryKey) => {
  assert.ok(issues.some((issue) => issue.path === path && issue.instancePath === path &&
    issue.keyword === "consistency" && (entryKey === undefined || issue.params.entryKey === entryKey)), JSON.stringify(issues));
};

test("coverage defaults to every key, including independent observations; prose does not narrow it", () => {
  const value = assessment();
  assert.equal(validateCompletenessAssessmentRecord(value).valid, true);
  value.scope.description = "Only weights";
  value.scope.qualification = "Only publisher declarations";
  const issues = coverage(value);
  assert.equal(issues.length, 1);
  coverageIssue(issues, "/entries", "weights-observed");
  assert.deepEqual(coverage(coveredAssessment()), []);
});

test("coverage rejects absent and wrong-revision entry keys without affecting local validation", () => {
  const value = coveredAssessment();
  value.entries.push({ entryKey: "old-revision-only", result: "satisfied" });
  assert.equal(validateCompletenessAssessmentRecord(value).valid, true);
  coverageIssue(coverage(value), "/entries/5/entryKey", "old-revision-only");
  const older = manifest();
  older.revisionId = older.previousRevisionId;
  older.components.push({ ...older.components[0], entryKey: "old-revision-only" });
  const oldAssessment = structuredClone(value);
  oldAssessment.manifest.manifestRevisionId = older.revisionId;
  assert.deepEqual(coverage(oldAssessment, older), []);
  coverageIssue(coverage(value, older), "/manifest/manifestRevisionId");
  const other = manifest();
  other.manifestId = "urn:tessera:manifest:12345678-1234-4234-8234-123456789ab1";
  coverageIssue(coverage(value, other), "/manifest/manifestId");
});

test("qualified subsets are nonempty, unique text keys in both schema and runtime", () => {
  const raw = compileSchema("completeness-assessment-record");
  for (const [entryKeys, path, keyword] of [
    [[], "/scope/entryKeys", "minItems"],
    [["weights", "weights"], "/scope/entryKeys", "uniqueItems"],
    [[" "], "/scope/entryKeys/0", "pattern"],
    [[1], "/scope/entryKeys/0", "type"],
    [null, "/scope/entryKeys", "type"],
  ]) {
    const value = assessment();
    value.scope.entryKeys = entryKeys;
    assert.equal(raw(value), false);
    assertIssue(validateCompletenessAssessmentRecord(value), path, keyword);
  }
  const value = assessment();
  value.scope.entryKeys = ["weights"];
  value.entries = [{ entryKey: "weights", result: "satisfied" }];
  value.outcome = "complete-within-scope";
  assert.equal(raw(value), true, JSON.stringify(raw.errors));
  assert.equal(validateCompletenessAssessmentRecord(value).valid, true);
  assert.deepEqual(coverage(value), []);
});

test("subset members must exist and assessment entries must stay inside the subset", () => {
  const value = coveredAssessment();
  value.scope.entryKeys = ["weights", "absent"];
  const issues = coverage(value);
  coverageIssue(issues, "/scope/entryKeys/1", "absent");
  for (let i = 1; i < value.entries.length; i++) {
    coverageIssue(issues, `/entries/${i}/entryKey`, value.entries[i].entryKey);
  }
  // Local validation neither looks up subset members nor interprets scope prose.
  assert.equal(validateCompletenessAssessmentRecord(value).valid, true);
});

test("all five non-partial outcomes require coverage of every scoped key", () => {
  for (const [outcome, result] of [
    ["complete-within-scope", "satisfied"],
    ["complete-with-external-dependencies", "external"],
    ["incomplete", "missing"],
    ["conflicting-declarations", "conflicting"],
    ["insufficient-evidence", "unknown"],
  ]) {
    const value = coveredAssessment();
    value.outcome = outcome;
    value.entries = value.entries.map((entry) => ({ ...entry, result }));
    assert.equal(validateCompletenessAssessmentRecord(value).valid, true, outcome);
    assert.deepEqual(coverage(value), [], outcome);
    value.entries.pop();
    coverageIssue(coverage(value), "/entries", "weights-observed");
    value.scope.entryKeys = value.entries.map(({ entryKey }) => entryKey);
    assert.deepEqual(coverage(value), [], outcome);
  }
});

test("partial omissions mean not assessed; a fully covered partial claim needs an explicit gap", () => {
  const value = readJson("fixtures/canonical/completeness-assessment/invalid/partially-assessed-without-gap.json");
  assert.equal(validateCompletenessAssessmentRecord(value).valid, true);
  assert.deepEqual(coverage(value), []);
  value.scope.entryKeys = ["weights"];
  coverageIssue(coverage(value), "/outcome");
  value.scope.entryKeys.push("tokenizer");
  assert.deepEqual(coverage(value), []);
  value.entries.push({ entryKey: "tokenizer", result: "not-assessed" });
  assert.equal(validateCompletenessAssessmentRecord(value).valid, true);
  assert.deepEqual(coverage(value), []);
  value.entries[0].result = "not-assessed";
  assertIssue(validateCompletenessAssessmentRecord(value), "/outcome", "consistency");
  value.entries = [];
  assertIssue(validateCompletenessAssessmentRecord(value), "/outcome", "consistency");
});

test("not-assessed permits empty, omitted and explicit entries, but never out-of-scope keys", () => {
  const value = coveredAssessment();
  value.outcome = "not-assessed";
  value.scope.entryKeys = ["weights", "tokenizer"];
  for (const entries of [[], [{ entryKey: "weights", result: "not-assessed" }],
    value.scope.entryKeys.map((entryKey) => ({ entryKey, result: "not-assessed" }))]) {
    value.entries = entries;
    assert.equal(validateCompletenessAssessmentRecord(value).valid, true);
    assert.deepEqual(coverage(value), []);
  }
  value.entries = [{ entryKey: "base-model", result: "not-assessed" }];
  coverageIssue(coverage(value), "/entries/0/entryKey", "base-model");
  value.entries = [{ entryKey: "absent", result: "not-assessed" }];
  coverageIssue(coverage(value), "/entries/0/entryKey", "absent");
});

test("conflicting assessments remain independent and do not adjudicate manifest presence", () => {
  const complete = coveredAssessment();
  const incomplete = structuredClone(complete);
  incomplete.assessor = { kind: "source", sourceId: manifest().sourceId };
  incomplete.outcome = "incomplete";
  incomplete.entries[0].result = "missing";
  const pinned = manifest();
  const before = JSON.stringify([complete, incomplete, pinned]);
  for (const value of [complete, incomplete]) {
    assert.equal(validateCompletenessAssessmentRecord(value).valid, true);
    assert.deepEqual(coverage(value, pinned), []);
  }
  assert.equal(JSON.stringify([complete, incomplete, pinned]), before);
});
