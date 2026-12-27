import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import * as canonical from "../dist/contracts/canonical/index.js";
import { validateFinding } from "../dist/contracts/canonical/finding.js";
import * as intake from "../dist/contracts/canonical/intake.js";
import { validateStatus } from "../dist/contracts/canonical/status.js";
import { createAuthorizer } from "../dist/persistence/authz.js";
import {
  CAPABILITY_ACTIONS, OPERATION_ACTION, OPERATION_TYPES, SUBJECT_FIELDS, TARGETLESS_ACTIONS,
  previousRevisionOf, subjectIdOf,
} from "../dist/persistence/contracts.js";
import { projectDiscovery } from "../dist/persistence/discovery.js";
import { DEFAULT_LIMITS } from "../dist/persistence/limits.js";
import { createMemoryStore } from "../dist/persistence/memory-store.js";
import { createOperations } from "../dist/persistence/operations.js";
import { recordReferences } from "../dist/persistence/references.js";
import { validateWriteSet } from "../dist/persistence/validation.js";

const { validateCanonicalRecord, validateRecordSet } = canonical;
const {
  parseFindingRecord, parseIntakeDispositionRecord, validateFindingRecord, validateIntakeDispositionRecord,
} = canonical;

const fixture = (path) => JSON.parse(readFileSync(new URL(`../fixtures/canonical/${path}`, import.meta.url)));
const id = (kind, n) => `urn:tessera:${kind}:00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const DIGEST = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";

const manifestBase = fixture("package-manifest/valid/minimal.json");
assert.equal(manifestBase.basis, "intake-observed");
const source = (n = 1) => ({
  schemaVersion: "1", recordType: "source", sourceId: id("source", n), revisionId: id("revision", 100 + n),
  sourceType: "software-tool",
});
const manifest = (n = 1, changes = {}) => ({
  ...manifestBase, manifestId: id("manifest", n), revisionId: id("revision", 200 + n), sourceId: id("source", 1), ...changes,
});
/** A later revision of manifest 1, with the context a manifest revision must carry. */
const laterManifest = (revision = 299) => manifest(1, {
  revisionId: id("revision", revision), previousRevisionId: id("revision", 201),
  revisionContext: {
    kind: "new-observation", reason: "A second intake observed the same upload.", sourceId: id("source", 1),
    time: { value: "2026-03-02T10:00:00Z", qualifier: "exact", sourceId: id("source", 1) },
  },
});
const pinOf = (record) => ({ manifestId: record.manifestId, manifestRevisionId: record.revisionId });

/** The accepted Intake Disposition Record. */
const disposition = (changes = {}) => ({
  schemaVersion: "1",
  recordType: "intake-disposition",
  intakeId: id("intake", 1),
  revisionId: id("revision", 301),
  manifest: pinOf(manifest()),
  status: { schemaVersion: "1", intakeDisposition: "accepted-for-review" },
  profile: "process",
  scannerVersion: "tessera-intake-1.0.0",
  policyDigest: DIGEST,
  ...changes,
});

const findingBody = (changes = {}) => ({
  schemaVersion: "1",
  recordType: "finding",
  findingId: id("finding", 1),
  target: { kind: "question", question: "Which modules does the pickle stream import?" },
  scope: {
    subject: { kind: "record", recordId: id("manifest", 1) },
    coverage: "Opcode stream of weights.pkl, bytes 0-4095. Nothing was unpickled.",
  },
  evidence: [id("evidence", 1)],
  method: { name: "Pickle opcode scan", version: "1.0.0" },
  assessor: { kind: "process", process: "tessera-intake-1.0.0" },
  result: { kind: "assessment", conclusion: "Imports os.system. A listing of imports, not a safety claim." },
  limitations: ["Imports built at run time are not visible to an opcode scan."],
  assessedAt: "2026-03-01T10:00:00Z",
  ...changes,
});

/** The accepted Finding Record. */
const findingRecord = (changes = {}, body = {}) => ({
  schemaVersion: "1",
  recordType: "finding",
  findingId: id("finding", 1),
  revisionId: id("revision", 401),
  manifest: pinOf(manifest()),
  finding: findingBody(body),
  ...changes,
});

const without = (record, name) => {
  const copy = structuredClone(record);
  delete copy[name];
  return copy;
};

function rejects(validate, value, path, keyword) {
  const result = validate(value);
  assert.equal(result.valid, false, `expected ${path} [${keyword}] to be rejected`);
  assert.ok(result.errors.some((issue) => issue.path === path && issue.keyword === keyword),
    `${path} [${keyword}] not in ${JSON.stringify(result.errors.map(({ path, keyword }) => [path, keyword]))}`);
  // The dispatch agrees with the direct validator whenever it can select it.
  if (value !== null && typeof value === "object" && ["intake-disposition", "finding"].includes(value.recordType)) {
    assert.equal(validateCanonicalRecord(value).valid, false);
  }
}

function setIssues(records, options) {
  const result = validateRecordSet(records, options);
  return result.errors.map(({ path, keyword }) => `${path} ${keyword}`);
}

test("accepts both envelopes directly and through the dispatch without changing the input", () => {
  for (const [record, validate, parse] of [
    [disposition(), validateIntakeDispositionRecord, parseIntakeDispositionRecord],
    [findingRecord(), validateFindingRecord, parseFindingRecord],
  ]) {
    const before = JSON.stringify(record);
    const frozen = structuredClone(record);
    Object.freeze(frozen);
    const result = validate(frozen);
    assert.deepEqual(result.errors, []);
    assert.equal(result.valid, true);
    assert.equal(result.value, frozen);
    assert.equal(validateCanonicalRecord(record).valid, true);
    assert.equal(canonical.parseCanonicalRecord(record), record);
    assert.equal(parse(record), record);
    assert.equal(JSON.stringify(record), before);
  }
  for (const intakeDisposition of canonical.INTAKE_DISPOSITIONS) {
    assert.equal(validateIntakeDispositionRecord(disposition({ status: { schemaVersion: "1", intakeDisposition } })).valid, true);
  }
  for (const scannerVersion of ["a", "A".repeat(128), "scan:1.0-rc_2"]) {
    assert.equal(validateIntakeDispositionRecord(disposition({ scannerVersion })).valid, true);
  }
  assert.deepEqual([...intake.INTAKE_PROFILES], ["process"]);
  assert.equal(intake.INTAKE_MANIFEST_BASIS, "intake-observed");
  assert.equal(intake.INTAKE_RECORD_SCHEMA_VERSION, "1");
  assert.throws(() => parseIntakeDispositionRecord({}), intake.IntakeRecordValidationError);
  assert.throws(() => parseFindingRecord(findingBody()), intake.IntakeRecordValidationError);
  assert.throws(() => canonical.parseCanonicalRecord(disposition({ profile: "container" })), canonical.RecordValidationError);
  for (const name of Object.keys(intake)) assert.equal(canonical[name], intake[name], name);
});

test("the original Finding and Status contracts are unchanged", () => {
  // A bare Finding stays valid for validateFinding with any subject kind.
  assert.equal(validateFinding(findingBody()).valid, true);
  assert.equal(validateFinding(findingBody({
    scope: { subject: { kind: "artifact", artifactId: "any opaque text" }, coverage: "Whole file." },
  })).valid, true);
  // Status still admits every dimension; only the disposition record narrows it.
  assert.equal(validateStatus({ schemaVersion: "1", archiveClass: "core", custodyState: "observed" }).valid, true);
  // A bare Finding is not a record a set may hold: the envelope is required.
  const bare = validateCanonicalRecord(findingBody());
  assert.equal(bare.valid, false);
  assert.ok(bare.errors.some((issue) => issue.path === "/revisionId" && issue.keyword === "required"));
  assert.ok(bare.errors.some((issue) => issue.path === "/target" && issue.keyword === "additionalProperties"));
});

test("an Intake Disposition Record is closed and every member is checked", () => {
  const check = (value, path, keyword) => rejects(validateIntakeDispositionRecord, value, path, keyword);
  for (const value of [null, [], "text", 1]) check(value, "", "type");
  for (const name of Object.keys(disposition())) check(without(disposition(), name), `/${name}`, "required");
  check(disposition({ extra: 1 }), "/extra", "additionalProperties");
  check(disposition({ previousRevisionId: id("revision", 9) }), "/previousRevisionId", "additionalProperties");
  check(disposition({ findingId: id("finding", 1) }), "/findingId", "additionalProperties");
  check(disposition({ schemaVersion: "2" }), "/schemaVersion", "const");
  check(disposition({ schemaVersion: 1 }), "/schemaVersion", "const");
  check(disposition({ recordType: "finding" }), "/recordType", "const");
  // Inherited members never satisfy a closed shape.
  check(Object.assign(Object.create({ intakeId: id("intake", 1) }), without(disposition(), "intakeId")), "/intakeId", "required");

  for (const intakeId of [
    id("finding", 1), id("intake", 1).toUpperCase(), id("intake", 1) + "\n", " " + id("intake", 1),
    "urn:tessera:intake:00000000-0000-1000-8000-000000000001", "urn:tessera:intake:00000000-0000-4000-7000-000000000001",
    "urn:tessera:intake:", "",
  ]) check(disposition({ intakeId }), "/intakeId", "pattern");
  check(disposition({ intakeId: 7 }), "/intakeId", "type");
  check(disposition({ revisionId: id("intake", 1) }), "/revisionId", "pattern");
  check(disposition({ revisionId: null }), "/revisionId", "type");

  check(disposition({ manifest: null }), "/manifest", "type");
  check(disposition({ manifest: [] }), "/manifest", "type");
  check(disposition({ manifest: { manifestId: id("manifest", 1) } }), "/manifest/manifestRevisionId", "required");
  check(disposition({ manifest: { manifestRevisionId: id("revision", 201) } }), "/manifest/manifestId", "required");
  check(disposition({ manifest: { ...pinOf(manifest()), sealId: "s" } }), "/manifest/sealId", "additionalProperties");
  check(disposition({ manifest: { manifestId: id("source", 1), manifestRevisionId: id("revision", 201) } }),
    "/manifest/manifestId", "pattern");
  check(disposition({ manifest: { manifestId: id("manifest", 1), manifestRevisionId: id("manifest", 1) } }),
    "/manifest/manifestRevisionId", "pattern");

  for (const profile of ["container", "microvm", "Process", "", null, ["process"]]) check(disposition({ profile }), "/profile", "enum");
  for (const scannerVersion of ["", "A".repeat(129), "has space", "-lead", "v1\n", "é"]) {
    check(disposition({ scannerVersion }), "/scannerVersion", "pattern");
  }
  check(disposition({ scannerVersion: 1 }), "/scannerVersion", "type");
  for (const policyDigest of [DIGEST.toUpperCase(), DIGEST.slice(1), DIGEST + "0", "sha256:" + DIGEST, DIGEST + "\n"]) {
    check(disposition({ policyDigest }), "/policyDigest", "pattern");
  }
});

test("a disposition status holds the intake dimension alone: never archive class or custody", () => {
  const check = (status, path, keyword) => rejects(validateIntakeDispositionRecord, disposition({ status }), path, keyword);
  const status = { schemaVersion: "1", intakeDisposition: "rejected-at-intake" };
  for (const archiveClass of canonical.ARCHIVE_CLASSES) {
    check({ ...status, archiveClass }, "/status/archiveClass", "additionalProperties");
    check({ schemaVersion: "1", archiveClass }, "/status/intakeDisposition", "required");
    check({ schemaVersion: "1", archiveClass }, "/status/archiveClass", "additionalProperties");
  }
  for (const custodyState of canonical.CUSTODY_STATES) {
    check({ ...status, custodyState }, "/status/custodyState", "additionalProperties");
    check({ schemaVersion: "1", custodyState }, "/status/intakeDisposition", "required");
  }
  check({ ...status, archiveClass: "core", custodyState: "declared" }, "/status/custodyState", "additionalProperties");
  check({ schemaVersion: "1" }, "/status", "minProperties");
  check({ ...status, intakeDisposition: "admitted" }, "/status/intakeDisposition", "enum");
  check({ ...status, schemaVersion: "2" }, "/status/schemaVersion", "const");
  check({ ...status, note: "x" }, "/status/note", "additionalProperties");
  check("accepted-for-review", "/status", "type");
  // Top-level spellings are refused as well.
  rejects(validateIntakeDispositionRecord, disposition({ archiveClass: "core" }), "/archiveClass", "additionalProperties");
  rejects(validateIntakeDispositionRecord, disposition({ custodyState: "observed" }), "/custodyState", "additionalProperties");
  rejects(validateFindingRecord, findingRecord({ status: { schemaVersion: "1", custodyState: "observed" } }),
    "/status", "additionalProperties");
});

test("a Finding Record is closed, carries one identity and is scoped to the pinned manifest", () => {
  const check = (value, path, keyword) => rejects(validateFindingRecord, value, path, keyword);
  for (const value of [null, [], 0]) check(value, "", "type");
  for (const name of Object.keys(findingRecord())) check(without(findingRecord(), name), `/${name}`, "required");
  check(findingRecord({ previousRevisionId: id("revision", 9) }), "/previousRevisionId", "additionalProperties");
  check(findingRecord({ sealedAt: "2026-01-01T00:00:00Z" }), "/sealedAt", "additionalProperties");
  check(findingRecord({ embargoUntil: "2027-01-01T00:00:00Z" }), "/embargoUntil", "additionalProperties");
  check(findingRecord({ recordType: "intake-disposition" }), "/recordType", "const");
  check(findingRecord({ findingId: id("intake", 1) }), "/findingId", "pattern");
  check(findingRecord({ findingId: id("finding", 2) }), "/finding/findingId", "consistency");
  check(findingRecord({}, { findingId: id("finding", 2) }), "/finding/findingId", "consistency");
  check(findingRecord({}, { scope: { subject: { kind: "artifact", artifactId: id("manifest", 1) }, coverage: "All." } }),
    "/finding/scope/subject/kind", "consistency");
  check(findingRecord({}, { scope: { subject: { kind: "record", recordId: id("manifest", 2) }, coverage: "All." } }),
    "/finding/scope/subject/recordId", "consistency");
  // The scope names the manifest subject, never the pinned revision.
  check(findingRecord({}, { scope: { subject: { kind: "record", recordId: id("revision", 201) }, coverage: "All." } }),
    "/finding/scope/subject/recordId", "consistency");
  // The Finding contract itself still applies, with paths under /finding.
  check(findingRecord({}, { evidence: [] }), "/finding/evidence", "minItems");
  check(findingRecord({}, { extra: true }), "/finding/extra", "additionalProperties");
  check(findingRecord({}, { assessedAt: "yesterday" }), "/finding/assessedAt", "format");
  check(findingRecord({}, { links: [{ relation: "supersedes", findingId: id("finding", 1), reason: "Self." }] }),
    "/finding/links/0/findingId", "consistency");
  check(findingRecord({ finding: null }), "/finding", "type");
  check(findingRecord({ manifest: { ...pinOf(manifest()), manifestId: "urn:tessera:manifest:x" } }), "/manifest/manifestId", "pattern");
});

test("valid sets: pins resolve to an intake-observed manifest revision of the named subject", () => {
  const base = [source(), manifest()];
  assert.deepEqual(setIssues([...base, disposition(), findingRecord()]), []);
  // Order is irrelevant, and several records may share one pin.
  const second = findingRecord({ findingId: id("finding", 2), revisionId: id("revision", 402) }, { findingId: id("finding", 2) });
  assert.deepEqual(setIssues([second, findingRecord(), disposition(), ...base.toReversed()]), []);
  // A source assessor must be a Source in the set.
  const bySource = findingRecord({}, { assessor: { kind: "source", sourceId: id("source", 2) } });
  assert.deepEqual(setIssues([...base, source(2), bySource]), []);
  assert.deepEqual(setIssues([...base, bySource]), ["/2/finding/assessor/sourceId dangling-reference"]);
  // A link to another finding is opaque text: absent, present or sealed, it is never resolved.
  const linked = findingRecord({}, { links: [{ relation: "supersedes", findingId: id("finding", 77), reason: "Rescanned." }] });
  assert.deepEqual(setIssues([...base, linked]), []);
  // An earlier revision of the manifest may be pinned exactly.
  const later = laterManifest();
  assert.deepEqual(setIssues([...base, later, disposition()]), []);
  assert.deepEqual(setIssues([...base, later, disposition({ manifest: pinOf(later) })]), []);
});

test("invalid sets: dangling, wrong-kind, wrong-subject and wrong-basis pins, and reused immutable IDs", () => {
  const base = [source(), manifest()];
  for (const make of [disposition, findingRecord]) {
    const field = "/2/manifest";
    assert.deepEqual(setIssues([source(), make()]), [
      "/1/manifest/manifestId dangling-reference", "/1/manifest/manifestRevisionId dangling-reference"]);
    // The revision exists but belongs to a Source.
    assert.deepEqual(setIssues([...base, make({ manifest: { manifestId: id("manifest", 1), manifestRevisionId: id("revision", 101) } })]),
      [`${field}/manifestRevisionId wrong-kind`]);
    // The revision is in no record of the set.
    assert.deepEqual(setIssues([...base, make({ manifest: { manifestId: id("manifest", 1), manifestRevisionId: id("revision", 999) } })]),
      [`${field}/manifestRevisionId dangling-reference`]);
    // The exact pin is accepted next to unrelated records.
    assert.deepEqual(setIssues([...base, make(), source(2)]), []);
    // A revision of another manifest.
    const other = manifest(2);
    const crossed = make({ manifest: { manifestId: id("manifest", 1), manifestRevisionId: other.revisionId } });
    assert.deepEqual(setIssues([...base, crossed, other]), [`${field}/manifestRevisionId wrong-subject`]);
    // Every other basis is refused, even though the manifest itself is valid.
    for (const basis of ["publisher-declared", "independently-inspected", "assembled"]) {
      assert.deepEqual(setIssues([source(), manifest(1, { basis }), make()]), [`${field}/manifestRevisionId consistency`]);
    }
  }
  // manifestId can only be dangling or right: its URN admits no other kind.
  assert.deepEqual(setIssues([source(), manifest(2), disposition({ manifest: { manifestId: id("manifest", 1), manifestRevisionId: id("revision", 202) } })]),
    ["/2/manifest/manifestId dangling-reference"]);

  // Immutable identities: no second revision of an intake or a finding.
  assert.deepEqual(setIssues([...base, disposition(), disposition({ revisionId: id("revision", 302),
    status: { schemaVersion: "1", intakeDisposition: "withdrawn-closed" } })]), ["/3/intakeId duplicate-id"]);
  assert.deepEqual(setIssues([...base, findingRecord(), findingRecord({ revisionId: id("revision", 402) })]),
    ["/3/findingId duplicate-id"]);
  assert.deepEqual(setIssues([...base, disposition(), disposition()]), ["/3/revisionId duplicate-id", "/3/intakeId duplicate-id"]);
  // A revisionId is one identity across kinds.
  assert.ok(setIssues([...base, disposition(), findingRecord({ revisionId: disposition().revisionId })])
    .some((issue) => /^\/[23]\/revisionId duplicate-id$/.test(issue)));
  // Individually invalid records are reported before any relationship.
  assert.deepEqual(setIssues([...base, disposition({ status: { schemaVersion: "1", intakeDisposition: "accepted-for-review", archiveClass: "core" } })]),
    ["/2/status/archiveClass additionalProperties"]);
  // Intake records add no cycle-check work.
  assert.equal(validateRecordSet([...base, disposition(), findingRecord()], { workLimit: 1 }).valid, true);
});

test("Job 3 wiring: subject fields, no predecessor, unchanged operation types, reference pointers", () => {
  assert.equal(SUBJECT_FIELDS["intake-disposition"], "intakeId");
  assert.equal(SUBJECT_FIELDS.finding, "findingId");
  assert.equal(Object.keys(SUBJECT_FIELDS).length, 13);
  assert.equal(subjectIdOf(disposition()), id("intake", 1));
  assert.equal(subjectIdOf(findingRecord()), id("finding", 1));
  assert.equal(previousRevisionOf(disposition()), null);
  assert.equal(previousRevisionOf(findingRecord()), null);
  // A stray member on a structurally stored record is never read as a predecessor.
  assert.equal(previousRevisionOf({ ...findingRecord(), previousRevisionId: id("revision", 1) }), null);
  assert.deepEqual([...OPERATION_TYPES], ["records.create", "records.revise"]);
  assert.deepEqual(Object.keys(OPERATION_ACTION), ["records.create", "records.revise"]);

  const pin = [
    { field: "/manifest/manifestId", kind: "subject", id: id("manifest", 1) },
    { field: "/manifest/manifestRevisionId", kind: "revision", id: id("revision", 201) },
  ];
  assert.deepEqual(recordReferences(disposition()), pin);
  assert.deepEqual(recordReferences(findingRecord()), pin);
  const rich = findingRecord({}, {
    assessor: { kind: "source", sourceId: id("source", 2) },
    links: [
      { relation: "corrects", findingId: id("finding", 50), reason: "Wrong offset." },
      { relation: "responds-to-dispute", disputeId: id("dispute", 1), reason: "Reply." },
    ],
    activityId: id("verification-activity", 1),
  });
  assert.equal(validateFindingRecord(rich).valid, true);
  assert.deepEqual(recordReferences(rich), [...pin,
    { field: "/finding/assessor/sourceId", kind: "subject", id: id("source", 2) }]);
  // Nothing in a public record points at another finding, a seal or the intake's private state.
  for (const record of [disposition(), findingRecord(), rich]) {
    for (const link of recordReferences(record)) {
      assert.ok(!link.id.startsWith("urn:tessera:finding:") && !link.id.startsWith("urn:tessera:intake:"), link.field);
    }
    assert.ok(!/seal|embargo|operationRef|requestDigest|checkpoint/i.test(Object.keys(record).join(" ")));
  }
  // Partial records in the structural store do not throw.
  assert.deepEqual(recordReferences({ recordType: "finding" }), []);
  assert.deepEqual(recordReferences({ recordType: "intake-disposition", manifest: null }), []);

  const row = { sequence: 9, subjectId: id("finding", 1), revisionId: id("revision", 401), record: rich };
  assert.deepEqual(projectDiscovery(row), {
    names: { exact: [], insensitive: [] },
    links: [
      { sequence: 9, ordinal: 1, subjectId: row.subjectId, revisionId: row.revisionId, ...pin[0] },
      { sequence: 9, ordinal: 2, subjectId: row.subjectId, revisionId: row.revisionId, ...pin[1] },
      { sequence: 9, ordinal: 3, subjectId: row.subjectId, revisionId: row.revisionId,
        field: "/finding/assessor/sourceId", kind: "subject", id: id("source", 2) },
    ],
  });
});

const actor = { id: "seeder" };
const seedGrant = { id: "seed", actorId: actor.id, actions: ["records.create", "records.revise"], recordTypes: ["source", "package-manifest"] };

async function seeded(...records) {
  const store = createMemoryStore();
  const api = createOperations({ store, authorizer: createAuthorizer([seedGrant]), clock: () => "2026-01-02T03:04:05.000Z" });
  for (const [index, record] of records.entries()) {
    const result = await api.write(actor, seedGrant, {
      operationRef: `seed-${index}`, type: record.previousRevisionId ? "records.revise" : "records.create", records: [record],
      expectedHeads: { [subjectIdOf(record)]: record.previousRevisionId ?? null },
    });
    assert.equal(result.status, "succeeded", JSON.stringify(result.error));
  }
  return store;
}

const writeSet = (store, records, workLimit = 10_000) =>
  store.read((reader) => validateWriteSet(reader, records, DEFAULT_LIMITS, workLimit));

async function writeSetIssues(store, records) {
  try {
    await writeSet(store, records);
  } catch (error) {
    assert.equal(error.code, "invalid-record");
    return error.details.issues.map(({ path, keyword }) => `${path} ${keyword}`);
  }
  return [];
}

test("validateWriteSet resolves intake pins from the store and refuses bad ones", async () => {
  const store = await seeded(source(), source(2), manifest(), manifest(2, { basis: "publisher-declared" }));
  // Only the new records are proposed; the manifest, its source and the assessor come from the store.
  await writeSet(store, [disposition()]);
  await writeSet(store, [findingRecord()]);
  await writeSet(store, [disposition(), findingRecord({}, { assessor: { kind: "source", sourceId: id("source", 2) } })]);
  // A linked finding that no store holds does not block the write and is never looked up.
  await writeSet(store, [findingRecord({}, { links: [{ relation: "supersedes", findingId: id("finding", 88), reason: "Rescan." }] })]);

  const pinTo = (manifestId, manifestRevisionId) => ({ manifest: { manifestId, manifestRevisionId } });
  for (const make of [disposition, findingRecord]) {
    const scoped = (changes) => make === findingRecord && changes.manifest.manifestId !== id("manifest", 1)
      ? make(changes, { scope: { subject: { kind: "record", recordId: changes.manifest.manifestId }, coverage: "All." } })
      : make(changes);
    assert.deepEqual(await writeSetIssues(store, [scoped(pinTo(id("manifest", 3), id("revision", 203)))]),
      ["/0/manifest/manifestId dangling-reference", "/0/manifest/manifestRevisionId dangling-reference"]);
    assert.deepEqual(await writeSetIssues(store, [scoped(pinTo(id("manifest", 1), id("revision", 777)))]),
      ["/0/manifest/manifestRevisionId dangling-reference"]);
    assert.deepEqual(await writeSetIssues(store, [scoped(pinTo(id("manifest", 1), id("revision", 101)))]),
      ["/0/manifest/manifestRevisionId wrong-kind"]);
    assert.deepEqual(await writeSetIssues(store, [scoped(pinTo(id("manifest", 1), id("revision", 202)))]),
      ["/0/manifest/manifestRevisionId wrong-subject"]);
    assert.deepEqual(await writeSetIssues(store, [scoped(pinTo(id("manifest", 2), id("revision", 202)))]),
      ["/0/manifest/manifestRevisionId consistency"]);
  }
  assert.deepEqual(await writeSetIssues(store, [findingRecord({}, { assessor: { kind: "source", sourceId: id("source", 3) } })]),
    ["/0/finding/assessor/sourceId dangling-reference"]);
  // Forbidden dimensions never reach the store.
  assert.deepEqual(await writeSetIssues(store, [disposition({ status: { schemaVersion: "1", intakeDisposition: "accepted-for-review", custodyState: "observed" } })]),
    ["/0/status/custodyState additionalProperties"]);
  assert.deepEqual(await writeSetIssues(store, [disposition({ status: { schemaVersion: "1", archiveClass: "historical-registry" } })]),
    ["/0/status/intakeDisposition required", "/0/status/archiveClass additionalProperties"]);
  // The work limit still bounds expansion.
  await assert.rejects(writeSet(store, [disposition()], 2), (error) => error.code === "limit-exceeded");
  // A pin to a superseded manifest revision still resolves, with its head.
  const revised = await seeded(source(), manifest(), laterManifest());
  await writeSet(revised, [disposition(), findingRecord()]);
});

const AT = "2026-06-01T00:00:00.000Z";
const INTAKE_ACTIONS = ["intake.run", "intake.release"];
const cap = (changes = {}) => ({ id: "cap", actorId: "worker", actions: ["intake.run"], recordTypes: "*", ...changes });
const ask = (authorizer, capability, action, changes = {}) =>
  authorizer.authorize({ actor: { id: "worker" }, capability, action, targets: [], at: AT, ...changes });
const reasonOf = (decision) => decision.allowed ? "allowed" : decision.reason;

test("intake.run and intake.release are separate actions, denied by default", () => {
  assert.deepEqual([...CAPABILITY_ACTIONS],
    ["records.create", "records.revise", "archive.export", "archive.import", "intake.run", "intake.release"]);
  assert.deepEqual([...TARGETLESS_ACTIONS], ["archive.export", "archive.import", "intake.run", "intake.release"]);
  assert.ok(Object.isFrozen(CAPABILITY_ACTIONS) && Object.isFrozen(TARGETLESS_ACTIONS));
  for (const action of INTAKE_ACTIONS) {
    // No grants at all, no capability, a forged capability.
    const empty = createAuthorizer([]);
    assert.equal(reasonOf(ask(empty, undefined, action)), "no-capability");
    assert.equal(reasonOf(ask(empty, null, action)), "no-capability");
    assert.equal(reasonOf(ask(empty, cap({ actions: [action] }), action)), "unknown-capability");
    assert.equal(reasonOf(ask(empty, cap({ actions: [action] }), action, { actor: undefined })), "no-actor");
    // Every pre-existing action together implies neither intake action.
    const legacy = cap({ actions: ["records.create", "records.revise", "archive.export", "archive.import"] });
    assert.equal(reasonOf(ask(createAuthorizer([legacy]), legacy, action)), "action-not-granted");
    // Each intake action is granted only by name.
    const granted = cap({ actions: [action] });
    const authorizer = createAuthorizer([granted]);
    assert.deepEqual(ask(authorizer, granted, action), { allowed: true, actorId: "worker", capabilityId: "cap" });
    for (const other of CAPABILITY_ACTIONS.filter((name) => name !== action)) {
      const targets = other.startsWith("records.") ? [{ recordType: "finding", subjectId: id("finding", 1) }] : [];
      assert.equal(reasonOf(ask(authorizer, granted, other, { targets })), "action-not-granted");
    }
    // An equal copy is not the configured grant.
    assert.equal(reasonOf(ask(authorizer, { ...granted }, action)), "unknown-capability");
    assert.equal(reasonOf(ask(authorizer, granted, action, { actor: { id: "someone-else" } })), "actor-mismatch");
  }
  const both = cap({ actions: INTAKE_ACTIONS });
  for (const action of INTAKE_ACTIONS) assert.equal(reasonOf(ask(createAuthorizer([both]), both, action)), "allowed");
  for (const actions of [["intake"], ["intake.*"], ["intake.admin"], ["intake.run", "intake.run"], ["Intake.run"]]) {
    assert.throws(() => createAuthorizer([cap({ actions })]), TypeError);
  }
});

test("intake actions need wildcard record types, no subject filter, empty targets and a live grant", () => {
  for (const action of INTAKE_ACTIONS) {
    const decide = (grant, changes) => reasonOf(ask(createAuthorizer([grant]), grant, action, changes));
    const granted = cap({ actions: [action] });
    for (const recordTypes of [["finding"], ["intake-disposition"], ["finding", "intake-disposition", "package-manifest"],
      Object.keys(SUBJECT_FIELDS)]) {
      assert.equal(decide(cap({ actions: [action], recordTypes })), "type-out-of-scope");
    }
    for (const subjects of [[id("intake", 1)], [id("finding", 1), id("manifest", 1)], ["*"]]) {
      assert.equal(decide(cap({ actions: [action], subjects })), "subject-out-of-scope");
    }
    for (const targets of [
      [{ recordType: "intake-disposition", subjectId: id("intake", 1) }],
      [{ recordType: "finding", subjectId: id("finding", 1) }],
      [{}], null, undefined, "none", { length: 0 },
    ]) assert.equal(decide(granted, { targets }), "malformed");

    const window = cap({ actions: [action], notBefore: "2026-05-01T00:00:00.000Z", expiresAt: "2026-07-01T00:00:00.000Z" });
    assert.equal(decide(window), "allowed");
    assert.equal(decide(window, { at: "2026-05-01T00:00:00.000Z" }), "allowed");
    assert.equal(decide(window, { at: "2026-04-30T23:59:59.999Z" }), "not-yet-valid");
    assert.equal(decide(window, { at: "2026-06-30T23:59:59.999Z" }), "allowed");
    assert.equal(decide(window, { at: "2026-07-01T00:00:00.000Z" }), "expired");
    assert.equal(decide(window, { at: "2027-01-01T00:00:00.000Z" }), "expired");
    assert.equal(decide(window, { at: "2026-06-01" }), "malformed");
  }
  // The two new record types are ordinary targets for the record actions.
  const writer = cap({ actions: ["records.create"], recordTypes: ["finding"], subjects: [id("finding", 1)] });
  const authorizer = createAuthorizer([writer]);
  const target = (recordType, subjectId) => ({ targets: [{ recordType, subjectId }] });
  assert.equal(reasonOf(ask(authorizer, writer, "records.create", target("finding", id("finding", 1)))), "allowed");
  assert.equal(reasonOf(ask(authorizer, writer, "records.create", target("finding", id("finding", 2)))), "subject-out-of-scope");
  assert.equal(reasonOf(ask(authorizer, writer, "records.create", target("intake-disposition", id("intake", 1)))), "type-out-of-scope");
  assert.equal(reasonOf(ask(authorizer, writer, "records.create", target("sealed-finding", id("finding", 1)))), "type-out-of-scope");
});

test("closed intake schemas agree with canonical validators on structural constraints", () => {
  const ajv = new Ajv2020({ strict: true, ownProperties: true });
  addFormats(ajv);
  const schema = name => JSON.parse(readFileSync(new URL(`../schemas/${name}.v1.schema.json`, import.meta.url)));
  ajv.addSchema(schema("finding"));
  for (const [make, validate, invalid] of [
    [disposition, validateIntakeDispositionRecord, [
      disposition({ profile: "container" }), disposition({ scannerVersion: "a".repeat(129) }),
      disposition({ policyDigest: DIGEST.toUpperCase() }),
      disposition({ status: { ...disposition().status, archiveClass: "core" } }),
      disposition({ status: { ...disposition().status, custodyState: "observed" } }),
    ]],
    [findingRecord, validateFindingRecord, [
      findingBody(), findingRecord({}, { evidence: [] }),
      findingRecord({}, { evidence: [id("revision", 201)] }),
      findingRecord({}, { evidence: [id("evidence", 1), id("evidence", 1)] }),
      findingRecord({}, { scope: { subject: { kind: "artifact", artifactId: "a" }, coverage: "All" } }),
      findingRecord({}, { extra: true }), findingRecord({}, { assessedAt: "yesterday" }),
    ]],
  ]) {
    const record = make();
    const check = ajv.compile(schema(record.recordType + "-record"));
    const parity = (value, expected) => {
      assert.equal(check(value), expected, JSON.stringify(check.errors));
      assert.equal(validate(value).valid, expected, JSON.stringify(value));
    };
    parity(record, true);
    for (const key of Object.keys(record)) parity(without(record, key), false);
    for (const value of [...invalid, make({ previousRevisionId: id("revision", 6) }),
      make({ revisionId: record.revisionId + "\n" }), make({ manifest: { ...record.manifest, extra: true } }),
      make({ manifest: without(record.manifest, "manifestRevisionId") })]) parity(value, false);
    if (make === disposition) {
      for (const intakeDisposition of canonical.INTAKE_DISPOSITIONS) {
        parity(make({ status: { schemaVersion: "1", intakeDisposition }, scannerVersion: "A".repeat(128) }), true);
      }
    } else {
      // Sibling equality needs the runtime validator.
      const crossed = make({ findingId: id("finding", 2) });
      assert.equal(check(crossed), true);
      assert.equal(validate(crossed).valid, false);
    }
  }
});

test("finding evidence and basis follow the exact revision even when the head changes", () => {
  const first = manifest();
  const next = { ...laterManifest(), basis: "publisher-declared" };
  const envelope = revision => findingRecord({ manifest: pinOf(revision) }, {
    evidence: [revision.revisionId.replace(":revision:", ":evidence:")],
  });
  assert.deepEqual(setIssues([source(), first, next, envelope(first)]), []);
  assert.deepEqual(setIssues([source(), first, next, envelope(next)]),
    ["/3/manifest/manifestRevisionId consistency"]);
});
