import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { crc32, createInflateRaw } from "node:zlib";
import { PathRegistry, validateEntryPath } from "./paths.js";
import { createPackageAccounting, IntakeError, type IntakeLimits, type PackageAccounting } from "./policy.js";
import type { BoundedByteStream, CancellationToken, ReadZip, SizedRandomAccessSource } from "./ports.js";

const U32 = 0xffffffff;
const BLOCK = 64 * 1024;

/** A malformed, inconsistent or unsupported archive is a rejection with a stable code. */
function check(ok: unknown, detail: string): asserts ok {
  if (!ok) throw new IntakeError("intake/path-ambiguous", `Invalid or unsupported ZIP: ${detail}`);
}

/** A source that changes or breaks its read contract is not an archive defect: it carries no intake code. */
function stable(ok: unknown, detail: string): asserts ok {
  if (!ok) throw new Error(`Intake input changed during inspection: ZIP ${detail}`);
}

interface Reader {
  size: bigint;
  assertUnchanged(): void;
  limits: IntakeLimits;
  accounting: PackageAccounting;
  chunk: number;
  registry: PathRegistry;
  read(position: bigint, length: number, token?: CancellationToken): Promise<Buffer>;
  ratio(plain: bigint, compressed: bigint): void;
}

function reader(source: SizedRandomAccessSource, limits: IntakeLimits, token?: CancellationToken): Reader {
  const accounting = createPackageAccounting(limits);
  const size = source.sizeBytes;
  const assertUnchanged = () => stable(source.sizeBytes === size, "changed source size");
  const chunk = Math.min(BLOCK, limits.maxReadChunkBytes);
  // The policy admits positive safe integers only (createPackageAccounting validated it above).
  const factor = BigInt(limits.maxCompressionRatio);
  return {
    size, limits, accounting, chunk, assertUnchanged, registry: new PathRegistry(),
    ratio(plain, compressed) {
      if (plain > compressed * factor) {
        throw new IntakeError("intake/compression-ratio", "ZIP expansion exceeds maxCompressionRatio", {});
      }
    },
    async read(position, length, local) {
      check(position >= 0n && position + BigInt(length) <= size, "range outside source");
      const data = Buffer.allocUnsafe(length);
      for (let done = 0; done < length;) {
        token?.throwIfCancelled();
        local?.throwIfCancelled();
        const n = Math.min(chunk, length - done);
        const part = await source.read(position + BigInt(done), n, local ?? token);
        token?.throwIfCancelled();
        local?.throwIfCancelled();
        assertUnchanged();
        stable(part.length > 0 && part.length <= n, "short or oversized read");
        data.set(part, done);
        done += part.length;
      }
      return data;
    },
  };
}

async function directory(r: Reader) {
  // Only the last 65535 + 22 bytes can contain a classic end record.
  const tail = await r.read(r.size - 22n, 22);
  let end = r.size - 22n;
  let record = tail;
  if (tail.readUInt32LE() !== 0x06054b50 || tail.readUInt16LE(20) !== 0) {
    const n = Number(r.size > 65557n ? 65557n : r.size);
    const window = await r.read(r.size - BigInt(n), n);
    let found = -1;
    for (let i = n - 23; i >= 0; --i) {
      if (window.readUInt32LE(i) === 0x06054b50 && i + 22 + window.readUInt16LE(i + 20) === n) {
        check(found === -1, "ambiguous end record");
        found = i;
      }
    }
    check(found >= 0, "missing end record or trailing data");
    end = r.size - BigInt(n - found);
    record = window.subarray(found);
  }
  check(record.readUInt32LE(4) === 0, "multi-disk archive");
  const classic = [record.readUInt16LE(8), record.readUInt16LE(10),
    record.readUInt32LE(12), record.readUInt32LE(16)];
  let [diskCount, count, bytes, offset] = classic.map(BigInt);
  if (classic.some((v, i) => v === (i < 2 ? 65535 : U32)) || offset + bytes !== end) {
    const locator = await r.read(end - 20n, 20);
    check(locator.readUInt32LE() === 0x07064b50 && locator.readUInt32LE(4) === 0 &&
      locator.readUInt32LE(16) === 1, "ZIP64 locator or disk count");
    end -= 76n;
    check(locator.readBigUInt64LE(8) === end, "ZIP64 end offset");
    const wide = await r.read(end, 56);
    check(wide.readUInt32LE() === 0x06064b50 && wide.readBigUInt64LE(4) === 44n &&
      wide.readBigUInt64LE(16) === 0n, "ZIP64 end record");
    [diskCount, count, bytes, offset] = classic.map((v, i) => {
      const value = wide.readBigUInt64LE(24 + i * 8);
      check(v === (i < 2 ? 65535 : U32) || BigInt(v) === value, "conflicting ZIP64 end records");
      return value;
    });
  }
  check(diskCount === count && offset + bytes === end, "central directory bounds");
  if (count > BigInt(r.limits.maxEntries)) {
    throw new IntakeError("intake/too-many-entries", "ZIP exceeds maxEntries", {});
  }
  r.accounting.addMetadataBytes(r.size - offset);
  if (r.accounting.totalMetadataBytes + count * 31n > r.limits.maxMetadataBytes) {
    throw new IntakeError("intake/metadata-too-large", "ZIP headers exceed maxMetadataBytes", {});
  }
  check(count * 47n <= bytes && count * 31n <= offset, "impossible entry count");
  return { count: Number(count), offset, end };
}

// Accept only fields with known path/type semantics. In particular Unix link
// extensions and encrypted or alternate encodings cannot override the header.
function extras(data: Buffer, name: Buffer, fields: number[]) {
  const seen = new Set<number>();
  let wide: Buffer | undefined;
  for (let i = 0; i < data.length;) {
    check(i + 4 <= data.length, "truncated extra field");
    const id = data.readUInt16LE(i);
    const end = i + 4 + data.readUInt16LE(i + 2);
    check(end <= data.length && !seen.has(id), "duplicate or truncated extra field");
    seen.add(id);
    const value = data.subarray(i + 4, end);
    if (id === 1) wide = value;
    else if (id === 0x7075) {
      check(value.length >= 5 && value[0] === 1 && value.readUInt32LE(1) === crc32(name) &&
        value.subarray(5).equals(name), "conflicting Unicode path");
    } else {
      // Timestamp, UID/GID, NTFS, Unicode comment and alignment padding.
      check([0x5455, 0x7875, 0x7855, 0x000a, 0x6375, 0x4246].includes(id), "unknown extra field");
    }
    i = end;
  }
  const required = fields.filter(v => v === U32).length * 8;
  check(required ? wide?.length === required : !wide, "inconsistent ZIP64 extra field");
  let cursor = 0;
  return fields.map(v => {
    if (v !== U32) return BigInt(v);
    const result = wide!.readBigUInt64LE(cursor);
    cursor += 8;
    return result;
  });
}

function attributes(header: Buffer, directory: boolean) {
  const host = header[5];
  const attr = header.readUInt32LE(38);
  const type = attr >>> 28;
  if (type === 10) throw new IntakeError("intake/link-rejected", "ZIP link", {});
  if ((type && type !== 4 && type !== 8) || (attr & 0xffc8)) {
    throw new IntakeError("intake/special-file-rejected", "ZIP special file or unsupported attributes", {});
  }
  check([0, 3, 10, 19].includes(host) && !(header.readUInt16LE(36) & ~1), "unsupported attributes");
  check((!type || (type === 4) === directory) && (!(attr & 16) || directory) &&
    (!directory || !(attr & 32)), "directory/file attributes");
}

async function central(r: Reader, at: bigint, end: bigint) {
  check(at + 46n <= end, "short central header");
  const h = await r.read(at, 46);
  check(h.readUInt32LE() === 0x02014b50 && h.readUInt16LE(34) === 0, "central signature or disk");
  const flags = h.readUInt16LE(8);
  const method = h.readUInt16LE(10);
  check(method === 0 || method === 8, "compression method");
  check(!(flags & ~(method === 8 ? 0x80e : 0x808)), "encrypted or unsupported flags");
  const length = h.readUInt16LE(28);
  const extra = h.readUInt16LE(30);
  const next = at + BigInt(46 + length + extra + h.readUInt16LE(32));
  check(next <= end, "central entry extends past directory");
  if (length > r.limits.maxPathBytes + 1) throw new IntakeError("intake/path-too-long", "ZIP path too long", {});
  const name = await r.read(at + 46n, length);
  if (!(flags & 0x800) && name.some(b => b >= 128)) {
    throw new IntakeError("intake/path-invalid-utf8", "legacy ZIP name encoding", {});
  }
  const decoded = name.toString("utf8");
  check(!/[\0\\]/.test(decoded) && !decoded.startsWith("\ufeff"), "ambiguous name");
  const directory = decoded.endsWith("/");
  const path = validateEntryPath(r.limits, directory ? decoded.slice(0, -1) : decoded);
  attributes(h, directory);
  const sizes = [h.readUInt32LE(24), h.readUInt32LE(20)];
  const [plain, compressed, offset] = extras(await r.read(at + BigInt(46 + length), extra),
    name, [...sizes, h.readUInt32LE(42)]);
  const crc = h.readUInt32LE(16);
  check(!directory || (plain === 0n && crc === 0), "nonempty directory");
  check(method !== 0 || plain === compressed, "stored sizes differ");
  r.accounting.addEntry({ path: path.raw, declaredBytes: plain, isDirectory: directory });
  // Names colliding after NFC, and file/directory clashes, end the intake before any payload is read.
  if (directory) r.registry.registerDirectory(path); else r.registry.register(path);
  r.ratio(plain, compressed);
  return { next, offset, plain, compressed, crc, flags, method, directory, raw: path.raw,
    wide: sizes.includes(U32), version: h.readUInt16LE(6), time: h.readUInt32LE(12), start: 0n };
}

type Entry = Awaited<ReturnType<typeof central>>;

async function local(r: Reader, e: Entry, end: bigint) {
  check(e.offset + 30n <= end, "overlapping local header");
  r.accounting.addMetadataBytes(30n);
  const h = await r.read(e.offset, 30);
  check(h.readUInt32LE() === 0x04034b50 && h.readUInt16LE(4) === e.version &&
    h.readUInt16LE(6) === e.flags && h.readUInt16LE(8) === e.method &&
    h.readUInt32LE(10) === e.time, "local header mismatch");
  const length = h.readUInt16LE(26);
  const extra = h.readUInt16LE(28);
  r.accounting.addMetadataBytes(BigInt(length + extra));
  e.start = e.offset + BigInt(30 + length + extra);
  const after = e.start + e.compressed;
  check(after <= end, "overlapping or truncated data");
  const name = Buffer.from(e.raw + (e.directory ? "/" : ""));
  check(length === name.length && name.equals(await r.read(e.offset + 30n, length)), "local name mismatch");
  const sizes = [h.readUInt32LE(22), h.readUInt32LE(18)];
  const [plain, compressed] = extras(await r.read(e.start - BigInt(extra), extra), name, sizes);
  const descriptor = !!(e.flags & 8);
  const crc = h.readUInt32LE(14);
  check((crc === e.crc || (descriptor && !crc)) && (plain === e.plain || (descriptor && !plain)) &&
    (compressed === e.compressed || (descriptor && !compressed)), "local CRC or sizes");
  if (!descriptor) {
    check(after === end, "gap after data");
    return;
  }
  const wide = e.wide || sizes.includes(U32);
  const bytes = wide ? 20 : 12;
  const gap = end - after;
  check(gap === BigInt(bytes) || gap === BigInt(bytes + 4), "descriptor length");
  r.accounting.addMetadataBytes(gap);
  const d = await r.read(after, Number(gap));
  const i = d.length - bytes;
  const size = (pos: number) => wide ? d.readBigUInt64LE(pos) : BigInt(d.readUInt32LE(pos));
  check((!i || d.readUInt32LE() === 0x08074b50) && d.readUInt32LE(i) === e.crc &&
    size(i + 4) === e.compressed && size(i + (wide ? 12 : 8)) === e.plain, "data descriptor mismatch");
}

function streamFor(r: Reader, e: Entry, previous: bigint, parent?: CancellationToken, child?: CancellationToken) {
  let cancelled = false;
  let complete = false;
  let used = false;
  let stop: (() => void) | undefined;
  let pumping: Promise<void> | undefined;
  const token: CancellationToken = {
    get isCancelled() { return cancelled || !!parent?.isCancelled || !!child?.isCancelled; },
    throwIfCancelled() {
      parent?.throwIfCancelled();
      child?.throwIfCancelled();
      if (cancelled) throw new Error("ZIP stream cancelled");
    },
  };

  async function* input() {
    for (let pos = 0n; pos < e.compressed;) {
      const remaining = e.compressed - pos;
      const n = remaining > BigInt(r.chunk) ? r.chunk : Number(remaining);
      yield await r.read(e.start + pos, n, token);
      pos += BigInt(n);
    }
  }

  async function* chunks() {
    token.throwIfCancelled();
    let actual = 0n;
    let crc = 0;
    // Keep the readable queue below one output block. bytesWritten counts
    // input consumed by zlib, excluding queued input and trailing garbage.
    const options = {
      chunkSize: Math.max(64, r.chunk), highWaterMark: 1, rejectGarbageAfterEnd: true,
    };
    const inflate = e.method === 8 ? createInflateRaw(options) : undefined;
    try {
      if (inflate) {
        const source = Readable.from(input(), { highWaterMark: 1 });
        stop = () => { source.destroy(); inflate.destroy(); };
        pumping = pipeline(source, inflate);
        // The readable iterator propagates pipeline errors. Observe rejection
        // immediately even while the consumer is suspended at a yield.
        void pumping.catch(() => {});
      }
      for await (const block of inflate ?? input()) {
        for (let i = 0; i < block.length; i += r.chunk) {
          token.throwIfCancelled();
          const part: Buffer = block.subarray(i, i + r.chunk);
          const n = BigInt(part.length);
          actual += n;
          const consumed = inflate ? BigInt(inflate.bytesWritten) : actual;
          r.ratio(actual, consumed);
          r.ratio(r.accounting.totalActualBytes + n, previous + consumed);
          check(actual <= e.plain, "output exceeds declared size");
          r.accounting.addActualBytes(n);
          crc = crc32(part, crc);
          yield part;
        }
      }
      await pumping;
      token.throwIfCancelled();
      r.assertUnchanged();
      check(!inflate || BigInt(inflate.bytesWritten) === e.compressed, "unused compressed bytes");
      check(actual === e.plain && crc === e.crc, "output size or CRC mismatch");
      complete = true;
    } catch (error) {
      // Corrupt, truncated or over-long deflate data is an archive defect; anything else passes through.
      const code = (error as { code?: unknown } | null)?.code;
      if (!(error instanceof IntakeError) && typeof code === "string" &&
          (code.startsWith("Z_") || code === "ERR_TRAILING_JUNK_AFTER_STREAM_END")) {
        check(false, "corrupt or truncated deflate data");
      }
      throw error;
    } finally {
      stop?.();
      await pumping?.catch(() => {});
    }
  }

  const stream: BoundedByteStream = {
    chunks() {
      check(!used, "stream already consumed");
      used = true;
      return chunks();
    },
    async cancel() {
      cancelled = true;
      stop?.();
      await pumping?.catch(() => {});
    },
  };
  return { stream, get complete() { return complete; } };
}

/** The caller owns the source. Finish a member before requesting the next.
 * Advancing past an unopened member still validates its complete payload. */
export const readZip: ReadZip = async function* (source, limits, token) {
  token?.throwIfCancelled();
  const r = reader(source, limits, token);
  const { count, offset, end } = await directory(r);
  const entries: Entry[] = [];
  let at = offset;
  let declaredCompressed = 0n;
  for (let i = 0; i < count; ++i) {
    const entry = await central(r, at, end);
    entries.push(entry);
    at = entry.next;
    declaredCompressed += entry.compressed;
  }
  check(at === end, "central directory size mismatch");
  r.ratio(r.accounting.totalDeclaredBytes, declaredCompressed);
  const physical = entries.slice().sort((a, b) => a.offset < b.offset ? -1 : a.offset > b.offset ? 1 : 0);
  check((physical[0]?.offset ?? offset) === 0n, "prefixed archive");
  for (let i = 0; i < physical.length; ++i) {
    await local(r, physical[i], physical[i + 1]?.offset ?? offset);
  }

  let consumed = 0n;
  for (const e of entries) {
    token?.throwIfCancelled();
    const path = validateEntryPath(limits, e.raw);
    let active: ReturnType<typeof streamFor> | undefined;
    let available = true;
    const openStream = (child?: CancellationToken) => {
      check(available && !active, "member expired or already opened");
      active = streamFor(r, e, consumed, token, child);
      return active.stream;
    };
    try {
      if (!e.directory) yield { path, kind: "file", declaredBytes: e.plain, openStream };
      if (!active) {
        for await (const _ of openStream().chunks()) { /* verify skipped content */ }
      }
      check(active?.complete, "incomplete member stream");
      if (e.directory) yield { path, kind: "directory", declaredBytes: 0n };
      consumed += e.compressed;
    } finally {
      available = false;
      await active?.stream.cancel();
    }
  }
  token?.throwIfCancelled();
  r.assertUnchanged();
};
