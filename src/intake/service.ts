/**
 * The one assembled intake service (Job 5, target "service"). It composes the
 * identity gate, the asynchronous inspection session, atomic publication and
 * sealed-finding release into a single async surface:
 *
 * - `start` authorizes `intake.run` before touching anything else, replays a
 *   durable result if the reference already committed, otherwise claims the
 *   operation, runs one inspection through the process isolation runner (via
 *   the session) and, for a completed inspection, publishes its projection in
 *   one fenced transaction. No inspection ever runs inside a store transaction.
 * - `status` authorizes the same action again and returns the claim's settlement
 *   and its per-file progress rows, after checking the claim belongs to the
 *   caller's own request.
 * - `cancel` aborts a `start` call that is running in this process for the
 *   given reference. It has no effect on another worker or after the call
 *   returns.
 * - `release` forwards to the release capability unchanged.
 *
 * Options are bound once and frozen; the scanner version and any limits
 * override are validated at construction, never per call.
 */
import {
  ISO_INSTANT_PATTERN, OPERATION_REF_PATTERN, PersistenceError,
  type Authorizer, type ErrorInfo, type Store,
} from "../persistence/contracts.js";
import { MAX_MANIFEST_PARTS } from "../contracts/canonical/manifest-limits.js";
import { canonicalDigest } from "../persistence/jcs.js";
import { verifyOperationReceipt } from "../persistence/operations.js";
import {
  authorizeIntakeAction, authorizedIntakeReplay, canonicalIntakeRequest, intakeRequestDigest,
  SCANNER_VERSION_PATTERN, type IntakeEmbargo,
} from "./identity.js";
import { claimIntake, intakeClaim, intakeProgress, type IntakeFileProgress } from "../persistence/intake-state.js";
import {
  assertValidLimits, DEFAULT_INTAKE_LIMITS, manifestFits, type ByteScaledBudget, type IntakeErrorCode, type IntakeLimits,
} from "./policy.js";
import { createProcessIsolationRunner, defaultInspectionBudgets } from "./process.js";
import { projectIntake, type CompletedFile } from "./projection.js";
import type { InspectedFile, IsolationProfile, IsolationRunner } from "./ports.js";
import { createIntakePublication, type IntakePublicationResult } from "./publication.js";
import { createIntakeRelease, type IntakeReleaseResult, type IntakeReleaseService } from "./release.js";
import {
  INTAKE_SESSION_LIMITS, runIntakeSession, type IntakeHolder, type IntakeSessionDeps, type ReuseCandidate, type SessionFailureCode,
} from "./session.js";

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

export interface IntakeServiceOptions {
  readonly store: Store;
  readonly authorizer: Authorizer;
  /** Trusted UTC clock as an ISO instant with milliseconds. Defaults to the system clock. */
  readonly clock?: () => string;
  /** Token-safe identifier of the code performing inspection. Validated once, at construction. */
  readonly scannerVersion: string;
  /** This worker's lease owner token. Validated once, at construction. */
  readonly owner: string;
  /** Policy limits for every inspection this service runs. Defaults to `DEFAULT_INTAKE_LIMITS`. */
  readonly limits?: IntakeLimits;
  /** Overrides the isolation runner. Defaults to the one process profile. Tests only. */
  readonly runner?: IsolationRunner;
  /** @deprecated Ignored. Only the isolated runner can establish a fresh member hash. */
  readonly hashFile?: (path: string, signal: AbortSignal) => Promise<{ sha256: string; size: number }>;
  readonly workLimit?: number;
}

interface BoundOptions {
  readonly store: Store;
  readonly authorizer: Authorizer;
  readonly clock: () => string;
  readonly scannerVersion: string;
  readonly owner: string;
  readonly limits: IntakeLimits;
  readonly policyDigest: string;
  readonly runner: IsolationRunner;
  readonly workLimit?: number;
}

const OWNER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function instant(value: string): string {
  if (typeof value !== "string" || !ISO_INSTANT_PATTERN.test(value)
    || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) {
    throw new PersistenceError("integrity", "Invalid instant");
  }
  return value;
}

/** Deterministic, lossless encoding of the policy limits this service was built with. Never includes the scanner version. */
function budgetDigestInput(budget: ByteScaledBudget): { baseMs: number; bytesPerMs: string; maxMs: number } {
  return { baseMs: budget.baseMs, bytesPerMs: budget.bytesPerMs.toString(10), maxMs: budget.maxMs };
}

export function intakePolicyDigest(limits: IntakeLimits): string {
  assertValidLimits(limits);
  return canonicalDigest({
    maxFileBytes: limits.maxFileBytes.toString(10), maxPackageBytes: limits.maxPackageBytes.toString(10),
    maxEntries: limits.maxEntries, smallFileBytes: limits.smallFileBytes.toString(10), maxSmallFiles: limits.maxSmallFiles,
    maxMetadataBytes: limits.maxMetadataBytes.toString(10), maxParsedHeaderBytes: limits.maxParsedHeaderBytes.toString(10),
    maxPickleScanBytes: limits.maxPickleScanBytes.toString(10), maxCompressionRatio: limits.maxCompressionRatio,
    maxNestingDepth: limits.maxNestingDepth, maxPathBytes: limits.maxPathBytes, maxReadChunkBytes: limits.maxReadChunkBytes,
    time: budgetDigestInput(limits.time), inactivity: budgetDigestInput(limits.inactivity), heap: budgetDigestInput(limits.heap),
    maxConcurrency: limits.maxConcurrency,
  });
}

function bindOptions(options: IntakeServiceOptions): BoundOptions {
  if (options === null || typeof options !== "object") throw new RangeError("Invalid intake service options");
  if (typeof options.scannerVersion !== "string" || !SCANNER_VERSION_PATTERN.test(options.scannerVersion)) {
    throw new RangeError("Invalid scanner version");
  }
  if (typeof options.owner !== "string" || !OWNER_PATTERN.test(options.owner)) {
    throw new RangeError("Invalid lease owner token");
  }
  const supplied = options.limits ?? DEFAULT_INTAKE_LIMITS;
  const limits = Object.freeze({ ...supplied, time: Object.freeze({ ...supplied.time }),
    inactivity: Object.freeze({ ...supplied.inactivity }), heap: Object.freeze({ ...supplied.heap }) });
  assertValidLimits(limits);
  const workLimit = options.workLimit;
  if (workLimit !== undefined && (!Number.isSafeInteger(workLimit) || workLimit < 1)) {
    throw new RangeError("workLimit must be a positive safe integer");
  }
  return Object.freeze({
    store: options.store, authorizer: options.authorizer,
    clock: options.clock ?? (() => new Date().toISOString()),
    scannerVersion: options.scannerVersion, owner: options.owner, limits,
    policyDigest: intakePolicyDigest(limits),
    runner: options.runner ?? createProcessIsolationRunner(),
    ...(workLimit === undefined ? {} : { workLimit }),
  });
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

/** What one call to `start` describes. Closed; nothing else is ever trusted. */
export interface IntakeStartRequest {
  readonly operationRef: string;
  /** Absolute, already-resolved input path. Never opened by this module itself. */
  readonly path: string;
  readonly kind: "directory" | "file";
  readonly totalBytes?: bigint;
  readonly encoding?: "stored" | "compressed";
  readonly embargo?: IntakeEmbargo | null;
  /** Optional archive member hint. The child always checks the full package. */
  readonly reuse?: ReuseCandidate;
}

export type IntakeStartResult =
  | (Extract<IntakePublicationResult, { status: "succeeded" }> & { readonly profile?: IsolationProfile; readonly reused?: boolean })
  | { readonly status: "active"; readonly expiresAt: string }
  | { readonly status: "running-failed"; readonly code: SessionFailureCode; readonly operationRef: string }
  | Exclude<IntakePublicationResult, { status: "succeeded" }>;

const START_FIELDS = Object.freeze(["operationRef", "path", "kind", "totalBytes", "encoding", "embargo", "reuse"]);

function requestOf(value: unknown): IntakeStartRequest {
  const invalid = (): PersistenceError => new PersistenceError("invalid-request", "Invalid intake start request");
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw invalid();
  for (const key of Reflect.ownKeys(value)) if (!START_FIELDS.includes(String(key))) throw invalid();
  const given = value as Record<string, unknown>;
  if (typeof given.operationRef !== "string" || !OPERATION_REF_PATTERN.test(given.operationRef)
    || typeof given.path !== "string" || given.path === ""
    || (given.kind !== "directory" && given.kind !== "file")
    || (given.totalBytes !== undefined && typeof given.totalBytes !== "bigint")
    || (given.encoding !== undefined && given.encoding !== "stored" && given.encoding !== "compressed")
    || (given.reuse !== undefined && given.kind !== "file")) throw invalid();
  const input = given as unknown as IntakeStartRequest;
  return { ...input, embargo: input.embargo && { ...input.embargo }, reuse: input.reuse && { ...input.reuse } };
}

function failureResult(ref: string | null, cause: unknown): IntakeStartResult {
  const error = cause instanceof PersistenceError ? cause : new PersistenceError("internal", "Intake start failed");
  return { status: error.status, operationRef: ref, error: error.toInfo() as ErrorInfo };
}

function projectionInputOf(
  files: readonly InspectedFile[], outcome: "observed" | "rejected", reasonCode: IntakeErrorCode | undefined,
  options: BoundOptions, operationRef: string, embargo: IntakeEmbargo | null | undefined, at: string,
) {
  const completed: CompletedFile[] = files.map(f => ({ path: f.path, size: f.size, sha256: f.sha256, findings: f.findings, incomplete: f.incomplete }));
  return outcome === "observed"
    ? { files: completed, scannerVersion: options.scannerVersion, policyDigest: options.policyDigest, timestamp: at,
        operationRef, intakeLimits: options.limits, outcome: "observed" as const, reasonCode: null,
        ...(embargo ? { embargoUntil: embargo.releaseAt } : {}) }
    : { files: completed, scannerVersion: options.scannerVersion, policyDigest: options.policyDigest, timestamp: at,
        operationRef, intakeLimits: options.limits, outcome: "rejected" as const, reasonCode: reasonCode as IntakeErrorCode,
        ...(embargo ? { embargoUntil: embargo.releaseAt } : {}) };
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

/** The same descriptor `start` used, so a caller can only read the status of the request it holds a grant for. */
export interface IntakeStatusRequest {
  readonly operationRef: string;
  readonly path: string;
  readonly scannerVersion: string;
  readonly policyDigest: string;
  readonly totalBytes?: bigint;
  readonly embargo?: IntakeEmbargo | null;
}

export type IntakeStatusResult =
  | { readonly status: "unknown" }
  | { readonly status: "settled"; readonly settledAt: string }
  | { readonly status: "active"; readonly files: readonly IntakeFileProgress[] }
  | { readonly status: Exclude<IntakePublicationResult["status"], "succeeded">; readonly error: ErrorInfo };

export interface IntakeService {
  start(actor: unknown, capability: unknown, request: unknown): Promise<IntakeStartResult>;
  status(actor: unknown, capability: unknown, request: unknown): Promise<IntakeStatusResult>;
  /** Requires the current intake.run grant and the original actor. Otherwise returns not-running. */
  cancel(operationRef: string, actor?: unknown, capability?: unknown): Promise<{ readonly status: "accepted" | "not-running" }>;
  release(actor: unknown, capability: unknown, request: unknown): Promise<IntakeReleaseResult>;
}

export function createIntakeService(options: IntakeServiceOptions): IntakeService {
  const bound = bindOptions(options);
  const publication = createIntakePublication({
    store: bound.store, authorizer: bound.authorizer, clock: bound.clock,
    ...(bound.workLimit === undefined ? {} : { workLimit: bound.workLimit }),
  });
  const release: IntakeReleaseService = createIntakeRelease({
    store: bound.store, authorizer: bound.authorizer, clock: bound.clock,
    ...(bound.workLimit === undefined ? {} : { workLimit: bound.workLimit }),
  });
  /** One abort controller per reference currently running `start` in this process. */
  const running = new Map<string, {
    controller: AbortController; digest: string; actorId: string; capabilityId: string;
    expiresAt: string; inspecting: boolean;
  }>();

  const sessionDeps: IntakeSessionDeps = Object.freeze({
    transact: <T>(fn: (tx: object) => Promise<T>) => bound.store.transact(fn),
    runner: bound.runner,
    now: bound.clock,
  });

  async function start(actor: unknown, capability: unknown, request: unknown): Promise<IntakeStartResult> {
    let ref: string | null = null;
    const controller = new AbortController();
    let unpublished: IntakeHolder | undefined;
    try {
      const given = requestOf(request);
      ref = given.operationRef;
      const at = instant(bound.clock());
      const identity = authorizeIntakeAction(bound.authorizer, actor, capability, "intake.run", at);
      const canonical = canonicalIntakeRequest("intake.run", identity, {
        path: given.path, scannerVersion: bound.scannerVersion, policyDigest: bound.policyDigest,
        ...(given.totalBytes === undefined ? {} : { totalBytes: given.totalBytes }),
        ...(given.embargo == null ? {} : { embargo: given.embargo }),
      });
      const digest = intakeRequestDigest(canonical);

      // A durable result already exists: never inspect again.
      const already = await bound.store.read((reader) => authorizedIntakeReplay(
        reader, bound.authorizer, actor, capability, "intake.run", instant(bound.clock()), ref!, digest, verifyOperationReceipt, intakeClaim,
      ));
      if (already !== null) return { status: "succeeded", operationRef: ref, replayed: true, receipt: already };

      if (!manifestFits(bound.limits)) {
        throw new PersistenceError("limit-exceeded", "intake/result-too-large: manifest policy exceeds reporting capacity");
      }
      // validateWriteSet charges each row and every reference. At most N
      // component links, three charges per page (row, pin and source),
      // four per Finding (row, pin, subject and assessor), plus fixed rows,
      // primary pin, release overhead and one remaining unit for Job 2.
      const n = bound.limits.maxEntries;
      const validationBudget = n + 3 * Math.min(n, MAX_MANIFEST_PARTS) + 4 * 256 + 8;
      if (bound.workLimit !== undefined && bound.workLimit < validationBudget) {
        throw new PersistenceError("limit-exceeded", "intake/validation-budget: workLimit below publication reserve " + validationBudget);
      }
      const active = running.get(ref);
      if (active) {
        if (active.digest !== digest) throw new PersistenceError("operation-ref-reused", "Different intake request");
        return { status: "active", expiresAt: active.expiresAt };
      }
      const budgets = defaultInspectionBudgets(bound.limits);
      const local = { ...identity, controller, digest, inspecting: true,
        expiresAt: new Date(Date.parse(at) + INTAKE_SESSION_LIMITS.leaseTtlMs).toISOString() };
      running.set(ref, local);
      const session = await runIntakeSession(sessionDeps, {
        onLease: expiresAt => { local.expiresAt = expiresAt; },
        operationRef: ref, requestDigest: digest, owner: bound.owner,
        scannerVersion: bound.scannerVersion, policyDigest: bound.policyDigest,
        job: {
          input: {
            path: given.path, kind: given.kind,
            ...(given.totalBytes === undefined ? {} : { totalBytes: given.totalBytes }),
            ...(given.encoding === undefined ? {} : { encoding: given.encoding }),
          },
          policy: bound.limits, budgets, cancellation: controller.signal,
        },
        ...(given.reuse === undefined ? {} : { reuse: given.reuse }),
      });
      local.inspecting = false;

      if (session.outcome === "active") return { status: "active", expiresAt: session.expiresAt };
      if (session.outcome === "settled") {
        const found = await bound.store.read((reader) => authorizedIntakeReplay(
          reader, bound.authorizer, actor, capability, "intake.run", instant(bound.clock()), ref!, digest, verifyOperationReceipt, intakeClaim,
        ));
        if (found !== null) return { status: "succeeded", operationRef: ref, replayed: true, receipt: found };
        throw new PersistenceError("incomplete", "Intake claim is settled but its receipt is missing");
      }
      if (session.outcome === "failed") return { status: "running-failed", code: session.code, operationRef: ref };

      unpublished = session.holder;
      if (controller.signal.aborted) return { status: "running-failed", code: "cancelled", operationRef: ref };
      const projectionInput = projectionInputOf(
        session.files, session.disposition, session.reason, bound, ref, given.embargo, instant(bound.clock()),
      );
      let projection = projectIntake(projectionInput);
      if (projection.overflow && projectionInput.files.length) {
        // Finding volume is data-dependent. A compact rejection must still
        // bind every completed measurement even if the facts cannot fit.
        projection = projectIntake({
          ...projectionInput, outcome: "rejected", reasonCode: projectionInput.reasonCode ?? "intake/result-too-large",
          measurementsOnly: true,
        });
      }
      const published = await publication.publish(actor, capability, {
        operationRef: ref, path: given.path, scannerVersion: bound.scannerVersion, policyDigest: bound.policyDigest,
        ...(given.totalBytes === undefined ? {} : { totalBytes: given.totalBytes }),
        ...(given.embargo == null ? {} : { embargo: given.embargo }),
        projection, owner: session.holder.owner, fence: session.holder.fence,
      });
      if (published.status !== "succeeded") return published;
      unpublished = undefined;
      return { ...published, profile: session.profile, reused: session.reused };
    } catch (cause) {
      return failureResult(ref, cause);
    } finally {
      if (unpublished) {
        const holder = unpublished;
        try {
          await bound.store.transact(tx => claimIntake.lease.relinquish(tx, { ...holder, at: instant(bound.clock()) }));
        } catch { /* If the store is unavailable the bounded lease expires. Keep the publication error. */ }
      }
      if (ref !== null && running.get(ref)?.controller === controller) running.delete(ref);
    }
  }

  async function status(actor: unknown, capability: unknown, request: unknown): Promise<IntakeStatusResult> {
    try {
      const invalid = (): PersistenceError => new PersistenceError("invalid-request", "Invalid intake status request");
      if (request === null || typeof request !== "object" || Array.isArray(request)) throw invalid();
      const given = request as Record<string, unknown>;
      for (const key of Reflect.ownKeys(given)) {
        if (!["operationRef", "path", "scannerVersion", "policyDigest", "totalBytes", "embargo"].includes(String(key))) throw invalid();
      }
      if (typeof given.operationRef !== "string" || !OPERATION_REF_PATTERN.test(given.operationRef)
        || typeof given.path !== "string" || typeof given.scannerVersion !== "string"
        || typeof given.policyDigest !== "string") throw invalid();
      const ref = given.operationRef;
      const at = instant(bound.clock());
      const identity = authorizeIntakeAction(bound.authorizer, actor, capability, "intake.run", at);
      const canonical = canonicalIntakeRequest("intake.run", identity, {
        path: given.path, scannerVersion: given.scannerVersion as string, policyDigest: given.policyDigest as string,
        ...(given.totalBytes === undefined ? {} : { totalBytes: given.totalBytes as bigint }),
        ...(given.embargo == null ? {} : { embargo: given.embargo as IntakeEmbargo }),
      });
      const digest = intakeRequestDigest(canonical);
      return await bound.store.read(async (reader) => {
        const claim = await intakeClaim(reader, ref);
        if (claim === null || claim.requestDigest !== digest) return { status: "unknown" as const };
        if (claim.settledAt !== null) return { status: "settled" as const, settledAt: claim.settledAt };
        const files = await intakeProgress(reader, ref);
        return { status: "active" as const, files };
      });
    } catch (cause) {
      const error = cause instanceof PersistenceError ? cause : new PersistenceError("internal", "Intake status failed");
      return { status: error.status, error: error.toInfo() };
    }
  }

  async function cancel(operationRef: string, actor?: unknown, capability?: unknown): Promise<{ status: "accepted" | "not-running" }> {
    try {
      const identity = authorizeIntakeAction(bound.authorizer, actor, capability, "intake.run", instant(bound.clock()));
      const local = running.get(operationRef);
      if (local?.inspecting && local.actorId === identity.actorId && local.capabilityId === identity.capabilityId) {
        local.controller.abort();
        return { status: "accepted" };
      }
    } catch { /* Unauthorized callers cannot probe local activity. */ }
    return { status: "not-running" };
  }

  return Object.freeze({
    start, status, cancel,
    release: (actor: unknown, capability: unknown, request: unknown) => release.release(actor, capability, request),
  });
}
