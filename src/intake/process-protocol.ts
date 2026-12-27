/**
 * Wire protocol between the intake process adapter and its inspection child.
 *
 * One frame is a 4-byte big-endian length and that many bytes of canonical
 * UTF-8 JSON. Both ends load this module: the child encodes with it, the
 * parent treats every byte it receives as hostile and accepts only what the
 * encoder could have produced. No file, process or network access.
 */

import { createHash } from "node:crypto";
import {
  INTAKE_ERROR_CODES, MAX_INSPECTION_RESULT_BYTES, assertValidLimits, createPackageAccounting, isIntakeErrorCode,
  type ByteScaledBudget, type IntakeErrorCode, type IntakeLimits,
} from "./policy.js";
import { validateEntryPath } from "./paths.js";
import type { InspectionEvent, InspectionPhase, InspectionProgressEvent, InspectionFileEvent } from "./ports.js";

/** Bounds on what one frame may carry. A larger result is refused, never truncated silently. */
export const INSPECTION_WIRE_LIMITS = Object.freeze({
  /** Encoded bytes of one frame, and so the most the parent ever buffers for one. */
  maxFrameBytes: 1_048_576,
  /** All file results of one inspection together, as JSON: the inspection's own output cap. */
  maxResultBytes: MAX_INSPECTION_RESULT_BYTES,
  maxFindingsPerFile: 4096,
  /** UTF-16 code units. */
  maxFindingKindLength: 256,
  maxFindingDetailLength: 16_384,
  /** Consecutive progress events that report no new bytes. */
  maxStalledProgress: 1024,
});

/** Fixed reasons a child may give for rejecting an input: exactly the policy codes, no more and no fewer. */
export const INSPECTION_REJECT_REASONS: readonly IntakeErrorCode[] = Object.freeze([...INTAKE_ERROR_CODES]);

export function isInspectionRejectReason(value: unknown): value is IntakeErrorCode {
  return isIntakeErrorCode(value);
}

/** The policy code for each internal `inspection/*` reason that says more than "could not be read". */
const INTERNAL_REASONS: ReadonlyMap<string, IntakeErrorCode> = new Map([
  ["inspection/short-read", "intake/input-changed"],
  ["inspection/overlong-read", "intake/input-changed"],
  ["inspection/source-changed", "intake/input-changed"],
  ["inspection/unsupported-container", "intake/format-unsupported"],
  ["inspection/scanner-failed", "intake/format-invalid"],
  ["inspection/invalid-member", "intake/format-invalid"],
  ["inspection/output-too-large", "intake/result-too-large"],
]);

/**
 * Child side: the wire reason for a policy code or an internal `inspection/*`
 * reason. Any other `inspection/*` reason is `intake/read-failed`. Anything
 * else, such as a system error code, is undefined: that is a crash, not a rejection.
 */
export function toInspectionRejectReason(value: unknown): IntakeErrorCode | undefined {
  if (isInspectionRejectReason(value)) return value;
  if (typeof value !== "string" || !/^inspection\/[a-z][a-z-]{0,63}$/.test(value)) return undefined;
  return INTERNAL_REASONS.get(value) ?? "intake/read-failed";
}

/** A malformed or out-of-sequence message. The message is fixed text and never quotes what was received. */
export class InspectionProtocolError extends Error {
  override readonly name = "InspectionProtocolError";
  /** `intake/result-too-large` when an encoder was given more than a frame may carry. */
  constructor(message: string, readonly code: "protocol-violation" | "intake/result-too-large" = "protocol-violation") {
    super(message);
  }
}

function fail(message: string): never {
  throw new InspectionProtocolError(message);
}

/** What the fixed entry module `intake/child.js` receives. */
export interface InspectionEntryContext {
  readonly input: { readonly path: string; readonly kind: "directory" | "file" };
  readonly limits: IntakeLimits;
  /** Sends one event. Await it: it resolves when the parent has room for more. */
  emit(event: InspectionProgressEvent | InspectionFileEvent): Promise<void>;
}

export type InspectionEntryOutcome =
  | { readonly outcome: "observed" }
  | { readonly outcome: "rejected"; readonly reason: string };

/** Signature of the named export `runInspection` of `intake/child.js`. The terminal event is made from what it returns. */
export type InspectionEntry = (context: InspectionEntryContext) => Promise<InspectionEntryOutcome>;

const PHASES: ReadonlySet<string> = new Set<InspectionPhase>(["hashing", "header-scan", "pickle-scan", "done"]);
const SHA256 = /^[0-9a-f]{64}$/;

function record(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail("not an object");
  const own = Object.keys(value);
  if (own.length !== keys.length || !keys.every((key) => Object.hasOwn(value, key))) fail("unexpected fields");
  return value as Record<string, unknown>;
}

function count(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) fail("not a safe count");
  return value === 0 ? 0 : value;
}

function text(value: unknown, max: number): string {
  if (typeof value !== "string" || !value.isWellFormed()) fail("not well-formed text");
  if (value.length > max) throw new InspectionProtocolError("text too long", "intake/result-too-large");
  return value;
}

function relativePath(value: unknown, limits: IntakeLimits): string {
  if (typeof value !== "string" || !value.isWellFormed() || value.includes("\0")) fail("not a path");
  let normalized: string;
  try {
    normalized = validateEntryPath(limits, value).normalized;
  } catch {
    fail("path refused by policy");
  }
  if (normalized !== value) fail("path is not normalized");
  return value;
}

/** Validates one event and returns a fresh, frozen copy with a fixed field order. Unknown fields are refused. */
export function normalizeInspectionEvent(value: unknown, limits: IntakeLimits): InspectionEvent {
  const type = typeof value === "object" && value !== null ? (value as { type?: unknown }).type : undefined;
  if (type === "progress") {
    const raw = record(value, ["type", "path", "declaredBytes", "bytesRead", "phase"]);
    const path = relativePath(raw.path, limits);
    const declaredBytes = count(raw.declaredBytes);
    const bytesRead = count(raw.bytesRead);
    if (bytesRead > declaredBytes) fail("read past the declared size");
    if (BigInt(declaredBytes) > limits.maxFileBytes) fail("file over limit");
    if (typeof raw.phase !== "string" || !PHASES.has(raw.phase)) fail("unknown phase");
    return Object.freeze({ type, path, declaredBytes, bytesRead, phase: raw.phase as InspectionPhase });
  }
  if (type === "file") {
    const file = record(record(value, ["type", "file"]).file, ["path", "size", "sha256", "findings", "incomplete"]);
    const path = relativePath(file.path, limits);
    const size = count(file.size);
    if (typeof file.sha256 !== "string" || !SHA256.test(file.sha256)) fail("not a digest");
    if (!Array.isArray(file.findings)) fail("findings are not a list");
    if (file.findings.length > INSPECTION_WIRE_LIMITS.maxFindingsPerFile) {
      throw new InspectionProtocolError("too many findings", "intake/result-too-large");
    }
    const findings = Array.from(file.findings, (item: unknown) => {
      const finding = record(item, ["kind", "detail"]);
      const kind = text(finding.kind, INSPECTION_WIRE_LIMITS.maxFindingKindLength);
      if (kind.length === 0) fail("finding without a kind");
      return Object.freeze({ kind, detail: text(finding.detail, INSPECTION_WIRE_LIMITS.maxFindingDetailLength) });
    });
    if (typeof file.incomplete !== "boolean") fail("incomplete is not a boolean");
    return Object.freeze({
      type,
      file: Object.freeze({ path, size, sha256: file.sha256, findings: Object.freeze(findings), incomplete: file.incomplete }),
    });
  }
  if (type === "end") {
    const outcome = (value as { outcome?: unknown }).outcome;
    if (outcome === "observed") {
      record(value, ["type", "outcome"]);
      return Object.freeze({ type, outcome });
    }
    if (outcome === "rejected") {
      const { reason } = record(value, ["type", "outcome", "reason"]);
      if (!isInspectionRejectReason(reason)) fail("unknown reason");
      return Object.freeze({ type, outcome, reason });
    }
  }
  return fail("unknown event");
}

/** Prefixes `body` with its length. The caller has already bounded it. */
export function encodeLengthPrefixed(body: Uint8Array): Buffer {
  const frame = Buffer.allocUnsafe(4 + body.byteLength);
  frame.writeUInt32BE(body.byteLength, 0);
  frame.set(body, 4);
  return frame;
}

/** Child side: validates and encodes one event. Throws rather than send a frame the parent would refuse. */
export function encodeInspectionFrame(event: unknown, limits: IntakeLimits): Buffer {
  const body = Buffer.from(JSON.stringify(normalizeInspectionEvent(event, limits)), "utf8");
  if (body.byteLength > INSPECTION_WIRE_LIMITS.maxFrameBytes) {
    throw new InspectionProtocolError("event too large", "intake/result-too-large");
  }
  return encodeLengthPrefixed(body);
}

/** Parent side: decodes and validates one frame body. Anything but the encoder's exact bytes is refused. */
export function parseInspectionFrame(body: Uint8Array, limits: IntakeLimits): InspectionEvent {
  let decoded: string;
  let value: unknown;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body);
    value = JSON.parse(decoded);
  } catch {
    fail("not UTF-8 JSON");
  }
  const event = normalizeInspectionEvent(value, limits);
  // Rules out duplicate keys, whitespace, -0 and alternative spellings at once.
  if (JSON.stringify(event) !== decoded) fail("not canonical JSON");
  return event;
}

/** Splits a byte stream into frame bodies, holding at most one bounded frame however the bytes are chunked. */
export class InspectionFrameDecoder {
  readonly #header = Buffer.alloc(4);
  #headerBytes = 0;
  #body: Buffer | null = null;
  #bodyBytes = 0;

  *push(chunk: Uint8Array): Generator<Buffer, void, void> {
    let offset = 0;
    while (offset < chunk.byteLength) {
      if (this.#body === null) {
        this.#header[this.#headerBytes++] = chunk[offset++]!;
        if (this.#headerBytes < 4) continue;
        const length = this.#header.readUInt32BE(0);
        if (length === 0 || length > INSPECTION_WIRE_LIMITS.maxFrameBytes) fail("frame length out of range");
        this.#headerBytes = 0;
        this.#body = Buffer.allocUnsafeSlow(length);
        this.#bodyBytes = 0;
        continue;
      }
      const part = chunk.subarray(offset, offset + this.#body.byteLength - this.#bodyBytes);
      this.#body.set(part, this.#bodyBytes);
      this.#bodyBytes += part.byteLength;
      offset += part.byteLength;
      if (this.#bodyBytes === this.#body.byteLength) {
        const body = this.#body;
        this.#body = null;
        yield body;
      }
    }
  }

  /** Call at end of stream: a partial frame is a violation. */
  finish(): void {
    if (this.#body !== null || this.#headerBytes !== 0) fail("stream ended inside a frame");
  }
}

/**
 * Enforces order across events: progress for one file at a time, then that
 * file's single result, then one terminal event and nothing after it. Package
 * limits are enforced again here, so a child cannot report more than policy
 * allows. Holds one digest per file, never the paths themselves.
 *
 * Each byte of a file counts once, however many phases read it: a second pass
 * is progress, but proves no new bytes. The bytes proven by one inspection
 * therefore never exceed `maxPackageBytes`.
 */
export class InspectionSequence {
  readonly #accounting: ReturnType<typeof createPackageAccounting>;
  readonly #maxPackageBytes: bigint;
  readonly #seen = new Set<string>();
  #current: { path: string; declaredBytes: number; read: Map<InspectionPhase, number>; proven: number } | null = null;
  #stalled = 0;
  #ended = false;

  constructor(limits: IntakeLimits) {
    this.#accounting = createPackageAccounting(limits);
    this.#maxPackageBytes = limits.maxPackageBytes;
  }

  get ended(): boolean {
    return this.#ended;
  }

  /** Accepts the next event and returns the file bytes it proves for the first time, plus whether it is progress at all. */
  accept(event: InspectionEvent): { readonly advanced: boolean; readonly bytes: number } {
    if (this.#ended) fail("event after the terminal event");
    if (event.type === "end") {
      if (event.outcome === "observed" && this.#current !== null) fail("ended inside a file");
      this.#ended = true;
      this.#seen.clear();
      return { advanced: true, bytes: 0 };
    }
    if (event.type === "progress") {
      if (this.#current === null) {
        this.#assertNew(event.path);
        // Refused before the file is read, not once all of it has been.
        if (this.#accounting.totalDeclaredBytes + BigInt(event.declaredBytes) > this.#maxPackageBytes) fail("package over limit");
        this.#current = { path: event.path, declaredBytes: event.declaredBytes, read: new Map(), proven: 0 };
      }
      const current = this.#current;
      if (current.path !== event.path || current.declaredBytes !== event.declaredBytes) fail("progress for another file");
      const previous = current.read.get(event.phase) ?? 0;
      if (event.bytesRead < previous) fail("progress went backwards");
      current.read.set(event.phase, event.bytesRead);
      const advanced = event.phase !== "done" && event.bytesRead > previous;
      const bytes = advanced ? Math.max(0, event.bytesRead - current.proven) : 0;
      current.proven += bytes;
      this.#stalled = advanced ? 0 : this.#stalled + 1;
      if (this.#stalled > INSPECTION_WIRE_LIMITS.maxStalledProgress) fail("progress without work");
      return { advanced, bytes };
    }
    const { path, size, incomplete } = event.file;
    const current = this.#current;
    if (current !== null) {
      if (current.path !== path) fail("result for another file");
      if (!incomplete && current.declaredBytes !== size) fail("size differs from the declared size");
      if (size < current.proven) fail("size below the bytes already read");
    }
    this.#seen.add(this.#assertNew(path));
    try {
      this.#accounting.addEntry({ path, declaredBytes: BigInt(size) });
    } catch {
      fail("package over limit");
    }
    this.#current = null;
    this.#stalled = 0;
    return { advanced: true, bytes: size - (current?.proven ?? 0) };
  }

  #assertNew(path: string): string {
    const key = createHash("sha256").update(path).digest("base64");
    if (this.#seen.has(key)) fail("path reported twice");
    return key;
  }
}

type WireBudget = { readonly baseMs: number; readonly bytesPerMs: string; readonly maxMs: number };
const BIGINT_LIMITS = [
  "maxFileBytes", "maxPackageBytes", "smallFileBytes", "maxMetadataBytes", "maxParsedHeaderBytes", "maxPickleScanBytes",
] as const;
const NUMBER_LIMITS = [
  "maxEntries", "maxSmallFiles", "maxCompressionRatio", "maxNestingDepth", "maxPathBytes", "maxReadChunkBytes", "maxConcurrency",
] as const;
const BUDGET_LIMITS = ["time", "inactivity", "heap"] as const;

/** Copies exactly the known limits into JSON-safe form, writing each bigint as a decimal string. */
export function encodeIntakeLimits(limits: IntakeLimits): Record<string, string | number | WireBudget> {
  assertValidLimits(limits);
  const wire: Record<string, string | number | WireBudget> = {};
  for (const name of BIGINT_LIMITS) wire[name] = limits[name].toString();
  for (const name of NUMBER_LIMITS) wire[name] = limits[name];
  for (const name of BUDGET_LIMITS) {
    const { baseMs, bytesPerMs, maxMs } = limits[name];
    wire[name] = { baseMs, bytesPerMs: bytesPerMs.toString(), maxMs };
  }
  return wire;
}

/** Inverse of `encodeIntakeLimits`. Refuses anything it could not have produced and re-validates the result. */
export function decodeIntakeLimits(value: unknown): IntakeLimits {
  const raw = record(value, [...BIGINT_LIMITS, ...NUMBER_LIMITS, ...BUDGET_LIMITS]);
  const big = (item: unknown): bigint =>
    typeof item === "string" && /^[1-9][0-9]{0,19}$/.test(item) ? BigInt(item) : fail("not a decimal limit");
  const limits: Record<string, bigint | number | ByteScaledBudget> = {};
  for (const name of BIGINT_LIMITS) limits[name] = big(raw[name]);
  for (const name of NUMBER_LIMITS) limits[name] = raw[name] as number;
  for (const name of BUDGET_LIMITS) {
    const budget = record(raw[name], ["baseMs", "bytesPerMs", "maxMs"]);
    limits[name] = Object.freeze({
      baseMs: budget.baseMs as number, bytesPerMs: big(budget.bytesPerMs), maxMs: budget.maxMs as number,
    });
  }
  const result = Object.freeze(limits) as unknown as IntakeLimits;
  assertValidLimits(result);
  return result;
}
