import { readFileSync } from "node:fs";
import { Ajv2020, type ErrorObject } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import type { ValidationIssue, ValidationResult } from "../index.js";
import type { SourceId } from "./records.js";

export type FindingId = `urn:tessera:finding:${string}`;
export type ClaimId = `urn:tessera:claim:${string}`;
export type EvidenceId = `urn:tessera:evidence:${string}`;
export type VerificationActivityId = `urn:tessera:verification-activity:${string}`;
export type DisputeId = `urn:tessera:dispute:${string}`;
export type FindingTarget = { kind: "claim"; claimId: ClaimId } | { kind: "question"; question: string };

export interface FindingScope {
  subject: { kind: "artifact"; artifactId: string } |
    { kind: "record"; recordId: `urn:tessera:${string}:${string}` };
  /** Exact coverage of the conclusion, such as a byte range and reference. */
  coverage: string;
}

export type FindingAssessor = { kind: "source"; sourceId: SourceId } | { kind: "process"; process: string };

export type IntegrityFindingResult = "match" | "mismatch" | "partial" | "unknown" | "unverifiable";
export type PreservationIntegrityStatus =
  | "not-assessed" | "match" | "mismatch" | "partial" | "inconclusive" | "invalid-reference" | "unknown";

export type FindingResult =
  | { kind: "assessment"; conclusion: string }
  | { kind: "integrity"; outcome: IntegrityFindingResult };

export type FindingHistoryLink =
  | { relation: "supersedes" | "corrects"; findingId: FindingId; reason: string }
  | { relation: "responds-to-dispute"; disputeId: DisputeId; reason: string };

export interface Finding {
  schemaVersion: "1";
  recordType: "finding";
  /** Identifies this immutable conclusion. A reassessment gets a new identity. */
  findingId: FindingId;
  target: FindingTarget;
  scope: FindingScope;
  /** Identifies the evidence used, including evidence of an inconclusive attempt. */
  evidence: [EvidenceId, ...EvidenceId[]];
  method: { name: string; version?: string };
  assessor: FindingAssessor;
  activityId?: VerificationActivityId;
  result: FindingResult;
  limitations: string[];
  assessedAt: string;
  /** Relationships are reported by this finding's assessor at assessedAt. */
  links?: [FindingHistoryLink, ...FindingHistoryLink[]];
}

export type IntegrityMapping<T> =
  | { fidelity: "exact" | "lossy"; value: T }
  | { fidelity: "unmapped"; value: null };

const findingToPreservation = {
  match: { fidelity: "exact", value: "match" },
  mismatch: { fidelity: "exact", value: "mismatch" },
  partial: { fidelity: "exact", value: "partial" },
  unknown: { fidelity: "exact", value: "unknown" },
  // Preservation's inconclusive does not say why the check could not establish a result.
  unverifiable: { fidelity: "lossy", value: "inconclusive" },
} as const satisfies Record<IntegrityFindingResult, IntegrityMapping<PreservationIntegrityStatus>>;

const preservationToFinding = {
  "not-assessed": { fidelity: "unmapped", value: null },
  match: { fidelity: "exact", value: "match" },
  mismatch: { fidelity: "exact", value: "mismatch" },
  partial: { fidelity: "exact", value: "partial" },
  // An inconclusive assessment need not have encountered a barrier to verification.
  inconclusive: { fidelity: "lossy", value: "unknown" },
  // An invalid reference prevents verification against that reference.
  "invalid-reference": { fidelity: "lossy", value: "unverifiable" },
  unknown: { fidelity: "exact", value: "unknown" },
} as const satisfies Record<PreservationIntegrityStatus, IntegrityMapping<IntegrityFindingResult>>;

export function toPreservationIntegrityStatus(outcome: IntegrityFindingResult): IntegrityMapping<PreservationIntegrityStatus> {
  if (typeof outcome !== "string" || !Object.hasOwn(findingToPreservation, outcome)) throw new TypeError("Unknown Finding integrity outcome");
  return { ...findingToPreservation[outcome] };
}

export function toIntegrityFindingResult(status: PreservationIntegrityStatus): IntegrityMapping<IntegrityFindingResult> {
  if (typeof status !== "string" || !Object.hasOwn(preservationToFinding, status)) throw new TypeError("Unknown preservation integrity status");
  return { ...preservationToFinding[status] };
}

const ajv = new Ajv2020({ strict: true, allErrors: true, ownProperties: true });
addFormats.default(ajv, ["date-time"]);
const schemaUrl = new URL("../../../schemas/finding.v1.schema.json", import.meta.url);
const validateSchema = ajv.compile<Finding>(JSON.parse(readFileSync(schemaUrl, "utf8")));

function schemaIssue(error: ErrorObject): ValidationIssue {
  const { instancePath, schemaPath, keyword, message, params } = error;
  const property: unknown = keyword === "required" ? params.missingProperty : params.additionalProperty;
  const suffix = typeof property === "string" ? `/${property.replaceAll("~", "~0").replaceAll("/", "~1")}` : "";
  return { path: instancePath + suffix, instancePath, schemaPath, keyword, message: message ?? "validation failed", params };
}

/** Validate a decoded Finding. Stable references are checked locally for shape. */
export function validateFinding(value: unknown): ValidationResult<Finding> {
  if (!validateSchema(value)) return { valid: false, errors: (validateSchema.errors ?? []).map(schemaIssue) };
  const errors: ValidationIssue[] = [];
  value.links?.forEach((link, index) => {
    if ("findingId" in link && link.findingId === value.findingId) {
      const path = `/links/${index}/findingId`;
      errors.push({
        path, instancePath: path, schemaPath: "#/$comment", keyword: "consistency",
        message: "must identify a different finding", params: {},
      });
    }
  });
  return errors.length ? { valid: false, errors } : { valid: true, value, errors: [] };
}
