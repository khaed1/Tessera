import { readFileSync } from "node:fs";
import { Ajv2020, type ErrorObject } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import type { ValidationIssue, ValidationResult } from "../index.js";
import type { AssertionStatus, ModelId, ModelVersionId, RevisionId, SourceId } from "./records.js";

export type ReleaseAssertionId = `urn:tessera:release-assertion:${string}`;
export type LineageAssertionId = `urn:tessera:lineage-assertion:${string}`;

export type TimeContext = { sourceId: SourceId } & (
  | { value: null; qualifier: "unknown" }
  | { value: string; qualifier: "exact" | "approximate" | "disputed" | "inferred" }
);

interface AssertionRevision {
  schemaVersion: "1";
  revisionId: RevisionId;
  previousRevisionId?: RevisionId;
  sourceId: SourceId;
  status: AssertionStatus;
  assertedAt: TimeContext;
}

interface ReleaseTargets {
  modelVersionId: ModelVersionId;
  artifactIds: [string, ...string[]];
}

export type ReleaseAssertionRecord = AssertionRevision & {
  recordType: "release-assertion";
  releaseAssertionId: ReleaseAssertionId;
  /** When the release was claimed to occur. */
  eventTime: TimeContext;
  label?: string;
} & Partial<ReleaseTargets> & (Pick<ReleaseTargets, "modelVersionId"> | Pick<ReleaseTargets, "artifactIds">);

export type LineageRelation = "fork" | "continuation" | "fine-tune" | "adapter-of" | "merge-of" | "reimplementation";

export type LineageEndpoint =
  | { kind: "model"; modelId: ModelId }
  | { kind: "model-version"; modelVersionId: ModelVersionId };

type LineageEndpoints<Endpoint extends LineageEndpoint> = { child: Endpoint } & (
  | { relation: Exclude<LineageRelation, "merge-of">; parents: [Endpoint] }
  | { relation: "merge-of"; parents: [Endpoint, Endpoint, ...Endpoint[]] }
);

export type LineageAssertionRecord = AssertionRevision & {
  recordType: "lineage-assertion";
  lineageAssertionId: LineageAssertionId;
} & (
  | LineageEndpoints<Extract<LineageEndpoint, { kind: "model" }>>
  | LineageEndpoints<Extract<LineageEndpoint, { kind: "model-version" }>>
);

const ajv = new Ajv2020({ strict: true, allErrors: true, ownProperties: true });
addFormats.default(ajv, ["date-time"]);

function readSchema(file: string) {
  return JSON.parse(readFileSync(new URL(`../../../schemas/${file}`, import.meta.url), "utf8"));
}

ajv.addSchema(readSchema("artifact-reference.v1.schema.json"));
ajv.addSchema(readSchema("record-common.v1.schema.json"));
const releaseValidator = ajv.compile<ReleaseAssertionRecord>(readSchema("release-assertion-record.v1.schema.json"));
const lineageValidator = ajv.compile<LineageAssertionRecord>(readSchema("lineage-assertion-record.v1.schema.json"));

function schemaIssue(error: ErrorObject): ValidationIssue {
  const { instancePath, schemaPath, keyword, message, params } = error;
  const property: unknown = keyword === "required" ? params.missingProperty
    : keyword === "additionalProperties" ? params.additionalProperty : undefined;
  const suffix = typeof property === "string" ? `/${property.replaceAll("~", "~0").replaceAll("/", "~1")}` : "";
  return { path: instancePath + suffix, instancePath, schemaPath, keyword, message: message ?? "validation failed", params };
}

function consistencyIssue(path: string, message: string): ValidationIssue {
  return { path, instancePath: path, schemaPath: "#/$comment", keyword: "consistency", message, params: {} };
}

function revisionIssues(record: AssertionRevision): ValidationIssue[] {
  return record.previousRevisionId === record.revisionId
    ? [consistencyIssue("/previousRevisionId", "must differ from revisionId")]
    : [];
}

export function validateReleaseAssertionRecord(value: unknown): ValidationResult<ReleaseAssertionRecord> {
  if (!releaseValidator(value)) return { valid: false, errors: (releaseValidator.errors ?? []).map(schemaIssue) };
  const errors = revisionIssues(value);
  return errors.length ? { valid: false, errors } : { valid: true, value, errors: [] };
}

export function validateLineageAssertionRecord(value: unknown): ValidationResult<LineageAssertionRecord> {
  if (!lineageValidator(value)) return { valid: false, errors: (lineageValidator.errors ?? []).map(schemaIssue) };
  const errors = revisionIssues(value);
  const { child, parents } = value;
  const idField = child.kind === "model" ? "modelId" : "modelVersionId";
  const childId = child.kind === "model" ? child.modelId : child.modelVersionId;
  parents.forEach((parent, index) => {
    const parentId = parent.kind === "model" ? parent.modelId : parent.modelVersionId;
    if (parentId === childId) {
      errors.push(consistencyIssue(`/parents/${index}/${idField}`, "must identify an endpoint other than the child"));
    }
  });
  return errors.length ? { valid: false, errors } : { valid: true, value, errors: [] };
}
