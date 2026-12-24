import { readFileSync } from "node:fs";
import { Ajv2020, type ErrorObject } from "ajv/dist/2020.js";
import type { ValidationIssue, ValidationResult } from "../index.js";

export const STATUS_SCHEMA_VERSION = "1" as const;

// Logical data model §6.1 (assessment outcomes), using baseline §13.5 spelling.
export const INTAKE_DISPOSITIONS = Object.freeze([
  "accepted-for-review", "needs-information", "rejected-at-intake", "withdrawn-closed",
] as const);
export type IntakeDisposition = typeof INTAKE_DISPOSITIONS[number];

export const ARCHIVE_CLASSES = Object.freeze(["core", "historical-registry"] as const);
export type ArchiveClass = typeof ARCHIVE_CLASSES[number];

// One copy observation, without ordering, freshness inference or an integrity verdict.
export const CUSTODY_STATES = Object.freeze([
  "declared", "observed", "integrity-checked", "recently-retrievable",
] as const);
export type CustodyState = typeof CUSTODY_STATES[number];

interface Dimensions {
  intakeDisposition: IntakeDisposition;
  archiveClass: ArchiveClass;
  custodyState: CustodyState;
}

/** Supply at least one independent dimension. Omission makes no assertion. */
export type Status = { schemaVersion: typeof STATUS_SCHEMA_VERSION } & Partial<Dimensions> & (
  Pick<Dimensions, "intakeDisposition"> | Pick<Dimensions, "archiveClass"> | Pick<Dimensions, "custodyState">
);

const schema = JSON.parse(readFileSync(new URL("../../../schemas/status.v1.schema.json", import.meta.url), "utf8"));
const validate = new Ajv2020({ strict: true, allErrors: true, ownProperties: true }).compile<Status>(schema);

function issue(error: ErrorObject): ValidationIssue {
  const property: unknown = error.keyword === "required" ? error.params.missingProperty
    : error.keyword === "additionalProperties" ? error.params.additionalProperty : undefined;
  const suffix = typeof property === "string" ? "/" + property.replaceAll("~", "~0").replaceAll("/", "~1") : "";
  return {
    path: error.instancePath + suffix,
    instancePath: error.instancePath,
    schemaPath: error.schemaPath,
    keyword: error.keyword,
    message: error.message ?? "validation failed",
    params: structuredClone(error.params),
  };
}

export function validateStatus(value: unknown): ValidationResult<Status> {
  if (validate(value)) return { valid: true, value, errors: [] };
  return { valid: false, errors: (validate.errors ?? []).map(issue) };
}
