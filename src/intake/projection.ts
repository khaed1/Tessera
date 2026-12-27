import { randomUUID } from "node:crypto";
import { SUPPORTED_ALGORITHM } from "../contracts/index.js";
import { validateFinding, type Finding, type FindingId } from "../contracts/canonical/finding.js";
import { parsePackageManifestRecord, type ManifestId, type ManifestComponent,
  type PackageManifestRecord } from "../contracts/canonical/packages.js";
import { parseSourceRecord, type RevisionId, type SourceRecord } from "../contracts/canonical/records.js";
import { validateStatus, type IntakeDisposition } from "../contracts/canonical/status.js";
import { ISO_INSTANT_PATTERN, OPERATION_REF_PATTERN, PersistenceError } from "../persistence/contracts.js";
import { checkRecordSize, checkWriteRequest, measureCanonicalBytes, resolveLimits,
  type PersistenceLimits } from "../persistence/limits.js";
import { INTAKE_STATE_LIMITS } from "../persistence/intake-state.js";
import { PathRegistry, validateEntryPath } from "./paths.js";
import { DEFAULT_INTAKE_LIMITS, isIntakeErrorCode, type IntakeErrorCode, type IntakeLimits } from "./policy.js";
import type { IntakeScanFinding } from "./ports.js";

export interface CompletedFile {
  readonly path: string;
  readonly size: number | bigint;
  readonly sha256: string;
  readonly findings: readonly IntakeScanFinding[];
  readonly incomplete: boolean;
}

export type ProjectionInput = {
  readonly files: readonly CompletedFile[];
  readonly scannerVersion: string;
  readonly policyDigest: string;
  readonly timestamp: string;
  readonly embargoUntil?: string;
  readonly operationRef?: string;
  /** The policy the inspection ran under. Paths are re-validated against it. Defaults to `DEFAULT_INTAKE_LIMITS`. */
  readonly intakeLimits?: Pick<IntakeLimits, "maxNestingDepth" | "maxPathBytes">;
} & (
  | { outcome: "observed"; reasonCode?: null }
  | { outcome: "rejected"; reasonCode: IntakeErrorCode }
);

interface Envelope {
  schemaVersion: "1";
  revisionId: RevisionId;
  manifest: { manifestId: ManifestId; manifestRevisionId: RevisionId };
}

export interface DispositionRecord extends Envelope {
  recordType: "intake-disposition";
  intakeId: `urn:tessera:intake:${string}`;
  status: { schemaVersion: "1"; intakeDisposition: IntakeDisposition };
  profile: "process";
  scannerVersion: string;
  policyDigest: string;
}

export interface FindingRecord extends Envelope {
  recordType: "finding";
  findingId: FindingId;
  finding: Finding;
}

export interface IntakeProjection {
  publicRecords: [SourceRecord, PackageManifestRecord, DispositionRecord, ...FindingRecord[]];
  sealed: { releaseAt: string; payload: FindingRecord }[];
  overflow: boolean;
}

function id<K extends string>(kind: K): `urn:tessera:${K}:${string}` {
  return `urn:tessera:${kind}:${randomUUID()}`;
}

function instant(value: string): boolean {
  return typeof value === "string" && ISO_INSTANT_PATTERN.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

function digest(value: string): boolean {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

class Overflow extends Error {}

function pick(limits: ProjectionInput["intakeLimits"]): Partial<IntakeLimits> {
  if (limits === undefined) return {};
  const { maxNestingDepth, maxPathBytes } = limits;
  if (!Number.isSafeInteger(maxNestingDepth) || maxNestingDepth < 1 || !Number.isSafeInteger(maxPathBytes) || maxPathBytes < 1) {
    throw new TypeError("Invalid intake path limits");
  }
  return { maxNestingDepth, maxPathBytes };
}

/** Pure record construction except for fresh identities. Call only once per claimed operation. */
export function projectIntake(input: ProjectionInput, overrides: Partial<PersistenceLimits> = {}): IntakeProjection {
  const limits = resolveLimits(overrides);
  const { scannerVersion, policyDigest, timestamp, embargoUntil, operationRef } = input;
  if (!Array.isArray(input.files) || !instant(timestamp) ||
      (embargoUntil !== undefined && !instant(embargoUntil)) ||
      (operationRef !== undefined && (typeof operationRef !== "string" || !OPERATION_REF_PATTERN.test(operationRef))) ||
      typeof scannerVersion !== "string" || !OPERATION_REF_PATTERN.test(scannerVersion) || !digest(policyDigest) ||
      !(input.outcome === "observed" ? input.reasonCode == null :
        input.outcome === "rejected" && isIntakeErrorCode(input.reasonCode))) {
    throw new TypeError("Invalid intake metadata");
  }

  try {
    return build(input, limits, false);
  } catch (error) {
    if (!(error instanceof Overflow || (error instanceof PersistenceError && error.code === "limit-exceeded"))) throw error;
    // Do not retain a misleading prefix or reference any discarded record.
    try {
      return build(input, limits, true);
    } catch (fallbackError) {
      if (fallbackError instanceof Overflow) throw new RangeError("Persistence limits cannot fit an intake rejection");
      throw fallbackError;
    }
  }
}

function build(input: ProjectionInput, limits: PersistenceLimits, overflow: boolean): IntakeProjection {
  const { scannerVersion, policyDigest, timestamp, embargoUntil } = input;
  const files = overflow ? [] : input.files;
  const rejected = overflow || input.outcome === "rejected";
  const packageFinding = rejected || !files.length;
  let count = 3 + Number(packageFinding);
  // Even an empty component object occupies bytes. Stop before walking a huge sparse array.
  if (count > limits.maxRecordsPerOperation || files.length > Math.min(limits.maxRecordBytes, limits.maxRequestBytes) / 2)
    throw new Overflow();

  const source = parseSourceRecord({
    schemaVersion: "1", recordType: "source", sourceId: id("source"), revisionId: id("revision"),
    sourceType: "software-tool", name: "Tessera intake scanner",
    captureContext: `Process inspection by ${scannerVersion} at ${timestamp}`,
  });
  const manifest: PackageManifestRecord = {
    schemaVersion: "1", recordType: "package-manifest", manifestId: id("manifest"), revisionId: id("revision"),
    sourceId: source.sourceId, version: { kind: "unresolved", description: "Model version not established" },
    scope: {
      description: "Files with completed byte counts and SHA-256 measurements",
      coverage: rejected ? "partial" : "unknown",
      qualification: rejected ? "Intake rejected. The listing may omit files." :
        "File observations do not establish release completeness or exhaustive scan coverage.",
    },
    basis: "intake-observed", dependencyState: "unknown", components: [], disclosure: { classification: "unknown" },
  };
  const pin = { manifestId: manifest.manifestId, manifestRevisionId: manifest.revisionId };
  const disposition: DispositionRecord = {
    schemaVersion: "1", recordType: "intake-disposition", intakeId: id("intake"), revisionId: id("revision"),
    manifest: { ...pin }, profile: "process", scannerVersion, policyDigest,
    status: { schemaVersion: "1", intakeDisposition: rejected ? "rejected-at-intake" :
      files.length ? "accepted-for-review" : "needs-information" },
  };
  if (!validateStatus(disposition.status).valid) throw new TypeError("Invalid intake status");
  const publicRecords: IntakeProjection["publicRecords"] = [source, manifest, disposition];
  const sealed: IntakeProjection["sealed"] = [];

  // Charge even private findings as if created together. Never return this combined request.
  const expectedHeads: Record<string, null> = {
    [source.sourceId]: null, [manifest.manifestId]: null, [disposition.intakeId]: null,
  };
  const request = {
    operationRef: input.operationRef ?? disposition.intakeId, type: "records.create",
    records: [...publicRecords], expectedHeads, evidenceRef: null,
  };
  let total = measureCanonicalBytes(request, limits.maxRequestBytes, limits.maxDepth);
  let manifestBytes = checkRecordSize(manifest, limits);
  if (total > limits.maxRequestBytes) throw new Overflow();
  const pathLimits = { ...DEFAULT_INTAKE_LIMITS, ...pick(input.intakeLimits) };
  const registry = new PathRegistry();
  for (const file of files) {
    if (!Array.isArray(file.findings) || typeof file.incomplete !== "boolean") throw new TypeError("Invalid scan");
    count += file.findings.length + Number(file.incomplete);
    if (count > limits.maxRecordsPerOperation) throw new Overflow();
    if (typeof file.path !== "string" || file.path.length > pathLimits.maxPathBytes ||
        !file.path.isWellFormed() || file.path.includes("\0") ||
        !digest(file.sha256) || (typeof file.size !== "number" && typeof file.size !== "bigint") ||
        !Number.isSafeInteger(Number(file.size)) || file.size < 0) throw new TypeError("Invalid file observation");
    registry.register(validateEntryPath(pathLimits, file.path));
    // Job 2 has no component byteLength property. Preserve it as a decimal relationship.
    const component: ManifestComponent = {
      entryKey: `file-${manifest.components.length + 1}`,
      reference: { kind: "unresolved", description: `File ${file.path}` },
      relationship: `byteLength=${file.size}`, sourceId: source.sourceId,
      role: "other", requirement: "unknown", presence: "present", basis: "observed",
      fingerprints: [{ algorithm: SUPPORTED_ALGORITHM, digest: file.sha256 }],
    };
    const delta = measureCanonicalBytes(component, limits.maxRecordBytes, limits.maxDepth) +
      Number(manifest.components.length > 0);
    manifestBytes += delta;
    total += delta;
    if (manifestBytes > limits.maxRecordBytes || total > limits.maxRequestBytes) throw new Overflow();
    manifest.components.push(component);
  }
  parsePackageManifestRecord(manifest);

  function add(conclusion: string, coverage: string, incomplete = false): void {
    const findingId = id("finding");
    // The evidence namespace aliases the exact revision UUID. Coverage selects its entry.
    const finding: Finding = {
      schemaVersion: "1", recordType: "finding", findingId,
      target: { kind: "question", question: "What did the intake scanner observe?" },
      scope: { subject: { kind: "record", recordId: manifest.manifestId },
        coverage: `Manifest revision ${manifest.revisionId}, ${coverage}` },
      evidence: [`urn:tessera:evidence:${manifest.revisionId.split(":").at(-1)}`],
      method: { name: "Bounded static intake inspection", version: scannerVersion },
      assessor: { kind: "source", sourceId: source.sourceId },
      result: { kind: "assessment", conclusion }, assessedAt: timestamp,
      limitations: [incomplete ? "Inspection was incomplete. Other observations may be missing." :
        "Limited to scanner observations. No behavioral assessment."],
    };
    const record: FindingRecord = {
      schemaVersion: "1", recordType: "finding", revisionId: id("revision"), manifest: { ...pin }, findingId, finding,
    };
    const bytes = checkRecordSize(record, limits);
    // Both containers are nonempty. The two new commas cost exactly the
    // same as the braces on this single-member expectedHeads object.
    total += bytes + measureCanonicalBytes({ [findingId]: null }, limits.maxRequestBytes, limits.maxDepth);
    if (total > limits.maxRequestBytes || (embargoUntil && bytes > INTAKE_STATE_LIMITS.maxSealedPayloadBytes))
      throw new Overflow();
    if (!validateFinding(finding).valid) throw new TypeError("Invalid intake finding");
    expectedHeads[findingId] = null;
    request.records.push(record);
    if (embargoUntil) sealed.push({ releaseAt: embargoUntil, payload: record });
    else publicRecords.push(record);
  }

  for (const [i, file] of files.entries()) {
    const coverage = `entry ${manifest.components[i].entryKey}, ${file.size} bytes, SHA-256 ${file.sha256}`;
    for (const { kind, detail } of file.findings) {
      if (typeof kind !== "string" || typeof detail !== "string") throw new TypeError("Invalid scanner fact");
      // The raw JSON is a lower bound before quoting it inside the conclusion.
      const room = Math.min(limits.maxRecordBytes, limits.maxRequestBytes - total);
      if (room <= 0 || kind.length + detail.length > room ||
          measureCanonicalBytes({ kind, detail }, room, limits.maxDepth) > room) throw new Overflow();
      if (!kind.isWellFormed() || !detail.isWellFormed()) throw new TypeError("Invalid scanner text");
      add(`Scanner reported ${JSON.stringify({ kind, detail })}`, coverage, file.incomplete);
    }
    if (file.incomplete) add("Scanner reported incomplete coverage of this file.", coverage, true);
  }
  if (packageFinding) {
    add(overflow ? "Persistence limits exceeded. File observations omitted." :
      input.outcome === "rejected" ? `Inspection rejected with code ${input.reasonCode}.` :
        "No completed file measurements were reported.", `${files.length} completed files listed`, true);
  }
  checkWriteRequest(request, limits);
  return { publicRecords, sealed, overflow };
}
