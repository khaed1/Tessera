/**
 * Bounded, static pickle observations. This is neither an unpickler nor a
 * safety validator. No names are resolved and no pickle callable is invoked.
 *
 * Disposition mapper contract (versioned by PICKLE_SCANNER_VERSION):
 * - pickle-import.detail is JSON { opcode, module, name }. These are inert,
 *   literal names, before Python compatibility aliases or attribute lookup.
 * - pickle-dangerous-opcode records an opcode which could invoke an import,
 *   callable, state hook or external resolver in an actual unpickler. It is an
 *   observation about that instruction, not a verdict about the package.
 * - pickle-dynamic records a construction/resolver whose behavior this static
 *   scanner does not interpret. Optional module/name identify a literal
 *   callable reference, never a call result or a resolved Python object.
 * - pickle-incomplete is a single final summary of omitted observations,
 *   unsupported/malformed structure, resource limits or dynamic behavior.
 *   `truncated` is true for ANY such coverage gap, including a fully consumed
 *   stream with dynamic behavior. Absence of findings is never a safety claim.
 *
 * scannedBytes counts consumed opcode/operand bytes (including skipped blob
 * bytes), not bytes merely supplied after scanning stopped. opcodeCount counts
 * encountered opcode bytes, including an unsupported or incomplete opcode.
 * Exactly one STOP at the declared end and a balanced symbolic stack are
 * required for complete structural coverage. Concatenated pickles are trailing
 * data. Callers must still hash/validate the entire member in the shared pass.
 *
 * Findings serialize to at most 32 KiB, leaving room in a 64 KiB checkpoint
 * for counters and the surrounding per-member observation. Larger aggregate
 * checkpoints remain the orchestrator's responsibility. All omissions are
 * reported; callers must preserve the summary and `truncated` flag.
 */

import { isUint8Array } from "node:util/types";
import { assertValidLimits, IntakeError } from "./policy.js";
import type { IntakeLimits } from "./policy.js";
import type {
  CancellationToken, ChunkFedScanner, IntakeMember, IntakeScanFinding,
  PickleScanResult, ScanPickle,
} from "./ports.js";

export const PICKLE_SCANNER_VERSION = "pickle-opcodes/1";

/**
 * Independent hard ceilings, in addition to the configurable byte/chunk caps.
 * Blobs are skipped, never allocated. 256 MiB matches the policy's default
 * scan cap. Small symbolic ceilings keep heap independent of member size;
 * work/line/frame caps also stop tiny-instruction and metadata bombs.
 */
export const PICKLE_SCANNER_BOUNDS = Object.freeze({
  maxOpcodes: 1_000_000,
  maxWork: 4_000_000,
  maxLines: 65_536,
  maxLineBytes: 4096,
  maxTextBytes: 1024,
  maxOperandBytes: 256n * 1024n * 1024n,
  maxFrameBytes: 256n * 1024n * 1024n,
  maxFrames: 65_536,
  maxStack: 4096,
  maxMemoEntries: 4096,
  maxMemoIndex: 0xffff_ffff,
  maxFindings: 128,
  maxFindingBytes: 32 * 1024,
});

const B = PICKLE_SCANNER_BOUNDS;
const SUMMARY_RESERVE = 4096;
type ValueKind = "unknown" | "mark" | "text" | "global" | "number" | "bool" |
  "none" | "bytes" | "bytearray" | "buffer" | "list" | "tuple" | "dict" | "set" | "frozenset";
type Value = { readonly kind: ValueKind; readonly text?: string; readonly module?: string; readonly name?: string };
const UNKNOWN: Value = Object.freeze({ kind: "unknown" });
const MARK: Value = Object.freeze({ kind: "mark" });
const value = (kind: ValueKind): Value => ({ kind });

type Operand = "none" | "line" | "pair" | "u1" | "u2" | "u4" | "u8" | "i4" | "float8";
interface Op { readonly name: string; readonly protocol: number; readonly operand: Operand }
const OPS = new Map<number, Op>();
function ops(protocol: number, operand: Operand, entries: readonly (readonly [number | string, string])[]): void {
  for (const [code, name] of entries) {
    OPS.set(typeof code === "string" ? code.charCodeAt(0) : code, { name, protocol, operand });
  }
}
ops(0, "none", [["N", "NONE"], ["a", "APPEND"], ["l", "LIST"], ["t", "TUPLE"], ["d", "DICT"],
  ["s", "SETITEM"], ["0", "POP"], ["2", "DUP"], ["(", "MARK"], ["R", "REDUCE"], ["b", "BUILD"], [".", "STOP"]]);
ops(0, "line", [["I", "INT"], ["L", "LONG"], ["S", "STRING"], ["V", "UNICODE"], ["F", "FLOAT"],
  ["g", "GET"], ["p", "PUT"], ["P", "PERSID"]]);
ops(0, "pair", [["c", "GLOBAL"], ["i", "INST"]]);
ops(1, "none", [["]", "EMPTY_LIST"], ["e", "APPENDS"], [")", "EMPTY_TUPLE"], ["}", "EMPTY_DICT"],
  ["u", "SETITEMS"], ["1", "POP_MARK"], ["o", "OBJ"], ["Q", "BINPERSID"]]);
ops(1, "u1", [["K", "BININT1"], ["U", "SHORT_BINSTRING"], ["h", "BINGET"], ["q", "BINPUT"]]);
ops(1, "u2", [["M", "BININT2"]]);
ops(1, "u4", [["X", "BINUNICODE"], ["j", "LONG_BINGET"], ["r", "LONG_BINPUT"]]);
ops(1, "i4", [["J", "BININT"], ["T", "BINSTRING"]]);
ops(1, "float8", [["G", "BINFLOAT"]]);
ops(2, "none", [[0x88, "NEWTRUE"], [0x89, "NEWFALSE"], [0x85, "TUPLE1"], [0x86, "TUPLE2"],
  [0x87, "TUPLE3"], [0x81, "NEWOBJ"]]);
ops(2, "u1", [[0x8a, "LONG1"], [0x82, "EXT1"], [0x80, "PROTO"]]);
ops(2, "u2", [[0x83, "EXT2"]]);
ops(2, "i4", [[0x8b, "LONG4"], [0x84, "EXT4"]]);
ops(3, "u4", [["B", "BINBYTES"]]);
ops(3, "u1", [["C", "SHORT_BINBYTES"]]);
ops(4, "none", [[0x8f, "EMPTY_SET"], [0x90, "ADDITEMS"], [0x91, "FROZENSET"], [0x93, "STACK_GLOBAL"],
  [0x94, "MEMOIZE"], [0x92, "NEWOBJ_EX"]]);
ops(4, "u1", [[0x8c, "SHORT_BINUNICODE"]]);
ops(4, "u8", [[0x8d, "BINUNICODE8"], [0x8e, "BINBYTES8"], [0x95, "FRAME"]]);
ops(5, "none", [[0x97, "NEXT_BUFFER"], [0x98, "READONLY_BUFFER"]]);
ops(5, "u8", [[0x96, "BYTEARRAY8"]]);

/** Headerless protocols can start with any opcode, even under a tensor-like name. */
export function startsWithPickleOpcode(bytes: Uint8Array): boolean {
  return bytes.length > 0 && OPS.has(bytes[0]);
}

type Pending =
  | { kind: "fixed"; op: Op; need: number; bytes: number[] }
  | { kind: "line"; op: Op; bytes: number[]; first?: string }
  | { kind: "payload"; op: Op; left: bigint; capture?: Uint8Array; used: number };

class ScanHalt extends Error {}

/** UTF-8 decoder is deliberately strict; unsupported encodings fail closed. */
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
// Match the shared digest's intrinsic accounting: shadowed view properties
// must not make the scanner and hash pass observe different byte lengths.
const typedArrayByteLength = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype) as object, "byteLength",
)?.get as (this: Uint8Array) => number;
const little = (bytes: readonly number[]): bigint => {
  let result = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) result = (result << 8n) | BigInt(bytes[i]);
  return result;
};

class PickleScanner implements ChunkFedScanner<PickleScanResult> {
  private readonly byteLimit: bigint;
  private readonly chunkLimit: number;
  private readonly declaredBytes: bigint;
  private scanned = 0n;
  private received = 0n;
  private opcodeCount = 0;
  private work = 0;
  private lines = 0;
  private frames = 0;
  private protocol: number | undefined;
  private frameEnd: bigint | undefined;
  private pending: Pending | undefined;
  private readonly stack: Value[] = [];
  private readonly marks: number[] = [];
  private readonly memo = new Map<number, Value>();
  private readonly findings: IntakeScanFinding[] = [];
  private findingBytes = 2; // JSON array brackets
  private readonly reasons = new Set<string>();
  private omitted = false;
  private halted = false;
  private stopped = false;
  private finished = false;

  constructor(member: IntakeMember, limits: IntakeLimits, private readonly token?: CancellationToken) {
    token?.throwIfCancelled();
    assertValidLimits(limits);
    if (member.kind !== "file" || typeof member.declaredBytes !== "bigint" || member.declaredBytes < 0n) {
      throw new TypeError("pickle scanner requires a file with a non-negative declared size");
    }
    if (member.declaredBytes > limits.maxFileBytes) {
      throw new IntakeError("intake/entry-too-large", "pickle member exceeds maxFileBytes");
    }
    this.declaredBytes = member.declaredBytes;
    this.byteLimit = limits.maxPickleScanBytes;
    this.chunkLimit = limits.maxReadChunkBytes;
  }

  /** The adapter may stop on an explicit coverage gap, but verifies EOF after a valid STOP. */
  get needsInput(): boolean { return !this.halted; }

  private tick(amount = 1): void {
    this.work += amount;
    if (this.work > B.maxWork) this.fail("work-limit");
    if ((this.work & 1023) === 0 || amount > 1) this.token?.throwIfCancelled();
  }

  private fail(reason: string): never { throw new ScanHalt(reason); }
  private incomplete(reason: string, omitted = false): void {
    this.reasons.add(reason);
    this.omitted ||= omitted;
  }

  private finding(kind: string, detail: object): void {
    const finding = { kind, detail: JSON.stringify(detail) };
    const bytes = Buffer.byteLength(JSON.stringify(finding), "utf8") + (this.findings.length ? 1 : 0);
    if (this.findings.length >= B.maxFindings - 1 || this.findingBytes + bytes > B.maxFindingBytes - SUMMARY_RESERVE) {
      this.omitted = true;
      this.fail("finding-limit");
    }
    this.findings.push(finding);
    this.findingBytes += bytes;
  }

  private dangerous(op: Op): void { this.finding("pickle-dangerous-opcode", { opcode: op.name }); }
  private dynamic(op: Op, callable?: Value): void {
    this.finding("pickle-dynamic", callable?.kind === "global"
      ? { opcode: op.name, module: callable.module, name: callable.name }
      : { opcode: op.name, reference: "unresolved" });
    this.incomplete("dynamic-behavior");
  }

  private text(text: string): Value {
    if (Buffer.byteLength(text, "utf8") > B.maxTextBytes) {
      this.incomplete("symbolic-text-limit", true);
      return UNKNOWN;
    }
    return { kind: "text", text };
  }

  private pushValue(item: Value): void {
    this.tick();
    if (this.stack.length >= B.maxStack) this.fail("stack-limit");
    if (item.kind === "mark") this.marks.push(this.stack.length);
    this.stack.push(item);
  }

  private top(): Value {
    const item = this.stack[this.stack.length - 1];
    if (!item || item.kind === "mark") this.fail("stack-underflow");
    return item;
  }

  private pop(): Value {
    const item = this.top();
    this.stack.pop();
    return item;
  }

  private marked(minimum = 0, pairs = false): { first?: Value; count: number } {
    const mark = this.marks.pop();
    if (mark === undefined) this.fail("missing-mark");
    const count = this.stack.length - mark - 1;
    if (count < minimum || (pairs && count % 2 !== 0)) this.fail("malformed-mark-slice");
    const first = this.stack[mark + 1];
    this.tick(count + 1);
    this.stack.length = mark;
    return { first, count };
  }

  private requireType(item: Value, kind: ValueKind): void {
    if (item.kind !== kind && item.kind !== "unknown") this.fail("invalid-operand-type");
  }

  private index(text: string): number {
    if (!/^\d+$/.test(text)) this.fail("malformed-memo-index");
    const index = BigInt(text);
    if (index > BigInt(B.maxMemoIndex)) this.fail("memo-index-limit");
    return Number(index);
  }

  private memoPut(index: number): void {
    this.tick();
    const item = this.top();
    if (!this.memo.has(index) && this.memo.size >= B.maxMemoEntries) this.fail("memo-limit");
    this.memo.set(index, item);
  }

  private memoGet(index: number): void {
    this.tick();
    const item = this.memo.get(index);
    if (!item) this.fail("missing-memo-entry");
    this.pushValue(item);
  }

  private importReference(op: Op, module: string, name: string): Value {
    if (!module || !name) this.fail("empty-import-name");
    this.finding("pickle-import", { opcode: op.name, module, name });
    this.dangerous(op);
    return { kind: "global", module, name };
  }

  private begin(op: Op): void {
    if (op.name !== "PROTO" && this.protocol !== undefined && op.protocol > this.protocol) {
      this.fail("protocol-opcode-mismatch");
    }
    if (op.name !== "PROTO" && op.protocol >= 2 && this.protocol === undefined) {
      this.incomplete("missing-protocol-header");
    }
    if (op.operand === "none") { this.noOperand(op); return; }
    if (op.operand === "line" || op.operand === "pair") {
      this.pending = { kind: "line", op, bytes: [] };
      return;
    }
    const need = op.operand === "u1" ? 1 : op.operand === "u2" ? 2 :
      op.operand === "u8" || op.operand === "float8" ? 8 : 4;
    this.checkFrame(BigInt(need));
    this.pending = { kind: "fixed", op, need, bytes: [] };
  }

  private noOperand(op: Op): void {
    switch (op.name) {
      case "MARK": this.pushValue(MARK); return;
      case "POP":
        if (this.stack.length === 0) this.fail("stack-underflow");
        if (this.stack.pop()!.kind === "mark") this.marks.pop();
        return;
      case "POP_MARK": this.marked(); return;
      case "DUP": this.pushValue(this.top()); return;
      case "NONE": this.pushValue(value("none")); return;
      case "NEWTRUE": case "NEWFALSE": this.pushValue(value("bool")); return;
      case "EMPTY_LIST": this.pushValue(value("list")); return;
      case "EMPTY_TUPLE": this.pushValue(value("tuple")); return;
      case "EMPTY_DICT": this.pushValue(value("dict")); return;
      case "EMPTY_SET": this.pushValue(value("set")); return;
      case "LIST": case "TUPLE": case "DICT": case "FROZENSET":
        this.marked(0, op.name === "DICT");
        this.pushValue(value(op.name === "LIST" ? "list" : op.name === "TUPLE" ? "tuple" :
          op.name === "DICT" ? "dict" : "frozenset"));
        return;
      case "TUPLE1": case "TUPLE2": case "TUPLE3": {
        const count = Number(op.name.slice(-1));
        for (let i = 0; i < count; i++) this.pop();
        this.pushValue(value("tuple"));
        return;
      }
      case "APPEND": case "SETITEM":
        this.pop();
        if (op.name === "SETITEM") this.pop();
        this.mutate(op, op.name === "APPEND" ? "list" : "dict");
        return;
      case "APPENDS": case "SETITEMS": case "ADDITEMS":
        this.marked(0, op.name === "SETITEMS");
        this.mutate(op, op.name === "APPENDS" ? "list" : op.name === "SETITEMS" ? "dict" : "set");
        return;
      case "MEMOIZE": this.memoPut(this.memo.size); return;
      case "STACK_GLOBAL": {
        const name = this.pop();
        const module = this.pop();
        this.requireType(name, "text");
        this.requireType(module, "text");
        if (name.kind === "text" && module.kind === "text") {
          this.pushValue(this.importReference(op, module.text!, name.text!));
        } else {
          this.dangerous(op);
          this.dynamic(op);
          this.pushValue(UNKNOWN);
        }
        return;
      }
      case "REDUCE": case "NEWOBJ": case "NEWOBJ_EX": {
        if (op.name === "NEWOBJ_EX") this.requireType(this.pop(), "dict");
        this.requireType(this.pop(), "tuple");
        const callable = this.pop();
        this.dangerous(op);
        this.dynamic(op, callable);
        this.pushValue(UNKNOWN);
        return;
      }
      case "BUILD": {
        this.pop();
        const instance = this.pop();
        this.dangerous(op);
        this.dynamic(op, instance);
        this.pushValue(UNKNOWN);
        return;
      }
      case "OBJ": {
        const { first } = this.marked(1);
        this.dangerous(op);
        this.dynamic(op, first);
        this.pushValue(UNKNOWN);
        return;
      }
      case "BINPERSID": this.pop(); this.external(op); return;
      case "NEXT_BUFFER": this.external(op); return;
      case "READONLY_BUFFER": {
        const item = this.pop();
        if (!["unknown", "buffer", "bytes", "bytearray"].includes(item.kind)) this.fail("invalid-operand-type");
        this.pushValue(value("buffer"));
        return;
      }
      case "STOP":
        if (this.stack.length !== 1 || this.marks.length !== 0) this.fail("unbalanced-stop-stack");
        this.pop();
        this.stopped = true;
        if (this.frameEnd !== undefined && this.scanned !== this.frameEnd) this.fail("stop-before-frame-end");
        if (this.scanned !== this.declaredBytes) this.fail("trailing-data");
        return;
      default: this.fail("unsupported-opcode");
    }
  }

  private mutate(op: Op, kind: ValueKind): void {
    const target = this.top();
    this.requireType(target, kind);
    if (target.kind === "unknown") { this.dangerous(op); this.dynamic(op); }
  }

  private external(op: Op): void {
    if (op.name !== "NEXT_BUFFER") this.dangerous(op);
    this.dynamic(op);
    this.pushValue(op.name === "NEXT_BUFFER" ? value("buffer") : UNKNOWN);
  }

  private fixed(op: Op, bytes: number[]): void {
    let n = little(bytes);
    if (op.operand === "i4" && n >= 0x8000_0000n) n -= 0x1_0000_0000n;
    switch (op.name) {
      case "PROTO":
        if (this.opcodeCount !== 1 || this.protocol !== undefined) this.fail("misplaced-protocol-header");
        if (n > 5n) this.fail("unsupported-protocol");
        this.protocol = Number(n);
        return;
      case "FRAME":
        if (this.frameEnd !== undefined) this.fail("nested-frame");
        if (++this.frames > B.maxFrames) this.fail("frame-count-limit");
        if (n > B.maxFrameBytes) this.fail("frame-length-limit");
        this.checkLength(n);
        this.frameEnd = this.scanned + n;
        return;
      case "BINGET": case "LONG_BINGET": this.memoGet(Number(n)); return;
      case "BINPUT": case "LONG_BINPUT": this.memoPut(Number(n)); return;
      case "EXT1": case "EXT2": case "EXT4":
        if (n <= 0n) this.fail("invalid-extension-code");
        this.external(op);
        return;
      case "BININT": case "BININT1": case "BININT2": case "BINFLOAT":
        this.pushValue(value("number"));
        return;
      default: this.payload(op, n); return;
    }
  }

  private checkFrame(length: bigint): void {
    if (this.frameEnd !== undefined && this.scanned + length > this.frameEnd) this.fail("operand-crosses-frame");
  }

  private checkLength(length: bigint): void {
    if (length < 0n) this.fail("negative-operand-length");
    if (length > this.byteLimit - this.scanned) this.fail("declared-length-exceeds-scan-limit");
    if (length > this.declaredBytes - this.scanned) this.fail("declared-length-exceeds-member");
    this.checkFrame(length);
  }

  private payload(op: Op, length: bigint): void {
    if (length > B.maxOperandBytes) this.fail("operand-length-limit");
    this.checkLength(length);
    const isText = ["BINUNICODE", "SHORT_BINUNICODE", "BINUNICODE8", "BINSTRING", "SHORT_BINSTRING"].includes(op.name);
    if (isText && length > BigInt(B.maxTextBytes)) this.incomplete("symbolic-text-limit", true);
    const pending: Pending = {
      kind: "payload", op, left: length, used: 0,
      capture: isText && length <= BigInt(B.maxTextBytes) ? new Uint8Array(Number(length)) : undefined,
    };
    if (length === 0n) this.payloadDone(pending);
    else this.pending = pending;
  }

  private payloadDone(p: Extract<Pending, { kind: "payload" }>): void {
    const name = p.op.name;
    if (name === "LONG1" || name === "LONG4") this.pushValue(value("number"));
    else if (name === "BINBYTES" || name === "SHORT_BINBYTES" || name === "BINBYTES8") this.pushValue(value("bytes"));
    else if (name === "BYTEARRAY8") this.pushValue(value("bytearray"));
    else if (!p.capture) this.pushValue(UNKNOWN);
    else {
      const legacy = name === "BINSTRING" || name === "SHORT_BINSTRING";
      if (legacy && p.capture.some((byte) => byte > 127)) {
        this.incomplete("legacy-string-encoding", true);
        this.pushValue(UNKNOWN);
      } else this.pushValue(this.text(legacy ? Buffer.from(p.capture).toString("ascii") : this.decode(p.capture)));
    }
  }

  private decode(bytes: Uint8Array): string {
    try { return utf8.decode(bytes); }
    catch { return this.fail("invalid-or-unsupported-text"); }
  }

  private line(p: Extract<Pending, { kind: "line" }>): void {
    if (++this.lines > B.maxLines) this.fail("line-count-limit");
    const bytes = Uint8Array.from(p.bytes);
    const raw = Buffer.from(bytes).toString("latin1");
    switch (p.op.name) {
      case "GLOBAL": case "INST": {
        const text = this.decode(bytes);
        if (Buffer.byteLength(text, "utf8") > B.maxTextBytes) this.fail("import-name-limit");
        if (p.first === undefined) {
          this.pending = { kind: "line", op: p.op, bytes: [], first: text };
          return;
        }
        const reference = this.importReference(p.op, p.first, text);
        if (p.op.name === "INST") {
          this.marked();
          this.dynamic(p.op, reference);
          this.pushValue(UNKNOWN);
        } else this.pushValue(reference);
        return;
      }
      case "PUT": this.memoPut(this.index(raw)); return;
      case "GET": this.memoGet(this.index(raw)); return;
      case "INT": case "LONG":
        if (!(p.op.name === "LONG" ? /^[+-]?\d+L?$/ : /^[+-]?\d+$/).test(raw)) this.fail("malformed-number");
        this.pushValue(value(p.op.name === "INT" && (raw === "00" || raw === "01") ? "bool" : "number"));
        return;
      case "FLOAT":
        if (!/^[+-]?(?:(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?|inf(?:inity)?|nan)$/i.test(raw)) this.fail("malformed-number");
        this.pushValue(value("number"));
        return;
      case "UNICODE": this.pushValue(this.text(this.rawUnicode(raw))); return;
      case "STRING": this.pushValue(this.quotedString(raw)); return;
      case "PERSID": this.external(p.op); return;
      default: this.fail("unsupported-line-operand");
    }
  }

  /** Protocol 0's raw-unicode-escape, without eval or a general codec runtime. */
  private rawUnicode(raw: string): string {
    let text = "";
    for (let i = 0; i < raw.length; i++) {
      if (raw[i] !== "\\") { text += raw[i]; continue; }
      let end = i;
      while (raw[end] === "\\") end++;
      const count = end - i;
      const digits = raw[end] === "u" ? 4 : raw[end] === "U" ? 8 : 0;
      if (count % 2 === 0 || digits === 0) {
        text += "\\".repeat(count);
        i = end - 1;
        continue;
      }
      const hex = raw.slice(end + 1, end + 1 + digits);
      if (hex.length !== digits || !/^[0-9a-f]+$/i.test(hex)) this.fail("malformed-unicode-escape");
      const code = Number.parseInt(hex, 16);
      if (code > 0x10ffff) this.fail("malformed-unicode-escape");
      text += "\\".repeat(count - 1) + String.fromCodePoint(code);
      i = end + digits;
    }
    return text;
  }

  /** The legacy STRING operand is a quoted byte literal, not JavaScript/Python source. */
  private quotedString(raw: string): Value {
    const quote = raw[0];
    if ((quote !== "'" && quote !== '"') || raw.length < 2 || raw.at(-1) !== quote) this.fail("malformed-string");
    let text = "";
    const end = raw.length - 1;
    for (let i = 1; i < end; i++) {
      let char = raw[i];
      if (char === "\\") {
        if (++i >= end) this.fail("malformed-string-escape");
        char = raw[i];
        const escapes: Readonly<Record<string, string>> = {
          "\\": "\\", "'": "'", '"': '"', a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v",
        };
        if (Object.hasOwn(escapes, char)) text += escapes[char];
        else if (char === "x") {
          const hex = raw.slice(i + 1, i + 3);
          if (hex.length !== 2 || !/^[0-9a-f]{2}$/i.test(hex) || i + 2 >= end) this.fail("malformed-string-escape");
          text += String.fromCharCode(Number.parseInt(hex, 16));
          i += 2;
        } else if (/[0-7]/.test(char)) {
          let octal = char;
          while (octal.length < 3 && i + 1 < end && /[0-7]/.test(raw[i + 1])) octal += raw[++i];
          text += String.fromCharCode(Number.parseInt(octal, 8) & 255);
        } else text += "\\" + char;
      } else text += char;
    }
    if ([...text].some((char) => char.charCodeAt(0) > 127)) {
      this.incomplete("legacy-string-encoding", true);
      return UNKNOWN;
    }
    return this.text(text);
  }

  push(chunk: Uint8Array): void {
    this.token?.throwIfCancelled();
    if (this.finished) throw new Error("pickle scanner already finished");
    if (!isUint8Array(chunk)) throw new TypeError("pickle scanner requires Uint8Array chunks");
    const length = typedArrayByteLength.call(chunk);
    if (length > this.chunkLimit) throw new RangeError("pickle chunk exceeds maxReadChunkBytes");
    this.received += BigInt(length);
    if (this.halted) return;
    try {
      this.tick();
      if (this.received > this.declaredBytes) this.fail("member-size-mismatch");
      let offset = 0;
      while (offset < length) {
        if (this.stopped) this.fail("trailing-data");
        if (this.scanned >= this.byteLimit) this.fail("scan-byte-limit");
        if (this.frameEnd === this.scanned) {
          if (this.pending) this.fail("operand-crosses-frame");
          this.frameEnd = undefined;
        }
        const p = this.pending;
        if (p?.kind === "payload") {
          const take = Number([p.left, BigInt(length - offset), this.byteLimit - this.scanned]
            .reduce((a, b) => a < b ? a : b));
          this.tick();
          // Only a capped symbolic string is copied; no chunk method or view
          // is retained (or invoked) while copying those few bytes.
          if (p.capture) for (let i = 0; i < take; i++) p.capture[p.used + i] = chunk[offset + i];
          p.used += take;
          p.left -= BigInt(take);
          offset += take;
          this.scanned += BigInt(take);
          if (p.left === 0n) { this.pending = undefined; this.payloadDone(p); }
          continue;
        }
        this.tick();
        if (!p && this.opcodeCount >= B.maxOpcodes) this.fail("opcode-limit");
        const byte = chunk[offset++];
        this.scanned++;
        if (!p) {
          this.opcodeCount++;
          const op = OPS.get(byte);
          if (!op) this.fail("unsupported-opcode");
          this.begin(op);
        } else if (p.kind === "fixed") {
          p.bytes.push(byte);
          if (p.bytes.length === p.need) { this.pending = undefined; this.fixed(p.op, p.bytes); }
        } else {
          if (byte === 10) { this.pending = undefined; this.line(p); }
          else {
            if (p.bytes.length >= B.maxLineBytes) this.fail("line-length-limit");
            p.bytes.push(byte);
          }
        }
      }
      // A complete pickle needs STOP within the cap. Do not make the
      // standalone adapter read another chunk just to discover exhaustion.
      if (!this.stopped && this.scanned >= this.byteLimit) this.fail("scan-byte-limit");
    } catch (error) {
      if (!(error instanceof ScanHalt)) throw error;
      this.incomplete(error.message, true);
      this.pending = undefined;
      this.halted = true;
    }
  }

  finish(): PickleScanResult {
    this.token?.throwIfCancelled();
    if (this.finished) throw new Error("pickle scanner already finished");
    this.finished = true;
    if (!this.halted) {
      if (this.received !== this.declaredBytes) this.incomplete("member-size-mismatch", true);
      if (!this.stopped) {
        this.incomplete(this.scanned >= this.byteLimit ? "scan-byte-limit" :
          this.pending ? "truncated-operand" : "missing-stop", true);
      }
      if (this.frameEnd !== undefined && this.scanned < this.frameEnd) this.incomplete("truncated-frame", true);
    }
    if (this.reasons.size) {
      this.findings.push({ kind: "pickle-incomplete", detail: JSON.stringify({
        reasons: [...this.reasons].sort(), omissions: this.omitted,
        scope: "static opcode observations only",
      }) });
    }
    // Release symbolic strings/memo even when the caller keeps the scanner.
    this.stack.length = 0;
    this.marks.length = 0;
    this.memo.clear();
    this.pending = undefined;
    return { opcodeCount: this.opcodeCount, scannedBytes: this.scanned, truncated: this.reasons.size > 0, findings: this.findings };
  }
}

/** Synchronous feed from the shared hash pass. Never calls member.openStream. */
export function createPickleScanner(
  member: IntakeMember, limits: IntakeLimits, token?: CancellationToken,
): ChunkFedScanner<PickleScanResult> {
  return new PickleScanner(member, limits, token);
}

/** Standalone adapter: open once, feed once, always release the bounded stream. */
export const scanPickle: ScanPickle = async (member, limits, token) => {
  const scanner = new PickleScanner(member, limits, token);
  if (!member.openStream) throw new TypeError("pickle member has no byte stream");
  const stream = member.openStream(token);
  let failure: unknown;
  let failed = false;
  try {
    for await (const chunk of stream.chunks()) {
      scanner.push(chunk);
      if (!scanner.needsInput) break;
    }
    return scanner.finish();
  } catch (error) {
    failed = true;
    failure = error;
    throw error;
  } finally {
    try { await stream.cancel(failure); }
    catch (error) { if (!failed) throw error; }
  }
};
