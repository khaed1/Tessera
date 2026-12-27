import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { validateFinding, validatePackageManifestRecord, validateRecordSet,
  validateSourceRecord, validateStatus } from "../dist/contracts/canonical/index.js";
import { projectIntake } from "../dist/intake/projection.js";
import { canonicalize } from "../dist/persistence/jcs.js";
import { checkWriteRequest, DEFAULT_LIMITS } from "../dist/persistence/limits.js";
import { createMemoryStore } from "../dist/persistence/memory-store.js";
import { consumeDueIntakeFindings, sealIntakeFinding } from "../dist/persistence/intake-state.js";

const hash = text => createHash("sha256").update(text).digest("hex");
const timestamp = "2026-03-04T00:00:00.000Z";
const embargoUntil = "2026-03-06T00:00:00.000Z";
const file = { path: "input/模型.pkl", size: 12n, sha256: hash("cos\nsystem\n."), findings: [], incomplete: false };
const input = { files: [file], scannerVersion: "scanner-1", policyDigest: hash("policy"), timestamp,
  operationRef: "projection-test", outcome: "observed" };
const fact = { kind: "pickle-import", detail: "os.system" };
const scanned = { ...file, findings: [fact], incomplete: true };
const size = value => Buffer.byteLength(canonicalize(value));
const uuid = /:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function request({ publicRecords: [source, manifest, disposition, ...findings], sealed }) {
  const all = [...findings, ...sealed.map(row => row.payload)];
  const subjects = [source.sourceId, manifest.manifestId, disposition.intakeId, ...all.map(r => r.findingId)];
  return { type: "records.create", operationRef: input.operationRef, evidenceRef: null,
    records: [source, manifest, disposition, ...all], expectedHeads: Object.fromEntries(subjects.map(id => [id, null])) };
}

function rejection(result) {
  assert.equal(result.overflow, true);
  const [, manifest, disposition] = result.publicRecords;
  assert.equal(manifest.scope.coverage, "partial");
  assert.deepEqual(manifest.components, []);
  assert.equal(disposition.status.intakeDisposition, "rejected-at-intake");
  const write = request(result);
  assert.equal(write.records.length, 4);
  assert.match(write.records[3].finding.result.conclusion, /Persistence limits/);
  checkWriteRequest(write, DEFAULT_LIMITS);
}

test("observations produce validated unresolved components and only an intake status", () => {
  const data = { ...input, files: [file, { ...file, path: "copy", size: 12 }] };
  const result = projectIntake(data);
  const [source, manifest, disposition] = result.publicRecords;
  assert.equal(result.publicRecords.length, 3);
  assert.deepEqual(result.sealed, []);
  assert.equal(result.overflow, false);
  assert.ok(validateSourceRecord(source).valid && validatePackageManifestRecord(manifest).valid);
  assert.ok(validateRecordSet([source, manifest]).valid);
  assert.equal(source.sourceType, "software-tool");
  assert.equal(manifest.sourceId, source.sourceId);
  assert.equal(manifest.basis, "intake-observed");
  assert.equal(manifest.scope.coverage, "unknown");
  assert.ok(manifest.scope.qualification);
  assert.equal(manifest.components.length, 2);
  assert.notEqual(manifest.components[0].entryKey, manifest.components[1].entryKey);
  for (const [i, component] of manifest.components.entries()) {
    assert.deepEqual(component.reference, { kind: "unresolved", description: "File " + data.files[i].path });
    assert.equal(component.relationship, "byteLength=12");
    assert.deepEqual(component.fingerprints, [{ algorithm: "sha-256", digest: file.sha256 }]);
  }
  assert.ok(validateStatus(disposition.status).valid);
  assert.deepEqual(disposition.status, { schemaVersion: "1", intakeDisposition: "accepted-for-review" });
  assert.equal(disposition.profile, "process");
  assert.equal(disposition.policyDigest, input.policyDigest);
  assert.equal(disposition.scannerVersion, input.scannerVersion);
  assert.match(disposition.intakeId, /^urn:tessera:intake:/);
  assert.match(disposition.intakeId, uuid);
  assert.notEqual(projectIntake(data).publicRecords[2].intakeId, disposition.intakeId);
  assert.deepEqual(disposition.manifest, { manifestId: manifest.manifestId, manifestRevisionId: manifest.revisionId });
  checkWriteRequest(request(result), DEFAULT_LIMITS);
});

test("empty observation reports missing measurements", () => {
  const [, manifest, disposition, wrapper] = projectIntake({ ...input, files: [] }).publicRecords;
  assert.ok(validatePackageManifestRecord(manifest).valid);
  assert.equal(disposition.status.intakeDisposition, "needs-information");
  assert.match(wrapper.finding.result.conclusion, /No completed/);
});

test("rejection preserves completed measurements and attributes only the supplied failure", () => {
  const [, manifest, disposition, wrapper] = projectIntake({ ...input, outcome: "rejected",
    reasonCode: "intake/link-rejected" }).publicRecords;
  assert.equal(manifest.components.length, 1);
  assert.equal(manifest.scope.coverage, "partial");
  assert.equal(disposition.status.intakeDisposition, "rejected-at-intake");
  assert.match(wrapper.finding.result.conclusion, /intake\/link-rejected/);
  assert.ok(validateFinding(wrapper.finding).valid);
});

test("pickle imports and incomplete scan are distinct assessments pinned to measured evidence", () => {
  const [source, manifest, disposition, observation, limitation] = projectIntake({ ...input, files: [scanned] }).publicRecords;
  assert.match(observation.finding.result.conclusion, /pickle-import.*os\.system/);
  assert.match(limitation.finding.result.conclusion, /incomplete/);
  assert.notEqual(observation.findingId, limitation.findingId);
  for (const wrapper of [observation, limitation]) {
    const { finding } = wrapper;
    assert.ok(validateFinding(finding).valid);
    assert.equal(wrapper.findingId, finding.findingId);
    assert.match(wrapper.revisionId, uuid);
    assert.deepEqual(wrapper.manifest, disposition.manifest);
    assert.equal(finding.scope.subject.recordId, manifest.manifestId);
    assert.equal(finding.assessor.sourceId, source.sourceId);
    assert.deepEqual(finding.evidence, [manifest.revisionId.replace(":revision:", ":evidence:")]);
    for (const value of [manifest.revisionId, manifest.components[0].entryKey, file.sha256, "12 bytes"])
      assert.ok(finding.scope.coverage.includes(value));
    assert.match(finding.limitations[0], /incomplete/);
  }
});

test("private payloads have no public backlink and round trip only when due", async () => {
  const result = projectIntake({ ...input, files: [scanned], embargoUntil });
  assert.equal(result.publicRecords.length, 3);
  assert.equal(result.sealed.length, 2);
  const text = JSON.stringify(result.publicRecords);
  assert.doesNotMatch(text, /embargo|sealed|finding|pickle-import|os\.system|incomplete/i);
  assert.ok(!text.includes(embargoUntil));
  const store = createMemoryStore();
  for (const row of result.sealed) {
    assert.ok(!text.includes(row.payload.findingId));
    assert.ok(!text.includes(row.payload.revisionId));
    assert.equal(row.releaseAt, embargoUntil);
    await store.transact(tx => sealIntakeFinding(tx, { ...row, sealId: row.payload.findingId,
      operationRef: input.operationRef, sealedAt: timestamp }));
  }
  const consume = now => store.transact(tx => consumeDueIntakeFindings(tx, { now }));
  assert.deepEqual(await consume(timestamp), []);
  const due = await consume(embargoUntil);
  assert.equal(due.length, 2);
  for (const row of due) {
    assert.equal(row.sealedAt, timestamp);
    assert.deepEqual(row.payload, result.sealed.find(item => item.payload.findingId === row.sealId).payload);
  }
});

const many = details => ({ ...input, files: [{ ...file, findings: details.map(detail => ({ ...fact, detail })) }] });

test("scanner text remains quoted data, and rejection details stay private", () => {
  const detail = 'os.system("echo test")\n\0"\\';
  const result = projectIntake({ ...many([detail]), outcome: "rejected", reasonCode: "intake/header-too-large",
    embargoUntil });
  assert.doesNotMatch(JSON.stringify(result.publicRecords), /system|header-too-large/);
  const [scan, failure] = result.sealed;
  assert.deepEqual(JSON.parse(scan.payload.finding.result.conclusion.slice("Scanner reported ".length)), { ...fact, detail });
  assert.match(failure.payload.finding.result.conclusion, /header-too-large/);
});

test("exact UTF-8 record budget includes escaping and wrapper", () => {
  const prefix = '模型"\\\n';
  const padding = DEFAULT_LIMITS.maxRecordBytes - size(projectIntake(many([prefix])).publicRecords[3]);
  const detail = prefix + "x".repeat(padding);
  const exact = projectIntake(many([detail]));
  assert.equal(size(exact.publicRecords[3]), DEFAULT_LIMITS.maxRecordBytes);
  rejection(projectIntake(many([detail + "x"])));
});

test("one extra request byte requires batching without discarding facts", () => {
  const details = Array(4).fill("é".repeat(115000));
  const remaining = DEFAULT_LIMITS.maxRequestBytes - size(request(projectIntake(many([...details, ""]))));
  details.push("x".repeat(remaining));
  const exact = projectIntake(many(details));
  assert.equal(size(request(exact)), DEFAULT_LIMITS.maxRequestBytes);
  checkWriteRequest(request(exact), DEFAULT_LIMITS);
  details[4] += "x";
  const split = projectIntake(many(details));
  assert.equal(split.overflow, false);
  assert.throws(() => checkWriteRequest(request(split), DEFAULT_LIMITS), { code: "limit-exceeded" });
  const hidden = projectIntake({ ...many(details), embargoUntil });
  assert.equal(hidden.overflow, false);
  assert.equal(hidden.publicRecords.length, 3);
  assert.equal(hidden.sealed.length, 5);
});

test("count cap still applies to individual writes, sparse overflows fail closed", () => {
  assert.equal(projectIntake(many(Array(253).fill("x"))).publicRecords.length, 256);
  const split = projectIntake(many(Array(254).fill("x")));
  assert.equal(split.publicRecords.length, 257);
  assert.throws(() => checkWriteRequest(request(split), DEFAULT_LIMITS), { code: "limit-exceeded" });
  rejection(projectIntake({ ...input, files: [{ ...file, findings: new Array(1_000_000) }] }));
  rejection(projectIntake({ ...input, files: new Array(1_000_000) }));
});

test("manifest growth creates bounded continuations even without findings", () => {
  const data = { ...input, files: Array.from({ length: 100 }, (_, i) => ({ ...file, path: i + "a".repeat(3000) })) };
  assert.equal(projectIntake(data).continuations.length, 1);
  data.files.length = 10;
  const bytes = size(projectIntake(data).publicRecords[1]);
  assert.equal(projectIntake(data, { maxRecordBytes: bytes }).overflow, false);
  assert.equal(projectIntake(data, { maxRecordBytes: bytes - 1 }).continuations.length, 1);
  assert.throws(() => projectIntake(data, { maxRecordsPerOperation: 2 }), RangeError);
});

test("bad metadata, path collisions and invalid measurements fail closed", () => {
  for (const invalid of [{ policyDigest: "bad" }, { timestamp: "bad" }, { embargoUntil: "" },
    { outcome: "rejected", reasonCode: "arbitrary message" }, { files: [{ ...file, size: 2n ** 54n }] },
    { files: [{ ...file, sha256: "wrong" }] }, { files: [{ ...file, path: "é" }, { ...file, path: "e\u0301" }] }])
    assert.throws(() => projectIntake({ ...input, ...invalid }));
});

test("10,000 maximum paths with six-byte JSON escapes fit ordered pins", () => {
  const files = Array.from({ length: 10000 }, (_, i) => ({
    ...file, path: "\u0001".repeat(4092) + String(i).padStart(4, "0"),
  }));
  const { publicRecords: [, first, disposition], continuations, overflow } = projectIntake({ ...input, files });
  assert.equal(overflow, false);
  assert.equal(disposition.schemaVersion, "2");
  const parts = [first, ...continuations];
  assert.deepEqual(disposition.partRevisionIds, parts.map(p => p.revisionId));
  assert.ok(size(disposition) <= DEFAULT_LIMITS.maxRecordBytes);
  let i = 0;
  for (const part of parts) {
    assert.ok(Buffer.byteLength(JSON.stringify(part)) <= DEFAULT_LIMITS.maxRecordBytes);
    for (const c of part.components) assert.equal(c.reference.description, "File " + files[i++].path);
  }
  assert.equal(i, 10000);
});

test("the v1 parser keeps its literal result and v2 narrows to required pins", async () => {
  const { execFileSync } = await import("node:child_process");
  execFileSync(process.execPath, ["node_modules/typescript/bin/tsc", "--ignoreConfig", "--strict", "--skipLibCheck",
    "--module", "nodenext", "--target", "es2024", "--types", "node", "--noEmit", "test/intake-v1-consumer.ts"],
  { cwd: new URL("../", import.meta.url) });
});
