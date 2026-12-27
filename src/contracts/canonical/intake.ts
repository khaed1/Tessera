/**
 * Intake records v1 and multipart dispositions v2: the two immutable public envelopes an intake
 * leaves behind. An Intake Disposition Record states the outcome of one
 * bounded inspection; a Finding Record publishes one Finding. Both pin the
 * exact `intake-observed` Package Manifest revision they speak about.
 *
 * Neither record has a predecessor: an intake or a finding is never revised.
 * A reassessment is a new intake or a new finding with a new identity.
 * Neither carries an archive class or a custody state; the disposition's
 * status holds the intake dimension alone. Nothing here names sealed content.
 *
 * The shapes are closed and checked in code. The original Finding and Status
 * contracts are reused unchanged through validateFinding and validateStatus.
 * Inputs are decoded JSON values and are never changed. Checks that need
 * other records (the pin's kind, subject and basis) are in ./record-set.ts.
 */
import { MAX_MANIFEST_PARTS } from "./manifest-limits.js";
import type { ValidationIssue, ValidationResult } from "../index.js";
import { validateFinding, type Finding, type FindingId } from "./finding.js";
import { validateStatus, type IntakeDisposition } from "./status.js";

export const INTAKE_RECORD_SCHEMA_VERSION = "1" as const;

/** The only isolation profile Job 5 implements: a separate short-lived process. */
export const INTAKE_PROFILES = Object.freeze(["process"] as const);
export type IntakeProfile = typeof INTAKE_PROFILES[number];

/** The manifest basis a pinned manifest must have. Checked against the set. */
export const INTAKE_MANIFEST_BASIS = "intake-observed" as const;

/** A bounded token, the shape of a Job 3 operation reference: 1..128 characters. */
export const SCANNER_VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
/** Lowercase hex SHA-256 of the policy that governed the intake. */
export const POLICY_DIGEST_PATTERN = /^[0-9a-f]{64}$/;

/** The suffix is a lowercase UUIDv4. Only validation, not these types, checks it. */
export type IntakeId = `urn:tessera:intake:${string}`;
type IntakeRevisionId = `urn:tessera:revision:${string}`;
type IntakeManifestId = `urn:tessera:manifest:${string}`;

/** One exact revision of one Package Manifest. */
export interface IntakeManifestPin {
  manifestId: IntakeManifestId;
  manifestRevisionId: IntakeRevisionId;
}

/** The intake dimension alone. Archive class and custody state are never set at intake. */
export interface IntakeStatus {
  schemaVersion: "1";
  intakeDisposition: IntakeDisposition;
}

export interface IntakeDispositionRecord {
  schemaVersion: typeof INTAKE_RECORD_SCHEMA_VERSION;
  recordType: "intake-disposition";
  /** Identifies this intake. Immutable: one intake has exactly one disposition revision. */
  intakeId: IntakeId;
  revisionId: IntakeRevisionId;
  manifest: IntakeManifestPin;
  status: IntakeStatus;
  /** The isolation profile the inspection ran under. */
  profile: IntakeProfile;
  scannerVersion: string;
  policyDigest: string;
}

export interface MultipartIntakeDispositionRecord extends Omit<IntakeDispositionRecord, "schemaVersion"> {
  schemaVersion: "2";
  /** The first revision repeats the primary manifest pin. */
  partRevisionIds: IntakeRevisionId[];
  partsDigest: string;
}

export type VersionedIntakeDispositionRecord = IntakeDispositionRecord | MultipartIntakeDispositionRecord;

export interface FindingRecord {
  schemaVersion: typeof INTAKE_RECORD_SCHEMA_VERSION;
  recordType: "finding";
  /** Equal to finding.findingId. Immutable: a reassessment is a new finding. */
  findingId: FindingId;
  revisionId: IntakeRevisionId;
  manifest: IntakeManifestPin;
  /** A Job 2 Finding whose scope.subject is the pinned manifest's subject. */
  finding: Finding;
}

export type IntakeRecord = IntakeDispositionRecord | FindingRecord;
export type IntakeContractName = "IntakeDispositionRecord" | "FindingRecord";

export class IntakeRecordValidationError extends Error {
  override readonly name = "IntakeRecordValidationError";

  constructor(
    readonly contract: IntakeContractName,
    readonly errors: readonly ValidationIssue[],
  ) {
    super(`${contract}: ${errors.map((error) => `${error.path || "<root>"} [${error.keyword}] ${error.message}`).join("; ")}`);
  }
}

const UUID_V4 = "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
// Without the m flag, $ matches only at the very end, never before a newline.
const urn = (kind: string) => new RegExp(`^urn:tessera:${kind}:${UUID_V4}$`);
const INTAKE_ID = urn("intake");
const FINDING_ID = urn("finding");
const MANIFEST_ID = urn("manifest");
const REVISION_ID = urn("revision");

function issue(path: string, keyword: string, message: string, params: Record<string, unknown> = {}): ValidationIssue {
  return { path, instancePath: path, schemaPath: "#/$comment", keyword, message, params };
}

function pointer(name: string): string {
  return "/" + name.replaceAll("~", "~0").replaceAll("/", "~1");
}

type Fields = { readonly [name: string]: unknown };

/**
 * A closed plain JSON object: exactly the named own properties. Inherited
 * members never count, as with the schemas' ownProperties option.
 */
function closed(value: unknown, path: string, names: readonly string[], errors: ValidationIssue[]): Fields | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    errors.push(issue(path, "type", "must be object", { type: "object" }));
    return undefined;
  }
  const fields: Record<string, unknown> = Object.create(null);
  for (const name of names) {
    if (Object.hasOwn(value, name)) fields[name] = (value as Fields)[name];
    else errors.push({ ...issue(path + pointer(name), "required", `must have required property '${name}'`,
      { missingProperty: name }), instancePath: path });
  }
  for (const name of Object.keys(value)) {
    if (!names.includes(name)) errors.push({ ...issue(path + pointer(name), "additionalProperties",
      "must NOT have additional properties", { additionalProperty: name }), instancePath: path });
  }
  return fields;
}

function constant(fields: Fields, name: string, path: string, expected: string, errors: ValidationIssue[]): void {
  if (name in fields && fields[name] !== expected) {
    errors.push(issue(path + pointer(name), "const", "must be equal to constant", { allowedValue: expected }));
  }
}

function text(fields: Fields, name: string, path: string, pattern: RegExp, errors: ValidationIssue[]): string | undefined {
  if (!(name in fields)) return undefined;
  const value = fields[name];
  if (typeof value !== "string") {
    errors.push(issue(path + pointer(name), "type", "must be string", { type: "string" }));
  } else if (!pattern.test(value)) {
    errors.push(issue(path + pointer(name), "pattern", `must match pattern "${pattern.source}"`, { pattern: pattern.source }));
  } else {
    return value;
  }
  return undefined;
}

function nested(errors: ValidationIssue[], prefix: string, found: readonly ValidationIssue[]): void {
  for (const error of found) {
    errors.push({ ...error, path: prefix + error.path, instancePath: prefix + error.instancePath });
  }
}

/** The members both envelopes share. Returns the pinned manifest's subject when it is well formed. */
function envelope(fields: Fields, recordType: IntakeRecord["recordType"], errors: ValidationIssue[]): string | undefined {
  constant(fields, "schemaVersion", "", recordType === "intake-disposition" && "partRevisionIds" in fields
    ? "2" : INTAKE_RECORD_SCHEMA_VERSION, errors);
  constant(fields, "recordType", "", recordType, errors);
  text(fields, "revisionId", "", REVISION_ID, errors);
  if (!("manifest" in fields)) return undefined;
  const manifest = closed(fields.manifest, "/manifest", ["manifestId", "manifestRevisionId"], errors);
  if (!manifest) return undefined;
  text(manifest, "manifestRevisionId", "/manifest", REVISION_ID, errors);
  return text(manifest, "manifestId", "/manifest", MANIFEST_ID, errors);
}

const DISPOSITION_FIELDS = Object.freeze([
  "schemaVersion", "recordType", "intakeId", "revisionId", "manifest", "status", "profile", "scannerVersion", "policyDigest",
]);
const FINDING_FIELDS = Object.freeze(["schemaVersion", "recordType", "findingId", "revisionId", "manifest", "finding"]);

/**
 * Validate a decoded Intake Disposition Record on its own. A previousRevisionId,
 * like any other unknown member, is rejected: the record is closed.
 */
export function validateVersionedIntakeDispositionRecord(value: unknown): ValidationResult<VersionedIntakeDispositionRecord> {
  const errors: ValidationIssue[] = [];
  const multi = value !== null && typeof value === "object" && "schemaVersion" in value && value.schemaVersion === "2";
  const fields = closed(value, "", multi ? [...DISPOSITION_FIELDS, "partRevisionIds", "partsDigest"] : DISPOSITION_FIELDS, errors);
  if (!fields) return { valid: false, errors };
  envelope(fields, "intake-disposition", errors);
  if (multi) {
    text(fields, "partsDigest", "", POLICY_DIGEST_PATTERN, errors);
    const ids = fields.partRevisionIds;
    if (!Array.isArray(ids) || ids.length < 2 || ids.length > MAX_MANIFEST_PARTS ||
        new Set(ids).size !== ids.length || Array.from(ids).some(id => typeof id !== "string" || !REVISION_ID.test(id)) ||
        ids[0] !== (fields.manifest as IntakeManifestPin | undefined)?.manifestRevisionId) {
      errors.push(issue("/partRevisionIds", "consistency", "must pin distinct ordered revisions starting with the primary pin"));
    }
  }
  text(fields, "intakeId", "", INTAKE_ID, errors);
  if ("profile" in fields && !(INTAKE_PROFILES as readonly unknown[]).includes(fields.profile)) {
    errors.push(issue("/profile", "enum", "must be equal to one of the allowed values", { allowedValues: [...INTAKE_PROFILES] }));
  }
  text(fields, "scannerVersion", "", SCANNER_VERSION_PATTERN, errors);
  text(fields, "policyDigest", "", POLICY_DIGEST_PATTERN, errors);
  if ("status" in fields) {
    const status = validateStatus(fields.status);
    if (!status.valid) {
      nested(errors, "/status", status.errors);
    } else {
      // The Status contract also allows the two dimensions intake must never set.
      if (!Object.hasOwn(status.value, "intakeDisposition")) {
        errors.push({ ...issue("/status/intakeDisposition", "required", "must have required property 'intakeDisposition'",
          { missingProperty: "intakeDisposition" }), instancePath: "/status" });
      }
      for (const name of Object.keys(status.value)) {
        if (name !== "schemaVersion" && name !== "intakeDisposition") {
          errors.push({ ...issue("/status" + pointer(name), "additionalProperties",
            "must NOT have additional properties; intake never sets archive class or custody",
            { additionalProperty: name }), instancePath: "/status" });
        }
      }
    }
  }
  return errors.length ? { valid: false, errors } : { valid: true, value: value as VersionedIntakeDispositionRecord, errors: [] };
}

/** Preserve the original v1 contract, including the literal schemaVersion. */
export function validateIntakeDispositionRecord(value: unknown): ValidationResult<IntakeDispositionRecord> {
  const result = validateVersionedIntakeDispositionRecord(value);
  if (!result.valid) return result;
  if (result.value.schemaVersion !== INTAKE_RECORD_SCHEMA_VERSION) {
    return { valid: false, errors: [issue("/schemaVersion", "const", "expected schema version 1")] };
  }
  return { valid: true, value: result.value, errors: [] };
}

export function parseVersionedIntakeDispositionRecord(value: unknown): VersionedIntakeDispositionRecord {
  return unwrap("IntakeDispositionRecord", validateVersionedIntakeDispositionRecord(value));
}

/**
 * Validate a decoded Finding Record on its own. The Finding inside must carry
 * the envelope's findingId and be scoped to the pinned manifest's subject.
 * Its links name other findings only as opaque text; they are never resolved.
 */
export function validateFindingRecord(value: unknown): ValidationResult<FindingRecord> {
  const errors: ValidationIssue[] = [];
  const fields = closed(value, "", FINDING_FIELDS, errors);
  if (!fields) return { valid: false, errors };
  const manifestId = envelope(fields, "finding", errors);
  const findingId = text(fields, "findingId", "", FINDING_ID, errors);
  if ("finding" in fields) {
    const finding = validateFinding(fields.finding);
    if (!finding.valid) {
      nested(errors, "/finding", finding.errors);
    } else {
      if (findingId !== undefined && finding.value.findingId !== findingId) {
        errors.push(issue("/finding/findingId", "consistency", "must equal the record's findingId"));
      }
      const { subject } = finding.value.scope;
      if (subject.kind !== "record") {
        errors.push(issue("/finding/scope/subject/kind", "consistency", "must be scoped to the pinned manifest record"));
      } else if (manifestId !== undefined && subject.recordId !== manifestId) {
        errors.push(issue("/finding/scope/subject/recordId", "consistency", "must equal manifest.manifestId"));
      }
    }
  }
  return errors.length ? { valid: false, errors } : { valid: true, value: value as FindingRecord, errors: [] };
}

function unwrap<T>(contract: IntakeContractName, result: ValidationResult<T>): T {
  if (!result.valid) throw new IntakeRecordValidationError(contract, result.errors);
  return result.value;
}

export function parseIntakeDispositionRecord(value: unknown): IntakeDispositionRecord {
  return unwrap("IntakeDispositionRecord", validateIntakeDispositionRecord(value));
}

export function parseFindingRecord(value: unknown): FindingRecord {
  return unwrap("FindingRecord", validateFindingRecord(value));
}
