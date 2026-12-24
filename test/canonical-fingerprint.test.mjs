import assert from "node:assert/strict";
import { test } from "node:test";
import {
  decodeRecordJson, parseArtifactRecord, parseCanonicalRecord, projectArtifactReference,
  parseVerificationResultFor, RecordValidationError, validateArtifactRecord, validateVerificationResultFor,
} from "../dist/contracts/canonical/index.js";
import { ContractValidationError, parseVerificationResult, validateVerificationResult } from "../dist/contracts/index.js";
import { assertIssue, compileSchema, deepFreeze, readJson, sample } from "./support/canonical/index.mjs";

const schema = compileSchema("artifact-record");
const known = sample("artifact");
const unknown = { ...known, fingerprints: "unknown" };
const match = readJson("fixtures/references/results/valid/match.json");
const reference = readJson("fixtures/references/valid/sha256-abc.json");
const matching = { ...known, artifactId: reference.artifactId, scope: reference.scope,
  fingerprints: [reference.fingerprint], byteLength: reference.byteLength };

function parity(value, valid) {
  assert.equal(schema(value), valid, JSON.stringify(schema.errors));
  assert.equal(validateArtifactRecord(value).valid, valid, JSON.stringify(value));
}

test("explicit unknown and known fingerprint records survive JSON round trips", () => {
  for (const record of [unknown, known, matching, { ...unknown, byteLength: null }, { ...unknown, byteLength: 0 }]) {
    deepFreeze(record);
    parity(record, true);
    const decoded = decodeRecordJson(JSON.stringify(record));
    assert.deepEqual(parseArtifactRecord(decoded), record);
    assert.deepEqual(parseCanonicalRecord(decoded), record);
  }
});

test("schema and runtime reject absent, empty, malformed and contradictory fingerprint states", () => {
  const { fingerprints: omitted, ...absent } = known;
  for (const fingerprints of [[], null, {}, "", "Unknown", "unknown ", ["unknown"],
    [{ algorithm: "unknown" }], [{ ...reference.fingerprint, digest: "" }],
    [reference.fingerprint, "unknown"], { state: "unknown", assertions: [reference.fingerprint] }]) {
    parity({ ...known, fingerprints }, false);
    assert.throws(() => parseArtifactRecord({ ...known, fingerprints }), RecordValidationError);
  }
  parity(absent, false);
  assert.throws(() => parseArtifactRecord(absent), RecordValidationError);
});

test("known fingerprints retain duplicate-algorithm checks and exact projections", () => {
  const duplicate = { ...matching, fingerprints: [reference.fingerprint, reference.fingerprint] };
  assert.equal(schema(duplicate), true); // Algorithm uniqueness is a documented runtime rule.
  assertIssue(validateArtifactRecord(duplicate), "/fingerprints/1/algorithm", "consistency");
  assert.deepEqual(projectArtifactReference(matching, reference.fingerprint.algorithm), reference);
});

test("unknown fingerprint cannot be projected regardless of length or algorithm", () => {
  for (const byteLength of [null, 0, 3]) {
    for (const algorithm of ["sha-256", "other", ""]) {
      assert.throws(() => projectArtifactReference({ ...unknown, byteLength }, algorithm), (error) => {
        assert.ok(error instanceof RecordValidationError);
        assert.ok(error.errors.some((issue) => issue.path === "/fingerprints" && /unknown/.test(issue.message)));
        assert.equal(error.errors.some((issue) => issue.path === "/byteLength"), byteLength === null);
        return true;
      });
    }
  }
});

test("unknown fingerprint cannot bind any result, including an otherwise matching result", () => {
  assert.equal(validateVerificationResult(match).valid, true);
  assert.equal(validateVerificationResultFor(matching, match).valid, true);
  for (const byteLength of [reference.byteLength, null]) {
    const record = { ...matching, fingerprints: "unknown", byteLength };
    const checked = validateVerificationResultFor(record, match);
    assertIssue(checked, "/algorithm", "record-mismatch");
    assert.match(checked.errors.find((issue) => issue.path === "/algorithm").message, /unknown/);
    assert.equal(checked.errors.some((issue) => issue.path === "/expected/byteLength"), byteLength === null);
    assert.throws(() => parseVerificationResultFor(record, match), RecordValidationError);
    const unrelated = { ...match, artifactId: "unrelated" };
    assertIssue(validateVerificationResultFor(record, unrelated), "/artifactId", "record-mismatch");
  }
  const invalid = { ...match, outcome: "not-an-outcome" };
  assert.deepEqual(validateVerificationResultFor(unknown, invalid), validateVerificationResult(invalid));
});

test("a valid unsupported-algorithm result with null expectations is unbound to the exact record assertion", () => {
  const source = readJson("fixtures/references/results/valid/unsupported-algorithm.json");
  const record = { ...matching, fingerprints: [{ algorithm: source.algorithm, digest: source.expected.digest }] };
  const incomplete = { ...source, artifactId: record.artifactId, scope: record.scope,
    expected: { digest: null, byteLength: null } };
  deepFreeze(record);
  deepFreeze(incomplete);

  assert.equal(validateVerificationResult(incomplete).valid, true, "Job 1 accepts this unverifiable result");
  const before = JSON.stringify(incomplete);
  const checked = validateVerificationResultFor(record, incomplete);
  assertIssue(checked, "/expected/digest", "record-mismatch");
  assertIssue(checked, "/expected/byteLength", "record-mismatch");
  assert.equal(checked.errors.length, 2);
  assert.throws(() => parseVerificationResultFor(record, incomplete), RecordValidationError);
  assert.equal(JSON.stringify(incomplete), before);
});

test("digest and length expectations bind independently and reject each missing component", () => {
  const source = readJson("fixtures/references/results/valid/unsupported-algorithm.json");
  const record = { ...matching, fingerprints: [{ algorithm: source.algorithm, digest: source.expected.digest }] };
  const complete = { ...source, artifactId: record.artifactId, scope: record.scope,
    expected: { digest: source.expected.digest, byteLength: record.byteLength },
    observed: { digest: null, byteLength: null } };
  const missingDigest = { ...complete, expected: { ...complete.expected, digest: null } };
  const missingLength = { ...complete, expected: { ...complete.expected, byteLength: null } };
  for (const [result, path] of [[missingDigest, "/expected/digest"], [missingLength, "/expected/byteLength"]]) {
    deepFreeze(result);
    const before = JSON.stringify(result);
    assert.equal(validateVerificationResult(result).valid, true, path);
    assertIssue(validateVerificationResultFor(record, result), path, "record-mismatch");
    assert.throws(() => parseVerificationResultFor(record, result), (error) =>
      error instanceof RecordValidationError && error.errors.some((issue) => issue.path === path));
    assert.equal(JSON.stringify(result), before);
  }
  deepFreeze(complete);
  assert.equal(validateVerificationResult(complete).valid, true);
  assert.equal(validateVerificationResultFor(record, complete).valid, true,
    "null observed values do not prevent binding a complete expected reference");
  assert.equal(parseVerificationResultFor(record, complete).outcome, "unverifiable");

  const wrongId = { ...complete, artifactId: `${record.artifactId}-other` };
  deepFreeze(wrongId);
  assertIssue(validateVerificationResultFor(record, wrongId), "/artifactId", "record-mismatch");
  assert.throws(() => parseVerificationResultFor(record, wrongId), RecordValidationError);
});

test("unknown records cannot bind even complete unverifiable results; Job 1 validation keeps precedence", () => {
  const source = readJson("fixtures/references/results/valid/unsupported-algorithm.json");
  const record = { ...matching, fingerprints: "unknown" };
  const complete = { ...source, artifactId: record.artifactId, scope: record.scope,
    expected: { digest: source.expected.digest, byteLength: record.byteLength },
    observed: { digest: null, byteLength: null } };
  deepFreeze(record);
  deepFreeze(complete);
  assert.equal(validateVerificationResult(complete).valid, true);
  assertIssue(validateVerificationResultFor(record, complete), "/algorithm", "record-mismatch");
  assert.throws(() => parseVerificationResultFor(record, complete), RecordValidationError);

  const invalid = { ...complete, outcome: "not-an-outcome" };
  deepFreeze(invalid);
  const before = JSON.stringify(invalid);
  assert.deepEqual(validateVerificationResultFor(record, invalid), validateVerificationResult(invalid));
  assert.throws(() => parseVerificationResultFor(record, invalid), (error) =>
    error instanceof RecordValidationError && error.contract === "VerificationResult");
  assert.throws(() => parseVerificationResult(invalid), ContractValidationError);
  assert.equal(JSON.stringify(invalid), before);
});
