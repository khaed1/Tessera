// The process isolation adapter, driven with a trusted fixture entry.
//
// No API lets a caller choose what the child runs, so these tests do not either:
// they copy the compiled modules to a temporary directory, put the fixture
// where the real entry (intake/child.js) belongs, and import the copy.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { getEventListeners } from "node:events";
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, openSync, closeSync, ftruncateSync, readFileSync, realpathSync,
  rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { DEFAULT_INTAKE_LIMITS } from "../dist/intake/policy.js";
import {
  INSPECTION_REJECT_REASONS, INSPECTION_WIRE_LIMITS, InspectionFrameDecoder, InspectionProtocolError, InspectionSequence,
  decodeIntakeLimits, encodeInspectionFrame, encodeIntakeLimits, encodeLengthPrefixed, parseInspectionFrame,
} from "../dist/intake/process-protocol.js";

const DIST = path.resolve(import.meta.dirname, "../dist");
const MiB = 1024 * 1024;
const limits = DEFAULT_INTAKE_LIMITS;

const FIXTURE = String.raw`
import { createHash } from "node:crypto";
import { constants as C, openSync, closeSync, fstatSync } from "node:fs";
import { open, readdir, lstat } from "node:fs/promises";
import { createBoundedHash } from "../verify/sha256.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const digest = (text) => createHash("sha256").update(text).digest("hex");
const file = (path, details = [], size = 0) => ({ type: "file", file: {
  path, size, sha256: digest(""), incomplete: false, findings: details.map((detail) => ({ kind: "probe", detail: String(detail) })),
} });
const progress = (path, declaredBytes, bytesRead, phase = "hashing") => ({ type: "progress", path, declaredBytes, bytesRead, phase });
const attempt = async (run) => { try { await run(); return "allowed"; } catch (error) { return error.code ?? error.name; } };

const openWith = (path, flags) => attempt(async () => { await (await open(path, flags)).close(); });
const openSyncWith = (path, flags) => attempt(() => closeSync(openSync(path, flags)));

async function readText(path) {
  const handle = await open(path);
  try { const { buffer, bytesRead } = await handle.read(Buffer.alloc(65536), 0, 65536, 0); return buffer.toString("utf8", 0, bytesRead); }
  finally { await handle.close(); }
}

async function hashAll(root, name, emit) {
  const handle = await open(name ? root + "/" + name : root);
  try {
    const size = (await handle.stat()).size;
    const hash = createBoundedHash(size);
    const chunk = Buffer.allocUnsafe(1048576);
    let peak = 0;
    for (let at = 0; at < size;) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, at);
      hash.update(chunk.subarray(0, bytesRead));
      at += bytesRead;
      if (at % (64 * 1048576) === 0 || at === size) {
        await emit(progress(name || "input", size, at));
        const m = process.memoryUsage();
        peak = Math.max(peak, m.heapUsed + m.external);
      }
    }
    await emit({ type: "file", file: { path: name || "input", size, sha256: hash.finish(), incomplete: false, findings: [{ kind: "peak", detail: String(peak) }] } });
  } finally { await handle.close(); }
}

export async function runInspection({ input, limits, emit }) {
  const root = input.path;
  if (input.kind === "file") { await hashAll(root, "", emit); return { outcome: "observed" }; }
  const [scenario, argument] = (await readText(root + "/scenario")).split("|");
  switch (scenario) {
    case "hash":
      for (const name of (await readdir(root)).sort()) await hashAll(root, name, emit);
      return { outcome: "observed" };
    case "probe": {
      const seen = {
        sibling: await attempt(() => readText(argument)),
        siblingStat: await attempt(() => lstat(argument)),
        link: await attempt(() => readText(root + "/link")),
        linkedDirectory: await attempt(() => readText(root + "/dirlink/secret")),
        dotdot: await attempt(() => readText(root + "/../sibling")),
        write: await attempt(() => open(root + "/new", "w")),
        writeExisting: await attempt(() => open(root + "/scenario", "r+")),
        guard: await openWith(root, C.O_RDONLY | C.O_DIRECTORY),
        guardSync: await openSyncWith(root, C.O_RDONLY | C.O_DIRECTORY),
        guardRead: await attempt(async () => {
          const handle = await open(root, C.O_RDONLY | C.O_DIRECTORY);
          try { await handle.read(Buffer.alloc(1), 0, 1, 0); } finally { await handle.close(); }
        }),
        directoryAsFile: [await openWith(root), await openSyncWith(root)].join(),
        fileAsDirectory: [await openWith(root + "/scenario", C.O_DIRECTORY), await openSyncWith(root + "/scenario", C.O_DIRECTORY)].join(),
        guardLink: [await openWith(root + "/dirlink", C.O_DIRECTORY), await openSyncWith(root + "/dirlink", C.O_DIRECTORY)].join(),
        guardOutside: [await openWith(argument + "-dir", C.O_DIRECTORY), await openSyncWith(argument + "-dir", C.O_DIRECTORY)].join(),
        guardParent: await openWith(root.slice(0, root.lastIndexOf("/")), C.O_DIRECTORY),
        guardWrite: [await openWith(root, C.O_DIRECTORY | C.O_RDWR), await openSyncWith(root, C.O_DIRECTORY | C.O_CREAT)].join(),
        net: await attempt(() => import("node:net")),
        http: await attempt(() => import("node:http")),
        dns: await attempt(() => import("node:dns")),
        child: await attempt(() => import("node:child_process")),
        worker: await attempt(() => import("node:worker_threads")),
        module: await attempt(() => import("node:module")),
        data: await attempt(() => import("data:text/javascript,1")),
        unlisted: await attempt(() => import("./process.js")),
        getBuiltin: await attempt(() => process.getBuiltinModule("net")),
        binding: await attempt(() => process.binding("tcp_wrap")),
        kill: await attempt(() => process.kill(process.ppid, 0)),
        eval: await attempt(() => (0, eval)("1")),
        globals: [typeof fetch, typeof WebSocket, typeof require, typeof process.stdin].join(),
        env: Object.keys(process.env).length,
        argv: process.argv.length + ":" + process.execArgv.filter((a) => /^--(import|require|inspect|allow)/.test(a)).length,
        limit: typeof limits.maxFileBytes + limits.maxFileBytes,
      };
      await emit(file("probe", [JSON.stringify(seen)]));
      return { outcome: "observed" };
    }
    case "fds": {
      // The kinds of the descriptors this process holds: pipes, sockets and character devices are
      // expected; an open file or directory would be state inherited from the parent.
      const held = [];
      for (let fd = 0; fd < 1024; fd += 1) {
        let stats;
        try { stats = fstatSync(fd); } catch (error) { if (error.code !== "EBADF") held.push(fd + ":" + error.code); continue; }
        if (stats.isFile() || stats.isDirectory() || stats.isSymbolicLink() || stats.isBlockDevice()) {
          held.push(fd + ":" + (stats.isFile() ? "file" : stats.isDirectory() ? "directory" : "other"));
        }
      }
      await emit(file("fds", [JSON.stringify({ held, env: Object.keys(process.env).length })]));
      return { outcome: "observed" };
    }
    case "hang": await emit(file("pid", [process.pid])); setInterval(() => {}, 1000); return new Promise(() => {});
    case "spin": await emit(file("pid", [process.pid])); for (;;);
    case "stalled": await emit(file("pid", [process.pid])); for (;;) { await emit(progress("a", 10, 1)); await sleep(50); }
    case "slow": for (let i = 1; i <= 30; i += 1) { await sleep(100); await emit(progress("a", 60000, i * 2000)); }
      await emit(file("a", [], 60000)); return { outcome: "observed" };
    case "flood": for (let i = 0; i < 150; i += 1) await emit(file("f" + i, Array(20).fill(Date.now() + "x".repeat(10000)))); return { outcome: "observed" };
    case "raw": for (const text of JSON.parse(argument)) await emit({ __raw: text }); return { outcome: "observed" };
    case "rejected": return { outcome: "rejected", reason: "intake/link-rejected" };
    case "internal": if (argument) throw Object.assign(new Error("secret text"), { code: argument });
      return { outcome: "rejected", reason: "inspection/unsupported-container" };
    case "coded": throw Object.assign(new Error("secret text"), { code: "intake/path-collision" });
    case "badreason": return { outcome: "rejected", reason: "secret text" };
    case "throw": throw new Error("secret text");
    case "exit": await emit(file("a")); process.exit(Number(argument));
    case "idleout": await emit(file("a")); return new Promise(() => {});
    case "heap": { const keep = []; for (;;) keep.push(new Array(100000).fill(keep.length + 0.5)); }
    case "pileup": await Promise.all(Array.from({ length: 100 }, (_, i) => emit(file("f" + i)))); return { outcome: "observed" };
    case "many": for (let i = 0; i < Number(argument); i += 1) await emit(file("f" + i)); return { outcome: "observed" };
  }
}
`;

let base;
let adapter;
let dirs = 0;

function install(name, entry, patch = {}) {
  const root = path.join(base, name);
  cpSync(DIST, path.join(root, "dist"), { recursive: true });
  writeFileSync(path.join(root, "package.json"), '{"type":"module"}');
  const target = path.join(root, "dist/intake/child.js");
  rmSync(target, { force: true });
  if (entry !== null) writeFileSync(target, entry);
  for (const [file, edit] of Object.entries(patch)) {
    const full = path.join(root, "dist", file);
    const text = readFileSync(full, "utf8");
    const edited = edit(text);
    assert.notEqual(edited, text, `patch did not apply to ${file}`);
    writeFileSync(full, edited);
  }
  return import(pathToFileURL(path.join(root, "dist/intake/process.js")).href);
}

function input(scenario) {
  const dir = path.join(base, "inputs", `in${dirs += 1}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "scenario"), scenario);
  return dir;
}

const smallHeap = 64n * BigInt(MiB);
function job(dir, { policy = {}, budgets = {}, ...rest } = {}) {
  return {
    input: { path: dir, kind: "directory" }, policy: { ...limits, ...policy },
    budgets: { timeMs: 20_000, inactivityMs: 15_000, heapBytes: 128n * BigInt(MiB), maxConcurrency: 4, ...budgets }, ...rest,
  };
}

async function run(target, options, sink = () => {}, module = adapter) {
  const events = [];
  const result = await module.createProcessIsolationRunner().run(
    typeof target === "string" ? job(target, options) : target,
    (event) => { events.push(event); return sink(event); },
  );
  return { result, events };
}

const failed = (outcome, code) => ({ profile: "process", outcome, code });
const pidOf = (event) => Number(event.file.findings[0].detail);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

before(async () => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), "tessera-process-")));
  adapter = await install("trusted", FIXTURE);
});
after(() => rmSync(base, { recursive: true, force: true }));

describe("wire protocol", () => {
  const progress = { type: "progress", path: "a/b", declaredBytes: 10, bytesRead: 3, phase: "hashing" };
  const file = { type: "file", file: { path: "a/b", size: 10, sha256: "0".repeat(64), findings: [{ kind: "k", detail: "d" }], incomplete: false } };
  const end = { type: "end", outcome: "observed" };
  const parse = (value) => parseInspectionFrame(Buffer.from(typeof value === "string" ? value : JSON.stringify(value)), limits);
  const refused = (value) => assert.throws(() => parse(value), InspectionProtocolError, JSON.stringify(value));

  test("round-trips every event through any chunking", () => {
    const all = [progress, file, end, { type: "end", outcome: "rejected", reason: "intake/input-changed" }];
    const bytes = Buffer.concat(all.map((event) => encodeInspectionFrame(event, limits)));
    for (const size of [1, 3, 4, 5, 64, bytes.length]) {
      const decoder = new InspectionFrameDecoder();
      const seen = [];
      for (let at = 0; at < bytes.length; at += size) {
        for (const body of decoder.push(bytes.subarray(at, at + size))) seen.push(parseInspectionFrame(body, limits));
      }
      decoder.finish();
      assert.deepEqual(seen, all);
    }
  });

  test("bounds the declared frame length before buffering, and refuses truncation", () => {
    const header = (length) => { const b = Buffer.alloc(4); b.writeUInt32BE(length); return b; };
    for (const length of [0, INSPECTION_WIRE_LIMITS.maxFrameBytes + 1, 0xffffffff]) {
      assert.throws(() => [...new InspectionFrameDecoder().push(header(length))], InspectionProtocolError);
    }
    assert.deepEqual([...new InspectionFrameDecoder().push(header(INSPECTION_WIRE_LIMITS.maxFrameBytes))], []);
    for (const part of [header(5).subarray(0, 2), Buffer.concat([header(5), Buffer.from("ab")])]) {
      const decoder = new InspectionFrameDecoder();
      assert.deepEqual([...decoder.push(part)], []);
      assert.throws(() => decoder.finish(), InspectionProtocolError);
    }
  });

  test("refuses unknown, missing, mistyped and unsafe fields", () => {
    for (const change of [
      { bytesRead: -1 }, { bytesRead: 1.5 }, { bytesRead: "3" }, { bytesRead: 11 }, { declaredBytes: 2 ** 53 },
      { declaredBytes: Number(limits.maxFileBytes) + 1 }, { phase: "other" }, { extra: 1 }, { type: "log" }, { path: undefined },
    ]) refused({ ...progress, ...change });
    for (const bad of ["/a", "../a", "a/../b", "a//b", "a\\b", "C:/x", "", "cafe\u0301", "a\0b", "a\ud800", "x".repeat(4097), 7, null]) {
      refused({ ...progress, path: bad });
      refused({ ...file, file: { ...file.file, path: bad } });
    }
    for (const change of [
      { sha256: "0".repeat(63) }, { sha256: "A".repeat(64) }, { size: null }, { incomplete: 0 }, { findings: {} },
      { findings: [{ kind: "", detail: "" }] }, { findings: [{ kind: "k" }] }, { findings: [{ kind: "k", detail: "d", severity: "x" }] },
      { findings: [{ kind: "k", detail: "\ud800" }] },
    ]) refused({ ...file, file: { ...file.file, ...change } });
    for (const bad of [{ ...end, reason: "intake/link-rejected" }, { type: "end", outcome: "rejected" }, { type: "end", outcome: "rejected", reason: "free text" }, { type: "end", outcome: "ok" }, [], null, 1]) refused(bad);
  });

  test("refuses bytes the encoder would not have produced", () => {
    const text = JSON.stringify(progress);
    for (const bad of [` ${text}`, `\uFEFF${text}`, text.replace('"bytesRead":3', '"bytesRead":3.0'), text.replace(":3", ":-0"),
      text.replace('"type"', '"path":"z","type"'), text.replace("a/b", "\\u0061/b"), `${text}x`, "{"]) refused(bad);
    assert.throws(() => parseInspectionFrame(Buffer.from([0x22, 0xff, 0x22]), limits), InspectionProtocolError);
  });

  test("refuses results over the finding and frame bounds, at the boundary", () => {
    const withFindings = (n, detail) => ({ ...file, file: { ...file.file, findings: Array(n).fill({ kind: "k", detail }) } });
    const { maxFindingsPerFile, maxFindingDetailLength } = INSPECTION_WIRE_LIMITS;
    const tooLarge = (error) => error.code === "intake/result-too-large";
    assert.ok(encodeInspectionFrame(withFindings(maxFindingsPerFile, ""), limits));
    assert.throws(() => encodeInspectionFrame(withFindings(maxFindingsPerFile + 1, ""), limits), tooLarge);
    assert.ok(encodeInspectionFrame(withFindings(1, "d".repeat(maxFindingDetailLength)), limits));
    assert.throws(() => encodeInspectionFrame(withFindings(1, "d".repeat(maxFindingDetailLength + 1)), limits), tooLarge);
    assert.throws(() => encodeInspectionFrame(withFindings(70, "d".repeat(maxFindingDetailLength)), limits), tooLarge);
  });

  test("enforces order, uniqueness, monotonic progress and package limits", () => {
    const at = (bytesRead, extra = {}) => ({ ...progress, bytesRead, ...extra });
    const result = (name, extra = {}) => ({ type: "file", file: { ...file.file, path: name, ...extra } });
    const accept = (events, policy = limits) => { const s = new InspectionSequence(policy); return events.map((event) => s.accept(event)); };
    assert.deepEqual(accept([at(3), at(3), at(10), at(10, { phase: "done" }), file, result("c"), end]).map((r) => [r.advanced, r.bytes]),
      [[true, 3], [false, 0], [true, 7], [false, 0], [true, 0], [true, 10], [true, 0]]);
    for (const events of [
      [end, end], [end, file], [at(1), end], [at(3), at(2)], [at(1), at(2, { path: "c" })], [at(1), result("c")], [file, file],
      [file, at(1)], [at(1), at(2, { declaredBytes: 11 })], [at(1), result("a/b", { size: 9 })],
    ]) assert.throws(() => accept(events), InspectionProtocolError);
    assert.ok(accept([at(1), result("a/b", { size: 9, incomplete: true }), end]));
    assert.ok(accept([at(1), { type: "end", outcome: "rejected", reason: "intake/input-changed" }]));
    assert.throws(() => accept([result("a"), result("b")], { ...limits, maxEntries: 1 }), InspectionProtocolError);
    assert.throws(() => accept([result("a"), result("b")], { ...limits, maxFileBytes: 15n, maxPackageBytes: 19n }), InspectionProtocolError);
    assert.throws(() => accept(Array(INSPECTION_WIRE_LIMITS.maxStalledProgress + 1).fill(at(0))), InspectionProtocolError);
  });

  test("counts each byte once across phases, and never proves more than the package cap", () => {
    const at = (path, bytesRead, phase, declaredBytes = 10) => ({ ...progress, path, declaredBytes, bytesRead, phase });
    const result = (path, size, extra = {}) => ({ type: "file", file: { ...file.file, path, size, ...extra } });
    const tight = { ...limits, maxFileBytes: 10n, maxPackageBytes: 20n };
    const s = new InspectionSequence(tight);
    const seen = [
      at("a", 6, "header-scan"), at("a", 4, "hashing"), at("a", 10, "hashing"), at("a", 10, "header-scan"), at("a", 10, "pickle-scan"),
      result("a", 10), at("b", 3, "hashing"), at("b", 10, "done"), result("b", 10), end,
    ].map((event) => s.accept(event));
    assert.deepEqual(seen.map((r) => r.bytes), [6, 0, 4, 0, 0, 0, 3, 0, 7, 0]);
    // A second pass over known bytes is still activity; "done" alone is not.
    assert.deepEqual(seen.map((r) => r.advanced), [true, true, true, true, true, true, true, false, true, true]);
    assert.equal(seen.reduce((sum, r) => sum + r.bytes, 0), Number(tight.maxPackageBytes));

    const over = new InspectionSequence(tight);
    over.accept(result("a", 10));
    over.accept(result("b", 1));
    assert.throws(() => over.accept(at("c", 0, "hashing")), InspectionProtocolError); // before any of it is read
    const exact = new InspectionSequence(tight);
    exact.accept(result("a", 10));
    assert.ok(exact.accept(at("c", 0, "hashing")));
    const shrunk = new InspectionSequence(tight);
    shrunk.accept(at("a", 9, "hashing"));
    assert.throws(() => shrunk.accept(result("a", 8, { incomplete: true })), InspectionProtocolError);
  });

  test("carries bigint limits exactly and refuses anything else", () => {
    const odd = { ...limits, maxFileBytes: 2n ** 43n + 1n, maxPackageBytes: 2n ** 44n };
    const wire = JSON.parse(JSON.stringify(encodeIntakeLimits({ ...odd, extra: "dropped" })));
    assert.deepEqual(decodeIntakeLimits(wire), odd);
    for (const bad of [{ ...wire, extra: 1 }, { ...wire, maxFileBytes: 5 }, { ...wire, maxFileBytes: "0x5" }, { ...wire, maxFileBytes: "99999999999999999999" }, { ...wire, maxEntries: "1" }, { ...wire, time: null }]) {
      assert.throws(() => decodeIntakeLimits(bad));
    }
    assert.ok(INSPECTION_REJECT_REASONS.includes("intake/link-rejected"));
  });
});

describe("isolation", { timeout: 120_000 }, () => {
  test("inspects a directory and a single file, with correct digests", async () => {
    const dir = input("hash");
    writeFileSync(path.join(dir, "weights"), Buffer.alloc(3 * MiB + 7, 5));
    const { result, events } = await run(dir);
    assert.deepEqual(result, { profile: "process", outcome: "completed", value: { type: "end", outcome: "observed" } });
    const weights = events.find((event) => event.type === "file" && event.file.path === "weights").file;
    assert.equal(weights.sha256, createHash("sha256").update(readFileSync(path.join(dir, "weights"))).digest("hex"));
    assert.deepEqual(events.at(-1), result.value);
    const single = await run({ ...job(dir), input: { path: path.join(dir, "weights"), kind: "file" } });
    assert.equal(single.result.outcome, "completed");
    assert.equal(single.events.at(-2).file.sha256, weights.sha256);
  });

  test("Node itself refuses every other access under the exact flags used", () => {
    const dir = input("none");
    const sibling = `${dir}-sibling`;
    writeFileSync(sibling, "secret");
    // Only places this test created outside the grant are probed, never anything of the host.
    const elsewhere = path.join(base, "elsewhere");
    mkdirSync(elsewhere, { recursive: true });
    writeFileSync(path.join(elsewhere, "secret"), "secret");
    const probe = `const t=(f)=>{try{f();return "allowed"}catch(e){return e.code}};const fs=require("fs");console.log(JSON.stringify({
      own:t(()=>fs.readFileSync(${JSON.stringify(path.join(dir, "scenario"))})),
      sibling:t(()=>fs.readFileSync(${JSON.stringify(sibling)})), parent:t(()=>fs.readdirSync(${JSON.stringify(path.dirname(dir))})),
      elsewhere:t(()=>fs.readFileSync(${JSON.stringify(path.join(elsewhere, "secret"))})), base:t(()=>fs.readdirSync(${JSON.stringify(base)})),
      write:t(()=>fs.writeFileSync(${JSON.stringify(path.join(dir, "new"))},"x")), remove:t(()=>fs.unlinkSync(${JSON.stringify(path.join(dir, "scenario"))})),
      spawn:t(()=>{const r=require("child_process").spawnSync(process.execPath,["-v"]);if(r.error)throw r.error}),
      worker:t(()=>new (require("worker_threads").Worker)("1",{eval:true})), addon:t(()=>process.dlopen({exports:{}},"/x.node")),
      wasi:t(()=>new (require("wasi").WASI)({version:"preview1"})), inspector:t(()=>new (require("inspector").Session)().connect()),
      eval:t(()=>{try{eval("1")}catch(e){throw {code:e.name}}}), heap:Math.round(require("v8").getHeapStatistics().heap_size_limit/1048576)}))`;
    const { stdout } = spawnSync(process.execPath, adapter.inspectionChildArguments(dir, smallHeap), { input: probe, env: {}, encoding: "utf8" });
    const { heap, ...seen } = JSON.parse(stdout);
    const no = "ERR_ACCESS_DENIED";
    assert.deepEqual(seen, {
      own: "allowed", sibling: no, parent: no, elsewhere: no, base: no, write: no, remove: no, spawn: no, worker: no,
      addon: "ERR_DLOPEN_DISABLED", wasi: no, inspector: no, eval: "EvalError",
    });
    assert.equal(heap, 64);
    assert.ok(existsSync(path.join(dir, "scenario")) && !existsSync(path.join(dir, "new")));
  });

  test("the inspection code gets no other file, link, write, network, process or inherited state", async () => {
    const sibling = path.join(base, "inputs", "sibling");
    const outside = path.join(base, "outside");
    mkdirSync(outside, { recursive: true });
    writeFileSync(path.join(outside, "secret"), "secret");
    const dir = input(`probe|${sibling}`);
    writeFileSync(sibling, "secret");
    mkdirSync(`${sibling}-dir`);
    symlinkSync(sibling, path.join(dir, "link"));
    symlinkSync(outside, path.join(dir, "dirlink"));
    const names = ["TESSERA_SECRET", "NODE_V8_COVERAGE", "NODE_OPTIONS"];
    const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
    let events;
    let result;
    try {
      Object.assign(process.env, { TESSERA_SECRET: "x", NODE_V8_COVERAGE: path.join(base, "coverage"), NODE_OPTIONS: "--allow-child-process --no-warnings" });
      ({ events, result } = await run(dir));
    } finally {
      for (const name of names) {
        if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name];
      }
    }
    assert.equal(result.outcome, "completed");
    const no = "ERR_ACCESS_DENIED";
    assert.deepEqual(JSON.parse(events[0].file.findings[0].detail), {
      sibling: no, siblingStat: no, link: "intake/link-rejected", linkedDirectory: "intake/link-rejected", dotdot: "ERR_INVALID_ARG_VALUE",
      write: no, writeExisting: no,
      guard: "allowed", guardSync: "allowed", guardRead: "EISDIR", directoryAsFile: "intake/special-file-rejected,intake/special-file-rejected",
      fileAsDirectory: "ENOTDIR,ENOTDIR", guardLink: "intake/link-rejected,intake/link-rejected",
      guardOutside: `${no},${no}`, guardParent: no, guardWrite: `${no},${no}`, net: no, http: no, dns: no, child: no, worker: no, module: no, data: no, unlisted: no,
      getBuiltin: no, binding: no, kill: no, eval: "EvalError", globals: "undefined,undefined,undefined,undefined",
      env: 0, argv: "2:1", limit: `bigint${limits.maxFileBytes}`,
    });
    assert.ok(!existsSync(path.join(dir, "new")));
  });

  test("the child process holds only its pipes and an empty environment", async () => {
    // A descriptor the parent holds open while the child starts must not reach it. The child reports
    // the kinds of its own descriptors, so nothing outside the test is consulted.
    const leaked = openSync(path.join(base, "trusted/package.json"), "r");
    let outcome;
    try {
      outcome = await run(input("fds"));
    } finally {
      closeSync(leaked);
    }
    assert.equal(outcome.result.outcome, "completed");
    assert.deepEqual(JSON.parse(outcome.events[0].file.findings[0].detail), { held: [], env: 0 });
  });

  test("refuses ambiguous, overbroad and unavailable grants without starting anything", async () => {
    const dir = input("hash");
    const link = `${dir}-link`;
    symlinkSync(dir, link);
    for (const name of ["a*b", "a,b", "a\nb"]) mkdirSync(path.join(base, name));
    const cases = [
      [link, "grant-ambiguous"], [path.join(link, "scenario"), "grant-ambiguous"], [`${dir}/`, "grant-ambiguous"], [`${dir}/../x`, "grant-ambiguous"],
      ["relative", "grant-ambiguous"], ["", "grant-ambiguous"], [path.join(base, "a*b"), "grant-ambiguous"], [path.join(base, "a,b"), "grant-ambiguous"],
      [path.join(base, "a\nb"), "grant-ambiguous"], [`${dir}\0`, "grant-ambiguous"], ["/", "grant-overbroad"], ["/usr", "grant-overbroad"],
      [realpathSync(tmpdir()), "grant-overbroad"], [path.dirname(process.execPath), "grant-overbroad"],
      [path.join(base, "trusted"), "grant-overbroad"], [path.join(dir, "missing"), "input-unavailable"], [path.join(dir, "scenario"), "input-unavailable"],
    ];
    // The home directory is protected as well; it is a case only where this account's home resolves.
    const home = (() => { try { return realpathSync(homedir()); } catch { return undefined; } })();
    if (home !== undefined && home !== path.parse(home).root) cases.push([home, "grant-overbroad"]);
    for (const [target, code] of cases) {
      assert.deepEqual((await run(target)).result, failed("refused", code), target);
    }
    assert.deepEqual((await run({ ...job(dir), input: { path: dir, kind: "file" } })).result, failed("refused", "input-unavailable"));
    assert.equal(adapter.activeInspectionCount(), 0);
  });

  test("refuses invalid jobs, and a missing entry module", async () => {
    const dir = input("hash");
    for (const bad of [
      null, {}, { ...job(dir), policy: { ...limits, maxEntries: 0 } }, job(dir, { budgets: { timeMs: 0 } }), job(dir, { budgets: { inactivityMs: Infinity } }),
      job(dir, { budgets: { heapBytes: smallHeap - 1n } }), job(dir, { budgets: { heapBytes: 1e9 } }), job(dir, { budgets: { maxConcurrency: 1.5 } }),
      job(dir, { cancellation: {} }), { ...job(dir), input: { path: dir, kind: "tar" } }, { ...job(dir), input: { path: dir, kind: "directory", totalBytes: -1n } },
    ]) assert.deepEqual((await run(bad ?? {})).result, failed("refused", "job-invalid"));
    const empty = await install("empty", null);
    assert.deepEqual((await run(dir, {}, undefined, empty)).result, failed("refused", "runtime-unavailable"));
    const broken = await install("broken", 'import "node:net"; export async function runInspection() {}');
    assert.deepEqual((await run(dir, {}, undefined, broken)).result, failed("refused", "runtime-unavailable"));
  });

  test("does not start the entry when a permission the flags should remove is present", async () => {
    const loose = await install("loose", FIXTURE, { "intake/process.js": (text) => text.replace('"--no-addons",', '"--no-addons", "--allow-worker",') });
    const { result, events } = await run(input("hash"), {}, undefined, loose);
    assert.deepEqual([result, events], [failed("crashed", "isolation-unverified"), []]);
  });
});

describe("results", { timeout: 120_000 }, () => {
  test("a rejection is a completed inspection with a fixed reason", async () => {
    for (const [scenario, reason] of [
      ["rejected", "intake/link-rejected"], ["coded", "intake/path-collision"],
      ["internal", "intake/format-unsupported"], ["internal|inspection/short-read", "intake/input-changed"],
    ]) {
      const { result } = await run(input(scenario));
      assert.deepEqual(result, { profile: "process", outcome: "completed", value: { type: "end", outcome: "rejected", reason } });
    }
  });

  test("crashes give a fixed code and never the child's own words", async () => {
    for (const [scenario, code] of [
      ["throw", "unclean-exit"], ["badreason", "unclean-exit"], ["exit|3", "unclean-exit"], ["exit|0", "terminal-missing"],
      ["idleout", "terminal-missing"], ["pileup", "unclean-exit"],
    ]) {
      const { result, events } = await run(input(scenario));
      assert.deepEqual(result, failed("crashed", code), scenario);
      assert.ok(events.every((event) => event.type !== "end"), scenario);
    }
  });

  test("malformed output from a child is refused", async () => {
    const hostile = await install("hostile", FIXTURE, {
      "intake/process-protocol.js": (text) => text.replace("export function encodeInspectionFrame(event, limits) {",
        '$&\n    if (event.__raw !== undefined) return Buffer.from(event.__raw, "latin1");'),
    });
    const frame = (text) => encodeLengthPrefixed(Buffer.from(text)).toString("latin1");
    const end = frame('{"type":"end","outcome":"observed"}');
    for (const parts of [["junkjunk"], ["\xff\xff\xff\xff"], ["\0\0\0\0"], [frame("{}")], [frame("not json")], [end], [end, end], [frame('{"type":"end","outcome":"rejected","reason":"secret"}')]]) {
      const { result, events } = await run(input(`raw|${JSON.stringify(parts)}`), {}, undefined, hostile);
      assert.deepEqual([result, events], [failed("crashed", "protocol-violation"), []], JSON.stringify(parts));
    }
  });

  test("a valid terminal frame without a clean exit is not a result", async () => {
    const dirty = await install("dirty", FIXTURE, { "intake/process.js": (text) => text.replace("exit(0);", "exit(9);") });
    const lingering = await install("lingering", FIXTURE, {
      "intake/process.js": (text) => text.replace("exit(0);", "setInterval(() => {}, 1000);").replace("exitGraceMs: 5_000", "exitGraceMs: 200"),
    });
    for (const [module, code] of [[dirty, "unclean-exit"], [lingering, "exit-timeout"]]) {
      const { result, events } = await run(input("hash"), {}, undefined, module);
      assert.deepEqual(result, failed("crashed", code));
      assert.ok(events.every((event) => event.type !== "end"));
    }
  });

  test("a failing consumer ends the run", async () => {
    const { result, events } = await run(input("many|50"), {}, () => { throw new Error("secret"); });
    assert.deepEqual([result, events.length], [failed("crashed", "delivery-failed"), 1]);
  });

  test("a slow consumer holds the child back", async () => {
    let released = 0;
    const { result, events } = await run(input("flood"), {}, async () => {
      if (released === 0) { await sleep(800); released = Date.now(); }
    });
    assert.equal(result.outcome, "completed");
    const early = events.filter((event) => event.type === "file" && Number(event.file.findings[0].detail.slice(0, 13)) < released).length;
    assert.ok(early <= 10, `${early} of 150 events of 200 kB were produced while the first was being handled`);
  });
});

describe("budgets", { timeout: 120_000 }, () => {
  test("wall clock stops a child that only spins or stalls", async () => {
    assert.deepEqual((await run(input("spin"), { budgets: { timeMs: 1500 } })).result, failed("budget-exceeded", "time-exceeded"));
  });

  test("only new bytes extend the inactivity budget", async () => {
    const started = performance.now();
    const { result, events } = await run(input("stalled"), { budgets: { inactivityMs: 1500 } });
    assert.deepEqual(result, failed("budget-exceeded", "inactivity-exceeded"));
    assert.ok(events.length > 1);
    assert.ok(performance.now() - started < 8000);
    // 30 steps of 100 ms run far past an 1500 ms allowance because each one reads more.
    assert.equal((await run(input("slow"), { budgets: { inactivityMs: 1500 } })).result.outcome, "completed");
  });

  test("the wall clock is sized at launch: an unknown total gets the package cap, a known total its own size", async () => {
    const time = { baseMs: 1000, bytesPerMs: 1n, maxMs: 20_000 };
    // Unknown total: planned for 4 TiB, so the 20 s ceiling applies and the 3 s run completes.
    assert.equal((await run(input("slow"), { policy: { time } })).result.outcome, "completed");
    // The same run under a 1.5 s ceiling is stopped, although it keeps making progress.
    assert.deepEqual((await run(input("slow"), { policy: { time: { ...time, maxMs: 1500 } } })).result, failed("budget-exceeded", "time-exceeded"));
    // Known total of 1 MB at 100 bytes/ms plans 11 s, so the 3 s run completes.
    const known = job(input("slow"), { policy: { time: { ...time, bytesPerMs: 100n } } });
    known.input = { ...known.input, totalBytes: 1_000_000n };
    assert.equal((await run(known)).result.outcome, "completed");
    // A caller ceiling tighter than the plan still applies.
    const capped = { ...known, budgets: { ...known.budgets, timeMs: 1500 } };
    assert.deepEqual((await run(capped)).result, failed("budget-exceeded", "time-exceeded"));
  });

  test("a file's budgets follow its real size when the stated total is too low", async () => {
    const target = path.join(input("unused"), "sparse");
    const fd = openSync(target, "w");
    ftruncateSync(fd, 64 * MiB);
    closeSync(fd);
    // At 1 ms per KiB the real size plans 65 s and the stated byte 2 ms, too short even to start.
    const options = { policy: { time: { baseMs: 1, bytesPerMs: 1024n, maxMs: 100_000 } } };
    const { result } = await run({ ...job(target, options), input: { path: target, kind: "file", totalBytes: 1n } });
    assert.equal(result.outcome, "completed");
  });

  test("a consumer that never returns is bounded too", async () => {
    const { result } = await run(input("hash"), { budgets: { inactivityMs: 1500 } }, () => new Promise(() => {}));
    assert.deepEqual(result, failed("budget-exceeded", "delivery-timeout"));
  });

  test("heap exhaustion is contained and reported", async () => {
    assert.deepEqual((await run(input("heap"), { budgets: { heapBytes: smallHeap } })).result, failed("budget-exceeded", "heap-exceeded"));
  });

  test("memory stays flat as a sparse file grows", async () => {
    const peaks = [];
    for (const size of [64 * MiB, 1024 * MiB]) {
      const dir = input("unused");
      const target = path.join(dir, "sparse");
      const fd = openSync(target, "w");
      ftruncateSync(fd, size);
      closeSync(fd);
      const { result, events } = await run({ ...job(dir, { budgets: { heapBytes: smallHeap } }), input: { path: target, kind: "file" } });
      assert.equal(result.outcome, "completed");
      peaks.push(Number(events.at(-2).file.findings[0].detail));
    }
    assert.ok(Math.abs(peaks[1] - peaks[0]) < 8 * MiB, `peaks ${peaks}`);
  });

  test("default budgets leave the policy in charge", () => {
    assert.deepEqual(adapter.defaultInspectionBudgets(limits), {
      timeMs: limits.time.maxMs, inactivityMs: limits.inactivity.maxMs, heapBytes: BigInt(limits.heap.maxMs), maxConcurrency: 4,
    });
  });
});

describe("budget plan at launch", () => {
  const TiB = 1024n ** 4n;
  const H36 = 36 * 60 * 60 * 1000;
  // `adapter` loads in a before hook, so nothing here may read it while the suite is defined.
  let budgets;
  before(() => { budgets = adapter.defaultInspectionBudgets(limits); });
  const plan = (known, extra) => adapter.planInspectionBudgets(limits, extra ?? budgets, known);
  // ceil(bytes / 50 000) + 300 000 ms, in exact integers.
  const wallFor = (bytes) => Number(300_000n + (bytes + 49_999n) / 50_000n);

  test("hard caps: the wall clock is the policy's 36-hour cap, and the policy default is that cap", () => {
    assert.equal(adapter.PROCESS_HARD_CAPS.timeMs, H36);
    assert.equal(limits.time.maxMs, H36);
  });

  test("a 4 TiB package needs 88 260 931 ms: over 24 h, under 36 h", () => {
    const wall = plan({ totalBytes: 4n * TiB }).wallMs;
    assert.equal(wall, 88_260_931);
    assert.equal(wall, wallFor(4n * TiB));
    assert.ok(wall > 24 * 60 * 60 * 1000 && wall < H36);
  });

  test("1 TiB per file and 4 TiB per package at, and one byte either side of, the bound", () => {
    for (const bytes of [TiB - 1n, TiB, TiB + 1n, 4n * TiB - 1n, 4n * TiB, 4n * TiB + 1n]) {
      assert.equal(plan({ totalBytes: bytes }).wallMs, wallFor(bytes > 4n * TiB ? 4n * TiB : bytes));
    }
    assert.equal(plan({ totalBytes: 1n * TiB }).wallMs, 22_290_233);
  });

  test("an unknown total is planned for the package cap", () => {
    assert.equal(plan({}).plannedBytes, 4n * TiB);
    assert.equal(plan({}).wallMs, 88_260_931);
  });

  test("a compressed input is planned for its worst expansion, up to the package cap", () => {
    const gib = 1024n ** 3n;
    assert.equal(plan({ totalBytes: gib, encoding: "compressed" }).plannedBytes, 100n * gib);
    assert.equal(plan({ totalBytes: gib, encoding: "compressed" }).wallMs, wallFor(100n * gib));
    assert.equal(plan({ totalBytes: 1n * TiB, encoding: "compressed" }).plannedBytes, 4n * TiB);
    assert.equal(plan({ totalBytes: 1n * TiB, encoding: "stored" }).plannedBytes, TiB);
  });

  test("heap is fixed at launch: 2 GiB at most, 64 MiB at least, and never above the caller's cap", () => {
    assert.equal(plan({ totalBytes: 4n * TiB }).heapBytes, 2048n * 1024n * 1024n);
    assert.equal(plan({ totalBytes: 1n }).heapBytes, 256n * 1024n * 1024n + 1n);
    const tiny = { ...limits, heap: { baseMs: 1, bytesPerMs: 256n, maxMs: 1 } };
    assert.equal(adapter.planInspectionBudgets(tiny, budgets, { totalBytes: 1n }).heapBytes, adapter.PROCESS_HARD_CAPS.minHeapBytes);
    const capped = { ...budgets, heapBytes: 128n * 1024n * 1024n };
    assert.equal(plan({ totalBytes: 4n * TiB }, capped).heapBytes, 128n * 1024n * 1024n);
  });

  test("inactivity scales at its own rate from proven bytes, apart from the wall clock", () => {
    const idle = (bytes, extra = {}) => adapter.inspectionInactivityMs({ ...limits, ...extra.policy }, { ...budgets, ...extra.budgets }, bytes);
    const step = 64n * 1024n * 1024n;
    for (const [bytes, ms] of [
      [0n, 60_000], [1n, 60_001], [step, 60_001], [step + 1n, 60_002], [TiB - 1n, 76_384], [TiB, 76_384], [TiB + 1n, 76_385],
      [4n * TiB, 125_536],
    ]) assert.equal(idle(bytes), ms, `${bytes}`);
    assert.equal(idle(4n * TiB, { policy: { time: { ...limits.time, bytesPerMs: 1n } } }), 125_536);
    assert.equal(idle(4n * TiB, { budgets: { inactivityMs: 1500 } }), 1500);
    const greedy = { inactivity: { baseMs: 1, bytesPerMs: 1n, maxMs: 2 ** 31 - 1 } };
    assert.equal(idle(4n * TiB, { policy: greedy, budgets: { inactivityMs: 2 ** 31 - 1 } }), adapter.PROCESS_HARD_CAPS.inactivityMs);
  });

  test("a policy that assumes faster storage is used as written, not relaxed", () => {
    const fast = { ...limits, time: { ...limits.time, bytesPerMs: 1_000_000n } };
    assert.equal(adapter.planInspectionBudgets(fast, budgets, { totalBytes: TiB }).wallMs, 300_000 + 1_099_512);
  });

  test("the hard caps hold when the caller asks for more too", () => {
    const most = { timeMs: Number.MAX_SAFE_INTEGER, inactivityMs: Number.MAX_SAFE_INTEGER, heapBytes: 1n << 60n, maxConcurrency: 999 };
    const greedy = {
      ...limits, time: { baseMs: 1, bytesPerMs: 1n, maxMs: 2 ** 31 - 1 }, heap: { baseMs: 1, bytesPerMs: 1n, maxMs: Number.MAX_SAFE_INTEGER },
    };
    const { wallMs, heapBytes } = adapter.planInspectionBudgets(greedy, most, {});
    assert.deepEqual([wallMs, heapBytes], [H36, 4096n * 1024n * 1024n]);
  });

  test("caller caps only tighten: a smaller time ceiling wins, and the hard cap holds against a policy that asks for more", () => {
    assert.equal(plan({ totalBytes: 4n * TiB }, { ...budgets, timeMs: 1500 }).wallMs, 1500);
    const greedy = { ...limits, time: { baseMs: 1, bytesPerMs: 1n, maxMs: 2 ** 31 - 1 } };
    assert.equal(adapter.planInspectionBudgets(greedy, budgets, { totalBytes: 16n * TiB }).wallMs, H36);
  });
});

describe("lifecycle", { timeout: 120_000 }, () => {
  test("simultaneous runs beyond the limit are refused at once, not queued", async () => {
    const controllers = new AbortController();
    const dir = input("hang");
    const pids = [];
    let started;
    const ready = new Promise((resolve) => { started = resolve; });
    const options = { budgets: { maxConcurrency: 2 }, cancellation: controllers.signal };
    const runs = Array.from({ length: 50 }, () => run(dir, options, (event) => { pids.push(pidOf(event)); if (pids.length === 2) started(); }));
    assert.equal(adapter.activeInspectionCount(), 2);
    const early = await Promise.all(runs.slice(2));
    assert.ok(early.every(({ result }) => result.code === "concurrency-exhausted" && result.outcome === "refused"));
    await ready;
    assert.deepEqual(pids.map(alive), [true, true]);
    controllers.abort();
    assert.deepEqual((await Promise.all(runs.slice(0, 2))).map(({ result }) => result), Array(2).fill(failed("cancelled", "cancelled")));
    assert.equal(adapter.activeInspectionCount(), 0);
    assert.deepEqual(pids.map(alive), [false, false]);
    assert.equal((await run(input("hash"))).result.outcome, "completed");
  });

  test("cancellation works before, at and during a run, and during a delivery", async () => {
    const before = await run(input("hang"), { cancellation: AbortSignal.abort() });
    assert.deepEqual([before.result, before.events], [failed("cancelled", "cancelled"), []]);
    const immediate = new AbortController();
    const pending = run(input("hang"), { cancellation: immediate.signal });
    immediate.abort();
    assert.deepEqual((await pending).result, failed("cancelled", "cancelled"));
    for (const sink of [() => {}, () => new Promise(() => {})]) {
      const controller = new AbortController();
      const { result } = await run(input("hang"), { cancellation: controller.signal }, () => { setTimeout(() => controller.abort(), 20); return sink(); });
      assert.deepEqual(result, failed("cancelled", "cancelled"));
      assert.equal(getEventListeners(controller.signal, "abort").length, 0);
    }
  });

  test("a child killed from outside is a crash", async () => {
    const { result } = await run(input("hang"), {}, (event) => { process.kill(pidOf(event), "SIGKILL"); });
    assert.deepEqual(result, failed("crashed", "unclean-exit"));
  });

  test("every kind of exit leaves no child, slot, timer, pipe or listener", async () => {
    const count = () => process.getActiveResourcesInfo().filter((name) => /Pipe|Process|Timeout/.test(name)).length;
    await sleep(20);
    const resources = count();
    const listeners = process.listenerCount("exit");
    for (const [scenario, options] of [
      ["hash", {}], ["throw", {}], ["rejected", {}], ["spin", { budgets: { timeMs: 1000 } }], ["stalled", { budgets: { inactivityMs: 1000 } }],
      ["heap", { budgets: { heapBytes: smallHeap } }], ["exit|0", {}],
    ]) {
      const controller = new AbortController();
      const { events } = await run(input(scenario), { ...options, cancellation: controller.signal });
      assert.equal(adapter.activeInspectionCount(), 0, scenario);
      if (events[0]?.file?.path === "pid") assert.equal(alive(pidOf(events[0])), false, scenario);
      assert.equal(getEventListeners(controller.signal, "abort").length, 0, scenario);
      assert.equal(process.listenerCount("exit"), listeners, scenario);
    }
    await sleep(20);
    assert.ok(count() <= resources, process.getActiveResourcesInfo().join());
  });

  test("the child does not outlive a parent that exits", async () => {
    const script = `import { createProcessIsolationRunner } from ${JSON.stringify(pathToFileURL(path.join(base, "trusted/dist/intake/process.js")).href)};
      import { DEFAULT_INTAKE_LIMITS } from ${JSON.stringify(pathToFileURL(path.join(base, "trusted/dist/intake/policy.js")).href)};
      createProcessIsolationRunner().run({ input: { path: ${JSON.stringify(input("hang"))}, kind: "directory" }, policy: DEFAULT_INTAKE_LIMITS,
        budgets: { timeMs: 20000, inactivityMs: 20000, heapBytes: 134217728n, maxConcurrency: 1 } },
        (event) => { console.log(event.file.findings[0].detail); process.exit(0); });`;
    const { stdout } = spawnSync(process.execPath, ["--input-type=module", "-"], { input: script, encoding: "utf8" });
    const pid = Number(stdout.trim());
    assert.ok(pid > 0, stdout);
    // The orphan's exit is observed by signal 0 alone; init reaps it once it has exited.
    for (let i = 0; i < 500 && alive(pid); i += 1) await sleep(20);
    assert.equal(alive(pid), false);
  });
});
