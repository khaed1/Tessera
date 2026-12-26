import assert from "node:assert/strict";
import { test, describe } from "node:test";
import {
  DEFAULT_INTAKE_LIMITS, IntakeError, assertValidLimits, createPackageAccounting,
  checkHeaderBytes, checkNestingDepth, evaluateTimeBudgetMs, evaluateHeapBudgetBytes,
  isIntakeErrorCode, MAX_ACCOUNTABLE_BYTES,
} from "../dist/intake/policy.js";
import { validateEntryPath, PathRegistry } from "../dist/intake/paths.js";

const TiB = 1024n ** 4n;
const MiB = 1024n ** 2n;

describe("DEFAULT_INTAKE_LIMITS", () => {
  test("meets the required floors of >=1 TiB per file and >=4 TiB per package", () => {
    assert.ok(DEFAULT_INTAKE_LIMITS.maxFileBytes >= TiB);
    assert.ok(DEFAULT_INTAKE_LIMITS.maxPackageBytes >= 4n * TiB);
  });

  test("passes its own validation", () => {
    assert.doesNotThrow(() => assertValidLimits(DEFAULT_INTAKE_LIMITS));
  });
});

describe("assertValidLimits", () => {
  test("rejects maxPackageBytes smaller than maxFileBytes", () => {
    assert.throws(
      () => assertValidLimits({ ...DEFAULT_INTAKE_LIMITS, maxPackageBytes: DEFAULT_INTAKE_LIMITS.maxFileBytes - 1n }),
      (error) => error instanceof IntakeError && error.code === "intake/limit-invalid",
    );
  });

  test("rejects a zero or negative byte limit", () => {
    assert.throws(() => assertValidLimits({ ...DEFAULT_INTAKE_LIMITS, maxFileBytes: 0n }), IntakeError);
    assert.throws(() => assertValidLimits({ ...DEFAULT_INTAKE_LIMITS, maxFileBytes: -1n }), IntakeError);
  });

  test("rejects a non-safe-integer count limit", () => {
    assert.throws(() => assertValidLimits({ ...DEFAULT_INTAKE_LIMITS, maxEntries: 1.5 }), IntakeError);
    assert.throws(() => assertValidLimits({ ...DEFAULT_INTAKE_LIMITS, maxEntries: Number.MAX_SAFE_INTEGER + 10 }), IntakeError);
  });

  test("rejects a budget whose maxMs is below baseMs", () => {
    assert.throws(
      () => assertValidLimits({ ...DEFAULT_INTAKE_LIMITS, time: { baseMs: 100, bytesPerMs: 1n, maxMs: 10 } }),
      IntakeError,
    );
  });

  test("rejects maxCompressionRatio below 1 or non-finite", () => {
    assert.throws(() => assertValidLimits({ ...DEFAULT_INTAKE_LIMITS, maxCompressionRatio: 0.5 }), IntakeError);
    assert.throws(() => assertValidLimits({ ...DEFAULT_INTAKE_LIMITS, maxCompressionRatio: NaN }), IntakeError);
  });

  test("accepts maxCompressionRatio exactly at the inclusive floor of 1", () => {
    assert.doesNotThrow(() => assertValidLimits({ ...DEFAULT_INTAKE_LIMITS, maxCompressionRatio: 1 }));
  });
});

describe("isIntakeErrorCode", () => {
  test("accepts known codes and rejects unknown values", () => {
    assert.equal(isIntakeErrorCode("intake/path-traversal"), true);
    assert.equal(isIntakeErrorCode("intake/not-a-real-code"), false);
    assert.equal(isIntakeErrorCode(42), false);
  });
});

describe("createPackageAccounting", () => {
  const limits = { ...DEFAULT_INTAKE_LIMITS, maxFileBytes: 1000n, maxPackageBytes: 2000n, maxEntries: 3, smallFileBytes: 10n, maxSmallFiles: 2 };

  test("accepts entries within every limit", () => {
    const accounting = createPackageAccounting(limits);
    accounting.addEntry({ path: "a", declaredBytes: 500n });
    accounting.addEntry({ path: "b", declaredBytes: 500n });
    assert.equal(accounting.totalDeclaredBytes, 1000n);
    assert.equal(accounting.entryCount, 2);
  });

  test("rejects a single entry at the file-size boundary +1", () => {
    const accounting = createPackageAccounting(limits);
    assert.doesNotThrow(() => accounting.addEntry({ path: "a", declaredBytes: 1000n }));
    assert.throws(
      () => accounting.addEntry({ path: "b", declaredBytes: 1001n }),
      (error) => error instanceof IntakeError && error.code === "intake/entry-too-large",
    );
  });

  test("accepts the exact package-size boundary and rejects one byte past it", () => {
    const accounting = createPackageAccounting(limits);
    accounting.addEntry({ path: "a", declaredBytes: 1000n });
    assert.doesNotThrow(() => accounting.addEntry({ path: "b", declaredBytes: 1000n }));
    const over = createPackageAccounting(limits);
    over.addEntry({ path: "a", declaredBytes: 1000n });
    over.addEntry({ path: "b", declaredBytes: 999n });
    assert.throws(
      () => over.addEntry({ path: "c", declaredBytes: 2n }),
      (error) => error instanceof IntakeError && error.code === "intake/package-too-large",
    );
  });

  test("rejects too many entries at the boundary +1", () => {
    const accounting = createPackageAccounting(limits);
    accounting.addEntry({ path: "a", declaredBytes: 20n });
    accounting.addEntry({ path: "b", declaredBytes: 20n });
    accounting.addEntry({ path: "c", declaredBytes: 20n });
    assert.throws(
      () => accounting.addEntry({ path: "d", declaredBytes: 20n }),
      (error) => error instanceof IntakeError && error.code === "intake/too-many-entries",
    );
  });

  test("counts small files at the inclusive boundary and rejects past maxSmallFiles", () => {
    const accounting = createPackageAccounting(limits);
    accounting.addEntry({ path: "a", declaredBytes: 10n });
    accounting.addEntry({ path: "b", declaredBytes: 10n });
    assert.equal(accounting.smallFileCount, 2);
    assert.throws(
      () => accounting.addEntry({ path: "c", declaredBytes: 10n }),
      (error) => error instanceof IntakeError && error.code === "intake/too-many-small-files",
    );
  });

  test("a directory entry never counts toward the small-file budget", () => {
    const tight = { ...limits, maxSmallFiles: 0 };
    const accounting = createPackageAccounting(tight);
    assert.doesNotThrow(() => accounting.addEntry({ path: "dir", declaredBytes: 0n, isDirectory: true }));
  });

  test("rejects a negative declared size as a counter overflow", () => {
    const accounting = createPackageAccounting(limits);
    assert.throws(
      () => accounting.addEntry({ path: "a", declaredBytes: -1n }),
      (error) => error instanceof IntakeError && error.code === "intake/counter-overflow",
    );
  });

  test("rejects an adversarially huge declared size without overflowing", () => {
    const accounting = createPackageAccounting(DEFAULT_INTAKE_LIMITS);
    assert.throws(
      () => accounting.addEntry({ path: "a", declaredBytes: MAX_ACCOUNTABLE_BYTES * 1000n }),
      (error) => error instanceof IntakeError && error.code === "intake/entry-too-large",
    );
  });

  test("enforces the compression ratio once actual bytes exceed it", () => {
    const ratioLimits = { ...limits, maxCompressionRatio: 10 };
    const accounting = createPackageAccounting(ratioLimits);
    accounting.addEntry({ path: "a", declaredBytes: 100n });
    assert.doesNotThrow(() => accounting.addActualBytes(1000n));
    assert.throws(
      () => accounting.addActualBytes(1n),
      (error) => error instanceof IntakeError && error.code === "intake/compression-ratio",
    );
  });

  test("rejects metadata bytes past maxMetadataBytes at the boundary +1", () => {
    const metaLimits = { ...limits, maxMetadataBytes: 100n };
    const accounting = createPackageAccounting(metaLimits);
    accounting.addMetadataBytes(100n);
    assert.throws(
      () => accounting.addMetadataBytes(1n),
      (error) => error instanceof IntakeError && error.code === "intake/metadata-too-large",
    );
  });
});

describe("checkHeaderBytes / checkNestingDepth", () => {
  test("accepts the header boundary and rejects boundary +1", () => {
    const limits = { ...DEFAULT_INTAKE_LIMITS, maxParsedHeaderBytes: 1000n };
    assert.doesNotThrow(() => checkHeaderBytes(limits, 1000n));
    assert.throws(() => checkHeaderBytes(limits, 1001n), (error) => error.code === "intake/header-too-large");
  });

  test("accepts the nesting-depth boundary and rejects boundary +1", () => {
    const limits = { ...DEFAULT_INTAKE_LIMITS, maxNestingDepth: 3 };
    assert.doesNotThrow(() => checkNestingDepth(limits, 3));
    assert.throws(() => checkNestingDepth(limits, 4), (error) => error.code === "intake/nesting-too-deep");
  });
});

describe("evaluateTimeBudgetMs / evaluateHeapBudgetBytes", () => {
  test("scales with bytes but never exceeds maxMs", () => {
    const budget = { baseMs: 1000, bytesPerMs: 1n * MiB, maxMs: 5000 };
    assert.equal(evaluateTimeBudgetMs(budget, 0n), 1000);
    assert.equal(evaluateTimeBudgetMs(budget, 1n * MiB), 1001);
    assert.equal(evaluateTimeBudgetMs(budget, 10000n * MiB), 5000);
  });

  test("the default 4 TiB package budget stays within the hard time and heap ceilings", () => {
    const fourTiB = 4n * TiB;
    const timeMs = evaluateTimeBudgetMs(DEFAULT_INTAKE_LIMITS.time, fourTiB);
    assert.ok(timeMs <= DEFAULT_INTAKE_LIMITS.time.maxMs);
    const heapBytes = evaluateHeapBudgetBytes(DEFAULT_INTAKE_LIMITS.heap, fourTiB);
    assert.ok(heapBytes <= BigInt(DEFAULT_INTAKE_LIMITS.heap.maxMs));
  });

  test("rejects negative totalBytes", () => {
    assert.throws(() => evaluateTimeBudgetMs(DEFAULT_INTAKE_LIMITS.time, -1n), IntakeError);
    assert.throws(() => evaluateHeapBudgetBytes(DEFAULT_INTAKE_LIMITS.heap, -1n), IntakeError);
  });
});

describe("validateEntryPath", () => {
  test("accepts an ordinary relative path", () => {
    const result = validateEntryPath(DEFAULT_INTAKE_LIMITS, "model/weights.safetensors");
    assert.equal(result.normalized, "model/weights.safetensors");
    assert.equal(result.depth, 2);
  });

  test("rejects an absolute path", () => {
    assert.throws(() => validateEntryPath(DEFAULT_INTAKE_LIMITS, "/etc/passwd"), (error) => error.code === "intake/path-absolute");
  });

  test("rejects a drive-rooted path", () => {
    assert.throws(() => validateEntryPath(DEFAULT_INTAKE_LIMITS, "C:/Windows/system32"), (error) => error.code === "intake/path-drive");
  });

  test("rejects a traversal segment", () => {
    assert.throws(() => validateEntryPath(DEFAULT_INTAKE_LIMITS, "a/../../b"), (error) => error.code === "intake/path-traversal");
  });

  test("rejects a lone-dot ambiguous segment", () => {
    assert.throws(() => validateEntryPath(DEFAULT_INTAKE_LIMITS, "a/./b"), (error) => error.code === "intake/path-ambiguous");
  });

  test("rejects empty segments from doubled slashes", () => {
    assert.throws(() => validateEntryPath(DEFAULT_INTAKE_LIMITS, "a//b"), (error) => error.code === "intake/path-ambiguous");
  });

  test("rejects invalid UTF-8 (lone surrogate / replacement character)", () => {
    assert.throws(() => validateEntryPath(DEFAULT_INTAKE_LIMITS, "a/\uFFFD/b"), (error) => error.code === "intake/path-invalid-utf8");
  });

  test("accepts the path-length boundary and rejects boundary +1", () => {
    const limits = { ...DEFAULT_INTAKE_LIMITS, maxPathBytes: 10 };
    assert.doesNotThrow(() => validateEntryPath(limits, "0123456789"));
    assert.throws(() => validateEntryPath(limits, "01234567890"), (error) => error.code === "intake/path-too-long");
  });

  test("accepts the nesting-depth boundary and rejects boundary +1 for paths", () => {
    const limits = { ...DEFAULT_INTAKE_LIMITS, maxNestingDepth: 2 };
    assert.doesNotThrow(() => validateEntryPath(limits, "a/b"));
    assert.throws(() => validateEntryPath(limits, "a/b/c"), (error) => error.code === "intake/nesting-too-deep");
  });

  test("backslashes are treated as path separators before validation", () => {
    assert.throws(() => validateEntryPath(DEFAULT_INTAKE_LIMITS, "a\\..\\b"), (error) => error.code === "intake/path-traversal");
  });
});

describe("PathRegistry", () => {
  test("accepts distinct non-colliding paths", () => {
    const registry = new PathRegistry();
    registry.register(validateEntryPath(DEFAULT_INTAKE_LIMITS, "a/b"));
    registry.register(validateEntryPath(DEFAULT_INTAKE_LIMITS, "a/c"));
    assert.equal(registry.size, 2);
  });

  test("rejects two distinct byte sequences that NFC-normalize to the same path", () => {
    const registry = new PathRegistry();
    // "e\u0301" (e + combining acute) normalizes to "\u00e9" (é) under NFC.
    const decomposed = validateEntryPath(DEFAULT_INTAKE_LIMITS, "caf\u0065\u0301.txt");
    const precomposed = validateEntryPath(DEFAULT_INTAKE_LIMITS, "caf\u00e9.txt");
    registry.register(decomposed);
    assert.throws(() => registry.register(precomposed), (error) => error.code === "intake/path-collision");
  });

  test("rejects a file and a directory of the same name clashing", () => {
    const registry = new PathRegistry();
    registry.register(validateEntryPath(DEFAULT_INTAKE_LIMITS, "a"));
    assert.throws(
      () => registry.register(validateEntryPath(DEFAULT_INTAKE_LIMITS, "a/b")),
      (error) => error.code === "intake/path-clash",
    );
  });

  test("rejects a directory prefix clashing with an existing file, in either registration order", () => {
    const registry = new PathRegistry();
    registry.register(validateEntryPath(DEFAULT_INTAKE_LIMITS, "x/y"));
    assert.throws(
      () => registry.register(validateEntryPath(DEFAULT_INTAKE_LIMITS, "x")),
      (error) => error.code === "intake/path-clash",
    );
  });
});
