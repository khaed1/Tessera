import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import { fileURLToPath } from "node:url";
import {
  ArtifactEventValidationError, parseOccurrenceRecord, parseTransformationRecord,
  validateOccurrenceRecord, validateTransformationRecord,
} from "../dist/contracts/canonical/artifact-events.js";

const FIXTURES = {
  occurrence: { dir: new URL("../fixtures/canonical/occurrence/", import.meta.url), validate: validateOccurrenceRecord },
  transformation: { dir: new URL("../fixtures/canonical/transformation/", import.meta.url), validate: validateTransformationRecord },
};

const load = (kind, name) => JSON.parse(readFileSync(new URL(name, FIXTURES[kind].dir), "utf8"));
const names = (kind) => readdirSync(FIXTURES[kind].dir).sort();
const clone = (value) => structuredClone(value);
const SCHEMA_FILES = {
  occurrence: new URL("../schemas/occurrence-record.v1.schema.json", import.meta.url),
  transformation: new URL("../schemas/transformation-record.v1.schema.json", import.meta.url),
};

function assertRejected(result, expected) {
  assert.equal(result.valid, false, "expected the record to be rejected");
  assert.ok(
    result.errors.some((error) => error.path.startsWith(expected.path)
      && (expected.keyword === undefined || error.keyword === expected.keyword)),
    `no issue at ${expected.path} [${expected.keyword ?? "any"}]; got ${JSON.stringify(result.errors.map((e) => [e.path, e.keyword]))}`,
  );
}

// Each invalid fixture is pinned to the issue it must produce, so a fixture cannot pass for an unrelated reason.
const OCCURRENCE_REJECTIONS = {
  "invalid-verified-status.json": { path: "/attribution/status", keyword: "enum" },
  "invalid-duplicate-algorithm.json": { path: "/observedFingerprints/1", keyword: "duplicate-algorithm" },
  "invalid-unknown-time-with-value.json": { path: "/time/value" },
  "invalid-exact-time-null.json": { path: "/time/value" },
  "invalid-unknown-context-no-reason.json": { path: "/capture" },
  "invalid-blank-artifact-id.json": { path: "/artifact/artifactId", keyword: "pattern" },
  "invalid-malformed-revision.json": { path: "/artifact/artifactRevisionId", keyword: "pattern" },
  "invalid-uppercase-uuid.json": { path: "/occurrenceId", keyword: "pattern" },
  "invalid-self-supersession.json": { path: "/previousRevisionId", keyword: "self-supersession" },
  "invalid-extra-property.json": { path: "", keyword: "additionalProperties" },
  "invalid-short-sha256-digest.json": { path: "/observedFingerprints/0/digest" },
};

const TRANSFORMATION_REJECTIONS = {
  "invalid-verified-status.json": { path: "/attribution/status", keyword: "enum" },
  "invalid-empty-inputs.json": { path: "/inputs", keyword: "minItems" },
  "invalid-self-output-revision.json": { path: "/output/artifactRevisionId", keyword: "self-output" },
  "invalid-self-output-artifact-id.json": { path: "/output/artifactId", keyword: "self-output" },
  "invalid-duplicate-input.json": { path: "/inputs/1/pin", keyword: "duplicate-input" },
  "invalid-reconstructive-unlabeled.json": { path: "/lineage", keyword: "reconstruction-label" },
  "invalid-reconstructed-lossless.json": { path: "/effect", keyword: "reconstruction-label" },
  "invalid-unresolved-no-reason.json": { path: "/inputs/0" },
  "invalid-blank-operation.json": { path: "/operation", keyword: "minLength" },
  "invalid-malformed-output-pin.json": { path: "/output/artifactRevisionId", keyword: "pattern" },
  "invalid-duplicate-occurrence-pin.json": { path: "/occurrences/1", keyword: "duplicate-occurrence" },
  "invalid-extra-property.json": { path: "", keyword: "additionalProperties" },
};

test("every valid occurrence and transformation fixture validates; no fixture is unclassified", () => {
  for (const kind of Object.keys(FIXTURES)) {
    for (const name of names(kind)) {
      if (name.startsWith("valid-")) {
        const result = FIXTURES[kind].validate(load(kind, name));
        assert.equal(result.valid, true, `${kind}/${name}: ${JSON.stringify(result.errors)}`);
      } else {
        assert.ok(name.startsWith("invalid-"), `${kind}/${name} must start with valid- or invalid-`);
      }
    }
  }
});

test("occurrence invalid fixtures are rejected for the stated reason", () => {
  for (const [name, expected] of Object.entries(OCCURRENCE_REJECTIONS)) {
    assertRejected(validateOccurrenceRecord(load("occurrence", name)), expected);
  }
  assert.deepEqual(names("occurrence").filter((n) => n.startsWith("invalid-")).sort(),
    Object.keys(OCCURRENCE_REJECTIONS).sort());
});

test("transformation invalid fixtures are rejected for the stated reason", () => {
  for (const [name, expected] of Object.entries(TRANSFORMATION_REJECTIONS)) {
    assertRejected(validateTransformationRecord(load("transformation", name)), expected);
  }
  assert.deepEqual(names("transformation").filter((n) => n.startsWith("invalid-")).sort(),
    Object.keys(TRANSFORMATION_REJECTIONS).sort());
});

test("repeated acquisition keys stay distinct occurrences with conflicting observations", () => {
  const first = load("occurrence", "valid-complete-receipt.json");
  const second = load("occurrence", "valid-repeated-acquisition-key.json");
  assert.equal(first.acquisitionId, second.acquisitionId);
  assert.equal(first.originSourceId, second.originSourceId);
  assert.equal(first.artifact.artifactRevisionId, second.artifact.artifactRevisionId);
  assert.notEqual(first.occurrenceId, second.occurrenceId);
  assert.notEqual(first.revisionId, second.revisionId);
  assert.notEqual(first.observedFingerprints[0].digest, second.observedFingerprints[0].digest);
  assert.equal(validateOccurrenceRecord(first).valid, true);
  assert.equal(validateOccurrenceRecord(second).valid, true);
});

test("partial capture keeps extent partial with a stated scope and explicit gaps", () => {
  const record = parseOccurrenceRecord(load("occurrence", "valid-partial-capture.json"));
  assert.equal(record.extent, "partial");
  assert.match(record.observedScope, /bytes 0-/);
  assert.equal(record.observedFingerprints, undefined);
  assert.equal(record.capture.state, "unknown");
  assert.equal(record.location.state, "withheld");
  assert.ok(record.capture.reason.length > 0 && record.location.reason.length > 0);
});

test("unknown time has null value; the inferred status is an event status, not verification", () => {
  const record = parseOccurrenceRecord(load("occurrence", "valid-unknown-time-inferred-status.json"));
  assert.deepEqual(record.time, { value: null, qualifier: "unknown", sourceId: record.time.sourceId });
  assert.equal(record.attribution.status, "inferred");
  assert.equal(validateOccurrenceRecord({ ...record, attribution: { ...record.attribution, status: "verified" } }).valid, false);
});

test("unresolved transformation inputs are accepted only with a reason and no inferred pin", () => {
  const record = parseTransformationRecord(load("transformation", "valid-unresolved-input.json"));
  assert.deepEqual(record.inputs, [{ kind: "unresolved", reason: "source file name only; no revision pinned", description: "config.json from the upload" }]);
  assert.equal(record.lineage, "unknown");
  assert.equal(record.effect, "unknown");
  assert.equal(record.tool.state, "unknown");
  assert.equal(record.configuration.state, "withheld");
});

test("reconstruction is labeled reconstructed and never represented as the original", () => {
  const record = parseTransformationRecord(load("transformation", "valid-reconstruction.json"));
  assert.equal(record.effect, "reconstructive");
  assert.equal(record.lineage, "reconstructed");
  const mislabeled = { ...record, lineage: "derived" };
  assertRejected(validateTransformationRecord(mislabeled), { path: "/lineage", keyword: "reconstruction-label" });
  const unknownEffect = { ...record, effect: "unknown" };
  assert.equal(validateTransformationRecord(unknownEffect).valid, true);
});

test("self-output is rejected by artifactId or revision; a distinct output is accepted", () => {
  const base = load("transformation", "valid-derived-exact-inputs.json");
  const exactInput = base.inputs[0].pin;
  assertRejected(validateTransformationRecord({ ...base, output: { ...exactInput } }), { path: "/output", keyword: "self-output" });
  assertRejected(validateTransformationRecord({ ...base, output: { artifactId: exactInput.artifactId, artifactRevisionId: `urn:tessera:revision:${"9".repeat(8)}-0000-4000-8000-${"0".repeat(12)}` } }),
    { path: "/output/artifactId", keyword: "self-output" });
  assert.equal(validateTransformationRecord({ ...base, output: { artifactId: "artifact-opaque-0009", artifactRevisionId: base.output.artifactRevisionId } }).valid, true);
});

test("malformed pins are rejected: blank opaque artifactId, non-UUIDv4 revision", () => {
  const base = load("transformation", "valid-derived-exact-inputs.json");
  assertRejected(validateTransformationRecord({ ...base, inputs: [{ kind: "exact", pin: { artifactId: "", artifactRevisionId: base.inputs[0].pin.artifactRevisionId } }] }),
    { path: "/inputs/0/pin/artifactId" });
  assertRejected(validateTransformationRecord({ ...base, inputs: [{ kind: "exact", pin: { artifactId: "artifact-opaque-0001", artifactRevisionId: "urn:tessera:revision:0000" } }] }),
    { path: "/inputs/0/pin/artifactRevisionId" });
  const occurrence = load("occurrence", "valid-complete-receipt.json");
  assertRejected(validateOccurrenceRecord({ ...occurrence, artifact: { artifactId: "artifact-opaque-0001" } }), { path: "/artifact", keyword: "required" });
});

test("occurrence pins and time are validated; a complete extent needs no scope qualifier beyond observedScope", () => {
  const base = load("transformation", "valid-derived-exact-inputs.json");
  assert.equal(validateTransformationRecord({ ...base, occurrences: [{ occurrenceId: base.occurrences[0].occurrenceId, occurrenceRevisionId: base.occurrences[0].occurrenceRevisionId }] }).valid, true);
  assertRejected(validateTransformationRecord({ ...base, time: { value: null, qualifier: "exact", sourceId: base.time.sourceId } }), { path: "/time/value" });
  const occurrence = load("occurrence", "valid-complete-receipt.json");
  assertRejected(validateOccurrenceRecord({ ...occurrence, observedScope: "   " }), { path: "/observedScope" });
});

test("validators never change the input value", () => {
  for (const [kind, name] of [["occurrence", "valid-partial-capture.json"], ["transformation", "valid-reconstruction.json"]]) {
    const value = load(kind, name);
    const before = clone(value);
    const result = FIXTURES[kind].validate(value);
    assert.equal(result.valid, true);
    assert.equal(result.value, value);
    assert.deepEqual(value, before);
  }
});

test("parse functions throw ArtifactEventValidationError naming the contract", () => {
  assert.throws(() => parseOccurrenceRecord(load("transformation", "valid-reconstruction.json")),
    (error) => error instanceof ArtifactEventValidationError && error.contract === "OccurrenceRecord" && error.errors.length > 0);
  assert.throws(() => parseTransformationRecord(load("transformation", "invalid-empty-inputs.json")),
    (error) => error instanceof ArtifactEventValidationError && error.contract === "TransformationRecord");
});

test("the shared $defs blocks of the two schemas are identical", () => {
  const occurrence = JSON.parse(readFileSync(SCHEMA_FILES.occurrence, "utf8"));
  const transformation = JSON.parse(readFileSync(SCHEMA_FILES.transformation, "utf8"));
  for (const key of Object.keys(occurrence.$defs)) {
    assert.deepEqual(transformation.$defs[key], occurrence.$defs[key], `$defs/${key} differs`);
  }
});

test("both schemas are closed and verified is excluded from event attribution", () => {
  for (const file of Object.values(SCHEMA_FILES)) {
    const schema = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(schema.additionalProperties, false);
    assert.equal(schema.$defs.attribution.properties.status.enum.includes("verified"), false);
  }
});

test("a transformation fixture is not an occurrence and the reverse", () => {
  assert.equal(validateOccurrenceRecord(load("transformation", "valid-reconstruction.json")).valid, false);
  assert.equal(validateTransformationRecord(load("occurrence", "valid-complete-receipt.json")).valid, false);
});

function standalone(kind) {
  return new Ajv2020({ strict: true }).compile(JSON.parse(readFileSync(SCHEMA_FILES[kind], "utf8")));
}

test("observed digests require whole lowercase hex bytes and exactly 32 bytes for sha-256", () => {
  const raw = standalone("occurrence");
  const base = load("occurrence", "valid-complete-receipt.json");
  for (const [algorithm, digest, valid] of [
    ["other", "abc", false],
    ["other", "", false],
    ["other", "0g", false],
    ["other", "AB", false],
    ["other", "ab\n", false],
    ["other", "00af", true],
    ["sha-256", "ab".repeat(31), false],
    ["sha-256", "ab".repeat(32), true],
    ["sha-256", "ab".repeat(33), false],
  ]) {
    const record = { ...base, observedFingerprints: [{ algorithm, digest }] };
    assert.equal(raw(record), valid, JSON.stringify(record.observedFingerprints));
    const result = validateOccurrenceRecord(record);
    if (valid) assert.equal(result.valid, true);
    else assertRejected(result, { path: "/observedFingerprints/0/digest" });
  }
});

test("transformation evidence cites unique external IDs without changing pins or attribution", () => {
  const raw = standalone("transformation");
  const base = load("transformation", "valid-derived-exact-inputs.json");
  const id = "urn:tessera:evidence:abcdef01-0000-4000-8000-000000000001";
  const cited = { ...clone(base), evidence: [id, id.slice(0, -1) + "2"] };
  assert.equal(raw(base), true);
  assert.equal(raw(cited), true);
  const { evidence, ...rest } = parseTransformationRecord(cited);
  assert.deepEqual(rest, base);
  assert.equal(evidence.length, 2);
  assert.equal(rest.configuration.value, "q4 block size 32");
  for (const invalid of [[], [id, id], [""], [base.revisionId], [id.replace("abc", "ABC")],
    [id.replace("-4000-", "-5000-")], [id + "\n"], [{ evidenceId: id }], id]) {
    const record = { ...base, evidence: invalid };
    assert.equal(raw(record), false, JSON.stringify(invalid));
    assertRejected(validateTransformationRecord(record), { path: "/evidence" });
  }
  assert.equal(standalone("occurrence")({ ...load("occurrence", "valid-complete-receipt.json"), evidence }), false);
});

test("both event schemas and validators require null time exactly for unknown", () => {
  for (const [kind, name] of [["occurrence", "valid-complete-receipt.json"], ["transformation", "valid-reconstruction.json"]]) {
    const raw = standalone(kind);
    const base = load(kind, name);
    for (const qualifier of ["exact", "approximate", "disputed", "inferred", "unknown"]) {
      for (const value of [null, "2026-03-05T00:00:00Z"]) {
        const record = { ...base, time: { ...base.time, qualifier, value } };
        const valid = (qualifier === "unknown") === (value === null);
        assert.equal(raw(record), valid);
        assert.equal(FIXTURES[kind].validate(record).valid, valid);
      }
    }
  }
});

test("EventTime narrows by qualifier in the built TypeScript declarations", async () => {
  const { default: ts } = await import("typescript");
  const file = fileURLToPath(new URL("./event-time-probe.mts", import.meta.url));
  const source = `
    import type { EventTime } from "../dist/contracts/canonical/artifact-events.js";
    declare const time: EventTime;
    if (time.qualifier === "unknown") {
      const absent: null = time.value;
    } else {
      const stated: string = time.value;
    }
  `;
  const options = { strict: true, noEmit: true, module: ts.ModuleKind.NodeNext, types: [] };
  const host = ts.createCompilerHost(options);
  const read = host.readFile;
  host.readFile = (path) => path === file ? source : read(path);
  const program = ts.createProgram([file], options, host);
  const errors = ts.getPreEmitDiagnostics(program);
  assert.deepEqual(errors.map((error) => ts.flattenDiagnosticMessageText(error.messageText, "\n")), []);
});
