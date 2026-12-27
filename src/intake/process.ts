/**
 * The `"process"` isolation profile: one inspection, one fresh Node child.
 *
 * The child runs under Node's permission model with read access to the input
 * and nothing else. It gets an empty environment, no inherited options and
 * four private pipes. Its code is a fixed list of this package's own compiled
 * modules, read by the parent and handed over in memory, so the child needs no
 * read access to the installation. A caller cannot name code to run.
 *
 * What enforces what:
 * - file writes, reads outside the input, child processes, workers, addons,
 *   WASI and the inspector are refused by Node's permission model;
 * - the network is not covered by that model in Node 24. The child's module
 *   loader admits only a short list of builtins, none of which can open a
 *   socket, and the global network clients and internal bindings are removed;
 * - Node's model follows a symbolic link out of a granted directory. The file
 *   API given to the child therefore refuses links in every path component.
 * The last two hold for the trusted code this module ships. They are not an
 * operating-system sandbox against native code execution.
 *
 * The parent never opens the input. It looks only at path metadata.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { lstat, readFile, realpath } from "node:fs/promises";
import { homedir, tmpdir, userInfo } from "node:os";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  MIN_INSPECTION_HEAP_BYTES,
  IntakeError, MAX_WALL_CLOCK_MS, evaluateHeapBudgetBytes, evaluateTimeBudgetMs, type IntakeLimits,
} from "./policy.js";
import type {
  InspectionEndEvent, InspectionEvent, InspectionEventSink, InspectionInput, InspectionJob, IsolationBudgets,
  IsolationFailureCode, IsolationResult, IsolationRunner, InspectedFile, InspectionProgressEvent,
} from "./ports.js";
import {
  INSPECTION_WIRE_LIMITS, InspectionFrameDecoder, InspectionProtocolError, InspectionSequence,
  decodeIntakeLimits, encodeIntakeLimits, encodeLengthPrefixed, parseInspectionFrame,
} from "./process-protocol.js";

const KiB = 1024;
const MiB = 1024 * KiB;

/** Ceilings no policy or budget can raise, and the fixed allowances around a run. */
export const PROCESS_HARD_CAPS = Object.freeze({
  /**
   * Wall clock for one inspection: the policy's 36-hour cap, the most any
   * policy can ask for. A 4 TiB package at the default rate needs 24.5 hours.
   */
  timeMs: MAX_WALL_CLOCK_MS,
  /** Longest gap between two events that prove work was done. */
  inactivityMs: 60 * 60 * 1000,
  /** V8 heap of one child. */
  heapBytes: BigInt(4096 * MiB),
  /** Children alive at once in this parent process, across all runners. */
  maxConcurrency: 16,
  /** Below this a Node child cannot reliably start and parse a header. */
  minHeapBytes: BigInt(MIN_INSPECTION_HEAP_BYTES),
  /** From the terminal frame to a clean exit. */
  exitGraceMs: 5_000,
  /** From a kill to the exit being observed. The slot stays taken until it is. */
  reapGraceMs: 10_000,
});

/**
 * Every module the child can load, relative to the compiled root. Entry first.
 * A module the entry imports, directly or not, must be listed here.
 */
export const INSPECTION_MODULES: readonly string[] = Object.freeze([
  "intake/child.js",
  "intake/gguf.js",
  "intake/input.js",
  "intake/inspection.js",
  "intake/paths.js",
  "intake/pickle.js",
  "intake/policy.js",
  "intake/process-protocol.js",
  "intake/safetensors.js",
  "intake/tar.js",
  "intake/zip.js",
  "verify/sha256.js",
]);

/** The builtins those modules import, and no others. `node:fs` and `node:fs/promises` are served as read-only, link-refusing subsets. */
export const INSPECTION_BUILTINS: readonly string[] = Object.freeze([
  "node:crypto", "node:fs", "node:fs/promises", "node:path", "node:stream", "node:stream/promises",
  "node:util", "node:util/types", "node:zlib",
]);

const MAX_BUNDLE_BYTES = 8 * MiB;
const YOUNG_GENERATION_MIB = 24; // three semi-spaces of 8 MiB
const STDERR_SCAN_BYTES = 64 * KiB;
const EXIT = { lockdown: 70, load: 71, entry: 72, deadline: 73 } as const;

/**
 * Runs in the child before anything else, from stdin, as plain CommonJS. It
 * verifies the isolation it was started with, removes what the permission
 * model leaves reachable, and only then loads the bundle.
 */
const BOOTSTRAP = String.raw`"use strict";
(() => {
  const fs = require("node:fs");
  const { registerHooks } = require("node:module");
  const { resolve: resolvePath } = require("node:path");
  const exit = process.reallyExit.bind(process);
  const IN = 3, OUT = 4;
  let stage = ${EXIT.lockdown};
  const die = () => exit(stage);
  process.on("uncaughtException", die);
  process.on("unhandledRejection", die);
  try {
    const readExactly = (length) => {
      const buffer = Buffer.allocUnsafeSlow(length);
      for (let at = 0; at < length;) {
        const n = fs.readSync(IN, buffer, at, length - at, null);
        if (n === 0) die();
        at += n;
      }
      return buffer;
    };
    const job = JSON.parse(readExactly(readExactly(4).readUInt32BE(0)).toString("utf8"));
    fs.closeSync(IN);
    setTimeout(() => exit(${EXIT.deadline}), job.deadlineMs).unref();

    const permission = process.permission;
    if (!permission || Object.keys(process.env).length !== 0) die();
    for (const scope of ["fs", "fs.read", "fs.write", "child", "worker", "wasi", "addon", "inspector"]) {
      if (permission.has(scope)) die();
    }
    if (!permission.has("fs.read", job.input.path) || permission.has("fs.write", job.input.path)) die();

    const refuse = (code) => { throw Object.assign(new Error("refused"), { code }); };
    const denied = () => refuse("ERR_ACCESS_DENIED");
    for (const name of ["binding", "_linkedBinding", "dlopen", "kill", "_kill", "execve", "getBuiltinModule",
      "_debugProcess", "_debugEnd", "loadEnvFile", "setuid", "setgid", "seteuid", "setegid",
      "setgroups", "initgroups"]) {
      Object.defineProperty(process, name, { value: denied, writable: false, configurable: false });
    }
    // The standard streams are sockets, whose class could open others.
    for (const name of ["report", "mainModule", "stdin", "stdout", "stderr"]) {
      Object.defineProperty(process, name, { value: undefined, writable: false, configurable: false });
    }
    for (const name of ["fetch", "WebSocket", "EventSource", "require", "module", "exports", "__filename", "__dirname"]) {
      delete globalThis[name];
      if (name in globalThis) die();
    }

    // Read-only file API. A path outside the input goes straight to Node, whose
    // permission check refuses it; one inside must not pass through a link.
    const root = job.input.path;
    const C = fs.constants;
    const inside = (p) => p === root || (job.input.kind === "directory" && p.startsWith(root + "/"));
    const toPath = (p) => {
      let text = p;
      if (p instanceof Uint8Array) {
        text = Buffer.from(p).toString("utf8");
        if (!Buffer.from(text, "utf8").equals(p)) refuse("intake/path-invalid-utf8");
      }
      if (typeof text !== "string" || text.includes("\0") || resolvePath(text) !== text) refuse("ERR_INVALID_ARG_VALUE");
      return text;
    };
    const check = (p, includeLast) => {
      const target = toPath(p);
      if (!inside(target)) return target;
      for (let end = root.length; ; ) {
        const last = end >= target.length;
        if (last && !includeLast) return target;
        const stats = fs.lstatSync(target.slice(0, end));
        if (stats.isSymbolicLink()) refuse("intake/link-rejected");
        if (last) return target;
        if (!stats.isDirectory()) refuse("ENOTDIR");
        const next = target.indexOf("/", end + 1);
        end = next === -1 ? target.length : next;
      }
    };
    const WRITE = C.O_WRONLY | C.O_RDWR | C.O_CREAT | C.O_TRUNC | C.O_APPEND;
    const openFlags = (flags) => {
      if (flags === undefined || flags === null || flags === "r") return C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK;
      if (typeof flags === "number" && (flags & WRITE) === 0) return flags | C.O_NOFOLLOW | C.O_NONBLOCK;
      return denied();
    };
    // O_DIRECTORY opens a guard on a directory's identity. Any other open must yield a regular file.
    const verifyOpened = (target, mode, opened) => {
      const expected = (mode & C.O_DIRECTORY) !== 0 ? opened.isDirectory() : opened.isFile();
      if (!expected) refuse("intake/special-file-rejected");
      const named = fs.lstatSync(check(target, true), { bigint: true });
      if (named.dev !== opened.dev || named.ino !== opened.ino) refuse("intake/input-changed");
    };
    const sync = {
      constants: C,
      lstatSync: (p, o) => fs.lstatSync(check(p, false), o),
      statSync: (p, o) => fs.lstatSync(check(p, true), o),
      readdirSync: (p, o) => fs.readdirSync(check(p, true), o),
      opendirSync: (p, o) => fs.opendirSync(check(p, true), o),
      openSync: (p, flags) => {
        const mode = openFlags(flags);
        const target = check(p, true);
        const fd = fs.openSync(target, mode);
        try { verifyOpened(target, mode, fs.fstatSync(fd, { bigint: true })); return fd; }
        catch (error) { fs.closeSync(fd); throw error; }
      },
      readSync: fs.readSync, closeSync: fs.closeSync, fstatSync: fs.fstatSync,
    };
    const promises = {
      constants: C,
      lstat: async (p, o) => fs.promises.lstat(check(p, false), o),
      stat: async (p, o) => fs.promises.lstat(check(p, true), o),
      readdir: async (p, o) => fs.promises.readdir(check(p, true), o),
      opendir: async (p, o) => fs.promises.opendir(check(p, true), o),
      realpath: async (p) => { const target = check(p, true); await fs.promises.lstat(target); return target; },
      open: async (p, flags) => {
        const mode = openFlags(flags);
        const target = check(p, true);
        const handle = await fs.promises.open(target, mode);
        try { verifyOpened(target, mode, await handle.stat({ bigint: true })); return handle; }
        catch (error) { await handle.close(); throw error; }
      },
    };
    sync.promises = Object.freeze(promises);

    const served = Symbol("fs");
    const key = "__tesseraInspectionFs";
    Object.defineProperty(globalThis, key, { value: { "node:fs": Object.freeze(sync), "node:fs/promises": sync.promises }, configurable: true });
    const surface = (name) => "const m = globalThis." + key + "[" + JSON.stringify(name) + "]; export default m; export const { "
      + Object.keys(globalThis[key][name]).join(", ") + " } = m;";
    const sources = new Map(Object.entries(job.modules).map(([name, source]) => ["tessera:///" + name, source]));
    for (const name of ["node:fs", "node:fs/promises"]) sources.set("tessera-builtin:" + name, surface(name));
    const builtins = new Set(job.builtins);
    registerHooks({
      resolve(specifier, context, next) {
        if (specifier === "node:fs" || specifier === "node:fs/promises") {
          return { url: "tessera-builtin:" + specifier, format: "module", shortCircuit: true };
        }
        if (builtins.has(specifier)) return next(specifier, context);
        const parent = context.parentURL || "";
        const url = specifier.startsWith("tessera:") ? specifier
          : /^\.\.?\//.test(specifier) && parent.startsWith("tessera:///") ? new URL(specifier, parent).href : "";
        if (!sources.has(url)) denied();
        return { url, format: "module", shortCircuit: true };
      },
      load(url, context, next) {
        if (builtins.has(url)) return next(url, context);
        if (!sources.has(url)) denied();
        return { format: "module", source: sources.get(url), shortCircuit: true };
      },
    });

    const sameInput = () => {
      const now = fs.lstatSync(root, { bigint: true, throwIfNoEntry: false });
      return now !== undefined && String(now.dev) === job.input.dev && String(now.ino) === job.input.ino
        && (job.input.kind === "directory" ? now.isDirectory() : now.isFile());
    };
    const main = async () => {
      stage = ${EXIT.load};
      const protocol = await import("tessera:///intake/process-protocol.js");
      const limits = protocol.decodeIntakeLimits(job.limits);
      await import("node:fs");
      await import("node:fs/promises");
      delete globalThis[key];
      const { runInspection } = await import("tessera:///" + job.entry);
      if (typeof runInspection !== "function") die();
      stage = ${EXIT.entry};

      const send = async (frame) => {
        for (let at = 0; at < frame.length;) {
          at += await new Promise((done, failed) =>
            fs.write(OUT, frame, at, frame.length - at, null, (error, n) => error ? failed(error) : done(n)));
        }
      };
      let tail = Promise.resolve();
      let waiting = 0;
      let open = true;
      const emit = async (event) => {
        if (!open || !event || event.type === "end") refuse("ERR_INVALID_STATE");
        if (waiting >= 16) refuse("ERR_INVALID_STATE"); // events must be awaited, not piled up
        const frame = protocol.encodeInspectionFrame(event, limits);
        waiting += 1;
        const sent = tail.then(() => send(frame));
        tail = sent.catch(die); // the parent has gone
        try { await sent; } finally { waiting -= 1; }
      };
      let end;
      try {
        if (!sameInput()) refuse("intake/input-changed");
        const input = Object.freeze({ path: root, kind: job.input.kind });
        const result = await runInspection(Object.freeze({ input, limits, emit }));
        if (result.outcome === "observed" && !sameInput()) refuse("intake/input-changed");
        end = result.outcome === "observed" ? { type: "end", outcome: "observed" }
          : { type: "end", outcome: "rejected", reason: protocol.toInspectionRejectReason(result.reason) };
      } catch (error) {
        const reason = protocol.toInspectionRejectReason(error && error.code);
        if (reason === undefined) die();
        end = { type: "end", outcome: "rejected", reason };
      }
      open = false;
      await tail;
      await send(protocol.encodeInspectionFrame(end, limits));
      exit(0);
    };
    main().catch(die);
  } catch { die(); }
})();
`;

/** Command line of an inspection child. Exported so that tests can probe exactly these flags. */
export function inspectionChildArguments(inputPath: string, heapBytes: bigint): readonly string[] {
  const heapMiB = Number(heapBytes / BigInt(MiB));
  return [
    "--permission",
    `--allow-fs-read=${inputPath}`,
    "--disallow-code-generation-from-strings",
    "--no-addons",
    "--disable-sigusr1",
    "--no-warnings",
    `--max-semi-space-size=${YOUNG_GENERATION_MIB / 3}`,
    `--max-old-space-size=${heapMiB - YOUNG_GENERATION_MIB}`,
    "--input-type=commonjs",
    "-",
  ];
}

/** Budgets that leave the policy as the only limit. */
export function defaultInspectionBudgets(policy: IntakeLimits): IsolationBudgets {
  return Object.freeze({
    timeMs: policy.time.maxMs,
    inactivityMs: policy.inactivity.maxMs,
    heapBytes: BigInt(policy.heap.maxMs),
    maxConcurrency: policy.maxConcurrency,
  });
}

/** Ends a run during setup, before any child exists. */
class Stop extends Error {
  constructor(readonly outcome: "cancelled" | "budget-exceeded", readonly code: IsolationFailureCode) {
    super(code);
  }
}

/**
 * Bounds setup (module loading, input metadata) by the job's cancellation and wall budget,
 * so a stalled filesystem call cannot hold a concurrency slot past either. The stalled call
 * itself cannot be interrupted; it is abandoned and holds no slot.
 */
async function withinSetup<T>(plan: Plan, startedAt: number, work: Promise<T>): Promise<T> {
  const { cancellation, limits, budgets } = plan;
  const wallMs = Math.min(limits.time.maxMs, budgets.timeMs, PROCESS_HARD_CAPS.timeMs);
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const stopped = new Promise<never>((_, reject) => {
    onAbort = () => reject(new Stop("cancelled", "cancelled"));
    if (cancellation?.aborted) return onAbort();
    cancellation?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => reject(new Stop("budget-exceeded", "time-exceeded")),
      Math.max(1, Math.ceil(startedAt + wallMs - performance.now())));
  });
  work.catch(() => {});
  try {
    return await Promise.race([work, stopped]);
  } finally {
    clearTimeout(timer);
    if (onAbort) cancellation?.removeEventListener("abort", onAbort);
  }
}

class Refusal extends Error {
  constructor(readonly code: IsolationFailureCode) {
    super(code);
  }
}

/** What one inspection's launch budgets are, and the bytes they are sized from. */
export interface InspectionBudgetPlan {
  /** The bytes the budgets are sized for: the declared total, its worst-case expansion, or the package cap. */
  readonly plannedBytes: bigint;
  /** Wall-clock budget from launch, in ms. Grows only if more bytes are proven than planned. */
  readonly wallMs: number;
  /** V8 heap limit of the child, fixed at launch. Never below `PROCESS_HARD_CAPS.minHeapBytes`. */
  readonly heapBytes: bigint;
}

/**
 * Sizes the budgets of one inspection at launch, as a pure function. A known
 * total scales them; a compressed input is sized for its worst expansion
 * (`maxCompressionRatio` times its size); an unknown total is sized for the
 * package cap. Caller budgets and hard caps only ever tighten the result.
 */
export function planInspectionBudgets(
  policy: IntakeLimits,
  budgets: IsolationBudgets,
  known: Pick<InspectionInput, "totalBytes" | "encoding">,
): InspectionBudgetPlan {
  const cap = policy.maxPackageBytes;
  let plannedBytes = cap;
  if (known.totalBytes !== undefined) {
    const expanded = known.encoding === "compressed"
      ? known.totalBytes * BigInt(policy.maxCompressionRatio)
      : known.totalBytes;
    plannedBytes = minBigint(expanded, cap);
  }
  const wallMs = inspectionWallMs(policy, budgets, plannedBytes);
  const heap = minBigint(evaluateHeapBudgetBytes(policy.heap, plannedBytes), budgets.heapBytes, PROCESS_HARD_CAPS.heapBytes);
  return Object.freeze({
    plannedBytes, wallMs, heapBytes: heap < PROCESS_HARD_CAPS.minHeapBytes ? PROCESS_HARD_CAPS.minHeapBytes : heap,
  });
}

/** Wall-clock budget for `bytes` of work: the policy's own, under the caller's ceiling and the hard cap. */
function inspectionWallMs(policy: IntakeLimits, budgets: IsolationBudgets, bytes: bigint): number {
  return Math.min(evaluateTimeBudgetMs(policy.time, bytes), budgets.timeMs, PROCESS_HARD_CAPS.timeMs);
}

/**
 * Longest gap allowed without progress once `provenBytes` have been read. It
 * scales at the policy's inactivity rate, never the wall clock's, and from bytes
 * proven, never planned: a large declared total buys a silent child nothing.
 */
export function inspectionInactivityMs(policy: IntakeLimits, budgets: IsolationBudgets, provenBytes: bigint): number {
  return Math.min(evaluateTimeBudgetMs(policy.inactivity, provenBytes), budgets.inactivityMs, PROCESS_HARD_CAPS.inactivityMs);
}

interface Plan {
  readonly path: string;
  readonly kind: "directory" | "file";
  readonly limits: IntakeLimits;
  readonly wireLimits: ReturnType<typeof encodeIntakeLimits>;
  readonly knownBytes: bigint | undefined;
  readonly encoding: "stored" | "compressed";
  readonly budgets: IsolationBudgets;
  readonly cancellation: AbortSignal | undefined;
}

/** Copies and validates the job once, so later changes to the caller's object have no effect. */
function planJob(job: InspectionJob): Plan {
  try {
    const { path: inputPath, kind, totalBytes, encoding = "stored" } = job.input;
    const { timeMs, inactivityMs, heapBytes, maxConcurrency } = job.budgets;
    const cancellation = job.cancellation;
    const wireLimits = encodeIntakeLimits(job.policy);
    const positive = (value: number): boolean => Number.isSafeInteger(value) && value > 0;
    if (
      typeof inputPath !== "string" || (kind !== "directory" && kind !== "file")
      || (totalBytes !== undefined && (typeof totalBytes !== "bigint" || totalBytes < 0n))
      || (encoding !== "stored" && encoding !== "compressed")
      || !positive(timeMs) || !positive(inactivityMs) || !positive(maxConcurrency)
      || typeof heapBytes !== "bigint" || heapBytes < PROCESS_HARD_CAPS.minHeapBytes
      || (cancellation !== undefined && !(cancellation instanceof AbortSignal))
    ) {
      throw new Refusal("job-invalid");
    }
    return {
      path: inputPath, kind, wireLimits, limits: decodeIntakeLimits(wireLimits), knownBytes: totalBytes, encoding,
      budgets: { timeMs, inactivityMs, heapBytes, maxConcurrency }, cancellation,
    };
  } catch {
    throw new Refusal("job-invalid");
  }
}

const PSEUDO_FILESYSTEMS = ["/proc", "/sys", "/dev"];

function contains(outer: string, inner: string): boolean {
  return outer === inner || inner.startsWith(outer.endsWith("/") ? outer : `${outer}/`);
}

/** Checks that granting `plan.path` grants the input and nothing more, and pins which object it names. */
async function resolveGrant(plan: Plan): Promise<{ dev: string; ino: string; size: bigint }> {
  const input = plan.path;
  if (
    !path.isAbsolute(input) || path.resolve(input) !== input || !input.isWellFormed()
    || /[*?,\\\u0000-\u001f\u007f]/.test(input) || Buffer.byteLength(input) > 4096
  ) {
    throw new Refusal("grant-ambiguous");
  }
  let stats;
  let resolved: string;
  try {
    stats = await lstat(input, { bigint: true });
    resolved = await realpath(input);
  } catch {
    throw new Refusal("input-unavailable");
  }
  if (resolved !== input) throw new Refusal("grant-ambiguous");
  if (plan.kind === "directory" ? !stats.isDirectory() : !stats.isFile()) throw new Refusal("input-unavailable");
  if (PSEUDO_FILESYSTEMS.some((prefix) => contains(prefix, input) && !input.startsWith("/dev/shm/"))) {
    throw new Refusal("grant-overbroad");
  }
  if (plan.kind === "directory") {
    if (path.dirname(input) === path.parse(input).root || input === path.parse(input).root) throw new Refusal("grant-overbroad");
    const places = [process.execPath, fileURLToPath(import.meta.url), homedir(), tmpdir()];
    try {
      places.push(userInfo().homedir);
    } catch {
      // An account without a passwd entry has no home directory to protect.
    }
    for (const place of places) {
      const real = await realpath(place).catch(() => place);
      if (contains(input, place) || contains(input, real)) throw new Refusal("grant-overbroad");
    }
  }
  return { dev: stats.dev.toString(), ino: stats.ino.toString(), size: stats.size };
}

let bundle: Promise<Readonly<Record<string, string>>> | undefined;

/** Reads the fixed module list once per parent process. */
function loadBundle(): Promise<Readonly<Record<string, string>>> {
  bundle ??= (async () => {
    const modules: Record<string, string> = {};
    let total = 0;
    for (const name of INSPECTION_MODULES) {
      const source = await readFile(new URL(`../${name}`, import.meta.url), "utf8");
      total += Buffer.byteLength(source);
      if (total > MAX_BUNDLE_BYTES) throw new Error("bundle too large");
      modules[name] = source;
    }
    return Object.freeze(modules);
  })();
  bundle.catch(() => { bundle = undefined; });
  return bundle;
}

const [NODE_MAJOR = 0] = process.versions.node.split(".").map(Number);

// Shared by every runner in this process. Its size is the number of taken
// slots; a slot is taken before the first await and freed once the child is reaped.
const slots = new Set<{ child?: ChildProcess }>();

function killAll(): void {
  for (const slot of slots) slot.child?.kill("SIGKILL");
}

function takeSlot(limit: number): { child?: ChildProcess } {
  if (slots.size >= limit) throw new Refusal("concurrency-exhausted");
  const slot = {};
  if (slots.size === 0) process.once("exit", killAll);
  slots.add(slot);
  return slot;
}

function freeSlot(slot: { child?: ChildProcess }): void {
  if (slots.delete(slot) && slots.size === 0) process.removeListener("exit", killAll);
}

/** Inspection children that currently hold a slot in this process. */
export function activeInspectionCount(): number {
  return slots.size;
}

function minBigint(...values: readonly bigint[]): bigint {
  return values.reduce((a, b) => (b < a ? b : a));
}

type Failure = Exclude<IsolationResult, { outcome: "completed" }>;

function failure(outcome: Failure["outcome"], code: IsolationFailureCode): Failure {
  return Object.freeze({ profile: "process", outcome, code });
}

async function supervise(
  plan: Plan,
  grant: { dev: string; ino: string; size: bigint },
  modules: Readonly<Record<string, string>>,
  slot: { child?: ChildProcess },
  onEvent: InspectionEventSink,
  startedAt: number,
): Promise<{ result: IsolationResult; reaped: Promise<void> }> {
  const { limits, budgets, cancellation } = plan;
  // A file's size is known from its grant, so an understated total cannot shrink its budgets; a directory's is not.
  const totalBytes = plan.kind === "file" && (plan.knownBytes === undefined || plan.knownBytes < grant.size)
    ? grant.size : plan.knownBytes;
  const { plannedBytes, heapBytes } = planInspectionBudgets(limits, budgets, { totalBytes, encoding: plan.encoding });
  const maxTimeMs = Math.min(limits.time.maxMs, budgets.timeMs, PROCESS_HARD_CAPS.timeMs);

  const body = Buffer.from(JSON.stringify({
    modules, entry: INSPECTION_MODULES[0], builtins: INSPECTION_BUILTINS,
    input: { path: plan.path, kind: plan.kind, dev: grant.dev, ino: grant.ino },
    limits: plan.wireLimits,
    // Backstop for a parent that dies without its exit handler running.
    deadlineMs: maxTimeMs + PROCESS_HARD_CAPS.exitGraceMs,
  }), "utf8");

  let child: ChildProcess;
  // The clock started when the slot was taken, so setup time counts against the wall budget.
  try {
    child = spawn(process.execPath, inspectionChildArguments(plan.path, heapBytes), {
      cwd: path.parse(plan.path).root,
      // Named but undefined: Node otherwise copies its own coverage variable into the child.
      env: { NODE_V8_COVERAGE: undefined },
      shell: false, detached: false, windowsHide: true,
      stdio: ["pipe", "ignore", "pipe", "pipe", "pipe"],
    });
  } catch {
    return { result: failure("crashed", "start-failed"), reaped: Promise.resolve() };
  }
  slot.child = child;

  let failed: Failure | undefined;
  let wake: (() => void) | undefined;
  let timer: NodeJS.Timeout | undefined;
  const pipes = child.stdio.filter((pipe) => pipe !== null) as (Readable | Writable)[];
  const [stdin, stderr, jobPipe, events] = [child.stdio[0], child.stdio[2], child.stdio[3], child.stdio[4]] as
    [Writable, Readable, Writable, Readable];

  const stop = (outcome: Failure["outcome"], code: IsolationFailureCode): void => {
    if (failed !== undefined) return;
    failed = failure(outcome, code);
    child.kill("SIGKILL");
    events.destroy();
    wake?.();
  };

  // `exit` is the reap; `close` follows once the pipes have drained too.
  const reaped = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    child.once("error", () => {
      stop("crashed", "start-failed");
      if (child.pid === undefined) resolve();
    });
  });
  const closed = new Promise<void>((resolve) => { child.once("close", () => resolve()); });
  for (const pipe of pipes) pipe.on("error", () => {}); // a vanished child shows up as its exit status

  // The only thing learned from stderr is whether V8 reported a full heap.
  let stderrText = "";
  stderr.on("data", (chunk: Buffer) => {
    if (stderrText.length < STDERR_SCAN_BYTES) stderrText += chunk.toString("latin1", 0, STDERR_SCAN_BYTES - stderrText.length);
  });

  let observedBytes = 0n;
  let delivering = false;
  let draining: number | undefined;
  let truncated = false;
  const idleMs = (): number => inspectionInactivityMs(limits, budgets, observedBytes);
  // Planned bytes set the wall clock; bytes actually proven past them can only extend it, and never past the caps.
  const wallDeadline = (): number =>
    startedAt + inspectionWallMs(limits, budgets, observedBytes > plannedBytes ? observedBytes : plannedBytes);
  let idleDeadline = startedAt + idleMs();
  // One timer. Deadlines only move later, except at the drain, which re-arms it.
  const watch = (): void => {
    clearTimeout(timer);
    if (failed !== undefined) return;
    const now = performance.now();
    const wall = wallDeadline();
    if (now >= wall) return stop("budget-exceeded", "time-exceeded");
    if (draining !== undefined && now >= draining) return stop("crashed", "exit-timeout");
    if (now >= idleDeadline) {
      return stop("budget-exceeded", delivering ? "delivery-timeout" : "inactivity-exceeded");
    }
    timer = setTimeout(watch, Math.max(1, Math.ceil(Math.min(wall, idleDeadline, draining ?? Infinity) - now)));
  };

  /** Hands one event to the consumer. While it works the child is not idle, but the consumer has the same limit. */
  const deliver = async (event: InspectionEvent, advanced: boolean): Promise<void> => {
    const remaining = idleDeadline - performance.now();
    delivering = true;
    idleDeadline = performance.now() + idleMs();
    await new Promise<void>((resolve) => {
      wake = resolve;
      void (async () => onEvent(event))().then(resolve, () => { stop("crashed", "delivery-failed"); });
    });
    wake = undefined;
    delivering = false;
    idleDeadline = performance.now() + (advanced ? idleMs() : Math.max(0, remaining));
    // A delivery that used up its idle allowance may have moved the deadline closer than the armed timer.
    if (!advanced) watch();
  };

  const pump = async (): Promise<InspectionEndEvent | undefined> => {
    const decoder = new InspectionFrameDecoder();
    const sequence = new InspectionSequence(limits);
    let end: InspectionEndEvent | undefined;
    for await (const chunk of events) {
      for (const frame of decoder.push(chunk as Buffer)) {
        const event = parseInspectionFrame(frame, limits);
        const { advanced, bytes } = sequence.accept(event);
        observedBytes += BigInt(bytes);
        if (event.type === "end") {
          end = event;
          draining = performance.now() + PROCESS_HARD_CAPS.exitGraceMs;
          watch();
        } else {
          await deliver(event, advanced);
        }
        if (failed !== undefined) return undefined;
      }
    }
    try {
      decoder.finish();
    } catch {
      truncated = true; // a crash explains this better, if there was one
    }
    return end;
  };

  const onAbort = (): void => stop("cancelled", "cancelled");
  try {
    cancellation?.addEventListener("abort", onAbort, { once: true });
    if (cancellation?.aborted) onAbort();
    watch();
    stdin.end(BOOTSTRAP);
    jobPipe.end(encodeLengthPrefixed(body));

    let end: InspectionEndEvent | undefined;
    try {
      end = await pump();
    } catch (error) {
      if (error instanceof InspectionProtocolError) stop("crashed", "protocol-violation");
      // Otherwise the pipe broke; the exit status below says why.
    }
    if (failed === undefined) {
      if (draining === undefined) {
        draining = performance.now() + PROCESS_HARD_CAPS.exitGraceMs;
        watch();
      }
      await new Promise<void>((resolve) => { wake = resolve; void closed.then(resolve); });
      wake = undefined;
    }
    if (failed === undefined && (child.exitCode !== 0 || child.signalCode !== null)) {
      if (/heap out of memory/i.test(stderrText)) stop("budget-exceeded", "heap-exceeded");
      else if (child.exitCode === EXIT.lockdown) stop("crashed", "isolation-unverified");
      else if (child.exitCode === EXIT.load) stop("refused", "runtime-unavailable");
      else if (child.exitCode === EXIT.deadline) stop("budget-exceeded", "time-exceeded");
      else stop("crashed", "unclean-exit");
    }
    if (truncated) stop("crashed", "protocol-violation");
    if (failed === undefined && end === undefined) stop("crashed", "terminal-missing");
    if (failed === undefined && end !== undefined) {
      draining = undefined;
      await deliver(end, true);
    }
    if (failed === undefined && end !== undefined) {
      return { result: Object.freeze({ profile: "process", outcome: "completed", value: end }), reaped };
    }
  } finally {
    clearTimeout(timer);
    cancellation?.removeEventListener("abort", onAbort);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    let grace: NodeJS.Timeout | undefined;
    await Promise.race([reaped, new Promise<void>((resolve) => { grace = setTimeout(resolve, PROCESS_HARD_CAPS.reapGraceMs); })]);
    clearTimeout(grace);
    for (const pipe of pipes) pipe.destroy();
  }
  return { result: failed ?? failure("crashed", "unclean-exit"), reaped };
}

/**
 * Creates the process adapter. There is nothing to configure: what runs is
 * fixed, and limits arrive with each job. Slots are shared by all adapters.
 */
export function createProcessIsolationRunner(): IsolationRunner {
  return Object.freeze({
    async run(job: InspectionJob, onEvent: InspectionEventSink): Promise<IsolationResult> {
      let slot: { child?: ChildProcess } | undefined;
      let reaped: Promise<void> = Promise.resolve();
      try {
        const plan = planJob(job);
        if (typeof onEvent !== "function") throw new Refusal("job-invalid");
        if (plan.cancellation?.aborted) return failure("cancelled", "cancelled");
        if (NODE_MAJOR < 24 || process.platform === "win32") throw new Refusal("runtime-unavailable");
        slot = takeSlot(Math.min(
          plan.budgets.maxConcurrency, plan.limits.maxConcurrency, PROCESS_HARD_CAPS.maxConcurrency,
        ));
        const startedAt = performance.now();
        const [modules, grant] = await withinSetup(plan, startedAt, (async () => {
          const loaded = await loadBundle().catch(() => { throw new Refusal("runtime-unavailable"); });
          return [loaded, await resolveGrant(plan)] as const;
        })());
        if (plan.cancellation?.aborted) return failure("cancelled", "cancelled");
        const outcome = await supervise(plan, grant, modules, slot, onEvent, startedAt);
        reaped = outcome.reaped;
        return outcome.result;
      } catch (error) {
        if (error instanceof Stop) return failure(error.outcome, error.code);
        if (error instanceof Refusal) return failure("refused", error.code);
        if (error instanceof IntakeError) return failure("refused", "job-invalid");
        return failure("crashed", "start-failed");
      } finally {
        if (slot !== undefined) {
          const held = slot;
          // Synchronously free in the normal case, later if the kernel has not let go of the child yet.
          if (held.child === undefined || held.child.exitCode !== null || held.child.signalCode !== null || held.child.pid === undefined) freeSlot(held);
          else void reaped.then(() => freeSlot(held));
        }
      }
    },
  });
}

/** What `collectInspection` returns. `files` is empty unless the inspection completed with outcome `observed`. */
export interface CollectedInspection {
  readonly result: IsolationResult;
  readonly files: readonly InspectedFile[];
}

/**
 * Runs `job` and returns its files only if the whole input was observed. After
 * a rejection, crash, cancellation or exceeded budget every partial result is
 * dropped. Retained results are bounded in total, whatever the child sends;
 * passing the bound ends the run as `delivery-failed`. A caller that persists
 * files as they arrive uses the runner directly and must discard them itself.
 */
export async function collectInspection(
  runner: IsolationRunner,
  job: InspectionJob,
  onProgress?: (event: InspectionProgressEvent) => Promise<void> | void,
): Promise<CollectedInspection> {
  const files: InspectedFile[] = [];
  let retained = 0;
  const result = await runner.run(job, async (event) => {
    if (event.type === "progress") return onProgress?.(event);
    if (event.type !== "file") return;
    retained += Buffer.byteLength(JSON.stringify(event.file));
    if (retained > INSPECTION_WIRE_LIMITS.maxResultBytes) throw new Error("inspection result too large");
    files.push(event.file);
  });
  const observed = result.outcome === "completed" && result.value.outcome === "observed";
  return Object.freeze({ result, files: Object.freeze(observed ? files : []) });
}
