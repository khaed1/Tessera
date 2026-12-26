/**
 * The asynchronous inspection session (Job 5, target "session").
 *
 * One session drives one claimed intake operation from claim to a result the
 * caller may publish. It
 *
 * - claims the operation reference for its request digest (`claimIntake`) and
 *   acquires the lease (`claimIntake.lease.acquire`) in one short transaction;
 *   an `active` lease of another owner or a `settled` claim ends the session
 *   at once and nothing runs;
 * - renews the lease on a timer with the trusted clock, inside its own short
 *   transaction each time, and cancels the inspection the moment a renewal or
 *   any fenced write fails (the lease is lost);
 * - runs the inspection through the technology-neutral `IsolationRunner`
 *   only, and fences every write (progress, checkpoints) with the holder's
 *   owner and fencing token;
 * - throttles per-file progress (awaited, so the runner never outruns the
 *   store), bounds the number of events and observations, and stores a
 *   checkpoint per inspected file only when its canonical result fits the
 *   store's 64 KiB checkpoint cap;
 * - reuses a stored result only after a fresh whole-file SHA-256 of the
 *   file as it is now, and only when path, size, scanner version and policy
 *   digest all match and the stored result validates;
 * - returns observations and the live holder only for a `completed` clean
 *   exit of the runner, and relinquishes the lease on every other outcome.
 *
 * It never settles the claim and never publishes: the caller does both in its
 * publication transaction with `claimIntake.lease.settle(holder, ...)`.
 * Nothing here reads, loads or executes package content.
 */
import type { IntakeErrorCode } from "./policy.js";
import type {
  InspectedFile,
  InspectionEvent,
  InspectionJob,
  IsolationFailureCode,
  IsolationProfile,
  IsolationRunner,
  IntakeScanFinding,
} from "./ports.js";
import {
  INTAKE_STATE_LIMITS,
  claimIntake,
  reusableIntakeCheckpoint,
  type IntakeLeaseApi,
} from "../persistence/intake-state.js";
import { canonicalize } from "../persistence/jcs.js";

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

/**
 * Defaults of a session. Each is a ceiling a request may only tighten.
 * - leaseTtlMs 60 s: the lease default; a crashed holder blocks takeover at most this long.
 * - renewEveryMs 20 s: a third of the TTL, so two renewals may fail transiently before expiry.
 * - progressIntervalMs 1 s: at most one progress row per file per second, plus phase changes.
 * - maxEvents 4 000 000: a 4 TiB package at the child's 1 MiB-per-event pace, bounded.
 * - maxFiles: equals the store's rows-per-claim cap, so every file can be checkpointed.
 * - maxCheckpointBytes: the store's own 64 KiB cap; larger results are kept, not checkpointed.
 */
export const INTAKE_SESSION_LIMITS = Object.freeze({
  leaseTtlMs: 60_000,
  renewEveryMs: 20_000,
  progressIntervalMs: 1_000,
  maxEvents: 4_000_000,
  maxFiles: INTAKE_STATE_LIMITS.maxFilesPerClaim,
  maxCheckpointBytes: INTAKE_STATE_LIMITS.maxCheckpointResultBytes,
});

/** Version of the checkpoint result shape this module writes and accepts. */
export const SESSION_CHECKPOINT_VERSION = 1;

// ---------------------------------------------------------------------------
// Ports
// ---------------------------------------------------------------------------

/** A short writer transaction of the durable store; the handle is bound to intake state. */
export type IntakeTransact = <T>(fn: (tx: object) => Promise<T>) => Promise<T>;

export interface IntakeSessionDeps {
  readonly transact: IntakeTransact;
  readonly runner: IsolationRunner;
  /** Trusted UTC clock as an ISO instant with milliseconds; never the package, child or client. */
  readonly now: () => string;
  /** Timer seam for tests; defaults to setInterval/clearInterval. */
  readonly timers?: {
    readonly every: (ms: number, fn: () => void) => unknown;
    readonly cancel: (handle: unknown) => void;
  };
}

/** A member whose observations may be reused after isolated inspection. */
export interface ReuseCandidate {
  /** The relative, NFC path the checkpoint was stored under. */
  readonly path: string;
  /** Package path for binding the hint. Never opened. */
  readonly absolutePath: string;
}

export interface IntakeSessionRequest {
  readonly operationRef: string;
  readonly requestDigest: string;
  /** Lease owner token of this worker; never derived from the package. */
  readonly owner: string;
  readonly scannerVersion: string;
  readonly policyDigest: string;
  readonly job: InspectionJob;
  /** Optional member checkpoint hint. The whole package is always inspected. */
  readonly reuse?: ReuseCandidate;
  readonly onLease?: (expiresAt: string) => void;
  readonly leaseTtlMs?: number;
  readonly renewEveryMs?: number;
  readonly progressIntervalMs?: number;
  readonly maxEvents?: number;
  readonly maxFiles?: number;
}

/** Names the grant; private to the caller, who settles with it. Never log or return it to a client. */
export interface IntakeHolder {
  readonly operationRef: string;
  readonly requestDigest: string;
  readonly owner: string;
  readonly fence: number;
}

export type SessionFailureCode =
  | IsolationFailureCode
  | "lease-lost"
  | "events-exceeded"
  | "files-exceeded"
  | "result-invalid"
  | "store-failed";

export type IntakeSessionResult =
  | {
      readonly outcome: "completed";
      readonly profile: IsolationProfile;
      readonly disposition: "observed" | "rejected";
      readonly reason?: IntakeErrorCode;
      readonly files: readonly InspectedFile[];
      readonly reused: boolean;
      readonly holder: IntakeHolder;
      readonly takenOver: boolean;
      readonly resumed: boolean;
    }
  | { readonly outcome: "active"; readonly expiresAt: string }
  | { readonly outcome: "settled"; readonly settledAt: string; readonly receiptDigest?: string }
  | { readonly outcome: "failed"; readonly code: SessionFailureCode; readonly profile?: IsolationProfile; readonly relinquished: boolean };

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const lease = (): IntakeLeaseApi => (claimIntake as unknown as { lease: IntakeLeaseApi }).lease;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const SHA = /^[0-9a-f]{64}$/;

class SessionStop extends Error {
  readonly code: SessionFailureCode;
  constructor(code: SessionFailureCode) {
    super(code);
    this.code = code;
  }
}

function tighter(given: number | undefined, ceiling: number, floor: number, what: string): number {
  if (given === undefined) return ceiling;
  if (!Number.isSafeInteger(given) || given < floor || given > ceiling) throw new RangeError(`Invalid ${what}`);
  return given;
}

/** Trusted clock reading, validated and never moving backwards within the session. */
function clockOf(now: () => string): () => string {
  let last = -Infinity;
  return () => {
    const at = now();
    const ms = typeof at === "string" && ISO.test(at) ? Date.parse(at) : NaN;
    if (!Number.isFinite(ms) || ms < last) throw new SessionStop("store-failed");
    last = ms;
    return at;
  };
}

/** The checkpoint result of one inspected file. Findings only; the path, size and hash are the row's. */
export function checkpointResult(file: InspectedFile): { v: number; incomplete: boolean; findings: IntakeScanFinding[] } {
  return { v: SESSION_CHECKPOINT_VERSION, incomplete: file.incomplete, findings: file.findings.map((f) => ({ ...f })) };
}

/** Rebuilds an inspected file from a stored result, or null if the result does not validate. */
export function fileFromCheckpoint(
  path: string, sha256: string, size: number, result: unknown,
): InspectedFile | null {
  if (result === null || typeof result !== "object" || Array.isArray(result)) return null;
  const r = result as Record<string, unknown>;
  const keys = Object.keys(r).sort().join(",");
  if (keys !== "findings,incomplete,v" || r.v !== SESSION_CHECKPOINT_VERSION || typeof r.incomplete !== "boolean"
    || !Array.isArray(r.findings) || !SHA.test(sha256) || !Number.isSafeInteger(size) || size < 0) return null;
  for (const finding of r.findings) {
    if (finding === null || typeof finding !== "object" || Array.isArray(finding)) return null;
    if (typeof (finding as Record<string, unknown>).kind !== "string") return null;
  }
  return Object.freeze({
    path, size, sha256, incomplete: r.incomplete,
    findings: Object.freeze((r.findings as IntakeScanFinding[]).map((f) => Object.freeze({ ...f }))),
  });
}

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

export async function runIntakeSession(deps: IntakeSessionDeps, request: IntakeSessionRequest): Promise<IntakeSessionResult> {
  const ttlMs = tighter(request.leaseTtlMs, INTAKE_SESSION_LIMITS.leaseTtlMs, lease().limits.minTtlMs, "lease ttl");
  const renewEveryMs = tighter(request.renewEveryMs, Math.min(INTAKE_SESSION_LIMITS.renewEveryMs, Math.floor(ttlMs / 3)), 1, "renew interval");
  const progressIntervalMs = tighter(request.progressIntervalMs, INTAKE_SESSION_LIMITS.progressIntervalMs, 0, "progress interval");
  const maxEvents = tighter(request.maxEvents, INTAKE_SESSION_LIMITS.maxEvents, 1, "event bound");
  const maxFiles = tighter(request.maxFiles, INTAKE_SESSION_LIMITS.maxFiles, 0, "file bound");
  const clock = clockOf(deps.now);
  const { operationRef, requestDigest, owner } = request;

  // 1. Claim and acquire in one short transaction.
  const acquisition = await deps.transact(async (tx) => {
    const at = clock();
    await claimIntake(tx, { operationRef, requestDigest, at });
    return lease().acquire(tx, { operationRef, requestDigest, owner, at, ttlMs });
  });
  if (acquisition.outcome === "active") return { outcome: "active", expiresAt: acquisition.expiresAt };
  if (acquisition.outcome === "settled") {
    return {
      outcome: "settled", settledAt: acquisition.settledAt,
      ...(acquisition.receiptDigest === undefined ? {} : { receiptDigest: acquisition.receiptDigest }),
    };
  }
  const holder: IntakeHolder = Object.freeze({ operationRef, requestDigest, owner, fence: acquisition.lease.fence });
  const fenced = { operationRef, requestDigest, owner, fence: holder.fence };

  // 2. Renewal and cancellation.
  const controller = new AbortController();
  const outer = request.job.cancellation;
  const onOuter = () => controller.abort();
  if (outer !== undefined) {
    if (outer.aborted) controller.abort();
    else outer.addEventListener("abort", onOuter, { once: true });
  }
  let stop: SessionStop | null = null;
  const fail = (code: SessionFailureCode) => {
    if (stop === null) stop = new SessionStop(code);
    controller.abort();
  };
  // Every store write runs one after another, so a renewal never races a fenced write.
  let chain: Promise<unknown> = Promise.resolve();
  const write = <T>(fn: (tx: object, at: string) => Promise<T>): Promise<T> => {
    const next = chain.then(() => {
      if (stop !== null) throw stop;
      return deps.transact((tx) => fn(tx, clock()));
    });
    chain = next.catch(() => undefined);
    return next.catch((error: unknown) => {
      fail(error instanceof SessionStop ? error.code : "lease-lost");
      throw stop ?? error;
    });
  };
  const timers = deps.timers ?? {
    every: (ms: number, fn: () => void) => setInterval(fn, ms),
    cancel: (handle: unknown) => clearInterval(handle as ReturnType<typeof setInterval>),
  };
  let renewing = false;
  const timer = timers.every(renewEveryMs, () => {
    if (renewing || stop !== null) return;
    renewing = true;
    write((tx, at) => lease().renew(tx, { ...fenced, at, ttlMs }))
      .then(grant => request.onLease?.(grant.expiresAt))
      .catch(() => undefined)
      .finally(() => { renewing = false; });
  });

  const relinquish = async (): Promise<boolean> => {
    try {
      await chain;
      return await deps.transact((tx) => lease().relinquish(tx, { ...fenced, at: clock() }));
    } catch {
      return false;
    }
  };
  const failed = async (code: SessionFailureCode, profile?: IsolationProfile): Promise<IntakeSessionResult> => {
    timers.cancel(timer);
    outer?.removeEventListener("abort", onOuter);
    const relinquished = await relinquish();
    return { outcome: "failed", code, ...(profile === undefined ? {} : { profile }), relinquished };
  };

  try {
    request.onLease?.(acquisition.lease.expiresAt);
    // Only the isolated runner can establish current membership and hashes.
    // A hit saves a checkpoint write. It never short-circuits final input checks.
    let reused = false;
    const files: InspectedFile[] = [];
    const lastAt = new Map<string, { ms: number; phase: string }>();
    let events = 0;
    let end: Extract<InspectionEvent, { type: "end" }> | null = null;
    const sink = async (event: InspectionEvent): Promise<void> => {
      if (stop !== null) throw stop;
      if (++events > maxEvents) { fail("events-exceeded"); throw stop; }
      if (event.type === "progress") {
        const now = Date.now();
        const last = lastAt.get(event.path);
        const final = event.bytesRead >= event.declaredBytes || event.phase === "done";
        if (last !== undefined && last.phase === event.phase && !final && now - last.ms < progressIntervalMs) return;
        if (last === undefined && lastAt.size >= maxFiles) { fail("files-exceeded"); throw stop; }
        lastAt.set(event.path, { ms: now, phase: event.phase });
        const bytesTotal = event.declaredBytes;
        const bytesDone = Math.min(event.bytesRead, bytesTotal);
        await write((tx, at) => lease().recordProgress(tx, { ...fenced, at, path: event.path, state: event.phase, bytesDone, bytesTotal }));
      } else if (event.type === "file") {
        if (files.length >= maxFiles) { fail("files-exceeded"); throw stop; }
        const file = event.file;
        const result = checkpointResult(file);
        if (request.reuse?.absolutePath === request.job.input.path && request.reuse.path === file.path) {
          const stored = await write(tx => reusableIntakeCheckpoint(tx, {
            operationRef, requestDigest, path: file.path, sha256: file.sha256,
            scannerVersion: request.scannerVersion, policyDigest: request.policyDigest,
          }));
          if (stored && stored.size === file.size && canonicalize(stored.result) === canonicalize(result)) {
            const previous = fileFromCheckpoint(file.path, file.sha256, file.size, stored.result);
            if (previous) {
              files.push(previous);
              reused = true;
              return;
            }
          }
        }
        files.push(file);
        if (Buffer.byteLength(canonicalize(result as never), "utf8") <= INTAKE_SESSION_LIMITS.maxCheckpointBytes) {
          await write((tx, at) => lease().saveCheckpoint(tx, {
            ...fenced, at, path: file.path, sha256: file.sha256, size: file.size,
            scannerVersion: request.scannerVersion, policyDigest: request.policyDigest, result: result as never,
          }));
        }
      } else {
        end = event;
      }
    };
    const outcome = await deps.runner.run({ ...request.job, cancellation: controller.signal }, sink);
    await chain;
    if (stop !== null) return await failed((stop as SessionStop).code, outcome.profile);
    if (controller.signal.aborted) return await failed("cancelled", outcome.profile);
    if (outcome.outcome !== "completed") return await failed(outcome.code, outcome.profile);
    const terminal = end as Extract<InspectionEvent, { type: "end" }> | null;
    if (terminal === null || terminal.outcome !== outcome.value.outcome) return await failed("result-invalid", outcome.profile);
    // The holder must still be live at the moment the result is handed over.
    await write((tx, at) => lease().assert(tx, { ...fenced, at }));
    if (controller.signal.aborted) return await failed("cancelled", outcome.profile);
    timers.cancel(timer);
    outer?.removeEventListener("abort", onOuter);
    return {
      outcome: "completed", profile: outcome.profile, disposition: outcome.value.outcome,
      ...(outcome.value.reason === undefined ? {} : { reason: outcome.value.reason }),
      files: Object.freeze(files.slice()), reused, holder,
      takenOver: acquisition.takenOver, resumed: acquisition.resumed,
    };
  } catch (error) {
    if (stop !== null) return await failed((stop as SessionStop).code);
    void error;
    return await failed("store-failed");
  }
}
