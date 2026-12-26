/**
 * Release of sealed intake Findings (Job 5, target "release"): one call
 * publishes at most one Finding whose embargo has ended, as an ordinary record.
 *
 * Everything happens in one writer transaction: claim the operation reference,
 * take the oldest due payload out of the sealed area, validate it, publish it
 * through applyIntakeCreate, pin the receipt on the claim and settle it. Any
 * failure rolls all of it back, so a payload is either still sealed or public.
 *
 * - `intake.release` is required before the store is touched, again as the first
 *   step of every transaction attempt or read-back, and again at publication.
 * - Time comes only from the service's clock. A request carries no time.
 * - A reference is bound to its actor and capability. Repeating it returns the
 *   first receipt and never takes another Finding.
 * - There is no way to list, count or read sealed content. An empty queue, a
 *   queue with nothing due yet and an already emptied one give the same answer,
 *   which also leaves no trace in the store. Errors carry a code and fixed text.
 *
 * Internal port: not re-exported by persistence/index.ts.
 */
import { DEFAULT_WORK_LIMIT, validateFindingRecord } from "../contracts/canonical/index.js";
import {
  ISO_INSTANT_PATTERN, OPERATION_REF_PATTERN, PersistenceError,
  type ErrorInfo, type OperationReceipt, type OperationRef, type OperationsOptions, type OperationStatus,
  type StoreReader, type StoreTransaction,
} from "../persistence/contracts.js";
import {
  claimIntake, consumeDueIntakeFindings, intakeClaim, settleIntake, type IntakeClaim,
} from "../persistence/intake-state.js";
import { canonicalDigest } from "../persistence/jcs.js";
import { resolveLimits } from "../persistence/limits.js";
import { applyIntakeCreate, verifyOperationReceipt } from "../persistence/operations.js";
import {
  authorizeIntakeAction, canonicalIntakeRequest, intakeRequestDigest, type IntakeIdentity,
} from "./identity.js";

const ACTION = "intake.release";

/** The rules a release claim is bound to. Changing them must change the version, and with it the digest. */
const RELEASE_VERSION = "intake-release-v1";
const RELEASE_POLICY_DIGEST = canonicalDigest({ action: ACTION, version: RELEASE_VERSION, order: "oldest-due-first", limit: 1 });

const SEALED_AT_PREFIX = "urn:tessera:intake-sealed-at:";

/** The evidenceRef of a released Finding's history event: names when it was sealed, and nothing else about the seal. */
export function sealedAtEvidenceRef(sealedAt: string): string {
  return SEALED_AT_PREFIX + instant(sealedAt);
}

export interface IntakeReleaseOptions {
  readonly store: OperationsOptions["store"];
  readonly authorizer: OperationsOptions["authorizer"];
  /** Trusted UTC clock of the host. Read inside each transaction attempt, after the writer lock. */
  readonly clock?: OperationsOptions["clock"];
  readonly limits?: OperationsOptions["limits"];
  readonly workLimit?: number;
}

export interface IntakeReleaseRequest {
  readonly operationRef: OperationRef;
}

export type IntakeReleaseResult =
  | { readonly status: "succeeded"; readonly operationRef: OperationRef; readonly replayed: boolean; readonly receipt: OperationReceipt }
  /** Nothing was released or recorded. The reference stays free and may be used again later. */
  | { readonly status: "nothing-due"; readonly operationRef: OperationRef }
  | {
    readonly status: Exclude<OperationStatus, "succeeded">;
    /** null when the request carried no valid reference. */
    readonly operationRef: OperationRef | null;
    readonly error: ErrorInfo;
  };

export interface IntakeReleaseService {
  /**
   * Releases the oldest due Finding. Never throws. After "unavailable" the
   * outcome may be unknown: repeat the same reference to learn or finish it.
   */
  release(actor: unknown, capability: unknown, request: unknown): Promise<IntakeReleaseResult>;
}

type Released = Extract<IntakeReleaseResult, { status: "succeeded" }>;

function instant(value: unknown): string {
  if (typeof value !== "string" || !ISO_INSTANT_PATTERN.test(value)
    || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) {
    throw new PersistenceError("integrity", "Invalid instant");
  }
  return value;
}

function referenceOf(input: unknown): string {
  const invalid = (): PersistenceError => new PersistenceError("invalid-request", "Invalid release request");
  if (input === null || typeof input !== "object" || Array.isArray(input)) throw invalid();
  // Closed: a caller cannot supply a time, a seal id or any other selector.
  if (Reflect.ownKeys(input).some(key => key !== "operationRef")) throw invalid();
  const ref: unknown = Object.getOwnPropertyDescriptor(input, "operationRef")?.value;
  if (typeof ref !== "string" || !OPERATION_REF_PATTERN.test(ref)) throw invalid();
  return ref;
}

/** Sealed content, authorizer text and store details never leave: only the code does. */
function failure(operationRef: string | null, cause: unknown): IntakeReleaseResult {
  const error = new PersistenceError(cause instanceof PersistenceError ? cause.code : "internal", "Intake release failed");
  return { status: error.status, operationRef, error: error.toInfo() };
}

/** The committed result of a settled claim, checked against the receipt pinned on it. */
async function settledResult(reader: StoreReader, claim: IntakeClaim, identity: IntakeIdentity): Promise<Released> {
  const entry = await reader.operation(claim.operationRef);
  // Claim, publication and settlement commit together, so a lone claim is a broken one.
  if (claim.settledAt === null || claim.receiptDigest === undefined || entry === null) {
    throw new PersistenceError("incomplete", "Incomplete release");
  }
  const receipt = await verifyOperationReceipt(reader, entry);
  if (receipt.actorId !== identity.actorId || receipt.capabilityId !== identity.capabilityId
    || canonicalDigest(receipt) !== claim.receiptDigest) {
    throw new PersistenceError("incomplete", "Release receipt does not match its claim");
  }
  return { status: "succeeded", operationRef: claim.operationRef, replayed: true, receipt };
}

export function createIntakeRelease(options: IntakeReleaseOptions): IntakeReleaseService {
  const { store, authorizer, clock = () => new Date().toISOString(), workLimit = DEFAULT_WORK_LIMIT } = options;
  const limits = resolveLimits(options.limits);
  if (!Number.isSafeInteger(workLimit) || workLimit < 1) throw new RangeError("workLimit must be a positive safe integer");

  async function attempt(tx: StoreTransaction, operationRef: string, requestDigest: string,
    actor: unknown, capability: unknown, identity: IntakeIdentity, at: string): Promise<Released | null> {
    const { outcome, claim } = await claimIntake(tx, { operationRef, requestDigest, at });
    if (outcome === "existing") return settledResult(tx, claim, identity);
    // An imported or ordinary operation already owns this name. Take nothing for it.
    if (await tx.operation(operationRef) !== null) {
      throw new PersistenceError("operation-ref-reused", "Reference belongs to a different request");
    }

    const [due] = await consumeDueIntakeFindings(tx, { now: at, limit: 1 });
    if (due === undefined) return null;
    const checked = validateFindingRecord(due.payload);
    if (!checked.valid) throw new PersistenceError("integrity", "Sealed payload is not a Finding Record");
    const evidenceRef = sealedAtEvidenceRef(due.sealedAt);
    if (due.sealedAt > at) throw new PersistenceError("integrity", "The clock is behind the seal time");

    const record = checked.value;
    const { receipt } = await applyIntakeCreate(tx, {
      operationRef, type: "records.create", records: [record], expectedHeads: { [record.findingId]: null }, evidenceRef,
    }, {
      authorizer, actor, capability, action: ACTION, identity, limits, workLimit,
      // Authorize at publication time, but never at a time before the one the embargo was checked at.
      clock: () => {
        const now = instant(clock());
        if (now < at) throw new PersistenceError("unavailable", "The clock moved backwards");
        return now;
      },
    });
    await settleIntake(tx, { operationRef, requestDigest, at: receipt.committedAt, receiptDigest: canonicalDigest(receipt) });
    return { status: "succeeded", operationRef, replayed: false, receipt };
  }

  return Object.freeze<IntakeReleaseService>({
    async release(actor, capability, request) {
      let operationRef: string | null = null;
      try {
        const ref = operationRef = referenceOf(request);
        const identity = authorizeIntakeAction(authorizer, actor, capability, ACTION, instant(clock()));
        const requestDigest = intakeRequestDigest(canonicalIntakeRequest(ACTION, identity, {
          path: `release/${ref}`, scannerVersion: RELEASE_VERSION, policyDigest: RELEASE_POLICY_DIGEST,
        }));
        /** A queued writer, a retry or a read-back may outlive the grant: decide again, at the current time. */
        const authorized = (): string => {
          const at = instant(clock());
          const current = authorizeIntakeAction(authorizer, actor, capability, ACTION, at);
          if (current.actorId !== identity.actorId || current.capabilityId !== identity.capabilityId) {
            throw new PersistenceError("denied", "Release identity changed");
          }
          return at;
        };

        const nothingDue = new Error("nothing due");
        let completed = false;
        try {
          return await store.transact(async tx => {
            completed = false;
            const result = await attempt(tx, ref, requestDigest, actor, capability, identity, authorized());
            // Roll the claim back too: an empty answer must not be recorded.
            if (result === null) throw nothingDue;
            completed = true;
            return result;
          });
        } catch (cause) {
          if (cause === nothingDue) return { status: "nothing-due", operationRef: ref };
          if (!completed) throw cause;
          // The COMMIT reply was lost. Only a verified durable receipt is success. Never repeat the write here.
          try {
            const found = await store.read(async reader => {
              authorized();
              const claim = await intakeClaim(reader, ref);
              if (claim === null) return null;
              if (claim.requestDigest !== requestDigest) {
                throw new PersistenceError("operation-ref-reused", "Reference belongs to a different request");
              }
              return settledResult(reader, claim, identity);
            });
            if (found !== null) return found;
          } catch (error) {
            // Neither says anything about the write, so its own failure stays the answer.
            if (!(error instanceof PersistenceError) || (error.code !== "unavailable" && error.code !== "denied")) throw error;
          }
          throw cause;
        }
      } catch (cause) {
        return failure(operationRef, cause);
      }
    },
  });
}
