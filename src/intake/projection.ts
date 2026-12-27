import { MAX_MANIFEST_PARTS } from "../contracts/canonical/manifest-limits.js";
import { canonicalDigest } from "../persistence/jcs.js";
import { randomUUID } from "node:crypto";
import { SUPPORTED_ALGORITHM } from "../contracts/index.js";
import { validateFinding, type Finding, type FindingId } from "../contracts/canonical/finding.js";
import { parsePackageManifestRecord, type ManifestId, type ManifestComponent,
  type PackageManifestRecord } from "../contracts/canonical/packages.js";
import { parseSourceRecord, type RevisionId, type SourceRecord } from "../contracts/canonical/records.js";
import { validateStatus, type IntakeDisposition } from "../contracts/canonical/status.js";
import { ISO_INSTANT_PATTERN, OPERATION_REF_PATTERN, PersistenceError } from "../persistence/contracts.js";
import { checkRecordSize, measureCanonicalBytes, resolveLimits,
  type PersistenceLimits } from "../persistence/limits.js";
import { INTAKE_STATE_LIMITS } from "../persistence/intake-state.js";
import { PathRegistry, validateEntryPath } from "./paths.js";
import { DEFAULT_INTAKE_LIMITS, isIntakeErrorCode, type IntakeErrorCode, type IntakeLimits } from "./policy.js";
import { INSPECTION_WIRE_LIMITS } from "./process-protocol.js";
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
  /** A rejected result may retain measurements when the scanner facts overflow. */
  readonly measurementsOnly?: boolean;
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

export interface DispositionRecord extends Omit<Envelope, "schemaVersion"> {
  schemaVersion: "1" | "2";
  partRevisionIds?: RevisionId[];
  partsDigest?: string;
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
  /** Continuations, in order after publicRecords[1]. */
  continuations?: PackageManifestRecord[];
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
  if ((input.measurementsOnly && (input.outcome !== "rejected")) ||
      !Array.isArray(input.files) || !instant(timestamp) ||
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
  if (limits.maxRecordsPerOperation < 3 || files.length > INTAKE_STATE_LIMITS.maxFilesPerClaim) throw new Overflow();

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

  const overhead = checkRecordSize(manifest, limits);
  let manifestBytes = overhead;
  const parts = [manifest];
  let part = manifest;
  let ordinal = 0;
  const pathLimits = { ...DEFAULT_INTAKE_LIMITS, ...pick(input.intakeLimits) };
  const registry = new PathRegistry();
  for (const file of files) {
    if (!Array.isArray(file.findings) || typeof file.incomplete !== "boolean") throw new TypeError("Invalid scan");
    if (!input.measurementsOnly && file.findings.length > INSPECTION_WIRE_LIMITS.maxFindingsPerFile) throw new Overflow();
    if (typeof file.path !== "string" || file.path.length > pathLimits.maxPathBytes ||
        !file.path.isWellFormed() || file.path.includes("\0") ||
        !digest(file.sha256) || (typeof file.size !== "number" && typeof file.size !== "bigint") ||
        !Number.isSafeInteger(Number(file.size)) || file.size < 0) throw new TypeError("Invalid file observation");
    registry.register(validateEntryPath(pathLimits, file.path));
    // Job 2 has no component byteLength property. Preserve it as a decimal relationship.
    const component: ManifestComponent = {
      entryKey: `file-${++ordinal}`,
      reference: { kind: "unresolved", description: `File ${file.path}` },
      relationship: `byteLength=${file.size}`, sourceId: source.sourceId,
      role: "other", requirement: "unknown", presence: "present", basis: "observed",
      fingerprints: [{ algorithm: SUPPORTED_ALGORITHM, digest: file.sha256 }],
    };
    const bytes = measureCanonicalBytes(component, limits.maxRecordBytes, limits.maxDepth);
    if (manifestBytes + bytes + Number(part.components.length > 0) > limits.maxRecordBytes) {
      if (!part.components.length || overhead + bytes > limits.maxRecordBytes ||
          parts.length >= Math.min(MAX_MANIFEST_PARTS, limits.maxValidationRecords - 2)) throw new Overflow();
      part = { ...manifest, manifestId: id("manifest"), revisionId: id("revision"), components: [] };
      parts.push(part);
      manifestBytes = overhead;
    }
    manifestBytes += bytes + Number(part.components.length > 0);
    part.components.push(component);
  }
  for (const page of parts) parsePackageManifestRecord(page);
  if (parts.length > 1) {
    disposition.schemaVersion = "2";
    disposition.partRevisionIds = parts.map(page => page.revisionId);
    disposition.partsDigest = canonicalDigest(parts.map(page => canonicalDigest(page)));
  }
  checkRecordSize(disposition, limits);

  function add(owner: PackageManifestRecord, conclusion: string, coverage: string, incomplete = false): void {
    const findingId = id("finding");
    // The evidence namespace aliases the exact revision UUID. Coverage selects its entry.
    const finding: Finding = {
      schemaVersion: "1", recordType: "finding", findingId,
      target: { kind: "question", question: "What did the intake scanner observe?" },
      scope: { subject: { kind: "record", recordId: owner.manifestId },
        coverage: `Manifest revision ${owner.revisionId}, ${coverage}` },
      evidence: [`urn:tessera:evidence:${owner.revisionId.split(":").at(-1)}`],
      method: { name: "Bounded static intake inspection", version: scannerVersion },
      assessor: { kind: "source", sourceId: source.sourceId },
      result: { kind: "assessment", conclusion }, assessedAt: timestamp,
      limitations: [incomplete ? "Inspection was incomplete. Other observations may be missing." :
        "Limited to scanner observations. No behavioral assessment."],
    };
    const record: FindingRecord = {
      schemaVersion: "1", recordType: "finding", revisionId: id("revision"),
      manifest: { manifestId: owner.manifestId, manifestRevisionId: owner.revisionId }, findingId, finding,
    };
    const bytes = checkRecordSize(record, limits);
    if (embargoUntil && bytes > INTAKE_STATE_LIMITS.maxSealedPayloadBytes) throw new Overflow();
    if (!validateFinding(finding).valid) throw new TypeError("Invalid intake finding");
    if (embargoUntil) sealed.push({ releaseAt: embargoUntil, payload: record });
    else publicRecords.push(record);
  }

  // Components are contiguous across parts. All four evidence references
  // must select the page containing this ordinal, even under embargo.
  let page = 0;
  let end = parts[0].components.length;
  for (const [i, file] of files.entries()) {
    if (input.measurementsOnly) break;
    if (i === end) end += parts[++page].components.length;
    const coverage = `entry file-${i + 1}, ${file.size} bytes, SHA-256 ${file.sha256}`;
    for (const { kind, detail } of file.findings) {
      if (typeof kind !== "string" || typeof detail !== "string") throw new TypeError("Invalid scanner fact");
      // The raw JSON is a lower bound before quoting it inside the conclusion.
      const room = Math.min(limits.maxRecordBytes, limits.maxRequestBytes);
      if (room <= 0 || kind.length + detail.length > room ||
          measureCanonicalBytes({ kind, detail }, room, limits.maxDepth) > room) throw new Overflow();
      if (!kind.isWellFormed() || !detail.isWellFormed()) throw new TypeError("Invalid scanner text");
      add(parts[page], `Scanner reported ${JSON.stringify({ kind, detail })}`, coverage, file.incomplete);
    }
    if (file.incomplete) add(parts[page], "Scanner reported incomplete coverage of this file.", coverage, true);
  }
  if (packageFinding) {
    add(manifest, overflow ? "Persistence limits exceeded. File observations omitted." :
      input.measurementsOnly ? `Inspection rejected with code ${input.reasonCode}. Scanner findings omitted.` :
      input.outcome === "rejected" ? `Inspection rejected with code ${input.reasonCode}.` :
        "No completed file measurements were reported.", `${files.length} completed files listed`, true);
  }

  return { publicRecords, sealed, overflow, ...(parts.length > 1 ? { continuations: parts.slice(1) } : {}) };
}
