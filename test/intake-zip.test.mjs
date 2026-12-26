import assert from "node:assert/strict";
import { test } from "node:test";
import { crc32, deflateRawSync } from "node:zlib";
import { readZip } from "../dist/intake/zip.js";
import { DEFAULT_INTAKE_LIMITS as defaults } from "../dist/intake/policy.js";

function word(n, width = 4) {
  const b = Buffer.alloc(width);
  if (width === 8) b.writeBigUInt64LE(BigInt(n));
  else b.writeUIntLE(n, 0, width);
  return b;
}
const short = n => word(n, 2);
const long = n => word(n, 8);
const cat = (...buffers) => Buffer.concat(buffers);
const field = (id, value) => cat(short(id), short(value.length), value);
const max = 0xffffffff;

function archive(specs, { wide = false, comment = "", reverse = false } = {}) {
  const locals = [], entries = [];
  let offset = 0;
  for (const spec of specs) {
    const name = Buffer.from(spec.name ?? "a");
    const data = Buffer.from(spec.data ?? "hello");
    const method = spec.method ?? 0;
    const body = spec.body ?? (method === 8 ? deflateRawSync(data) : data);
    const plain = spec.plain ?? data.length;
    const packed = spec.packed ?? body.length;
    const crc = spec.crc ?? crc32(data);
    const flags = spec.flags ?? (0x800 | (spec.descriptor ? 8 : 0));
    const version = short(wide ? 45 : 20);
    const common = cat(version, short(flags), short(method), word(0));
    const sizes = cat(word(wide ? max : packed), word(wide ? max : plain));
    const le = cat(wide ? field(1, cat(long(plain), long(packed))) : Buffer.alloc(0),
      spec.localExtra ?? Buffer.alloc(0));
    const ce = cat(wide ? field(1, cat(long(plain), long(packed), long(offset))) : Buffer.alloc(0),
      spec.extra ?? Buffer.alloc(0));
    const descriptorSize = wide ? long : word;
    const descriptor = spec.descriptor ? cat(spec.descriptor === "signed" ? word(0x08074b50) : Buffer.alloc(0),
      word(crc), descriptorSize(packed), descriptorSize(plain)) : Buffer.alloc(0);
    const local = cat(word(0x04034b50), common, word(spec.descriptor ? 0 : crc),
      spec.descriptor && !wide ? long(0) : sizes, short(name.length), short(le.length), name, le, body, descriptor);
    const central = cat(word(0x02014b50), short(0x031e), common, word(crc), sizes, short(name.length),
      short(ce.length), short(0), short(0), short(0), word(spec.attr ?? 0x81a40000),
      word(wide ? max : offset), name, ce);
    locals.push(local);
    entries.push(central);
    offset += local.length;
  }
  const directory = cat(...(reverse ? entries.reverse() : entries));
  const n = specs.length;
  const count = short(wide ? 65535 : n);
  const end = cat(word(0x06054b50), word(0), count, count, word(wide ? max : directory.length),
    word(wide ? max : offset), short(Buffer.byteLength(comment)), Buffer.from(comment));
  const zip64 = wide ? cat(word(0x06064b50), long(44), short(45), short(45), long(0),
    long(n), long(n), long(directory.length), long(offset), word(0x07064b50), word(0),
    long(offset + directory.length), word(1)) : Buffer.alloc(0);
  return cat(...locals, directory, zip64, end);
}

function source(bytes, split = Infinity, cap = defaults.maxReadChunkBytes) {
  return {
    sizeBytes: BigInt(bytes.length), reads: [],
    async read(pos, length, token) {
      token?.throwIfCancelled();
      assert.ok(length > 0 && length <= cap);
      assert.ok(pos >= 0n && pos + BigInt(length) <= this.sizeBytes);
      this.reads.push([Number(pos), length]);
      return new Uint8Array(bytes.subarray(Number(pos), Number(pos) + Math.min(split, length)));
    },
    async close() { assert.fail("source belongs to caller"); },
  };
}

async function collect(bytes, overrides = {}, split, token) {
  const limits = { ...defaults, ...overrides };
  const out = [];
  const input = Buffer.isBuffer(bytes) ? source(bytes, split, limits.maxReadChunkBytes) : bytes;
  for await (const member of readZip(input, limits, token)) {
    const parts = [];
    if (member.kind === "directory") assert.equal(member.openStream, undefined);
    else {
      for await (const part of member.openStream().chunks()) {
        assert.ok(part.length > 0 && part.length <= limits.maxReadChunkBytes);
        parts.push(part);
      }
    }
    const data = cat(...parts);
    assert.equal(BigInt(data.length), member.declaredBytes);
    out.push([member.path.raw, member.kind, data.toString()]);
  }
  return out;
}

for (const wide of [false, true]) {
  test(`ZIP${wide ? "64" : ""} split reads, reversed index, both descriptor forms and explicit directory`, async () => {
    const bytes = archive([
      { name: "d/", attr: 0x41ed0010, data: "" },
      { name: "d/é", method: 8, descriptor: "signed", data: "123456789" },
      { name: "b", descriptor: "unsigned" },
      { name: "empty", method: 8, data: "" },
    ], { wide, reverse: true, comment: "comment" });
    assert.deepEqual(await collect(bytes, { maxReadChunkBytes: 2 }, 1), [
      ["empty", "file", ""], ["b", "file", "hello"], ["d/é", "file", "123456789"], ["d", "directory", ""],
    ]);
    assert.deepEqual(await collect(archive([], { wide })), []);
    const descriptor = archive([{ method: 8, descriptor: "signed" }], { wide });
    descriptor[descriptor.indexOf(word(0x02014b50)) - 1] ^= 1;
    await assert.rejects(collect(descriptor), /descriptor mismatch/);
  });
}

test("unsafe paths, decoding and alternate names in both headers", async () => {
  for (const name of ["../x", "/x", "C:x", "a//x", "a\\b", "a\0b", "/", "a//", "\ufeffa", Buffer.of(0xc0, 0x80)]) {
    await assert.rejects(collect(archive([{ name }])));
  }
  await assert.rejects(collect(archive([{ name: "é", flags: 0 }])), { code: "intake/path-invalid-utf8" });
  const alternate = s => field(0x7075, cat(Buffer.of(1), word(crc32("a")), Buffer.from(s)));
  for (const key of ["extra", "localExtra"]) {
    await assert.rejects(collect(archive([{ [key]: alternate("../b") }])), /Unicode path/);
    await assert.rejects(collect(archive([{ [key]: field(0x756e, Buffer.alloc(14)) }])), /extra field/);
    await collect(archive([{ [key]: alternate("a") }]));
  }
});

test("reject links, devices, DOS volume/reparse bits and contradictory attributes", async () => {
  for (const attr of [0xa1ff0000, 0x60000000, 0x10000000, 0xc0000000, 8, 0x400, 16, 0x41ed0000, 0x81a40010]) {
    await assert.rejects(collect(archive([{ attr }])));
  }
  for (const attr of [0x81a40000, 0x81a40010, 32]) {
    await assert.rejects(collect(archive([{ name: "a/", attr, data: "" }])), /attributes/);
  }
  await assert.rejects(collect(archive([{ name: "a/", attr: 16 }])), /nonempty/);
});

test("reject encryption, unknown flags, methods, multi-disk, inconsistent local fields and overlap", async () => {
  for (const spec of [{ flags: 1 }, { flags: 64 }, { flags: 0x2000 }, { flags: 2 }, { method: 12 }]) {
    await assert.rejects(collect(archive([spec])));
  }
  for (const pos of [0, 4, 6, 8, 10, 14, 18, 22, 26, 30, 36 + 34, -18, -16]) {
    const bytes = archive([{}]);
    bytes[pos < 0 ? bytes.length + pos : pos] ^= 1;
    await assert.rejects(collect(bytes), undefined, `offset ${pos}`);
  }
  const overlap = archive([{}, { name: "b" }]);
  overlap.writeUInt32LE(35, 72 + 47 + 42);
  await assert.rejects(collect(overlap), /overlap/);
  const bad64 = archive([{}], { wide: true });
  bad64.writeBigUInt64LE(1n << 48n, bad64.length - 34);
  await assert.rejects(collect(bad64), /ZIP64/);
});

test("exact metadata, count, size and path limits, including descriptors and comment", async () => {
  const bytes = archive([{ name: "aa", descriptor: "signed" }, { name: "bb" }], { comment: "x", wide: true });
  const limits = { maxMetadataBytes: BigInt(bytes.length - 10), maxEntries: 2, maxSmallFiles: 2,
    maxFileBytes: 5n, maxPackageBytes: 10n, maxPathBytes: 2 };
  await collect(bytes, limits);
  for (const [key, code] of Object.entries({
    maxMetadataBytes: "metadata-too-large", maxEntries: "too-many-entries", maxSmallFiles: "too-many-small-files",
    maxFileBytes: "entry-too-large", maxPackageBytes: "package-too-large", maxPathBytes: "path-too-long",
  })) {
    const value = limits[key];
    await assert.rejects(collect(bytes, { ...limits, [key]: value - (typeof value === "bigint" ? 1n : 1) }),
      { code: "intake/" + code });
  }
  for (const limit of [{ maxEntries: 1 }, { maxMetadataBytes: 24n }]) {
    const input = source(archive([{}, { name: "b" }]));
    await assert.rejects(collect(input, limit));
    assert.equal(input.reads.length, 1);
  }
});

test("CRC, actual lengths, truncated deflate, junk inside and outside member", async () => {
  const compressed = deflateRawSync("hello");
  for (const spec of [{ crc: 1 }, { method: 8, crc: 1 }, { method: 8, plain: 4 }, { method: 8, plain: 6 },
    { method: 8, body: compressed.subarray(0, -1) }, { method: 8, body: cat(compressed, word(0)) }]) {
    await assert.rejects(collect(archive([spec]), { maxReadChunkBytes: 1 }));
  }
  const bytes = archive([{}]);
  await assert.rejects(collect(bytes.subarray(0, -1)));
  await assert.rejects(collect(cat(bytes, Buffer.of(0))));
});

test("exact integer declared and consumed ratio succeeds, one below fails before payload", async () => {
  // The policy admits integer ratios only: find a payload whose size is an exact multiple of its deflate size.
  let data, packed, ratio;
  for (let n = 64; n <= 4096 && !data; n++) {
    const candidate = "a".repeat(n);
    const length = deflateRawSync(candidate).length;
    if (n % length === 0 && n / length >= 2) [data, packed, ratio] = [candidate, length, n / length];
  }
  assert.ok(data, "no payload with an integer deflate ratio");
  assert.ok(Number.isSafeInteger(ratio));
  const bytes = archive([{ method: 8, data }]);
  assert.deepEqual(await collect(bytes, { maxCompressionRatio: ratio }), [["a", "file", data]]);
  const input = source(bytes);
  await assert.rejects(collect(input, { maxCompressionRatio: ratio - 1 }), { code: "intake/compression-ratio" });
  assert.ok(input.reads.every(([at, n]) => at + n <= 31 || at >= 31 + packed));
  for (const bad of [ratio + 0.5, 0, -1, Infinity, NaN, 2 ** 53]) {
    await assert.rejects(collect(bytes, { maxCompressionRatio: bad }), { code: "intake/limit-invalid" });
  }
  // A stored member is exactly 1:1, the smallest ratio the policy can express.
  assert.deepEqual(await collect(archive([{}]), { maxCompressionRatio: 1 }), [["a", "file", "hello"]]);
  await assert.rejects(collect(bytes, { maxCompressionRatio: 1 }), { code: "intake/compression-ratio" });
});

test("a compressed prefix exceeds the ratio before the first yield despite legal totals", async () => {
  const tail = Buffer.alloc(4096);
  let seed = 42;
  for (let i = 0; i < tail.length; i++) {
    seed = (1664525 * seed + 1013904223) >>> 0;
    tail[i] = seed >>> 24;
  }
  const data = cat(Buffer.alloc(32768), tail);
  const bytes = archive([{ method: 8, data }]);
  assert.ok(bytes.length < 5000 && data.length < deflateRawSync(data).length * 10);
  const input = source(bytes, Infinity, 1024);
  const iter = readZip(input, { ...defaults, maxCompressionRatio: 10, maxReadChunkBytes: 1024 });
  const { value } = await iter.next();
  await assert.rejects(value.openStream().chunks().next(), { code: "intake/compression-ratio" });
  assert.ok(!input.reads.some(([pos]) => pos === 31 + 4096));
  await iter.return();
});

test("single-use stream, cancellation, early break and skipped corrupt member", async () => {
  const bytes = archive([{ method: 8, data: "abcdef".repeat(10000) }]);
  const limits = { ...defaults, maxReadChunkBytes: 64, maxCompressionRatio: 1000 };
  for (const mode of ["break", "cancel", "token"]) {
    const iter = readZip(source(bytes), limits);
    const { value } = await iter.next();
    const token = { isCancelled: false, throwIfCancelled() { if (this.isCancelled) throw Error("stopped"); } };
    const stream = value.openStream(token);
    const chunks = stream.chunks();
    assert.throws(() => value.openStream());
    assert.throws(() => stream.chunks());
    assert.equal((await chunks.next()).value.length, 64);
    if (mode === "break") await chunks.return();
    else {
      if (mode === "cancel") await stream.cancel();
      else token.isCancelled = true;
      await assert.rejects(chunks.next());
    }
    await iter.return();
  }
  const iter = readZip(source(archive([{ crc: 123 }])), defaults);
  await iter.next();
  await assert.rejects(iter.next(), /CRC/);
});

test("ZIP64 positions beyond 4 GiB stay bigint without reading the sparse member", async () => {
  const gap = 2 ** 32 + 17;
  const bytes = archive([{ name: "x", data: "", plain: gap, packed: gap }, { name: "y" }],
    { wide: true, reverse: true });
  const firstHeader = 30 + 1 + 20;
  const central = bytes.indexOf(word(0x02014b50));
  const end = bytes.length - 22 - 20 - 56;
  for (const pos of [central + 46 + 1 + 4 + 16, end + 48, end + 56 + 8]) {
    bytes.writeBigUInt64LE(bytes.readBigUInt64LE(pos) + BigInt(gap), pos);
  }
  const input = {
    sizeBytes: BigInt(bytes.length + gap),
    async read(pos, n) {
      assert.equal(typeof pos, "bigint");
      assert.ok(pos + BigInt(n) <= BigInt(firstHeader) || pos >= BigInt(firstHeader + gap));
      const at = Number(pos) - (pos >= BigInt(firstHeader) ? gap : 0);
      return bytes.subarray(at, at + n);
    },
  };
  const iter = readZip(input, defaults);
  const first = (await iter.next()).value;
  assert.equal(first.path.raw, "y");
  for await (const chunk of first.openStream().chunks()) assert.equal(chunk.toString(), "hello");
  assert.equal((await iter.next()).value.declaredBytes, BigInt(gap));
  await iter.return();
});

test("reject truncated positional reads and changes after the last output chunk", async () => {
  const bytes = archive([{}]);
  const input = source(bytes);
  const read = input.read.bind(input);
  input.read = (pos, n) => pos === 31n ? new Uint8Array() : read(pos, n);
  await assert.rejects(collect(input), /short/);
  const changed = source(bytes);
  const iter = readZip(changed, defaults);
  const chunks = (await iter.next()).value.openStream().chunks();
  await chunks.next();
  changed.sizeBytes++;
  await assert.rejects(chunks.next(), /changed source/);
  await iter.return();
});

test("backpressure bounds reads and a source error reaches a deflate consumer", async () => {
  const data = Buffer.alloc(65536, 7);
  const bytes = archive([{ method: 8, data, body: deflateRawSync(data, { level: 0 }) }]);
  const input = source(bytes);
  const iter = readZip(input, { ...defaults, maxReadChunkBytes: 512 });
  const chunks = (await iter.next()).value.openStream().chunks();
  const before = input.reads.length;
  const length = (await chunks.next()).value.length;
  assert.ok(length > 0 && length <= 512);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(input.reads.length - before <= 4);
  await iter.return();
  await assert.rejects(chunks.next());
  const broken = source(bytes);
  const read = broken.read.bind(broken);
  broken.read = (pos, n) => {
    if (pos === 31n) throw Error("payload unavailable");
    return read(pos, n);
  };
  await assert.rejects(collect(broken), /payload unavailable/);
});

test("preflight huge ZIP64 counts and reject conflicting classic fields before local reads", async () => {
  const bytes = archive([{}], { wide: true });
  const end = bytes.length - 22 - 20 - 56;
  for (const pos of [end + 24, end + 32]) bytes.writeBigUInt64LE(2n ** 60n, pos);
  const input = source(bytes);
  await assert.rejects(collect(input), { code: "intake/too-many-entries" });
  assert.ok(input.reads.every(([at]) => at >= end));
  const conflict = archive([{}], { wide: true });
  conflict.writeUInt16LE(3, conflict.length - 12);
  await assert.rejects(collect(conflict), /conflicting ZIP64/);
});

test("per-member expansion cannot borrow from a preceding stored member", async () => {
  const data = Buffer.alloc(32768);
  const body = cat(deflateRawSync(data), Buffer.alloc(4096));
  const bytes = archive([{ data }, { name: "b", data, method: 8, body }]);
  await assert.rejects(collect(bytes, { maxReadChunkBytes: 512, maxCompressionRatio: 10 }),
    { code: "intake/compression-ratio" });
});

test("names equal after NFC and file/directory clashes are rejected before any payload", async () => {
  for (const [names, code] of [
    [["\u00e9", "e\u0301"], "path-collision"], [["a", "a"], "path-collision"], [["d/", "d/"], "path-collision"],
    [["a", "a/b"], "path-clash"], [["a/b", "a"], "path-clash"], [["a/", "a"], "path-clash"],
  ]) {
    const specs = names.map(name => name.endsWith("/") ? { name, attr: 0x41ed0010, data: "" } : { name });
    const input = source(archive(specs));
    const end = input.reads.length;
    await assert.rejects(collect(input), { code: "intake/" + code }, names.join(" + "));
    const central = Number(input.sizeBytes) - 22 - specs.reduce((n, spec) => n + 46 + Buffer.byteLength(spec.name), 0);
    assert.ok(input.reads.slice(end).every(([at]) => at >= central), "no local header or payload was read");
  }
  assert.equal((await collect(archive([{ name: "d/", attr: 0x41ed0010, data: "" }, { name: "d/a" }, { name: "d/b" }]))).length, 3);
});

test("exact depth and small-file limits, coded structural rejections and uncoded source failures", async () => {
  const bytes = archive([{ name: "a/b/c" }, { name: "big", data: "123456" }]);
  const exact = { maxNestingDepth: 3, smallFileBytes: 5n, maxSmallFiles: 1 };
  assert.equal((await collect(bytes, exact)).length, 2);
  await assert.rejects(collect(bytes, { ...exact, maxNestingDepth: 2 }), { code: "intake/nesting-too-deep" });
  await assert.rejects(collect(bytes, { ...exact, maxSmallFiles: 0 }), { code: "intake/too-many-small-files" });
  await assert.rejects(collect(bytes, { ...exact, smallFileBytes: 6n }), { code: "intake/too-many-small-files" });
  await assert.rejects(collect(archive([{ name: "../x" }])), { code: "intake/path-traversal" });
  await assert.rejects(collect(archive([{ name: "/x" }])), { code: "intake/path-absolute" });
  await assert.rejects(collect(archive([{ attr: 0xa1ff0000 }])), { code: "intake/link-rejected" });
  await assert.rejects(collect(archive([{ attr: 0x60000000 }])), { code: "intake/special-file-rejected" });
  for (const broken of [archive([{ crc: 1 }]), archive([{}]).subarray(0, -1), Buffer.alloc(5), archive([{ method: 12 }])]) {
    await assert.rejects(collect(broken), { code: "intake/path-ambiguous" });
  }
  const packed = deflateRawSync("hello");
  for (const body of [packed.subarray(0, -1), cat(packed, word(0)), Buffer.alloc(packed.length, 0xff)]) {
    await assert.rejects(collect(archive([{ method: 8, body }])), { code: "intake/path-ambiguous" });
  }
  const changed = source(archive([{}]));
  const iter = readZip(changed, defaults);
  const chunks = (await iter.next()).value.openStream().chunks();
  await chunks.next();
  changed.sizeBytes++;
  await assert.rejects(chunks.next(), e => /changed/.test(e.message) && e.code === undefined);
  await iter.return();
});
