/**
 * Artifact Occurrence and Transformation records v1.
 * Contract basis: canonical data contracts §5.3, §5.4, §5.6, §5.9, §5.11-§5.14 (docs/architecture/).
 *
 * Follows the Job 1 conventions in ../index.ts: closed JSON Schema 2020-12 documents, a
 * discriminated ValidationResult from validate* and a throwing parse*. Inputs are decoded
 * JSON values and are never changed.
 *
 * A valid record asserts only what it states. It never implies identity edges, inherited
 * rights, verification or completeness. Pins are exact; repeated receipts stay distinct.
 */
import { readFileSync } from "node:fs";
import { Ajv2020, type ErrorObject, type ValidateFunction } from "ajv/dist/2020.js";
import type { ContentFingerprint, ValidationIssue, ValidationResult } from "../index.js";
import type { DisclosureClassification, RevisionId, SourceEvidence, SourceId } from "./records.js";

export const ARTIFACT_EVENTS_SCHEMA_VERSION = "1" as const;

/** The suffix is a lowercase UUIDv4. Only validation, not this type, checks it. */
export type OccurrenceId = `urn:tessera:occurrence:${string}`;
export type TransformationId = `urn:tessera:transformation:${string}`;

/** Job 1's opaque Artifact Record Identity. Never parsed. */
export type ArtifactId = string;

/**
 * Event attribution omits "verified": verification is a separate finding (Contract 2 §12.6),
 * never an occurrence or transformation status.
 */
export type EventAssertionStatus = "asserted" | "observed" | "disputed" | "inferred";

export type TimeQualifier = "exact" | "approximate" | "disputed" | "inferred" | "unknown";

/** value is null if and only if qualifier is "unknown". sourceId attributes the time claim. */
export type EventTime =
  | { qualifier: "unknown"; value: null; sourceId: SourceId }
  | { qualifier: Exclude<TimeQualifier, "unknown">; value: string; sourceId: SourceId };

/** Exact artifact subject and one revision of it (§5.4 A). */
export interface ArtifactPin {
  artifactId: ArtifactId;
  artifactRevisionId: RevisionId;
}

/** Exact occurrence subject and one revision of it. */
export interface OccurrencePin {
  occurrenceId: OccurrenceId;
  occurrenceRevisionId: RevisionId;
}

/**
 * A context field. Gaps carry a reason: unknown means not established; withheld means known
 * but not disclosed under policy. A known value is attributed to the source that stated it.
 */
export type ContextValue =
  | { state: "known"; value: string; sourceId: SourceId }
  | { state: "unknown"; reason: string }
  | { state: "withheld"; reason: string };

export interface EventAttribution {
  sourceId: SourceId;
  status: EventAssertionStatus;
}

/** Whether the observed bytes cover the whole stated artifact scope. */
export type ExtentState = "complete" | "partial" | "unknown";

/**
 * One receipt or observation of artifact bytes (§5.4 C). Two records may share an
 * acquisitionId or conflict on fingerprints; each stays a separate occurrence.
 */
export interface OccurrenceRecord {
  schemaVersion: typeof ARTIFACT_EVENTS_SCHEMA_VERSION;
  recordType: "occurrence";
  occurrenceId: OccurrenceId;
  revisionId: RevisionId;
  previousRevisionId?: RevisionId;
  artifact: ArtifactPin;
  originSourceId: SourceId;
  /** Opaque external acquisition key, scoped to originSourceId. */
  acquisitionId?: string;
  location: ContextValue;
  capture: ContextValue;
  extent: ExtentState;
  observedScope: string;
  /** At most one per algorithm. Each is bound to the pinned artifact revision. */
  observedFingerprints?: [ContentFingerprint, ...ContentFingerprint[]];
  attribution: EventAttribution;
  time: EventTime;
  disclosureClassification: DisclosureClassification;
  limitations?: [string, ...string[]];
}

/** Exact input, or an input the record cannot pin. No identity is inferred from an unresolved one. */
export type TransformationInput =
  | { kind: "exact"; pin: ArtifactPin }
  | { kind: "unresolved"; reason: string; description?: string };

/** What the operation did to the content (§5.9 effect). */
export type TransformationEffect = "lossless" | "lossy" | "reconstructive" | "unknown";

/**
 * derived: output follows from the inputs. reconstructed: output is a reconstruction and must
 * be labeled so (§5.9 rule 7). unknown: transformation provenance is unavailable (§5.9 rule 5).
 */
export type TransformationLineage = "derived" | "reconstructed" | "unknown";

/** An operation that produced a new artifact revision (§5.9). */
export interface TransformationRecord {
  schemaVersion: typeof ARTIFACT_EVENTS_SCHEMA_VERSION;
  recordType: "transformation";
  transformationId: TransformationId;
  revisionId: RevisionId;
  previousRevisionId?: RevisionId;
  /** Exact pins identify the fingerprints on the referenced artifact revisions. */
  inputs: [TransformationInput, ...TransformationInput[]];
  output: ArtifactPin;
  occurrences?: [OccurrencePin, ...OccurrencePin[]];
  operation: string;
  purpose?: string;
  tool: ContextValue;
  toolVersion: ContextValue;
  implementation: ContextValue;
  /** Includes operation parameters when known. */
  configuration: ContextValue;
  /** External validation or verification citations. No outcome is implied. */
  evidence?: [SourceEvidence["evidenceId"], ...SourceEvidence["evidenceId"][]];
  actor: ContextValue;
  effect: TransformationEffect;
  lineage: TransformationLineage;
  attribution: EventAttribution;
  time: EventTime;
  disclosureClassification: DisclosureClassification;
  limitations?: [string, ...string[]];
}

export type ArtifactEventContractName = "OccurrenceRecord" | "TransformationRecord";

export class ArtifactEventValidationError extends Error {
  override readonly name = "ArtifactEventValidationError";

  constructor(
    readonly contract: ArtifactEventContractName,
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

function readSchema(file: string): object {
  return JSON.parse(readFileSync(new URL(`../../../schemas/${file}`, import.meta.url), "utf8")) as object;
}

const occurrenceValidator: ValidateFunction<OccurrenceRecord> =
  ajv.compile<OccurrenceRecord>(readSchema("occurrence-record.v1.schema.json"));
const transformationValidator: ValidateFunction<TransformationRecord> =
  ajv.compile<TransformationRecord>(readSchema("transformation-record.v1.schema.json"));

function issue(error: ErrorObject): ValidationIssue {
  const property: unknown = error.keyword === "required" ? error.params.missingProperty
    : error.keyword === "additionalProperties" ? error.params.additionalProperty : undefined;
  const suffix = typeof property === "string" ? `/${property.replaceAll("~", "~0").replaceAll("/", "~1")}` : "";
  return {
    path: error.instancePath + suffix,
    instancePath: error.instancePath,
    schemaPath: error.schemaPath,
    keyword: error.keyword,
    message: error.message ?? "validation failed",
    params: structuredClone(error.params),
  };
}

/** A rule that JSON Schema cannot express across fields. */
function ruleIssue(path: string, keyword: string, message: string): ValidationIssue {
  return { path, instancePath: path, schemaPath: `#rule/${keyword}`, keyword, message, params: {} };
}

function pinKey(pin: ArtifactPin): string {
  return `${pin.artifactId}\n${pin.artifactRevisionId}`;
}

function occurrencePinKey(pin: OccurrencePin): string {
  return `${pin.occurrenceId}\n${pin.occurrenceRevisionId}`;
}

function occurrenceRules(record: OccurrenceRecord): ValidationIssue[] {
  const errors: ValidationIssue[] = [];
  if (record.previousRevisionId === record.revisionId) {
    errors.push(ruleIssue("/previousRevisionId", "self-supersession", "a revision cannot supersede itself"));
  }
  const seen = new Set<string>();
  (record.observedFingerprints ?? []).forEach((fingerprint, index) => {
    if (seen.has(fingerprint.algorithm)) {
      errors.push(ruleIssue(`/observedFingerprints/${index}`, "duplicate-algorithm",
        `algorithm ${fingerprint.algorithm} appears more than once`));
    }
    seen.add(fingerprint.algorithm);
  });
  return errors;
}

function transformationRules(record: TransformationRecord): ValidationIssue[] {
  const errors: ValidationIssue[] = [];
  if (record.previousRevisionId === record.revisionId) {
    errors.push(ruleIssue("/previousRevisionId", "self-supersession", "a revision cannot supersede itself"));
  }

  const exactKeys = new Set<string>();
  const exactArtifactIds = new Set<string>();
  const exactRevisionIds = new Set<string>();
  record.inputs.forEach((input, index) => {
    if (input.kind !== "exact") return;
    const key = pinKey(input.pin);
    if (exactKeys.has(key)) {
      errors.push(ruleIssue(`/inputs/${index}/pin`, "duplicate-input", "the same exact input pin appears more than once"));
    }
    exactKeys.add(key);
    exactArtifactIds.add(input.pin.artifactId);
    exactRevisionIds.add(input.pin.artifactRevisionId);
  });

  if (exactArtifactIds.has(record.output.artifactId)) {
    errors.push(ruleIssue("/output/artifactId", "self-output",
      "the output must have its own artifact identity, distinct from every exact input"));
  }
  if (exactRevisionIds.has(record.output.artifactRevisionId)) {
    errors.push(ruleIssue("/output/artifactRevisionId", "self-output",
      "the output revision equals an exact input revision"));
  }

  const occurrenceKeys = new Set<string>();
  (record.occurrences ?? []).forEach((pin, index) => {
    const key = occurrencePinKey(pin);
    if (occurrenceKeys.has(key)) {
      errors.push(ruleIssue(`/occurrences/${index}`, "duplicate-occurrence", "the same occurrence pin appears more than once"));
    }
    occurrenceKeys.add(key);
  });

  if (record.effect === "reconstructive" && record.lineage !== "reconstructed") {
    errors.push(ruleIssue("/lineage", "reconstruction-label",
      "a reconstructive effect must be labeled lineage reconstructed"));
  }
  if (record.lineage === "reconstructed" && record.effect !== "reconstructive" && record.effect !== "unknown") {
    errors.push(ruleIssue("/effect", "reconstruction-label",
      "lineage reconstructed requires effect reconstructive or unknown"));
  }
  return errors;
}

/** Structural and cross-field validation of one OccurrenceRecord. Never changes the input. */
export function validateOccurrenceRecord(value: unknown): ValidationResult<OccurrenceRecord> {
  if (!occurrenceValidator(value)) {
    return { valid: false, errors: (occurrenceValidator.errors ?? []).map(issue) };
  }
  const errors = occurrenceRules(value);
  return errors.length === 0 ? { valid: true, value, errors: [] } : { valid: false, errors };
}

/** Throws ArtifactEventValidationError when the value is not a valid OccurrenceRecord. */
export function parseOccurrenceRecord(value: unknown): OccurrenceRecord {
  const result = validateOccurrenceRecord(value);
  if (result.valid) return result.value;
  throw new ArtifactEventValidationError("OccurrenceRecord", result.errors);
}

/** Structural and cross-field validation of one TransformationRecord. Never changes the input. */
export function validateTransformationRecord(value: unknown): ValidationResult<TransformationRecord> {
  if (!transformationValidator(value)) {
    return { valid: false, errors: (transformationValidator.errors ?? []).map(issue) };
  }
  const errors = transformationRules(value);
  return errors.length === 0 ? { valid: true, value, errors: [] } : { valid: false, errors };
}

/** Throws ArtifactEventValidationError when the value is not a valid TransformationRecord. */
export function parseTransformationRecord(value: unknown): TransformationRecord {
  const result = validateTransformationRecord(value);
  if (result.valid) return result.value;
  throw new ArtifactEventValidationError("TransformationRecord", result.errors);
}
