/**
 * Canonical records v1: Model, Model Version, Artifact and Source, plus the
 * dispatch over every record kind a set may hold, the two intake records of
 * ./intake.ts included.
 * Field semantics, identity rules and compatibility policy: docs/contracts/records.md.
 *
 * Follows the Job 1 conventions in ../index.ts: closed JSON Schema 2020-12
 * documents, schemaVersion "1", validate* returning a discriminated result and
 * parse* throwing. Inputs are decoded JSON values and are never changed.
 */
import { readFileSync } from "node:fs";
import { Ajv2020, type ErrorObject, type ValidateFunction } from "ajv/dist/2020.js";
import type { ContentFingerprint, ValidationIssue, ValidationResult } from "../index.js";
import {
  validateOccurrenceRecord, validateTransformationRecord, type OccurrenceRecord, type TransformationRecord,
} from "./artifact-events.js";
import { validateChangeRecord, type ChangeRecord } from "./changes.js";
import {
  validateFindingRecord, validateVersionedIntakeDispositionRecord, type FindingRecord, type VersionedIntakeDispositionRecord,
} from "./intake.js";
import {
  validateCompletenessAssessmentRecord, validatePackageManifestRecord,
  type CompletenessAssessmentRecord, type PackageManifestRecord,
} from "./packages.js";
import {
  validateLineageAssertionRecord, validateReleaseAssertionRecord,
  type LineageAssertionRecord, type ReleaseAssertionRecord,
} from "./release-lineage.js";

export const RECORD_SCHEMA_VERSION = "1" as const;

/** The suffix is a lowercase UUIDv4. Only validation, not this type, checks it. */
export type ModelId = `urn:tessera:model:${string}`;
export type ModelVersionId = `urn:tessera:model-version:${string}`;
export type SourceId = `urn:tessera:source:${string}`;
export type RevisionId = `urn:tessera:revision:${string}`;

export type SourceRelation = "asserted-by" | "published-at" | "captured-from" | "copied-from" | "observed-by";

export interface SourceReference {
  relation: SourceRelation;
  sourceId: SourceId;
}

interface RecordRevision {
  schemaVersion: typeof RECORD_SCHEMA_VERSION;
  /** Identifies this exact, immutable record content. */
  revisionId: RevisionId;
  /** The revision of the same subject that this one follows. Absent on the first. */
  previousRevisionId?: RevisionId;
}

export interface ModelRecord extends RecordRevision {
  recordType: "model";
  modelId: ModelId;
  /** Descriptive; never an identity key. */
  name: string;
  alternativeNames?: string[];
  description?: string;
  sources?: SourceReference[];
}

export interface ModelVersionRecord extends RecordRevision {
  recordType: "model-version";
  modelVersionId: ModelVersionId;
  modelId: ModelId | "unresolved";
  /** The publisher's label; not unique, even within one model. */
  versionLabel?: string;
  description?: string;
  sources?: SourceReference[];
}

export type ArtifactRole =
  | "weights" | "tokenizer" | "configuration" | "adapter" | "code" | "documentation" | "dataset" | "other";

export type AssertionStatus = "asserted" | "observed" | "verified" | "disputed" | "inferred";
export type DisclosureClassification = "public" | "restricted" | "confidential" | "personal-sensitive" | "mixed" | "unknown";

interface Attribution {
  sourceId: SourceId;
  status: AssertionStatus;
}

export interface Membership extends Attribution {
  modelVersionId: ModelVersionId;
}

export interface DerivationEdge extends Attribution {
  artifactId: string;
}

export interface AcquisitionReference {
  sourceId: SourceId;
  acquisitionId: string;
}

export type Derivation =
  | { derivation: "original" | "unknown"; derivedFrom: [] }
  | { derivation: "derived"; derivedFrom: [DerivationEdge, ...DerivationEdge[]] }
  | { derivation: "reconstructed"; derivedFrom: DerivationEdge[] };

export type ArtifactRecord = RecordRevision & Derivation & {
  recordType: "artifact";
  /** Job 1's opaque Artifact Record Identity. */
  artifactId: string;
  /** The byte scope that byteLength and every fingerprint describe. */
  scope: string;
  /** Assertions, not verified facts, or explicitly unknown. At most one per algorithm. */
  fingerprints: [ContentFingerprint, ...ContentFingerprint[]] | "unknown";
  /** Nonnegative safe integer, or null when unknown. */
  byteLength: number | null;
  /** Empty when no membership is asserted. */
  memberships: Membership[];
  disclosureClassification: DisclosureClassification;
  acquisitions?: AcquisitionReference[];
  limitations?: string[];
  conflicts?: string[];
  name?: string;
  description?: string;
  mediaType?: string;
  format?: string;
  role?: ArtifactRole;
  sources?: SourceReference[];
};

export type SourceType =
  | "person" | "organization" | "publisher-account" | "repository" | "website" | "device" | "operator"
  | "software-tool" | "dataset" | "external-service" | "evidence-record" | "unknown";

/** A reference only. Protected material stays outside the record. */
export interface SourceEvidence {
  evidenceId: `urn:tessera:evidence:${string}`;
  withheldReason?: string;
}

export interface SourceAffiliation {
  relation: "affiliated-with" | "depends-on" | "controlled-by" | "funded-by";
  sourceId: SourceId;
  assertedBy: SourceId;
}

/** Inclusive Gregorian dates at day precision. Validation checks the calendar. */
type SourceDate = `${number}-${number}-${number}` | "unknown";
export type SourcePeriod = "unknown" | { start: SourceDate; end: SourceDate };

export interface SourceControlEvidence {
  kind: "control" | "ownership";
  assertedBy: SourceId;
  evidence: SourceEvidence;
}

export interface SourceRecord extends RecordRevision {
  recordType: "source";
  sourceId: SourceId;
  sourceType: SourceType;
  /** Asserted name; not a verified real-world identity. */
  name?: string;
  description?: string;
  /** Opaque text, never resolved. */
  location?: string;
  assertedIdentity?: { value: string; assertedBy: SourceId };
  /** Claim of independent verification, never a grant of authority. */
  verifiedIdentity?: { value: string; verifiedBy: SourceId; evidence: SourceEvidence };
  controlEvidence?: [SourceControlEvidence, ...SourceControlEvidence[]];
  captureContext?: string;
  affiliations?: [SourceAffiliation, ...SourceAffiliation[]];
  validityPeriod?: SourcePeriod;
  observationPeriod?: SourcePeriod;
  confidence?: "low" | "medium" | "high" | "unknown";
  limitations?: [string, ...string[]];
  disclosureRestrictions?: [string, ...string[]];
}

export type CanonicalRecord =
  | ModelRecord | ModelVersionRecord | ArtifactRecord | SourceRecord
  | ReleaseAssertionRecord | LineageAssertionRecord | PackageManifestRecord | CompletenessAssessmentRecord
  | OccurrenceRecord | TransformationRecord | ChangeRecord
  | VersionedIntakeDispositionRecord | FindingRecord;
export type RecordType = CanonicalRecord["recordType"];
export type RecordContractName =
  | "ModelRecord" | "ModelVersionRecord" | "ArtifactRecord" | "SourceRecord"
  | "CanonicalRecord" | "RecordSet" | "VerificationResult";

export class RecordValidationError extends Error {
  override readonly name = "RecordValidationError";

  constructor(
    readonly contract: RecordContractName,
    readonly errors: readonly ValidationIssue[],
  ) {
    super(`${contract}: ${errors.map((error) => `${error.path || "<root>"} [${error.keyword}] ${error.message}`).join("; ")}`);
  }
}

const ajv = new Ajv2020({
  strict: true,
  allErrors: true,
  ownProperties: true,
  coerceTypes: false,
  useDefaults: false,
  removeAdditional: false,
});

function readSchema(file: string) {
  return JSON.parse(readFileSync(new URL(`../../../schemas/${file}`, import.meta.url), "utf8"));
}

// Resolved locally by $id; Ajv never fetches a schema.
ajv.addSchema(readSchema("artifact-reference.v1.schema.json"));
ajv.addSchema(readSchema("record-common.v1.schema.json"));

const modelValidator = ajv.compile<ModelRecord>(readSchema("model-record.v1.schema.json"));
const modelVersionValidator = ajv.compile<ModelVersionRecord>(readSchema("model-version-record.v1.schema.json"));
const artifactValidator = ajv.compile<ArtifactRecord>(readSchema("artifact-record.v1.schema.json"));
const sourceValidator = ajv.compile<SourceRecord>(readSchema("source-record.v1.schema.json"));

function schemaIssue(error: ErrorObject): ValidationIssue {
  const property: unknown = error.keyword === "required"
    ? error.params.missingProperty
    : error.keyword === "additionalProperties" ? error.params.additionalProperty : undefined;
  const suffix = typeof property === "string" ? `/${property.replaceAll("~", "~0").replaceAll("/", "~1")}` : "";
  return {
    path: error.instancePath + suffix,
    instancePath: error.instancePath,
    schemaPath: error.schemaPath,
    keyword: error.keyword,
    message: error.message ?? "validation failed",
    params: structuredClone(error.params) as Record<string, unknown>,
  };
}

/** An issue for a rule that JSON Schema cannot express. */
export function ruleIssue(
  path: string, keyword: string, message: string, params: Record<string, unknown> = {},
): ValidationIssue {
  return { path, instancePath: path, schemaPath: "#/$comment", keyword, message, params };
}

function validate<T extends ModelRecord | ModelVersionRecord | ArtifactRecord | SourceRecord>(validator: ValidateFunction<T>, value: unknown): ValidationResult<T> {
  if (!validator(value)) return { valid: false, errors: (validator.errors ?? []).map(schemaIssue) };
  if (value.previousRevisionId === value.revisionId) {
    return { valid: false, errors: [ruleIssue("/previousRevisionId", "consistency", "must differ from revisionId")] };
  }
  return { valid: true, value, errors: [] };
}

export function validateModelRecord(value: unknown): ValidationResult<ModelRecord> {
  return validate(modelValidator, value);
}

export function validateModelVersionRecord(value: unknown): ValidationResult<ModelVersionRecord> {
  return validate(modelVersionValidator, value);
}

export function validateArtifactRecord(value: unknown): ValidationResult<ArtifactRecord> {
  const result = validate(artifactValidator, value);
  if (!result.valid) return result;
  const errors: ValidationIssue[] = [];
  const seen = new Set<string>();
  if (result.value.fingerprints !== "unknown") result.value.fingerprints.forEach(({ algorithm }, index) => {
    if (seen.has(algorithm)) {
      errors.push(ruleIssue(`/fingerprints/${index}/algorithm`, "consistency",
        "must not repeat an algorithm already asserted in this record", { algorithm }));
    }
    seen.add(algorithm);
  });
  const { artifactId, memberships, derivedFrom } = result.value;
  derivedFrom.forEach((edge, index) => {
    if (edge.artifactId === artifactId) {
      errors.push(ruleIssue(`/derivedFrom/${index}/artifactId`, "consistency", "must name another artifact"));
    }
  });
  // Each source gives one status per target and relationship in this revision.
  for (const [field, edges] of [["memberships", memberships], ["derivedFrom", derivedFrom]] as const) {
    const assertions = new Set<string>();
    edges.forEach((edge, index) => {
      const target = "modelVersionId" in edge ? edge.modelVersionId : edge.artifactId;
      const key = JSON.stringify([target, edge.sourceId]);
      if (assertions.has(key)) {
        errors.push(ruleIssue(`/${field}/${index}`, "consistency", "source already made an assertion about this target"));
      }
      assertions.add(key);
    });
  }
  return errors.length ? { valid: false, errors } : result;
}

// The schema fixes the width and range of each component. Avoid Date's
// rollover and special handling of years 00–99.
function isCalendarDate(date: string): boolean {
  const [year, month, day] = date.split("-").map(Number);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  return day <= [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
}

export function validateSourceRecord(value: unknown): ValidationResult<SourceRecord> {
  const result = validate(sourceValidator, value);
  if (!result.valid) return result;
  const source = result.value;
  const errors: ValidationIssue[] = [];
  if (source.verifiedIdentity?.verifiedBy === source.sourceId) {
    errors.push(ruleIssue("/verifiedIdentity/verifiedBy", "consistency", "independent verifier must differ from sourceId"));
  }
  for (const field of ["validityPeriod", "observationPeriod"] as const) {
    const period = source[field];
    if (!period || period === "unknown") continue;
    const before = errors.length;
    for (const bound of ["start", "end"] as const) {
      if (period[bound] !== "unknown" && !isCalendarDate(period[bound])) {
        errors.push(ruleIssue(`/${field}/${bound}`, "consistency", "must be a real calendar date"));
      }
    }
    // Fixed-width dates sort chronologically. Unknown bounds imply no order.
    if (errors.length === before && period.start !== "unknown" && period.end !== "unknown" && period.start > period.end) {
      errors.push(ruleIssue(`/${field}/end`, "consistency", "must not precede start"));
    }
  }
  return errors.length ? { valid: false, errors } : result;
}

const validators: Record<RecordType, (value: unknown) => ValidationResult<CanonicalRecord>> = {
  "model": validateModelRecord,
  "model-version": validateModelVersionRecord,
  "artifact": validateArtifactRecord,
  "source": validateSourceRecord,
  "release-assertion": validateReleaseAssertionRecord,
  "lineage-assertion": validateLineageAssertionRecord,
  "package-manifest": validatePackageManifestRecord,
  "completeness-assessment": validateCompletenessAssessmentRecord,
  "occurrence": validateOccurrenceRecord,
  "transformation": validateTransformationRecord,
  "change": validateChangeRecord,
  "intake-disposition": validateVersionedIntakeDispositionRecord,
  "finding": validateFindingRecord,
};

/** Validate one record of any kind, selected only by its own recordType. */
export function validateCanonicalRecord(value: unknown): ValidationResult<CanonicalRecord> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { valid: false, errors: [ruleIssue("", "type", "must be object", { type: "object" })] };
  }
  if (!Object.hasOwn(value, "recordType")) {
    return { valid: false, errors: [ruleIssue("/recordType", "required", "must have required property 'recordType'")] };
  }
  const { recordType } = value as { recordType: unknown };
  if (typeof recordType !== "string" || !Object.hasOwn(validators, recordType)) {
    return { valid: false, errors: [ruleIssue("/recordType", "enum", "must be a supported record type",
      { allowedValues: Object.keys(validators) })] };
  }
  return validators[recordType as RecordType](value);
}

/** Return the validated value or throw. */
export function unwrap<T>(contract: RecordContractName, result: ValidationResult<T>): T {
  if (!result.valid) throw new RecordValidationError(contract, result.errors);
  return result.value;
}

export function parseModelRecord(value: unknown): ModelRecord {
  return unwrap("ModelRecord", validateModelRecord(value));
}

export function parseModelVersionRecord(value: unknown): ModelVersionRecord {
  return unwrap("ModelVersionRecord", validateModelVersionRecord(value));
}

export function parseArtifactRecord(value: unknown): ArtifactRecord {
  return unwrap("ArtifactRecord", validateArtifactRecord(value));
}

export function parseSourceRecord(value: unknown): SourceRecord {
  return unwrap("SourceRecord", validateSourceRecord(value));
}

export function parseCanonicalRecord(value: unknown): CanonicalRecord {
  return unwrap("CanonicalRecord", validateCanonicalRecord(value));
}
