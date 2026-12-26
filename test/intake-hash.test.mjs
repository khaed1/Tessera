// Bounded incremental SHA-256 (Job 5 intake digest primitive) and the
// verifier regressions that prove verifyArtifact still behaves as it did
// before its private digest logic moved into src/verify/sha256.ts.

import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { EXIT_CODES, validateVerificationResult } from "../dist/contracts/index.js";
import { DEFAULT_CHUNK_SIZE, verifyArtifact } from "../dist/verify/index.js";
import {
  BOUNDED_HASH_ALGORITHM,
  BOUNDED_HASH_HEX_LENGTH,
  BoundedHashError,
  createBoundedHash,
} from "../dist/verify/sha256.js";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const fixture = (name) => path.join(ROOT, "fixtures/files", name);
const sampleRef = JSON.parse(readFileSync(fixture("sample.reference.json"), "utf8"));
const emptyRef = JSON.parse(readFileSync(fixture("empty.reference.json"), "utf8"));

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const ascii = (text) => new Uint8Array(Buffer.from(text, "ascii"));
const HEX = /^[0-9a-f]{64}$/;

// FIPS 180-4 / NIST CAVP known answers.
const VECTORS = [
  ["", "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"],
  ["abc", "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"],
  [
    "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq",
    "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
  ],
  [
    "abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu",
    "cf5b16a778af8380036ce59e7b0492370b249b11e8f07a51afac45037afee9d1",
  ],
];
const MILLION_A = "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0";

function expectCode(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof BoundedHashError, `expected BoundedHashError, got ${error}`);
    assert.ok(error instanceof Error);
    assert.equal(error.name, "BoundedHashError");
    assert.equal(error.code, code);
    return true;
  });
}

let tmp;
before(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), "tessera-intake-hash-"));
});
after(async () => {
  await rm(tmp, { recursive: true, force: true });
});

async function tempFile(name, bytes) {
  const filePath = path.join(tmp, name);
  await writeFile(filePath, bytes);
  return filePath;
}

function referenceFor(bytes, overrides = {}) {
  return {
    schemaVersion: "1",
    artifactId: "urn:tessera:intake-hash:test",
    scope: "whole-file",
    fingerprint: { algorithm: "sha-256", digest: sha256(bytes) },
    byteLength: bytes.length,
    ...overrides,
  };
}

function assertValid(result) {
  const validation = validateVerificationResult(result);
  assert.equal(validation.valid, true, JSON.stringify(validation.errors));
  assert.equal(result.exitCode, EXIT_CODES[result.outcome]);
  return result;
}

// ---------------------------------------------------------------- primitive

test("constants name the algorithm and digest width", () => {
  assert.equal(BOUNDED_HASH_ALGORITHM, "sha-256");
  assert.equal(BOUNDED_HASH_HEX_LENGTH, 64);
});

test("known vectors: one update at the exact limit yields the FIPS digest in lowercase hex", () => {
  for (const [text, digest] of VECTORS) {
    const bytes = ascii(text);
    const hash = createBoundedHash(bytes.length);
    assert.equal(hash.update(bytes), true);
    assert.equal(hash.bytesRead, bytes.length);
    const hex = hash.finish();
    assert.equal(hex, digest);
    assert.match(hex, HEX);
    assert.equal(hex.length, BOUNDED_HASH_HEX_LENGTH);
  }
});

test("known vector: one million 'a' fed in uneven chunks", () => {
  const hash = createBoundedHash(1_000_000);
  const block = Buffer.alloc(4099, 0x61);
  let remaining = 1_000_000;
  while (remaining > 0) {
    const take = Math.min(remaining, block.length);
    assert.equal(hash.update(block.subarray(0, take)), true);
    remaining -= take;
  }
  assert.equal(hash.bytesRead, 1_000_000);
  assert.equal(hash.finish(), MILLION_A);
});

test("zero: no update, empty updates and a zero limit all give the empty digest", () => {
  const empty = VECTORS[0][1];

  const untouched = createBoundedHash(0);
  assert.equal(untouched.byteLimit, 0);
  assert.equal(untouched.bytesRead, 0);
  assert.equal(untouched.exceeded, false);
  assert.equal(untouched.finished, false);
  assert.equal(untouched.finish(), empty);
  assert.equal(untouched.finished, true);

  const emptyChunks = createBoundedHash(0);
  assert.equal(emptyChunks.update(new Uint8Array(0)), true);
  assert.equal(emptyChunks.update(Buffer.alloc(0)), true);
  assert.equal(emptyChunks.bytesRead, 0);
  assert.equal(emptyChunks.finish(), empty);

  const roomy = createBoundedHash(1024);
  assert.equal(roomy.finish(), empty);
  assert.equal(roomy.bytesRead, 0);

  const negativeZero = createBoundedHash(-0);
  assert.ok(Object.is(negativeZero.byteLimit, 0));
  assert.equal(negativeZero.finish(), empty);
});

test("zero limit: a single byte is an overrun", () => {
  const hash = createBoundedHash(0);
  assert.equal(hash.update(ascii("x")), false);
  assert.equal(hash.exceeded, true);
  assert.equal(hash.bytesRead, 1);
  expectCode(() => hash.finish(), "limit-exceeded");
});

test("chunk boundaries: every split of a multi-block message gives the same digest", () => {
  const message = randomBytes(64 * 3 + 17);
  const expected = sha256(message);
  for (let cut = 0; cut <= message.length; cut += 1) {
    const hash = createBoundedHash(message.length);
    assert.equal(hash.update(message.subarray(0, cut)), true);
    assert.equal(hash.bytesRead, cut);
    assert.equal(hash.update(message.subarray(cut)), true);
    assert.equal(hash.bytesRead, message.length);
    assert.equal(hash.finish(), expected);
  }
});

test("chunk sizes: byte-at-a-time and block-aligned feeds agree with one-shot hashing", () => {
  const message = randomBytes(1000);
  const expected = sha256(message);
  for (const size of [1, 7, 55, 56, 63, 64, 65, 128, 999, 1000, 4096]) {
    const hash = createBoundedHash(message.length);
    for (let offset = 0; offset < message.length; offset += size) {
      assert.equal(hash.update(message.subarray(offset, offset + size)), true);
    }
    assert.equal(hash.bytesRead, message.length);
    assert.equal(hash.finish(), expected, `chunk size ${size}`);
  }
});

test("sliced views: only the bytes a view covers are counted and hashed", () => {
  const backing = new ArrayBuffer(64);
  new Uint8Array(backing).fill(0xee);
  new Uint8Array(backing, 10, 3).set(ascii("abc"));

  const view = new Uint8Array(backing, 10, 3);
  const viaView = createBoundedHash(3);
  assert.equal(viaView.update(view), true);
  assert.equal(viaView.bytesRead, 3);
  assert.equal(viaView.finish(), VECTORS[1][1]);

  // A Buffer slice has a non-zero byteOffset too.
  const pooled = Buffer.from("xxabcxx", "ascii").subarray(2, 5);
  const viaBuffer = createBoundedHash(3);
  assert.equal(viaBuffer.update(pooled), true);
  assert.equal(viaBuffer.finish(), VECTORS[1][1]);

  // Two adjacent views over one backing store, fed in order.
  const whole = randomBytes(300);
  const left = new Uint8Array(whole.buffer, whole.byteOffset, 123);
  const right = new Uint8Array(whole.buffer, whole.byteOffset + 123, 177);
  const split = createBoundedHash(300);
  split.update(left);
  split.update(right);
  assert.equal(split.finish(), sha256(whole));
});

test("chunks are consumed synchronously: mutating one after update does not change the digest", () => {
  const chunk = ascii("abc");
  const hash = createBoundedHash(3);
  hash.update(chunk);
  chunk.fill(0);
  assert.equal(hash.finish(), VECTORS[1][1]);
});

test("a Uint8Array from another realm is accepted", () => {
  const foreign = vm.runInNewContext("new Uint8Array([97, 98, 99])");
  assert.equal(foreign instanceof Uint8Array, false);
  const hash = createBoundedHash(3);
  assert.equal(hash.update(foreign), true);
  assert.equal(hash.finish(), VECTORS[1][1]);
});

test("a chunk cannot under-report its size by shadowing length properties", () => {
  const chunk = new Uint8Array(5);
  Object.defineProperty(chunk, "byteLength", { value: 0 });
  Object.defineProperty(chunk, "length", { value: 0 });
  const hash = createBoundedHash(3);
  assert.equal(hash.update(chunk), false);
  assert.equal(hash.bytesRead, 5);
  assert.equal(hash.exceeded, true);
  expectCode(() => hash.finish(), "limit-exceeded");
});

test("exact length: filling the limit to the byte is within bounds", () => {
  const message = randomBytes(256);
  const hash = createBoundedHash(256);
  assert.equal(hash.update(message.subarray(0, 255)), true);
  assert.equal(hash.exceeded, false);
  assert.equal(hash.update(message.subarray(255)), true);
  assert.equal(hash.bytesRead, 256);
  assert.equal(hash.exceeded, false);
  // An empty chunk at the limit is still within it.
  assert.equal(hash.update(new Uint8Array(0)), true);
  assert.equal(hash.finish(), sha256(message));
});

test("overshoot by one byte: counted, closed, no digest", () => {
  const hash = createBoundedHash(3);
  assert.equal(hash.update(ascii("abc")), true);
  assert.equal(hash.update(ascii("d")), false);
  assert.equal(hash.bytesRead, 4);
  assert.equal(hash.exceeded, true);
  assert.equal(hash.finished, false);
  expectCode(() => hash.finish(), "limit-exceeded");
  // Still closed on a second attempt; never "finished", never a digest.
  expectCode(() => hash.finish(), "limit-exceeded");
  assert.equal(hash.finished, false);
});

test("overshoot inside one chunk: the whole first excess chunk is counted, later chunks are not", () => {
  const hash = createBoundedHash(10);
  assert.equal(hash.update(new Uint8Array(8)), true);
  assert.equal(hash.update(new Uint8Array(100)), false);
  assert.equal(hash.bytesRead, 108);
  assert.equal(hash.update(new Uint8Array(50)), false);
  assert.equal(hash.update(new Uint8Array(0)), false);
  assert.equal(hash.bytesRead, 108);
  assert.equal(hash.exceeded, true);
  expectCode(() => hash.finish(), "limit-exceeded");
});

test("overshoot in the very first chunk", () => {
  const hash = createBoundedHash(3);
  assert.equal(hash.update(ascii("abcd")), false);
  assert.equal(hash.bytesRead, 4);
  expectCode(() => hash.finish(), "limit-exceeded");
});

test("short input: finish returns the digest of what was seen and bytesRead shows the shortfall", () => {
  const hash = createBoundedHash(3);
  assert.equal(hash.update(ascii("ab")), true);
  assert.equal(hash.bytesRead, 2);
  assert.equal(hash.exceeded, false);
  assert.equal(hash.finish(), sha256(ascii("ab")));
  assert.ok(hash.bytesRead < hash.byteLimit);
});

test("invalid limits are rejected before any state exists", () => {
  const invalid = [
    -1, -0.5, 0.5, 1.5, NaN, Infinity, -Infinity,
    Number.MAX_SAFE_INTEGER + 1, 2 ** 53, 2 ** 64, -Number.MAX_SAFE_INTEGER,
    "3", "", null, undefined, true, false, 3n, {}, [], [3], new Number(3),
    { valueOf: () => 3 },
  ];
  for (const value of invalid) {
    expectCode(() => createBoundedHash(value), "invalid-limit");
  }
  expectCode(() => createBoundedHash(), "invalid-limit");
});

test("limit boundaries: 0, 1 and Number.MAX_SAFE_INTEGER are accepted", () => {
  assert.equal(createBoundedHash(0).byteLimit, 0);
  assert.equal(createBoundedHash(1).byteLimit, 1);
  const max = createBoundedHash(Number.MAX_SAFE_INTEGER);
  assert.equal(max.byteLimit, Number.MAX_SAFE_INTEGER);
  assert.equal(max.update(ascii("abc")), true);
  assert.equal(max.bytesRead, 3);
  assert.equal(max.finish(), VECTORS[1][1]);

  const one = createBoundedHash(1);
  assert.equal(one.update(ascii("a")), true);
  assert.equal(one.finish(), sha256(ascii("a")));
});

test("invalid chunks are rejected without changing the count or the digest", () => {
  const hash = createBoundedHash(3);
  const invalid = [
    "abc", 97, null, undefined, {}, [97, 98, 99], new ArrayBuffer(3),
    new Uint16Array(1), new Int8Array(3), new Uint8ClampedArray(3),
    new DataView(new ArrayBuffer(3)), { length: 3, byteLength: 3 },
  ];
  for (const value of invalid) {
    expectCode(() => hash.update(value), "invalid-chunk");
  }
  expectCode(() => hash.update(), "invalid-chunk");
  assert.equal(hash.bytesRead, 0);
  assert.equal(hash.exceeded, false);
  hash.update(ascii("abc"));
  assert.equal(hash.finish(), VECTORS[1][1]);
});

test("single finalization: a second finish and any later update throw", () => {
  const hash = createBoundedHash(3);
  hash.update(ascii("abc"));
  assert.equal(hash.finish(), VECTORS[1][1]);
  assert.equal(hash.finished, true);
  expectCode(() => hash.finish(), "finalized");
  expectCode(() => hash.update(ascii("d")), "finalized");
  expectCode(() => hash.update(new Uint8Array(0)), "finalized");
  assert.equal(hash.bytesRead, 3);
  assert.equal(hash.exceeded, false);
});

test("bytesRead stays a non-negative safe integer through every state", () => {
  const hash = createBoundedHash(5);
  const seen = [hash.bytesRead];
  for (const size of [0, 2, 3, 0, 9, 4]) {
    hash.update(new Uint8Array(size));
    seen.push(hash.bytesRead);
  }
  assert.deepEqual(seen, [0, 0, 2, 5, 5, 14, 14]);
  for (const value of seen) assert.ok(Number.isSafeInteger(value) && value >= 0);
});

test("the instance is frozen and its state cannot be assigned from outside", () => {
  const hash = createBoundedHash(3);
  assert.ok(Object.isFrozen(hash));
  assert.throws(() => { hash.bytesRead = 0; }, TypeError);
  assert.throws(() => { hash.exceeded = false; }, TypeError);
  assert.throws(() => { hash.finish = () => "00"; }, TypeError);
  hash.update(ascii("abcd"));
  assert.throws(() => { hash.exceeded = false; }, TypeError);
  assert.equal(hash.exceeded, true);
});

test("instances are independent", () => {
  const a = createBoundedHash(3);
  const b = createBoundedHash(3);
  a.update(ascii("abcd"));
  assert.equal(b.update(ascii("abc")), true);
  assert.equal(b.finish(), VECTORS[1][1]);
  assert.equal(a.exceeded, true);
});

test("the primitive imports nothing but Node built-ins (no schema loading, no file I/O)", () => {
  const source = readFileSync(path.join(ROOT, "dist/verify/sha256.js"), "utf8");
  const specifiers = [...source.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)["']([^"']+)["']/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(specifiers)].sort(), ["node:crypto", "node:util"]);
  assert.doesNotMatch(source, /\brequire\s*\(/);
});

// ------------------------------------------------------ verifier regressions

test("AC-13 across the split: the verifier's only digest is the primitive's node:crypto SHA-256", () => {
  const strip = (text) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const verifier = strip(readFileSync(path.join(ROOT, "src/verify/index.ts"), "utf8"));
  const primitive = strip(readFileSync(path.join(ROOT, "src/verify/sha256.ts"), "utf8"));

  // Both entry points hand their one fresh SHA-256 to the same state machine.
  // Check executable code after stripping comments, including the stream's
  // update/finalization route, so a comment cannot satisfy upstream AC-13.
  assert.match(verifier, /import \{ createHash \} from "node:crypto";/);
  assert.match(verifier, /import \{ bindBoundedHash \} from "\.\/sha256\.js";/);
  assert.match(verifier, /const hash = bindBoundedHash\(byteLength, createHash\("sha256"\)\);/);
  assert.equal(verifier.match(/\bcreateHash\(/g).length, 1);
  assert.match(verifier, /if \(!hash\.update\(buffer\)\) stream\.destroy\(\);/);
  assert.match(verifier, /digest: exceeded \? null : hash\.finish\(\)/);
  assert.match(verifier, /createReadStream/);
  assert.doesNotMatch(verifier, /createBoundedHash|createHmac|subtle|readFileSync|\.digest\(/);
  assert.match(primitive, /export function createBoundedHash\(byteLimit: number\): BoundedHash \{\s*return bindBoundedHash\(validateByteLimit\(byteLimit\), createHash\("sha256"\)\);\s*\}/);
  assert.match(primitive, /export function bindBoundedHash\(byteLimit: number, digest: Hash\): BoundedHash/);
  assert.match(primitive, /let hash: Hash \| null = digest;/);
  assert.equal(primitive.match(/\bcreateHash\(/g).length, 1);
  assert.equal(primitive.match(/\bhash\.update\(chunk\)/g).length, 1);
  assert.equal(primitive.match(/\bhash\.digest\("hex"\)/g).length, 1);
  assert.doesNotMatch(primitive, /node:fs|\.\.\/|readFile|createReadStream/);
});

test("verifier: fixtures still give match, digest-mismatch, truncated and length-exceeded", async () => {
  const match = assertValid(await verifyArtifact(sampleRef, fixture("sample.bin"), "whole-file"));
  assert.deepEqual(
    [match.outcome, match.reasonCode, match.exitCode, match.observed],
    ["match", "bytes-match", 0, { digest: sampleRef.fingerprint.digest, byteLength: 3 }],
  );

  const modified = assertValid(await verifyArtifact(sampleRef, fixture("modified.bin"), "whole-file"));
  assert.deepEqual(
    [modified.outcome, modified.reasonCode, modified.exitCode, modified.observed],
    ["mismatch", "digest-mismatch", 1, { digest: sha256(ascii("abd")), byteLength: 3 }],
  );

  const short = assertValid(await verifyArtifact(sampleRef, fixture("truncated.bin"), "whole-file"));
  assert.deepEqual(
    [short.outcome, short.reasonCode, short.exitCode, short.observed],
    ["partial", "truncated", 2, { digest: sha256(ascii("ab")), byteLength: 2 }],
  );

  const long = assertValid(await verifyArtifact(sampleRef, fixture("appended.bin"), "whole-file"));
  assert.deepEqual(
    [long.outcome, long.reasonCode, long.exitCode, long.observed],
    ["mismatch", "length-exceeded", 1, { digest: null, byteLength: 4 }],
  );
});

test("verifier: empty file against the empty reference matches; against a longer one is truncated at zero", async () => {
  const match = assertValid(await verifyArtifact(emptyRef, fixture("empty.bin"), "whole-file"));
  assert.equal(match.outcome, "match");
  assert.deepEqual(match.observed, { digest: VECTORS[0][1], byteLength: 0 });

  const short = assertValid(await verifyArtifact(sampleRef, fixture("empty.bin"), "whole-file"));
  assert.equal(short.reasonCode, "truncated");
  assert.deepEqual(short.observed, { digest: VECTORS[0][1], byteLength: 0 });

  const long = assertValid(await verifyArtifact(emptyRef, fixture("sample.bin"), "whole-file"));
  assert.equal(long.reasonCode, "length-exceeded");
  assert.deepEqual(long.observed, { digest: null, byteLength: 3 });
});

test("verifier: length-exceeded reports bytes through the first excess chunk, whatever the chunk size", async () => {
  const bytes = randomBytes(1000);
  const filePath = await tempFile("excess.bin", bytes);
  const reference = referenceFor(bytes.subarray(0, 300));

  // [chunkSize, bytes observed]: the read stops with the chunk that crosses 300.
  const cases = [
    [1, 301], [7, 301], [100, 400], [128, 384], [299, 598], [300, 600], [301, 301],
    [999, 999], [1000, 1000], [4096, 1000], [DEFAULT_CHUNK_SIZE, 1000],
  ];
  for (const [chunkSize, observed] of cases) {
    const result = assertValid(await verifyArtifact(reference, filePath, "whole-file", { chunkSize }));
    assert.equal(result.outcome, "mismatch", `chunkSize ${chunkSize}`);
    assert.equal(result.reasonCode, "length-exceeded", `chunkSize ${chunkSize}`);
    assert.equal(result.exitCode, 1);
    assert.equal(result.observed.digest, null, "no digest over an over-length read");
    assert.equal(result.observed.byteLength, observed, `chunkSize ${chunkSize}`);
    assert.equal(result.expected.byteLength, 300);
  }
});

test("verifier: exact length matches at every chunk size, including sizes that straddle the end", async () => {
  const bytes = randomBytes(1000);
  const filePath = await tempFile("exact.bin", bytes);
  const reference = referenceFor(bytes);
  for (const chunkSize of [1, 3, 64, 999, 1000, 1001, DEFAULT_CHUNK_SIZE]) {
    const result = assertValid(await verifyArtifact(reference, filePath, "whole-file", { chunkSize }));
    assert.equal(result.outcome, "match", `chunkSize ${chunkSize}`);
    assert.deepEqual(result.observed, { digest: sha256(bytes), byteLength: 1000 });
  }
});

test("verifier: a file one byte short is truncated with the digest of the bytes present", async () => {
  const bytes = randomBytes(1000);
  const filePath = await tempFile("short.bin", bytes.subarray(0, 999));
  for (const chunkSize of [1, 64, 999, 1000, DEFAULT_CHUNK_SIZE]) {
    const result = assertValid(await verifyArtifact(referenceFor(bytes), filePath, "whole-file", { chunkSize }));
    assert.equal(result.outcome, "partial");
    assert.equal(result.reasonCode, "truncated");
    assert.equal(result.exitCode, 2);
    assert.deepEqual(result.observed, { digest: sha256(bytes.subarray(0, 999)), byteLength: 999 });
  }
});

test("verifier: same length, different bytes is digest-mismatch with the observed digest", async () => {
  const bytes = randomBytes(500);
  const other = Buffer.from(bytes);
  other[499] ^= 0x01;
  const filePath = await tempFile("flipped.bin", other);
  const result = assertValid(await verifyArtifact(referenceFor(bytes), filePath, "whole-file", { chunkSize: 33 }));
  assert.equal(result.reasonCode, "digest-mismatch");
  assert.deepEqual(result.observed, { digest: sha256(other), byteLength: 500 });
});

test("verifier: I/O failures are io-error with no digest and no byte count", async () => {
  const missing = assertValid(await verifyArtifact(sampleRef, path.join(tmp, "absent.bin"), "whole-file"));
  assert.deepEqual(
    [missing.outcome, missing.reasonCode, missing.exitCode, missing.observed],
    ["error", "io-error", 5, { digest: null, byteLength: null }],
  );

  const directory = assertValid(await verifyArtifact(sampleRef, tmp, "whole-file"));
  assert.deepEqual(
    [directory.outcome, directory.reasonCode, directory.exitCode, directory.observed],
    ["error", "io-error", 5, { digest: null, byteLength: null }],
  );
});

test("verifier: pre-read decisions are unchanged and never open the file", async () => {
  const absent = path.join(tmp, "never-opened.bin");
  const cases = [
    [() => verifyArtifact(sampleRef, "", "whole-file"), "invalid", "bad-usage", 4],
    [() => verifyArtifact(sampleRef, absent, " "), "invalid", "bad-usage", 4],
    [() => verifyArtifact(sampleRef, absent, "whole-file", { chunkSize: 0 }), "invalid", "bad-usage", 4],
    [() => verifyArtifact(sampleRef, absent, "whole-file", { chunkSize: 1.5 }), "invalid", "bad-usage", 4],
    [() => verifyArtifact(null, absent, "whole-file"), "unverifiable", "missing-reference", 3],
    [() => verifyArtifact(undefined, absent, "whole-file"), "unverifiable", "missing-reference", 3],
    [() => verifyArtifact({ ...sampleRef, byteLength: -1 }, absent, "whole-file"), "invalid", "malformed-reference", 4],
    [() => verifyArtifact({ ...sampleRef, byteLength: 1.5 }, absent, "whole-file"), "invalid", "malformed-reference", 4],
    [() => verifyArtifact({ ...sampleRef, byteLength: 2 ** 53 }, absent, "whole-file"), "invalid", "malformed-reference", 4],
    [() => verifyArtifact(sampleRef, absent, "byte-range"), "invalid", "scope-mismatch", 4],
    [
      () => verifyArtifact({ ...sampleRef, fingerprint: { algorithm: "sha-512", digest: "ab".repeat(64) } }, absent, "whole-file"),
      "unverifiable", "unsupported-algorithm", 3,
    ],
  ];
  for (const [run, outcome, reasonCode, exitCode] of cases) {
    const result = assertValid(await run());
    assert.deepEqual([result.outcome, result.reasonCode, result.exitCode], [outcome, reasonCode, exitCode]);
    assert.deepEqual(result.observed, { digest: null, byteLength: null });
  }
});

test("verifier: the largest byteLength the schema allows is a usable limit", async () => {
  const reference = { ...sampleRef, byteLength: Number.MAX_SAFE_INTEGER };
  const result = assertValid(await verifyArtifact(reference, fixture("sample.bin"), "whole-file"));
  assert.equal(result.reasonCode, "truncated");
  assert.deepEqual(result.observed, { digest: sampleRef.fingerprint.digest, byteLength: 3 });
});

test("verifier: a reference mutated after the call does not change the limit in force", async () => {
  const bytes = randomBytes(64);
  const filePath = await tempFile("snapshot.bin", bytes);
  const reference = referenceFor(bytes);
  const pending = verifyArtifact(reference, filePath, "whole-file", { chunkSize: 8 });
  reference.byteLength = 1;
  reference.fingerprint.digest = "00".repeat(32);
  const result = assertValid(await pending);
  assert.equal(result.outcome, "match");
  assert.deepEqual(result.observed, { digest: sha256(bytes), byteLength: 64 });
});

test("verifier and primitive agree on a multi-megabyte file read in default chunks", async () => {
  const bytes = randomBytes(3 * 1024 * 1024 + 11);
  const filePath = await tempFile("large.bin", bytes);
  const hash = createBoundedHash(bytes.length);
  for (let offset = 0; offset < bytes.length; offset += DEFAULT_CHUNK_SIZE) {
    hash.update(bytes.subarray(offset, offset + DEFAULT_CHUNK_SIZE));
  }
  const digest = hash.finish();
  assert.equal(digest, sha256(bytes));
  const result = assertValid(
    await verifyArtifact(referenceFor(bytes, { fingerprint: { algorithm: "sha-256", digest } }), filePath, "whole-file"),
  );
  assert.equal(result.outcome, "match");
  assert.equal(result.observed.byteLength, bytes.length);
});
