import { constants, type BigIntStats } from "node:fs";
import { lstat, open, opendir, readdir, realpath, type FileHandle } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { PathRegistry, validateEntryPath } from "./paths.js";
import { assertValidLimits, createPackageAccounting, IntakeError, type IntakeLimits } from "./policy.js";
import type { BoundedByteStream, CancellationToken, IntakeMember, SizedRandomAccessSource, WithInput } from "./ports.js";

// Even a permissive policy cannot turn a single read into a whole-model
// allocation. Fixed archive structures can span several streaming chunks.
const MAX_WINDOW = 1024 * 1024;
const MAX_GZIP_PROBE = 64n * 1024n;

function changed(): never {
  throw new IntakeError("intake/input-changed", "Input changed during inspection");
}

/** An object that was seen before and is now gone, or no longer reachable as what it was, has changed. */
function gone(error: unknown): never {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code === "ENOENT" || code === "ENOTDIR") changed();
  throw error;
}

function link(): never {
  throw new IntakeError("intake/link-rejected", "Input contains a link or redirected path");
}

function special(): never {
  throw new IntakeError("intake/special-file-rejected", "Expected a regular file or directory");
}

// Keep only the identity and change indicators for the final sweep. Reading
// can change atime, so it is intentionally absent.
function snapshot(path: string, stat: BigIntStats) {
  if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink !== 1n)) link();
  if (!stat.isFile() && !stat.isDirectory()) special();
  const { dev, ino, size, mtimeNs, ctimeNs, mode, nlink } = stat;
  return { path, directory: stat.isDirectory(), dev, ino, size, mtimeNs, ctimeNs, mode, nlink };
}

type Snapshot = ReturnType<typeof snapshot>;

function compare(expected: Snapshot, actual: BigIntStats): void {
  if (expected.dev !== actual.dev || expected.ino !== actual.ino || expected.size !== actual.size ||
      expected.mtimeNs !== actual.mtimeNs || expected.ctimeNs !== actual.ctimeNs ||
      expected.mode !== actual.mode || expected.nlink !== actual.nlink) changed();
}

async function inspect(path: string): Promise<Snapshot> {
  const stat = await lstat(path, { bigint: true });
  const result = snapshot(path, stat);
  if (await realpath(path) !== path) link();
  return result;
}

async function rootSnapshot(input: string): Promise<Snapshot> {
  if (!input || input.includes("\0") || input.includes("\\") || input.split("/").includes("..")) {
    throw new IntakeError("intake/path-ambiguous", "Unsafe input path");
  }
  if (Buffer.from(input).toString() !== input) {
    throw new IntakeError("intake/path-invalid-utf8", "Invalid input path encoding");
  }
  if (!constants.O_NOFOLLOW || !constants.O_NONBLOCK || !constants.O_DIRECTORY) special();
  const path = resolve(input);
  // A read grant for the input alone can exclude all its parents. Check
  // accessible ancestors explicitly and always require canonical equality.
  for (let end = path.indexOf("/", 1); end !== -1; end = path.indexOf("/", end + 1)) {
    const p = path.slice(0, end);
    try {
      if ((await lstat(p)).isSymbolicLink()) link();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ERR_ACCESS_DENIED") throw error;
    }
  }
  const root = await inspect(path);
  if (!root.directory && (input.endsWith("/") || input.endsWith("/."))) special();
  return root;
}

async function check(item: Snapshot, file?: FileHandle): Promise<void> {
  if (file) compare(item, await file.stat({ bigint: true }));
  if (await realpath(item.path).catch(gone) !== item.path) link();
  compare(item, await lstat(item.path, { bigint: true }).catch(gone));
}

async function acquire(item: Snapshot): Promise<FileHandle> {
  await check(item);
  const file = await open(item.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK |
    (item.directory ? constants.O_DIRECTORY : 0)).catch(gone);
  try {
    await check(item, file);
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}

async function release(item: Snapshot, file: FileHandle): Promise<void> {
  try {
    await check(item, file);
  } finally {
    await file.close();
  }
}

// Node's number positions are exact across the entire policy range. Check
// before conversion so an invalid offset cannot become a sequential read.
async function readAt(
  file: FileHandle, position: bigint, length: number, chunk: number, checkpoint: () => void,
): Promise<Buffer> {
  if (position < 0n || position + BigInt(length) > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError("Unsafe file offset");
  }
  const data = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    checkpoint();
    const { bytesRead } = await file.read(data, offset, Math.min(chunk, length - offset), Number(position) + offset);
    if (!bytesRead) changed();
    offset += bytesRead;
  }
  checkpoint();
  return data;
}

function sourceFor(item: Snapshot, file: FileHandle, chunk: number): SizedRandomAccessSource {
  let closing: Promise<void> | undefined;
  return {
    sizeBytes: item.size,
    async read(position, length, token) {
      const checkpoint = () => {
        if (closing) throw new Error("Input is closed");
        token?.throwIfCancelled();
      };
      checkpoint();
      if (typeof position !== "bigint" || position < 0n || position > BigInt(Number.MAX_SAFE_INTEGER) ||
          !Number.isSafeInteger(length) || length < 0) throw new RangeError("Invalid input range");
      const count = position >= item.size ? 0 : Math.min(length, Number(item.size - position));
      // Allow fixed archive headers even with very small streaming chunks.
      if (count > MAX_WINDOW) throw new RangeError("Split large archive reads into bounded ranges");
      await check(item, file);
      const data = await readAt(file, position, count, chunk, checkpoint);
      await check(item, file);
      checkpoint();
      return data;
    },
    close() {
      return closing ??= release(item, file);
    },
  };
}

function tarHeader(block: Uint8Array): boolean {
  if (block.length !== 512) return false;
  if (block.every(byte => byte === 0)) return true;
  const field = Buffer.from(block.subarray(148, 156)).toString("latin1");
  if (!/^ *[0-7]+[\0 ]*$/.test(field)) return false;
  let sum = 0;
  for (let i = 0; i < block.length; i++) sum += i >= 148 && i < 156 ? 32 : block[i];
  return sum === parseInt(field, 8);
}

// Probe only the first tar block. Bound even an unterminated gzip optional
// header. The tar reader owns full framing, integrity and expansion checks.
async function gzipTar(source: SizedRandomAccessSource): Promise<boolean> {
  async function* prefix() {
    for (let pos = 0n; pos < source.sizeBytes && pos < MAX_GZIP_PROBE; pos += 512n) {
      yield await source.read(pos, 512);
    }
  }
  let failure: { error: unknown } | undefined;
  async function* guarded() {
    try { yield* prefix(); } catch (error) { failure = { error }; throw error; }
  }
  const block = Buffer.alloc(512);
  let used = 0;
  const stop = new AbortController();
  try {
    await pipeline(guarded(), createGunzip({ chunkSize: 512 }), async (output) => {
      for await (const bytes of output) {
        used += bytes.copy(block, used);
        if (used === block.length) {
          stop.abort();
          break;
        }
      }
    }, { signal: stop.signal });
  } catch (error) {
    // A source failure (change, close, cancellation) is never mistaken for bad gzip data.
    if (failure) throw failure.error;
    if (stop.signal.aborted && error instanceof Error && error.name === "AbortError") return used === block.length && tarHeader(block);
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (typeof code === "string" && code.startsWith("Z_")) return false;
    throw error;
  }
  return used === block.length && tarHeader(block);
}

async function detect(source: SizedRandomAccessSource): Promise<"zip" | "tar"> {
  const prefix = await source.read(0n, 512);
  if (prefix[0] === 0x50 && prefix[1] === 0x4b &&
      ((prefix[2] === 3 && prefix[3] === 4) || (prefix[2] === 5 && prefix[3] === 6))) return "zip";
  if (tarHeader(prefix)) return "tar";
  if (prefix[0] === 0x1f && prefix[1] === 0x8b && await gzipTar(source)) return "tar";
  throw new IntakeError("intake/path-ambiguous", "Unsupported intake archive");
}

export const withInput: WithInput = async (inputPath, limits, use) => {
  assertValidLimits(limits);
  const item = await rootSnapshot(inputPath);
  if (item.directory) {
    const guard = await acquire(item);
    try {
      return await use({ kind: "directory", root: { directoryPath: item.path } });
    } finally {
      await release(item, guard);
    }
  }
  if (item.size > limits.maxPackageBytes + limits.maxMetadataBytes) {
    throw new IntakeError("intake/package-too-large", "Archive exceeds package and metadata allowances");
  }
  const file = await acquire(item);
  const root = sourceFor(item, file, limits.maxReadChunkBytes);
  try {
    const kind = await detect(root);
    await check(item, file);
    const value = await use({ kind, root });
    // The consumer may already have closed the descriptor.
    await check(item);
    return value;
  } finally {
    await root.close();
  }
};

// A stream belongs to one suspended directory visit. Returning the outer
// iterator also closes a partially consumed inner iterator.
function fileVisit(
  item: Snapshot, chunk: number, account: (bytes: bigint) => void, token?: CancellationToken,
) {
  let active = true;
  let opened = false;
  let source: SizedRandomAccessSource | undefined;
  let cancelled = false;
  let iterator: AsyncGenerator<Uint8Array, void> | undefined;

  function checkpoint(extra?: CancellationToken): void {
    if (!active || cancelled) throw new Error("Member stream is closed");
    token?.throwIfCancelled();
    extra?.throwIfCancelled();
  }

  async function* read(extra?: CancellationToken): AsyncGenerator<Uint8Array, void> {
    checkpoint(extra);
    const file = await acquire(item);
    source = sourceFor(item, file, chunk);
    try {
      let position = 0n;
      while (position < item.size) {
        const length = Math.min(MAX_WINDOW, chunk, Number(item.size - position));
        const data = await readAt(file, position, length, chunk, () => checkpoint(extra));
        compare(item, await file.stat({ bigint: true }));
        checkpoint(extra);
        account(BigInt(length));
        position += BigInt(length);
        yield data;
      }
      checkpoint(extra);
    } finally {
      await source.close();
      source = undefined;
    }
  }

  async function cancel(): Promise<void> {
    cancelled = true;
    await iterator?.return();
  }

  return {
    openStream(extra?: CancellationToken): BoundedByteStream {
      checkpoint(extra);
      if (opened) throw new Error("Member already opened");
      opened = true;
      return {
        get source() { return source; },
        chunks() {
          checkpoint(extra);
          if (iterator) throw new Error("Member already streamed");
          return iterator = read(extra);
        },
        cancel,
      };
    },
    async finish() {
      active = false;
      await cancel();
      await check(item);
    },
  };
}

/** Consume each stream before advancing. Exhaust the walk for the final
 * metadata sweep. Early return releases resources but cannot certify a tree. */
export async function* readDirectory(
  directoryPath: string, limits: IntakeLimits, token?: CancellationToken,
): AsyncIterable<IntakeMember> {
  const accounting = createPackageAccounting(limits);
  token?.throwIfCancelled();
  const root = await rootSnapshot(directoryPath);
  if (!root.directory) special();
  const seen: Snapshot[] = [];
  const registry = new PathRegistry();
  // Raw name bytes (as latin1 strings, one char per byte) each directory held when it
  // was enumerated. Metadata alone can miss an addition made in the same timestamp tick.
  // Comparing bytes, not decoded text, keeps an invalid name from matching a valid one.
  const listings = new Map<string, string[]>();

  async function* walk(parent: Snapshot, prefix: string): AsyncGenerator<IntakeMember> {
    token?.throwIfCancelled();
    const guard = await acquire(parent);
    try {
      // Node 24 supports raw Dirent names but OpenDirOptions omits "buffer".
      // Dir has no fd API. Keep a separate no-follow guard across enumeration.
      const dir = await opendir(parent.path, { encoding: "buffer" as BufferEncoding, bufferSize: 1 });
      const names: string[] = [];
      try {
        await check(parent, guard);
        for (;;) {
          token?.throwIfCancelled();
          const entry = await dir.read();
          if (!entry) {
            listings.set(parent.path, names);
            break;
          }
          token?.throwIfCancelled();
          const bytes: unknown = entry.name;
          if (!Buffer.isBuffer(bytes)) throw new Error("Raw directory names unavailable");
          const name = bytes.toString("utf8");
          if (!bytes.equals(Buffer.from(name))) {
            throw new IntakeError("intake/path-invalid-utf8", "Invalid directory name encoding");
          }
          if (name.includes("\\") || name.includes("/") || /^[A-Za-z]:/.test(name)) {
            throw new IntakeError("intake/path-ambiguous", "Unsafe directory component");
          }
          names.push(bytes.toString("latin1"));
          const raw = prefix + name;
          const path = validateEntryPath(limits, raw);
          accounting.addMetadataBytes(BigInt(Buffer.byteLength(raw)));
          const full = join(parent.path, name);
          if (dirname(full) !== parent.path || full !== resolve(root.path, raw)) {
            throw new IntakeError("intake/path-traversal", "Entry escaped directory");
          }
          await check(parent, guard);
          const item = await inspect(full).catch(gone);
          const declaredBytes = item.directory ? 0n : item.size;
          accounting.addEntry({ path: raw, declaredBytes, isDirectory: item.directory });
          // A filesystem can hold two names that are equal after NFC; neither is read.
          if (item.directory) registry.registerDirectory(path); else registry.register(path);
          seen.push(item);
          token?.throwIfCancelled();
          if (item.directory) {
            yield { kind: "directory", path, declaredBytes };
            yield* walk(item, raw + "/");
          } else {
            const visit = fileVisit(item, limits.maxReadChunkBytes, accounting.addActualBytes, token);
            try {
              yield { kind: "file", path, declaredBytes, openStream: visit.openStream };
            } finally {
              await visit.finish();
            }
          }
        }
      } finally {
        await dir.close();
      }
    } finally {
      await release(parent, guard);
    }
  }

  yield* walk(root, "");
  for (const item of seen) {
    token?.throwIfCancelled();
    await check(item);
  }
  await check(root);
  // Re-list every directory and require exactly the names it was enumerated with.
  for (const item of [root, ...seen]) {
    if (!item.directory) continue;
    token?.throwIfCancelled();
    const expected = listings.get(item.path);
    if (expected === undefined) changed();
    const now = await readdir(item.path, { encoding: "buffer" }).catch(gone);
    if (now.length !== expected.length) changed();
    const names = now.map((bytes) => bytes.toString("latin1"));
    const before = [...expected].sort();
    names.sort();
    for (let i = 0; i < names.length; i++) if (names[i] !== before[i]) changed();
  }
  token?.throwIfCancelled();
}
