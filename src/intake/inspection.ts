/**
 * Child-side, single-pass package inspection (Job 5).
 *
 * `inspectPackage` visits the members of one directory/tar/zip input strictly
 * in sequence. Each regular file is opened exactly once; that one stream is
 * fed chunk by chunk to Job 1's bounded SHA-256 and, where the file's
 * extension, alias or magic says so, to one safetensors/GGUF/pickle scanner.
 * Nothing is loaded, executed, extracted or copied: a chunk is dropped as soon
 * as it has been consumed, so the heap is bounded by one chunk plus the
 * (capped) findings, whatever the file size.
 *
 * Every dependency (input opener, readers, scanner factories) is injected.
 * The real chunk-fed scanner factories are exported as `SCANNER_FACTORIES`
 * for the assembly to spread into its `InspectionDeps`; apart from them this
 * module imports only Node built-ins, the intake policy/path/port types and
 * Job 1's standalone digest primitive. Results are findings and observations,
 * never safety claims: a file without findings was not declared safe.
 *
 * Findings of one file always fit one `file` event (48 KiB by default). When
 * a scanner reports more than fits, its observations are dropped first, its
 * own coverage summaries are kept, and one `inspection-findings-omitted`
 * finding says how many were left out; the file is then `incomplete`.
 */

import { createBoundedHash } from "../verify/sha256.js";
import { createGgufScanner, GGUF_SCANNER_VERSION } from "./gguf.js";
import { createPickleScanner, PICKLE_SCANNER_VERSION, startsWithPickleOpcode } from "./pickle.js";
import { createSafetensorsScanner, SAFETENSORS_SCANNER_VERSION } from "./safetensors.js";
import { IntakeError, isIntakeErrorCode, manifestFits, measurementReserve, MAX_INSPECTION_RESULT_BYTES, type IntakeErrorCode, type IntakeLimits } from "./policy.js";
import { PathRegistry, validateEntryPath, type ValidatedPath } from "./paths.js";
import type {
  CancellationToken,
  ChunkFedScanner,
  IntakeMember,
  IntakeScanFinding,
  PickleScanResult,
  ReadTar,
  ReadZip,
  SizedRandomAccessSource,
  TensorScanResult,
  WithInput,
} from "./ports.js";

/** Codes this module adds to the policy's `intake/*` codes. Stable; never renumber. */
export const INSPECTION_REASON_CODES = [
  "inspection/cancelled",
  "inspection/short-read",
  "inspection/overlong-read",
  "inspection/source-changed",
  "inspection/unsupported-container",
  "inspection/scanner-failed",
  "inspection/reader-failed",
  "inspection/hash-failed",
  "inspection/chunk-too-large",
  "inspection/output-too-large",
  "inspection/invalid-member",
  "inspection/invalid-input",
] as const;
export type InspectionReasonCode = (typeof INSPECTION_REASON_CODES)[number];
export type InspectionReason = InspectionReasonCode | IntakeErrorCode;

/**
 * Version of everything that decides what a file's observations look like:
 * this loop's classification and bounding plus each scanner. A stored result
 * may be reused on resume only if this string (and hash and policy) match.
 */
export const INSPECTION_SCANNER_VERSION =
  `inspection/4;${SAFETENSORS_SCANNER_VERSION};${GGUF_SCANNER_VERSION};${PICKLE_SCANNER_VERSION}`;

/** Finding kinds this loop adds itself. Stable; consumers must keep them with `incomplete`. */
export const INSPECTION_FINDING_KINDS = Object.freeze({
  tensorHeader: "tensor-header",
  pickleOpcodes: "pickle-opcodes",
  pickleTruncated: "pickle-scan-truncated",
  nestedUnscanned: "nested-container-unscanned",
  omitted: "inspection-findings-omitted",
} as const);

export type InspectionPhase = "hashing" | "header-scan" | "pickle-scan" | "done";

export interface InspectionFile {
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
  readonly findings: readonly IntakeScanFinding[];
  readonly incomplete: boolean;
}

export type InspectionEvent =
  | { readonly type: "progress"; readonly path: string; readonly declaredBytes: number; readonly bytesRead: number; readonly phase: InspectionPhase }
  | { readonly type: "file"; readonly file: InspectionFile }
  | { readonly type: "end"; readonly outcome: "observed" | "rejected"; readonly reason?: InspectionReason };

export type ScannerFactory<T> = (member: IntakeMember, limits: IntakeLimits, token?: CancellationToken) => ChunkFedScanner<T>;

export interface InspectionDeps {
  readonly withInput: WithInput;
  readonly readTar: ReadTar;
  readonly readZip: ReadZip;
  readonly readDirectory: (path: string, limits: IntakeLimits, token?: CancellationToken) => AsyncIterable<IntakeMember>;
  readonly createSafetensorsScanner: ScannerFactory<TensorScanResult>;
  readonly createGgufScanner: ScannerFactory<TensorScanResult>;
  readonly createPickleScanner: ScannerFactory<PickleScanResult>;
  /** Monotonic milliseconds, for progress throttling. Default: `performance.now`. */
  readonly now?: () => number;
  /**
   * Called after the last member and before `end`, still inside the input's
   * lifetime. Throw to report that the source changed while it was read
   * (e.g. the archive or directory root no longer matches its opening stat).
   */
  readonly checkSourceStable?: () => Promise<void> | void;
}

/**
 * The real scanners, in the shape `InspectionDeps` wants. Each one is fed the
 * chunks of the shared hash pass, never opens a stream itself, and neither
 * loads, unpickles nor executes anything.
 */
export const SCANNER_FACTORIES: Pick<InspectionDeps, "createSafetensorsScanner" | "createGgufScanner" | "createPickleScanner"> =
  Object.freeze({ createSafetensorsScanner, createGgufScanner, createPickleScanner });

export interface InspectionOutputLimits {
  /**
   * Most findings kept per file, summaries included. Default 160: the pickle
   * scanner's own ceiling of 128 plus this loop's summaries, far below the
   * wire's 4096.
   */
  readonly maxFindingsPerFile: number;
  /**
   * Longest `kind` / `detail` in UTF-16 units. Default 64 / 8192: a pickle
   * import detail is JSON of two names of at most 1024 bytes each, so it is
   * not shortened at the defaults; the wire allows 256 / 16384.
   */
  readonly maxFindingKindChars: number;
  readonly maxFindingDetailChars: number;
  /** Serialized size cap of one `file` event; below the 64 KiB checkpoint bound. Default 48 KiB. */
  readonly maxFileEventBytes: number;
  /** Cap on all `file` events together. Default 512 MiB including escaped paths. */
  readonly maxRetainedOutputBytes: number;
  /** A progress event is sent once this many bytes passed since the last one... Default 64 MiB. */
  readonly progressIntervalBytes: number;
  /** ...and at least this many ms passed. Default 250. */
  readonly progressIntervalMs: number;
}

export const DEFAULT_INSPECTION_OUTPUT_LIMITS: InspectionOutputLimits = Object.freeze({
  maxFindingsPerFile: 160,
  maxFindingKindChars: 64,
  maxFindingDetailChars: 8192,
  maxFileEventBytes: 48 * 1024,
  maxRetainedOutputBytes: MAX_INSPECTION_RESULT_BYTES,
  progressIntervalBytes: 64 * 1024 * 1024,
  progressIntervalMs: 250,
});

export interface InspectionRequest {
  readonly inputPath: string;
  readonly limits: IntakeLimits;
  readonly token?: CancellationToken;
  readonly output?: Partial<InspectionOutputLimits>;
}

/** Receives events in order; the loop awaits it, so a slow consumer slows the inspection (backpressure). */
export type InspectionSink = (event: InspectionEvent) => Promise<void> | void;

export type FileClass = "safetensors" | "gguf" | "pickle" | "torch-zip" | "container" | "opaque";

const TORCH_EXTENSIONS = new Set([".pt", ".pth", ".ckpt", ".bin"]);
const PICKLE_EXTENSIONS = new Set([".pkl", ".pickle", ".p", ".pck", ".sav", ".joblib", ".dill", ".pt", ".pth", ".ckpt"]);
const CONTAINER_EXTENSIONS = [
  ".tar", ".tgz", ".gz", ".bz2", ".tbz2", ".xz", ".txz", ".zst", ".zip", ".7z", ".rar", ".whl", ".jar", ".npz", ".lz4", ".z",
];
const SNIFF_BYTES = 16;

function extensionOf(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot);
}

function startsWith(bytes: Uint8Array, magic: readonly number[], offset = 0): boolean {
  if (bytes.byteLength < offset + magic.length) return false;
  return magic.every((value, index) => bytes[offset + index] === value);
}

function containerMagic(prefix: Uint8Array): boolean {
  return (
    startsWith(prefix, [0x1f, 0x8b]) || // gzip
    startsWith(prefix, [0x42, 0x5a, 0x68]) || // bzip2
    startsWith(prefix, [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]) || // xz
    startsWith(prefix, [0x28, 0xb5, 0x2f, 0xfd]) || // zstd
    startsWith(prefix, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]) || // 7z
    startsWith(prefix, [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07]) // rar
  );
}

const isZipMagic = (prefix: Uint8Array): boolean =>
  startsWith(prefix, [0x50, 0x4b, 0x03, 0x04]) || startsWith(prefix, [0x50, 0x4b, 0x05, 0x06]);

/** Pickle protocol 2..5 starts with PROTO (0x80) and the version. Protocols 0/1 have no magic and rely on the extension. */
const isPickleMagic = (prefix: Uint8Array): boolean =>
  prefix.byteLength >= 2 && prefix[0] === 0x80 && prefix[1]! >= 2 && prefix[1]! <= 5;

/** safetensors: u64-LE header length then a JSON object. */
function looksLikeSafetensors(prefix: Uint8Array, limits: IntakeLimits): boolean {
  if (prefix.byteLength < 9 || prefix[8] !== 0x7b) return false;
  let length = 0n;
  for (let index = 7; index >= 0; index -= 1) length = (length << 8n) | BigInt(prefix[index]!);
  return length >= 2n && length <= limits.maxParsedHeaderBytes;
}

/**
 * Choose how to treat a file from its path and first bytes. Exported for tests.
 *
 * Content wins over a misleading name where that widens what is scanned: GGUF
 * magic under any name is read as GGUF, and a protocol 2..5 pickle prologue
 * under any name that claims no other format (`model.txt`, `weights.bin`, no
 * extension) is opcode-scanned. A name that claims safetensors/GGUF is held to
 * that format, so a pickle renamed `.safetensors` fails that scanner and the
 * package is rejected. Protocol 0/1 pickles have no magic and are found by
 * extension only.
 */
export function classifyFile(path: string, prefix: Uint8Array, limits: IntakeLimits): FileClass {
  const ext = extensionOf(path);
  if (startsWith(prefix, [0x47, 0x47, 0x55, 0x46]) || ext === ".gguf") return "gguf";
  if (ext === ".safetensors") return "safetensors";
  if (TORCH_EXTENSIONS.has(ext) && isZipMagic(prefix)) return "torch-zip";
  if (PICKLE_EXTENSIONS.has(ext)) return "pickle";
  if (CONTAINER_EXTENSIONS.includes(ext) || containerMagic(prefix) || isZipMagic(prefix)) return "container";
  if (looksLikeSafetensors(prefix, limits)) return "safetensors";
  if (isPickleMagic(prefix)) return "pickle";
  return "opaque";
}

function toSafeNumber(value: bigint, path: string): number {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new IntakeError("intake/entry-too-large", "size is not a safe integer", { path, declaredBytes: value.toString() });
  }
  return Number(value);
}

function truncateChars(value: string, max: number): string {
  if (value.length <= max) return value;
  let end = max - 1;
  // never cut a surrogate pair in half
  if (end > 0 && value.charCodeAt(end - 1) >= 0xd800 && value.charCodeAt(end - 1) <= 0xdbff) end -= 1;
  return `${value.slice(0, Math.max(0, end))}\u2026`;
}

interface SanitizedFindings { readonly findings: IntakeScanFinding[]; shortened: number }

function sanitizeFindings(raw: readonly IntakeScanFinding[], limits: InspectionOutputLimits): SanitizedFindings {
  const findings: IntakeScanFinding[] = [];
  let shortened = 0;
  for (const finding of raw) {
    if (finding === null || typeof finding !== "object" || typeof finding.kind !== "string" || typeof finding.detail !== "string") {
      throw new IntakeError("intake/limit-invalid", "scanner returned a malformed finding", {});
    }
    const kind = truncateChars(finding.kind.toWellFormed(), limits.maxFindingKindChars);
    const detail = truncateChars(finding.detail.toWellFormed(), limits.maxFindingDetailChars);
    if (kind.length === 0) throw new IntakeError("intake/limit-invalid", "scanner returned a finding without a kind", {});
    if (kind !== finding.kind || detail !== finding.detail) shortened += 1;
    findings.push({ kind, detail });
  }
  return { findings, shortened };
}

const findingCost = (finding: IntakeScanFinding): number => utf8Bytes(JSON.stringify(finding)) + 1;

const omissionFinding = (omitted: number, shortened: number, reported: number): IntakeScanFinding => ({
  kind: INSPECTION_FINDING_KINDS.omitted,
  detail: `omitted=${omitted} shortened=${shortened} reported=${reported}; this file's observations are not complete`,
});

/**
 * Fit one file's findings into `budgetBytes` (what is left of the event after
 * path, size and hash) and `maxFindingsPerFile`.
 *
 * `summaries` say what a scan did not cover (`pickle-incomplete`, the opcode
 * and header counts, an unscanned nested container). They are budgeted first
 * and outlive every observation: observations that do not fit are left out
 * one by one, in order, and counted. Whenever anything was left out or
 * shortened, one omission finding is appended and the result is incomplete.
 * Only if the summaries alone cannot fit are they dropped too, last first (the
 * scanner's own summary comes first and goes last), then the omission finding;
 * an empty list with `incomplete` set is the floor.
 */
function boundFindings(
  observations: readonly IntakeScanFinding[],
  summaries: readonly IntakeScanFinding[],
  limits: InspectionOutputLimits,
  budgetBytes: number,
): { findings: IntakeScanFinding[]; incomplete: boolean } {
  const obs = sanitizeFindings(observations, limits);
  const sums = sanitizeFindings(summaries, limits);
  const total = obs.findings.length + sums.findings.length;
  const shortened = obs.shortened + sums.shortened;
  // Reserve the summaries and the widest possible omission finding before any observation is admitted.
  const reserve = sums.findings.reduce((bytes, finding) => bytes + findingCost(finding), 0) +
    findingCost(omissionFinding(total, total, total));
  const maxObservations = Math.max(0, limits.maxFindingsPerFile - sums.findings.length - 1);
  const kept: IntakeScanFinding[] = [];
  let used = 0;
  for (const finding of obs.findings) {
    const cost = findingCost(finding);
    if (kept.length >= maxObservations || used + cost > budgetBytes - reserve) continue;
    kept.push(finding);
    used += cost;
  }
  const keptSummaries = sums.findings.slice();
  for (;;) {
    const reported = kept.length + keptSummaries.length;
    const omitted = total - reported;
    if (omitted === 0 && shortened === 0) return { findings: [...kept, ...keptSummaries], incomplete: false };
    const findings = [...kept, ...keptSummaries, omissionFinding(omitted, shortened, reported)];
    const bytes = findings.reduce((sum, finding) => sum + findingCost(finding), 0);
    if (bytes <= budgetBytes && findings.length <= limits.maxFindingsPerFile) return { findings, incomplete: true };
    if (kept.length > 0) kept.pop();
    else if (keptSummaries.length > 0) keptSummaries.pop();
    else return { findings: [], incomplete: true };
  }
}

interface MergedFindings { observations: IntakeScanFinding[]; summaries: IntakeScanFinding[]; incomplete: boolean }

function mergeResultFindings(result: TensorScanResult | PickleScanResult, klass: FileClass): MergedFindings {
  if (result === null || typeof result !== "object" || !Array.isArray(result.findings)) {
    throw new IntakeError("intake/limit-invalid", "scanner returned a malformed result", {});
  }
  const K = INSPECTION_FINDING_KINDS;
  const observations: IntakeScanFinding[] = [];
  const summaries: IntakeScanFinding[] = [];
  let incomplete = false;
  if (klass === "pickle") {
    const pickle = result as PickleScanResult;
    if (typeof pickle.truncated !== "boolean") throw new IntakeError("intake/limit-invalid", "scanner returned a malformed result", {});
    for (const finding of pickle.findings) {
      // The scanner's own coverage summary must survive any truncation of its observations.
      (finding !== null && typeof finding === "object" && finding.kind === "pickle-incomplete" ? summaries : observations).push(finding);
    }
    summaries.push({ kind: K.pickleOpcodes, detail: `opcodes=${Number(pickle.opcodeCount)} scannedBytes=${String(pickle.scannedBytes)}` });
    if (pickle.truncated || summaries.length > 1) {
      incomplete = true;
      summaries.push({
        kind: K.pickleTruncated,
        detail: "static opcode coverage is incomplete (limit, malformed or dynamic structure); imports listed are observations, not the full set",
      });
    }
  } else {
    const tensors = result as TensorScanResult;
    observations.push(...tensors.findings);
    // Only the count and header size are relayed, never entries or tensor bytes.
    summaries.push({ kind: K.tensorHeader, detail: `format=${tensors.format} headerBytes=${String(tensors.headerBytes)} tensors=${tensors.entries?.length ?? 0}` });
  }
  return { observations, summaries, incomplete };
}

const utf8Bytes = (value: string): number => Buffer.byteLength(value, "utf8");

/** Reject a member that can never be inspected; returns its validated, re-normalized path. */
function revalidateMember(member: IntakeMember, limits: IntakeLimits): ValidatedPath {
  if (member === null || typeof member !== "object" || member.path === null || typeof member.path !== "object") {
    throw new InspectionFailure("inspection/invalid-member");
  }
  const fresh = validateEntryPath(limits, member.path.raw);
  const claimed = member.path;
  if (
    claimed.normalized !== fresh.normalized ||
    claimed.depth !== fresh.depth ||
    claimed.segments.length !== fresh.segments.length ||
    claimed.segments.some((segment, index) => segment !== fresh.segments[index])
  ) {
    throw new IntakeError("intake/path-ambiguous", "member path does not match its own validated form", { path: fresh.normalized });
  }
  return fresh;
}

class InspectionFailure extends Error {
  constructor(readonly reason: InspectionReason) { super(reason); }
}

function reasonOf(error: unknown, token?: CancellationToken): InspectionReason {
  if (error instanceof InspectionFailure) return error.reason;
  if (token?.isCancelled === true) return "inspection/cancelled";
  const code = (error as { code?: unknown } | null)?.code;
  if (isIntakeErrorCode(code)) return code;
  return "inspection/reader-failed";
}

/** A scanner's own failure: a policy code is kept, cancellation is named, anything else is one fixed code. */
function scannerFailure(error: unknown, token?: CancellationToken): InspectionFailure {
  if (error instanceof InspectionFailure) return error;
  if (token?.isCancelled === true) return new InspectionFailure("inspection/cancelled");
  const code = (error as { code?: unknown } | null)?.code;
  return new InspectionFailure(isIntakeErrorCode(code) ? code : "inspection/scanner-failed");
}

async function* withPrefix(prefix: readonly Uint8Array[], rest: AsyncIterator<Uint8Array>): AsyncGenerator<Uint8Array> {
  let drained = false;
  try {
    for (const chunk of prefix) yield chunk;
    for (;;) {
      const next = await rest.next();
      if (next.done === true) { drained = true; return; }
      yield next.value;
    }
  } finally {
    if (!drained) await rest.return?.();
  }
}

/**
 * Inspect one package, delivering events to `emit` (awaited, in order). Always
 * ends with exactly one `end` event, sent only after the input's own cleanup
 * (`withInput` release) and the source stability check have finished. Never
 * throws for a bad package; throws only if `emit` itself throws.
 */
export async function inspectPackage(deps: InspectionDeps, request: InspectionRequest, emit: InspectionSink): Promise<void> {
  const limits = request.limits;
  const token = request.token;
  const out: InspectionOutputLimits = { ...DEFAULT_INSPECTION_OUTPUT_LIMITS, ...request.output };
  const now = deps.now ?? (() => performance.now());
  let reason: InspectionReason | undefined;
  let emitError: { error: unknown } | undefined;

  const send = async (event: InspectionEvent): Promise<void> => {
    try {
      await emit(event);
    } catch (error) {
      emitError = { error };
      throw new InspectionFailure("inspection/cancelled");
    }
  };

  try {
    if (typeof request.inputPath !== "string" || request.inputPath.length === 0 || request.inputPath.includes("\u0000")) {
      throw new InspectionFailure("inspection/invalid-input");
    }
    if (!manifestFits(limits)) {
      throw new IntakeError("intake/result-too-large", "Manifest capacity exceeded before hashing", {});
    }
    // For large policies keep the measurement reserve out of the scanner
    // budget. In the default policy every possible 48 KiB event fits.
    const needsReserve = limits.maxEntries * out.maxFileEventBytes > out.maxRetainedOutputBytes;
    let extra = out.maxRetainedOutputBytes - measurementReserve(limits);
    if (needsReserve && extra < 0) throw new InspectionFailure("inspection/output-too-large");
    await deps.withInput(request.inputPath, limits, async (handle) => {
      token?.throwIfCancelled();
      let members: AsyncIterable<IntakeMember>;
      if (handle.kind === "directory") {
        const root = handle.root as { readonly directoryPath?: unknown };
        if (typeof root.directoryPath !== "string") throw new InspectionFailure("inspection/invalid-input");
        members = deps.readDirectory(root.directoryPath, limits, token);
      } else if (handle.kind === "tar") {
        members = deps.readTar(handle.root as Parameters<ReadTar>[0], limits, token);
      } else if (handle.kind === "zip") {
        members = deps.readZip(handle.root as Parameters<ReadZip>[0], limits, token);
      } else {
        throw new InspectionFailure("inspection/invalid-input");
      }

      const registry = new PathRegistry();
      let entries = 0;
      let declaredTotal = 0n;
      let retained = 0;

      for await (const member of members) {
        token?.throwIfCancelled();
        entries += 1;
        if (entries > limits.maxEntries) {
          throw new IntakeError("intake/too-many-entries", "package exceeds maxEntries", { limit: limits.maxEntries });
        }
        const path = revalidateMember(member, limits);
        if (member.kind === "link") throw new IntakeError("intake/link-rejected", "links are rejected", { path: path.normalized });
        if (member.kind === "special") throw new IntakeError("intake/special-file-rejected", "special files are rejected", { path: path.normalized });
        if (member.kind === "directory") {
          registry.registerDirectory(path);
          continue;
        }
        if (member.kind !== "file") throw new InspectionFailure("inspection/invalid-member");
        registry.register(path);

        if (typeof member.declaredBytes !== "bigint" || member.declaredBytes < 0n) throw new InspectionFailure("inspection/invalid-member");
        if (member.declaredBytes > limits.maxFileBytes) {
          throw new IntakeError("intake/entry-too-large", "entry exceeds maxFileBytes", { path: path.normalized });
        }
        declaredTotal += member.declaredBytes;
        if (declaredTotal > limits.maxPackageBytes) {
          throw new IntakeError("intake/package-too-large", "package exceeds maxPackageBytes", {});
        }
        if (typeof member.openStream !== "function") throw new InspectionFailure("inspection/reader-failed");

        const reserve = 512 + 6 * utf8Bytes(path.raw);
        const frame = needsReserve ? { ...out, maxFileEventBytes: Math.min(out.maxFileEventBytes, reserve + extra) } : out;
        const file = await inspectFile(deps, member, path, limits, frame, token, now, send);
        const size = utf8Bytes(JSON.stringify(file));
        if (needsReserve) extra -= size - reserve;
        retained += size;
        if (retained > out.maxRetainedOutputBytes) throw new InspectionFailure("inspection/output-too-large");
        await send({ type: "file", file });
      }
      token?.throwIfCancelled();
      try {
        await deps.checkSourceStable?.();
      } catch {
        throw new InspectionFailure("inspection/source-changed");
      }
    });
  } catch (error) {
    if (emitError !== undefined) throw emitError.error;
    reason = reasonOf(error, token);
  }
  if (reason === undefined && token?.isCancelled === true) reason = "inspection/cancelled";
  await emit(reason === undefined ? { type: "end", outcome: "observed" } : { type: "end", outcome: "rejected", reason });
}

// ZIP metadata needs seeks. Directory streams lend their pinned descriptor
// during the hash pass. Never recurse into another archive inside a checkpoint.
async function scanTorch(deps: InspectionDeps, source: SizedRandomAccessSource, limits: IntakeLimits,
  out: InspectionOutputLimits, token?: CancellationToken): Promise<MergedFindings> {
  const merged: MergedFindings = { observations: [], summaries: [], incomplete: false };
  let scanned = 0;
  let remaining = limits.maxPickleScanBytes;
  let memberPath = "";
  try {
    for await (const inner of deps.readZip(source, limits, token)) {
      if (inner.kind === "directory") continue;
      memberPath = inner.path.normalized;
      const iterator = inner.openStream!(token).chunks()[Symbol.asyncIterator]();
      const head: Uint8Array[] = [];
      let size = 0;
      while (size < SNIFF_BYTES) {
        const chunk = await iterator.next();
        if (chunk.done) break;
        head.push(chunk.value);
        size += chunk.value.length;
      }
      const prefix = Buffer.concat(head, Math.min(size, SNIFF_BYTES));
      const nested = containerMagic(prefix) || isZipMagic(prefix) || CONTAINER_EXTENSIONS.includes(extensionOf(memberPath));
      const pickle = !nested && (PICKLE_EXTENSIONS.has(extensionOf(memberPath)) || startsWithPickleOpcode(prefix));
      const scanner = pickle && remaining > 0n
        ? deps.createPickleScanner(inner, { ...limits, maxPickleScanBytes: remaining }, token) : undefined;
      // Drain even non-pickle members for CRC, length and inflation checks.
      for await (const chunk of withPrefix(head, iterator)) scanner?.push(chunk);
      if (scanner) {
        const result = scanner.finish();
        remaining -= result.scannedBytes;
        scanned++;
        const facts = mergeResultFindings(result, "pickle");
        merged.incomplete ||= facts.incomplete;
        for (const fact of [...facts.observations, ...facts.summaries]) {
          if (merged.observations.length >= out.maxFindingsPerFile) { merged.incomplete = true; break; }
          merged.observations.push({ kind: fact.kind, detail: JSON.stringify({ member: memberPath, detail: fact.detail }) });
        }
      } else if (nested || pickle) {
        merged.incomplete = true;
        if (merged.summaries.length < out.maxFindingsPerFile) {
          merged.summaries.push({ kind: INSPECTION_FINDING_KINDS.nestedUnscanned, detail: memberPath });
        }
      }
    }
  } catch (error) {
    token?.throwIfCancelled();
    const reason = reasonOf(error, token);
    if (reason === "intake/input-changed") throw error;
    merged.incomplete = true;
    merged.summaries.push({ kind: INSPECTION_FINDING_KINDS.nestedUnscanned,
      detail: JSON.stringify({ member: memberPath, reason }) });
  }
  if (!scanned) {
    merged.incomplete = true;
    merged.summaries.push({ kind: INSPECTION_FINDING_KINDS.nestedUnscanned, detail: "No pickle scanned" });
  }
  return merged;
}

async function inspectFile(
  deps: InspectionDeps,
  member: IntakeMember,
  path: ValidatedPath,
  limits: IntakeLimits,
  out: InspectionOutputLimits,
  token: CancellationToken | undefined,
  now: () => number,
  send: (event: InspectionEvent) => Promise<void>,
): Promise<InspectionFile> {
  const declared = toSafeNumber(member.declaredBytes, path.normalized);
  const outputPath = path.normalized;
  if (utf8Bytes(outputPath) * 2 > out.maxFileEventBytes) throw new IntakeError("intake/path-too-long", "path too long to report", {});
  const hash = createBoundedHash(declared);
  const stream = member.openStream!(token);
  let scanner: ChunkFedScanner<TensorScanResult | PickleScanResult> | undefined;
  let klass: FileClass = "opaque";
  let phase: InspectionPhase = "hashing";
  let ok = false;
  // True from the scanner's creation until its one `finish` call.
  let scannerOpen = false;
  try {
    const iterator = stream.chunks()[Symbol.asyncIterator]();
    // Sniff a tiny prefix to choose a scanner; those chunks are replayed first.
    const held: Uint8Array[] = [];
    let heldBytes = 0;
    let ended = false;
    while (heldBytes < SNIFF_BYTES) {
      const next = await iterator.next();
      if (next.done === true) { ended = true; break; }
      checkChunk(next.value, limits);
      held.push(next.value);
      heldBytes += next.value.byteLength;
    }
    const prefix = new Uint8Array(Math.min(SNIFF_BYTES, heldBytes));
    let at = 0;
    for (const chunk of held) {
      if (at >= prefix.length) break;
      const part = chunk.subarray(0, prefix.length - at);
      prefix.set(part, at);
      at += part.length;
    }
    klass = classifyFile(outputPath, prefix, limits);
    if (klass === "container") throw new InspectionFailure("inspection/unsupported-container");
    try {
      if (klass === "safetensors") scanner = deps.createSafetensorsScanner(member, limits, token);
      else if (klass === "gguf") scanner = deps.createGgufScanner(member, limits, token);
      else if (klass === "pickle") scanner = deps.createPickleScanner(member, limits, token);
    } catch (error) {
      throw scannerFailure(error, token);
    }
    const torch = klass === "torch-zip" && stream.source
      ? await scanTorch(deps, stream.source, limits, out, token) : undefined;
    scannerOpen = scanner !== undefined;
    phase = klass === "pickle" ? "pickle-scan" : scanner !== undefined ? "header-scan" : "hashing";

    let lastProgressBytes = 0;
    let lastProgressAt = now();
    // One start event only for multi-chunk files; every file gets a final "done" event, so
    // a package of many tiny files costs one progress event each, not two.
    if (declared > limits.maxReadChunkBytes) {
      await send({ type: "progress", path: outputPath, declaredBytes: declared, bytesRead: 0, phase });
    }

    const feed = async (chunk: Uint8Array): Promise<void> => {
      checkChunk(chunk, limits);
      token?.throwIfCancelled();
      let accepted: boolean;
      try {
        accepted = hash.update(chunk);
      } catch {
        throw new InspectionFailure("inspection/hash-failed");
      }
      if (!accepted) throw new InspectionFailure("inspection/overlong-read");
      if (scanner !== undefined) {
        try {
          scanner.push(chunk);
        } catch (error) {
          throw scannerFailure(error, token);
        }
      }
      const read = hash.bytesRead;
      if (read - lastProgressBytes >= out.progressIntervalBytes && read < declared) {
        const t = now();
        if (t - lastProgressAt >= out.progressIntervalMs) {
          lastProgressBytes = read;
          lastProgressAt = t;
          await send({ type: "progress", path: outputPath, declaredBytes: declared, bytesRead: read, phase });
        }
      }
    };

    if (!ended) {
      for await (const chunk of withPrefix(held, iterator)) await feed(chunk);
    } else {
      for (const chunk of held) await feed(chunk);
    }
    token?.throwIfCancelled();
    if (hash.bytesRead < declared) throw new InspectionFailure("inspection/short-read");
    if (hash.bytesRead !== declared) throw new InspectionFailure("inspection/overlong-read");

    let merged: MergedFindings = { observations: [], summaries: [], incomplete: false };
    if (scanner !== undefined) {
      let result: TensorScanResult | PickleScanResult;
      scannerOpen = false;
      try {
        result = scanner.finish();
      } catch (error) {
        throw scannerFailure(error, token);
      }
      try {
        merged = mergeResultFindings(result, klass);
      } catch {
        throw new InspectionFailure("inspection/scanner-failed");
      }
    } else if (torch) {
      merged = torch;
    } else if (klass === "torch-zip") {
      merged.incomplete = true;
      merged.summaries.push({
        kind: INSPECTION_FINDING_KINDS.nestedUnscanned,
        detail: "zip-based checkpoint; its embedded pickle was hashed but not scanned",
      });
    }

    let sha256: string;
    try {
      sha256 = hash.finish();
    } catch {
      throw new InspectionFailure("inspection/hash-failed");
    }
    const bare: InspectionFile = { path: outputPath, size: declared, sha256, findings: [], incomplete: false };
    // `false` is one byte longer than `true`, so the bare size is an upper bound for either flag.
    const budget = out.maxFileEventBytes - utf8Bytes(JSON.stringify(bare));
    if (budget < 0) throw new InspectionFailure("inspection/output-too-large");
    let bounded: { findings: IntakeScanFinding[]; incomplete: boolean };
    try {
      bounded = boundFindings(merged.observations, merged.summaries, out, budget);
    } catch {
      throw new InspectionFailure("inspection/scanner-failed");
    }
    const file: InspectionFile = { ...bare, findings: bounded.findings, incomplete: merged.incomplete || bounded.incomplete };
    if (utf8Bytes(JSON.stringify(file)) > out.maxFileEventBytes) throw new InspectionFailure("inspection/output-too-large");
    await send({ type: "progress", path: outputPath, declaredBytes: declared, bytesRead: declared, phase: "done" });
    ok = true;
    return file;
  } finally {
    if (!ok) {
      // Close an abandoned scanner (it drops its header buffer and symbolic state); its result is discarded.
      if (scannerOpen && scanner !== undefined) {
        try { scanner.finish(); } catch { /* the rejection already has its reason */ }
      }
      try { await stream.cancel(); } catch { /* cleanup must not mask the rejection */ }
    }
  }
}

function checkChunk(chunk: Uint8Array, limits: IntakeLimits): void {
  if (!(chunk instanceof Uint8Array)) throw new InspectionFailure("inspection/reader-failed");
  if (chunk.byteLength > limits.maxReadChunkBytes) throw new InspectionFailure("inspection/chunk-too-large");
}
