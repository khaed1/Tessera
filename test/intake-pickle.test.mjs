// Byte fixtures only. No Python, pickle loading, model execution or extraction.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, open, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { test } from "node:test";
import {
  createPickleScanner, scanPickle, PICKLE_SCANNER_BOUNDS as B, PICKLE_SCANNER_VERSION,
} from "../dist/intake/pickle.js";
import { DEFAULT_INTAKE_LIMITS as defaults } from "../dist/intake/policy.js";
import { createBoundedHash } from "../dist/verify/sha256.js";

const bytes = (...parts) => Buffer.concat(parts.map((part) => typeof part === "string"
  ? Buffer.from(part, "latin1") : Buffer.from(part)));
const le = (n, length) => {
  const result = Buffer.alloc(length);
  let remaining = BigInt.asUintN(length * 8, BigInt(n));
  for (let i = 0; i < length; i++) { result[i] = Number(remaining & 255n); remaining >>= 8n; }
  return result;
};
const proto = (n, ...parts) => bytes([0x80, n], ...parts);
const frame = (body, protocol = 4) => proto(protocol, [0x95], le(body.length, 8), body);
const text = (s) => { const b = Buffer.from(s); return bytes([0x8c, b.length], b); };
const imports = (result) => result.findings.filter((f) => f.kind === "pickle-import").map((f) => JSON.parse(f.detail));
const kinds = (result) => result.findings.map((f) => f.kind);
const summary = (result) => result.findings.filter((f) => f.kind === "pickle-incomplete").map((f) => JSON.parse(f.detail));
const reasons = (result) => summary(result).flatMap((s) => s.reasons);

function member(declaredBytes, overrides = {}) {
  return { path: "weights.pkl", kind: "file", declaredBytes: BigInt(declaredBytes), ...overrides };
}

function inspect(data, { chunkSize = 17, limits = {}, declaredBytes = data.length } = {}) {
  const scanner = createPickleScanner(member(declaredBytes, {
    openStream() { assert.fail("chunk-fed scanner must never open a stream"); },
  }), { ...defaults, ...limits });
  for (let offset = 0; offset < data.length; offset += chunkSize) scanner.push(data.subarray(offset, offset + chunkSize));
  return scanner.finish();
}

function complete(data, options) {
  const result = inspect(data, options);
  assert.equal(result.truncated, false, JSON.stringify(result.findings));
  assert.equal(result.scannedBytes, BigInt(data.length));
  assert.equal(summary(result).length, 0);
  return result;
}

function incomplete(data, reason, options) {
  const result = inspect(data, options);
  assert.equal(result.truncated, true);
  assert.equal(summary(result).length, 1);
  if (reason) assert.ok(reasons(result).includes(reason), JSON.stringify(result.findings));
  assert.ok(result.scannedBytes <= BigInt(data.length));
  return result;
}

test("public version, frozen ceilings and literal GLOBAL observations", () => {
  assert.equal(PICKLE_SCANNER_VERSION, "pickle-opcodes/1");
  assert.ok(Object.isFrozen(B));
  const result = complete(bytes("cposix\nsystem\n."));
  assert.deepEqual(imports(result), [{ opcode: "GLOBAL", module: "posix", name: "system" }]);
  assert.deepEqual(kinds(result), ["pickle-import", "pickle-dangerous-opcode"]);
  assert.equal(result.opcodeCount, 2);
});

const scalarFixtures = [
  ["protocol 0 NONE", bytes("N.")],
  ["protocol 0 INT", bytes("I-123\n.")],
  ["protocol 0 bool", bytes("I01\n.")],
  ["protocol 0 LONG", bytes("L+123456789012345678901234567890L\n.")],
  ["protocol 0 FLOAT", bytes("F-1.25e+10\n.")],
  ["protocol 0 Infinity", bytes("F-inf\n.")],
  ["protocol 0 NaN", bytes("Fnan\n.")],
  ["protocol 0 STRING", bytes("S'cnot_an_import\\nname\\nR.'\n.")],
  ["protocol 0 UNICODE", bytes("Va\\u0062\\U0001f600\n.")],
  ["protocol 1 BININT", bytes("J", le(-15, 4), ".")],
  ["protocol 1 BININT1", bytes("K", [255], ".")],
  ["protocol 1 BININT2", bytes("M", le(65535, 2), ".")],
  ["protocol 1 BINFLOAT", bytes("G", [0x3f, 0xf0, 0, 0, 0, 0, 0, 0], ".")],
  ["protocol 1 BINSTRING", bytes("T", le(6, 4), "cxx\nR.", ".")],
  ["protocol 1 SHORT_BINSTRING", bytes("U", [6], "cxx\nR.", ".")],
  ["protocol 1 BINUNICODE", bytes("X", le(6, 4), "cxx\nR.", ".")],
  ["protocol 2 LONG1", proto(2, [0x8a, 6], "cxx\nR.", ".")],
  ["protocol 2 LONG4", proto(2, [0x8b], le(6, 4), "cxx\nR.", ".")],
  ["protocol 2 true", proto(2, [0x88], ".")],
  ["protocol 2 false", proto(2, [0x89], ".")],
  ["protocol 3 BINBYTES", proto(3, "B", le(6, 4), "cxx\nR.", ".")],
  ["protocol 3 SHORT_BINBYTES", proto(3, "C", [6], "cxx\nR.", ".")],
  ["protocol 4 SHORT_BINUNICODE", proto(4, text("cxx\nR."), ".")],
  ["protocol 4 BINUNICODE8", proto(4, [0x8d], le(6, 8), "cxx\nR.", ".")],
  ["protocol 4 BINBYTES8", proto(4, [0x8e], le(6, 8), "cxx\nR.", ".")],
  ["protocol 5 BYTEARRAY8", proto(5, [0x96], le(6, 8), "cxx\nR.", ".")],
];
for (const [name, data] of scalarFixtures) {
  test(`${name}: opaque data is never parsed as opcodes, even one byte at a time`, () => {
    assert.deepEqual(complete(data, { chunkSize: 1 }), complete(data, { chunkSize: data.length }));
    assert.deepEqual(imports(complete(data)), []);
  });
}

test("all splits of framed STACK_GLOBAL, including multibyte UTF-8 and 8-byte frame length", () => {
  const data = frame(bytes(text("mód😀"), text("名"), [0x93], "."));
  const expected = complete(data);
  assert.deepEqual(imports(expected), [{ opcode: "STACK_GLOBAL", module: "mód😀", name: "名" }]);
  for (let split = 0; split <= data.length; split++) {
    const scanner = createPickleScanner(member(data.length), defaults);
    scanner.push(data.subarray(0, split));
    scanner.push(Buffer.alloc(0));
    scanner.push(data.subarray(split));
    assert.deepEqual(scanner.finish(), expected, `split ${split}`);
  }
});

test("operand bytes are copied only as bounded symbolic state, not retained chunk views", () => {
  const first = proto(4, text("pkg"));
  const last = bytes(text("call"), [0x93], ".");
  const scanner = createPickleScanner(member(first.length + last.length), defaults);
  scanner.push(first);
  first.fill(0);
  scanner.push(last);
  last.fill(0);
  assert.deepEqual(imports(scanner.finish()), [{ opcode: "STACK_GLOBAL", module: "pkg", name: "call" }]);
});

test("foreign and sliced byte views use their intrinsic lengths, including shadowed properties", () => {
  const foreign = vm.runInNewContext("new Uint8Array([78,46])");
  const scanner = createPickleScanner(member(2), defaults);
  scanner.push(foreign);
  assert.equal(scanner.finish().truncated, false);
  const sliced = bytes("xxxN.xxx").subarray(3, 5);
  Object.defineProperty(sliced, "byteLength", { value: 0 });
  Object.defineProperty(sliced, "length", { value: 0 });
  const other = createPickleScanner(member(2), defaults);
  other.push(sliced);
  assert.equal(other.finish().truncated, false);
  const oversized = createPickleScanner(member(2), { ...defaults, maxReadChunkBytes: 1 });
  assert.throws(() => oversized.push(sliced), RangeError);
  const string = proto(4, text("pkg"), text("name"), [0x93], ".");
  string.subarray = () => assert.fail("scanner must not call chunk methods");
  const symbolic = createPickleScanner(member(string.length), defaults);
  symbolic.push(string);
  assert.equal(imports(symbolic.finish())[0].module, "pkg");
});

test("memoized text survives PUT/GET, BINPUT/BINGET, LONG_BINPUT/LONG_BINGET and MEMOIZE", () => {
  const cases = [
    bytes("Vpkg\np12\n0Vcall\np99\n0g12\ng99\n", [0x93], "."),
    bytes(text("pkg"), "q", [12], "0", text("call"), "q", [99], "0h", [12], "h", [99], [0x93], "."),
    bytes(text("pkg"), "r", le(0xffff_ffff, 4), "0", text("call"), "r", le(123456, 4),
      "0j", le(0xffff_ffff, 4), "j", le(123456, 4), [0x93], "."),
    bytes(text("pkg"), [0x94], "0", text("call"), [0x94], "0h", [0], "h", [1], [0x93], "."),
  ];
  for (const body of cases) {
    const result = complete(proto(4, body), { chunkSize: 1 });
    assert.deepEqual(imports(result), [{ opcode: "STACK_GLOBAL", module: "pkg", name: "call" }]);
  }
});

test("memoized global callables retain literal references for reducer observations", () => {
  const result = incomplete(proto(4, "cposix\nsystem\n", [0x94], "0h", [0], ")R."), "dynamic-behavior");
  assert.deepEqual(imports(result), [{ opcode: "GLOBAL", module: "posix", name: "system" }]);
  assert.deepEqual(result.findings.filter((f) => f.kind === "pickle-dynamic").map((f) => JSON.parse(f.detail)),
    [{ opcode: "REDUCE", module: "posix", name: "system" }]);
});

test("MEMOIZE uses memo entry count, including sparse keys and overwrites", () => {
  // len({1:pkg}) is 1, so MEMOIZE overwrites slot 1 with call.
  const result = complete(proto(4, text("pkg"), "q", [1], "0", text("call"), [0x94], "0",
    text("pkg"), "h", [1], [0x93], "."));
  assert.equal(imports(result)[0].name, "call");
});

test("protocol 0 escaped strings and raw-unicode escapes remain inert literal names", () => {
  const fixtures = [
    [bytes("S'p\\x6bg'\nS'c\\141ll'\n", [0x93], "."), "pkg", "call"],
    [bytes("Vp\\u006bg\nVcall\n", [0x93], "."), "pkg", "call"],
    [bytes("V\\\\u0061\nVx\n", [0x93], "."), "\\\\u0061", "x"],
    [bytes("V\\\\\\u0061\nVx\n", [0x93], "."), "\\\\a", "x"],
    [bytes("V\\n\nVx\n", [0x93], "."), "\\n", "x"],
  ];
  for (const [body, module, name] of fixtures) {
    assert.deepEqual(imports(complete(proto(4, body))), [{ opcode: "STACK_GLOBAL", module, name }]);
  }
});

test("control characters and JavaScript-looking names are JSON data", () => {
  const module = "__proto__\u0000\r\";globalThis.pickleExecuted=true;//";
  const name = "constructor";
  const result = complete(proto(4, text(module), text(name), [0x93], "."));
  assert.deepEqual(imports(result), [{ opcode: "STACK_GLOBAL", module, name }]);
  assert.equal(Object.hasOwn(globalThis, "pickleExecuted"), false);
});

test("malicious-looking reducer is observed without importing or executing it", () => {
  const payload = bytes("cbuiltins\neval\n(S\"__import__('os').system('MUST_NOT_RUN')\"\ntR.");
  const result = incomplete(payload, "dynamic-behavior");
  assert.equal(result.scannedBytes, BigInt(payload.length));
  assert.deepEqual(imports(result), [{ opcode: "GLOBAL", module: "builtins", name: "eval" }]);
  assert.ok(result.findings.some((f) => f.kind === "pickle-dangerous-opcode" && JSON.parse(f.detail).opcode === "REDUCE"));
});

const dynamicFixtures = [
  ["INST", bytes("(iunknown_module\nClass\n.")],
  ["OBJ", bytes("(cunknown_module\nClass\no.")],
  ["NEWOBJ", proto(2, "cunknown_module\nClass\n)", [0x81], ".")],
  ["NEWOBJ_EX", proto(4, "cunknown_module\nClass\n)}", [0x92], ".")],
  ["BUILD", bytes("cunknown_module\nClass\n}b.")],
  ["EXT1", proto(2, [0x82, 1], ".")],
  ["EXT2", proto(2, [0x83], le(257, 2), ".")],
  ["EXT4", proto(2, [0x84], le(123456, 4), ".")],
  ["PERSID", bytes("Pnot-an-import\n.")],
  ["BINPERSID", bytes("NQ.")],
  ["NEXT_BUFFER", proto(5, [0x97, 0x98], ".")],
  ["STACK_GLOBAL", proto(4, "Pmodule\nPname\n", [0x93], ".")],
  ["APPEND", bytes("Pexternal-list\nNa.")],
  ["APPENDS", bytes("Pexternal-list\n(Ne.")],
  ["SETITEM", bytes("Pexternal-dict\nNNs.")],
  ["SETITEMS", bytes("Pexternal-dict\n(NNu.")],
  ["ADDITEMS", proto(4, "Pexternal-set\n(N", [0x90], ".")],
];
for (const [opcode, data] of dynamicFixtures) {
  test(`${opcode}: unresolved behavior has explicit dynamic and incomplete findings`, () => {
    const result = incomplete(data, "dynamic-behavior", { chunkSize: 1 });
    assert.equal(result.scannedBytes, BigInt(data.length));
    assert.ok(result.findings.some((f) => f.kind === "pickle-dynamic" && JSON.parse(f.detail).opcode === opcode));
  });
}

const containerFixtures = [
  bytes("(NNl."), bytes("(NNt."), bytes("(NNd."), bytes("]Na."), bytes("](NNe."),
  bytes("}NNs."), bytes("}(NNu."), bytes("(N1N."), bytes("N20."), bytes("(0N."),
  proto(2, "N", [0x85], "."), proto(2, "NN", [0x86], "."), proto(2, "NNN", [0x87], "."),
  proto(4, [0x8f], "(N", [0x90], "."), proto(4, "(NN", [0x91], "."),
  proto(5, "C", [1, 0], [0x98], "."),
];
test("container and mark stack effects preserve observations without materializing objects", () => {
  for (const data of containerFixtures) complete(data, { chunkSize: 1 });
});

test("multiple and zero-length frames, with unframed opcodes between frames", () => {
  const data = proto(4, [0x95], le(0, 8), "N0", [0x95], le(2, 8), "N0", [0x95], le(2, 8), "N.");
  complete(data, { chunkSize: 1 });
});

const malformedFixtures = [
  [bytes(), "missing-stop"], [bytes("N"), "missing-stop"], [bytes("."), "unbalanced-stop-stack"],
  [bytes("N.N"), "trailing-data"], [bytes("N.N."), "trailing-data"], [bytes("NN."), "unbalanced-stop-stack"],
  [bytes("(N."), "unbalanced-stop-stack"], [bytes("0."), "stack-underflow"],
  [bytes("1N."), "missing-mark"], [bytes("(2."), "stack-underflow"], [bytes("(Ns."), "stack-underflow"],
  [bytes("(Nd."), "malformed-mark-slice"], [bytes("}(Nu."), "malformed-mark-slice"],
  [bytes("NNa."), "invalid-operand-type"], [bytes("g0\n."), "missing-memo-entry"],
  [bytes("Np-1\n."), "malformed-memo-index"], [bytes("Np4294967296\n."), "memo-index-limit"],
  [bytes("Np+1\n."), "malformed-memo-index"], [bytes("p0\n."), "stack-underflow"],
  [bytes("I1z\n."), "malformed-number"], [bytes("L\n."), "malformed-number"],
  [bytes("F1e\n."), "malformed-number"], [bytes("Sbad\n."), "malformed-string"],
  [bytes("S'\\xqq'\n."), "malformed-string-escape"], [bytes("V\\uqqqq\n."), "malformed-unicode-escape"],
  [bytes("V\\U00110000\n."), "malformed-unicode-escape"], [bytes("c\nname\n."), "empty-import-name"],
  [bytes("cpkg\n\n."), "empty-import-name"], [bytes("c", [255], "\nx\n."), "invalid-or-unsupported-text"],
  [proto(4, [0x8c, 1, 255], "."), "invalid-or-unsupported-text"],
  [proto(4, "NN", [0x93], "."), "invalid-operand-type"],
  [proto(5, "N", [0x98], "."), "invalid-operand-type"],
  [proto(2, [0x82, 0], "."), "invalid-extension-code"],
  [proto(2, [0x84], le(-1, 4), "."), "invalid-extension-code"],
  [bytes("T", le(-1, 4)), "negative-operand-length"],
  [proto(2, [0x8b], le(-1, 4)), "negative-operand-length"],
  [proto(6, "N."), "unsupported-protocol"], [proto(4, [0x80, 4], "N."), "misplaced-protocol-header"],
  [bytes("N", [0x80, 4], "."), "misplaced-protocol-header"],
  [proto(2, [0x8c, 0], "."), "protocol-opcode-mismatch"],
  [bytes([0xff], "N."), "unsupported-opcode"],
];
for (const [i, [data, reason]] of malformedFixtures.entries()) {
  test(`malformed fixture ${i}: ${reason}`, () => incomplete(data, reason, { chunkSize: 1 }));
}

test("high-protocol opcodes without a header are structurally parsed with incomplete coverage", () => {
  incomplete(bytes([0x88], "."), "missing-protocol-header");
});

test("every nonempty proper prefix of scalar, import, framed and reducer fixtures is incomplete", () => {
  const fixtures = scalarFixtures.map(([, data]) => data).concat([
    bytes("cpkg\nname\n."), frame(bytes(text("pkg"), text("name"), [0x93], ".")),
    proto(4, text("pkg"), [0x94], "0h", [0], "Pname\n", [0x93], "."),
  ]);
  for (const data of fixtures) {
    for (let length = 1; length < data.length; length++) {
      const result = inspect(data.subarray(0, length), { chunkSize: 1 });
      assert.equal(result.truncated, true, `prefix ${length}/${data.length}: ${data.toString("hex")}`);
    }
  }
});

test("deterministic hostile byte mutations stay bounded and invariant across chunk partitions", () => {
  let seed = 0x51a71c;
  const next = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed; };
  const fixtures = [];
  for (let i = 0; i < 500; i++) {
    const data = Buffer.alloc(next() % 97);
    for (let j = 0; j < data.length; j++) data[j] = next() >>> 24;
    fixtures.push(data);
  }
  const valid = frame(bytes(text("pkg"), [0x94], "0h", [0], text("name"), [0x93], "."));
  for (let i = 0; i < valid.length; i++) {
    for (const replacement of [0, 10, 46, 0x80, 0x93, 0x95, 255]) {
      const data = Buffer.from(valid);
      data[i] = replacement;
      fixtures.push(data);
    }
  }
  for (const data of fixtures) {
    const result = inspect(data, { chunkSize: 1 });
    assert.deepEqual(inspect(data, { chunkSize: 23 }), result, data.toString("hex"));
    assert.ok(result.scannedBytes <= BigInt(data.length));
    assert.ok(result.opcodeCount <= B.maxOpcodes);
    assert.ok(Buffer.byteLength(JSON.stringify(result.findings)) <= B.maxFindingBytes);
    if (result.truncated) assert.equal(summary(result).length, 1);
    else assert.equal(data.at(-1), 46);
  }
});

test("truncated fields are also incomplete when the member still declares the original size", () => {
  const data = proto(4, text("module"), text("name"), [0x93], ".");
  for (let length = 0; length < data.length; length++) {
    incomplete(data.subarray(0, length), "member-size-mismatch", { declaredBytes: data.length });
  }
});

test("framing rejects crossing operands, nested frames, premature STOP and oversized declarations", () => {
  incomplete(proto(4, [0x95], le(1, 8), "K", [1], "."), "operand-crosses-frame");
  incomplete(proto(4, [0x95], le(2, 8), "Vx\n."), "operand-crosses-frame");
  incomplete(proto(4, [0x95], le(3, 8), "C", [2], "xx."), "operand-crosses-frame");
  incomplete(frame(bytes([0x95], le(0, 8), "N.")), "nested-frame");
  incomplete(frame(bytes("N.N")), "stop-before-frame-end");
  incomplete(proto(4, [0x95], le(100, 8), "N."), "declared-length-exceeds-member");
  incomplete(proto(4, [0x95], le(0xffff_ffff_ffff_ffffn, 8)), "frame-length-limit");
});

test("64-bit lengths are compared as bigint, before any allocation or payload work", () => {
  for (const opcode of [0x8d, 0x8e, 0x96]) {
    incomplete(proto(5, [opcode], le(0xffff_ffff_ffff_ffffn, 8)), "operand-length-limit");
    incomplete(proto(5, [opcode], le(2n ** 53n + 1n, 8)), "operand-length-limit");
    incomplete(proto(5, [opcode], le(100, 8), "."), "declared-length-exceeds-member");
  }
  incomplete(proto(3, "B", le(0x7fff_ffff, 4)), "operand-length-limit");
});

test("hard frame/operand length exact caps stream without blob copies; +1 is incomplete", () => {
  const block = Buffer.alloc(defaults.maxReadChunkBytes);
  const fixtures = [
    [proto(5, [0x96], le(B.maxOperandBytes, 8)), B.maxOperandBytes],
    [proto(4, [0x95], le(B.maxFrameBytes, 8), [0x8e], le(B.maxFrameBytes - 10n, 8)), B.maxFrameBytes - 10n],
  ];
  for (const [prefix, length] of fixtures) {
    const declaredBytes = BigInt(prefix.length) + length + 1n;
    const scanner = createPickleScanner(member(declaredBytes), { ...defaults, maxPickleScanBytes: declaredBytes });
    scanner.push(prefix);
    for (let left = length; left > 0n;) {
      const take = Number(left < BigInt(block.length) ? left : BigInt(block.length));
      scanner.push(block.subarray(0, take));
      left -= BigInt(take);
    }
    scanner.push(bytes("."));
    const result = scanner.finish();
    assert.equal(result.truncated, false, JSON.stringify(result.findings));
    assert.equal(result.scannedBytes, declaredBytes);
  }
  incomplete(proto(5, [0x96], le(B.maxOperandBytes + 1n, 8)), "operand-length-limit");
  incomplete(proto(4, [0x95], le(B.maxFrameBytes + 1n, 8)), "frame-length-limit");
});

test("maxPickleScanBytes exact cap, +1 input, split cap, and declared operand cap", () => {
  const data = bytes("cpkg\nname\n.");
  for (const chunkSize of [1, data.length]) {
    complete(data, { chunkSize, limits: { maxPickleScanBytes: BigInt(data.length) } });
    const result = incomplete(data, "scan-byte-limit", {
      chunkSize, limits: { maxPickleScanBytes: BigInt(data.length - 1) },
    });
    assert.equal(result.scannedBytes, BigInt(data.length - 1));
  }
  incomplete(bytes(data, "N"), "trailing-data", { limits: { maxPickleScanBytes: BigInt(data.length) } });
  incomplete(proto(3, "B", le(10, 4), Buffer.alloc(10), "."), "declared-length-exceeds-scan-limit", {
    limits: { maxPickleScanBytes: 16n },
  });
});

test("line length exact and +1 caps; global name limits report omission", () => {
  complete(bytes("I", "1".repeat(B.maxLineBytes), "\n."));
  incomplete(bytes("I", "1".repeat(B.maxLineBytes + 1), "\n."), "line-length-limit");
  complete(bytes("c", "a".repeat(B.maxTextBytes), "\nx\n."));
  const result = incomplete(bytes("c", "a".repeat(B.maxTextBytes + 1), "\nx\n."), "import-name-limit");
  assert.equal(summary(result)[0].omissions, true);
});

test("symbolic text exact and +1 caps, including UTF-8 byte width, report any omitted names", () => {
  for (const name of ["x".repeat(B.maxTextBytes), "é".repeat(B.maxTextBytes / 2)]) {
    const operand = bytes("X", le(Buffer.byteLength(name), 4), Buffer.from(name));
    assert.equal(imports(complete(proto(4, text("m"), operand, [0x93], ".")))[0].name, name);
  }
  const name = Buffer.from("x".repeat(B.maxTextBytes + 1));
  const result = incomplete(proto(4, text("m"), "X", le(name.length, 4), name, [0x93], "."), "symbolic-text-limit");
  assert.deepEqual(imports(result), []);
  assert.ok(kinds(result).includes("pickle-dynamic"));
  assert.equal(summary(result)[0].omissions, true);
});

test("legacy non-ASCII byte strings do not become invented import names", () => {
  incomplete(bytes("S'\\xff'\n."), "legacy-string-encoding");
  incomplete(bytes("U", [1, 255], "."), "legacy-string-encoding");
});

test("stack exact and +1 caps", () => {
  complete(bytes("N".repeat(B.maxStack), "0".repeat(B.maxStack - 1), "."));
  incomplete(bytes("N".repeat(B.maxStack + 1), "."), "stack-limit");
});

test("memo exact and +1 entry caps, with overwrite at the cap", () => {
  const writes = [];
  for (let i = 0; i < B.maxMemoEntries; i++) writes.push(bytes("r", le(i, 4)));
  complete(bytes("N", ...writes, "r", le(0, 4), "."));
  incomplete(bytes("N", ...writes, "r", le(B.maxMemoEntries, 4), "."), "memo-limit");
});

test("line count exact and +1 caps with a single reused memo entry", () => {
  const line = "p0\n";
  complete(bytes("N", line.repeat(B.maxLines), "."), { chunkSize: 65536 });
  incomplete(bytes("N", line.repeat(B.maxLines + 1), "."), "line-count-limit", { chunkSize: 65536 });
});

test("frame count exact and +1 caps without allocating declared payloads", () => {
  const emptyFrame = bytes([0x95], le(0, 8));
  const frames = Buffer.alloc(emptyFrame.length * B.maxFrames);
  for (let i = 0; i < B.maxFrames; i++) frames.set(emptyFrame, i * emptyFrame.length);
  complete(proto(4, frames, "N."), { chunkSize: 65536 });
  incomplete(proto(4, frames, emptyFrame, "N."), "frame-count-limit", { chunkSize: 65536 });
});

test("opcode and work limits stop tiny-instruction bombs", () => {
  const pairs = "N0".repeat((B.maxOpcodes - 2) / 2);
  const exact = bytes(pairs, "N.");
  assert.equal(complete(exact, { chunkSize: defaults.maxReadChunkBytes }).opcodeCount, B.maxOpcodes);
  const over = incomplete(bytes(pairs, "N0N."), "opcode-limit", { chunkSize: defaults.maxReadChunkBytes });
  assert.equal(over.opcodeCount, B.maxOpcodes);
  const longLine = "1".repeat(B.maxLineBytes);
  const bomb = bytes(("I" + longLine + "\n0").repeat(Math.ceil(B.maxWork / B.maxLineBytes) + 10), "N.");
  incomplete(bomb, "work-limit", { chunkSize: defaults.maxReadChunkBytes });
});

test("finding count and encoded-byte caps include an explicit omission summary below 32 KiB", () => {
  const repeated = bytes("cpkg\nname\n0".repeat(B.maxFindings), "N.");
  const controls = bytes("c", "\r\t\0".repeat(Math.floor(B.maxTextBytes / 3)), "\nname\n0");
  const byteHeavy = bytes(...Array.from({ length: 10 }, () => controls), "N.");
  for (const data of [repeated, byteHeavy]) {
    const result = incomplete(data, "finding-limit", { chunkSize: defaults.maxReadChunkBytes });
    assert.equal(summary(result)[0].omissions, true);
    assert.ok(result.findings.length <= B.maxFindings);
    assert.ok(Buffer.byteLength(JSON.stringify(result.findings)) <= B.maxFindingBytes);
    const checkpoint = { scannerVersion: PICKLE_SCANNER_VERSION, result: {
      ...result, scannedBytes: result.scannedBytes.toString(),
    } };
    assert.ok(Buffer.byteLength(JSON.stringify(checkpoint)) < 64 * 1024);
  }
});

test("member length changes are incomplete, independent of opcode validity", () => {
  incomplete(bytes("N."), "member-size-mismatch", { declaredBytes: 1 });
  incomplete(bytes("N"), "member-size-mismatch", { declaredBytes: 2 });
});

test("preflight invalid kind, length, limits and oversized chunks never open a stream", () => {
  const cannotOpen = () => assert.fail("opened invalid member");
  for (const kind of ["directory", "link", "special"]) {
    assert.throws(() => createPickleScanner(member(2, { kind, openStream: cannotOpen }), defaults), TypeError);
  }
  assert.throws(() => createPickleScanner(member(-1), defaults), TypeError);
  assert.throws(() => createPickleScanner(member(defaults.maxFileBytes + 1n), defaults),
    { code: "intake/entry-too-large" });
  assert.throws(() => createPickleScanner(member(2), { ...defaults, maxPickleScanBytes: 0n }),
    { code: "intake/limit-invalid" });
  const scanner = createPickleScanner(member(2), { ...defaults, maxReadChunkBytes: 1 });
  assert.throws(() => scanner.push(bytes("N.")), RangeError);
  for (const invalid of [null, "N", [78], new Uint16Array(1), new DataView(new ArrayBuffer(1))]) {
    assert.throws(() => scanner.push(invalid), TypeError);
  }
  scanner.push(bytes("N")); scanner.push(bytes("."));
  assert.equal(scanner.finish().truncated, false);
});

test("finish is single-use; feeds after finishing fail", () => {
  const scanner = createPickleScanner(member(2), defaults);
  scanner.push(bytes("N."));
  scanner.finish();
  assert.throws(() => scanner.finish(), /already finished/);
  assert.throws(() => scanner.push(Buffer.alloc(0)), /already finished/);
});

function streamed(data, { chunkSize = 3, declaredBytes = data.length, failRead, failCancel, token } = {}) {
  const calls = { open: 0, chunks: 0, bytes: 0, cancel: 0, returned: 0, reason: undefined };
  const input = member(declaredBytes, { openStream(receivedToken) {
    calls.open++;
    assert.equal(receivedToken, token);
    return {
      async *chunks() {
        calls.chunks++;
        try {
          for (let offset = 0; offset < data.length; offset += chunkSize) {
            if (failRead) throw failRead;
            const chunk = data.subarray(offset, offset + chunkSize);
            calls.bytes += chunk.length;
            yield chunk;
          }
        } finally { calls.returned++; }
      },
      async cancel(reason) { calls.cancel++; calls.reason = reason; if (failCancel) throw failCancel; },
    };
  } });
  return { input, calls };
}

test("standalone adapter opens once, consumes once and closes on success", async () => {
  const data = frame(bytes(text("pkg"), text("name"), [0x93], "."));
  const { input, calls } = streamed(data);
  assert.deepEqual(await scanPickle(input, defaults), complete(data));
  assert.deepEqual(calls, { open: 1, chunks: 1, bytes: data.length, cancel: 1, returned: 1, reason: undefined });
});

test("shared hash pass feeds scanner without rereading the member", async () => {
  const data = bytes("cpkg\nname\n.");
  const { input, calls } = streamed(data, { chunkSize: 1 });
  const scanner = createPickleScanner(input, defaults);
  const hash = createBoundedHash(data.length);
  const stream = input.openStream();
  try { for await (const chunk of stream.chunks()) { hash.update(chunk); scanner.push(chunk); } }
  finally { await stream.cancel(); }
  assert.equal(hash.finish(), createHash("sha256").update(data).digest("hex"));
  assert.deepEqual(scanner.finish(), complete(data));
  assert.equal(calls.open, 1);
  assert.equal(calls.bytes, data.length);
});

test("8/128 MiB sparse byte fixtures fit a 32 MiB child heap with flat bounded observations", async (t) => {
  const scratch = fileURLToPath(new URL("./scratch/", import.meta.url));
  await mkdir(scratch, { recursive: true });
  const directory = await mkdtemp(path.join(scratch, "pickle-sparse-"));
  try {
    const inputs = [];
    for (const payloadBytes of [8 * 1024 * 1024, 128 * 1024 * 1024]) {
      const file = path.join(directory, `${payloadBytes}.pkl`);
      const prefix = proto(4, [0x8e], le(payloadBytes, 8));
      const size = prefix.length + payloadBytes + 1;
      const handle = await open(file, "wx");
      try {
        await handle.write(prefix, 0, prefix.length, 0);
        await handle.write(bytes("."), 0, 1, size - 1);
        const stat = await handle.stat();
        assert.equal(stat.size, size);
        // On filesystems exposing block counts, prove these fixtures are sparse.
        if (typeof stat.blocks === "number") assert.ok(stat.blocks * 512 < size / 2);
      } finally { await handle.close(); }
      inputs.push({ file, size });
    }
    const script = `
      import { createReadStream } from 'node:fs';
      import { createPickleScanner } from ${JSON.stringify(new URL("../dist/intake/pickle.js", import.meta.url).href)};
      import { DEFAULT_INTAKE_LIMITS } from ${JSON.stringify(new URL("../dist/intake/policy.js", import.meta.url).href)};
      import { createBoundedHash } from ${JSON.stringify(new URL("../dist/verify/sha256.js", import.meta.url).href)};
      const observations = [];
      for (const { file, size } of JSON.parse(process.argv[1])) {
        const scanner = createPickleScanner({ path: 'sparse.pkl', kind: 'file', declaredBytes: BigInt(size) }, DEFAULT_INTAKE_LIMITS);
        const hash = createBoundedHash(size);
        let peakHeap = 0, peakRss = 0, reads = 0;
        for await (const chunk of createReadStream(file, { highWaterMark: 65536 })) {
          hash.update(chunk);
          scanner.push(chunk);
          const memory = process.memoryUsage();
          peakHeap = Math.max(peakHeap, memory.heapUsed);
          peakRss = Math.max(peakRss, memory.rss);
          reads++;
        }
        const result = scanner.finish();
        observations.push({ size, peakHeap, peakRss, reads, hashBytes: hash.bytesRead, digest: hash.finish(),
          scannedBytes: result.scannedBytes.toString(), truncated: result.truncated, findings: result.findings });
      }
      console.log(JSON.stringify(observations));
    `;
    const child = spawnSync(process.execPath,
      ["--max-old-space-size=32", "--input-type=module", "--eval", script, JSON.stringify(inputs)],
      { encoding: "utf8", timeout: 60_000, maxBuffer: 1024 * 1024 });
    assert.equal(child.status, 0, child.stderr || child.error?.message);
    const observations = JSON.parse(child.stdout);
    for (const item of observations) {
      assert.equal(item.truncated, false);
      assert.deepEqual(item.findings, []);
      assert.equal(item.hashBytes, item.size);
      assert.equal(item.scannedBytes, String(item.size));
      assert.match(item.digest, /^[0-9a-f]{64}$/);
      assert.ok(item.peakHeap < 32 * 1024 * 1024);
      assert.ok(item.peakRss < 128 * 1024 * 1024, JSON.stringify(observations));
    }
    assert.ok(observations[1].peakHeap - observations[0].peakHeap < 8 * 1024 * 1024);
    assert.ok(observations[1].peakRss - observations[0].peakRss < 48 * 1024 * 1024);
    t.diagnostic(JSON.stringify(observations.map(({ digest, ...item }) => item)));
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("adapter stops early at scan bounds and always closes the iterator and stream", async () => {
  const data = bytes("N0".repeat(100), "N.");
  for (const chunkSize of [1, 2, 3]) {
    const { input, calls } = streamed(data, { chunkSize });
    const result = await scanPickle(input, { ...defaults, maxPickleScanBytes: 2n });
    assert.equal(result.truncated, true);
    assert.equal(result.scannedBytes, 2n);
    assert.equal(calls.bytes, Math.ceil(2 / chunkSize) * chunkSize);
    assert.equal(calls.open, 1);
    assert.equal(calls.returned, 1);
    assert.equal(calls.cancel, 1);
  }
});

test("adapter checks EOF after STOP; a source growing in another chunk is incomplete", async () => {
  const { input, calls } = streamed(bytes("N.N"), { chunkSize: 2, declaredBytes: 2 });
  const result = await scanPickle(input, defaults);
  assert.equal(result.truncated, true);
  assert.ok(reasons(result).includes("member-size-mismatch"));
  assert.equal(calls.bytes, 3);
  assert.equal(calls.cancel, 1);
});

test("adapter propagates read errors and preserves them when cleanup also fails", async () => {
  const failure = new Error("changed during read");
  const { input, calls } = streamed(bytes("N."), { failRead: failure, failCancel: new Error("cleanup") });
  await assert.rejects(scanPickle(input, defaults), (error) => error === failure);
  assert.equal(calls.cancel, 1);
  assert.equal(calls.reason, failure);
  const cleanup = new Error("cleanup failed");
  await assert.rejects(scanPickle(streamed(bytes("N."), { failCancel: cleanup }).input, defaults),
    (error) => error === cleanup);
  await assert.rejects(scanPickle(member(2), defaults), /no byte stream/);
});

test("cancellation checked before opening, between pushes, during work and on finish", async () => {
  const cancelled = new Error("cancelled");
  let checks = 0;
  let stopAt = Infinity;
  const token = { get isCancelled() { return checks >= stopAt; }, throwIfCancelled() {
    if (++checks >= stopAt) throw cancelled;
  } };
  const scanner = createPickleScanner(member(2), defaults, token);
  scanner.push(bytes("N"));
  stopAt = checks + 1;
  assert.throws(() => scanner.push(bytes(".")), (error) => error === cancelled);
  assert.throws(() => scanner.finish(), (error) => error === cancelled);
  const beforeOpen = streamed(bytes("N."), { token });
  await assert.rejects(scanPickle(beforeOpen.input, defaults, token), (error) => error === cancelled);
  assert.equal(beforeOpen.calls.open, 0);
  checks = 0; stopAt = 4;
  const data = bytes("N0".repeat(2000), "N.");
  const duringRead = streamed(data, { chunkSize: data.length, token });
  await assert.rejects(scanPickle(duringRead.input, defaults, token), (error) => error === cancelled);
  assert.equal(duringRead.calls.cancel, 1);
  assert.equal(duringRead.calls.returned, 1);
});

test("runtime imports only built-ins and intake modules, with no execution or file opening primitives", () => {
  const source = readFileSync(new URL("../dist/intake/pickle.js", import.meta.url), "utf8");
  const specifiers = [...source.matchAll(/from\s+["']([^"']+)["']/g)].map((match) => match[1]);
  assert.deepEqual([...new Set(specifiers)].sort(), ["./policy.js", "node:util/types"]);
  assert.doesNotMatch(source, /\b(?:eval|require|Function|spawn|execFile|createReadStream|readFile)\s*\(/);
  assert.doesNotMatch(source, /\bimport\s*\(/);
});
