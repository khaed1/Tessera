/**
 * Shared internal intake request, claim and replay helpers (Job 5, target
 * "identity"). Every caller that runs or releases an intake -- today
 * persistence/operations.ts, later the child/session/publish/release
 * components -- builds its canonical bounded request and its authorization
 * through this module, so a claim, a ledger operation and its replay all
 * bind to, and refuse any change of, the same action, actor, capability and
 * request fields.
 *
 * Internal port: never imported by persistence/index.ts or exposed publicly.
 * Holds no I/O: it never touches a store, a child process or the clock on
 * its own. Every instant it needs is the caller's own trusted UTC `at`,
 * taken inside the write transaction (including retries); this module never
 * calls `Date.now()` or `new Date()` itself.
 */
import {
  ACTOR_ID_PATTERN, CAPABILITY_ACTIONS, CAPABILITY_ID_PATTERN, ISO_INSTANT_PATTERN, PersistenceError,
  type ActorId, type Authorizer, type CapabilityId, type LedgerEntry, type OperationReceipt, type StoreReader,
} from "../persistence/contracts.js";
import { canonicalize, sha256Hex } from "../persistence/jcs.js";

/** The two capability actions Job 5 defines. Neither is implied by any records.* or archive.* grant. */
export const INTAKE_ACTIONS = Object.freeze(["intake.run", "intake.release"] as const);
export type IntakeAction = typeof INTAKE_ACTIONS[number];

export function isIntakeAction(value: unknown): value is IntakeAction {
  return (INTAKE_ACTIONS as readonly unknown[]).includes(value);
}

/** The shape of a Job 3 operation reference: bounds every token-safe field below. */
export const SCANNER_VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const SEAL_ID_PATTERN = SCANNER_VERSION_PATTERN;
/** Lowercase hex SHA-256 of the policy that governed the intake. */
export const POLICY_DIGEST_PATTERN = /^[0-9a-f]{64}$/;
/** UTF-8 bytes of a path; PATH_MAX on the platforms intake runs on. */
export const INTAKE_PATH_BYTES_MAX = 4096;

function invalid(message: string): never {
  throw new PersistenceError("invalid-request", message);
}

function reused(message = "Reference belongs to a different request"): PersistenceError {
  return new PersistenceError("operation-ref-reused", message);
}

function denied(message = "Intake identity denied"): PersistenceError {
  return new PersistenceError("denied", message);
}

/** A path as intake observed it: any well-formed string without U+0000, bounded in bytes. */
function pathOf(value: unknown): string {
  if (typeof value !== "string" || value === "" || /[\0\p{Surrogate}]/u.test(value)) invalid("Invalid intake path");
  if (Buffer.byteLength(value, "utf8") > INTAKE_PATH_BYTES_MAX) invalid("Intake path too long");
  return value;
}

function tokenOf(value: unknown, pattern: RegExp, what: string): string {
  if (typeof value !== "string" || !pattern.test(value)) invalid(`Invalid ${what}`);
  return value;
}

function instantOf(value: unknown, what: string): string {
  if (typeof value !== "string" || !ISO_INSTANT_PATTERN.test(value)
    || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) {
    invalid(`Invalid ${what}`);
  }
  return value as string;
}

/** Deterministic, lossless encoding of a non-negative byte count: a canonical decimal string. Never a JSON number. */
function bytesOf(value: bigint | undefined): string | null {
  if (value === undefined) return null;
  if (typeof value !== "bigint" || value < 0n) invalid("Invalid intake byte count");
  return value.toString(10);
}

/** On or after this instant, a sealed Finding may be released under `sealId`. Absent for a run with nothing to seal. */
export interface IntakeEmbargo {
  readonly sealId: string;
  readonly releaseAt: string;
}

/** What one call to run or release an intake asks for. Caller-supplied; never trusted until canonicalized. */
export interface IntakeRequestInput {
  readonly path: string;
  readonly embargo?: IntakeEmbargo | null;
  readonly scannerVersion: string;
  readonly policyDigest: string;
  /** Total bytes the request is bound to, when known at claim time. Encoded as a decimal string, never a bigint, once canonical. */
  readonly totalBytes?: bigint;
}

/**
 * The bounded request every claim, ledger operation and replay binds to: one
 * action, one actor, one capability and the token-safe, size-capped fields
 * above. Plain data, frozen, with a fixed key order; safe to canonicalize.
 */
export interface CanonicalIntakeRequest {
  readonly action: IntakeAction;
  readonly actorId: ActorId;
  readonly capabilityId: CapabilityId;
  readonly path: string;
  readonly embargo: { readonly sealId: string; readonly releaseAt: string } | null;
  readonly scannerVersion: string;
  readonly policyDigest: string;
  readonly totalBytes: string | null;
}

const REQUEST_INPUT_FIELDS = Object.freeze(["path", "embargo", "scannerVersion", "policyDigest", "totalBytes"]);
const EMBARGO_FIELDS = Object.freeze(["sealId", "releaseAt"]);

function fieldsOf(value: unknown, names: readonly string[], what: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) invalid(`Expected ${what}`);
  const copy: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(value)) {
    if (!names.includes(key)) invalid(`Unexpected ${what} field`);
    copy[key] = (value as Record<string, unknown>)[key];
  }
  return copy;
}

function embargoOf(value: IntakeEmbargo | null | undefined): { sealId: string; releaseAt: string } | null {
  if (value === undefined || value === null) return null;
  const given = fieldsOf(value, EMBARGO_FIELDS, "intake embargo");
  return {
    sealId: tokenOf(given.sealId, SEAL_ID_PATTERN, "embargo seal id"),
    releaseAt: instantOf(given.releaseAt, "embargo release time"),
  };
}

/**
 * Binds one action and identity (already authorized) to a validated,
 * canonical copy of `input`. Never trusts the caller's object identity or
 * property order: every field is re-read and re-validated here. Two inputs
 * that mean the same request always canonicalize identically; any
 * difference -- including an embargo added, removed or changed -- changes
 * the digest `intakeRequestDigest` computes from the result.
 */
export function canonicalIntakeRequest(
  action: IntakeAction, identity: { readonly actorId: unknown; readonly capabilityId: unknown }, input: IntakeRequestInput,
): CanonicalIntakeRequest {
  if (!isIntakeAction(action)) invalid("Invalid intake action");
  const actorId = identity.actorId;
  const capabilityId = identity.capabilityId;
  if (typeof actorId !== "string" || !ACTOR_ID_PATTERN.test(actorId)) invalid("Invalid intake actor");
  if (typeof capabilityId !== "string" || !CAPABILITY_ID_PATTERN.test(capabilityId)) invalid("Invalid intake capability");
  const given = fieldsOf(input, REQUEST_INPUT_FIELDS, "an intake request");
  return Object.freeze({
    action, actorId, capabilityId,
    path: pathOf(given.path),
    embargo: embargoOf(given.embargo as IntakeEmbargo | null | undefined),
    scannerVersion: tokenOf(given.scannerVersion, SCANNER_VERSION_PATTERN, "scanner version"),
    policyDigest: tokenOf(given.policyDigest, POLICY_DIGEST_PATTERN, "policy digest"),
    totalBytes: bytesOf(given.totalBytes as bigint | undefined),
  });
}

/**
 * sha256 of the canonical bounded request. Every claim, applied operation
 * and replay binds to this digest: changing the action, actor, capability,
 * path, embargo or either token changes it, and `operation-ref-reused`
 * follows wherever the digest no longer matches what a reference was first
 * claimed or committed for.
 */
export function intakeRequestDigest(request: CanonicalIntakeRequest): string {
  return sha256Hex(canonicalize(request));
}

/** What a successful authorization decision names. Opaque beyond pattern-validity; never a secret. */
export interface IntakeIdentity {
  readonly actorId: ActorId;
  readonly capabilityId: CapabilityId;
}

/**
 * Authorizes exactly one intake action with empty targets at `at`, requiring
 * both that the capability component has registered the action by name (no
 * action exists before its owner registers it) and that `authorizer` grants
 * it to this actor and capability. No records.* or archive.* grant is ever
 * substituted for a missing or unregistered intake action, and this is the
 * only path either intake action is authorized through -- required before
 * work starts and, with a fresh `at`, again on every replay or status check.
 */
export function authorizeIntakeAction(
  authorizer: Authorizer, actor: unknown, capability: unknown, action: IntakeAction, at: string,
): IntakeIdentity {
  if (!isIntakeAction(action)) throw denied("Intake action denied");
  if (!CAPABILITY_ACTIONS.some(name => name === action)) throw denied("Intake action denied");
  const decision = authorizer.authorize({ actor, capability, action, targets: [], at });
  if (!decision.allowed) throw denied("Intake identity denied");
  return { actorId: decision.actorId, capabilityId: decision.capabilityId };
}

/**
 * Looks up `operationRef` on one read snapshot and verifies it, but only
 * after a fresh `authorizeIntakeAction` grants `action` to the caller's
 * actor and capability at `at`. Returns null when nothing is recorded yet,
 * so the caller may safely start work. Throws `operation-ref-reused` when a
 * recorded entry belongs to a different request or identity than `digest`
 * and the authorized identity name -- the same check a lost COMMIT reply
 * must pass before its receipt is trusted. `verify` is the caller's
 * `verifyOperationReceipt`-shaped check on the same snapshot; this module
 * never reads store rows itself.
 */
export async function authorizedIntakeReplay(
  reader: StoreReader, authorizer: Authorizer, actor: unknown, capability: unknown, action: IntakeAction, at: string,
  operationRef: string, digest: string, verify: (reader: StoreReader, entry: LedgerEntry) => Promise<OperationReceipt>,
  // Private intake requests and public records.create requests have different digests.
  claimFor?: (reader: StoreReader, ref: string) => Promise<{
    requestDigest: string; settledAt: string | null; receiptDigest?: string;
  } | null>,
): Promise<OperationReceipt | null> {
  const identity = authorizeIntakeAction(authorizer, actor, capability, action, at);
  const entry = await reader.operation(operationRef);
  const claim = await claimFor?.(reader, operationRef);
  if (claim && claim.requestDigest !== digest) throw reused();
  if (entry === null) {
    if (claim?.settledAt) throw new PersistenceError("incomplete", "Missing intake receipt");
    return null;
  }
  if (entry.actorId !== identity.actorId || entry.capabilityId !== identity.capabilityId) throw reused();
  if (!claimFor) {
    if (entry.requestDigest !== digest) throw reused();
    return verify(reader, entry);
  }
  if (!claim) throw reused();
  if (!claim.settledAt || !claim.receiptDigest) throw new PersistenceError("incomplete", "Unsettled intake receipt");
  const receipt = await verify(reader, entry);
  if (sha256Hex(canonicalize(receipt)) !== claim.receiptDigest) {
    throw new PersistenceError("incomplete", "Intake receipt does not match");
  }
  return receipt;
}
