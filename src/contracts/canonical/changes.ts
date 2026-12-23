/**
 * Append-preserving Change Record v1. This standalone validator deliberately
 * does not choose a preferred claim or infer falsity from a dispute.
 */
import { readFileSync } from "node:fs";
import { Ajv2020, type ErrorObject } from "ajv/dist/2020.js";
import type { ValidationIssue, ValidationResult } from "../index.js";

export const CHANGE_SCHEMA_VERSION = "1" as const;

export type ChangeId = `urn:tessera:change:${string}`;
export type RevisionId = `urn:tessera:revision:${string}`;
export type SourceId = `urn:tessera:source:${string}`;
export type ChangeAction =
  | "correction" | "clarification" | "reassessment" | "withdrawal" | "supersession" | "dispute";
export type Disclosure = "public" | "restricted" | "confidential" | "personal-sensitive" | "mixed" | "unknown";
export type AssertedAtQualifier = "exact" | "approximate" | "disputed" | "inferred" | "unknown";
export type ChangeScope = "whole-record" | readonly [string, ...string[]];

export type AssertedAt = {
  /** Source for this time assertion; it may differ from the change's issuer. */
  sourceId: SourceId;
} & (
  | { qualifier: "unknown"; value: null }
  | { qualifier: Exclude<AssertedAtQualifier, "unknown">; value: string }
);

interface ChangeRecordBase {
  schemaVersion: typeof CHANGE_SCHEMA_VERSION;
  recordType: "change";
  /** Stable identity for this independently attributable change assertion. */
  readonly changeId: ChangeId;
  /** Identity of this immutable record content; Change Records have no predecessor field. */
  readonly revisionId: RevisionId;
  /** Exact immutable revision challenged, corrected, or otherwise addressed. */
  targetRevisionId: RevisionId;
  scope: ChangeScope;
  /** Source issuing this change assertion. */
  sourceId: SourceId;
  assertedAt: AssertedAt;
  disclosure: Disclosure;
  /** Exact immutable revisions offered as evidence, without an implied truth decision. */
  evidenceRevisionIds?: readonly [RevisionId, ...RevisionId[]];
  /** Support can be honestly incomplete without suppressing the change. */
  supportStatus?: "pending" | "insufficient-support";
}

export type ChangeRecord = ChangeRecordBase & (
  | { action: "supersession"; reason: string; replacementRevisionId: RevisionId; purpose: string }
  | { action: "correction" | "clarification" | "reassessment"; reason: string; replacementRevisionId?: RevisionId; purpose?: never }
  | { action: "withdrawal"; reason: string; replacementRevisionId?: never; purpose?: never }
  | { action: "dispute"; reason?: string; replacementRevisionId?: never; purpose?: never }
);

/** Check whether a non-root JSON Pointer exists in an already resolved revision. */
export function hasChangePointer(target: unknown, pointer: string): boolean {
  if (!pointer.startsWith("/")) return false;

  let current = target;
  for (const encoded of pointer.slice(1).split("/")) {
    if (/~(?![01])/.test(encoded) || current === null || typeof current !== "object") return false;
    const token = encoded.replaceAll("~1", "/").replaceAll("~0", "~");
    if (Array.isArray(current) && (!/^(?:0|[1-9][0-9]*)(?![\s\S])/.test(token) || Number(token) >= current.length)) {
      return false;
    }
    const property = Object.getOwnPropertyDescriptor(current, token);
    if (!property?.enumerable || !Object.hasOwn(property, "value")) return false;
    current = property.value;
  }
  return true;
}

const schema = JSON.parse(readFileSync(new URL("../../../schemas/change-record.v1.schema.json", import.meta.url), "utf8"));
const validateSchema = new Ajv2020({
  strict: true,
  allErrors: true,
  ownProperties: true,
  coerceTypes: false,
  useDefaults: false,
  removeAdditional: false,
}).compile<ChangeRecord>(schema);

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

function ruleIssue(path: string, message: string): ValidationIssue {
  return { path, instancePath: path, schemaPath: "#/$comment", keyword: "consistency", message, params: {} };
}

/**
 * Validate one decoded Change Record without mutating it or resolving its
 * references. A dispute remains only an attributed challenge, never proof that
 * its target is false.
 */
export function validateChangeRecord(value: unknown): ValidationResult<ChangeRecord> {
  if (!validateSchema(value)) return { valid: false, errors: (validateSchema.errors ?? []).map(schemaIssue) };
  const errors: ValidationIssue[] = [];
  if (value.targetRevisionId === value.revisionId) {
    errors.push(ruleIssue("/targetRevisionId", "must identify another revision, not this Change Record"));
  }
  if (value.replacementRevisionId === value.revisionId) {
    errors.push(ruleIssue("/replacementRevisionId", "must identify another revision, not this Change Record"));
  }
  if (value.replacementRevisionId === value.targetRevisionId) {
    errors.push(ruleIssue("/replacementRevisionId", "must differ from targetRevisionId"));
  }
  return errors.length ? { valid: false, errors } : { valid: true, value, errors: [] };
}
