/** Sequential, bounded tar and gzip-tar reader. Archive content is only yielded as streams. */

import { Readable } from "node:stream";
import { crc32, createInflateRaw } from "node:zlib";
import { createPackageAccounting, IntakeError, type IntakeLimits } from "./policy.js";
import { PathRegistry, validateEntryPath } from "./paths.js";
import type { BoundedByteStream, CancellationToken, ReadTar, SizedRandomAccessSource } from "./ports.js";

const BLOCK = 512;
/** One positioned source read never exceeds this, whatever the policy's streaming chunk (matches the input source's window). */
const SOURCE_WINDOW = 1024 * 1024;
/** A local PAX header only ever carries one path and one size here; anything larger is not read. */
const MAX_PAX_BYTES = 64 * 1024;
const sourceWindow = (limits: IntakeLimits): number => Math.min(limits.maxReadChunkBytes, SOURCE_WINDOW);
const decoder = new TextDecoder("utf-8", { fatal: true });

function bad(code: ConstructorParameters<typeof IntakeError>[0], message: string, details?: ConstructorParameters<typeof IntakeError>[2]): never {
  throw new IntakeError(code, message, details);
}

function decodeField(bytes: Uint8Array, label: string): string {
  let end = bytes.indexOf(0);
  if (end < 0) end = bytes.length;
  for (let i = end; i < bytes.length; i += 1) if (bytes[i] !== 0 && bytes[i] !== 32) bad("intake/path-invalid-utf8", `invalid ${label} field padding`);
  try { return decoder.decode(bytes.subarray(0, end)); }
  catch { return bad("intake/path-invalid-utf8", `${label} is not valid UTF-8`); }
}

function parseNumber(bytes: Uint8Array, label: string): bigint {
  if (bytes.length > 0 && (bytes[0]! & 0x80) !== 0) {
    if ((bytes[0]! & 0x40) !== 0) bad("intake/path-ambiguous", `negative base-256 ${label} is unsupported`);
    let value = BigInt(bytes[0]! & 0x3f);
    for (let i = 1; i < bytes.length; i += 1) value = value * 256n + BigInt(bytes[i]!);
    return value;
  }
  let text = "";
  for (const byte of bytes) {
    if (byte === 0 || byte === 32) continue;
    if (byte < 48 || byte > 55) bad("intake/path-ambiguous", `invalid octal ${label}`);
    text += String.fromCharCode(byte);
  }
  return text === "" ? 0n : BigInt(`0o${text}`);
}

function headerString(header: Uint8Array, start: number, length: number, label: string): string {
  return decodeField(header.subarray(start, start + length), label);
}

function checkChecksum(header: Uint8Array): void {
  const expected = parseNumber(header.subarray(148, 156), "checksum");
  let sum = 0n;
  for (let i = 0; i < BLOCK; i += 1) sum += BigInt(i >= 148 && i < 156 ? 32 : header[i]!);
  if (sum !== expected) bad("intake/path-ambiguous", "tar header checksum mismatch", { expected: expected.toString(), actual: sum.toString() });
}

/** A source that grows or shrinks is a change, not a malformed archive: it carries no intake code. */
function assertUnchanged(source: SizedRandomAccessSource, size: bigint): void {
  if (source.sizeBytes !== size) throw new Error("Intake input changed during inspection: tar source size changed");
}

class ArchiveReader {
  #iterator: AsyncIterator<Uint8Array>;
  #buffer = new Uint8Array(0);
  #offset = 0;
  #ended = false;
  #limits: IntakeLimits;
  #token?: CancellationToken;
  /** Fixed 512-byte tar blocks must be readable even when the streaming chunk is smaller. */
  #window: number;

  constructor(chunks: AsyncIterable<Uint8Array>, limits: IntakeLimits, token?: CancellationToken) {
    this.#iterator = chunks[Symbol.asyncIterator](); this.#limits = limits; this.#token = token;
    this.#window = Math.max(BLOCK, limits.maxReadChunkBytes);
  }

  #available(): number { return this.#buffer.length - this.#offset; }

  async #fill(want: number): Promise<void> {
    while (this.#available() < want && !this.#ended) {
      this.#token?.throwIfCancelled();
      const item = await this.#iterator.next();
      if (item.done) { this.#ended = true; break; }
      const chunk = item.value;
      if (chunk.length > this.#limits.maxReadChunkBytes) bad("intake/path-ambiguous", "archive source exceeded maxReadChunkBytes");
      // Compact here only: the unread remainder is below one window, so reads never recopy it.
      const joined = new Uint8Array(this.#available() + chunk.length);
      joined.set(this.#buffer.subarray(this.#offset)); joined.set(chunk, this.#available());
      this.#buffer = joined; this.#offset = 0;
    }
  }

  /** Never buffers more than one window plus one source chunk. */
  async read(length: number, token?: CancellationToken): Promise<Uint8Array> {
    if (!Number.isSafeInteger(length) || length < 0 || length > this.#window) bad("intake/limit-invalid", "invalid bounded archive read length", { length });
    token?.throwIfCancelled();
    await this.#fill(length);
    token?.throwIfCancelled();
    const count = Math.min(length, this.#available());
    const result = this.#buffer.slice(this.#offset, this.#offset + count);
    this.#offset += count;
    return result;
  }

  async exact(length: number, token?: CancellationToken): Promise<Uint8Array> {
    const result = await this.read(length, token);
    if (result.length !== length) bad("intake/path-ambiguous", "truncated tar stream", { expected: length, actual: result.length });
    return result;
  }

  /** Padding after the end markers is metadata: charged before it is examined, so it stays bounded. */
  async drainZeroes(accounting: ReturnType<typeof createPackageAccounting>): Promise<void> {
    while (true) {
      const chunk = await this.read(this.#limits.maxReadChunkBytes);
      if (chunk.length === 0) return;
      accounting.addMetadataBytes(BigInt(chunk.length));
      for (const byte of chunk) if (byte !== 0) bad("intake/path-ambiguous", "non-zero data follows tar end markers");
    }
  }

  async close(): Promise<void> {
    this.#ended = true; this.#buffer = new Uint8Array(0); this.#offset = 0;
    await this.#iterator.return?.();
  }
}

function sourceChunks(source: SizedRandomAccessSource, limits: IntakeLimits, token?: CancellationToken): AsyncIterable<Uint8Array> {
  return { async *[Symbol.asyncIterator]() {
    const size = source.sizeBytes;
    let position = 0n;
    while (position < size) {
      token?.throwIfCancelled();
      const remaining = size - position;
      const amount = Number(remaining > BigInt(sourceWindow(limits)) ? BigInt(sourceWindow(limits)) : remaining);
      const chunk = await source.read(position, amount, token);
      assertUnchanged(source, size);
      if (chunk.length === 0 || chunk.length > amount) bad("intake/path-ambiguous", "source changed or violated bounded read contract");
      position += BigInt(chunk.length);
      yield chunk;
    }
    assertUnchanged(source, size);
  } };
}

async function sourceExact(source: SizedRandomAccessSource, position: bigint, length: number, chunk: number, token?: CancellationToken): Promise<Uint8Array> {
  const out = new Uint8Array(length);
  let done = 0;
  while (done < length) {
    token?.throwIfCancelled();
    const want = Math.min(chunk, length - done);
    const part = await source.read(position + BigInt(done), want, token);
    if (part.length === 0 || part.length > want) bad("intake/path-ambiguous", "truncated or changing gzip stream");
    out.set(part, done); done += part.length;
  }
  return out;
}

type Accounting = ReturnType<typeof createPackageAccounting>;

/**
 * Parse one RFC 1952 member header at `start` without handing it to zlib.
 * Every byte is charged as metadata before it is read, so optional extra,
 * name and comment fields of any member (the first or a concatenated one)
 * can never exceed `maxMetadataBytes`. Returns the offset of the deflate data.
 */
async function gzipHeader(source: SizedRandomAccessSource, start: bigint, limits: IntakeLimits, accounting: Accounting, token?: CancellationToken): Promise<bigint> {
  const size = source.sizeBytes;
  const chunk = sourceWindow(limits);
  let position = start;
  let crc = 0;
  const take = async (length: number): Promise<Uint8Array> => {
    if (position + BigInt(length) > size) bad("intake/path-ambiguous", "truncated gzip header");
    accounting.addMetadataBytes(BigInt(length));
    const bytes = await sourceExact(source, position, length, chunk, token);
    crc = crc32(bytes, crc); position += BigInt(length);
    return bytes;
  };
  const base = await take(10);
  if (base[0] !== 0x1f || base[1] !== 0x8b || base[2] !== 8 || (base[3]! & 0xe0) !== 0) bad("intake/path-ambiguous", "invalid gzip header");
  const flags = base[3]!;
  if ((flags & 4) !== 0) {
    const xlenBytes = await take(2);
    const xlen = xlenBytes[0]! | (xlenBytes[1]! << 8);
    if (position + BigInt(xlen) > size) bad("intake/path-ambiguous", "truncated gzip extra field");
    accounting.addMetadataBytes(BigInt(xlen));
    for (let done = 0; done < xlen;) {
      const n = Math.min(chunk, xlen - done);
      crc = crc32(await sourceExact(source, position, n, chunk, token), crc);
      position += BigInt(n); done += n;
    }
  }
  for (const flag of [8, 16]) {
    if ((flags & flag) === 0) continue;
    for (let terminated = false; !terminated;) {
      const allowance = limits.maxMetadataBytes - accounting.totalMetadataBytes;
      if (allowance <= 0n) bad("intake/metadata-too-large", "gzip name or comment exceeds maxMetadataBytes");
      const available = size - position;
      if (available <= 0n) bad("intake/path-ambiguous", "truncated gzip name or comment");
      let count = BigInt(Math.min(chunk, 4096));
      if (count > allowance) count = allowance;
      if (count > available) count = available;
      const part = await sourceExact(source, position, Number(count), chunk, token);
      const nul = part.indexOf(0);
      const consumed = nul < 0 ? part.length : nul + 1;
      accounting.addMetadataBytes(BigInt(consumed));
      crc = crc32(part.subarray(0, consumed), crc);
      position += BigInt(consumed); terminated = nul >= 0;
    }
  }
  if ((flags & 2) !== 0) {
    const expected = crc & 0xffff;
    const stored = await take(2);
    if ((stored[0]! | (stored[1]! << 8)) !== expected) bad("intake/path-ambiguous", "gzip header checksum mismatch");
  }
  return position;
}

/**
 * Decode a gzip file as a sequence of RFC 1952 members, framing each one here
 * and using zlib for the raw deflate data alone.
 *
 * - Expansion is checked per member, on every output chunk, against the
 *   compressed bytes zlib has consumed so far (`bytesWritten`). Bytes that
 *   were read from the source but are still queued, headers, trailers and
 *   padding never count, so they cannot be used to buy expansion.
 * - Headers and trailers of every member, and zero padding after the last
 *   one, are charged as metadata. Anything else after a member is rejected.
 * - A member that ends early or fails its CRC-32/length trailer is rejected.
 */
async function* gzipChunks(source: SizedRandomAccessSource, limits: IntakeLimits, accounting: Accounting, token?: CancellationToken): AsyncGenerator<Uint8Array> {
  const size = source.sizeBytes;
  const chunk = sourceWindow(limits);
  const ratio = BigInt(limits.maxCompressionRatio);
  let position = 0n;
  for (let members = 0; position < size; members += 1) {
    token?.throwIfCancelled();
    assertUnchanged(source, size);
    // Each member costs a decoder and a read-ahead, so their number is capped like entries are:
    // a stream of empty members cannot buy unbounded work with a few metadata bytes each.
    if (members > limits.maxEntries) bad("intake/metadata-too-large", "gzip stream has more members than maxEntries", { limit: limits.maxEntries });
    if (members > 0) {
      const probe = await sourceExact(source, position, Number(size - position > 2n ? 2n : size - position), chunk, token);
      if (probe.length !== 2 || probe[0] !== 0x1f || probe[1] !== 0x8b) {
        while (position < size) {
          token?.throwIfCancelled();
          const n = Number(size - position > BigInt(chunk) ? BigInt(chunk) : size - position);
          accounting.addMetadataBytes(BigInt(n));
          const padding = await sourceExact(source, position, n, chunk, token);
          if (padding.some((byte) => byte !== 0)) bad("intake/path-ambiguous", "non-zero data follows the gzip stream");
          position += BigInt(n);
        }
        break;
      }
    }
    const start = await gzipHeader(source, position, limits, accounting, token);
    let failure: unknown;
    const feeder = Readable.from((async function* () {
      try {
        for (let at = start; at < size;) {
          token?.throwIfCancelled();
          const want = Number(size - at > BigInt(chunk) ? BigInt(chunk) : size - at);
          const part = await source.read(at, want, token);
          assertUnchanged(source, size);
          if (part.length === 0 || part.length > want) bad("intake/path-ambiguous", "source changed or violated bounded read contract");
          at += BigInt(part.length);
          yield part;
        }
      } catch (error) { failure = error; throw error; }
    })(), { objectMode: false, highWaterMark: 1 });
    // One output block at a time: zlib stops consuming input while a block waits to be read.
    const options = { chunkSize: Math.max(64, limits.maxReadChunkBytes), highWaterMark: 1 };
    const inflate = createInflateRaw(options);
    feeder.on("error", (error) => inflate.destroy(error));
    feeder.pipe(inflate);
    let expanded = 0n;
    let crc = 0;
    try {
      for await (const block of inflate) {
        const bytes = block as Uint8Array;
        for (let offset = 0; offset < bytes.length; offset += limits.maxReadChunkBytes) {
          token?.throwIfCancelled();
          const part = bytes.subarray(offset, Math.min(bytes.length, offset + limits.maxReadChunkBytes));
          expanded += BigInt(part.length);
          const consumed = BigInt(inflate.bytesWritten);
          if (expanded > consumed * ratio) {
            bad("intake/compression-ratio", "gzip expansion exceeds maxCompressionRatio", { expanded: expanded.toString(), compressed: consumed.toString(), limit: limits.maxCompressionRatio });
          }
          crc = crc32(part, crc);
          yield part;
        }
      }
    } catch (error) {
      if (failure !== undefined) throw failure;
      if (error instanceof IntakeError || !isZlibError(error)) throw error;
      bad("intake/path-ambiguous", "gzip stream is corrupt or truncated");
    } finally { feeder.destroy(); inflate.destroy(); }
    if (failure !== undefined) throw failure;
    position = start + BigInt(inflate.bytesWritten);
    if (position + 8n > size) bad("intake/path-ambiguous", "gzip stream is corrupt or truncated");
    accounting.addMetadataBytes(8n);
    const trailer = Buffer.from(await sourceExact(source, position, 8, chunk, token));
    position += 8n;
    if (trailer.readUInt32LE(0) !== (crc >>> 0) || BigInt(trailer.readUInt32LE(4)) !== (expanded & 0xffffffffn)) {
      bad("intake/path-ambiguous", "gzip stream is corrupt or truncated");
    }
  }
  assertUnchanged(source, size);
}

function isZlibError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && (code.startsWith("Z_") || code === "ERR_STREAM_PREMATURE_CLOSE");
}

function parsePax(data: Uint8Array): Map<string, string> {
  const values = new Map<string, string>();
  let offset = 0;
  while (offset < data.length) {
    let space = offset;
    while (space < data.length && data[space] !== 32) space += 1;
    if (space === data.length) bad("intake/path-ambiguous", "malformed PAX record length");
    if (space - offset > 20) bad("intake/path-ambiguous", "malformed PAX record length");
    const lengthText = String.fromCharCode(...data.subarray(offset, space));
    if (!/^[1-9][0-9]*$/.test(lengthText)) bad("intake/path-ambiguous", "malformed PAX record length");
    const recordLength = Number(lengthText);
    if (!Number.isSafeInteger(recordLength) || recordLength <= space - offset + 2 || offset + recordLength > data.length) bad("intake/path-ambiguous", "PAX record exceeds extension payload");
    let record: string;
    try { record = decoder.decode(data.subarray(space + 1, offset + recordLength)); }
    catch { bad("intake/path-invalid-utf8", "PAX record is not valid UTF-8"); }
    if (!record.endsWith("\n")) bad("intake/path-ambiguous", "PAX record lacks newline");
    const equals = record.indexOf("=");
    if (equals < 1) bad("intake/path-ambiguous", "malformed PAX key/value");
    const key = record.slice(0, equals); const value = record.slice(equals + 1, -1);
    if (key !== "path" && key !== "size") bad("intake/path-ambiguous", "unsupported PAX extension", { key });
    if (values.has(key)) bad("intake/path-ambiguous", "duplicate PAX key", { key });
    values.set(key, value); offset += recordLength;
  }
  return values;
}

function paxSize(value: string): bigint {
  if (value.length > 20 || !/^(0|[1-9][0-9]*)$/.test(value)) bad("intake/path-ambiguous", "invalid PAX size");
  return BigInt(value);
}

export const readTar: ReadTar = async function* (source, limits, token) {
  const accounting = createPackageAccounting(limits);
  const registry = new PathRegistry();
  token?.throwIfCancelled();
  const sourceSize = source.sizeBytes;
  const first = sourceSize < 2n ? new Uint8Array(0) : await sourceExact(source, 0n, 2, sourceWindow(limits), token);
  if (first.length < 2) bad("intake/path-ambiguous", "truncated archive input");
  const gzip = first[0] === 0x1f && first[1] === 0x8b;
  const rawChunks = gzip ? gzipChunks(source, limits, accounting, token) : sourceChunks(source, limits, token);
  const reader = new ArchiveReader(rawChunks, limits, token);
  // The two-byte probe is repeated by the source iterator; no source position or archive byte is lost.
  let pax: Map<string, string> | undefined;
  let activeComplete = true;
  try {
    while (true) {
      token?.throwIfCancelled();
      if (!activeComplete) bad("intake/path-ambiguous", "previous tar member stream was skipped or not fully consumed");
      const header = await reader.read(BLOCK);
      if (header.length === 0) bad("intake/path-ambiguous", "tar is missing end markers");
      if (header.length !== BLOCK) bad("intake/path-ambiguous", "truncated tar header");
      accounting.addMetadataBytes(512n);
      if (header.every((byte) => byte === 0)) {
        if (pax) bad("intake/path-ambiguous", "PAX extension is not followed by an entry");
        const second = await reader.exact(BLOCK); accounting.addMetadataBytes(512n);
        if (second.some((byte) => byte !== 0)) bad("intake/path-ambiguous", "tar has only one end marker");
        await reader.drainZeroes(accounting);
        token?.throwIfCancelled();
        assertUnchanged(source, sourceSize);
        return;
      }
      checkChecksum(header);
      const magic = header.subarray(257, 263);
      const legacy = magic.every((byte) => byte === 0);
      const ustar = Buffer.from(magic).equals(Buffer.from("ustar\0", "binary")) || Buffer.from(magic).equals(Buffer.from("ustar ", "binary"));
      if (!legacy && !ustar) bad("intake/path-ambiguous", "unsupported tar format marker");
      const type = header[156] === 0 ? "0" : String.fromCharCode(header[156]!);
      const rawHeaderPath = headerString(header, 0, 100, "path");
      const prefix = headerString(header, 345, 155, "prefix");
      accounting.addMetadataBytes(BigInt(Buffer.byteLength(rawHeaderPath, "utf8") + Buffer.byteLength(prefix, "utf8")));
      const headerPath = prefix ? `${prefix}/${rawHeaderPath}` : rawHeaderPath;
      let size = parseNumber(header.subarray(124, 136), "size");
      for (const [offset, length, label] of [[100, 8, "mode"], [108, 8, "uid"], [116, 8, "gid"], [136, 12, "mtime"]] as const) {
        parseNumber(header.subarray(offset, offset + length), label);
      }
      if (type === "3" || type === "4" || type === "6") {
        parseNumber(header.subarray(329, 337), "device major");
        parseNumber(header.subarray(337, 345), "device minor");
      }

      if (type === "x") {
        if (pax) bad("intake/path-ambiguous", "stacked PAX extensions are unsupported");
        if (size > limits.maxMetadataBytes || size > BigInt(MAX_PAX_BYTES)) bad("intake/metadata-too-large", "PAX extension exceeds metadata limit", { size: size.toString(), limit: limits.maxMetadataBytes.toString() });
        accounting.addMetadataBytes(size);
        const payload = new Uint8Array(Number(size));
        for (let offset = 0; offset < payload.length;) { const part = await reader.exact(Math.min(limits.maxReadChunkBytes, payload.length - offset)); payload.set(part, offset); offset += part.length; }
        const pad = Number((512n - size % 512n) % 512n);
        if (pad) { const padding = await reader.exact(pad); accounting.addMetadataBytes(BigInt(pad)); if (padding.some((byte) => byte !== 0)) bad("intake/path-ambiguous", "non-zero PAX padding"); }
        pax = parsePax(payload); continue;
      }
      if (type === "g" || type === "L" || type === "K" || type === "S") bad("intake/path-ambiguous", "global, GNU long-name and sparse tar extensions are unsupported");
      if (type !== "0" && type !== "5") {
        if ("123467".includes(type)) bad(type === "1" || type === "2" ? "intake/link-rejected" : "intake/special-file-rejected", "tar links and special files are rejected");
        bad("intake/path-ambiguous", "unsupported tar entry type", { type });
      }
      if (pax?.has("size")) size = paxSize(pax.get("size")!);
      const paxPath = pax?.get("path");
      let path = paxPath ?? headerPath;
      pax = undefined;
      if (path.includes("\0")) bad("intake/path-ambiguous", "tar path contains NUL");
      // POSIX directory headers commonly carry one trailing slash. Strip that
      // one marker only; validateEntryPath rejects doubled or ambiguous slashes.
      if (type === "5" && path.endsWith("/") && !path.endsWith("//")) path = path.slice(0, -1);
      const validated = validateEntryPath(limits, path);
      if (paxPath !== undefined) accounting.addMetadataBytes(BigInt(Buffer.byteLength(path, "utf8")));
      if (type === "5" && size !== 0n) bad("intake/path-ambiguous", "directory entry must have zero size", { path, size: size.toString() });
      // Limits and collisions are settled from the header alone, before any content is read.
      accounting.addEntry({ path, declaredBytes: type === "5" ? 0n : size, isDirectory: type === "5" });
      if (type === "5") registry.registerDirectory(validated); else registry.register(validated);
      if (type === "5") {
        yield { path: validated, kind: "directory", declaredBytes: 0n };
        continue;
      }
      let opened = false; activeComplete = false;
      const padding = Number((512n - size % 512n) % 512n);
      const openStream = (child?: CancellationToken): BoundedByteStream => {
        if (opened) bad("intake/path-ambiguous", "tar member stream is single-use", { path });
        opened = true;
        let cancelled = false;
        const stream: BoundedByteStream = {
          async *chunks() {
            let remaining = size;
            while (remaining > 0n) {
              token?.throwIfCancelled(); child?.throwIfCancelled();
              if (cancelled) return;
              const amount = Number(remaining > BigInt(limits.maxReadChunkBytes) ? BigInt(limits.maxReadChunkBytes) : remaining);
              const chunk = await reader.exact(amount, child);
              remaining -= BigInt(chunk.length); accounting.addActualBytes(BigInt(chunk.length)); yield chunk;
            }
            if (padding) { const bytes = await reader.exact(padding); accounting.addMetadataBytes(BigInt(padding)); if (bytes.some((byte) => byte !== 0)) bad("intake/path-ambiguous", "non-zero tar member padding", { path }); }
            activeComplete = true;
          },
          async cancel() { cancelled = true; },
        };
        return stream;
      };
      yield { path: validated, kind: "file", declaredBytes: size, openStream };
      if (!opened) bad("intake/path-ambiguous", "tar member stream was skipped", { path });
      if (!activeComplete) bad("intake/path-ambiguous", "tar member stream was not fully consumed", { path });
    }
  } finally { await reader.close(); }
};

