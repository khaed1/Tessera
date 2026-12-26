import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { DEFAULT_INTAKE_LIMITS as DEFAULTS, IntakeError } from "../dist/intake/policy.js";
import { validateEntryPath } from "../dist/intake/paths.js";
import { createBoundedHash } from "../dist/verify/sha256.js";
import { createSafetensorsScanner, SafetensorsError, scanSafetensors } from "../dist/intake/safetensors.js";

const path = validateEntryPath(DEFAULTS, "weights.safetensors");
const descriptor = (dtype = "U8", shape = [4], offsets = [0, 4]) => ({ dtype, shape, data_offsets: offsets });
const prefix = (length) => {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(length));
  return bytes;
};
function file(header, data = Buffer.alloc(0)) {
  const bytes = Buffer.isBuffer(header) ? header : Buffer.from(typeof header === "string" ? header : JSON.stringify(header));
  return Buffer.concat([prefix(bytes.length), bytes, data]);
}
function member(bytes, overrides = {}) {
  return { path, kind: "file", declaredBytes: BigInt(bytes.length), ...overrides };
}
function scan(bytes, limits = DEFAULTS, chunks = [bytes], overrides = {}, token) {
  const scanner = createSafetensorsScanner(member(bytes, overrides), limits, token);
  for (const chunk of chunks) scanner.push(chunk);
  return scanner.finish();
}
function feedBounded(bytes, limits = DEFAULTS) {
  const scanner = createSafetensorsScanner(member(bytes), limits);
  for (let offset = 0; offset < bytes.length; offset += limits.maxReadChunkBytes) {
    scanner.push(bytes.subarray(offset, offset + limits.maxReadChunkBytes));
  }
  return scanner.finish();
}
function code(expected) {
  return (error) => {
    assert.ok(error instanceof SafetensorsError || error instanceof IntakeError);
    assert.equal(error.code, expected);
    return true;
  };
}

test("factory never opens a stream; entries have exact file-relative offsets and factual bounded findings", () => {
  const header = {
    later: descriptor("F32", [2], [4, 12]),
    __metadata__: { description: "private metadata", format: "pt" },
    first: descriptor("U8", [4], [0, 4]),
  };
  const bytes = file(header, Buffer.alloc(12));
  const result = scan(bytes, DEFAULTS, [bytes], { openStream() { assert.fail("factory opened a stream"); } });
  const start = 8n + BigInt(Buffer.byteLength(JSON.stringify(header)));
  assert.equal(result.format, "safetensors");
  assert.equal(result.headerBytes, start - 8n);
  assert.deepEqual(result.entries, [
    { name: "later", dtype: "F32", shape: [2n], offsetBytes: start + 4n, lengthBytes: 8n },
    { name: "first", dtype: "U8", shape: [4n], offsetBytes: start, lengthBytes: 4n },
  ]);
  assert.equal(result.findings.length, 2);
  assert.match(result.findings[1].detail, /2 string metadata entries/);
  assert.ok(!JSON.stringify(result.findings).includes("private metadata"));
  assert.ok(result.findings.every((finding) => finding.detail.length < 128));
});

test("split prefixes, every split position, byte chunks and nonzero-offset views give identical results", () => {
  const bytes = file({ "\u00e9\ud83d\ude80": descriptor("U16", [2], [0, 4]), __metadata__: { k: "\u20ac" } }, Buffer.alloc(4));
  const expected = scan(bytes);
  for (let split = 0; split <= bytes.length; split += 1) {
    assert.deepEqual(scan(bytes, DEFAULTS, [bytes.subarray(0, split), bytes.subarray(split)]), expected);
  }
  assert.deepEqual(scan(bytes, DEFAULTS, [...bytes].map((byte) => Uint8Array.of(byte))), expected);
  const framed = Buffer.concat([Buffer.from("junk"), bytes, Buffer.from("junk")]);
  assert.deepEqual(scan(bytes, DEFAULTS, [framed.subarray(4, 4 + bytes.length)]), expected);
});

test("shared incremental hash and scanner consume the same mutable chunks in one pass", () => {
  const bytes = file({ x: descriptor() }, Buffer.from([0xff, 0x7b, 0xc0, 0x00]));
  const scanner = createSafetensorsScanner(member(bytes), DEFAULTS);
  const hash = createBoundedHash(bytes.length);
  const reusable = Buffer.alloc(7);
  for (let offset = 0; offset < bytes.length; offset += reusable.length) {
    const take = Math.min(reusable.length, bytes.length - offset);
    bytes.copy(reusable, 0, offset, offset + take);
    const view = reusable.subarray(0, take);
    assert.equal(hash.update(view), true);
    scanner.push(view);
    reusable.fill(0xa5);
  }
  assert.equal(hash.finish(), createHash("sha256").update(bytes).digest("hex"));
  assert.equal(scanner.finish().entries[0].lengthBytes, 4n);
});

test("the default 1 TiB file boundary streams through a reused 1 MiB buffer", () => {
  const declaredBytes = DEFAULTS.maxFileBytes;
  let payload = declaredBytes;
  let header;
  // The header's decimal payload size stabilizes after its length is known.
  while (true) {
    header = Buffer.from(JSON.stringify({ x: descriptor("U8", [Number(payload)], [0, Number(payload)]) }));
    const next = declaredBytes - 8n - BigInt(header.length);
    if (next === payload) break;
    payload = next;
  }
  const scanner = createSafetensorsScanner({ path, kind: "file", declaredBytes }, DEFAULTS);
  scanner.push(Buffer.concat([prefix(header.length), header]));
  const reused = Buffer.alloc(DEFAULTS.maxReadChunkBytes);
  let remaining = payload;
  while (remaining > 0n) {
    const take = remaining < BigInt(reused.length) ? Number(remaining) : reused.length;
    scanner.push(take === reused.length ? reused : reused.subarray(0, take));
    remaining -= BigInt(take);
  }
  assert.equal(scanner.finish().entries[0].lengthBytes, payload);
});

test("empty file data, metadata-only headers and empty metadata are valid", () => {
  for (const header of [{}, { __metadata__: {} }, { __metadata__: { description: "empty" } }]) {
    assert.deepEqual(scan(file(header)).entries, []);
  }
  assert.deepEqual(scan(file("{} \n\r\t")).entries, []);
});

const widths = [
  ["BOOL", 1], ["I8", 1], ["U8", 1], ["F8_E4M3", 1], ["F8_E5M2", 1],
  ["I16", 2], ["U16", 2], ["F16", 2], ["BF16", 2],
  ["I32", 4], ["U32", 4], ["F32", 4], ["I64", 8], ["U64", 8], ["F64", 8],
];
for (const [dtype, width] of widths) {
  test(`supported dtype ${dtype}: scalar, matrix and zero elements use ${width}-byte width`, () => {
    for (const [shape, count] of [[[], 1], [[2, 3], 6], [[4, 0, 3], 0]]) {
      const bytes = file({ x: descriptor(dtype, shape, [0, count * width]) }, Buffer.alloc(count * width));
      const entry = scan(bytes).entries[0];
      assert.deepEqual(entry.shape, shape.map(BigInt));
      assert.equal(entry.lengthBytes, BigInt(count * width));
    }
  });
}

test("multiple empty tensors at boundaries are valid regardless of header order", () => {
  const bytes = file({
    tail: descriptor("F64", [0], [4, 4]),
    body: descriptor(),
    zero: descriptor("I8", [0], [0, 0]),
    another: descriptor("BOOL", [0], [0, 0]),
  }, Buffer.alloc(4));
  assert.deepEqual(scan(bytes).entries.map((entry) => entry.lengthBytes), [0n, 4n, 0n, 0n]);
});

test("u64 integers above Number.MAX_SAFE_INTEGER are exact, including zero-element shapes", () => {
  const bytes = file('{"x":{"dtype":"F64","shape":[9007199254740993,18446744073709551615,0],"data_offsets":[0,0]}}');
  assert.deepEqual(scan(bytes).entries[0].shape, [9007199254740993n, 18446744073709551615n, 0n]);
});

test("policy header cap is inclusive; cap + 1 is rejected before reading header bytes", () => {
  const limits = { ...DEFAULTS, maxParsedHeaderBytes: 1024n };
  const bytes = file("{}" + " ".repeat(1022));
  assert.equal(scan(bytes, limits).headerBytes, 1024n);
  const scanner = createSafetensorsScanner(member(bytes, { declaredBytes: 1033n }), limits);
  assert.throws(() => scanner.push(prefix(1025)), code("intake/header-too-large"));
});

test("hard 64 MiB ceiling cannot be raised by policy, and huge u64 declarations fail before allocation", () => {
  const limits = { ...DEFAULTS, maxParsedHeaderBytes: 1024n ** 4n };
  for (const length of [64n * 1024n * 1024n + 1n, 1024n ** 4n, (1n << 64n) - 1n]) {
    const scanner = createSafetensorsScanner({ path, kind: "file", declaredBytes: DEFAULTS.maxFileBytes }, limits);
    assert.throws(() => scanner.push(prefix(length)), code("intake/header-too-large"));
  }
});

test("declared member and header bounds are checked without opening a stream", () => {
  const noStream = { openStream() { assert.fail("unexpected open"); } };
  for (const size of [-1n, 0n, 7n, DEFAULTS.maxFileBytes + 1n]) {
    assert.throws(() => createSafetensorsScanner({ path, kind: "file", declaredBytes: size, ...noStream }, DEFAULTS));
  }
  for (const length of [0n, 1n, 3n, 64n * 1024n * 1024n]) {
    const scanner = createSafetensorsScanner({ path, kind: "file", declaredBytes: 10n, ...noStream }, DEFAULTS);
    assert.throws(() => scanner.push(prefix(length)), code("invalid-header"));
  }
  assert.deepEqual(scan(file("{}"), { ...DEFAULTS, maxFileBytes: 10n }).entries, []);
  assert.throws(() => scan(file("{} "), { ...DEFAULTS, maxFileBytes: 10n }), code("intake/entry-too-large"));
});

const malformed = [
  ["nonobject", "[]"], ["leading whitespace", " {}"], ["BOM", "\ufeff{}"],
  ["trailing token", "{}{}"], ["trailing comma", '{"x":{},}'], ["comment", "{/*comment*/}"],
  ["duplicate tensor", '{"x":{"dtype":"U8","shape":[0],"data_offsets":[0,0]},"x":{}}'],
  ["escaped duplicate", '{"__metadata__":{"a":"1","\\u0061":"2"}}'],
  ["duplicate descriptor", '{"x":{"dtype":"U8","dtype":"U8","shape":[0],"data_offsets":[0,0]}}'],
  ["duplicate metadata", '{"__metadata__":{},"__metadata__":{}}'],
  ["numeric metadata", '{"__metadata__":{"x":9007199254740993}}'],
  ["nested metadata", '{"__metadata__":{"x":{"k":"v"}}}'],
  ["metadata array", '{"__metadata__":[]}'], ["null descriptor", '{"x":null}'],
  ["missing dtype", '{"x":{"shape":[0],"data_offsets":[0,0]}}'],
  ["unknown property", '{"x":{"dtype":"U8","shape":[0],"data_offsets":[0,0],"extra":1}}'],
  ["nonstring dtype", '{"x":{"dtype":1,"shape":[0],"data_offsets":[0,0]}}'],
  ["unpaired high surrogate", '{"__metadata__":{"k":"\\ud800"}}'],
  ["unpaired low surrogate", '{"__metadata__":{"k":"\\udc00"}}'],
  ["bad escape", '{"__metadata__":{"k":"\\x41"}}'],
  ["bad unicode hex", '{"__metadata__":{"k":"\\uZZZZ"}}'],
  ["unescaped control", '{"__metadata__":{"k":"\n"}}'],
  ["unterminated string", '{"__metadata__":{"k":"value'],
  ["deep recursive value", '{"__metadata__":{"k":' + "[".repeat(1000) + "0" + "]".repeat(1000) + "}}"],
];
for (const [name, header] of malformed) {
  test(`strict header rejection: ${name}`, () => {
    const bytes = file(header);
    assert.throws(() => scan(bytes), code("invalid-header"));
    assert.throws(() => scan(bytes, DEFAULTS, [...bytes].map((byte) => Uint8Array.of(byte))), code("invalid-header"));
  });
}

test("invalid UTF-8 is rejected without replacement, even across chunk boundaries", () => {
  for (const bad of [[0xc0, 0xaf], [0xed, 0xa0, 0x80], [0xf4, 0x90, 0x80, 0x80], [0x80], [0xe2, 0x82]]) {
    const header = Buffer.concat([Buffer.from('{"__metadata__":{"k":"'), Buffer.from(bad), Buffer.from('"}}')]);
    const bytes = file(header);
    assert.throws(() => scan(bytes, DEFAULTS, [...bytes].map((byte) => Uint8Array.of(byte))), code("invalid-header"));
  }
  assert.equal(scan(file({ __metadata__: { k: "\ufffd\ud83d\ude80" } })).findings.length, 2);
});

test("prototype-like names are data and escaped valid names decode exactly", () => {
  const bytes = file('{"__proto__":{"dtype":"U8","shape":[0],"data_offsets":[0,0]},"__metadata__":{"__proto__":"x","constructor":"y","k":"\\ud83d\\ude80"}}');
  assert.equal(scan(bytes).entries[0].name, "__proto__");
  assert.equal({}.polluted, undefined);
});

for (const literal of ["-1", "-0", "0.0", "1e0", "01", "true", "null", "18446744073709551616", "9".repeat(10000)]) {
  test(`malicious shape integer ${literal.slice(0, 24)}`, () => {
    assert.throws(() => scan(file(`{"x":{"dtype":"U8","shape":[${literal},0],"data_offsets":[0,0]}}`)), code("invalid-header"));
  });
}

test("shape multiplication and width multiplication are checked against u64 before computing", () => {
  for (const [dtype, shape] of [["U8", "18446744073709551615,2"], ["F64", "2305843009213693952"]]) {
    assert.throws(() => scan(file(`{"x":{"dtype":"${dtype}","shape":[${shape}],"data_offsets":[0,0]}}`)), code("invalid-header"));
  }
});

const badDescriptors = [
  ["unknown dtype", { x: descriptor("F4", [0], [0, 0]) }, 0],
  ["dtype case", { x: descriptor("u8", [0], [0, 0]) }, 0],
  ["shape length mismatch", { x: descriptor("F32", [4], [0, 4]) }, 4],
  ["scalar length mismatch", { x: descriptor("U8", [], [0, 0]) }, 0],
  ["reverse range", { x: descriptor("U8", [0], [2, 1]) }, 2],
  ["out of bounds", { x: descriptor("U8", [4], [0, 4]) }, 3],
  ["initial gap", { x: descriptor("U8", [1], [1, 2]) }, 2],
  ["internal gap", { x: descriptor("U8", [1], [0, 1]), y: descriptor("U8", [1], [2, 3]) }, 3],
  ["overlap", { x: descriptor(), y: descriptor("U8", [1], [3, 4]) }, 4],
  ["unclaimed trailing data", { x: descriptor() }, 5],
  ["no entries for data", {}, 1],
  ["empty range off the data boundary", { x: descriptor(), z: descriptor("U8", [0], [1, 1]) }, 4],
];
for (const [name, header, size] of badDescriptors) {
  test(`bad tensor ranges: ${name}`, () => assert.throws(() => scan(file(header, Buffer.alloc(size))), code("invalid-header")));
}
for (const offsets of ["[-1,0]", "[0.0,0]", "[0,0,0]", "[0]", "[]", "[0,18446744073709551616]"]) {
  test(`bad offset grammar: ${offsets}`, () => {
    assert.throws(() => scan(file(`{"x":{"dtype":"U8","shape":[0],"data_offsets":${offsets}}}`)), code("invalid-header"));
  });
}

test("every truncated prefix/header fails deterministically; truncated or growing payload never succeeds", () => {
  const bytes = file({ x: descriptor() }, Buffer.alloc(4));
  for (let stop = 0; stop < bytes.length; stop += 1) {
    const scanner = createSafetensorsScanner(member(bytes), DEFAULTS);
    scanner.push(bytes.subarray(0, stop));
    assert.throws(() => scanner.finish(), code("truncated"));
    assert.throws(() => scanner.finish(), code("finalized"));
  }
  const scanner = createSafetensorsScanner(member(bytes), DEFAULTS);
  scanner.push(bytes);
  assert.throws(() => scanner.push(Uint8Array.of(1)), code("size-mismatch"));
  assert.throws(() => scanner.finish(), code("finalized"));
});

test("chunk cap is inclusive, empty pushes work, and invalid chunks close the scanner", () => {
  const bytes = file("{}");
  const limits = { ...DEFAULTS, maxReadChunkBytes: 10 };
  assert.deepEqual(scan(bytes, limits, [new Uint8Array(0), bytes, new Uint8Array(0)]).entries, []);
  for (const chunk of [Buffer.alloc(11), "not bytes", new Uint16Array(2)]) {
    const scanner = createSafetensorsScanner(member(bytes), limits);
    assert.throws(() => scanner.push(chunk), code("invalid-chunk"));
    assert.throws(() => scanner.push(new Uint8Array(0)), code("finalized"));
  }
  const scanner = createSafetensorsScanner(member(bytes), DEFAULTS);
  scanner.push(bytes);
  scanner.finish();
  assert.throws(() => scanner.finish(), code("finalized"));
  assert.throws(() => scanner.push(new Uint8Array(0)), code("finalized"));
});

test("shadowed typed-array lengths cannot hide a chunk overrun or bypass the chunk cap", () => {
  const bytes = file("{}");
  const extra = new Uint8Array(1);
  Object.defineProperties(extra, { byteLength: { value: 0 }, length: { value: 0 } });
  const scanner = createSafetensorsScanner(member(bytes), DEFAULTS);
  scanner.push(bytes);
  assert.throws(() => scanner.push(extra), code("size-mismatch"));
  const oversized = new Uint8Array(11);
  Object.defineProperty(oversized, "byteLength", { value: 0 });
  const capped = createSafetensorsScanner(member(bytes), { ...DEFAULTS, maxReadChunkBytes: 10 });
  assert.throws(() => capped.push(oversized), code("invalid-chunk"));
});

test("rank, aggregate dimensions and property caps accept their boundaries and reject cap + 1", () => {
  assert.equal(scan(file({ x: descriptor("U8", Array(32).fill(0), [0, 0]) })).entries[0].shape.length, 32);
  assert.throws(() => scan(file({ x: descriptor("U8", Array(33).fill(0), [0, 0]) })), code("parser-limit"));
  const tensors = Object.fromEntries(Array.from({ length: 8192 }, (_, i) => [`t${i}`, descriptor("U8", Array(32).fill(0), [0, 0])]));
  assert.equal(feedBounded(file(tensors)).entries.length, 8192);
  tensors.extra = descriptor("U8", [0], [0, 0]);
  assert.throws(() => feedBounded(file(tensors)), code("parser-limit"));
  const metadata = Object.fromEntries(Array.from({ length: 9_999 }, (_, i) => [`k${i}`, ""]));
  assert.deepEqual(feedBounded(file({ __metadata__: metadata })).entries, []);
  metadata.extra = "";
  assert.throws(() => feedBounded(file({ __metadata__: metadata })), code("parser-limit"));
  const lower = { ...DEFAULTS, maxEntries: 1 };
  assert.equal(scan(file({ x: descriptor("U8", [0], [0, 0]) }), lower).entries.length, 1);
  assert.throws(() => scan(file({ __metadata__: { x: "" } }), lower), code("parser-limit"));
});

test("10,000 scalar entries (the policy's maxEntries) are bounded and accepted; the next tensor is rejected", () => {
  assert.equal(DEFAULTS.maxEntries, 10_000);
  const tensors = Object.fromEntries(Array.from({ length: 10_000 }, (_, i) => [`t${i}`, descriptor("U8", [], [i, i + 1])]));
  assert.equal(feedBounded(file(tensors, Buffer.alloc(10_000))).entries.length, 10_000);
  tensors.extra = descriptor("U8", [0], [10_000, 10_000]);
  assert.throws(() => feedBounded(file(tensors, Buffer.alloc(10_000))), code("parser-limit"));
  // The property cap follows a lower configured maxEntries and never exceeds the policy ceiling.
  const lower = { ...DEFAULTS, maxEntries: 100 };
  const few = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`t${i}`, descriptor("U8", [], [i, i + 1])]));
  assert.equal(feedBounded(file(few, Buffer.alloc(100)), lower).entries.length, 100);
  few.extra = descriptor("U8", [0], [100, 100]);
  assert.throws(() => feedBounded(file(few, Buffer.alloc(100)), lower), code("parser-limit"));
});

test("encoded string and aggregate decoded text budgets have inclusive boundaries", () => {
  assert.ok(scan(file({ __metadata__: { k: "a".repeat(65_534) } })));
  assert.throws(() => scan(file({ __metadata__: { k: "a".repeat(65_535) } })), code("parser-limit"));
  const metadata = {};
  let remaining = 4 * 1024 * 1024 - "__metadata__".length;
  let last;
  for (let i = 0; remaining > 0; i += 1) {
    last = `k${i}`;
    remaining -= last.length;
    const take = Math.min(65_534, remaining);
    metadata[last] = "a".repeat(take);
    remaining -= take;
  }
  assert.ok(feedBounded(file({ __metadata__: metadata })));
  metadata[last] += "a";
  assert.throws(() => feedBounded(file({ __metadata__: metadata })), code("parser-limit"));
});

test("cancellation is checked before allocation, during JSON work, after header and at finish", () => {
  const cancelled = new Error("cancelled");
  const immediate = { isCancelled: true, throwIfCancelled() { throw cancelled; } };
  assert.throws(() => createSafetensorsScanner(member(file("{}")), DEFAULTS, immediate), (e) => e === cancelled);
  let checks = 0;
  const duringParse = { isCancelled: false, throwIfCancelled() { if (++checks === 8) throw cancelled; } };
  assert.throws(() => scan(file("{}" + " ".repeat(40_000)), DEFAULTS, undefined, {}, duringParse), (e) => e === cancelled);
  assert.equal(checks, 8);
  let cancel = false;
  const token = { get isCancelled() { return cancel; }, throwIfCancelled() { if (cancel) throw cancelled; } };
  const bytes = file({ x: descriptor() }, Buffer.alloc(4));
  const scanner = createSafetensorsScanner(member(bytes), DEFAULTS, token);
  scanner.push(bytes.subarray(0, bytes.length - 4));
  cancel = true;
  assert.throws(() => scanner.push(bytes.subarray(bytes.length - 4)), (e) => e === cancelled);
  cancel = false;
  const atFinish = createSafetensorsScanner(member(bytes), DEFAULTS, token);
  atFinish.push(bytes);
  cancel = true;
  assert.throws(() => atFinish.finish(), (e) => e === cancelled);
});

function streamed(bytes, options = {}) {
  let opens = 0;
  let cancels = 0;
  let forwardedToken;
  let cleanupReason;
  const value = member(bytes, {
    openStream(token) {
      opens += 1;
      forwardedToken = token;
      return {
        async *chunks() {
          for (let offset = 0; offset < bytes.length; offset += 3) yield bytes.subarray(offset, offset + 3);
          if (options.readError) throw options.readError;
        },
        async cancel(reason) {
          cancels += 1;
          cleanupReason = reason;
          if (options.cleanupError) throw options.cleanupError;
        },
      };
    },
  });
  return { value, state: () => ({ opens, cancels, forwardedToken, cleanupReason }) };
}

test("standalone adapter opens once, streams once, forwards cancellation and always cleans up", async () => {
  const bytes = file({ x: descriptor() }, Buffer.alloc(4));
  const fixture = streamed(bytes);
  const token = { isCancelled: false, throwIfCancelled() {} };
  assert.deepEqual(await scanSafetensors(fixture.value, DEFAULTS, token), scan(bytes));
  assert.deepEqual(fixture.state(), { opens: 1, cancels: 1, forwardedToken: token, cleanupReason: undefined });
  const bad = streamed(file("[]"));
  await assert.rejects(scanSafetensors(bad.value, DEFAULTS), code("invalid-header"));
  assert.equal(bad.state().cancels, 1);
  const readError = new Error("read failed");
  const failed = streamed(bytes, { readError, cleanupError: new Error("cleanup failed") });
  await assert.rejects(scanSafetensors(failed.value, DEFAULTS), (e) => e === readError);
  assert.equal(failed.state().cleanupReason, readError);
  const cleanupError = new Error("cleanup failed");
  const cleanup = streamed(bytes, { cleanupError });
  await assert.rejects(scanSafetensors(cleanup.value, DEFAULTS), (e) => e === cleanupError);
});

test("standalone rejects missing streams, wrong member kinds and invalid limits before open", async () => {
  const bytes = file("{}");
  await assert.rejects(scanSafetensors(member(bytes), DEFAULTS), code("invalid-member"));
  for (const [kind, expected] of [["directory", "invalid-member"], ["link", "intake/link-rejected"], ["special", "intake/special-file-rejected"]]) {
    await assert.rejects(scanSafetensors(member(bytes, { kind, openStream() { assert.fail("opened"); } }), DEFAULTS), code(expected));
  }
  await assert.rejects(scanSafetensors(member(bytes), { ...DEFAULTS, maxReadChunkBytes: 0 }), code("intake/limit-invalid"));
});

test("standalone cleans up after cancellation during the stream", async () => {
  const bytes = file({ x: descriptor() }, Buffer.alloc(4));
  const cancelled = new Error("cancelled during streaming");
  let cancel = false;
  let cleanupReason;
  const token = { get isCancelled() { return cancel; }, throwIfCancelled() { if (cancel) throw cancelled; } };
  const value = member(bytes, { openStream() {
    return {
      async *chunks() {
        yield bytes.subarray(0, 8);
        cancel = true;
        yield bytes.subarray(8);
      },
      async cancel(reason) { cleanupReason = reason; },
    };
  } });
  await assert.rejects(scanSafetensors(value, DEFAULTS, token), (error) => error === cancelled);
  assert.equal(cleanupReason, cancelled);
});

test("64 MiB headers and sparse 16 MiB/1 GiB payloads fit a 256 MiB heap with flat retained memory", async (t) => {
  const scratch = new URL("./scratch/", import.meta.url);
  await mkdir(scratch, { recursive: true });
  const directory = await mkdtemp(new URL("safetensors-memory-", scratch));
  try {
    const program = `
      import assert from 'node:assert/strict';
      import { open } from 'node:fs/promises';
      import { createReadStream } from 'node:fs';
      import { scanSafetensors, createSafetensorsScanner } from ${JSON.stringify(new URL("../dist/intake/safetensors.js", import.meta.url).href)};
      import { DEFAULT_INTAKE_LIMITS as limits } from ${JSON.stringify(new URL("../dist/intake/policy.js", import.meta.url).href)};
      const path = { raw: 'weights.safetensors', normalized: 'weights.safetensors', segments: ['weights.safetensors'], depth: 1 };
      const measurements = [];
      for (const size of [16 * 1024 * 1024, 1024 * 1024 * 1024]) {
        const header = Buffer.from(JSON.stringify({ x: { dtype: 'U8', shape: [size], data_offsets: [0, size] } }));
        const prefix = Buffer.alloc(8); prefix.writeBigUInt64LE(BigInt(header.length));
        const name = process.argv[1] + '/sparse-' + size;
        const handle = await open(name, 'w');
        try { await handle.write(Buffer.concat([prefix, header])); await handle.truncate(8 + header.length + size); }
        finally { await handle.close(); }
        global.gc();
        const baseline = process.memoryUsage();
        let heapDelta = 0, bufferDelta = 0, chunks = 0, opens = 0;
        const result = await scanSafetensors({ path, kind: 'file', declaredBytes: BigInt(8 + header.length + size), openStream() {
          opens++;
          const stream = createReadStream(name, { highWaterMark: limits.maxReadChunkBytes });
          return { async *chunks() {
            for await (const chunk of stream) {
              yield chunk;
              chunks++;
              if (chunks % 8 === 0) global.gc();
              const now = process.memoryUsage();
              heapDelta = Math.max(heapDelta, now.heapUsed - baseline.heapUsed);
              bufferDelta = Math.max(bufferDelta, now.arrayBuffers - baseline.arrayBuffers);
            }
          }, async cancel() { stream.destroy(); } };
        } }, limits);
        assert.equal(opens, 1);
        assert.equal(result.entries[0].lengthBytes, BigInt(size));
        assert.ok(heapDelta < 32 * 1024 * 1024, 'heap delta ' + heapDelta);
        assert.ok(bufferDelta < 32 * 1024 * 1024, 'buffer delta ' + bufferDelta);
        measurements.push({ size, heapDelta, bufferDelta, chunks });
      }
      assert.ok(measurements[1].heapDelta - measurements[0].heapDelta < 8 * 1024 * 1024);
      assert.ok(measurements[1].bufferDelta - measurements[0].bufferDelta < 8 * 1024 * 1024);
      // Run the header-cap case after the measurements: delayed reclamation
      // of its 64 MiB ArrayBuffer must not distort either sparse baseline.
      const cap = 64 * 1024 * 1024;
      const headerScanner = createSafetensorsScanner({ path, kind: 'file', declaredBytes: 8n + BigInt(cap) }, limits);
      const p = Buffer.alloc(8); p.writeBigUInt64LE(BigInt(cap)); headerScanner.push(p);
      const padding = Buffer.alloc(limits.maxReadChunkBytes, 32); padding[0] = 123; padding[1] = 125;
      headerScanner.push(padding); padding.fill(32);
      for (let i = padding.length; i < cap; i += padding.length) headerScanner.push(padding);
      assert.equal(headerScanner.finish().headerBytes, BigInt(cap));
      console.log(JSON.stringify(measurements));
    `;
    const child = spawnSync(process.execPath, ["--expose-gc", "--max-old-space-size=256", "--input-type=module", "-e", program, directory], {
      encoding: "utf8", timeout: 60_000, maxBuffer: 1024 * 1024,
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr + child.stdout);
    t.diagnostic(child.stdout.trim());
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
