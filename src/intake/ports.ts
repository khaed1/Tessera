/**
 * Type-only contracts for Job 5's next wave: archive/directory reading,
 * safetensors/GGUF header inspection, pickle opcode scanning, and the
 * technology-neutral isolation boundary that runs them.
 *
 * Nothing here is a runtime value. Every export is a type or interface, so
 * importing this module has no runtime effect and no child inspection
 * process needs to load any schema or persistence code to satisfy it.
 */

import type { IntakeErrorCode, IntakeLimits } from "./policy.js";
import type { ValidatedPath } from "./paths.js";

/** Cooperative cancellation, checked between bounded units of work. Never used to force-kill a thread. */
export interface CancellationToken {
  readonly isCancelled: boolean;
  throwIfCancelled(): void;
}

/** Running, overflow-safe counters a reader/scanner updates as it makes progress. Mirrors `PackageAccounting`. */
export interface IntakeAccounting {
  addEntry(entry: { readonly path: string; readonly declaredBytes: bigint; readonly isDirectory?: boolean }): void;
  addActualBytes(actualBytes: bigint): void;
  addMetadataBytes(metadataBytes: bigint): void;
}

/** Per-file progress reported during a long-running intake, for operation status. */
export interface IntakeProgress {
  readonly path: string;
  readonly declaredBytes: bigint;
  readonly bytesRead: bigint;
  readonly phase: "hashing" | "header-scan" | "pickle-scan" | "done";
}

export type ProgressSink = (progress: IntakeProgress) => void;

/** A fixed-size, seekable, read-only byte source. Implementations must never buffer the whole source in memory. */
export interface SizedRandomAccessSource {
  readonly sizeBytes: bigint;
  /** Read exactly `length` bytes (or fewer at end-of-source) starting at `position`, without loading more than `length` bytes at a time. */
  read(position: bigint, length: number, token?: CancellationToken): Promise<Uint8Array>;
  close(): Promise<void>;
}

/** A sequential, bounded-chunk byte stream, such as one tar/zip member being hashed or scanned. */
export interface BoundedByteStream {
  /** Borrow the pinned directory file while its chunk iterator is active. */
  readonly source?: SizedRandomAccessSource;
  /** Yields chunks no larger than the configured `maxReadChunkBytes`. Throws if the source grows or shrinks mid-read. */
  chunks(): AsyncIterable<Uint8Array>;
  cancel(reason?: unknown): Promise<void>;
}

/** One archive or directory member, visited without being executed, extracted in full, or copied. */
export interface IntakeMember {
  readonly path: ValidatedPath;
  readonly kind: "file" | "directory" | "link" | "special";
  readonly declaredBytes: bigint;
  /** Present only for `kind === "link"`; never followed or resolved by the visitor itself. */
  readonly linkTarget?: string;
  /** Open the member's content as a bounded stream. Absent for directories, links and special files. */
  openStream?(token?: CancellationToken): BoundedByteStream;
}

/** Visits members of a tar/zip/directory input strictly in sequence, applying `limits` and `accounting` as it goes. */
export interface SequentialMemberVisitor {
  visit(
    input: WithInputHandle,
    onMember: (member: IntakeMember) => Promise<void> | void,
    options: { readonly limits: IntakeLimits; readonly accounting: IntakeAccounting; readonly token?: CancellationToken },
  ): Promise<void>;
}

/** A bounded-lifetime handle to validated input (a directory or an opened tar/zip), released by `withInput`. */
export interface WithInputHandle {
  readonly kind: "directory" | "tar" | "zip";
  readonly root: SizedRandomAccessSource | { readonly directoryPath: string };
}

/** Opens `inputPath` for the duration of `use`, enforcing early rejection (size/type) before `use` runs, and always releasing afterward. */
export type WithInput = <T>(
  inputPath: string,
  limits: IntakeLimits,
  use: (handle: WithInputHandle) => Promise<T>,
) => Promise<T>;

/** Reads tar (optionally gzip-compressed) entries sequentially without external programs. */
export type ReadTar = (
  source: SizedRandomAccessSource,
  limits: IntakeLimits,
  token?: CancellationToken,
) => AsyncIterable<IntakeMember>;

/** Reads zip entries sequentially (central directory validated against local headers) without external programs. */
export type ReadZip = (
  source: SizedRandomAccessSource,
  limits: IntakeLimits,
  token?: CancellationToken,
) => AsyncIterable<IntakeMember>;

/** A single declared tensor/parameter entry found in a safetensors/GGUF header. Never the tensor's bytes. */
export interface TensorHeaderEntry {
  readonly name: string;
  readonly dtype: string;
  readonly shape: readonly bigint[];
  readonly offsetBytes: bigint;
  readonly lengthBytes: bigint;
}

export interface TensorScanResult {
  readonly format: "safetensors" | "gguf";
  readonly headerBytes: bigint;
  readonly entries: readonly TensorHeaderEntry[];
  readonly findings: readonly IntakeScanFinding[];
}

/** Reads and validates a safetensors/GGUF header by its own declared length, capped by `maxParsedHeaderBytes`. Never maps or loads tensor data. */
export type ScanTensors = (
  member: IntakeMember,
  limits: IntakeLimits,
  token?: CancellationToken,
) => Promise<TensorScanResult>;

/** One observation from scanning a file's bytes. Records a fact (e.g. "imports module X"), never a safety verdict. */
export interface IntakeScanFinding {
  readonly kind: string;
  readonly detail: string;
}

export interface PickleScanResult {
  readonly opcodeCount: number;
  readonly scannedBytes: bigint;
  readonly truncated: boolean;
  readonly findings: readonly IntakeScanFinding[];
}

/** Scans a pickle file's opcode stream up to `maxPickleScanBytes`, recording module/name imports as Findings. Never unpickles or executes. */
export type ScanPickle = (
  member: IntakeMember,
  limits: IntakeLimits,
  token?: CancellationToken,
) => Promise<PickleScanResult>;

/** Feeds bounded chunks to a scanner that accumulates a bounded result and reports progress; used by both tensor and pickle scanners. */
export interface ChunkFedScanner<TResult> {
  /** Process one chunk no larger than `maxReadChunkBytes`. Must not retain chunks beyond the call. */
  push(chunk: Uint8Array): void;
  /** Finalize after the stream ends or a limit is hit. Must be safe to call exactly once. */
  finish(): TResult;
}

/** The isolation profile a result was produced under. Only `"process"` exists today; new values must be additive. */
export type IsolationProfile = "process";

/** The phases a file passes through while it is inspected. */
export type InspectionPhase = IntakeProgress["phase"];

/** How far the inspection of one file has got. Paths are relative and NFC; counts are non-negative safe integers. */
export interface InspectionProgressEvent {
  readonly type: "progress";
  readonly path: string;
  readonly declaredBytes: number;
  readonly bytesRead: number;
  readonly phase: InspectionPhase;
}

/** Everything observed about one file. `incomplete` means a scan stopped early; the hash always covers the whole file. */
export interface InspectedFile {
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
  readonly findings: readonly IntakeScanFinding[];
  readonly incomplete: boolean;
}

export interface InspectionFileEvent {
  readonly type: "file";
  readonly file: InspectedFile;
}

/**
 * The one terminal event. `reason` is a policy code, present exactly when the
 * outcome is `rejected`. It is delivered only once the isolated inspection has
 * also shut down cleanly, so a consumer that saw it holds a complete result.
 */
export interface InspectionEndEvent {
  readonly type: "end";
  readonly outcome: "observed" | "rejected";
  readonly reason?: IntakeErrorCode;
}

export type InspectionEvent = InspectionProgressEvent | InspectionFileEvent | InspectionEndEvent;

/** Receives events one at a time and in order. The next event is not read until the returned promise settles. */
export type InspectionEventSink = (event: InspectionEvent) => Promise<void> | void;

/** The single input an inspection may read. */
export interface InspectionInput {
  /** Absolute, already-resolved path: no links, `.`/`..` segments or wildcards. */
  readonly path: string;
  readonly kind: "directory" | "file";
  /**
   * Total bytes when known. Budgets scale from it at launch. Without it, a
   * directory's budgets are sized for the package cap, since its total is not known.
   * A file's own size is the least its budgets are sized for, whatever is stated here.
   */
  readonly totalBytes?: bigint;
  /**
   * `"compressed"` when the input is a compressed stream or archive, whose
   * expanded size can reach `maxCompressionRatio` times its size. Budgets then
   * assume that worst case. The parent never opens the input to find out, so the
   * caller states it. Defaults to `"stored"`.
   */
  readonly encoding?: "stored" | "compressed";
}

/** Ceilings for one inspection. They only ever tighten what the policy and the profile's own hard caps allow. */
export interface IsolationBudgets {
  readonly timeMs: number;
  readonly inactivityMs: number;
  readonly heapBytes: bigint;
  readonly maxConcurrency: number;
}

/**
 * The one job an isolation profile performs: inspect `input` under `policy`.
 * It names no code. What runs is fixed by the profile, never by the caller.
 */
export interface InspectionJob {
  readonly input: InspectionInput;
  readonly policy: IntakeLimits;
  readonly budgets: IsolationBudgets;
  readonly cancellation?: AbortSignal;
}

/** Why an inspection produced no result. Fixed codes; never paths, content or system messages. */
export type IsolationFailureCode =
  /* refused: the input was never inspected */
  | "job-invalid"
  | "input-unavailable"
  | "grant-ambiguous"
  | "grant-overbroad"
  | "concurrency-exhausted"
  | "runtime-unavailable"
  /* cancelled */
  | "cancelled"
  /* budget-exceeded */
  | "time-exceeded"
  | "inactivity-exceeded"
  | "heap-exceeded"
  | "delivery-timeout"
  /* crashed */
  | "start-failed"
  | "isolation-unverified"
  | "protocol-violation"
  | "terminal-missing"
  | "unclean-exit"
  | "exit-timeout"
  | "delivery-failed";

export type IsolationResult =
  | {
      readonly profile: IsolationProfile;
      readonly outcome: "completed";
      readonly value: InspectionEndEvent;
    }
  | {
      readonly profile: IsolationProfile;
      readonly outcome: "refused" | "cancelled" | "budget-exceeded" | "crashed";
      readonly code: IsolationFailureCode;
    };

/**
 * Runs one inspection isolated from the caller, with read-only access to the
 * input alone and nothing else passed down. Never throws for a failed
 * inspection, and always cleans up before it resolves. Events delivered before
 * a result other than `completed` are partial and must be discarded. A run
 * that finds no free slot is refused, not queued. One implementation (the
 * `"process"` profile) exists; call sites depend only on this interface.
 */
export interface IsolationRunner {
  run(job: InspectionJob, onEvent: InspectionEventSink): Promise<IsolationResult>;
}
