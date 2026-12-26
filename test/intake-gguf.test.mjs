import assert from "node:assert/strict";
import { test } from "node:test";
import { createGgufScanner, scanGguf } from "../dist/intake/gguf.js";
import { DEFAULT_INTAKE_LIMITS } from "../dist/intake/policy.js";

const u32 = (value) => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(value);
  return bytes;
};
const u64 = (value) => {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(value));
  return bytes;
};
const string = (value) => {
  const bytes = Buffer.from(value, "utf8");
  return Buffer.concat([u64(bytes.length), bytes]);
};

function metadata(entry) {
  if (entry.type === "u32") return Buffer.concat([string(entry.key), u32(4), u32(entry.value)]);
  if (entry.type === "bool") return Buffer.concat([string(entry.key), u32(7), Buffer.from([entry.value ? 1 : 0])]);
  if (entry.type === "string") return Buffer.concat([string(entry.key), u32(8), string(entry.value)]);
  throw new Error("unsupported test metadata");
}

function tensor(entry) {
  return Buffer.concat([
    string(entry.name), u32(entry.shape.length), ...entry.shape.map(u64), u32(entry.type ?? 0), u64(entry.offset ?? 0),
  ]);
}

function gguf({ metadataEntries = [{ key: "general.alignment", type: "u32", value: 32 }], tensors = [{ name: "weight", shape: [32], type: 0, offset: 0 }], version = 3 } = {}) {
  const header = Buffer.concat([
    Buffer.from("GGUF", "ascii"), u32(version), u64(tensors.length), u64(metadataEntries.length),
    ...metadataEntries.map(metadata), ...tensors.map(tensor),
  ]);
  const alignment = metadataEntries.find((entry) => entry.key === "general.alignment")?.value ?? 32;
  const padding = (alignment - (header.length % alignment)) % alignment;
  const payloadEnd = tensors.reduce((end, entry) => {
    const sizes = { 0: [1, 4], 1: [1, 2], 2: [32, 18] };
    const [block, bytes] = sizes[entry.type ?? 0] ?? [1, 4];
    const elements = entry.shape.reduce((total, dimension) => total * dimension, 1);
    return Math.max(end, (entry.offset ?? 0) + (elements / block) * bytes);
  }, 0);
  return Buffer.concat([header, Buffer.alloc(padding), Buffer.alloc(payloadEnd)]);
}

function member(bytes, chunks = [bytes]) {
  let opens = 0;
  let cancelled = 0;
  return {
    member: {
      path: { raw: "model.gguf", normalized: "model.gguf", segments: ["model.gguf"], depth: 1 },
      kind: "file",
      declaredBytes: BigInt(bytes.length),
      openStream() {
        opens += 1;
        return {
          async *chunks() { yield* chunks; },
          async cancel() { cancelled += 1; },
        };
      },
    },
    counts: () => ({ opens, cancelled }),
  };
}

function scanFed(input, limits = DEFAULT_INTAKE_LIMITS) {
  const target = member(input);
  const scanner = createGgufScanner(target.member, limits);
  for (const byte of input) scanner.push(Uint8Array.of(byte));
  return scanner.finish();
}

test("GGUF v2/v3 scanner accepts an aligned F32 tensor over one-byte chunks", () => {
  for (const version of [2, 3]) {
    const input = gguf({ version });
    const result = scanFed(input);
    assert.equal(result.format, "gguf");
    assert.equal(result.entries.length, 1);
    assert.equal(result.entries[0].name, "weight");
    assert.equal(result.entries[0].dtype, "F32");
    assert.deepEqual(result.entries[0].shape, [32n]);
    assert.equal(result.entries[0].lengthBytes, 128n);
    assert.equal(result.entries[0].offsetBytes, result.headerBytes);
    assert.equal(result.headerBytes % 32n, 0n);
  }
});

test("standalone adapter opens once; factory never opens and ignores payload after header", async () => {
  const input = gguf();
  const split = [input.subarray(0, 7), input.subarray(7, 40), input.subarray(40)];
  const target = member(input, split);
  const scanner = createGgufScanner(target.member, DEFAULT_INTAKE_LIMITS);
  assert.equal(target.counts().opens, 0);
  scanner.push(input);
  assert.equal(scanner.finish().entries.length, 1);
  assert.equal(target.counts().opens, 0);
  const result = await scanGguf(target.member, DEFAULT_INTAKE_LIMITS);
  assert.equal(result.entries.length, 1);
  assert.deepEqual(target.counts(), { opens: 1, cancelled: 0 });
});

test("header byte cap accepts equality and rejects the first byte beyond it", () => {
  const input = gguf();
  const exact = scanFed(input);
  const atCap = { ...DEFAULT_INTAKE_LIMITS, maxParsedHeaderBytes: exact.headerBytes };
  assert.equal(scanFed(input, atCap).headerBytes, exact.headerBytes);
  const belowCap = { ...DEFAULT_INTAKE_LIMITS, maxParsedHeaderBytes: exact.headerBytes - 1n };
  assert.throws(() => scanFed(input, belowCap), /header/);
});

test("rejects malformed or truncated magic/version/header deterministically", () => {
  const valid = gguf();
  const badMagic = Buffer.from(valid);
  badMagic[0] = 0x46; // Big-endian/reversed magic must not be accepted.
  assert.throws(() => scanFed(badMagic), /magic|byte order/);
  assert.throws(() => scanFed(gguf({ version: 1 })), /versions/);
  // The missing payload byte is detected from the descriptor range without
  // reading payload bytes into the scanner.
  assert.throws(() => scanFed(valid.subarray(0, -1)), /outside/);
  const hugeCounts = Buffer.concat([Buffer.from("GGUF"), u32(3), u64(0), u64(0xffff_ffff_ffff_ffffn)]);
  assert.throws(() => scanFed(hugeCounts), /too many metadata|count/);
});

test("rejects duplicate metadata/tensor names, invalid alignment, and unsupported nested arrays", () => {
  assert.throws(() => scanFed(gguf({ metadataEntries: [
    { key: "same", type: "bool", value: true }, { key: "same", type: "bool", value: false },
  ] })), /duplicated/);
  assert.throws(() => scanFed(gguf({ tensors: [
    { name: "same", shape: [32], type: 0, offset: 0 }, { name: "same", shape: [32], type: 0, offset: 128 },
  ] })), /duplicated/);
  assert.throws(() => scanFed(gguf({ metadataEntries: [{ key: "general.alignment", type: "u32", value: 3 }] })), /alignment/);
  const nested = Buffer.concat([Buffer.from("GGUF"), u32(3), u64(0), u64(1), string("x"), u32(9), u32(9), u64(1)]);
  assert.throws(() => scanFed(nested), /array/);
});

test("rejects hostile dimensions, block mismatches, misaligned/out-of-bounds and overlapping ranges", () => {
  const huge = Buffer.concat([
    Buffer.from("GGUF"), u32(3), u64(1), u64(0), string("huge"), u32(1),
    u64(0xffff_ffff_ffff_ffffn), u32(0), u64(0),
  ]);
  assert.throws(() => scanFed(huge), /header|outside/);
  assert.throws(() => scanFed(gguf({ tensors: [{ name: "q", shape: [1], type: 2, offset: 0 }] })), /complete ggml blocks/);
  assert.throws(() => scanFed(gguf({ tensors: [{ name: "bad", shape: [32], type: 0, offset: 1 }] })), /aligned/);
  assert.throws(() => scanFed(gguf({ tensors: [
    { name: "a", shape: [32], type: 0, offset: 0 }, { name: "b", shape: [32], type: 0, offset: 0 },
  ] })), /overlap/);
});

test("cancellation is checked by the chunk-fed scanner", () => {
  const target = member(gguf());
  const cancelled = { isCancelled: true, throwIfCancelled() { throw new Error("cancelled"); } };
  const scanner = createGgufScanner(target.member, DEFAULT_INTAKE_LIMITS, cancelled);
  assert.throws(() => scanner.push(Uint8Array.of(0x47)), /cancelled/);
});
