import assert from "node:assert/strict";
import { crc32, deflateRawSync, gzipSync } from "node:zlib";
import { test } from "node:test";
import { DEFAULT_INTAKE_LIMITS, IntakeError } from "../dist/intake/policy.js";
import { readTar } from "../dist/intake/tar.js";

const block = 512;
function octal(target, offset, length, value) {
  const text = value.toString(8).padStart(length - 1, "0") + "\0";
  Buffer.from(text, "ascii").copy(target, offset, 0, length);
}
function entry(name, data = Buffer.alloc(0), type = "0") {
  const h = Buffer.alloc(block);
  Buffer.from(name, "utf8").copy(h, 0, 0, 100);
  octal(h, 100, 8, 0o644); octal(h, 108, 8, 0); octal(h, 116, 8, 0);
  octal(h, 124, 12, data.length); octal(h, 136, 12, 0);
  h.fill(32, 148, 156); h[156] = type.charCodeAt(0);
  Buffer.from("ustar\0", "ascii").copy(h, 257); Buffer.from("00", "ascii").copy(h, 263);
  let sum = 0; for (const byte of h) sum += byte;
  octal(h, 148, 8, sum);
  const pad = Buffer.alloc((block - data.length % block) % block);
  return Buffer.concat([h, data, pad]);
}
function archive(...entries) { return Buffer.concat([...entries, Buffer.alloc(block * 2)]); }
function source(bytes, split = 37) {
  return {
    sizeBytes: BigInt(bytes.length),
    async read(position, length) { return new Uint8Array(bytes.subarray(Number(position), Number(position) + Math.min(length, split))); },
    async close() {},
  };
}
async function collect(bytes, limits = DEFAULT_INTAKE_LIMITS) {
  const members = [];
  for await (const member of readTar(source(bytes), limits)) {
    let data = Buffer.alloc(0);
    if (member.openStream) for await (const part of member.openStream().chunks()) data = Buffer.concat([data, part]);
    members.push({ path: member.path.normalized, kind: member.kind, declaredBytes: member.declaredBytes, data });
  }
  return members;
}
const limits = (overrides = {}) => ({ ...DEFAULT_INTAKE_LIMITS, ...overrides });
const rejectsCode = async (promise, code) => assert.rejects(promise, (e) => e instanceof IntakeError && e.code === code);

test("reads regular files and directory entries over arbitrarily split source reads", async () => {
  const got = await collect(archive(entry("dir/", Buffer.alloc(0), "5"), entry("dir/a.bin", Buffer.from("abc"))));
  assert.deepEqual(got.map(({ path, kind, data }) => [path, kind, data.toString()]), [["dir", "directory", ""], ["dir/a.bin", "file", "abc"]]);
});

test("detects gzip by magic and streams members", async () => {
  const bytes = gzipSync(archive(entry("model.bin", Buffer.from("tensor data"))));
  const got = await collect(bytes);
  assert.equal(got[0].data.toString(), "tensor data");
  await rejectsCode(collect(Buffer.concat([bytes, Buffer.from("trailing")])), "intake/path-ambiguous");
});

test("caps gzip optional header metadata before decompression", async () => {
  const plain = gzipSync(archive(entry("a", Buffer.from("x"))));
  const withName = Buffer.concat([plain.subarray(0, 10), Buffer.from("header-name\0"), plain.subarray(10)]);
  withName[3] = 8;
  await rejectsCode(collect(withName, limits({ maxMetadataBytes: 20n })), "intake/metadata-too-large");
});

test("supports bounded local PAX path and size records, and rejects other PAX keys", async () => {
  const record = (key, value) => {
    let length = Buffer.byteLength(`${key}=${value}\n`) + 2;
    while (true) { const next = Buffer.byteLength(`${length} ${key}=${value}\n`); if (next === length) return Buffer.from(`${length} ${key}=${value}\n`); length = next; }
  };
  const pax = Buffer.concat([record("path", "renamed/model.bin"), record("size", "3")]);
  const got = await collect(archive(entry("PaxHeaders/file", pax, "x"), entry("file", Buffer.from("abc"))));
  assert.equal(got[0].path, "renamed/model.bin");
  assert.equal(got[0].data.toString(), "abc");
  await rejectsCode(collect(archive(entry("PaxHeaders/file", record("GNU.sparse.map", "0"), "x"), entry("file"))), "intake/path-ambiguous");
  // Oversized or malformed PAX numbers are refused without being parsed or buffered.
  await rejectsCode(collect(archive(entry("PaxHeaders/file", Buffer.from("9".repeat(5000) + " path=a\n"), "x"), entry("file"))), "intake/path-ambiguous");
  await rejectsCode(collect(archive(entry("PaxHeaders/file", record("size", "9".repeat(21)), "x"), entry("file"))), "intake/path-ambiguous");
  await rejectsCode(collect(archive(entry("PaxHeaders/file", Buffer.alloc(64 * 1024 + 1, 48), "x"), entry("file"))), "intake/metadata-too-large");
  // The PAX size governs: a size the stream cannot supply is a truncation.
  await rejectsCode(collect(archive(entry("PaxHeaders/file", record("size", "5000"), "x"), entry("file", Buffer.from("abc")))), "intake/path-ambiguous");
  // Reads above the source window are split, whatever chunk size the policy allows.
  const wide = { sizeBytes: 0n, async read(position, length) { assert.ok(length <= 1024 * 1024); return this.bytes.subarray(Number(position), Number(position) + length); }, async close() {} };
  for (const bytes of [archive(entry("big", Buffer.alloc(3 * 1024 * 1024, 9))), gzipSync(archive(entry("big", Buffer.alloc(3 * 1024 * 1024, 9))), { level: 0 })]) {
    Object.assign(wide, { bytes, sizeBytes: BigInt(bytes.length) });
    let total = 0;
    for await (const item of readTar(wide, limits({ maxReadChunkBytes: 16 * 1024 * 1024 }))) for await (const part of item.openStream().chunks()) total += part.length;
    assert.equal(total, 3 * 1024 * 1024);
  }
});

test("rejects traversal, links, unsupported extensions and malformed checksum", async () => {
  await rejectsCode(collect(archive(entry("../escape", Buffer.from("x")))), "intake/path-traversal");
  await rejectsCode(collect(archive(entry("link", Buffer.from("target"), "2"))), "intake/link-rejected");
  await rejectsCode(collect(archive(entry("gnu", Buffer.from("x"), "L"))), "intake/path-ambiguous");
  const corrupt = archive(entry("ok", Buffer.from("x"))); corrupt[0] ^= 1;
  await rejectsCode(collect(corrupt), "intake/path-ambiguous");
});

test("rejects gzip expansion above the configured ratio and corrupt or truncated streams", async () => {
  const compressed = gzipSync(archive(entry("zeros", Buffer.alloc(8000))));
  await rejectsCode(collect(compressed, limits({ maxCompressionRatio: 1 })), "intake/compression-ratio");
  const crcBad = Buffer.from(gzipSync(archive(entry("x", Buffer.from("data"))))); crcBad[crcBad.length - 8] ^= 0x80;
  await rejectsCode(collect(crcBad), "intake/path-ambiguous");
  const truncated = archive(entry("x", Buffer.from("data"))).subarray(0, 700);
  await rejectsCode(collect(truncated), "intake/path-ambiguous");
});

test("enforces exact and plus-one member, entry-count and metadata limits", async () => {
  const bytes = archive(entry("a", Buffer.from("1234")));
  assert.equal((await collect(bytes, limits({ maxFileBytes: 4n, maxPackageBytes: 4n }))).length, 1);
  await rejectsCode(collect(bytes, limits({ maxFileBytes: 3n, maxPackageBytes: 4n })), "intake/entry-too-large");
  await rejectsCode(collect(archive(entry("a", Buffer.from("12")), entry("b", Buffer.from("34"))), limits({ maxFileBytes: 3n, maxPackageBytes: 3n })), "intake/package-too-large");
  await rejectsCode(collect(archive(entry("a"), entry("b")), limits({ maxEntries: 1 })), "intake/too-many-entries");
  await rejectsCode(collect(bytes, limits({ maxMetadataBytes: 511n })), "intake/metadata-too-large");
});

test("refuses to advance when a member stream is skipped or read only in part", async () => {
  const it = readTar(source(archive(entry("a", Buffer.from("1234")), entry("b")) ), DEFAULT_INTAKE_LIMITS)[Symbol.asyncIterator]();
  const first = await it.next();
  await assert.rejects(it.next(), IntakeError);
  const it2 = readTar(source(archive(entry("a", Buffer.from("1234")), entry("b")) ), DEFAULT_INTAKE_LIMITS)[Symbol.asyncIterator]();
  const member = (await it2.next()).value;
  for await (const _chunk of member.openStream().chunks()) break;
  await assert.rejects(it2.next(), IntakeError);
  assert.equal(first.value.path.normalized, "a");
});

test("rejects non-zero member padding and trailing non-zero material", async () => {
  const member = entry("a", Buffer.from("x")); member[513] = 4;
  await rejectsCode(collect(archive(member)), "intake/path-ambiguous");
  const tail = Buffer.concat([archive(entry("a")), Buffer.from("x")]);
  await rejectsCode(collect(tail), "intake/path-ambiguous");
});


function tracked(bytes, split = Infinity) {
  return {
    sizeBytes: BigInt(bytes.length), reads: [],
    async read(position, length, token) {
      token?.throwIfCancelled();
      this.reads.push([Number(position), length]);
      return new Uint8Array(bytes.subarray(Number(position), Number(position) + Math.min(length, split)));
    },
    async close() { assert.fail("source belongs to caller"); },
  };
}
/** One RFC 1952 member with any optional fields, built from raw deflate. */
function member(plain, { name, comment, extra, hcrc = false, badHcrc = false } = {}) {
  const flags = (extra ? 4 : 0) | (name !== undefined ? 8 : 0) | (comment !== undefined ? 16 : 0) | (hcrc ? 2 : 0);
  let head = Buffer.from([0x1f, 0x8b, 8, flags, 0, 0, 0, 0, 0, 3]);
  if (extra) head = Buffer.concat([head, Buffer.from([extra.length & 255, extra.length >> 8]), extra]);
  if (name !== undefined) head = Buffer.concat([head, Buffer.from(name), Buffer.of(0)]);
  if (comment !== undefined) head = Buffer.concat([head, Buffer.from(comment), Buffer.of(0)]);
  if (hcrc) { const sum = (crc32(head) & 0xffff) ^ (badHcrc ? 1 : 0); head = Buffer.concat([head, Buffer.from([sum & 255, sum >> 8])]); }
  const tail = Buffer.alloc(8); tail.writeUInt32LE(crc32(plain) >>> 0, 0); tail.writeUInt32LE(plain.length >>> 0, 4);
  return Buffer.concat([head, deflateRawSync(plain), tail]);
}
/** Smallest maxMetadataBytes the archive is accepted under. */
async function metadataFloor(bytes) {
  let low = 1n, high = 1n << 20n;
  while (low < high) {
    const mid = (low + high) / 2n;
    try { await collect(bytes, limits({ maxMetadataBytes: mid })); high = mid; }
    catch (error) { assert.equal(error.code, "intake/metadata-too-large"); low = mid + 1n; }
  }
  return low;
}
const small = archive(entry("dir/", Buffer.alloc(0), "5"), entry("dir/a.bin", Buffer.from("abc")));
const names = (got) => got.map(({ path, data }) => [path, data.toString()]);

test("fixed tar blocks are read through streaming chunks of any size, plain or gzip", async () => {
  for (const bytes of [small, gzipSync(small), member(small, { name: "small.tar", comment: "c", extra: Buffer.alloc(300, 1), hcrc: true })]) {
    for (const maxReadChunkBytes of [1, 7, 511, 512, 513]) {
      const got = await collect(bytes, limits({ maxReadChunkBytes }));
      assert.deepEqual(names(got), [["dir", ""], ["dir/a.bin", "abc"]]);
    }
  }
  const input = source(gzipSync(archive(entry("big", Buffer.alloc(5000, 7)))));
  for await (const item of readTar(input, limits({ maxReadChunkBytes: 64 }))) {
    for await (const part of item.openStream().chunks()) assert.ok(part.length > 0 && part.length <= 64);
  }
});

test("gzip optional fields: short named archives pass, header checksum and reserved flags are checked", async () => {
  assert.deepEqual(names(await collect(member(small, { name: "x.tar" }))), [["dir", ""], ["dir/a.bin", "abc"]]);
  await rejectsCode(collect(member(small, { name: "x.tar", hcrc: true, badHcrc: true })), "intake/path-ambiguous");
  const reserved = member(small); reserved[3] = 0x20;
  await rejectsCode(collect(reserved), "intake/path-ambiguous");
  const unterminated = member(small, { name: "n" }).subarray(0, 11);
  await rejectsCode(collect(unterminated), "intake/path-ambiguous");
  const named = member(small, { name: "n".repeat(100) });
  const floor = await metadataFloor(named);
  assert.equal(floor, await metadataFloor(member(small)) + 101n);
  await rejectsCode(collect(named, limits({ maxMetadataBytes: floor - 1n })), "intake/metadata-too-large");
});

test("metadata is charged exactly: headers, names, padding, end markers and gzip framing", async () => {
  const one = archive(entry("a", Buffer.from("x")));
  assert.equal(await metadataFloor(one), 512n + 1n + 511n + 1024n);
  assert.equal(await metadataFloor(gzipSync(one)), 2048n + 18n);
  // Padding after the tar end markers, and zero padding after the gzip stream, are both charged.
  assert.equal(await metadataFloor(Buffer.concat([one, Buffer.alloc(512)])), 2048n + 512n);
  const padded = Buffer.concat([gzipSync(one), Buffer.alloc(5)]);
  assert.equal(await metadataFloor(padded), 2048n + 18n + 5n);
  assert.equal((await collect(padded, limits({ maxMetadataBytes: 2071n }))).length, 1);
  await rejectsCode(collect(padded, limits({ maxMetadataBytes: 2070n })), "intake/metadata-too-large");
  await rejectsCode(collect(Buffer.concat([gzipSync(one), Buffer.from([0, 0, 1])])), "intake/path-ambiguous");
  await rejectsCode(collect(Buffer.concat([gzipSync(one), Buffer.of(0x1f)])), "intake/path-ambiguous");
});

test("concatenated gzip members are framed one by one, with metadata and expansion bounded", async () => {
  const split = 700;
  const two = Buffer.concat([gzipSync(small.subarray(0, split)), member(small.subarray(split), { name: "second" })]);
  assert.deepEqual(names(await collect(two)), [["dir", ""], ["dir/a.bin", "abc"]]);
  assert.equal(await metadataFloor(two), await metadataFloor(gzipSync(small)) + 18n + 7n);
  // Empty members and oversized optional fields in later members cannot hide from the cap.
  const empties = Buffer.concat([gzipSync(small), ...Array(50).fill(gzipSync(Buffer.alloc(0)))]);
  assert.equal(await metadataFloor(empties), await metadataFloor(gzipSync(small)) + 50n * 18n);
  const input = tracked(Buffer.concat([gzipSync(small), member(Buffer.alloc(0), { name: "n".repeat(200000) })]));
  await rejectsCode(collect2(input, limits({ maxMetadataBytes: 4096n })), "intake/metadata-too-large");
  assert.ok(input.reads.every(([at]) => at < 20000), "the oversized name was not read to its end");
  // Members are capped like entries: three members pass at two entries plus one, four do not.
  const three = Buffer.concat([gzipSync(small), gzipSync(Buffer.alloc(0)), gzipSync(Buffer.alloc(0))]);
  assert.equal((await collect(three, limits({ maxEntries: 2 }))).length, 2);
  await rejectsCode(collect(Buffer.concat([three, gzipSync(Buffer.alloc(0))]), limits({ maxEntries: 2 })), "intake/metadata-too-large");
  // A later member cannot borrow expansion from an incompressible earlier one.
  let seed = 7;
  const noise = Buffer.alloc(4096).map(() => (seed = (1664525 * seed + 1013904223) >>> 0) >>> 24);
  const first = archive(entry("noise", noise));
  const borrowed = Buffer.concat([gzipSync(first.subarray(0, 4608)), gzipSync(Buffer.concat([first.subarray(4608), Buffer.alloc(512 * 200)]))]);
  assert.ok(first.length + 512 * 200 < borrowed.length * 30);
  await rejectsCode(collect(borrowed, limits({ maxCompressionRatio: 30 })), "intake/compression-ratio");
  // A member that ends early or carries a wrong length is rejected.
  const wrongLength = Buffer.from(two); wrongLength.writeUInt32LE(1, wrongLength.length - 4);
  await rejectsCode(collect(wrongLength), "intake/path-ambiguous");
});
async function collect2(input, policy) {
  const out = [];
  for await (const item of readTar(input, policy)) { if (item.openStream) for await (const _ of item.openStream().chunks()) { /* drain */ } out.push(item); }
  return out;
}

test("every truncation of a tar, gzip or multi-member stream is a coded rejection", async () => {
  const gz = gzipSync(small);
  const multi = Buffer.concat([gzipSync(small.subarray(0, 600)), gzipSync(small.subarray(600))]);
  for (const bytes of [gz, multi]) {
    for (let length = 0; length < bytes.length; length++) {
      await rejectsCode(collect(bytes.subarray(0, length)), "intake/path-ambiguous");
    }
  }
  for (let length = 0; length < small.length; length += 128) {
    await rejectsCode(collect(small.subarray(0, length)), "intake/path-ambiguous");
  }
  // A deflate stream cut short is still truncated when gzip is asked to expand it.
  await rejectsCode(collect(gzipSync(small.subarray(0, 1000))), "intake/path-ambiguous");
});

test("expansion is measured against compressed bytes consumed: exact ratio passes, one below fails", async () => {
  const plain = archive(entry("zeros", Buffer.alloc(8000)));
  const gz = member(plain);
  const packed = gz.length - 18;
  const exact = Math.ceil(plain.length / packed);
  assert.ok(exact > 2);
  assert.equal((await collect(gz, limits({ maxCompressionRatio: exact }))).length, 1);
  await rejectsCode(collect(gz, limits({ maxCompressionRatio: exact - 1 })), "intake/compression-ratio");
  for (const bad of [exact + 0.5, 0, Infinity]) await rejectsCode(collect(gz, limits({ maxCompressionRatio: bad })), "intake/limit-invalid");
  // Legal in total, but a compressible prefix runs ahead of the input consumed: input merely queued does not count.
  let seed = 42;
  const tail = Buffer.alloc(8192).map(() => (seed = (1664525 * seed + 1013904223) >>> 0) >>> 24);
  const mixed = archive(entry("mixed", Buffer.concat([Buffer.alloc(65536), tail])));
  const bytes = gzipSync(mixed);
  assert.ok(mixed.length < (bytes.length - 18) * 10);
  const input = tracked(bytes);
  await rejectsCode(collect2(input, limits({ maxCompressionRatio: 10, maxReadChunkBytes: 512 })), "intake/compression-ratio");
  assert.ok(input.reads.every(([at]) => at < 4096), "rejected before the bulk of the input was read");
});

test("names equal after NFC, clashes, links, special files and unsafe paths end the read at the header", async () => {
  const payload = Buffer.alloc(2048, 1);
  for (const [entries, code] of [
    [[entry("\u00e9", payload), entry("e\u0301", payload)], "path-collision"],
    [[entry("a", payload), entry("a", payload)], "path-collision"],
    [[entry("d/", Buffer.alloc(0), "5"), entry("d/", Buffer.alloc(0), "5")], "path-collision"],
    [[entry("a", payload), entry("a/b", payload)], "path-clash"],
    [[entry("a/b", payload), entry("a", payload)], "path-clash"],
    [[entry("ok", payload), entry("/abs", payload)], "path-absolute"],
    [[entry("ok", payload), entry("a/../../b", payload)], "path-traversal"],
    [[entry("ok", payload), entry("C:x", payload)], "path-drive"],
    [[entry("ok", payload), entry("hard", Buffer.alloc(0), "1")], "link-rejected"],
    [[entry("ok", payload), entry("sym", Buffer.alloc(0), "2")], "link-rejected"],
    [[entry("ok", payload), entry("chr", Buffer.alloc(0), "3")], "special-file-rejected"],
    [[entry("ok", payload), entry("blk", Buffer.alloc(0), "4")], "special-file-rejected"],
    [[entry("ok", payload), entry("fifo", Buffer.alloc(0), "6")], "special-file-rejected"],
  ]) {
    const input = tracked(archive(...entries), 512);
    await rejectsCode(collect2(input, limits({ maxReadChunkBytes: 512 })), "intake/" + code);
    assert.ok(input.reads.every(([at]) => at < 512 + 2048 + 512 + 512), code + ": the rejected member was not read");
  }
  assert.equal((await collect(archive(entry("d/a"), entry("d/", Buffer.alloc(0), "5"), entry("d/b")))).length, 3);
});

test("exact and over small-file, depth, path, entry and package limits", async () => {
  const bytes = archive(entry("a/b/c", Buffer.from("12")), entry("dd", Buffer.from("345")), entry("e/", Buffer.alloc(0), "5"));
  const exact = { maxEntries: 3, smallFileBytes: 2n, maxSmallFiles: 1, maxNestingDepth: 3, maxPathBytes: 5, maxFileBytes: 3n, maxPackageBytes: 5n };
  assert.equal((await collect(bytes, limits(exact))).length, 3);
  for (const [key, code] of Object.entries({
    maxEntries: "too-many-entries", maxSmallFiles: "too-many-small-files", maxNestingDepth: "nesting-too-deep",
    maxPathBytes: "path-too-long", maxFileBytes: "entry-too-large", maxPackageBytes: "package-too-large",
  })) {
    const value = exact[key];
    const lower = { ...exact, [key]: typeof value === "bigint" ? value - 1n : value - 1 };
    if (key === "maxFileBytes") lower.maxPackageBytes = 5n;
    await rejectsCode(collect(bytes, limits(lower)), "intake/" + code);
  }
  await rejectsCode(collect(bytes, limits({ ...exact, smallFileBytes: 3n })), "intake/too-many-small-files");
  // A declared size over the cap is refused from the header, with no content behind it.
  // Base-256 sizes reach past the octal field: one byte over the default 1 TiB cap, and exactly at it.
  const sized = (bytes) => {
    const header = entry("huge", Buffer.alloc(0));
    header.fill(0, 124, 136); header[124] = 0x80; header.writeBigUInt64BE(bytes, 128);
    header.fill(32, 148, 156); let sum = 0; for (const byte of header) sum += byte; octal(header, 148, 8, sum);
    return header;
  };
  const huge = sized(2n ** 40n + 1n);
  const atCap = readTar(source(sized(2n ** 40n)), DEFAULT_INTAKE_LIMITS)[Symbol.asyncIterator]();
  assert.equal((await atCap.next()).value.declaredBytes, 2n ** 40n);
  await atCap.return();
  await rejectsCode(collect(huge), "intake/entry-too-large");
});

test("cancellation, early return and a changing source stop reads and release the decoder", async () => {
  const bytes = gzipSync(archive(entry("big", Buffer.alloc(200000, 5)), entry("next", Buffer.from("x"))), { level: 0 });
  const policy = limits({ maxReadChunkBytes: 256 });
  for (const mode of ["token", "stream-token", "cancel", "return", "change"]) {
    const token = { isCancelled: false, throwIfCancelled() { if (this.isCancelled) throw new Error("stopped"); } };
    const input = tracked(bytes);
    const iterator = readTar(input, policy, mode === "token" ? token : undefined)[Symbol.asyncIterator]();
    const item = (await iterator.next()).value;
    const stream = item.openStream(mode === "stream-token" ? token : undefined);
    assert.throws(() => item.openStream(), IntakeError);
    const chunks = stream.chunks()[Symbol.asyncIterator]();
    assert.equal((await chunks.next()).value.length, 256);
    if (mode === "token" || mode === "stream-token") {
      token.isCancelled = true;
      await assert.rejects(chunks.next(), /stopped/);
    } else if (mode === "cancel") {
      await stream.cancel();
      assert.equal((await chunks.next()).done, true);
      await assert.rejects(iterator.next(), IntakeError);
    } else if (mode === "change") {
      input.sizeBytes += 1n;
      await assert.rejects((async () => { for (;;) if ((await chunks.next()).done) break; await iterator.next(); })(), e => /changed/.test(e.message) && e.code === undefined);
    }
    await iterator.return();
    await new Promise(resolve => setImmediate(resolve));
    const settled = input.reads.length;
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(input.reads.length, settled, mode + ": no read after the iterator closed");
    assert.ok(settled < bytes.length / 256, mode + ": the rest of the archive was never read");
    assert.equal((await iterator.next()).done, true);
  }
  const before = { isCancelled: true, throwIfCancelled() { throw new Error("stopped"); } };
  const untouched = tracked(bytes);
  await assert.rejects(readTar(untouched, policy, before)[Symbol.asyncIterator]().next(), /stopped/);
  assert.equal(untouched.reads.length, 0);
});
