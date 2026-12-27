import { DEFAULT_WORK_LIMIT, validateCanonicalRecord } from "../contracts/canonical/index.js";
import { authorizeIntakeAction, authorizedIntakeReplay, isIntakeAction, type IntakeAction } from "../intake/identity.js";
import {
  ACTOR_ID_PATTERN, CAPABILITY_ID_PATTERN,
  EVIDENCE_REF_MAX_LENGTH, EVIDENCE_REF_PATTERN, HISTORY_EVENT_TYPE, MAX_PAGE,
  OPERATION_ACTION, OPERATION_REF_PATTERN, OPERATION_TYPES, PersistenceError,
  previousRevisionOf, subjectIdOf,
  type ActorId, type CanonicalRecord, type LedgerEntry, type OperationLookup, type OperationReceipt,
  type OperationResult, type OperationsOptions, type OperationsService, type RevisionId, type RevisionRef,
  type Store, type StoreReader, type StoreTransaction, type WriteRequest,
} from "./contracts.js";
import { canonicalDigest, canonicalize } from "./jcs.js";
import { checkWriteRequest, resolveLimits, type PersistenceLimits } from "./limits.js";
import { batchCount, batchEvidence, readParts } from "./manifest-parts.js";
import { validateWriteSet } from "./validation.js";

type AppliedOperation = Extract<OperationResult, { status: "succeeded" }>;

export function requestDigest(actorId: ActorId, request: WriteRequest): string {
  return canonicalDigest({ actorId, request: { ...request, evidenceRef: request.evidenceRef ?? null } });
}

function invalid(message: string): never {
  throw new PersistenceError("invalid-request", message);
}

function reference(input: unknown): string {
  if (!input || typeof input !== "object" || Array.isArray(input)) invalid("Expected a write request");
  const proto = Object.getPrototypeOf(input);
  if (proto !== Object.prototype && proto !== null) invalid("Expected a plain object");
  const ref = Object.getOwnPropertyDescriptor(input, "operationRef")?.value;
  if (typeof ref !== "string" || !OPERATION_REF_PATTERN.test(ref)) invalid("Invalid operation reference");
  return ref;
}

// Called only on a private copy parsed from bounded canonical JSON.
function validate(request: WriteRequest, ref: string): RevisionRef[] {
  const { type, records, expectedHeads, evidenceRef } = request;
  const keys = ["operationRef", "type", "records", "expectedHeads", "evidenceRef"];
  if (request.operationRef !== ref || Object.keys(request).some(key => !keys.includes(key))
    || !OPERATION_TYPES.includes(type) || !Array.isArray(records) || !records.length
    || !expectedHeads || typeof expectedHeads !== "object" || Array.isArray(expectedHeads)) {
    invalid("Invalid write request shape");
  }
  if (evidenceRef != null && (typeof evidenceRef !== "string"
    || evidenceRef.length > EVIDENCE_REF_MAX_LENGTH || !EVIDENCE_REF_PATTERN.test(evidenceRef))) {
    invalid("Invalid evidence reference");
  }
  const subjects = new Set<string>();
  const ids = new Set<string>();
  const revisions: RevisionRef[] = [];
  for (const [index, record] of records.entries()) {
    const result = validateCanonicalRecord(record);
    if (!result.valid) {
      throw new PersistenceError("invalid-record", "Invalid canonical record", {
        issues: result.errors.map(({ path, keyword }) => ({ path: "/records/" + index + path, keyword })),
      });
    }
    const subjectId = subjectIdOf(record);
    const previousRevisionId = previousRevisionOf(record);
    const { recordType, revisionId } = record;
    if (subjects.has(subjectId) || ids.has(revisionId)) invalid("Duplicate subject or revision");
    subjects.add(subjectId);
    ids.add(revisionId);
    if (!Object.hasOwn(expectedHeads, subjectId) || expectedHeads[subjectId] !== previousRevisionId
      || (type === "records.create") !== (previousRevisionId === null)) {
      invalid("Expected head must match the operation and predecessor");
    }
    revisions.push({ recordType, subjectId, revisionId, previousRevisionId });
  }
  if (Object.keys(expectedHeads).length !== subjects.size) invalid("Unexpected head entry");
  return revisions;
}

function failure(operationRef: string | null, cause: unknown): OperationResult {
  const error = cause instanceof PersistenceError ? cause
    : new PersistenceError("internal", "Operation failed");
  return { status: error.status, operationRef, error: error.toInfo() };
}

function reused(): PersistenceError {
  return new PersistenceError("operation-ref-reused", "Reference belongs to a different request");
}

function incomplete(): PersistenceError {
  return new PersistenceError("incomplete", "Stored operation has incomplete effects");
}

async function verified(reader: StoreReader, entry: LedgerEntry, expand = true): Promise<OperationReceipt> {
  const { sequence: _, ...receipt } = entry;
  const { revisions, events, operationRef } = receipt;
  if (!revisions.length || events.last - events.first + 1 !== revisions.length) throw incomplete();
  const records: CanonicalRecord[] = [];
  const expectedHeads: Record<string, RevisionId | null> = Object.create(null);
  let evidenceRef: string | null = null;
  for (let i = 0; i < revisions.length; i += MAX_PAGE) {
    const batch = revisions.slice(i, i + MAX_PAGE);
    const ids = await reader.existingRevisions(batch.map(r => r.revisionId));
    const page = await reader.listEvents(events.first + i - 1, batch.length);
    const rows = await reader.listRevisions(events.first + i - 1, batch.length);
    if (page.length !== batch.length || rows.length !== batch.length) throw incomplete();
    for (const [j, target] of batch.entries()) {
      const row = rows[j];
      const sequence = events.first + i + j;
      if (sequence === events.first) evidenceRef = page[j].evidenceRef;
      const expected = {
        sequence, operationRef, target, actorId: receipt.actorId, capabilityId: receipt.capabilityId,
        at: receipt.committedAt, type: HISTORY_EVENT_TYPE[receipt.type], outcome: "succeeded", evidenceRef,
      };
      if (!ids.has(target.revisionId) || row.sequence !== sequence || row.operationRef !== operationRef
        || row.revisionId !== target.revisionId || row.subjectId !== target.subjectId
        || row.recordType !== target.recordType || row.previousRevisionId !== target.previousRevisionId
        || row.sha256 !== canonicalDigest(row.record) || canonicalize(page[j]) !== canonicalize(expected)) {
        throw incomplete();
      }
      if (expand && row.record?.recordType === "intake-disposition" && row.record.schemaVersion === "2") {
        for (const part of await readParts(reader, row.record)) {
          const operation = await reader.operation(part.operationRef);
          if (!operation || !operation.revisions.some(r => r.revisionId === part.revisionId)) throw incomplete();
          await verified(reader, operation, false);
        }
      }
      records.push(row.record);
      expectedHeads[target.subjectId] = target.previousRevisionId;
    }
  }
  if (expand && records.length === 1 && records[0].recordType === "intake-disposition") {
    const count = batchCount(evidenceRef, entry.sequence);
    const digests: string[] = [];
    let cursor = entry.sequence - count - 1;
    while (digests.length < count) {
      const page = await reader.listOperations(cursor, Math.min(MAX_PAGE, count - digests.length));
      if (!page.length) throw incomplete();
      for (const op of page) {
        if (op.sequence !== ++cursor || op.actorId !== entry.actorId || op.capabilityId !== entry.capabilityId) throw incomplete();
        const stored = await reader.operation(op.operationRef);
        if (!stored || canonicalize(op) !== canonicalize(stored)) throw incomplete();
        digests.push((await verified(reader, op, false)).requestDigest);
      }
    }
    if (count && batchEvidence(digests) !== evidenceRef) throw incomplete();
  }
  // Bind even a consistent change to every event's evidence to the original request.
  if (receipt.requestDigest !== requestDigest(receipt.actorId, {
    operationRef, type: receipt.type, records, expectedHeads, evidenceRef,
  })) throw incomplete();
  return receipt;
}

async function replay(reader: StoreReader, entry: LedgerEntry, digest: string): Promise<AppliedOperation> {
  if (entry.requestDigest !== digest) throw reused();
  return { status: "succeeded", operationRef: entry.operationRef, replayed: true,
    receipt: await verified(reader, entry) };
}

function overBudget(error: PersistenceError): boolean {
  const issues = error.details?.issues;
  return Array.isArray(issues) && issues.some(entry => entry !== null && typeof entry === "object"
    && !Array.isArray(entry) && entry.keyword === "validation-budget-exceeded");
}

async function apply(tx: StoreTransaction, request: WriteRequest,
  identity: Pick<OperationReceipt, "actorId" | "capabilityId" | "requestDigest" | "revisions">,
  committedAt: string, limits: PersistenceLimits, workLimit: number): Promise<AppliedOperation> {
  const { operationRef, type, records } = request;
  const { revisions, actorId, capabilityId } = identity;
  const entry = await tx.operation(operationRef);
  if (entry) return replay(tx, entry, identity.requestDigest);

  // Limits and budgets come first: a request too large to validate is invalid
  // even when its heads are stale. Any other validation issue waits behind the
  // conflict checks, whose answer tells the caller to refresh and try again.
  let issue: PersistenceError | undefined;
  try {
    await validateWriteSet(tx, records, limits, workLimit);
  } catch (error) {
    if (!(error instanceof PersistenceError) || error.code !== "invalid-record" || overBudget(error)) throw error;
    issue = error;
  }

  if ((await tx.existingRevisions(revisions.map(r => r.revisionId))).size) {
    throw new PersistenceError("revision-exists", "Revision already stored");
  }
  const heads = await tx.heads(revisions.map(r => r.subjectId));
  for (const [index, revision] of revisions.entries()) {
    const head = heads.get(revision.subjectId);
    const actual = head?.revisionId ?? null;
    const expected = revision.previousRevisionId;
    if (actual !== expected || (head && head.recordType !== revision.recordType)) {
      throw new PersistenceError("stale-revision", "Subject head changed", { index, expected, actual });
    }
  }

  if (issue) throw issue;
  const counts = await tx.counts();
  const events = { first: counts.events + 1, last: counts.events + records.length };
  const receipt = { ...identity, operationRef, type, committedAt, events };
  await tx.appendRevisions(records.map((record, i) => ({
    ...revisions[i], sequence: counts.revisions + i + 1, operationRef, record, sha256: canonicalDigest(record),
  })));
  await tx.appendEvents(revisions.map((target, i) => ({
    sequence: events.first + i, operationRef, actorId, capabilityId, target,
    type: HISTORY_EVENT_TYPE[type], at: committedAt, outcome: "succeeded" as const,
    evidenceRef: request.evidenceRef ?? null,
  })));
  await tx.appendOperation({ ...receipt, sequence: counts.operations + 1 });
  return { status: "succeeded", operationRef, replayed: false, receipt };
}

/** Internal service port. Not re-exported by persistence/index.ts. */
export interface IntakeCreateOptions {
  readonly authorizer: OperationsOptions["authorizer"];
  readonly actor: unknown;
  readonly capability: unknown;
  readonly action: IntakeAction;
  /** Identity captured from the service's earlier authenticated decision. */
  readonly identity: Pick<OperationReceipt, "actorId" | "capabilityId">;
  readonly clock?: OperationsOptions["clock"];
  readonly limits?: OperationsOptions["limits"];
  readonly workLimit?: number;
}

// Private state and validation paths can contain embargoed content. Neither
// backend/authorizer text nor details (including paths and head IDs) cross this port.
function intakeFailure(cause: unknown): PersistenceError {
  return new PersistenceError(cause instanceof PersistenceError ? cause.code : "internal", "Intake operation failed");
}

/**
 * Apply a bounded records.create inside the service's live writer transaction.
 * The caller authenticates before starting work, captures identity, and calls
 * this with the same actor/capability at commit, on every transaction retry.
 * Authorization uses only a registered intake action and empty targets; it is
 * required even for replay. No records grant is substituted for a missing action.
 *
 * Await this and all private state writes in that same transaction. Let every
 * failure escape its callback: this function throws rather than returning a
 * failed OperationResult, so staged claims, seals and public effects roll back
 * together. It never starts a transaction, waits for a deadline, or reconciles
 * an uncertain COMMIT. The service owns those policies and the private claim's
 * request digest; receipts retain Job 3's public requestDigest/archive format.
 */
export async function applyIntakeCreate(tx: StoreTransaction, input: unknown,
  options: IntakeCreateOptions): Promise<AppliedOperation> {
  try {
    const { action, actor, capability, authorizer, identity, clock = () => new Date().toISOString(),
      workLimit = DEFAULT_WORK_LIMIT } = options;
    if (!isIntakeAction(action)) throw new PersistenceError("denied", "Intake action denied");
    const limits = resolveLimits(options.limits);
    if (!Number.isSafeInteger(workLimit) || workLimit < 1) invalid("Invalid validation work limit");
    const ref = reference(input);
    checkWriteRequest(input, limits);
    const request: WriteRequest = JSON.parse(canonicalize(input));
    if (request.type !== "records.create") invalid("Intake requires records.create");
    const revisions = validate(request, ref);
    const { actorId, capabilityId } = identity;
    if (typeof actorId !== "string" || !ACTOR_ID_PATTERN.test(actorId)
      || typeof capabilityId !== "string" || !CAPABILITY_ID_PATTERN.test(capabilityId)) {
      throw new PersistenceError("denied", "Intake identity denied");
    }
    // Shared with every replay/status check on this action: no records grant is
    // ever substituted for a missing or unregistered intake.run/intake.release.
    const at = clock();
    const current = authorizeIntakeAction(authorizer, actor, capability, action, at);
    if (current.actorId !== actorId || current.capabilityId !== capabilityId) {
      throw new PersistenceError("denied", "Intake identity denied");
    }
    const entry = await tx.operation(ref);
    if (entry && (entry.actorId !== actorId || entry.capabilityId !== capabilityId)) throw reused();
    return await apply(tx, request, { actorId, capabilityId, revisions,
      requestDigest: requestDigest(actorId, request) }, at, limits, workLimit);
  } catch (cause) {
    throw intakeFailure(cause);
  }
}

/**
 * Internal receipt integrity check, including the original evidenceRef. No
 * authorization is implied: the service must authorize before looking up a
 * public receipt for its private claim, and compare its expected digest/identity.
 * Usable in a read snapshot after an uncertain commit; never writes or retries.
 */
export async function verifyOperationReceipt(reader: StoreReader, entry: LedgerEntry): Promise<OperationReceipt> {
  try {
    return await verified(reader, entry);
  } catch (cause) {
    throw intakeFailure(cause);
  }
}

/** Internal service port for a status or replay check of one intake.run/intake.release operation. */
export interface IntakeReplayOptions {
  readonly authorizer: OperationsOptions["authorizer"];
  readonly actor: unknown;
  readonly capability: unknown;
  readonly action: IntakeAction;
  readonly operationRef: string;
  /** The requestDigest the caller's canonical bounded request computes; see src/intake/identity.ts. */
  readonly requestDigest: string;
  readonly clock?: OperationsOptions["clock"];
}

/**
 * A status or replay check of one intake operation reference, on one read
 * snapshot. Requires a fresh intake.run/intake.release grant first -- the
 * same gate applyIntakeCreate enforces before work -- then looks up the
 * ledger entry and, when present, verifies it against `requestDigest`.
 * Returns null only when nothing has been recorded yet for the reference,
 * so a caller that lost a COMMIT reply can safely tell "never started" from
 * "already committed" without retrying a blind write.
 */
export async function verifyIntakeOperation(reader: StoreReader, options: IntakeReplayOptions): Promise<OperationReceipt | null> {
  try {
    const { authorizer, actor, capability, action, operationRef, requestDigest: digest,
      clock = () => new Date().toISOString() } = options;
    return await authorizedIntakeReplay(reader, authorizer, actor, capability, action, clock(), operationRef, digest, verified);
  } catch (cause) {
    throw intakeFailure(cause);
  }
}

function reservedIntakeType(recordType: unknown): boolean {
  return recordType === "intake-disposition" || recordType === "finding";
}

async function commit(store: Store, ref: string, digest: string,
  work: (tx: StoreTransaction) => Promise<OperationResult>): Promise<OperationResult> {
  let completed = false;
  try {
    return await store.transact(async tx => {
      completed = false;
      const result = await work(tx);
      completed = true;
      return result;
    });
  } catch (cause) {
    // A lost COMMIT response can follow a successful callback. Only a
    // matching durable receipt confirms success. Never retry a blind append.
    if (completed) {
      try {
        return await store.read(async reader => {
          const entry = await reader.operation(ref);
          return entry ? replay(reader, entry, digest) : failure(ref, cause);
        });
      } catch (error) {
        // If the read-back could not reach the store either, keep the write's own
        // failure and report the read-back's SQLSTATE beside it. Any other read-back
        // result (such as incomplete effects) is the more specific answer.
        if (cause instanceof PersistenceError && error instanceof PersistenceError && error.code === "unavailable") {
          const readBack = error.details?.["sqlstate"];
          return failure(ref, readBack === undefined ? cause
            : new PersistenceError(cause.code, cause.message, { ...cause.details, readBackSqlstate: readBack }));
        }
        return failure(ref, error);
      }
    }
    return failure(ref, cause);
  }
}

async function waitForResult(work: Promise<OperationResult>, ref: string, ms: number,
  signal?: AbortSignal): Promise<OperationResult> {
  const timeout = failure(ref, new PersistenceError("timeout", "Check status for the final outcome"));
  if (signal?.aborted || ms <= 0) return timeout;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort!: () => void;
  const deadline = new Promise<OperationResult>(resolve => {
    abort = () => resolve(timeout);
    timer = setTimeout(abort, ms);
  });
  try {
    signal?.addEventListener("abort", abort, { once: true });
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

export function createOperations({ store, authorizer, limits: overrides, workLimit = DEFAULT_WORK_LIMIT,
  clock = () => new Date().toISOString(), timeoutMs = 30_000 }: OperationsOptions): OperationsService {
  const limits = resolveLimits(overrides);
  if (!Number.isSafeInteger(workLimit) || workLimit < 1) {
    throw new RangeError("workLimit must be a positive safe integer");
  }
  const pending = new Map<string, string>();

  return {
    async write(actor, capability, input, options = {}) {
      let ref: string | null = null;
      try {
        ref = reference(input);
        checkWriteRequest(input, limits);
        const request: WriteRequest = JSON.parse(canonicalize(input));
        if (request.records.some(record => reservedIntakeType(record?.recordType))) {
          throw new PersistenceError("denied", "Reserved intake record type");
        }
        const revisions = validate(request, ref);
        function authorize(at: string) {
          const decision = authorizer.authorize({
            actor, capability, action: OPERATION_ACTION[request.type], at,
            targets: revisions.map(({ recordType, subjectId }) => ({ recordType, subjectId })),
          });
          if (!decision.allowed) {
            throw new PersistenceError("denied", "Write denied", { reason: decision.reason });
          }
          return decision;
        }
        const { actorId, capabilityId } = authorize(clock());
        const digest = requestDigest(actorId, request);
        const active = pending.get(ref);
        if (active !== undefined) {
          if (active !== digest) throw reused();
          throw new PersistenceError("in-progress", "Operation already in progress");
        }
        const ms = options.timeoutMs ?? timeoutMs;
        const signal = options.signal;
        pending.set(ref, digest);
        const work = commit(store, ref, digest, tx => {
          // A queued writer or serialization retry may outlive its grant.
          const at = clock();
          const current = authorize(at);
          if (current.actorId !== actorId || current.capabilityId !== capabilityId) {
            throw new PersistenceError("denied", "Write identity changed");
          }
          return apply(tx, request, { actorId, capabilityId, revisions, requestDigest: digest }, at, limits, workLimit);
        })
          .finally(() => pending.delete(request.operationRef));
        return await waitForResult(work, ref, ms, signal);
      } catch (error) {
        return failure(ref, error);
      }
    },

    async status(ref): Promise<OperationLookup> {
      if (pending.has(ref)) return { status: "pending" };
      return store.read(async reader => {
        const entry = await reader.operation(ref);
        if (!entry) return { status: "unknown" };
        try {
          return { status: "succeeded", receipt: await verified(reader, entry) };
        } catch (error) {
          if (error instanceof PersistenceError && error.code === "incomplete") {
            return { status: "partial", error: error.toInfo() };
          }
          throw error;
        }
      });
    },
  };
}
