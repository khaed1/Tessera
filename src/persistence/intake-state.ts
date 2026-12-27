/**
 * Private transactional state of intake: claims, per-file progress, resume
 * checkpoints, ownership leases and sealed (embargoed) Finding payloads.
 *
 * None of it is a record. It is kept beside the public store, in the same
 * transaction as the caller's other writes, and is reachable only through the
 * functions below, which take the live handle a store passes to `read` or
 * `transact`. A store binds each handle to its own backend; the binding ends
 * with the transaction. Nothing here appears in counts, discovery, history
 * events, ledger rows or archives, and this module is not re-exported by
 * index.ts.
 *
 * Sealed payloads are write-only until due: there is no read or list function,
 * only `sealIntakeFinding` and `consumeDueIntakeFindings`, and both need a
 * writer transaction. Errors never carry stored content.
 *
 * Leases (ownership of a long-running claim) are reached as `claimIntake.lease`,
 * not as separate exports, so the module's export surface stays as it was. See
 * the "Leases" section for the calls a facade must make and await.
 */
import type { FindingRecord } from "../contracts/canonical/index.js";
import { ISO_INSTANT_PATTERN, OPERATION_REF_PATTERN, PersistenceError, type JsonValue } from "./contracts.js";
import { canonicalize, sha256Hex } from "./jcs.js";

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

/**
 * Fixed bounds of the private state. They cap what one operation can pin in the
 * store regardless of the package: rows per claim, bytes per row, and how many
 * sealed payloads one transaction may take out.
 */
export const INTAKE_STATE_LIMITS = Object.freeze({
  /** Progress rows, and separately checkpoint rows, per claim. Independent of public pagination. */
  maxFilesPerClaim: 100_000,
  /** UTF-8 bytes of a file path; PATH_MAX on the platforms intake runs on. */
  maxPathBytes: 4096,
  /** Canonical JSON bytes of one checkpoint result. */
  maxCheckpointResultBytes: 65_536,
  /** Canonical JSON bytes of one sealed payload. */
  maxSealedPayloadBytes: 1_048_576,
  /** Sealed payloads one consume call may return; also the upper bound of its `limit`. */
  maxConsume: 1000,
  /** Sealed payloads a consume call returns when `limit` is not given. */
  defaultConsume: 100,
} as const);

/** Seal ids, scanner versions and progress states share the shape of an operation reference. */
export const INTAKE_TOKEN_PATTERN = OPERATION_REF_PATTERN;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;

// ---------------------------------------------------------------------------
// Values
// ---------------------------------------------------------------------------

export interface IntakeClaim {
  readonly operationRef: string;
  /** Digest of the request the reference was first claimed for. */
  readonly requestDigest: string;
  readonly claimedAt: string;
  /** Set once by settleIntake; a settled claim holds no progress, checkpoints or lease. */
  readonly settledAt: string | null;
  /** Absent on open claims and legacy settlements. Never inferred from requestDigest. */
  readonly receiptDigest?: string;
}

export interface IntakeFileProgress {
  readonly path: string;
  /** Caller-defined token, for example "hashing" or "scanned". */
  readonly state: string;
  readonly bytesDone: number;
  readonly bytesTotal: number;
  readonly at: string;
}

export interface IntakeCheckpoint {
  readonly path: string;
  /** SHA-256 of the file content the result was computed from. */
  readonly sha256: string;
  readonly size: number;
  readonly scannerVersion: string;
  /** Digest identifying the policy the result was computed under. */
  readonly policyDigest: string;
  /** Opaque to the store. */
  readonly result: JsonValue;
  readonly at: string;
}

export interface SealedIntakeFinding {
  readonly sealId: string;
  readonly operationRef: string;
  /** Opaque to the store. */
  readonly payload: JsonValue;
  readonly sealedAt: string;
  readonly releaseAt: string;
}

// ---------------------------------------------------------------------------
// Backend port, implemented by each store
// ---------------------------------------------------------------------------

export type IntakeFileKind = "progress" | "checkpoint";

/** Row access inside one transaction. Texts are canonical JSON written by this module. */
export interface IntakeRows {
  claim(operationRef: string): Promise<string | null>;
  putClaim(operationRef: string, requestDigest: string, text: string): Promise<void>;
  file(kind: IntakeFileKind, operationRef: string, pathKey: string): Promise<string | null>;
  putFile(kind: IntakeFileKind, operationRef: string, pathKey: string, text: string): Promise<void>;
  countFiles(kind: IntakeFileKind, operationRef: string): Promise<number>;
  /** Ordered by pathKey. */
  listFiles(kind: IntakeFileKind, operationRef: string, limit: number): Promise<string[]>;
  clearFiles(operationRef: string): Promise<void>;
  /** The content digest of a seal, sealed or already consumed. Never its payload. */
  sealDigest(sealId: string): Promise<string | null>;
  putSeal(sealId: string, releaseMs: number, digest: string, text: string): Promise<void>;
  /**
   * Removes and returns the payload texts of seals with releaseMs <= nowMs, ordered by
   * (releaseMs, sealId), at most `limit`, only `sealId` when given. The digest stays.
   */
  takeDue(nowMs: number, limit: number, sealId: string | null): Promise<string[]>;
}

export interface IntakeBackend {
  /** False on a read snapshot: nothing can be changed and seals cannot be reached. */
  readonly writable: boolean;
  /** Runs fn inside the handle's transaction; throws once that transaction has ended. */
  exec<T>(fn: (rows: IntakeRows) => Promise<T>): Promise<T>;
}

interface Binding {
  readonly backend: IntakeBackend;
  /** Calls made on one handle at the same time run one after another. */
  tail: Promise<unknown>;
}

const bindings = new WeakMap<object, Binding>();

/** Called by a store for every handle it creates. Returns the handle. */
export function bindIntakeState<H extends object>(handle: H, backend: IntakeBackend): H {
  bindings.set(handle, { backend, tail: Promise.resolve() });
  return handle;
}

/**
 * Resolves when every helper call made on the handle so far has finished, whether or
 * not its caller waited for it. A store awaits this before it commits, so a helper is
 * never cut in half by the end of its transaction. Never rejects.
 */
export async function intakeCallsSettled(handle: object): Promise<void> {
  const bound = bindings.get(handle);
  if (bound === undefined) return;
  let tail: Promise<unknown>;
  do {
    tail = bound.tail;
    await tail;
  } while (tail !== bound.tail);
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

const invalid = (message: string): PersistenceError => new PersistenceError("invalid-request", message);
const conflict = (message: string): PersistenceError => new PersistenceError("operation-ref-reused", message);
const integrity = (message: string): PersistenceError => new PersistenceError("integrity", message);
const overLimit = (limit: keyof typeof INTAKE_STATE_LIMITS): PersistenceError => new PersistenceError(
  "limit-exceeded", "Intake state limit exceeded", { limit, max: INTAKE_STATE_LIMITS[limit] });

function fields(input: unknown, names: readonly string[]): Record<string, unknown> {
  if (input === null || typeof input !== "object" || Array.isArray(input)) throw invalid("Expected an intake state request");
  const copy: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(input)) {
    if (!names.includes(key)) throw invalid("Unexpected intake state field");
    copy[key] = Object.getOwnPropertyDescriptor(input, key)?.value;
  }
  return copy;
}

function token(value: unknown, what: string): string {
  if (typeof value !== "string" || !INTAKE_TOKEN_PATTERN.test(value)) throw invalid(`Invalid ${what}`);
  return value;
}

function digestOf(value: unknown, what: string): string {
  if (typeof value !== "string" || !DIGEST_PATTERN.test(value)) throw invalid(`Invalid ${what}`);
  return value;
}

/** Milliseconds of a canonical UTC instant, the only form of time the store keeps. */
function instant(value: unknown, what: string): number {
  if (typeof value !== "string" || !ISO_INSTANT_PATTERN.test(value)) throw invalid(`Invalid ${what}`);
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || new Date(ms).toISOString() !== value) throw invalid(`Invalid ${what}`);
  return ms;
}

function size(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw invalid(`Invalid ${what}`);
  return value;
}

/** A path as intake observed it: any well-formed string without U+0000, bounded in bytes. */
function pathOf(value: unknown): string {
  if (typeof value !== "string" || value === "" || /[\0\p{Surrogate}]/u.test(value)) throw invalid("Invalid file path");
  if (value.length > INTAKE_STATE_LIMITS.maxPathBytes
    || Buffer.byteLength(value, "utf8") > INTAKE_STATE_LIMITS.maxPathBytes) throw overLimit("maxPathBytes");
  return value;
}

/** Canonical text of an opaque value, bounded. The caller's object is not kept. */
function opaque(value: unknown, limit: "maxCheckpointResultBytes" | "maxSealedPayloadBytes", what: string): JsonValue {
  let text: string;
  try {
    text = canonicalize(value);
  } catch {
    throw invalid(`${what} must be JSON`);
  }
  if (text.length > INTAKE_STATE_LIMITS[limit] || Buffer.byteLength(text, "utf8") > INTAKE_STATE_LIMITS[limit]) {
    throw overLimit(limit);
  }
  return JSON.parse(text) as JsonValue;
}

const pathKey = (path: string): string => sha256Hex(path);

function parse<T>(text: string): T {
  try {
    const value: unknown = JSON.parse(text);
    if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error();
    return value as T;
  } catch {
    throw integrity("stored intake state is not readable");
  }
}

function binding(tx: unknown): Binding {
  const found = typeof tx === "object" && tx !== null ? bindings.get(tx) : undefined;
  if (found === undefined) throw new PersistenceError("unavailable", "intake state needs a live store handle");
  return found;
}

/** Runs one whole helper as a unit on its handle. */
function on<T>(tx: unknown, write: boolean, fn: (rows: IntakeRows) => Promise<T>): Promise<T> {
  const bound = binding(tx);
  if (write && !bound.backend.writable) throw invalid("intake state can only be changed or unsealed in a writer transaction");
  const result = bound.tail.then(() => bound.backend.exec(fn));
  bound.tail = result.catch(() => undefined);
  return result;
}

/** The claim a write belongs to: present, for the same request, not settled, and authorized by the current fence when leased. */
async function activeClaim(
  rows: IntakeRows, operationRef: string, requestDigest: string, nowMs: number, holder: Holder | null,
): Promise<StoredClaim> {
  const text = await rows.claim(operationRef);
  if (text === null) throw invalid("The operation reference has not been claimed");
  const claim = parse<StoredClaim>(text);
  if (claim.requestDigest !== requestDigest) throw conflict("Reference belongs to a different request");
  if (claim.settledAt !== null) throw invalid("The claim is settled");
  guardLease(claim, nowMs, holder);
  return claim;
}

/** Once fenced, even a lapsed or relinquished claim needs a fresh grant. */
function guardLease(stored: StoredClaim, nowMs: number, holder: Holder | null): void {
  if (holder !== null) {
    heldBy(stored, holder.owner, holder.fence, nowMs);
    return;
  }
  if (stored.fence !== undefined || stored.lease != null) throw conflict("The claim requires a leased writer");
  checkClock(stored, nowMs);
}

async function observe(rows: IntakeRows, stored: StoredClaim, ms: number): Promise<void> {
  const seenAt = iso(ms);
  if (seenAt !== (stored.seenAt ?? stored.claimedAt)) {
    await rows.putClaim(stored.operationRef, stored.requestDigest, canonicalize({ ...stored, seenAt }));
  }
}

// ---------------------------------------------------------------------------
// Stored rows
// ---------------------------------------------------------------------------

/**
 * The claim row as stored. The lease fields are an extension of the original row: a
 * row written before leases existed reads as no lease and no fencing token.
 */
interface StoredClaim extends IntakeClaim {
  /** Highest fencing token issued for the claim. A new grant takes the next one; tokens are never reused. */
  readonly fence?: number;
  /** First grant across all owners, retained on relinquish and takeover. */
  readonly startedAt?: string;
  readonly settledOwner?: string;
  /** Null or absent when no lease is held. Owner and fence are never part of a claim view; a grant returns them to its own holder only. */
  readonly lease?: StoredLease | null;
  /** The latest time a claim write recorded. Earlier times are refused. */
  readonly seenAt?: string;
}

interface StoredLease {
  readonly owner: string;
  readonly fence: number;
  readonly acquiredAt: string;
  readonly renewedAt: string;
  readonly expiresAt: string;
}

/** Preserve the legacy shape unless a receipt was pinned. */
const claimView = (stored: StoredClaim): IntakeClaim => ({
  operationRef: stored.operationRef,
  requestDigest: stored.requestDigest,
  claimedAt: stored.claimedAt,
  settledAt: stored.settledAt,
  ...(stored.receiptDigest === undefined ? {} : { receiptDigest: stored.receiptDigest }),
});

// ---------------------------------------------------------------------------
// Claims
// ---------------------------------------------------------------------------

/**
 * Claims an operation reference for one request digest. The first transaction to
 * commit gets "claimed"; the same digest afterwards gets "existing" with the stored
 * claim, and a different digest is refused with "operation-ref-reused".
 */
export async function claimIntake(
  tx: object, input: { readonly operationRef: string; readonly requestDigest: string; readonly at: string },
): Promise<{ readonly outcome: "claimed" | "existing"; readonly claim: IntakeClaim }> {
  const given = fields(input, ["operationRef", "requestDigest", "at"]);
  const operationRef = token(given.operationRef, "operation reference");
  const requestDigest = digestOf(given.requestDigest, "request digest");
  instant(given.at, "claim time");
  const claimedAt = given.at as string;
  return on(tx, true, async (rows) => {
    const text = await rows.claim(operationRef);
    if (text !== null) {
      const claim = parse<StoredClaim>(text);
      if (claim.requestDigest !== requestDigest) throw conflict("Reference belongs to a different request");
      return { outcome: "existing" as const, claim: claimView(claim) };
    }
    const claim: IntakeClaim = { operationRef, requestDigest, claimedAt, settledAt: null };
    await rows.putClaim(operationRef, requestDigest, canonicalize(claim));
    return { outcome: "claimed" as const, claim };
  });
}

/** The stored claim of a reference, or null. Works on a read snapshot. */
export async function intakeClaim(tx: object, operationRef: string): Promise<IntakeClaim | null> {
  const ref = token(operationRef, "operation reference");
  return on(tx, false, async (rows) => {
    const text = await rows.claim(ref);
    return text === null ? null : claimView(parse<StoredClaim>(text));
  });
}

/**
 * Marks a claim finished and deletes its progress and checkpoints. The claim row
 * stays, so the reference cannot be claimed for another request. Idempotent.
 */
export async function settleIntake(
  tx: object, input: { readonly operationRef: string; readonly requestDigest: string; readonly at: string; readonly receiptDigest?: string },
): Promise<IntakeClaim> {
  return settle(tx, fields(input, ["operationRef", "requestDigest", "at", "receiptDigest"]), null);
}

async function settle(tx: object, given: Record<string, unknown>, holder: Holder | null): Promise<IntakeClaim> {
  const operationRef = token(given.operationRef, "operation reference");
  const requestDigest = digestOf(given.requestDigest, "request digest");
  const { at, ms } = timeOf(given.at, "settle time");
  const receiptDigest = given.receiptDigest === undefined ? undefined : digestOf(given.receiptDigest, "receipt digest");
  return on(tx, true, async (rows) => {
    const claim = await storedClaim(rows, operationRef, requestDigest);
    if (claim.settledAt !== null) {
      if (receiptDigest !== undefined && receiptDigest !== claim.receiptDigest) throw conflict("Receipt does not match settlement");
      if (claim.settledOwner !== undefined && (holder?.owner !== claim.settledOwner || holder.fence !== claim.fence)) {
        throw conflict("The settlement belongs to another grant");
      }
      checkClock(claim, ms);
      return claimView(claim);
    }
    guardLease(claim, ms, holder);
    const settled: StoredClaim = {
      ...claim, settledAt: at, seenAt: at, lease: null,
      ...(holder === null ? {} : { settledOwner: holder.owner }),
      ...(receiptDigest === undefined ? {} : { receiptDigest }),
    };
    await rows.clearFiles(operationRef);
    await rows.putClaim(operationRef, requestDigest, canonicalize(settled));
    return claimView(settled);
  });
}

// ---------------------------------------------------------------------------
// Per-file progress and checkpoints
// ---------------------------------------------------------------------------

const PROGRESS_FIELDS = ["operationRef", "requestDigest", "path", "state", "bytesDone", "bytesTotal", "at"] as const;
const CHECKPOINT_FIELDS = ["operationRef", "requestDigest", "path", "sha256", "size", "scannerVersion", "policyDigest", "result", "at"] as const;

async function putFile(
  rows: IntakeRows, kind: IntakeFileKind, operationRef: string, requestDigest: string, path: string, text: string,
  guard: { readonly nowMs: number; readonly holder: Holder | null },
): Promise<void> {
  const claim = await activeClaim(rows, operationRef, requestDigest, guard.nowMs, guard.holder);
  const key = pathKey(path);
  const stored = await rows.file(kind, operationRef, key);
  if (stored === null) {
    if (await rows.countFiles(kind, operationRef) >= INTAKE_STATE_LIMITS.maxFilesPerClaim) throw overLimit("maxFilesPerClaim");
  } else if (parse<{ path: string }>(stored).path !== path) {
    throw integrity("stored intake state does not match its key");
  }
  await rows.putFile(kind, operationRef, key, text);
  await observe(rows, claim, guard.nowMs);
}

/** A progress row, validated, with its canonical text. */
function progressOf(given: Record<string, unknown>): { operationRef: string; requestDigest: string; row: IntakeFileProgress; text: string } {
  const operationRef = token(given.operationRef, "operation reference");
  const requestDigest = digestOf(given.requestDigest, "request digest");
  const row: IntakeFileProgress = {
    path: pathOf(given.path), state: token(given.state, "progress state"),
    bytesDone: size(given.bytesDone, "byte count"), bytesTotal: size(given.bytesTotal, "byte count"),
    at: (instant(given.at, "progress time"), given.at as string),
  };
  if (row.bytesDone > row.bytesTotal) throw invalid("Invalid byte count");
  return { operationRef, requestDigest, row, text: canonicalize(row) };
}

/** A checkpoint row, validated, with its canonical text. */
function checkpointOf(given: Record<string, unknown>): { operationRef: string; requestDigest: string; row: IntakeCheckpoint; text: string } {
  const operationRef = token(given.operationRef, "operation reference");
  const requestDigest = digestOf(given.requestDigest, "request digest");
  const row: IntakeCheckpoint = {
    path: pathOf(given.path), sha256: digestOf(given.sha256, "file digest"), size: size(given.size, "file size"),
    scannerVersion: token(given.scannerVersion, "scanner version"),
    policyDigest: digestOf(given.policyDigest, "policy digest"),
    result: opaque(given.result, "maxCheckpointResultBytes", "A checkpoint result"),
    at: (instant(given.at, "checkpoint time"), given.at as string),
  };
  return { operationRef, requestDigest, row, text: canonicalize(row) };
}

/** Sets the progress of one file of an active claim, replacing what was recorded for that path. */
export async function recordIntakeProgress(tx: object, input: {
  readonly operationRef: string; readonly requestDigest: string; readonly path: string; readonly state: string;
  readonly bytesDone: number; readonly bytesTotal: number; readonly at: string;
}): Promise<void> {
  const progress = progressOf(fields(input, PROGRESS_FIELDS));
  await on(tx, true, (rows) => putFile(rows, "progress", progress.operationRef, progress.requestDigest, progress.row.path,
    progress.text, { nowMs: Date.parse(progress.row.at), holder: null }));
}

/**
 * Every progress row of a reference, at most maxFilesPerClaim, in a stable order
 * (by path digest). Empty for an unknown or settled claim. Works on a read snapshot.
 */
export async function intakeProgress(tx: object, operationRef: string): Promise<IntakeFileProgress[]> {
  const ref = token(operationRef, "operation reference");
  return on(tx, false, async (rows) =>
    (await rows.listFiles("progress", ref, INTAKE_STATE_LIMITS.maxFilesPerClaim)).map((text) => parse<IntakeFileProgress>(text)));
}

/** Stores the result of one inspected file of an active claim, replacing the path's earlier checkpoint. */
export async function saveIntakeCheckpoint(tx: object, input: {
  readonly operationRef: string; readonly requestDigest: string; readonly path: string; readonly sha256: string;
  readonly size: number; readonly scannerVersion: string; readonly policyDigest: string;
  readonly result: JsonValue; readonly at: string;
}): Promise<void> {
  const checkpoint = checkpointOf(fields(input, CHECKPOINT_FIELDS));
  await on(tx, true, (rows) => putFile(rows, "checkpoint", checkpoint.operationRef, checkpoint.requestDigest,
    checkpoint.row.path, checkpoint.text, { nowMs: Date.parse(checkpoint.row.at), holder: null }));
}

/**
 * The checkpoint of a path, only when the claim is for this request and the stored
 * file digest, scanner version and policy digest all equal the ones given: the file
 * as hashed now, the running scanner and the policy in force. Otherwise null.
 * Works on a read snapshot.
 */
export async function reusableIntakeCheckpoint(tx: object, input: {
  readonly operationRef: string; readonly requestDigest: string; readonly path: string; readonly sha256: string;
  readonly scannerVersion: string; readonly policyDigest: string;
}): Promise<IntakeCheckpoint | null> {
  const given = fields(input, ["operationRef", "requestDigest", "path", "sha256", "scannerVersion", "policyDigest"]);
  const operationRef = token(given.operationRef, "operation reference");
  const requestDigest = digestOf(given.requestDigest, "request digest");
  const path = pathOf(given.path);
  const sha256 = digestOf(given.sha256, "file digest");
  const scannerVersion = token(given.scannerVersion, "scanner version");
  const policyDigest = digestOf(given.policyDigest, "policy digest");
  return on(tx, false, async (rows) => {
    const claimText = await rows.claim(operationRef);
    if (claimText === null) return null;
    const claim = parse<StoredClaim>(claimText);
    if (claim.requestDigest !== requestDigest) throw conflict("Reference belongs to a different request");
    const text = await rows.file("checkpoint", operationRef, pathKey(path));
    if (text === null) return null;
    const stored = parse<IntakeCheckpoint>(text);
    if (stored.path !== path) throw integrity("stored intake state does not match its key");
    return stored.sha256 === sha256 && stored.scannerVersion === scannerVersion && stored.policyDigest === policyDigest
      ? stored : null;
  });
}

// ---------------------------------------------------------------------------
// Sealed Findings
// ---------------------------------------------------------------------------

/**
 * Puts an opaque payload in the sealed area until `releaseAt`. Writer transactions
 * only. Sealing the same id with the same operation, payload and release time again
 * returns "existing" and changes nothing, also after the payload was consumed, so a
 * replay cannot publish twice. The same id with other content is refused.
 */
export async function sealIntakeFinding(tx: object, input: {
  readonly sealId: string; readonly operationRef: string;
  /** A validated Finding has no string index signature. Both inputs pass through
   * the same bounded canonical JSON round trip in opaque() before storage. */
  readonly payload: JsonValue | FindingRecord;
  readonly sealedAt: string; readonly releaseAt: string;
  /** Required together when sealing for a leased claim. */
  readonly requestDigest?: string; readonly owner?: string; readonly fence?: number;
}): Promise<"sealed" | "existing"> {
  const given = fields(input, ["sealId", "operationRef", "payload", "sealedAt", "releaseAt", "requestDigest", "owner", "fence"]);
  const holder = given.owner === undefined && given.fence === undefined && given.requestDigest === undefined
    ? null : holderOf(given);
  const sealId = token(given.sealId, "seal id");
  const operationRef = token(given.operationRef, "operation reference");
  const payload = opaque(given.payload, "maxSealedPayloadBytes", "A sealed payload");
  const ms = instant(given.sealedAt, "seal time");
  const releaseMs = instant(given.releaseAt, "release time");
  const row: SealedIntakeFinding = {
    sealId, operationRef, payload, sealedAt: given.sealedAt as string, releaseAt: given.releaseAt as string,
  };
  const digest = sha256Hex(canonicalize({ operationRef, payload, releaseAt: row.releaseAt }));
  const text = canonicalize(row);
  return on(tx, true, async (rows) => {
    const claimText = await rows.claim(operationRef);
    const claim = claimText === null ? null : parse<StoredClaim>(claimText);
    if (holder !== null && digestOf(given.requestDigest, "request digest") !== claim?.requestDigest) {
      throw conflict("Reference does not match the grant");
    }
    if (claim !== null) {
      if (claim.settledAt !== null) throw invalid("The claim is settled");
      guardLease(claim, ms, holder);
    }
    const stored = await rows.sealDigest(sealId);
    if (stored !== null) {
      if (stored !== digest) throw conflict("Seal id belongs to different content");
      return "existing" as const;
    }
    await rows.putSeal(sealId, releaseMs, digest, text);
    if (claim !== null) await observe(rows, claim, ms);
    return "sealed" as const;
  });
}

/**
 * Takes sealed payloads out of the sealed area: only those whose release time is at
 * or before `now`, oldest release first, at most `limit`. Writer transactions only.
 * The removal commits or rolls back with the caller's transaction, so publishing in
 * the same transaction is all-or-nothing. With `sealId`, only that seal, and an
 * unknown, not yet due and already consumed seal all give the same empty answer.
 */
export async function consumeDueIntakeFindings(tx: object, input: {
  readonly now: string; readonly limit?: number; readonly sealId?: string;
}): Promise<SealedIntakeFinding[]> {
  const given = fields(input, ["now", "limit", "sealId"]);
  const nowMs = instant(given.now, "current time");
  const limit = given.limit === undefined ? INTAKE_STATE_LIMITS.defaultConsume : given.limit;
  if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > INTAKE_STATE_LIMITS.maxConsume) {
    throw invalid("Invalid consume limit");
  }
  const sealId = given.sealId === undefined ? null : token(given.sealId, "seal id");
  return on(tx, true, async (rows) => {
    const due = (await rows.takeDue(nowMs, limit, sealId)).map((text) => parse<SealedIntakeFinding>(text));
    // A payload that is not due must never leave, whatever the backend returned.
    if (due.length > limit || due.some((row) => !(Date.parse(row.releaseAt) <= nowMs))) {
      throw integrity("stored intake state is not readable");
    }
    return due;
  });
}

// ---------------------------------------------------------------------------
// Leases
// ---------------------------------------------------------------------------
//
// A lease is the right of one worker to write progress, checkpoints and the final
// settlement of a claim. It expires at a fixed instant. Taking over a lapsed lease
// issues the next fencing token, so the superseded worker's token never matches
// again and every check it makes in a writer transaction fails.
//
// Facade contract (all calls awaited, each in a writer transaction unless noted):
//   1. claimIntake(tx, {operationRef, requestDigest, at})   -- the reference, first.
//   2. claimIntake.lease.acquire(tx, {operationRef, requestDigest, owner, at, ttlMs?}).
//      "acquired": keep `owner` and `lease.fence` in worker memory only, and never return
//      them to a client. "active": back off until `expiresAt`. "settled": replay the settled claim.
//   3. claimIntake.lease.recordProgress / saveCheckpoint, with owner and fence, for
//      every write, each in its own transaction, awaiting it before the next.
//   4. claimIntake.lease.renew(tx, {..., owner, fence, at, ttlMs?}) well before
//      `expiresAt` (about a third of the ttl). A failed renew means the lease is lost:
//      stop, write nothing more.
//   5. Final publication, in ONE writer transaction: claimIntake.lease.settle(...) with
//      receiptDigest of the durable receipt after publication. For seals on this claim,
//      pass requestDigest, owner and fence to sealIntakeFinding before settlement. Settle checks
//      the lease in that transaction and clears progress, checkpoints and the lease.
//   6. On a normal stop without settling: claimIntake.lease.relinquish(...). Checkpoints
//      and progress are kept so a successor can resume from them.
// Writer transactions are serialized by both stores, so a check and the write it guards
// commit or roll back together. The clock is the caller's `at`, which the facade must take
// from its trusted UTC clock inside the transaction (including retries), never from the
// package, child or client. Snapshot assertions cannot advance the persisted clock.

/** Bounds of a lease. Defaults are justified in the result file; they are not configurable at runtime. */
export interface IntakeLeaseLimits {
  /** Lease time-to-live when acquire is given none. */
  readonly defaultTtlMs: number;
  /** Smallest time-to-live, so renewals cannot churn the store. */
  readonly minTtlMs: number;
  /** Largest time-to-live: each grant or renewal extends the lease at most this far past its own time. */
  readonly maxTtlMs: number;
  /** Maximum elapsed time from the first grant, including all successors. */
  readonly maxHoldMs: number;
}

const LEASE_LIMITS: IntakeLeaseLimits = Object.freeze({
  defaultTtlMs: 60_000,
  minTtlMs: 1_000,
  maxTtlMs: 300_000,
  maxHoldMs: (36 * 60 + 20) * 60_000, // Full inspection plus four maximum TTLs for settlement.
});

/** What a grant tells the holder. The fence is private to the holder: never log it or return it to a client. */
export interface IntakeLeaseGrant {
  readonly operationRef: string;
  readonly owner: string;
  readonly fence: number;
  readonly expiresAt: string;
}

/**
 * The outcome of acquire. "acquired": the caller holds the lease. `resumed` means the
 * caller already held it (a retry); `takenOver` means a lapsed lease was superseded.
 * "active": another owner holds an unexpired lease; nothing about it but the expiry is
 * returned. "settled": the claim is finished, so this is a replay with nothing to hold.
 */
export type IntakeLeaseAcquisition =
  | { readonly outcome: "acquired"; readonly lease: IntakeLeaseGrant; readonly resumed: boolean; readonly takenOver: boolean }
  | { readonly outcome: "active"; readonly expiresAt: string }
  | { readonly outcome: "settled"; readonly settledAt: string; readonly receiptDigest?: string };

export interface IntakeLeaseAcquireInput {
  readonly operationRef: string; readonly requestDigest: string; readonly owner: string; readonly at: string;
  /** Milliseconds, within [minTtlMs, maxTtlMs]; defaults to defaultTtlMs. */
  readonly ttlMs?: number;
}

/** Names one grant: the owner token and the fencing token it was given, both from acquire. */
export interface IntakeLeaseHolderInput {
  readonly operationRef: string; readonly requestDigest: string; readonly owner: string; readonly fence: number;
  readonly at: string;
}

export interface IntakeLeaseRenewInput extends IntakeLeaseHolderInput {
  /** Milliseconds, within [minTtlMs, maxTtlMs]; defaults to defaultTtlMs. */
  readonly ttlMs?: number;
}

export interface IntakeLeaseProgressInput extends IntakeLeaseHolderInput {
  readonly path: string; readonly state: string; readonly bytesDone: number; readonly bytesTotal: number;
}

export interface IntakeLeaseCheckpointInput extends IntakeLeaseHolderInput {
  readonly path: string; readonly sha256: string; readonly size: number; readonly scannerVersion: string;
  readonly policyDigest: string; readonly result: JsonValue;
}

/** The helpers attached to claimIntake as `claimIntake.lease`. */
export interface IntakeLeaseApi {
  readonly limits: IntakeLeaseLimits;
  acquire(tx: object, input: IntakeLeaseAcquireInput): Promise<IntakeLeaseAcquisition>;
  renew(tx: object, input: IntakeLeaseRenewInput): Promise<IntakeLeaseGrant>;
  /** Resolves when the holder's lease is current at `at`; rejects otherwise. Works on a read snapshot too. */
  assert(tx: object, input: IntakeLeaseHolderInput): Promise<void>;
  /** Releases a lease the holder still has. False, and no change, for any other caller. */
  relinquish(tx: object, input: IntakeLeaseHolderInput): Promise<boolean>;
  /** Settles the claim in this transaction if the holder's lease is current. A settled claim replays. */
  settle(tx: object, input: IntakeLeaseHolderInput & { readonly receiptDigest?: string }): Promise<IntakeClaim>;
  recordProgress(tx: object, input: IntakeLeaseProgressInput): Promise<void>;
  saveCheckpoint(tx: object, input: IntakeLeaseCheckpointInput): Promise<void>;
}

const iso = (ms: number): string => new Date(ms).toISOString();

function ttlOf(value: unknown): number {
  if (value === undefined) return LEASE_LIMITS.defaultTtlMs;
  if (typeof value !== "number" || !Number.isSafeInteger(value)
    || value < LEASE_LIMITS.minTtlMs || value > LEASE_LIMITS.maxTtlMs) {
    throw invalid("Invalid lease time-to-live");
  }
  return value;
}

/** Expiry of a lease granted or renewed at `nowMs`: its ttl, but never past the hold cap from its first acquisition. */
function expiryOf(acquiredAt: string, nowMs: number, ttlMs: number): string {
  const end = instant(acquiredAt, "first grant") + LEASE_LIMITS.maxHoldMs;
  if (nowMs >= end) throw conflict("The intake hold limit has elapsed");
  const expiry = iso(Math.min(nowMs + ttlMs, end));
  instant(expiry, "lease expiry");
  return expiry;
}

/** Refuses an `at` earlier than the latest time the store recorded. */
function checkClock(stored: StoredClaim, nowMs: number): void {
  const previous = stored.seenAt ?? stored.settledAt ?? stored.claimedAt;
  if (nowMs < instant(previous, "previous clock") || nowMs < instant(stored.claimedAt, "claim time")) {
    throw invalid("The lease clock moved backwards");
  }
}

/** The lease the holder has right now, or null. Expired means null: the instant of expiry is already too late. */
function currentLease(stored: StoredClaim, owner: string, fence: number, nowMs: number): StoredLease | null {
  const lease = stored.lease ?? null;
  if (lease === null || lease.owner !== owner || lease.fence !== fence || stored.fence !== fence
    || nowMs >= instant(lease.expiresAt, "lease expiry")
    || nowMs >= instant(stored.startedAt ?? stored.claimedAt, "first grant") + LEASE_LIMITS.maxHoldMs) return null;
  return lease;
}

/** Throws unless (owner, fence) holds an unexpired lease on an unsettled claim at `nowMs`. */
function heldBy(stored: StoredClaim, owner: string, fence: number, nowMs: number): StoredLease {
  if (stored.settledAt !== null) throw invalid("The claim is settled");
  checkClock(stored, nowMs);
  const lease = currentLease(stored, owner, fence, nowMs);
  if (lease === null) throw conflict("The intake lease is not held by this owner");
  return lease;
}

function grantOf(operationRef: string, lease: StoredLease): IntakeLeaseGrant {
  return { operationRef, owner: lease.owner, fence: lease.fence, expiresAt: lease.expiresAt };
}

async function storedClaim(rows: IntakeRows, operationRef: string, requestDigest: string): Promise<StoredClaim> {
  const text = await rows.claim(operationRef);
  if (text === null) throw invalid("The operation reference has not been claimed");
  const stored = parse<StoredClaim>(text);
  if (stored.requestDigest !== requestDigest) throw conflict("Reference belongs to a different request");
  return stored;
}

/** The identity of one grant: its owner token and fencing token. */
interface Holder {
  readonly owner: string;
  readonly fence: number;
}

/** The request fields shared by the holder helpers, validated. */
function holderOf(given: Record<string, unknown>): Holder {
  const owner = token(given.owner, "lease owner");
  const fence = given.fence;
  if (typeof fence !== "number" || !Number.isSafeInteger(fence) || fence < 1) throw invalid("Invalid fencing token");
  return { owner, fence };
}

function timeOf(value: unknown, what: string): { at: string; ms: number } {
  return { at: value as string, ms: instant(value, what) };
}

async function acquireLease(tx: object, input: IntakeLeaseAcquireInput): Promise<IntakeLeaseAcquisition> {
  const given = fields(input, ["operationRef", "requestDigest", "owner", "at", "ttlMs"]);
  const operationRef = token(given.operationRef, "operation reference");
  const requestDigest = digestOf(given.requestDigest, "request digest");
  const owner = token(given.owner, "lease owner");
  const { at, ms: nowMs } = timeOf(given.at, "lease time");
  const ttlMs = ttlOf(given.ttlMs);
  return on(tx, true, async (rows): Promise<IntakeLeaseAcquisition> => {
    const stored = await storedClaim(rows, operationRef, requestDigest);
    checkClock(stored, nowMs);
    if (stored.settledAt !== null) return {
      outcome: "settled", settledAt: stored.settledAt,
      ...(stored.receiptDigest === undefined ? {} : { receiptDigest: stored.receiptDigest }),
    };
    const previous = stored.lease ?? null;
    // Legacy fenced rows may have lost the original grant on takeover. Use
    // claim creation as the conservative bound, never the most recent owner.
    const startedAt = stored.startedAt ?? (stored.fence === undefined ? at : stored.claimedAt);
    const expiresAt = expiryOf(startedAt, nowMs, ttlMs);
    const live = previous !== null && nowMs < instant(previous.expiresAt, "lease expiry");
    if (previous !== null && live && previous.owner !== owner) {
      await observe(rows, stored, nowMs);
      return { outcome: "active", expiresAt: previous.expiresAt };
    }
    const resumed = previous !== null && live;
    // A fresh grant takes the next fencing token; a retry by the holder keeps its own.
    const fence = previous !== null && resumed ? previous.fence : (stored.fence ?? 0) + 1;
    if (!Number.isSafeInteger(fence)) throw integrity("Fencing token exhausted");
    const acquiredAt = previous !== null && resumed ? previous.acquiredAt : at;
    const lease: StoredLease = { owner, fence, acquiredAt, renewedAt: at, expiresAt };
    await rows.putClaim(operationRef, requestDigest, canonicalize({
      ...stored, startedAt, fence, lease, seenAt: at,
    }));
    return { outcome: "acquired", lease: grantOf(operationRef, lease), resumed, takenOver: previous !== null && !resumed };
  });
}

async function renewLease(tx: object, input: IntakeLeaseRenewInput): Promise<IntakeLeaseGrant> {
  const given = fields(input, ["operationRef", "requestDigest", "owner", "fence", "at", "ttlMs"]);
  const operationRef = token(given.operationRef, "operation reference");
  const requestDigest = digestOf(given.requestDigest, "request digest");
  const holder = holderOf(given);
  const { at, ms: nowMs } = timeOf(given.at, "lease time");
  const ttlMs = ttlOf(given.ttlMs);
  return on(tx, true, async (rows) => {
    const stored = await storedClaim(rows, operationRef, requestDigest);
    const lease = heldBy(stored, holder.owner, holder.fence, nowMs);
    const renewed: StoredLease = { ...lease, renewedAt: at, expiresAt: expiryOf(stored.startedAt ?? stored.claimedAt, nowMs, ttlMs) };
    await rows.putClaim(operationRef, requestDigest, canonicalize({ ...stored, lease: renewed, seenAt: at }));
    return grantOf(operationRef, renewed);
  });
}

async function assertLease(tx: object, input: IntakeLeaseHolderInput): Promise<void> {
  const given = fields(input, ["operationRef", "requestDigest", "owner", "fence", "at"]);
  const operationRef = token(given.operationRef, "operation reference");
  const requestDigest = digestOf(given.requestDigest, "request digest");
  const holder = holderOf(given);
  const { ms: nowMs } = timeOf(given.at, "lease time");
  await on(tx, false, async (rows) => {
    const stored = await storedClaim(rows, operationRef, requestDigest);
    heldBy(stored, holder.owner, holder.fence, nowMs);
    if (binding(tx).backend.writable) await observe(rows, stored, nowMs);
  });
}

async function relinquishLease(tx: object, input: IntakeLeaseHolderInput): Promise<boolean> {
  const given = fields(input, ["operationRef", "requestDigest", "owner", "fence", "at"]);
  const operationRef = token(given.operationRef, "operation reference");
  const requestDigest = digestOf(given.requestDigest, "request digest");
  const holder = holderOf(given);
  const { at, ms: nowMs } = timeOf(given.at, "lease time");
  return on(tx, true, async (rows) => {
    const stored = await storedClaim(rows, operationRef, requestDigest);
    if (stored.settledAt !== null) return false;
    checkClock(stored, nowMs);
    if (currentLease(stored, holder.owner, holder.fence, nowMs) === null) return false;
    await rows.putClaim(operationRef, requestDigest, canonicalize({ ...stored, lease: null, seenAt: at }));
    return true;
  });
}

async function settleLease(tx: object, input: IntakeLeaseHolderInput & { readonly receiptDigest?: string }): Promise<IntakeClaim> {
  const given = fields(input, ["operationRef", "requestDigest", "owner", "fence", "at", "receiptDigest"]);
  return settle(tx, given, holderOf(given));
}

async function recordLeasedProgress(tx: object, input: IntakeLeaseProgressInput): Promise<void> {
  const given = fields(input, [...PROGRESS_FIELDS, "owner", "fence"]);
  const holder = holderOf(given);
  const progress = progressOf(given);
  await on(tx, true, async (rows) => {
    await putFile(rows, "progress", progress.operationRef, progress.requestDigest, progress.row.path, progress.text,
      { nowMs: Date.parse(progress.row.at), holder });
  });
}

async function saveLeasedCheckpoint(tx: object, input: IntakeLeaseCheckpointInput): Promise<void> {
  const given = fields(input, [...CHECKPOINT_FIELDS, "owner", "fence"]);
  const holder = holderOf(given);
  const checkpoint = checkpointOf(given);
  await on(tx, true, async (rows) => {
    await putFile(rows, "checkpoint", checkpoint.operationRef, checkpoint.requestDigest, checkpoint.row.path, checkpoint.text,
      { nowMs: Date.parse(checkpoint.row.at), holder });
  });
}

const leaseApi: IntakeLeaseApi = Object.freeze({
  limits: LEASE_LIMITS,
  acquire: acquireLease,
  renew: renewLease,
  assert: assertLease,
  relinquish: relinquishLease,
  settle: settleLease,
  recordProgress: recordLeasedProgress,
  saveCheckpoint: saveLeasedCheckpoint,
});

// Attached rather than exported, so the module's export list is unchanged.
claimIntake.lease = leaseApi;

// ---------------------------------------------------------------------------
// In-memory backend
// ---------------------------------------------------------------------------

interface MemorySeal {
  readonly releaseMs: number;
  readonly digest: string;
  /** Null once consumed. */
  readonly text: string | null;
}

/** Part of the memory store's state. A published state is never mutated; see copyMemoryIntakeState. */
export interface MemoryIntakeState {
  readonly claims: Map<string, string>;
  /** kind, U+0000, operationRef to (pathKey to text). */
  readonly files: Map<string, { size: number; buckets: Map<string, Map<string, string>> }>;
  readonly seals: Map<string, MemorySeal>;
}

export const emptyMemoryIntakeState = (): MemoryIntakeState => ({ claims: new Map(), files: new Map(), seals: new Map() });

/** The staged copy a transaction writes to. Values are immutable strings and frozen entries. */
export const copyMemoryIntakeState = (state: MemoryIntakeState): MemoryIntakeState => ({
  claims: new Map(state.claims),
  files: new Map(state.files),
  seals: new Map(state.seals),
});

const fileGroup = (kind: IntakeFileKind, operationRef: string): string => `${kind}\0${operationRef}`;
const ascending = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;

/**
 * `read` returns the state to read and throws once the transaction has ended; `write`
 * returns the transaction's staged copy, making it on first use. Without `write` the
 * backend is that of a read snapshot.
 */
export function memoryIntakeBackend(read: () => MemoryIntakeState, write?: () => MemoryIntakeState): IntakeBackend {
  const staged = (): MemoryIntakeState => {
    if (write === undefined) throw invalid("intake state can only be changed or unsealed in a writer transaction");
    return write();
  };
  const rows: IntakeRows = {
    async claim(operationRef) {
      return read().claims.get(operationRef) ?? null;
    },
    async putClaim(operationRef, _requestDigest, text) {
      staged().claims.set(operationRef, text);
    },
    async file(kind, operationRef, key) {
      return read().files.get(fileGroup(kind, operationRef))?.buckets.get(key.slice(0, 2))?.get(key) ?? null;
    },
    async putFile(kind, operationRef, key, text) {
      const { files } = staged();
      const group = fileGroup(kind, operationRef);
      // Path keys are SHA-256. Copy just one bucket on write so each
      // progress transaction retains snapshot isolation without cloning
      // every preceding progress and checkpoint row.
      const prior = files.get(group);
      const buckets = new Map(prior?.buckets);
      const prefix = key.slice(0, 2);
      const bucket = new Map(buckets.get(prefix));
      const size = (prior?.size ?? 0) + Number(!bucket.has(key));
      bucket.set(key, text);
      buckets.set(prefix, bucket);
      files.set(group, { size, buckets });
    },
    async countFiles(kind, operationRef) {
      return read().files.get(fileGroup(kind, operationRef))?.size ?? 0;
    },
    async listFiles(kind, operationRef, limit) {
      const inner = read().files.get(fileGroup(kind, operationRef));
      if (inner === undefined) return [];
      return [...inner.buckets.keys()].sort(ascending).flatMap(prefix => {
        const bucket = inner.buckets.get(prefix)!;
        return [...bucket.keys()].sort(ascending).map(key => bucket.get(key)!);
      }).slice(0, limit);
    },
    async clearFiles(operationRef) {
      const { files } = staged();
      files.delete(fileGroup("progress", operationRef));
      files.delete(fileGroup("checkpoint", operationRef));
    },
    async sealDigest(sealId) {
      return read().seals.get(sealId)?.digest ?? null;
    },
    async putSeal(sealId, releaseMs, digest, text) {
      staged().seals.set(sealId, Object.freeze({ releaseMs, digest, text }));
    },
    async takeDue(nowMs, limit, sealId) {
      const { seals } = staged();
      const due: [string, MemorySeal][] = [];
      for (const entry of sealId === null ? seals : [[sealId, seals.get(sealId)] as const]) {
        const [id, seal] = entry;
        if (seal !== undefined && seal.text !== null && seal.releaseMs <= nowMs) due.push([id, seal]);
      }
      due.sort(([a, x], [b, y]) => x.releaseMs - y.releaseMs || ascending(a, b));
      return due.slice(0, limit).map(([id, seal]) => {
        seals.set(id, Object.freeze({ releaseMs: seal.releaseMs, digest: seal.digest, text: null }));
        return seal.text!;
      });
    },
  };
  return {
    writable: write !== undefined,
    async exec(fn) {
      read();
      return fn(rows);
    },
  };
}
