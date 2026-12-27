import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_INTAKE_LIMITS as defaults, INTAKE_ERROR_CODES, IntakeError, MAX_WALL_CLOCK_MS, assertValidLimits,
  createPackageAccounting, evaluateHeapBudgetBytes, evaluateTimeBudgetMs,
} from "../dist/intake/policy.js";
import { validateEntryPath } from "../dist/intake/paths.js";
import { INSPECTION_REASON_CODES } from "../dist/intake/inspection.js";
import {
  INSPECTION_REJECT_REASONS, encodeInspectionFrame, isInspectionRejectReason, parseInspectionFrame, toInspectionRejectReason,
} from "../dist/intake/process-protocol.js";

const MiB = 1024n ** 2n;
const GiB = MiB * 1024n;
const TiB = MiB ** 2n;
const timerMax = 2 ** 31 - 1;

function rejects(fn, code = "limit-invalid") {
  assert.throws(fn, error => {
    assert.ok(error instanceof IntakeError);
    assert.equal(error.code, `intake/${code}`);
    JSON.stringify(error.toInfo());
    return true;
  });
}

const limits = { ...defaults, maxFileBytes: 8n, maxPackageBytes: 12n, maxMetadataBytes: 5n };

test("actual bytes hit the package cap independently of understated declarations", () => {
  const a = createPackageAccounting(limits);
  a.addEntry({ path: "a", declaredBytes: 1n });
  a.addEntry({ path: "b", declaredBytes: 1n });
  a.addActualBytes(8n);
  a.addActualBytes(4n);
  rejects(() => a.addActualBytes(1n), "package-too-large");
  assert.equal(a.totalActualBytes, 12n);
  assert.equal(a.totalDeclaredBytes, 2n);
});

test("declared bytes hit the package cap before reading", () => {
  const a = createPackageAccounting(limits);
  a.addEntry({ path: "a", declaredBytes: 8n });
  a.addEntry({ path: "b", declaredBytes: 4n });
  rejects(() => a.addEntry({ path: "c", declaredBytes: 1n }), "package-too-large");
  assert.equal(a.totalDeclaredBytes, 12n);
  assert.equal(a.entryCount, 2);
  assert.equal(a.totalActualBytes, 0n);
});

test("metadata has its own inclusive cumulative cap", () => {
  const a = createPackageAccounting(limits);
  a.addMetadataBytes(2n);
  a.addMetadataBytes(3n);
  rejects(() => a.addMetadataBytes(1n), "metadata-too-large");
  assert.equal(a.totalMetadataBytes, 5n);
  assert.equal(a.totalActualBytes + a.totalDeclaredBytes, 0n);
});

test("declared expansion guard uses exact integer multiplication and a one-byte floor", () => {
  for (const declaredBytes of [0n, 3n]) {
    const a = createPackageAccounting({ ...limits, maxCompressionRatio: 3 });
    a.addEntry({ path: "a", declaredBytes });
    const allowed = declaredBytes === 0n ? 3n : 9n;
    a.addActualBytes(allowed);
    rejects(() => a.addActualBytes(1n), "compression-ratio");
    assert.equal(a.totalActualBytes, allowed);
  }
});

test("directory entries consume capacity independently of tiny files", () => {
  assert.equal(defaults.maxEntries, 10_000);
  assert.equal(defaults.maxSmallFiles, 5_000);
  const a = createPackageAccounting(defaults);
  for (let i = 0; i < 5000; i++) a.addEntry({ path: String(i), declaredBytes: 4096n });
  rejects(() => a.addEntry({ path: "extra", declaredBytes: 0n }), "too-many-small-files");
  a.addEntry({ path: "large", declaredBytes: 4097n });
  for (let i = 0; i < 4999; i++) a.addEntry({ path: "d" + i, declaredBytes: 0n, isDirectory: true });
  assert.equal(a.smallFileCount, 5000);
  assert.equal(a.entryCount, 10_000);
  rejects(() => a.addEntry({ path: "dir", declaredBytes: 0n, isDirectory: true }), "too-many-entries");
});

test("path ceiling counts UTF-8 bytes", () => {
  const path = "é".repeat(2048);
  validateEntryPath(defaults, path);
  rejects(() => validateEntryPath(defaults, path + "x"), "path-too-long");
});

test("malformed overrides fail with serializable policy errors", () => {
  for (const value of [null, undefined, [], {}, 1n]) rejects(() => assertValidLimits(value));
  for (const key of Object.keys(defaults)) {
    for (const value of [undefined, null, [], {}, "1", false]) {
      rejects(() => assertValidLimits({ ...defaults, [key]: value }));
    }
  }
  for (const key of ["time", "inactivity", "heap"]) {
    for (const override of [{ baseMs: 1n }, { maxMs: 0 }, { bytesPerMs: 0n }, { bytesPerMs: 1 }]) {
      rejects(() => assertValidLimits({ ...defaults, [key]: { ...defaults[key], ...override } }));
    }
  }
});

for (const [key, min, max] of [
  ["maxConcurrency", 1, 16], ["maxReadChunkBytes", 1, 16 * Number(MiB)],
  ["maxEntries", 1, 100_000], ["maxSmallFiles", 0, 10_000],
  ["maxPathBytes", 1, 4096], ["maxCompressionRatio", 1, Number.MAX_SAFE_INTEGER],
]) {
  test(`${key} override boundaries`, () => {
    for (const value of [min, max]) assertValidLimits({ ...defaults, [key]: value });
    for (const value of [min - 1, max + 1, 1.1, Infinity, NaN, 1n]) {
      rejects(() => assertValidLimits({ ...defaults, [key]: value }));
    }
  });
}

test("wall clock covers both maxima at 50 MB/s plus startup, then saturates", () => {
  for (const size of [0n, 1n, 50_000n, 50_001n, TiB, 4n * TiB]) {
    const ms = evaluateTimeBudgetMs(defaults.time, size);
    assert.equal(ms, 300_000 + Math.ceil(Number(size) * 1000 / 50_000_000));
    assert.ok(ms < defaults.time.maxMs && ms <= timerMax);
  }
  assert.equal(evaluateTimeBudgetMs(defaults.time, 16n * TiB), 129_600_000);
});

test("idle scales independently and heap uses bytes even above timer range", () => {
  const idle = size => evaluateTimeBudgetMs(defaults.inactivity, size);
  const heap = size => evaluateHeapBudgetBytes(defaults.heap, size);
  assert.equal(idle(0n), 60_000);
  assert.equal(idle(64n * MiB + 1n), 60_002);
  assert.equal(idle(4n * TiB), 125_536);
  assert.equal(idle(1n << 80n), 900_000);
  assert.equal(heap(0n), 256n * MiB);
  assert.equal(heap(257n), 256n * MiB + 2n);
  assert.equal(heap(TiB), 2048n * MiB);
  assert.equal(heap(4n * TiB), heap(TiB));
  rejects(() => evaluateHeapBudgetBytes({ ...defaults.heap, maxMs: 0 }, TiB));
});

test("timer overrides must be usable as single Node delays", () => {
  for (const key of ["time", "inactivity"]) {
    const budget = { baseMs: 1, bytesPerMs: 1n, maxMs: timerMax };
    assertValidLimits({ ...defaults, [key]: budget });
    assert.equal(evaluateTimeBudgetMs(budget, 0n), 1);
    assert.equal(evaluateTimeBudgetMs(budget, TiB), timerMax);
    for (const override of [{ baseMs: 0 }, { maxMs: timerMax + 1 }, { baseMs: timerMax + 1 }]) {
      const bad = { ...budget, ...override };
      rejects(() => assertValidLimits({ ...defaults, [key]: bad }));
      rejects(() => evaluateTimeBudgetMs(bad, 0n));
    }
  }
});

test("1 TiB per file and 4 TiB per package are accepted exactly; one byte more is refused", () => {
  const one = createPackageAccounting(defaults);
  one.addEntry({ path: "one", declaredBytes: TiB });
  assert.equal(one.totalDeclaredBytes, TiB);
  rejects(() => createPackageAccounting(defaults).addEntry({ path: "big", declaredBytes: TiB + 1n }), "entry-too-large");

  const four = createPackageAccounting(defaults);
  for (let i = 0; i < 4; i++) four.addEntry({ path: `m${i}`, declaredBytes: TiB });
  assert.equal(four.totalDeclaredBytes, 4n * TiB);
  rejects(() => four.addEntry({ path: "extra", declaredBytes: 1n }), "package-too-large");
  assert.equal(four.entryCount, 4);
});

test("observed expansion at the default ratio: 4000 GiB from 40 GiB passes; one more byte is refused", () => {
  const a = createPackageAccounting(defaults);
  a.addEntry({ path: "z", declaredBytes: 40n * GiB });
  a.addActualBytes(4000n * GiB);
  rejects(() => a.addActualBytes(1n), "compression-ratio");
  assert.equal(a.totalActualBytes, 4000n * GiB);
});

test("wall clock at the default rate for 1 TiB and 4 TiB, exact and adjacent, under the 36-hour cap", () => {
  assert.equal(defaults.time.maxMs, MAX_WALL_CLOCK_MS);
  assert.equal(MAX_WALL_CLOCK_MS, 129_600_000);
  const ceilDiv = (a, b) => (a + b - 1n) / b;
  for (const bytes of [TiB - 1n, TiB, TiB + 1n, 4n * TiB - 1n, 4n * TiB]) {
    assert.equal(evaluateTimeBudgetMs(defaults.time, bytes), Number(300_000n + ceilDiv(bytes, 50_000n)));
  }
  assert.equal(evaluateTimeBudgetMs(defaults.time, 4n * TiB), 88_260_931);
  assert.ok(evaluateTimeBudgetMs(defaults.time, 4n * TiB) > 24 * 60 * 60 * 1000);
});

test("every policy rejection code is a wire reject reason, round-trips, and nothing else is a code", () => {
  for (const code of INTAKE_ERROR_CODES) {
    assert.ok(isInspectionRejectReason(code), code);
    const frame = encodeInspectionFrame({ type: "end", outcome: "rejected", reason: code }, defaults);
    assert.deepEqual(parseInspectionFrame(frame.subarray(4), defaults), { type: "end", outcome: "rejected", reason: code });
  }
  assert.deepEqual(INSPECTION_REJECT_REASONS, INTAKE_ERROR_CODES);
  assert.equal(new Set(INTAKE_ERROR_CODES).size, INTAKE_ERROR_CODES.length);
  assert.equal(isInspectionRejectReason("intake/unknown-code"), false);
  assert.equal(isInspectionRejectReason("ERR_ACCESS_DENIED"), false);
});

test("internal inspection reasons become policy codes; anything else is not a rejection", () => {
  for (const reason of INSPECTION_REASON_CODES) assert.ok(isInspectionRejectReason(toInspectionRejectReason(reason)), reason);
  for (const code of INTAKE_ERROR_CODES) assert.equal(toInspectionRejectReason(code), code);
  for (const [reason, code] of [
    ["inspection/short-read", "intake/input-changed"], ["inspection/overlong-read", "intake/input-changed"],
    ["inspection/source-changed", "intake/input-changed"], ["inspection/unsupported-container", "intake/format-unsupported"],
    ["inspection/output-too-large", "intake/result-too-large"], ["inspection/reader-failed", "intake/read-failed"],
    ["inspection/added-later", "intake/read-failed"],
  ]) assert.equal(toInspectionRejectReason(reason), code);
  for (const other of ["ERR_ACCESS_DENIED", "secret text", "inspection/", "inspection/secret text", "inspection/a\n", "intake/unknown", "", 1, null, undefined, {}]) {
    assert.equal(toInspectionRejectReason(other), undefined);
  }
});
