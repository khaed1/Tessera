/**
 * Bounded, streaming GGUF header inspection.
 *
 * Supported wire versions are 2 and 3, in the GGUF-required little-endian
 * byte order.  Metadata supports all v3 scalar types and one-dimensional
 * arrays of scalar types (arrays of arrays are deliberately rejected).  The
 * tensor layouts below are the stable ggml layouts supported by this scanner;
 * an unknown layout is rejected rather than guessed.
 */

import { IntakeError, checkHeaderBytes, type IntakeLimits } from "./policy.js";
import type {
  CancellationToken, ChunkFedScanner, IntakeMember, TensorHeaderEntry, TensorScanResult,
} from "./ports.js";
import type { ScanTensors } from "./ports.js";

const MAGIC = [0x47, 0x47, 0x55, 0x46]; // "GGUF", little endian only.
const DEFAULT_ALIGNMENT = 32n;
/** Bump when what this scanner accepts or reports changes; part of the resume key. */
export const GGUF_SCANNER_VERSION = "gguf-header/1";

const MAX_ALIGNMENT = 1n << 20n;
const MAX_NAME_BYTES = 4096n;
// These caps are independent of byte caps.  At the default 256 MiB base heap,
// 100k retained names/entries and keys remain comfortably below the budget.
const MAX_METADATA_ENTRIES = 100_000n;
const MAX_TENSOR_ENTRIES = 100_000n;
const MAX_ARRAY_VALUES = 1_000_000n;
const MAX_TENSOR_DIMS = 4;

type GgmlLayout = readonly [name: string, blockElements: bigint, blockBytes: bigint];

// Types which have stable, specified block widths in GGUF v2/v3.  Newer or
// vendor-specific values are intentionally not inferred from their numeric id.
const GGML_LAYOUTS: ReadonlyMap<number, GgmlLayout> = new Map([
  [0, ["F32", 1n, 4n]], [1, ["F16", 1n, 2n]],
  [2, ["Q4_0", 32n, 18n]], [3, ["Q4_1", 32n, 20n]],
  [6, ["Q5_0", 32n, 22n]], [7, ["Q5_1", 32n, 24n]],
  [8, ["Q8_0", 32n, 34n]], [9, ["Q8_1", 32n, 40n]],
  [10, ["Q2_K", 256n, 84n]], [11, ["Q3_K", 256n, 110n]],
  [12, ["Q4_K", 256n, 144n]], [13, ["Q5_K", 256n, 176n]],
  [14, ["Q6_K", 256n, 210n]], [15, ["Q8_K", 256n, 292n]],
  [16, ["IQ2_XXS", 256n, 66n]], [17, ["IQ2_XS", 256n, 74n]],
  [18, ["IQ3_XXS", 256n, 98n]], [19, ["IQ1_S", 256n, 50n]],
  [20, ["IQ4_NL", 32n, 18n]], [21, ["IQ3_S", 256n, 110n]],
  [22, ["IQ2_S", 256n, 82n]], [23, ["IQ4_XS", 256n, 136n]],
  [24, ["I8", 1n, 1n]], [25, ["I16", 1n, 2n]], [26, ["I32", 1n, 4n]],
  [27, ["I64", 1n, 8n]], [28, ["F64", 1n, 8n]], [29, ["IQ1_M", 256n, 56n]],
  [30, ["BF16", 1n, 2n]],
]);

// GGUF metadata value types.  ARRAY (9) is handled separately.
const METADATA_WIDTH: ReadonlyMap<number, number> = new Map([
  [0, 1], [1, 1], [2, 2], [3, 2], [4, 4], [5, 4], [6, 4], [7, 1],
  [10, 8], [11, 8], [12, 8],
]);

function malformed(message: string): IntakeError {
  return new IntakeError("intake/header-too-large", `invalid GGUF header: ${message}`);
}

function memberError(member: IntakeMember, limits: IntakeLimits, requireStream = false): void {
  if (member.kind !== "file" || (requireStream && !member.openStream)) throw malformed("member is not a readable file");
  if (member.declaredBytes < 0n) throw new IntakeError("intake/counter-overflow", "GGUF member size must not be negative");
  if (member.declaredBytes > limits.maxFileBytes) {
    throw new IntakeError("intake/entry-too-large", "GGUF member exceeds maxFileBytes", {
      path: member.path.raw, declaredBytes: member.declaredBytes.toString(), limit: limits.maxFileBytes.toString(),
    });
  }
}

function littleU32(bytes: Uint8Array): number {
  return (bytes[0]! | (bytes[1]! << 8) | (bytes[2]! << 16) | (bytes[3]! << 24)) >>> 0;
}

function littleU64(bytes: Uint8Array): bigint {
  let value = 0n;
  for (let index = 7; index >= 0; index -= 1) value = (value << 8n) | BigInt(bytes[index]!);
  return value;
}

function isPowerOfTwo(value: bigint): boolean {
  return value > 0n && (value & (value - 1n)) === 0n;
}

interface FixedTask {
  readonly kind: "fixed";
  readonly bytes: Uint8Array;
  filled: number;
  readonly done: (bytes: Uint8Array) => void;
}

interface SkipTask {
  readonly kind: "skip";
  remaining: bigint;
  readonly onBytes?: (bytes: Uint8Array) => void;
  readonly done: () => void;
}

type Task = FixedTask | SkipTask;

/** A synchronous parser; it retains at most one primitive, one name/key, and result state. */
class GgufScanner implements ChunkFedScanner<TensorScanResult> {
  readonly #member: IntakeMember;
  readonly #limits: IntakeLimits;
  readonly #token: CancellationToken | undefined;
  #chunk: Uint8Array | undefined;
  #offset = 0;
  #task: Task | undefined;
  #phase: "magic" | "version" | "tensor-count" | "metadata-count" | "metadata-key" | "metadata-type" | "tensor-name" | "tensor-rank" | "tensor-dimension" | "tensor-type" | "tensor-offset" | "padding" | "done" = "magic";
  #consumed = 0n;
  #headerEnd = 0n;
  #dataStart = 0n;
  #alignment = DEFAULT_ALIGNMENT;
  #metadataRemaining = 0n;
  #tensorRemaining = 0n;
  #metadataKey = "";
  #metadataType = 0;
  #arrayType = 0;
  #arrayRemaining = 0n;
  #tensorName = "";
  #tensorRank = 0;
  #tensorDimensions: bigint[] = [];
  #tensorType: GgmlLayout | undefined;
  #entries: TensorHeaderEntry[] = [];
  #metadataKeys = new Set<string>();
  #tensorNames = new Set<string>();
  #result: TensorScanResult | undefined;
  #failure: unknown;

  constructor(member: IntakeMember, limits: IntakeLimits, token?: CancellationToken) {
    this.#member = member;
    this.#limits = limits;
    this.#token = token;
    memberError(member, limits);
    checkHeaderBytes(limits, 0n);
  }

  push(chunk: Uint8Array): void {
    this.#checkToken();
    if (this.#failure) throw this.#failure;
    if (this.#result) return; // Tensor payload is intentionally ignored.
    if (!(chunk instanceof Uint8Array) || chunk.byteLength > this.#limits.maxReadChunkBytes) {
      throw this.#fail(malformed("chunk exceeds maxReadChunkBytes"));
    }
    if (this.#chunk && this.#offset !== this.#chunk.byteLength) throw this.#fail(malformed("scanner input was not drained"));
    this.#chunk = chunk;
    this.#offset = 0;
    try {
      this.#pump();
    } catch (error) {
      throw this.#fail(error);
    }
  }

  finish(): TensorScanResult {
    this.#checkToken();
    if (this.#failure) throw this.#failure;
    if (!this.#result) throw this.#fail(malformed("truncated before the complete header"));
    return this.#result;
  }

  #fail(error: unknown): unknown {
    this.#failure ??= error;
    return this.#failure;
  }

  #checkToken(): void {
    this.#token?.throwIfCancelled();
  }

  #remaining(): number {
    return this.#chunk ? this.#chunk.byteLength - this.#offset : 0;
  }

  #prepare(bytes: bigint): void {
    if (bytes < 0n || this.#consumed + bytes < this.#consumed) throw malformed("header length overflow");
    const end = this.#consumed + bytes;
    checkHeaderBytes(this.#limits, end);
    if (end > this.#member.declaredBytes) throw malformed("header exceeds declared member size");
  }

  #charge(bytes: number): void {
    const delta = BigInt(bytes);
    this.#prepare(delta);
    this.#consumed += delta;
  }

  #fixed(length: number, done: (bytes: Uint8Array) => void): void {
    this.#prepare(BigInt(length));
    this.#task = { kind: "fixed", bytes: new Uint8Array(length), filled: 0, done };
  }

  #skip(length: bigint, done: () => void, onBytes?: (bytes: Uint8Array) => void): void {
    this.#prepare(length);
    if (length === 0n) {
      done();
      return;
    }
    this.#task = { kind: "skip", remaining: length, done, onBytes };
  }

  #drainTask(): boolean {
    const task = this.#task;
    if (!task) return true;
    if (task.kind === "fixed") {
      const available = this.#remaining();
      if (available === 0) return false;
      const take = Math.min(available, task.bytes.byteLength - task.filled);
      task.bytes.set(this.#chunk!.subarray(this.#offset, this.#offset + take), task.filled);
      task.filled += take;
      this.#offset += take;
      this.#charge(take);
      if (task.filled !== task.bytes.byteLength) return false;
      this.#task = undefined;
      task.done(task.bytes);
      return true;
    }
    const available = this.#remaining();
    if (available === 0) return false;
    const take = Number(task.remaining < BigInt(available) ? task.remaining : BigInt(available));
    const bytes = this.#chunk!.subarray(this.#offset, this.#offset + take);
    task.onBytes?.(bytes);
    this.#offset += take;
    task.remaining -= BigInt(take);
    this.#charge(take);
    if (task.remaining !== 0n) return false;
    this.#task = undefined;
    task.done();
    return true;
  }

  #string(capture: boolean, done: (value: string) => void): void {
    this.#fixed(8, (lengthBytes) => {
      const length = littleU64(lengthBytes);
      if (capture && length > MAX_NAME_BYTES) throw malformed("metadata key or tensor name is too long");
      this.#prepare(length);
      const decoder = new TextDecoder("utf-8", { fatal: true });
      const saved = capture ? new Uint8Array(Number(length)) : undefined;
      let savedOffset = 0;
      this.#skip(length, () => {
        let value: string;
        try {
          decoder.decode();
          value = saved ? new TextDecoder("utf-8", { fatal: true }).decode(saved) : "";
        } catch {
          throw malformed("string is not valid UTF-8");
        }
        done(value);
      }, (bytes) => {
        try {
          decoder.decode(bytes, { stream: true });
        } catch {
          throw malformed("string is not valid UTF-8");
        }
        if (saved) {
          saved.set(bytes, savedOffset);
          savedOffset += bytes.byteLength;
        }
      });
    });
  }

  #minimum(count: bigint, bytesEach: bigint, label: string): void {
    if (count < 0n || bytesEach < 1n || count > (this.#limits.maxParsedHeaderBytes - this.#consumed) / bytesEach) {
      throw malformed(`${label} count cannot fit in the remaining header budget`);
    }
  }

  #completeMetadataValue(): void {
    this.#metadataRemaining -= 1n;
    this.#phase = this.#metadataRemaining === 0n ? "tensor-name" : "metadata-key";
  }

  #readMetadataValue(): void {
    const type = this.#metadataType;
    if (this.#metadataKey === "general.alignment" && type !== 4) {
      throw malformed("general.alignment must be uint32");
    }
    if (type === 8) return this.#string(false, () => this.#completeMetadataValue());
    if (type === 9) {
      this.#fixed(4, (elementType) => {
        this.#arrayType = littleU32(elementType);
        if (this.#arrayType === 9 || (!METADATA_WIDTH.has(this.#arrayType) && this.#arrayType !== 8)) {
          throw malformed("metadata array has an unsupported element type");
        }
        this.#fixed(8, (countBytes) => {
          const count = littleU64(countBytes);
          if (count > MAX_ARRAY_VALUES) throw malformed("metadata array has too many elements");
          this.#minimum(count, this.#arrayType === 8 ? 8n : BigInt(METADATA_WIDTH.get(this.#arrayType)!), "metadata array");
          this.#arrayRemaining = count;
          this.#readArrayValue();
        });
      });
      return;
    }
    const width = METADATA_WIDTH.get(type);
    if (!width) throw malformed("metadata has an unsupported value type");
    if (this.#metadataKey === "general.alignment") {
      this.#fixed(4, (value) => {
        this.#alignment = BigInt(littleU32(value));
        if (!isPowerOfTwo(this.#alignment) || this.#alignment > MAX_ALIGNMENT) throw malformed("general.alignment is invalid");
        this.#completeMetadataValue();
      });
      return;
    }
    if (type === 7) {
      this.#fixed(1, (value) => {
        if (value[0] !== 0 && value[0] !== 1) throw malformed("boolean metadata value is not 0 or 1");
        this.#completeMetadataValue();
      });
      return;
    }
    this.#skip(BigInt(width), () => this.#completeMetadataValue());
  }

  #readArrayValue(): void {
    if (this.#arrayRemaining === 0n) return this.#completeMetadataValue();
    const type = this.#arrayType;
    const next = () => { this.#arrayRemaining -= 1n; this.#readArrayValue(); };
    if (type === 8) return this.#string(false, next);
    const width = METADATA_WIDTH.get(type);
    if (!width) throw malformed("metadata array has an unsupported element type");
    if (type === 7) {
      this.#fixed(1, (value) => {
        if (value[0] !== 0 && value[0] !== 1) throw malformed("boolean metadata array value is not 0 or 1");
        next();
      });
      return;
    }
    this.#skip(BigInt(width), next);
  }

  #completeTensor(): void {
    const layout = this.#tensorType;
    if (!layout) throw malformed("tensor has no ggml type");
    let elements = 1n;
    for (const dimension of this.#tensorDimensions) elements *= dimension;
    if (elements % layout[1] !== 0n) throw malformed("tensor dimensions do not fill complete ggml blocks");
    const length = (elements / layout[1]) * layout[2];
    const offset = this.#pendingTensorOffset;
    this.#entries.push({ name: this.#tensorName, dtype: layout[0], shape: [...this.#tensorDimensions], offsetBytes: offset, lengthBytes: length });
    this.#tensorRemaining -= 1n;
    // Return through tensor-name once more to calculate the aligned data
    // section from the completed descriptor stream.
    this.#phase = "tensor-name";
  }

  #pendingTensorOffset = 0n;

  #finalize(): void {
    const ranges: Array<{ start: bigint; end: bigint; entry: TensorHeaderEntry }> = [];
    for (const entry of this.#entries) {
      if (entry.offsetBytes % this.#alignment !== 0n) throw malformed("tensor offset is not aligned");
      const start = this.#dataStart + entry.offsetBytes;
      const end = start + entry.lengthBytes;
      if (start < this.#dataStart || end < start || end > this.#member.declaredBytes) throw malformed("tensor range is outside the member");
      ranges.push({ start, end, entry });
    }
    ranges.sort((left, right) => left.start < right.start ? -1 : left.start > right.start ? 1 : 0);
    for (let index = 1; index < ranges.length; index += 1) {
      if (ranges[index - 1]!.end > ranges[index]!.start) throw malformed("tensor byte ranges overlap");
    }
    const entries = this.#entries.map((entry) => Object.freeze({
      ...entry, offsetBytes: this.#dataStart + entry.offsetBytes, shape: Object.freeze([...entry.shape]),
    }));
    this.#result = Object.freeze({ format: "gguf", headerBytes: this.#dataStart, entries: Object.freeze(entries), findings: Object.freeze([]) });
    this.#phase = "done";
  }

  #pump(): void {
    for (;;) {
      this.#checkToken();
      if (!this.#drainTask()) return;
      if (this.#result || this.#phase === "done") return;
      // A completion callback can schedule the next field while retaining the
      // same phase (notably a string length followed by its bytes).  Drain
      // that field before the phase switch schedules anything else.
      if (this.#task) continue;
      switch (this.#phase) {
        case "magic":
          this.#fixed(4, (magic) => {
            if (!MAGIC.every((value, index) => magic[index] === value)) throw malformed("magic or byte order is unsupported");
            this.#phase = "version";
          });
          break;
        case "version":
          this.#fixed(4, (version) => {
            const value = littleU32(version);
            if (value !== 2 && value !== 3) throw malformed("only GGUF versions 2 and 3 are supported");
            this.#phase = "tensor-count";
          });
          break;
        case "tensor-count":
          this.#fixed(8, (count) => {
            this.#tensorRemaining = littleU64(count);
            if (this.#tensorRemaining > MAX_TENSOR_ENTRIES) throw malformed("too many tensor descriptors");
            this.#minimum(this.#tensorRemaining, 33n, "tensor descriptor");
            this.#phase = "metadata-count";
          });
          break;
        case "metadata-count":
          this.#fixed(8, (count) => {
            this.#metadataRemaining = littleU64(count);
            if (this.#metadataRemaining > MAX_METADATA_ENTRIES) throw malformed("too many metadata entries");
            this.#minimum(this.#metadataRemaining, 14n, "metadata");
            this.#phase = this.#metadataRemaining === 0n ? "tensor-name" : "metadata-key";
          });
          break;
        case "metadata-key":
          this.#string(true, (key) => {
            if (key.length === 0 || this.#metadataKeys.has(key)) throw malformed("metadata key is empty or duplicated");
            this.#metadataKeys.add(key);
            this.#metadataKey = key;
            this.#phase = "metadata-type";
          });
          break;
        case "metadata-type":
          this.#fixed(4, (type) => { this.#metadataType = littleU32(type); this.#readMetadataValue(); });
          break;
        case "tensor-name":
          if (this.#tensorRemaining === 0n) {
            this.#headerEnd = this.#consumed;
            this.#dataStart = (this.#headerEnd + this.#alignment - 1n) & ~(this.#alignment - 1n);
            this.#phase = "padding";
            break;
          }
          this.#string(true, (name) => {
            if (name.length === 0 || this.#tensorNames.has(name)) throw malformed("tensor name is empty or duplicated");
            this.#tensorNames.add(name);
            this.#tensorName = name;
            this.#tensorDimensions = [];
            this.#tensorRank = 0;
            this.#tensorType = undefined;
            this.#phase = "tensor-rank";
          });
          break;
        case "tensor-rank":
          this.#fixed(4, (rank) => {
            const value = littleU32(rank);
            if (value < 1 || value > MAX_TENSOR_DIMS) throw malformed("tensor rank is unsupported");
            this.#tensorRank = value;
            this.#phase = "tensor-dimension";
          });
          break;
        case "tensor-dimension":
          this.#fixed(8, (dimension) => {
            const value = littleU64(dimension);
            if (value === 0n) throw malformed("tensor dimension is zero");
            this.#tensorDimensions.push(value);
            this.#phase = this.#tensorDimensions.length === this.#tensorRank ? "tensor-type" : "tensor-dimension";
          });
          break;
        case "tensor-type":
          this.#fixed(4, (type) => {
            const layout = GGML_LAYOUTS.get(littleU32(type));
            if (!layout) throw malformed("tensor has an unsupported ggml type");
            this.#tensorType = layout;
            this.#phase = "tensor-offset";
          });
          break;
        case "tensor-offset":
          this.#fixed(8, (offset) => { this.#pendingTensorOffset = littleU64(offset); this.#completeTensor(); });
          break;
        case "padding": {
          const padding = this.#dataStart - this.#consumed;
          if (padding < 0n) throw malformed("header alignment overflow");
          this.#skip(padding, () => this.#finalize());
          break;
        }
        default:
          throw malformed("internal parser state");
      }
    }
  }
}

/** Create a synchronous chunk-fed GGUF scanner.  It never opens `member`'s stream. */
export function createGgufScanner(
  member: IntakeMember,
  limits: IntakeLimits,
  token?: CancellationToken,
): ChunkFedScanner<TensorScanResult> {
  return new GgufScanner(member, limits, token);
}

/** Standalone adapter: opens and streams a member exactly once, then discards its tensor payload. */
export const scanGguf: ScanTensors = async (member, limits, token) => {
  memberError(member, limits, true);
  token?.throwIfCancelled();
  const stream = member.openStream!(token);
  const scanner = createGgufScanner(member, limits, token);
  try {
    for await (const chunk of stream.chunks()) {
      token?.throwIfCancelled();
      scanner.push(chunk);
    }
    return scanner.finish();
  } catch (error) {
    try { await stream.cancel(error); } catch { /* cancellation is best-effort; retain the scan error */ }
    throw error;
  }
};
