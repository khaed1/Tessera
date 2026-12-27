/**
 * Header-only safetensors inspection. No tensor is mapped or deserialized.
 *
 * Supported byte-aligned dtypes: BOOL, I8/U8, I16/U16, I32/U32, I64/U64,
 * F16/BF16, F32/F64, F8_E4M3 and F8_E5M2. Other/packed dtypes fail closed.
 *
 * Memory bounds, independent of member size: at most 64 MiB of header bytes
 * (ArrayBuffer storage), 64 KiB per encoded JSON string, 4 Mi UTF-16 code
 * units decoded in total, 65,536 tensor/metadata properties combined, and
 * 262,144 bigint dimensions (rank <= 32). The parser has three fixed schema
 * levels, not a recursive JSON tree. It never decodes the entire header to a
 * JS string. These bounds leave room under the policy's 256 MiB base heap;
 * header storage is external to that heap. Results retain neither metadata
 * values nor header/chunk buffers. Policy can lower these bounds, not raise
 * the hard parser ceilings. Whitespace work is bounded by the header cap.
 */
import { TextDecoder, types } from "node:util";
import { assertValidLimits, checkHeaderBytes, IntakeError, type IntakeLimits } from "./policy.js";
import type {
  CancellationToken, ChunkFedScanner, IntakeMember, ScanTensors, TensorHeaderEntry, TensorScanResult,
} from "./ports.js";

/** Bump when what this scanner accepts or reports changes; part of the resume key. */
export const SAFETENSORS_SCANNER_VERSION = "safetensors-header/1";

const MAX_HEADER_BYTES = 64n * 1024n * 1024n;
const MAX_STRING_BYTES = 64 * 1024;
const MAX_DECODED_UNITS = 4 * 1024 * 1024;
// Equal to the policy's hard maxEntries ceiling; a lower configured maxEntries lowers it further.
const MAX_PROPERTIES = 10_000;
const MAX_RANK = 32;
const MAX_DIMENSIONS = 262_144;
const U64_MAX = (1n << 64n) - 1n;
// Match the shared hash primitive's accounting: shadowed view properties
// must not let a chunk under-report the bytes supplied by its backing view.
const typedArrayByteLength = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype) as object, "byteLength",
)!.get as (this: Uint8Array) => number;
const WIDTHS: ReadonlyMap<string, bigint> = new Map([
  ["BOOL", 1n], ["I8", 1n], ["U8", 1n], ["F8_E4M3", 1n], ["F8_E5M2", 1n],
  ["I16", 2n], ["U16", 2n], ["F16", 2n], ["BF16", 2n],
  ["I32", 4n], ["U32", 4n], ["F32", 4n],
  ["I64", 8n], ["U64", 8n], ["F64", 8n],
]);

/** Local format/lifecycle errors; policy limit errors remain IntakeError. */
export class SafetensorsError extends Error {
  override readonly name = "SafetensorsError";
  constructor(
    readonly code: "invalid-header" | "parser-limit" | "invalid-member" | "invalid-chunk"
      | "truncated" | "size-mismatch" | "finalized",
    message: string,
  ) {
    super(message);
  }
}

function invalid(message: string): never {
  // Messages are fixed descriptions, never attacker-controlled header text.
  throw new SafetensorsError("invalid-header", message);
}

function parserLimit(message: string): never {
  throw new SafetensorsError("parser-limit", message);
}

/** Schema-directed JSON reader: objects, strings and exact unsigned integers only. */
class HeaderParser {
  private position = 0;
  private nextCancellationCheck = 0;
  private decodedUnits = 0;
  private properties = 0;
  private dimensions = 0;
  private metadataCount: number | undefined;
  private readonly decoder = new TextDecoder("utf-8", { fatal: true });

  constructor(
    private readonly bytes: Uint8Array,
    private readonly dataStart: bigint,
    private readonly dataBytes: bigint,
    private readonly propertyLimit: number,
    private readonly token?: CancellationToken,
  ) {}

  private checkpoint(): void {
    if (this.position >= this.nextCancellationCheck) {
      this.token?.throwIfCancelled();
      this.nextCancellationCheck = this.position + 4096;
    }
  }

  private whitespace(): void {
    while (this.position < this.bytes.length) {
      const byte = this.bytes[this.position];
      if (byte !== 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d) break;
      this.position += 1;
      this.checkpoint();
    }
  }

  private expect(byte: number): void {
    this.whitespace();
    if (this.bytes[this.position] !== byte) invalid("Unexpected JSON token in safetensors header");
    this.position += 1;
    this.checkpoint();
  }

  private string(): string {
    this.whitespace();
    const start = this.position;
    if (this.bytes[this.position++] !== 0x22) invalid("Expected a JSON string");
    while (this.position < this.bytes.length) {
      this.checkpoint();
      if (this.position - start >= MAX_STRING_BYTES) parserLimit("JSON string exceeds 64 KiB encoded cap");
      const byte = this.bytes[this.position++];
      if (byte === 0x22) {
        let value: string;
        try {
          // JSON.parse sees only one capped string literal, never a header tree
          // or a number. Fatal decoding forbids replacement of malformed UTF-8.
          value = JSON.parse(this.decoder.decode(this.bytes.subarray(start, this.position))) as string;
        } catch {
          return invalid("Invalid UTF-8 or JSON string escape");
        }
        if (!value.isWellFormed()) invalid("Unpaired surrogate in JSON string");
        if (value.length > MAX_DECODED_UNITS - this.decodedUnits) {
          parserLimit("Header exceeds decoded string budget");
        }
        this.decodedUnits += value.length;
        return value;
      }
      if (byte < 0x20) invalid("Unescaped control byte in JSON string");
      if (byte === 0x5c) {
        const escape = this.bytes[this.position++];
        if (escape === 0x75) {
          for (let digit = 0; digit < 4; digit += 1) {
            const hex = this.bytes[this.position++];
            if (!(hex >= 0x30 && hex <= 0x39) && !(hex >= 0x41 && hex <= 0x46)
              && !(hex >= 0x61 && hex <= 0x66)) invalid("Invalid Unicode escape");
          }
        } else if (escape !== 0x22 && escape !== 0x5c && escape !== 0x2f
          && escape !== 0x62 && escape !== 0x66 && escape !== 0x6e && escape !== 0x72 && escape !== 0x74) {
          invalid("Invalid JSON string escape");
        }
        if (this.position - start >= MAX_STRING_BYTES) parserLimit("JSON string exceeds 64 KiB encoded cap");
      }
    }
    return invalid("Unterminated JSON string");
  }

  private uint(): bigint {
    this.whitespace();
    const start = this.position;
    const first = this.bytes[this.position];
    if (!(first >= 0x30 && first <= 0x39)) invalid("Expected an unsigned integer");
    let value = 0n;
    while (this.position < this.bytes.length) {
      const byte = this.bytes[this.position];
      if (byte < 0x30 || byte > 0x39) break;
      if (this.position > start && first === 0x30) invalid("Leading zero in integer");
      const digit = BigInt(byte - 0x30);
      if (value > (U64_MAX - digit) / 10n) invalid("Integer exceeds unsigned 64-bit range");
      value = value * 10n + digit;
      this.position += 1;
    }
    // The enclosing grammar rejects fractions/exponents as unexpected tokens;
    // integers never pass through a lossy JS number conversion.
    return value;
  }

  private object(visit: (key: string) => void, countProperties: boolean): void {
    this.expect(0x7b);
    const keys = new Set<string>();
    this.whitespace();
    if (this.bytes[this.position] === 0x7d) {
      this.position += 1;
      return;
    }
    while (true) {
      this.token?.throwIfCancelled();
      if (countProperties && this.properties >= this.propertyLimit) parserLimit("Too many tensor/metadata properties");
      const key = this.string();
      if (keys.has(key)) invalid("Duplicate JSON object key");
      keys.add(key);
      if (countProperties) this.properties += 1;
      this.expect(0x3a);
      visit(key);
      this.whitespace();
      const separator = this.bytes[this.position++];
      if (separator === 0x7d) return;
      if (separator !== 0x2c) invalid("Expected JSON object separator");
    }
  }

  private shape(): bigint[] {
    this.expect(0x5b);
    const shape: bigint[] = [];
    this.whitespace();
    if (this.bytes[this.position] === 0x5d) {
      this.position += 1;
      return shape;
    }
    while (true) {
      this.token?.throwIfCancelled();
      if (shape.length >= MAX_RANK || this.dimensions >= MAX_DIMENSIONS) parserLimit("Tensor shape budget exceeded");
      shape.push(this.uint());
      this.dimensions += 1;
      this.whitespace();
      const separator = this.bytes[this.position++];
      if (separator === 0x5d) return shape;
      if (separator !== 0x2c) invalid("Expected JSON array separator");
    }
  }

  private tensor(name: string): TensorHeaderEntry {
    let dtype: string | undefined;
    let shape: bigint[] | undefined;
    let start: bigint | undefined;
    let end: bigint | undefined;
    this.object((key) => {
      switch (key) {
        case "dtype": dtype = this.string(); break;
        case "shape": shape = this.shape(); break;
        case "data_offsets":
          this.expect(0x5b);
          start = this.uint();
          this.expect(0x2c);
          end = this.uint();
          this.expect(0x5d);
          break;
        default: invalid("Unknown tensor descriptor property");
      }
    }, false);
    if (dtype === undefined || shape === undefined || start === undefined || end === undefined) {
      return invalid("Incomplete tensor descriptor");
    }
    const width = WIDTHS.get(dtype);
    if (width === undefined) return invalid("Unsupported safetensors dtype");
    if (start > end || end > this.dataBytes) invalid("Tensor offsets are outside the member data");
    // A zero dimension makes the whole shape empty even if a preceding
    // nonzero partial product would overflow. Scalars ([]) have one element.
    let elements = shape.includes(0n) ? 0n : 1n;
    if (elements !== 0n) {
      for (const dimension of shape) {
        if (elements > U64_MAX / dimension) invalid("Tensor element count overflows u64");
        elements *= dimension;
      }
    }
    if (elements > U64_MAX / width) invalid("Tensor byte length overflows u64");
    const lengthBytes = elements * width;
    if (end - start !== lengthBytes) invalid("Tensor byte length does not match shape and dtype");
    // end <= dataBytes and dataStart + dataBytes == bounded member size:
    // this addition cannot exceed the already-checked member bound.
    return { name, dtype, shape, offsetBytes: this.dataStart + start, lengthBytes };
  }

  parse(headerBytes: bigint): TensorScanResult {
    this.token?.throwIfCancelled();
    // Safetensors requires the first byte to be '{', not BOM/whitespace.
    if (this.bytes[0] !== 0x7b) invalid("Safetensors header must start with an object");
    const entries: TensorHeaderEntry[] = [];
    this.object((key) => {
      if (key === "__metadata__") {
        this.metadataCount = 0;
        this.object(() => {
          this.string();
          this.metadataCount! += 1;
        }, true);
      } else {
        entries.push(this.tensor(key));
      }
    }, true);
    this.whitespace();
    if (this.position !== this.bytes.length) invalid("Trailing non-whitespace after safetensors header");

    let comparisons = 0;
    const byOffset = entries.slice().sort((left, right) => {
      if ((comparisons++ & 1023) === 0) this.token?.throwIfCancelled();
      if (left.offsetBytes !== right.offsetBytes) return left.offsetBytes < right.offsetBytes ? -1 : 1;
      return left.lengthBytes < right.lengthBytes ? -1 : left.lengthBytes > right.lengthBytes ? 1 : 0;
    });
    let nextOffset = this.dataStart;
    for (const entry of byOffset) {
      this.token?.throwIfCancelled();
      if (entry.offsetBytes !== nextOffset) invalid("Tensor data has a gap or overlapping ranges");
      nextOffset += entry.lengthBytes;
    }
    if (nextOffset !== this.dataStart + this.dataBytes) invalid("Tensor data has unclaimed trailing bytes");
    this.token?.throwIfCancelled();
    const findings = [{ kind: "safetensors/header", detail: `Header declares ${entries.length} tensors; payload not inspected.` }];
    if (this.metadataCount !== undefined) {
      findings.push({ kind: "safetensors/metadata", detail: `${this.metadataCount} string metadata entries; values omitted.` });
    }
    return { format: "safetensors", headerBytes, entries, findings };
  }
}

/**
 * Consumes the shared hash pass synchronously. Never opens member.openStream.
 * All bytes must be fed before finish; payload bytes are counted, not read.
 * A rejection closes the scanner, as does its single finish call.
 */
export function createSafetensorsScanner(
  member: IntakeMember,
  limits: IntakeLimits,
  token?: CancellationToken,
): ChunkFedScanner<TensorScanResult> {
  assertValidLimits(limits);
  token?.throwIfCancelled();
  if (member.kind === "link") throw new IntakeError("intake/link-rejected", "Cannot inspect a link");
  if (member.kind === "special") throw new IntakeError("intake/special-file-rejected", "Cannot inspect a special file");
  if (member.kind !== "file") throw new SafetensorsError("invalid-member", "Safetensors requires a file member");
  const declaredBytes = member.declaredBytes;
  if (typeof declaredBytes !== "bigint" || declaredBytes < 0n) {
    throw new SafetensorsError("invalid-member", "Member size must be a nonnegative bigint");
  }
  if (declaredBytes > limits.maxFileBytes) throw new IntakeError("intake/entry-too-large", "Member exceeds maxFileBytes");
  if (declaredBytes < 8n) throw new SafetensorsError("truncated", "Member cannot contain a safetensors prefix");
  // Snapshot policy fields before the caller begins feeding chunks.
  const policy = { ...limits };
  const maxChunkBytes = policy.maxReadChunkBytes;
  const propertyLimit = Math.min(MAX_PROPERTIES, policy.maxEntries);
  const prefix = new Uint8Array(8);
  let prefixUsed = 0;
  let header: Uint8Array | undefined;
  let headerUsed = 0;
  let headerBytes = 0n;
  let bytesSeen = 0n;
  let result: TensorScanResult | undefined;
  let closed = false;

  function close(): void {
    closed = true;
    header = undefined;
    result = undefined;
  }

  return {
    push(chunk) {
      if (closed) throw new SafetensorsError("finalized", "Scanner is closed");
      try {
        token?.throwIfCancelled();
        if (!types.isUint8Array(chunk)) throw new SafetensorsError("invalid-chunk", "Expected Uint8Array chunk");
        const chunkBytes = typedArrayByteLength.call(chunk);
        if (chunkBytes > maxChunkBytes) throw new SafetensorsError("invalid-chunk", "Chunk exceeds maxReadChunkBytes");
        if (BigInt(chunkBytes) > declaredBytes - bytesSeen) {
          throw new SafetensorsError("size-mismatch", "Stream exceeds declared member size");
        }
        bytesSeen += BigInt(chunkBytes);
        let position = 0;
        if (prefixUsed < 8) {
          const take = Math.min(8 - prefixUsed, chunkBytes);
          prefix.set(chunk.subarray(0, take), prefixUsed);
          prefixUsed += take;
          position += take;
          if (prefixUsed === 8) {
            headerBytes = new DataView(prefix.buffer).getBigUint64(0, true);
            // All length checks precede narrowing to number or allocating.
            checkHeaderBytes(policy, headerBytes);
            if (headerBytes > MAX_HEADER_BYTES) {
              throw new IntakeError("intake/header-too-large", "Header exceeds scanner hard cap of 64 MiB");
            }
            if (headerBytes < 2n || headerBytes > declaredBytes - 8n) invalid("Header length is outside member bounds");
            token?.throwIfCancelled();
            header = new Uint8Array(Number(headerBytes));
          }
        }
        if (header !== undefined) {
          const take = Math.min(header.length - headerUsed, chunkBytes - position);
          header.set(chunk.subarray(position, position + take), headerUsed);
          headerUsed += take;
          if (headerUsed === header.length) {
            const dataStart = 8n + headerBytes;
            result = new HeaderParser(header, dataStart, declaredBytes - dataStart, propertyLimit, token).parse(headerBytes);
            header = undefined;
          }
        }
        token?.throwIfCancelled();
      } catch (error) {
        close();
        throw error;
      }
    },
    finish() {
      if (closed) throw new SafetensorsError("finalized", "Scanner is closed");
      try {
        token?.throwIfCancelled();
        if (prefixUsed !== 8 || result === undefined) throw new SafetensorsError("truncated", "Truncated safetensors header");
        if (bytesSeen !== declaredBytes) throw new SafetensorsError("truncated", "Stream ends before declared member size");
        return result;
      } finally {
        close();
      }
    },
  };
}

/** Standalone adapter: one open, one sequential pass, cleanup on every outcome. */
export const scanSafetensors: ScanTensors = async (member, limits, token) => {
  const scanner = createSafetensorsScanner(member, limits, token);
  if (member.openStream === undefined) throw new SafetensorsError("invalid-member", "File member has no stream");
  const stream = member.openStream(token);
  let failed = false;
  let failure: unknown;
  try {
    for await (const chunk of stream.chunks()) scanner.push(chunk);
    return scanner.finish();
  } catch (error) {
    failed = true;
    failure = error;
    throw error;
  } finally {
    try {
      await stream.cancel(failure);
    } catch (error) {
      // Preserve the primary scan/cancellation error if cleanup also fails.
      if (!failed) throw error;
    }
  }
};
