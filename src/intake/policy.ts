/**
 * Intake policy: configurable limits, stable error codes and overflow-safe
 * package accounting for Job 5 (intake + validation).
 *
 * Nothing here loads, executes or extracts package content. This module only
 * decides, from declared and observed sizes, whether an intake must be
 * rejected before any archive member is read in full.
 */

const KiB = 1024n;
const MiB = KiB * 1024n;
const GiB = MiB * 1024n;

/** Smallest child heap the process runner accepts; a policy below it can never run. */
export const MIN_INSPECTION_HEAP_BYTES = 64 * Number(MiB);
const TiB = GiB * 1024n;

/** Largest value a byte counter or limit may hold. Keeps accounting overflow-safe on 64-bit bigint math. */
export const MAX_ACCOUNTABLE_BYTES = 16n * TiB;

/**
 * The largest wall-clock budget any policy may use for one inspection, and the
 * wall-clock hard cap of the process profile. Above a day, so that the default
 * 4 TiB package fits (see `DEFAULT_INTAKE_LIMITS.time`).
 */
export const MAX_WALL_CLOCK_MS = 36 * 60 * 60 * 1000;

/**
 * Stable, machine-readable intake rejection codes. Never renumber or reuse; add new codes instead.
 * This is the whole vocabulary: a rejection that crosses the process boundary uses it too, so
 * every rejection a child can report is one a disposition can record.
 */
export const INTAKE_ERROR_CODES = [
  "intake/path-absolute",
  "intake/path-drive",
  "intake/path-traversal",
  "intake/path-ambiguous",
  "intake/path-invalid-utf8",
  "intake/path-too-long",
  "intake/path-collision",
  "intake/path-clash",
  "intake/too-many-entries",
  "intake/too-many-small-files",
  "intake/entry-too-large",
  "intake/package-too-large",
  "intake/metadata-too-large",
  "intake/compression-ratio",
  "intake/nesting-too-deep",
  "intake/link-rejected",
  "intake/special-file-rejected",
  "intake/header-too-large",
  "intake/limit-invalid",
  "intake/counter-overflow",
  "intake/input-changed",
  "intake/format-invalid",
  "intake/format-unsupported",
  "intake/read-failed",
  "intake/result-too-large",
] as const;

export type IntakeErrorCode = (typeof INTAKE_ERROR_CODES)[number];

const INTAKE_ERROR_CODE_SET: ReadonlySet<string> = new Set(INTAKE_ERROR_CODES);

export function isIntakeErrorCode(value: unknown): value is IntakeErrorCode {
  return typeof value === "string" && INTAKE_ERROR_CODE_SET.has(value);
}

/** A JSON-safe description of an intake rejection. Never holds package content. */
export interface IntakeErrorInfo {
  readonly code: IntakeErrorCode;
  readonly message: string;
  readonly details?: { readonly [name: string]: string | number | boolean | null };
}

/** Thrown by policy checks, path validation and accounting. Callers convert it to a Finding/disposition. */
export class IntakeError extends Error {
  override readonly name = "IntakeError";

  constructor(
    readonly code: IntakeErrorCode,
    message: string,
    readonly details?: { readonly [name: string]: string | number | boolean | null },
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }

  toInfo(): IntakeErrorInfo {
    return this.details === undefined
      ? { code: this.code, message: this.message }
      : { code: this.code, message: this.message, details: this.details };
  }
}

/**
 * Size and shape limits applied before any package content is trusted.
 *
 * All byte-valued limits are bigint so that an adversarial declared size
 * (for example a GGUF/safetensors header claiming `Number.MAX_VALUE` bytes)
 * can never round, overflow or compare incorrectly against a limit.
 */
export interface IntakeLimits {
  /** Hard cap on the declared or actual size of a single package member. Default: 1 TiB. */
  readonly maxFileBytes: bigint;
  /** Hard cap on the sum of declared or actual sizes across the whole package. Default: 4 TiB. */
  readonly maxPackageBytes: bigint;
  /** Hard cap on the number of archive/directory entries (including directories and links). */
  readonly maxEntries: number;
  /** A file at or below this size counts toward `maxSmallFiles` (small-file-count bomb defense). */
  readonly smallFileBytes: bigint;
  /** Hard cap on the number of non-directory files at or below `smallFileBytes`. */
  readonly maxSmallFiles: number;
  /** Hard cap on the total bytes of tar/zip header and extra-field metadata read. */
  readonly maxMetadataBytes: bigint;
  /** Hard cap on parsed-model-header bytes (safetensors/GGUF declared header length). */
  readonly maxParsedHeaderBytes: bigint;
  /** Hard cap on bytes scanned per pickle file opcode stream. */
  readonly maxPickleScanBytes: bigint;
  /** Positive safe integer R. Readers enforce expanded <= compressed * R using bigint
   * per compressed stream (zero input allows zero output). Package accounting
   * separately checks actual <= max(1, declared) * R for compatibility. */
  readonly maxCompressionRatio: number;
  /** Hard cap on directory/archive nesting depth. */
  readonly maxNestingDepth: number;
  /** Hard cap on a single path's length in UTF-8 bytes. */
  readonly maxPathBytes: number;
  /** Hard cap on bytes read per I/O chunk while streaming a member. */
  readonly maxReadChunkBytes: number;
  /** Byte-scaled wall-clock budget: `baseMs + ceil(bytes / bytesPerMs)`, capped at `maxMs`. */
  readonly time: ByteScaledBudget;
  /** Byte-scaled inactivity budget: no forward progress (bytes read, chunk scanned) for longer than this aborts the intake. */
  readonly inactivity: ByteScaledBudget;
  /** Byte-scaled heap budget for a single inspection child process, in bytes. */
  readonly heap: ByteScaledBudget;
  /** Hard cap on concurrent isolated inspection child processes for one intake. */
  readonly maxConcurrency: number;
}

/** `value = min(maxMs, baseMs + ceil(bytes / bytesPerMs))`, so budgets grow with declared bytes but never exceed `maxMs`. */
export interface ByteScaledBudget {
  readonly baseMs: number;
  readonly bytesPerMs: bigint;
  readonly maxMs: number;
}

// Separate from the 1 MiB per-frame limit. Reserve for JSON escapes in
// every path and the constant-size fields of each file measurement.
export const MAX_INSPECTION_RESULT_BYTES = 512 * 1024 * 1024;
export function measurementReserve(limits: IntakeLimits): number {
  const names = Math.min(limits.maxEntries * limits.maxPathBytes, Number(limits.maxMetadataBytes));
  return 6 * names + 512 * limits.maxEntries;
}

export function manifestFits(limits: IntakeLimits): boolean {
  return measurementReserve(limits) <= MAX_INSPECTION_RESULT_BYTES;
}

const MAX_TIMER_MS = 2 ** 31 - 1; // Larger Node delays become one millisecond.
const MAX_ENTRIES = 100_000; // One private progress row per file at most.

function assertInteger(name: string, value: number, max = Number.MAX_SAFE_INTEGER, min = 1): void {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new IntakeError("intake/limit-invalid", `${name} must be an integer in [${min}, ${max}]`, { name });
  }
}

function assertRecord(name: string, value: unknown): void {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new IntakeError("intake/limit-invalid", `${name} must be an object`, { name });
  }
}

function assertPositiveBigint(name: string, value: bigint, max: bigint = MAX_ACCOUNTABLE_BYTES): void {
  if (typeof value !== "bigint" || value < 1n || value > max) {
    throw new IntakeError("intake/limit-invalid", `${name} must be a positive bigint at most ${max}`, { name });
  }
}

function assertByteScaledBudget(name: string, budget: ByteScaledBudget): void {
  assertRecord(name, budget);
  const ceiling = name === "heap" ? Number.MAX_SAFE_INTEGER : MAX_TIMER_MS;
  assertInteger(`${name}.baseMs`, budget.baseMs, ceiling);
  assertInteger(`${name}.maxMs`, budget.maxMs, ceiling);
  assertPositiveBigint(`${name}.bytesPerMs`, budget.bytesPerMs);
  if (budget.maxMs < budget.baseMs) {
    throw new IntakeError("intake/limit-invalid", `${name}.maxMs must be at least ${name}.baseMs`, { name });
  }
}

/** Validate a caller-supplied limits object. Throws `intake/limit-invalid` on any out-of-range or malformed field. */
export function assertValidLimits(limits: IntakeLimits): void {
  assertRecord("limits", limits);
  assertPositiveBigint("maxFileBytes", limits.maxFileBytes);
  assertPositiveBigint("maxPackageBytes", limits.maxPackageBytes);
  if (limits.maxPackageBytes < limits.maxFileBytes) {
    throw new IntakeError("intake/limit-invalid", "maxPackageBytes must be at least maxFileBytes", {});
  }
  assertInteger("maxEntries", limits.maxEntries, MAX_ENTRIES);
  assertPositiveBigint("smallFileBytes", limits.smallFileBytes);
  // 0 is a valid, deny-by-default value: no small file is tolerated at all.
  assertInteger("maxSmallFiles", limits.maxSmallFiles, 10_000, 0);
  assertPositiveBigint("maxMetadataBytes", limits.maxMetadataBytes);
  assertPositiveBigint("maxParsedHeaderBytes", limits.maxParsedHeaderBytes);
  assertPositiveBigint("maxPickleScanBytes", limits.maxPickleScanBytes);
  assertInteger("maxCompressionRatio", limits.maxCompressionRatio);
  assertInteger("maxNestingDepth", limits.maxNestingDepth);
  assertInteger("maxPathBytes", limits.maxPathBytes, 4096);
  assertInteger("maxReadChunkBytes", limits.maxReadChunkBytes, 16 * Number(MiB));
  assertByteScaledBudget("time", limits.time);
  assertByteScaledBudget("inactivity", limits.inactivity);
  assertByteScaledBudget("heap", limits.heap);
  if (limits.heap.maxMs < MIN_INSPECTION_HEAP_BYTES) {
    // The process runner refuses a smaller child heap, so such a policy could never inspect anything.
    throw new IntakeError("intake/limit-invalid", `heap.maxMs must be at least ${MIN_INSPECTION_HEAP_BYTES} bytes`, { name: "heap" });
  }
  assertInteger("maxConcurrency", limits.maxConcurrency, 16);
}

/**
 * Count directories against the progress capacity too, conservatively bounding
 * traversal. Reserve a tighter count for cheap-to-create tiny files. The
 * manifest projection packs components by their canonical byte cost.
 * Wall clock: five minutes for startup and per-entry work, plus streaming at
 * 50 000 bytes/ms (50 MB/s) end to end, including hashing and decoding. A 1 TiB
 * file then needs 22 290 233 ms (about 6.2 hours) and a 4 TiB package needs
 * 88 260 931 ms (about 24.5 hours). That is above a 24-hour day, so the cap is
 * 36 hours (`MAX_WALL_CLOCK_MS`): 4 TiB fits with room for slower storage.
 * Inactivity is separate: one minute with no forward progress, plus one
 * millisecond per 64 MiB proven (125 536 ms at 4 TiB), capped at 15 minutes.
 * Heap is sized at launch from the planned bytes; it saturates at 2 GiB.
 * Chunk and worker overrides allow tuning while bounding a single read to
 * 1/16 of the default base heap and fan-out to four times the default.
 */
export const DEFAULT_INTAKE_LIMITS: IntakeLimits = Object.freeze({
  maxFileBytes: TiB,
  maxPackageBytes: 4n * TiB,
  maxEntries: 10_000,
  smallFileBytes: 4n * KiB,
  maxSmallFiles: 5_000,
  maxMetadataBytes: 64n * MiB,
  maxParsedHeaderBytes: 64n * MiB,
  maxPickleScanBytes: 256n * MiB,
  maxCompressionRatio: 100,
  maxNestingDepth: 16,
  maxPathBytes: 4096,
  maxReadChunkBytes: 1_048_576,
  time: Object.freeze({ baseMs: 300_000, bytesPerMs: 50_000n, maxMs: MAX_WALL_CLOCK_MS }),
  inactivity: Object.freeze({ baseMs: 60_000, bytesPerMs: 64n * MiB, maxMs: 15 * 60 * 1000 }),
  heap: Object.freeze({ baseMs: 256 * Number(MiB), bytesPerMs: 256n, maxMs: 2048 * Number(MiB) }),
  maxConcurrency: 4,
});

/**
 * Evaluate a byte-scaled budget in milliseconds for a package of `totalBytes`.
 * Overflow-safe: all arithmetic is bigint until the final, already-capped
 * result is narrowed to a safe integer number of milliseconds.
 */
export function evaluateTimeBudgetMs(budget: ByteScaledBudget, totalBytes: bigint): number {
  return Number(evaluateBudget("time", budget, totalBytes));
}

/** The heap reuses baseMs and maxMs as byte counts, independent of Node's timer limit. */
export function evaluateHeapBudgetBytes(budget: ByteScaledBudget, totalBytes: bigint): bigint {
  return evaluateBudget("heap", budget, totalBytes);
}

function evaluateBudget(name: "time" | "heap", budget: ByteScaledBudget, totalBytes: bigint): bigint {
  assertByteScaledBudget(name, budget);
  assertByteCount(totalBytes);
  const scaled = BigInt(budget.baseMs) + (totalBytes + budget.bytesPerMs - 1n) / budget.bytesPerMs;
  const ceiling = BigInt(budget.maxMs);
  return scaled > ceiling ? ceiling : scaled;
}

function assertByteCount(value: bigint): void {
  if (typeof value !== "bigint" || value < 0n) {
    throw new IntakeError("intake/counter-overflow", "byte count must be a non-negative bigint");
  }
}

/** Overflow-safe running totals for one package intake, checked against `IntakeLimits` as entries are observed. */
export interface PackageAccounting {
  /** Record one observed entry. Throws an `IntakeError` the instant any limit is exceeded. */
  addEntry(entry: { readonly path: string; readonly declaredBytes: bigint; readonly isDirectory?: boolean }): void;
  /** Record additional actual (post-decompression) bytes read against package and declared expansion limits. Throws on ratio or size overflow. */
  addActualBytes(actualBytes: bigint): void;
  /** Record metadata bytes consumed (tar/zip headers, extra fields). Throws `intake/metadata-too-large` past the cap. */
  addMetadataBytes(metadataBytes: bigint): void;
  readonly totalDeclaredBytes: bigint;
  readonly totalActualBytes: bigint;
  readonly totalMetadataBytes: bigint;
  readonly entryCount: number;
  readonly smallFileCount: number;
}

function addBoundedBigint(current: bigint, delta: bigint, max: bigint, code: IntakeErrorCode, message: string): bigint {
  assertByteCount(delta);
  const next = current + delta;
  if (next > max) throw new IntakeError(code, message, { total: next > MAX_ACCOUNTABLE_BYTES ? "overflow" : next.toString() });
  return next;
}

/** Create overflow-safe, limit-checked running totals for one package intake. */
export function createPackageAccounting(limits: IntakeLimits): PackageAccounting {
  assertValidLimits(limits);
  let totalDeclaredBytes = 0n;
  let totalActualBytes = 0n;
  let totalMetadataBytes = 0n;
  let entryCount = 0;
  let smallFileCount = 0;

  return {
    addEntry(entry) {
      assertByteCount(entry.declaredBytes);
      if (entry.declaredBytes > limits.maxFileBytes) {
        throw new IntakeError("intake/entry-too-large", "entry exceeds maxFileBytes", {
          path: entry.path, declaredBytes: entry.declaredBytes.toString(), limit: limits.maxFileBytes.toString(),
        });
      }
      if (entryCount + 1 > limits.maxEntries) {
        throw new IntakeError("intake/too-many-entries", "package exceeds maxEntries", { limit: limits.maxEntries });
      }
      const declared = addBoundedBigint(
        totalDeclaredBytes, entry.declaredBytes, limits.maxPackageBytes,
        "intake/package-too-large", "package exceeds maxPackageBytes",
      );
      if (!entry.isDirectory && entry.declaredBytes <= limits.smallFileBytes) {
        if (smallFileCount >= limits.maxSmallFiles) {
          throw new IntakeError("intake/too-many-small-files", "package exceeds maxSmallFiles", { limit: limits.maxSmallFiles });
        }
        smallFileCount += 1;
      }
      entryCount += 1;
      totalDeclaredBytes = declared;
    },
    addActualBytes(actualBytes) {
      const actual = addBoundedBigint(
        totalActualBytes, actualBytes, limits.maxPackageBytes,
        "intake/package-too-large", "actual bytes exceed maxPackageBytes",
      );
      const denominator = totalDeclaredBytes > 0n ? totalDeclaredBytes : 1n;
      if (actual > denominator * BigInt(limits.maxCompressionRatio)) {
        throw new IntakeError("intake/compression-ratio", "observed expansion exceeds maxCompressionRatio", {
          actualBytes: actual.toString(), declaredBytes: totalDeclaredBytes.toString(), limit: limits.maxCompressionRatio,
        });
      }
      totalActualBytes = actual;
    },
    addMetadataBytes(metadataBytes) {
      totalMetadataBytes = addBoundedBigint(
        totalMetadataBytes, metadataBytes, limits.maxMetadataBytes,
        "intake/metadata-too-large", "metadata exceeds maxMetadataBytes",
      );
    },
    get totalDeclaredBytes() { return totalDeclaredBytes; },
    get totalActualBytes() { return totalActualBytes; },
    get totalMetadataBytes() { return totalMetadataBytes; },
    get entryCount() { return entryCount; },
    get smallFileCount() { return smallFileCount; },
  };
}

/** Check a declared header length (safetensors/GGUF) against `maxParsedHeaderBytes` before any parsing. */
export function checkHeaderBytes(limits: IntakeLimits, declaredHeaderBytes: bigint): void {
  assertByteCount(declaredHeaderBytes);
  if (declaredHeaderBytes > limits.maxParsedHeaderBytes) {
    throw new IntakeError("intake/header-too-large", "declared header exceeds maxParsedHeaderBytes", {
      declaredHeaderBytes: declaredHeaderBytes.toString(), limit: limits.maxParsedHeaderBytes.toString(),
    });
  }
}

/** Check nesting depth (directory or archive-in-archive) against `maxNestingDepth`. */
export function checkNestingDepth(limits: IntakeLimits, depth: number): void {
  if (!Number.isSafeInteger(depth) || depth < 0) {
    throw new IntakeError("intake/limit-invalid", "depth must be a non-negative safe integer", { depth });
  }
  if (depth > limits.maxNestingDepth) {
    throw new IntakeError("intake/nesting-too-deep", "nesting exceeds maxNestingDepth", { depth, limit: limits.maxNestingDepth });
  }
}
