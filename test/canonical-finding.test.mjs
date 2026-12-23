import assert from "node:assert/strict";
import test from "node:test";
import {
  toIntegrityFindingResult,
  toPreservationIntegrityStatus,
  validateFinding,
} from "../dist/contracts/canonical/finding.js";

function id(kind, last = "0") {
  return `urn:tessera:${kind}:12345678-1234-4234-8234-123456789ab${last}`;
}

function finding() {
  return {
    schemaVersion: "1",
    recordType: "finding",
    findingId: id("finding"),
    target: { kind: "question", question: "Do the captured bytes match the stated reference?" },
    scope: {
      subject: { kind: "artifact", artifactId: "captured package / build 42" },
      coverage: "Entire file against the SHA-256 reference in the evidence record.",
    },
    evidence: [id("evidence")],
    method: { name: "Whole-file digest comparison", version: "1.0" },
    assessor: { kind: "process", process: "Offline verifier / 1.0" },
    result: { kind: "integrity", outcome: "mismatch" },
    limitations: ["The reference was supplied by the publisher."],
    assessedAt: "2026-03-01T10:00:00Z",
  };
}

function assertInvalid(value, path, keyword) {
  const result = validateFinding(value);
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((issue) => issue.path === path && issue.keyword === keyword),
    JSON.stringify(result.errors));
}

test("accepts a scoped integrity conclusion and preserves the opaque artifact identity", () => {
  const value = finding();
  assert.deepEqual(validateFinding(value), { valid: true, value, errors: [] });
});

test("accepts an attributed conclusion about a referenced claim", () => {
  const value = {
    ...finding(),
    target: { kind: "claim", claimId: id("claim") },
    scope: { subject: { kind: "record", recordId: id("model-version") }, coverage: "Publisher's release date" },
    assessor: { kind: "source", sourceId: id("source") },
    activityId: id("verification-activity"),
    result: { kind: "assessment", conclusion: "Release date supported by the captured announcement." },
    limitations: [],
    assessedAt: "2026-03-01T11:00:00+01:00",
  };
  assert.deepEqual(validateFinding(value), { valid: true, value, errors: [] });
});

for (const field of Object.keys(finding())) {
  test(`requires ${field}`, () => {
    const value = finding();
    delete value[field];
    assertInvalid(value, `/${field}`, "required");
  });
}

const invalidFields = [
  ["schemaVersion", "2", "/schemaVersion", "const"],
  ["recordType", "verification-result", "/recordType", "const"],
  ["findingId", id("source"), "/findingId", "pattern"],
  ["findingId", id("finding").replace("-4234-", "-1234-"), "/findingId", "pattern"],
  ["findingId", id("finding") + "\n", "/findingId", "pattern"],
  ["target", { kind: "question", question: " " }, "/target/question", "pattern"],
  ["target", { kind: "claim", claimId: id("claim"), conclusion: "true" }, "/target/conclusion", "additionalProperties"],
  ["target", { kind: "claim", claimId: id("evidence") }, "/target/claimId", "pattern"],
  ["scope", { subject: { kind: "artifact", artifactId: "" }, coverage: "entire file" }, "/scope/subject/artifactId", "minLength"],
  ["scope", { ...finding().scope, coverage: null }, "/scope/coverage", "type"],
  ["evidence", [], "/evidence", "minItems"],
  ["evidence", [id("evidence"), id("evidence")], "/evidence", "uniqueItems"],
  ["evidence", [id("finding")], "/evidence/0", "pattern"],
  ["method", { version: "1" }, "/method/name", "required"],
  ["method", { name: "Comparison", toolId: "extra" }, "/method/toolId", "additionalProperties"],
  ["assessor", { kind: "process" }, "/assessor/process", "required"],
  ["assessor", { kind: "source", sourceId: id("claim") }, "/assessor/sourceId", "pattern"],
  ["activityId", id("evidence"), "/activityId", "pattern"],
  ["result", { kind: "assessment", conclusion: true }, "/result/conclusion", "type"],
  ["result", { kind: "integrity", outcome: "inconclusive" }, "/result/outcome", "enum"],
  ["result", { kind: "integrity", outcome: "match", claimId: id("claim") }, "/result/claimId", "additionalProperties"],
  ["limitations", "No limitations", "/limitations", "type"],
  ["limitations", [" "], "/limitations/0", "pattern"],
  ["assessedAt", "2026-02-30T00:00:00Z", "/assessedAt", "format"],
  ["assessedAt", "2026-03-01T10:00:00", "/assessedAt", "format"],
  ["extra", true, "/extra", "additionalProperties"],
  ["links", [], "/links", "minItems"],
  ["links", [{ relation: "supersedes", findingId: id("finding", "1") }], "/links/0/reason", "required"],
  ["links", [{ relation: "corrects", findingId: id("finding", "1"), reason: " " }], "/links/0/reason", "pattern"],
  ["links", [{ relation: "supersedes", findingId: id("evidence"), reason: "New evidence" }], "/links/0/findingId", "pattern"],
  ["links", [{ relation: "supersedes", findingId: id("finding"), reason: "New evidence" }], "/links/0/findingId", "consistency"],
];

for (const [index, [field, replacement, path, keyword]] of invalidFields.entries()) {
  test(`rejects invalid ${field} (${keyword}, case ${index + 1})`, () => {
    assertInvalid({ ...finding(), [field]: replacement }, path, keyword);
  });
}

test("accepts attributed supersession, correction and dispute response while retaining earlier content", () => {
  const earlier = finding();
  const earlierContents = structuredClone(earlier);
  const later = {
    ...finding(),
    findingId: id("finding", "1"),
    evidence: [id("evidence", "1")],
    result: { kind: "integrity", outcome: "match" },
    assessedAt: "2026-03-02T10:00:00Z",
    links: [
      { relation: "supersedes", findingId: earlier.findingId, reason: "Reassessment used the correct reference." },
      { relation: "corrects", findingId: earlier.findingId, reason: "The earlier reference was for another build." },
      { relation: "responds-to-dispute", disputeId: id("dispute"), reason: "Checked the build identified by the dispute." },
    ],
  };
  assert.equal(validateFinding(later).valid, true);
  assert.equal(validateFinding(earlier).valid, true);
  assert.deepEqual(earlier, earlierContents);
});

test("maps each Finding integrity result into the preservation vocabulary", () => {
  for (const outcome of ["match", "mismatch", "partial", "unknown", "unverifiable"]) {
    assert.equal(validateFinding({ ...finding(), result: { kind: "integrity", outcome } }).valid, true);
    const expected = outcome === "unverifiable"
      ? { fidelity: "lossy", value: "inconclusive" }
      : { fidelity: "exact", value: outcome };
    assert.deepEqual(toPreservationIntegrityStatus(outcome), expected);
  }
});

test("maps preservation integrity statuses without inferring a positive result", () => {
  for (const status of ["match", "mismatch", "partial", "unknown"]) {
    assert.deepEqual(toIntegrityFindingResult(status), { fidelity: "exact", value: status });
  }
  assert.deepEqual(toIntegrityFindingResult("not-assessed"), { fidelity: "unmapped", value: null });
  assert.deepEqual(toIntegrityFindingResult("inconclusive"), { fidelity: "lossy", value: "unknown" });
  assert.deepEqual(toIntegrityFindingResult("invalid-reference"), { fidelity: "lossy", value: "unverifiable" });
  assert.deepEqual(toIntegrityFindingResult(toPreservationIntegrityStatus("unverifiable").value),
    { fidelity: "lossy", value: "unknown" });
});

test("rejects foreign vocabularies and inherited object keys at the mapping boundaries", () => {
  for (const value of ["length-exceeded", "invalid-reference", "toString", ["match"]]) {
    assert.throws(() => toPreservationIntegrityStatus(value), TypeError);
  }
  for (const value of ["unverifiable", "unsupported-algorithm", "__proto__", ["match"]]) {
    assert.throws(() => toIntegrityFindingResult(value), TypeError);
  }
});
