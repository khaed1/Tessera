/**
 * Canonical Package Manifest and Completeness Assessment records v1
 * (Contract 1 §5.7–5.8, §5.11–5.14).
 *
 * A manifest describes an attributed package scope; it is not proof that its
 * components exist, are available or match their fingerprints. A completeness
 * assessment evaluates one exact manifest revision against stated criteria.
 * Each validator checks one record only. It reports contradictions inside a
 * single attributed claim and retains claims attributed to different sources
 * without choosing between them. assessmentCoverageIssues checks coverage after
 * the record-set validator resolves the exact manifest pin. Record-local
 * validators do not look up other records.
 */
import { readFileSync } from "node:fs";
import { Ajv2020, type ErrorObject, type ValidateFunction } from "ajv/dist/2020.js";
import type { ContentFingerprint, ValidationIssue, ValidationResult } from "../index.js";
import type {
  ArtifactRole, DisclosureClassification, ModelVersionId, RevisionId, SourceId,
} from "./records.js";

export type ManifestId = `urn:tessera:manifest:${string}`;
export type CompletenessAssessmentId = `urn:tessera:completeness-assessment:${string}`;
export type EvidenceId = `urn:tessera:evidence:${string}`;

/** A time as reported by a source. value is null if and only if the qualifier is unknown. */
export type TimeContext =
  | { value: string; qualifier: "exact" | "approximate" | "disputed" | "inferred"; sourceId: SourceId }
  | { value: null; qualifier: "unknown"; sourceId: SourceId };

/** Why, by whom and when a revision follows its predecessor. Required exactly when one is named. */
export interface RevisionContext<K extends string> {
  kind: K;
  reason: string;
  sourceId: SourceId;
  time: TimeContext;
}

export type ManifestRevisionKind = "new-declaration" | "new-observation" | "correction" | "supersession" | "dispute-response";
export type AssessmentRevisionKind = "reassessment" | "correction" | "supersession" | "dispute-response";

type Revision<K extends string> = {
  schemaVersion: "1";
  /** Identifies this exact, immutable record content. */
  revisionId: RevisionId;
} & (
  | { previousRevisionId?: never; revisionContext?: never }
  | { previousRevisionId: RevisionId; revisionContext: RevisionContext<K> }
);

export type ManifestBasis = "publisher-declared" | "intake-observed" | "independently-inspected" | "assembled";
export type ManifestCoverage = "declared-complete-release" | "partial" | "unknown";
/** "unknown" is never "none": an unstated dependency state is not an empty one. */
export type DependencyState = "none" | "listed" | "unknown";
export type ComponentRequirement = "required" | "optional" | "conditional" | "external-dependency" | "unknown";
/** Whether bytes are in the package as described. Says nothing about their integrity. */
export type ComponentPresence = "present" | "missing" | "unavailable" | "restricted" | "not-inspected" | "unknown";

export type ComponentReference =
  /** Job 1's opaque Artifact Record Identity. */
  | { kind: "resolved"; artifactId: string }
  | { kind: "unresolved"; description: string };

export type ManifestComponent = {
  /** Unique within this manifest revision; completeness entries refer to it. */
  entryKey: string;
  reference: ComponentReference;
  role: ArtifactRole;
  presence: ComponentPresence;
  basis: "declared" | "observed";
  sourceId: SourceId;
  /** Asserted, not verified. At most one per algorithm. */
  fingerprints?: [ContentFingerprint, ...ContentFingerprint[]];
  relationship?: string;
  limitations?: [string, ...string[]];
} & (
  | { requirement: "conditional"; condition: string }
  | { requirement: Exclude<ComponentRequirement, "conditional">; condition?: never }
);

export type PackageManifestRecord = Revision<ManifestRevisionKind> & {
  recordType: "package-manifest";
  manifestId: ManifestId;
  /** The source that declared, observed or assembled this manifest. */
  sourceId: SourceId;
  version: { kind: "resolved"; modelVersionId: ModelVersionId } | { kind: "unresolved"; description: string };
  /** A partial or unknown coverage always carries its qualification. */
  scope: { description: string; coverage: ManifestCoverage; qualification?: string };
  basis: ManifestBasis;
  dependencyState: DependencyState;
  components: ManifestComponent[];
  disclosure: { classification: DisclosureClassification; restrictions?: [string, ...string[]] };
  limitations?: [string, ...string[]];
};

export type CompletenessOutcome =
  | "complete-within-scope" | "complete-with-external-dependencies" | "incomplete" | "partially-assessed"
  | "not-assessed" | "conflicting-declarations" | "insufficient-evidence";

export type EntryResult =
  | "satisfied" | "missing" | "unavailable" | "restricted" | "external" | "optional" | "conditional"
  | "conflicting" | "unknown" | "not-assessed";

export interface CompletenessEntry {
  /** The entryKey of a component in the pinned manifest revision. */
  entryKey: string;
  result: EntryResult;
  note?: string;
}

export type CompletenessAssessor =
  | { kind: "source"; sourceId: SourceId }
  | { kind: "process"; process: string; sourceId: SourceId };

export type CompletenessAssessmentRecord = Revision<AssessmentRevisionKind> & {
  recordType: "completeness-assessment";
  assessmentId: CompletenessAssessmentId;
  /** The exact manifest revision assessed. */
  manifest: { manifestId: ManifestId; manifestRevisionId: RevisionId };
  /** Absent entryKeys means every component key in the pinned revision. */
  scope: { description: string; qualification: string; entryKeys?: [string, ...string[]] };
  criteria: { description: string; qualification: string; requirementSet?: string };
  entries: CompletenessEntry[];
  assessor: CompletenessAssessor;
  method: { name: string; version?: string };
  assessedAt: TimeContext;
  evidence: EvidenceId[];
  outcome: CompletenessOutcome;
  limitations: string[];
};

export type PackageRecord = PackageManifestRecord | CompletenessAssessmentRecord;

/** An issue for a rule that JSON Schema cannot express; no runtime records dependency. */
function ruleIssue(
  path: string, keyword: string, message: string, params: Record<string, unknown> = {},
): ValidationIssue {
  return { path, instancePath: path, schemaPath: "#/$comment", keyword, message, params };
}

/**
 * Internal integration helper for individually validated records, called after
 * resolving the exact manifest pin. Paths are relative to the assessment.
 * Scope prose is descriptive: only entryKeys narrows coverage. Omitted scoped
 * keys mean not assessed only for partially-assessed and not-assessed outcomes.
 * Claims are compared by key, never by artifact identity, source or presence.
 */
export function assessmentCoverageIssues(
  assessment: CompletenessAssessmentRecord, manifest: PackageManifestRecord,
): ValidationIssue[] {
  const errors: ValidationIssue[] = [];
  if (assessment.manifest.manifestId !== manifest.manifestId) {
    errors.push(ruleIssue("/manifest/manifestId", "consistency", "must identify the supplied manifest"));
  }
  if (assessment.manifest.manifestRevisionId !== manifest.revisionId) {
    errors.push(ruleIssue("/manifest/manifestRevisionId", "consistency", "must identify the supplied manifest revision"));
  }
  // Do not infer coverage from another revision or subject.
  if (errors.length) return errors;
  const manifestKeys = new Set(manifest.components.map(({ entryKey }) => entryKey));
  const scopedKeys = new Set(assessment.scope.entryKeys ?? manifestKeys);
  assessment.scope.entryKeys?.forEach((entryKey, index) => {
    if (!manifestKeys.has(entryKey)) {
      errors.push(ruleIssue(`/scope/entryKeys/${index}`, "consistency",
        "must name a component in the pinned manifest revision", { entryKey }));
    }
  });
  const assessedKeys = new Set(assessment.entries.map(({ entryKey }) => entryKey));
  assessment.entries.forEach(({ entryKey }, index) => {
    if (!manifestKeys.has(entryKey)) {
      errors.push(ruleIssue(`/entries/${index}/entryKey`, "consistency",
        "must name a component in the pinned manifest revision", { entryKey }));
    } else if (!scopedKeys.has(entryKey)) {
      errors.push(ruleIssue(`/entries/${index}/entryKey`, "consistency",
        "must be within scope.entryKeys", { entryKey }));
    }
  });
  const omitted = [...scopedKeys].filter((entryKey) => !assessedKeys.has(entryKey));
  if (assessment.outcome !== "partially-assessed" && assessment.outcome !== "not-assessed") {
    for (const entryKey of omitted) {
      errors.push(ruleIssue("/entries", "consistency", "must cover every scoped component", { entryKey }));
    }
  } else if (assessment.outcome === "partially-assessed" && omitted.length === 0 &&
    !assessment.entries.some(({ result }) => result === "not-assessed")) {
    errors.push(ruleIssue("/outcome", "consistency", "requires at least one scoped component to be not assessed"));
  }
  return errors;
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
const manifestValidator = ajv.compile<PackageManifestRecord>(readSchema("package-manifest-record.v1.schema.json"));
const assessmentValidator = ajv.compile<CompletenessAssessmentRecord>(readSchema("completeness-assessment-record.v1.schema.json"));

function schemaIssue(error: ErrorObject): ValidationIssue {
  const property: unknown = error.keyword === "required" || error.keyword === "dependentRequired"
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

function check<T extends PackageRecord>(
  validator: ValidateFunction<T>, value: unknown, rules: (value: T, errors: ValidationIssue[]) => void,
): ValidationResult<T> {
  if (!validator(value)) return { valid: false, errors: (validator.errors ?? []).map(schemaIssue) };
  const errors: ValidationIssue[] = [];
  if (value.previousRevisionId === value.revisionId) {
    errors.push(ruleIssue("/previousRevisionId", "consistency", "must differ from revisionId"));
  }
  rules(value, errors);
  return errors.length ? { valid: false, errors } : { valid: true, value, errors: [] };
}

function uniqueEntryKeys(entries: readonly { entryKey: string }[], field: string, errors: ValidationIssue[]) {
  const seen = new Set<string>();
  entries.forEach(({ entryKey }, index) => {
    if (seen.has(entryKey)) {
      errors.push(ruleIssue(`/${field}/${index}/entryKey`, "consistency", "must not repeat an entryKey", { entryKey }));
    }
    seen.add(entryKey);
  });
}

function manifestRules(record: PackageManifestRecord, errors: ValidationIssue[]) {
  const { components, dependencyState, sourceId } = record;
  uniqueEntryKeys(components, "components", errors);
  // One source declares (or observes) a component once per revision. Different
  // sources, or a declaration and an observation, may disagree and are kept.
  const claims = new Set<string>();
  components.forEach((component, index) => {
    const { reference } = component;
    const target = reference.kind === "resolved" ? ["resolved", reference.artifactId] : ["unresolved", reference.description];
    const key = JSON.stringify([...target, component.sourceId, component.basis]);
    if (claims.has(key)) {
      errors.push(ruleIssue(`/components/${index}`, "consistency",
        "source already made this declaration or observation about this component"));
    }
    claims.add(key);
    const algorithms = new Set<string>();
    component.fingerprints?.forEach(({ algorithm }, at) => {
      if (algorithms.has(algorithm)) {
        errors.push(ruleIssue(`/components/${index}/fingerprints/${at}/algorithm`, "consistency",
          "must not repeat an algorithm already asserted for this component", { algorithm }));
      }
      algorithms.add(algorithm);
    });
  });
  const external = components.filter((component) => component.requirement === "external-dependency");
  if (dependencyState === "listed" && external.length === 0) {
    errors.push(ruleIssue("/dependencyState", "consistency", "'listed' requires an external-dependency component"));
  }
  // Only the manifest's own source contradicts its own statement of no dependencies.
  if (dependencyState === "none") {
    components.forEach((component, index) => {
      if (component.requirement === "external-dependency" && component.sourceId === sourceId) {
        errors.push(ruleIssue(`/components/${index}/requirement`, "consistency",
          "contradicts the manifest source's dependencyState 'none'"));
      }
    });
  }
}

const completeResults: Record<"complete-within-scope" | "complete-with-external-dependencies", readonly EntryResult[]> = {
  "complete-within-scope": ["satisfied", "optional", "conditional"],
  "complete-with-external-dependencies": ["satisfied", "optional", "conditional", "external"],
};

function assessmentRules(record: CompletenessAssessmentRecord, errors: ValidationIssue[]) {
  const { entries, outcome } = record;
  uniqueEntryKeys(entries, "entries", errors);
  const results = entries.map(({ result }) => result);
  const has = (...values: EntryResult[]) => results.some((result) => values.includes(result));
  const contradiction = (message: string) => errors.push(ruleIssue("/outcome", "consistency", message, { outcome }));
  switch (outcome) {
    case "complete-within-scope":
    case "complete-with-external-dependencies":
      if (results.length === 0) contradiction("a complete outcome requires assessed entries");
      entries.forEach(({ result }, index) => {
        if (!completeResults[outcome].includes(result)) {
          errors.push(ruleIssue(`/entries/${index}/result`, "consistency", `contradicts outcome '${outcome}'`, { outcome, result }));
        }
      });
      if (outcome === "complete-with-external-dependencies" && !has("external")) {
        contradiction("requires an entry with result 'external'");
      }
      break;
    case "incomplete":
      if (!has("missing", "unavailable", "restricted")) {
        contradiction("requires an entry with result 'missing', 'unavailable' or 'restricted'");
      }
      break;
    case "partially-assessed":
      // A gap may be implicit; only the coverage helper can check omissions.
      if (results.every((result) => result === "not-assessed")) {
        contradiction("requires at least one assessed entry");
      }
      break;
    case "not-assessed":
      if (results.some((result) => result !== "not-assessed")) contradiction("requires every entry to be not-assessed");
      break;
    case "conflicting-declarations":
      if (!has("conflicting")) contradiction("requires an entry with result 'conflicting'");
      break;
    case "insufficient-evidence":
      break;
  }
}

/** Validate one decoded Package Manifest Record. The input is never changed. */
export function validatePackageManifestRecord(value: unknown): ValidationResult<PackageManifestRecord> {
  return check(manifestValidator, value, manifestRules);
}

/** Validate one decoded Completeness Assessment Record. The pinned manifest is not consulted. */
export function validateCompletenessAssessmentRecord(value: unknown): ValidationResult<CompletenessAssessmentRecord> {
  return check(assessmentValidator, value, assessmentRules);
}

export type PackageContractName = "PackageManifestRecord" | "CompletenessAssessmentRecord";

/** Thrown by the package record parsers. */
export class PackageRecordValidationError extends Error {
  override readonly name = "PackageRecordValidationError";

  constructor(
    readonly contract: PackageContractName,
    readonly errors: readonly ValidationIssue[],
  ) {
    super(`${contract}: ${errors.map((error) => `${error.path || "<root>"} [${error.keyword}] ${error.message}`).join("; ")}`);
  }
}

function unwrap<T>(contract: PackageContractName, result: ValidationResult<T>): T {
  if (!result.valid) throw new PackageRecordValidationError(contract, result.errors);
  return result.value;
}

export function parsePackageManifestRecord(value: unknown): PackageManifestRecord {
  return unwrap("PackageManifestRecord", validatePackageManifestRecord(value));
}

export function parseCompletenessAssessmentRecord(value: unknown): CompletenessAssessmentRecord {
  return unwrap("CompletenessAssessmentRecord", validateCompletenessAssessmentRecord(value));
}
