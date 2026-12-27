/**
 * Atomic publication of one completed intake inspection. The inspection itself
 * runs elsewhere; this port accepts only its bounded projection and a current
 * claim lease. Public records, sealed Findings, the durable receipt and claim
 * settlement commit or roll back together.
 */
import { DEFAULT_WORK_LIMIT, validateFindingRecord } from "../contracts/canonical/index.js";
import {
  OPERATION_REF_PATTERN, PersistenceError,
  type ErrorInfo, type OperationReceipt, type OperationStatus, type OperationsOptions,
  type StoreReader, type StoreTransaction,
} from "../persistence/contracts.js";
import {
  claimIntake, intakeClaim, sealIntakeFinding,
} from "../persistence/intake-state.js";
import { canonicalDigest } from "../persistence/jcs.js";
import { checkRecordSize, checkWriteRequest, measureCanonicalBytes, resolveLimits, type PersistenceLimits } from "../persistence/limits.js";
import { batchEvidence } from "../persistence/manifest-parts.js";
import { applyIntakeCreate, verifyOperationReceipt } from "../persistence/operations.js";
import {
  authorizeIntakeAction, canonicalIntakeRequest, intakeRequestDigest,
  type IntakeEmbargo, type IntakeIdentity,
} from "./identity.js";
import type { IntakeProjection } from "./projection.js";

const ACTION = "intake.run";

export interface IntakePublicationOptions {
  readonly store: OperationsOptions["store"];
  readonly authorizer: OperationsOptions["authorizer"];
  readonly clock?: OperationsOptions["clock"];
  readonly limits?: OperationsOptions["limits"];
  readonly workLimit?: number;
}

export interface IntakePublicationRequest {
  readonly operationRef: string;
  readonly path: string;
  readonly scannerVersion: string;
  readonly policyDigest: string;
  readonly totalBytes?: bigint;
  readonly embargo?: IntakeEmbargo | null;
  readonly projection: IntakeProjection;
  readonly owner: string;
  readonly fence: number;
}

export type IntakePublicationResult =
  | { readonly status: "succeeded"; readonly operationRef: string; readonly replayed: boolean; readonly receipt: OperationReceipt }
  | { readonly status: Exclude<OperationStatus, "succeeded">; readonly operationRef: string | null; readonly error: ErrorInfo };

export interface IntakePublicationService {
  publish(actor: unknown, capability: unknown, request: unknown): Promise<IntakePublicationResult>;
}

const isInstant = (value: string): boolean => typeof value === "string"
  && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;

function instant(value: string, previous?: string): string {
  if (!isInstant(value) || (previous !== undefined && value < previous)) {
    throw new PersistenceError("unavailable", "Invalid publication clock");
  }
  return value;
}

function safeFailure(cause: unknown): PersistenceError {
  const allowed = cause instanceof PersistenceError ? cause.code : "internal";
  return new PersistenceError(allowed, "Intake publication failed");
}

function requestOf(value: unknown): IntakePublicationRequest {
  const invalid = () => new PersistenceError("invalid-request", "Invalid intake publication request");
  if (value === null || typeof value !== "object" || Array.isArray(value)
    || Reflect.ownKeys(value).some(key => !["operationRef", "path", "scannerVersion", "policyDigest", "totalBytes", "embargo", "projection", "owner", "fence"].includes(String(key)))) throw invalid();
  const given = value as Record<string, unknown>;
  if (typeof given.operationRef !== "string" || !OPERATION_REF_PATTERN.test(given.operationRef)
    || typeof given.path !== "string" || typeof given.scannerVersion !== "string"
    || typeof given.policyDigest !== "string" || (given.totalBytes !== undefined && typeof given.totalBytes !== "bigint")
    || (given.embargo !== undefined && given.embargo !== null && typeof given.embargo !== "object")
    || typeof given.owner !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(given.owner)
    || !Number.isSafeInteger(given.fence) || (given.fence as number) < 1
    || given.projection === null || typeof given.projection !== "object") throw invalid();
  return given as unknown as IntakePublicationRequest;
}

function validateProjection(projection: IntakeProjection, limits: PersistenceLimits) {
  if (!Array.isArray(projection.publicRecords) || projection.publicRecords.length < 3
    || !Array.isArray(projection.sealed) || typeof projection.overflow !== "boolean") {
    throw new PersistenceError("invalid-request", "Invalid intake projection");
  }
  const records = [...projection.publicRecords];
  const expectedHeads: Record<string, null> = Object.create(null);
  for (const record of records) {
    if (record === null || typeof record !== "object") throw new PersistenceError("invalid-request", "Invalid intake projection");
    const subject = record.recordType === "source" ? record.sourceId
      : record.recordType === "package-manifest" ? record.manifestId
      : record.recordType === "intake-disposition" ? record.intakeId
      : record.recordType === "finding" ? record.findingId : null;
    if (typeof subject !== "string" || Object.hasOwn(expectedHeads, subject)) throw new PersistenceError("invalid-request", "Invalid intake projection");
    expectedHeads[subject] = null;
  }
  for (const row of projection.sealed) {
    if (!row || typeof row !== "object" || !isInstant(row.releaseAt) || !row.payload
      || row.payload.recordType !== "finding" || typeof row.payload.findingId !== "string"
      || Object.hasOwn(expectedHeads, row.payload.findingId)) throw new PersistenceError("invalid-request", "Invalid intake projection");
    checkRecordSize(row.payload, limits);
    if (!validateFindingRecord(row.payload).valid) throw new PersistenceError("invalid-record", "Invalid sealed Finding");
    expectedHeads[row.payload.findingId] = null;
  }
}

type PublicRecord = IntakeProjection["publicRecords"][number];

function create(operationRef: string, records: PublicRecord[], evidenceRef: string | null = null) {
  const expectedHeads = Object.fromEntries(records.map(r => {
    const subject = r.recordType === "source" ? r.sourceId : r.recordType === "package-manifest" ? r.manifestId
      : r.recordType === "intake-disposition" ? r.intakeId : r.findingId;
    return [subject, null];
  }));
  return { operationRef, type: "records.create" as const, records, expectedHeads, evidenceRef };
}

// Include the actual envelope, null heads, delimiters and quoting. Split
// oversized groups only, never a single record. Job 3 checks every create.
function* findingWrites(records: PublicRecord[], ref: string, limits: PersistenceLimits):
    Generator<ReturnType<typeof create>> {
  function* split(start: number, end: number): Generator<ReturnType<typeof create>> {
    const write = create("facts:" + canonicalDigest([ref, records[start].revisionId]), records.slice(start, end));
    if (end - start > 1 && measureCanonicalBytes(write, limits.maxRequestBytes, limits.maxDepth) > limits.maxRequestBytes) {
      const mid = start + Math.floor((end - start) / 2);
      yield* split(start, mid);
      yield* split(mid, end);
    } else {
      checkWriteRequest(write, limits);
      yield write;
    }
  }
  for (let i = 0; i < records.length; i += limits.maxRecordsPerOperation) {
    yield* split(i, Math.min(records.length, i + limits.maxRecordsPerOperation));
  }
}

function failure(ref: string | null, cause: unknown): IntakePublicationResult {
  const error = safeFailure(cause);
  return { status: error.status, operationRef: ref, error: error.toInfo() };
}

function replay(reader: StoreReader, claim: Awaited<ReturnType<typeof intakeClaim>>, identity: IntakeIdentity) {
  if (claim === null || claim.settledAt === null || claim.receiptDigest === undefined) {
    throw new PersistenceError("incomplete", "Intake publication claim is incomplete");
  }
  return reader.operation(claim.operationRef).then(async entry => {
    if (entry === null || entry.actorId !== identity.actorId || entry.capabilityId !== identity.capabilityId) {
      throw new PersistenceError("incomplete", "Intake publication receipt is missing");
    }
    const receipt = await verifyOperationReceipt(reader, entry);
    if (canonicalDigest(receipt) !== claim.receiptDigest) throw new PersistenceError("incomplete", "Intake publication receipt does not match");
    return { status: "succeeded" as const, operationRef: claim.operationRef, replayed: true, receipt };
  });
}

export function createIntakePublication(options: IntakePublicationOptions): IntakePublicationService {
  const { store, authorizer, clock = () => new Date().toISOString(), workLimit = DEFAULT_WORK_LIMIT } = options;
  const limits = resolveLimits(options.limits);
  if (!Number.isSafeInteger(workLimit) || workLimit < 1) throw new RangeError("workLimit must be positive");

  return Object.freeze({
    async publish(actor: unknown, capability: unknown, request: unknown): Promise<IntakePublicationResult> {
      let ref: string | null = null;
      let committed = false;
      let expectedDigest: string | undefined;
      try {
        const given = requestOf(request);
        ref = given.operationRef;
        const at = instant(clock());
        const identity = authorizeIntakeAction(authorizer, actor, capability, ACTION, at);
        const canonical = canonicalIntakeRequest(ACTION, identity, {
          path: given.path, scannerVersion: given.scannerVersion, policyDigest: given.policyDigest,
          ...(given.totalBytes === undefined ? {} : { totalBytes: given.totalBytes }),
          ...(given.embargo == null ? {} : { embargo: given.embargo }),
        });
        const digest = intakeRequestDigest(canonical);
        expectedDigest = digest;
        validateProjection(given.projection, limits);
        const receipt = await store.transact(async tx => {
          const now = instant(clock(), at);
          const current = authorizeIntakeAction(authorizer, actor, capability, ACTION, now);
          if (current.actorId !== identity.actorId || current.capabilityId !== identity.capabilityId) throw new PersistenceError("denied", "Intake identity changed");
          const claim = await intakeClaim(tx, ref!);
          if (claim === null || claim.requestDigest !== digest) throw new PersistenceError("operation-ref-reused", "Intake claim does not match");
          if (claim.settledAt !== null) return replay(tx, claim, identity);
          await claimIntake.lease.assert(tx, { operationRef: ref!, requestDigest: digest, owner: given.owner, fence: given.fence, at: now });
          // A single commit boundary hides every prefix, including its ledger
          // entries. Each create still passes Job 3 validation independently.
          let last = now;
          let renewed = now;
          const options = { authorizer, actor, capability, action: ACTION, identity, limits, workLimit,
            clock: () => last = instant(clock(), last) } as const;
          async function renew() {
            if (Date.parse(last) - Date.parse(renewed) >= 20_000) {
              await claimIntake.lease.renew(tx, { operationRef: ref!, requestDigest: digest,
                owner: given.owner, fence: given.fence, at: last });
              renewed = last;
            }
          }
          for (const row of given.projection.sealed) {
            await sealIntakeFinding(tx, { sealId: row.payload.findingId, operationRef: ref!, payload: row.payload,
              sealedAt: last, releaseAt: row.releaseAt, requestDigest: digest, owner: given.owner, fence: given.fence });
            last = instant(clock(), last);
            await renew();
          }
          const [source, first, disposition, ...findings] = given.projection.publicRecords;
          const all = [first, ...(given.projection.continuations ?? [])];
          if ((all.length > 1 || disposition.schemaVersion === "2") &&
              (disposition.schemaVersion !== "2" || all.length < 2 || disposition.partRevisionIds?.length !== all.length ||
               all.some((page, i) => page.recordType !== "package-manifest" ||
                 page.revisionId !== disposition.partRevisionIds![i] || page.sourceId !== source.sourceId))) {
            throw new PersistenceError("invalid-record", "Invalid manifest pins");
          }
          // Keep the ordinary v1 receipt in one operation whenever possible.
          const compact = all.length === 1 && findings.length + 3 <= limits.maxRecordsPerOperation
            ? create(ref!, [source, first, ...findings, disposition]) : undefined;
          let write;
          if (compact && measureCanonicalBytes(compact, limits.maxRequestBytes, limits.maxDepth) <= limits.maxRequestBytes) {
            write = compact;
          } else {
            const digests: string[] = [];
            for (const [i, page] of all.entries()) {
              const part = create("part:" + canonicalDigest([ref, page.revisionId]), i ? [page] : [source, page]);
              const result = await applyIntakeCreate(tx, part, options);
              // v2 already commits all page revisions in its own ordered digest.
              if (all.length === 1) digests.push(result.receipt.requestDigest);
              await renew();
            }
            for (const batch of findingWrites(findings, ref!, limits)) {
              const result = await applyIntakeCreate(tx, batch, options);
              digests.push(result.receipt.requestDigest);
              await renew();
            }
            write = create(ref!, [disposition], digests.length ? batchEvidence(digests) : null);
          }
          const applied = await applyIntakeCreate(tx, write, options);
          committed = true;
          await claimIntake.lease.settle(tx, { operationRef: ref!, requestDigest: digest, owner: given.owner,
            fence: given.fence, at: applied.receipt.committedAt, receiptDigest: canonicalDigest(applied.receipt) });
          return { ...applied, replayed: false };
        });
        return receipt;
      } catch (cause) {
        // A lost COMMIT response may be resolved only by reauthorization and receipt verification.
        if (committed && ref !== null) {
          try {
            const at = instant(clock());
            const identity = authorizeIntakeAction(authorizer, actor, capability, ACTION, at);
            const found = await store.read(async reader => {
              const claim = await intakeClaim(reader, ref!);
              if (claim === null || claim.requestDigest !== expectedDigest) return null;
              return replay(reader, claim, identity);
            });
            if (found) return found;
          } catch { /* retain the original fixed failure */ }
        }
        return failure(ref, cause);
      }
    },
  });
}
