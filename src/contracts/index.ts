/**
 * Offline Artifact Reference / Verification Result v1 wire contracts (AC-3).
 * Reference data: canonical-data-contracts-and-domain-interface-specifications.md
 * at https://github.com/khaed1/Tessera/blob/3fd6badd8508c5532fce4f53a2affab834890eda/docs/architecture/canonical-data-contracts-and-domain-interface-specifications.md
 * (sections 3.2-3.4, 4.2, 5.4, 5.6, 5.10 and 5.15).
 *
 * Deliberate differences from that semantic, non-wire-format baseline:
 * - These are local integrity records, not full Artifact Records or the common
 *   domain envelope. Occurrences, manifests, attribution, time, history, rights,
 *   trust, admission and completeness assessments are outside this v1 profile.
 * - JSON Schema 2020-12, schemaVersion "1", closed objects and versioned $ids
 *   define the wire format here. $ids are identifiers, never network endpoints.
 * - artifactId is an opaque nonblank Artifact Record Identity. It is neither
 *   derived from the Content Fingerprint nor merged when bytes are equivalent.
 * - One Content Fingerprint Assertion uses an exact algorithm name and lowercase
 *   hex byte pairs. sha-256 requires 64 hex characters; other nonblank methods
 *   are schema-valid. SHA-256 is provisional, without aliases or fallback.
 * - scope is a nonblank string; whole-file denotes all original bytes, without
 *   normalization. Other scopes are schema-valid. The verifier, not validation,
 *   decides algorithm support and rejects scope mismatches before reading bytes.
 * - The reference requires a known byteLength. Counts are safe nonnegative JS
 *   integers (<= 2^53 - 1). Results retain expected/observed measurements and use
 *   explicit null for unknown values; zero denotes a known empty byte sequence.
 * - VerifyArtifactIntegrity vocabulary maps to match/0, mismatch/1, partial/2
 *   (incomplete), unverifiable/3 (insufficient reference or unsupported method),
 *   invalid/4 (malformed reference, scope mismatch or usage), error/5 (I/O failure).
 *   Conflict between bytes and a reference is mismatch; conflicts among multiple
 *   assertions are outside this single-reference profile. Reason codes preserve
 *   those distinctions; only match has exit code zero.
 * - toolId is the literal TOOL_ID from ../version.js, also pinned in the result
 *   schema. Tests detect drift. No record asserts trust, rights or completeness.
 *
 * Validation is structural, not verification: it neither reads artifact bytes
 * nor proves that expected and observed values are equal. Both schemas are read
 * relative to this module at runtime, in src/ or dist/, independent of cwd.
 * validate* returns a discriminated result; parse* throws ContractValidationError
 * on failure (it accepts a decoded JSON value, not JSON text). No input is changed.
 */
import { readFileSync } from "node:fs";
import { Ajv2020, type ErrorObject, type ValidateFunction } from "ajv/dist/2020.js";
import { TOOL_ID } from "../version.js";

export const SCHEMA_VERSION = "1" as const;
export const SUPPORTED_SCOPE = "whole-file" as const;
export const SUPPORTED_ALGORITHM = "sha-256" as const;

export interface ContentFingerprint {
  algorithm: string;
  /** Lowercase hex byte pairs; exactly 64 characters for sha-256. */
  digest: string;
}

export interface ArtifactReference {
  schemaVersion: typeof SCHEMA_VERSION;
  artifactId: string;
  scope: string;
  fingerprint: ContentFingerprint;
  /** Nonnegative safe integer. */
  byteLength: number;
}

export interface Measurement {
  digest: string | null;
  byteLength: number | null;
}

export interface KnownMeasurement extends Measurement {
  digest: string;
  byteLength: number;
}

export const EXIT_CODES = Object.freeze({
  match: 0,
  mismatch: 1,
  partial: 2,
  unverifiable: 3,
  invalid: 4,
  error: 5,
} as const);

export type VerificationOutcome = keyof typeof EXIT_CODES;
export type VerificationExitCode = (typeof EXIT_CODES)[VerificationOutcome];

interface ResultContext {
  schemaVersion: typeof SCHEMA_VERSION;
  artifactId: string | null;
  /** Reference scope, preserved even when rejected. */
  scope: string | null;
  /** Reference algorithm, preserved even when unsupported. */
  algorithm: string | null;
  expected: Measurement;
  observed: Measurement;
  toolId: typeof TOOL_ID;
}

interface AssessedContext extends ResultContext {
  artifactId: string;
  scope: string;
  algorithm: string;
  expected: KnownMeasurement;
  observed: Measurement & { byteLength: number };
}

export type VerificationResult =
  | (AssessedContext & { outcome: "match"; reasonCode: "bytes-match"; exitCode: 0; observed: KnownMeasurement })
  | (AssessedContext & { outcome: "mismatch"; reasonCode: "digest-mismatch"; exitCode: 1; observed: KnownMeasurement })
  | (AssessedContext & { outcome: "mismatch"; reasonCode: "length-exceeded"; exitCode: 1 })
  | (AssessedContext & { outcome: "partial"; reasonCode: "truncated"; exitCode: 2 })
  | (ResultContext & { outcome: "unverifiable"; reasonCode: "missing-reference" | "unsupported-algorithm"; exitCode: 3 })
  | (ResultContext & { outcome: "invalid"; reasonCode: "malformed-reference" | "scope-mismatch" | "bad-usage"; exitCode: 4 })
  | (ResultContext & { outcome: "error"; reasonCode: "io-error"; exitCode: 5 });

export type VerificationReasonCode = VerificationResult["reasonCode"];
export type ContractName = "ArtifactReference" | "VerificationResult";

export interface ValidationIssue {
  /** JSON Pointer to the offending/missing property; "" denotes the root. */
  readonly path: string;
  /** Ajv's original JSON Pointer to the containing instance. */
  readonly instancePath: string;
  readonly schemaPath: string;
  /** Named JSON Schema failure, e.g. required, type or additionalProperties. */
  readonly keyword: string;
  readonly message: string;
  readonly params: Readonly<Record<string, unknown>>;
}

export type ValidationResult<T> =
  | { readonly valid: true; readonly value: T; readonly errors: readonly [] }
  | { readonly valid: false; readonly errors: readonly ValidationIssue[] };

export class ContractValidationError extends Error {
  override readonly name = "ContractValidationError";

  constructor(
    readonly contract: ContractName,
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

function loadValidator<T>(file: string): ValidateFunction<T> {
  const schema = JSON.parse(readFileSync(new URL(`../../schemas/${file}`, import.meta.url), "utf8"));
  return ajv.compile<T>(schema);
}

const referenceValidator = loadValidator<ArtifactReference>("artifact-reference.v1.schema.json");
const resultValidator = loadValidator<VerificationResult>("verification-result.v1.schema.json");

function issue(error: ErrorObject): ValidationIssue {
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

function validate<T>(validator: ValidateFunction<T>, value: unknown): ValidationResult<T> {
  if (validator(value)) return { valid: true, value, errors: [] };
  return { valid: false, errors: (validator.errors ?? []).map(issue) };
}

export function validateArtifactReference(value: unknown): ValidationResult<ArtifactReference> {
  return validate(referenceValidator, value);
}

export function validateVerificationResult(value: unknown): ValidationResult<VerificationResult> {
  return validate(resultValidator, value);
}

export function parseArtifactReference(value: unknown): ArtifactReference {
  const result = validateArtifactReference(value);
  if (!result.valid) throw new ContractValidationError("ArtifactReference", result.errors);
  return result.value;
}

export function parseVerificationResult(value: unknown): VerificationResult {
  const result = validateVerificationResult(value);
  if (!result.valid) throw new ContractValidationError("VerificationResult", result.errors);
  return result.value;
}
