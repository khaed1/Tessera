// Child-side inspection loop (Job 5): generated streams, no real I/O.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, test } from "node:test";
import { DEFAULT_INTAKE_LIMITS } from "../dist/intake/policy.js";
import { PathRegistry, validateEntryPath } from "../dist/intake/paths.js";
import {
  classifyFile, DEFAULT_INSPECTION_OUTPUT_LIMITS, INSPECTION_FINDING_KINDS, INSPECTION_SCANNER_VERSION, inspectPackage, SCANNER_FACTORIES,
} from "../dist/intake/inspection.js";
import { createSafetensorsScanner } from "../dist/intake/safetensors.js";
import { createGgufScanner } from "../dist/intake/gguf.js";
import { createPickleScanner, PICKLE_SCANNER_VERSION } from "../dist/intake/pickle.js";

const L = DEFAULT_INTAKE_LIMITS;
const sha = (b) => createHash("sha256").update(b).digest("hex");
const vp = (raw, limits = L) => validateEntryPath(limits, raw);

function stream(bytes, splits, hooks = {}) {
  let cancelled = false;
  return {
    get cancelled() { return cancelled; },
    chunks() {
      return (async function* () {
        let at = 0;
        for (const n of splits ?? [bytes.length]) {
          if (n === 0) continue;
          hooks.before?.(at);
          yield bytes.subarray(at, at + n);
          at += n;
        }
        if (!splits && bytes.length === 0) return;
      })();
    },
    async cancel() { cancelled = true; },
  };
}
function file(raw, bytes, { splits, declared, streamObj } = {}) {
  const s = streamObj ?? stream(bytes, splits);
  return { path: vp(raw), kind: "file", declaredBytes: BigInt(declared ?? bytes.length), openStream: () => s, s };
}
const dir = (raw) => ({ path: vp(raw), kind: "directory", declaredBytes: 0n });

function scannerFactory(log, result = {}) {
  return (kind) => () => ({
    pushed: 0,
    push(c) { log.push([kind, c.byteLength]); },
    finish() {
      if (kind === "pickle") return { opcodeCount: 3, scannedBytes: 9n, truncated: false, findings: [{ kind: "pickle-import", detail: "os.system" }], ...result };
      return { format: kind, headerBytes: 2n, entries: [{ name: "x" }], findings: [], ...result };
    },
  });
}
function deps(members, over = {}) {
  const log = [];
  const mk = scannerFactory(log);
  return {
    log,
    withInput: async (_p, _l, use) => { try { return await use({ kind: "directory", root: { directoryPath: "/x" } }); } finally { deps.cleaned = true; } },
    readDirectory: () => (async function* () { for (const m of members) yield m; })(),
    readTar: () => { throw new Error("no"); },
    readZip: () => { throw new Error("no"); },
    createSafetensorsScanner: mk("safetensors"),
    createGgufScanner: mk("gguf"),
    createPickleScanner: mk("pickle"),
    ...over,
  };
}
async function run(d, req = {}, sink) {
  const events = [];
  await inspectPackage(d, { inputPath: "/in", limits: L, ...req }, async (e) => { events.push(e); await sink?.(e); });
  return events;
}
const files = (ev) => ev.filter((e) => e.type === "file").map((e) => e.file);
const end = (ev) => ev.at(-1);

describe("hashing and framing", () => {
  test("hash vectors, any chunk split, exactly one terminal end", async () => {
    const data = Buffer.from("abc");
    for (const splits of [[3], [1, 1, 1], [2, 1], [0, 3]]) {
      const ev = await run(deps([file("m/a.txt", data, { splits })]));
      assert.equal(files(ev)[0].sha256, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
      assert.deepEqual(end(ev), { type: "end", outcome: "observed" });
      assert.equal(ev.filter((e) => e.type === "end").length, 1);
    }
    const empty = await run(deps([file("e", Buffer.alloc(0))]));
    assert.equal(files(empty)[0].sha256, sha(Buffer.alloc(0)));
    assert.equal(files(empty)[0].size, 0);
  });

  test("wire shape: safe numbers, relative NFC paths, findings array, boolean incomplete", async () => {
    const ev = await run(deps([dir("caf\u0065\u0301"), file("caf\u0065\u0301/m\u00e9.txt", Buffer.from("hi"))]));
    const f = files(ev)[0];
    assert.equal(f.path, "caf\u00e9/m\u00e9.txt");
    assert.equal(typeof f.size, "number");
    assert.deepEqual(f.findings, []);
    assert.equal(f.incomplete, false);
    JSON.stringify(ev);
    const prog = ev.filter((e) => e.type === "progress");
    assert.equal(prog.at(-1).phase, "done");
    assert.equal(prog.at(-1).bytesRead, 2);
    assert.equal(typeof prog.at(-1).declaredBytes, "number");
  });

  test("short and overlong streams reject; stream is cancelled", async () => {
    const m = file("a.txt", Buffer.from("abcd"), { declared: 5 });
    let ev = await run(deps([m]));
    assert.deepEqual(end(ev), { type: "end", outcome: "rejected", reason: "inspection/short-read" });
    assert.equal(m.s.cancelled, true);
    assert.equal(files(ev).length, 0);
    const o = file("a.txt", Buffer.from("abcdef"), { declared: 5, splits: [3, 3] });
    ev = await run(deps([o]));
    assert.equal(end(ev).reason, "inspection/overlong-read");
    assert.equal(o.s.cancelled, true);
  });

  test("chunk larger than maxReadChunkBytes rejects", async () => {
    const limits = { ...L, maxReadChunkBytes: 4 };
    const ev = await run(deps([file("a", Buffer.alloc(10), { splits: [10] })]), { limits });
    assert.equal(end(ev).reason, "inspection/chunk-too-large");
  });

  test("declared sizes beyond limits reject before reading", async () => {
    const limits = { ...L, maxFileBytes: 10n };
    let opened = false;
    const m = { path: vp("a"), kind: "file", declaredBytes: 11n, openStream: () => { opened = true; } };
    const ev = await run(deps([m]), { limits });
    assert.equal(end(ev).reason, "intake/entry-too-large");
    assert.equal(opened, false);
  });
});

describe("members and paths", () => {
  test("links and specials are rejected", async () => {
    for (const [kind, reason] of [["link", "intake/link-rejected"], ["special", "intake/special-file-rejected"]]) {
      const ev = await run(deps([{ path: vp("l"), kind, declaredBytes: 0n, linkTarget: "/etc/passwd" }]));
      assert.deepEqual(end(ev), { type: "end", outcome: "rejected", reason });
    }
  });
  test("forged ValidatedPath is revalidated", async () => {
    const forged = { raw: "a/../b", normalized: "b", segments: ["b"], depth: 1 };
    const ev = await run(deps([{ path: forged, kind: "file", declaredBytes: 0n, openStream: () => stream(Buffer.alloc(0)) }]));
    assert.equal(end(ev).reason, "intake/path-traversal");
    const lying = { ...vp("a/b"), normalized: "x/y" };
    const ev2 = await run(deps([{ path: lying, kind: "file", declaredBytes: 0n, openStream: () => stream(Buffer.alloc(0)) }]));
    assert.equal(end(ev2).reason, "intake/path-ambiguous");
  });
  test("nested valid paths and directories in any order", async () => {
    const ev = await run(deps([file("a/b/c.txt", Buffer.from("1")), dir("a"), dir("a/b"), file("a/d.txt", Buffer.from("2"))]));
    assert.equal(end(ev).outcome, "observed");
    assert.deepEqual(files(ev).map((f) => f.path), ["a/b/c.txt", "a/d.txt"]);
  });
  test("collisions: NFC in both orders, duplicate, file/prefix, dir/file", async () => {
    const nfd = "caf\u0065\u0301", nfc = "caf\u00e9";
    for (const [x, y] of [[nfd, nfc], [nfc, nfd], [nfc, nfc]]) {
      const ev = await run(deps([file(x, Buffer.from("1")), file(y, Buffer.from("2"))]));
      assert.equal(end(ev).reason, "intake/path-collision");
    }
    assert.equal(end(await run(deps([file("a", Buffer.from("1")), file("a/b", Buffer.from("2"))]))).reason, "intake/path-clash");
    assert.equal(end(await run(deps([file("a/b", Buffer.from("2")), file("a", Buffer.from("1"))]))).reason, "intake/path-clash");
    assert.equal(end(await run(deps([dir("a"), file("a", Buffer.from("1"))]))).reason, "intake/path-clash");
    assert.equal(end(await run(deps([file("a", Buffer.from("1")), dir("a")]))).reason, "intake/path-clash");
    assert.equal(end(await run(deps([dir("a"), file("a/b", Buffer.from("1")), file("a", Buffer.from("1"))]))).reason, "intake/path-clash");
    assert.equal(end(await run(deps([dir("a"), dir("a")]))).reason, "intake/path-collision");
    assert.equal(end(await run(deps([file("a", Buffer.from("1")), dir("a/b")]))).reason, "intake/path-clash");
  });
  test("PathRegistry: failed registration changes nothing; counts", () => {
    const r = new PathRegistry();
    r.register(vp("a"));
    assert.throws(() => r.register(vp("a/b/c")), (e) => e.code === "intake/path-clash");
    r.registerDirectory(vp("x/y"));
    r.register(vp("x/z"));
    r.registerDirectory(vp("x"));
    assert.throws(() => r.registerDirectory(vp("x")), (e) => e.code === "intake/path-collision");
    assert.equal(r.size, 2);
  });
  test("path validation: NUL, lone surrogate, normalized length", () => {
    assert.throws(() => vp("a\u0000b"), (e) => e.code === "intake/path-ambiguous");
    assert.throws(() => vp("a\ud800b"), (e) => e.code === "intake/path-invalid-utf8");
    assert.doesNotThrow(() => vp("a\ud83d\ude00b"));
    // U+0344 (2 bytes) NFC-expands to U+0308 U+0301 (4 bytes)
    assert.doesNotThrow(() => vp("\u0344", { ...L, maxPathBytes: 4 }));
    assert.throws(() => vp("\u0344", { ...L, maxPathBytes: 3 }), (e) => e.code === "intake/path-too-long");
    assert.throws(() => vp("\u0344\u0344", { ...L, maxPathBytes: 5 }), (e) => e.code === "intake/path-too-long");
  });
  test("entry count above maxEntries rejects", async () => {
    const limits = { ...L, maxEntries: 2 };
    const ev = await run(deps([dir("a"), dir("b"), dir("c")]), { limits });
    assert.equal(end(ev).reason, "intake/too-many-entries");
  });
});

describe("classification and scanners", () => {
  const enc = (s) => new Uint8Array(Buffer.from(s, "latin1"));
  test("classifyFile", () => {
    const none = new Uint8Array(0);
    assert.equal(classifyFile("m/x.safetensors", none, L), "safetensors");
    assert.equal(classifyFile("x.gguf", none, L), "gguf");
    assert.equal(classifyFile("x", enc("GGUF\u0003\u0000\u0000\u0000"), L), "gguf");
    assert.equal(classifyFile("x.PKL", none, L), "pickle");
    assert.equal(classifyFile("x.pt", enc("PK\u0003\u0004"), L), "torch-zip");
    assert.equal(classifyFile("pytorch_model.bin", enc("\u0080\u0002}"), L), "pickle");
    assert.equal(classifyFile("tok.bin", enc("\u0001\u0002\u0003"), L), "opaque");
    assert.equal(classifyFile("w.tar.gz", none, L), "container");
    assert.equal(classifyFile("w.dat", enc("\u001f\u008b\b"), L), "container");
    assert.equal(classifyFile("w.dat", enc("PK\u0003\u0004"), L), "container");
    const st = Buffer.alloc(16); st.writeBigUInt64LE(100n, 0); st[8] = 0x7b;
    assert.equal(classifyFile("w", st, L), "safetensors");
    st.writeBigUInt64LE(1n << 40n, 0);
    assert.equal(classifyFile("w", st, L), "opaque");
    assert.equal(classifyFile("readme.txt", enc("hello"), L), "opaque");
  });

  test("scanner is fed the same single stream as the hash; findings relayed, entries not", async () => {
    const body = Buffer.concat([Buffer.from([0x80, 2]), Buffer.alloc(40, 7)]);
    const d = deps([file("w.pkl", body, { splits: [1, 5, 36] })]);
    const ev = await run(d);
    assert.deepEqual(d.log.map((x) => x[1]), [1, 5, 36]);
    const f = files(ev)[0];
    assert.equal(f.sha256, sha(body));
    assert.ok(f.findings.some((x) => x.kind === "pickle-import" && x.detail === "os.system"));
    assert.ok(!JSON.stringify(f).includes("entries"));
    assert.equal(ev.filter((e) => e.type === "progress").at(-1).phase, "done");
    const st = await run(deps([file("a.safetensors", Buffer.from("12345678{}"))]));
    assert.equal(files(st)[0].findings[0].kind, "tensor-header");
    assert.match(files(st)[0].findings[0].detail, /tensors=1/);
  });

  test("scanner errors: policy code kept, others generic; no file event", async () => {
    const boom = (code) => () => ({ push() { throw Object.assign(new Error("x"), { code }); }, finish() { return {}; } });
    let ev = await run(deps([file("a.gguf", Buffer.from("GGUFxxxx"))], { createGgufScanner: boom("intake/header-too-large") }));
    assert.equal(end(ev).reason, "intake/header-too-large");
    ev = await run(deps([file("a.gguf", Buffer.from("GGUFxxxx"))], { createGgufScanner: boom(undefined) }));
    assert.equal(end(ev).reason, "inspection/scanner-failed");
    const badFinish = () => ({ push() {}, finish() { return null; } });
    ev = await run(deps([file("a.pkl", Buffer.from("zz"))], { createPickleScanner: badFinish }));
    assert.equal(end(ev).reason, "inspection/scanner-failed");
    assert.equal(files(ev).length, 0);
  });

  test("truncated pickle and torch zip are incomplete, not safe", async () => {
    const d = deps([file("a.pkl", Buffer.from("zz"))], {
      createPickleScanner: () => ({ push() {}, finish: () => ({ opcodeCount: 1, scannedBytes: 2n, truncated: true, findings: [] }) }),
    });
    const f = files(await run(d))[0];
    assert.equal(f.incomplete, true);
    assert.ok(f.findings.some((x) => x.kind === "pickle-scan-truncated"));
    const z = files(await run(deps([file("m.pt", Buffer.from("PK\u0003\u0004rest"))])))[0];
    assert.equal(z.incomplete, true);
    assert.equal(z.findings[0].kind, "nested-container-unscanned");
  });

  test("nested containers fail closed", async () => {
    for (const name of ["a.zip", "a.tar", "a.tgz", "a.gz"]) {
      const ev = await run(deps([file(name, Buffer.from("PK\u0003\u0004"))]));
      assert.deepEqual(end(ev), { type: "end", outcome: "rejected", reason: "inspection/unsupported-container" });
    }
  });

  test("findings are bounded to fit a checkpoint; summaries outlive observations", async () => {
    const many = Array.from({ length: 500 }, (_, i) => ({ kind: "k".repeat(200) + i, detail: "d".repeat(20000) }));
    const d = deps([file("a.pkl", Buffer.from("zz"))], {
      createPickleScanner: () => ({ push() {}, finish: () => ({ opcodeCount: 1, scannedBytes: 2n, truncated: false, findings: many }) }),
    });
    const f = files(await run(d))[0];
    const O = DEFAULT_INSPECTION_OUTPUT_LIMITS;
    assert.ok(f.findings.length <= O.maxFindingsPerFile);
    assert.ok(f.findings.every((x) => x.kind.length <= O.maxFindingKindChars && x.detail.length <= O.maxFindingDetailChars));
    assert.ok(Buffer.byteLength(JSON.stringify({ type: "file", file: f })) <= 48 * 1024);
    assert.equal(f.incomplete, true);
    assert.ok(f.findings.some((x) => x.kind === "pickle-opcodes"));
    const omitted = f.findings.at(-1);
    assert.equal(omitted.kind, INSPECTION_FINDING_KINDS.omitted);
    const [, left, shortened, reported] = /^omitted=(\d+) shortened=(\d+) reported=(\d+);/.exec(omitted.detail).map(Number);
    assert.equal(shortened, 500);
    assert.equal(reported, f.findings.length - 1);
    assert.equal(left + reported, 501); // 500 observations + the opcode summary
    const tiny = files(await run(d, { output: { maxFileEventBytes: 300 } }))[0];
    assert.ok(Buffer.byteLength(JSON.stringify(tiny)) <= 300);
    assert.equal(tiny.incomplete, true);
    const none = await run(d, { output: { maxFileEventBytes: 100 } });
    assert.equal(end(none).reason, "inspection/output-too-large");
    // count cap: the observations go first, the summary and the omission note stay
    const few = files(await run(d, { output: { maxFindingsPerFile: 3, maxFindingDetailChars: 50000, maxFindingKindChars: 300 } }))[0];
    assert.deepEqual(few.findings.map((x) => x.kind), ["k".repeat(200) + 0, "pickle-opcodes", INSPECTION_FINDING_KINDS.omitted]);
    assert.match(few.findings[2].detail, /^omitted=499 shortened=0 reported=2;/);
  });

  test("scanner facts cannot consume the next file's measurement reserve", async () => {
    const members = [file("a.pkl", Buffer.from("N.")), file("b.pkl", Buffer.from("N."))];
    const d = deps(members, { createPickleScanner: scannerFactory([], {
      findings: [{ kind: "test", detail: "x".repeat(900) }],
    })("pickle") });
    const ev = await run(d, { limits: { ...L, maxEntries: 2, maxPathBytes: 5, maxSmallFiles: 2 },
      output: { maxRetainedOutputBytes: 1200 } });
    assert.equal(end(ev).outcome, "observed");
    assert.equal(files(ev).length, 2);
    assert.ok(files(ev).every(f => f.incomplete && f.sha256 === sha("N.")));
  });

  test("total retained output is capped", async () => {
    const ms = [file("a", Buffer.from("1")), file("b", Buffer.from("2")), file("c", Buffer.from("3"))];
    const ev = await run(deps(ms), { output: { maxRetainedOutputBytes: 250 } });
    assert.equal(end(ev).reason, "inspection/output-too-large");
    assert.ok(files(ev).length < 3);
  });
});

describe("progress, backpressure, cancellation, cleanup", () => {
  test("progress is throttled by bytes and time", async () => {
    let t = 0;
    const limits = { ...L, maxReadChunkBytes: 10 };
    const body = Buffer.alloc(100);
    const m = file("a", body, { splits: Array(10).fill(10) });
    const ev = await run(deps([m], { now: () => (t += 100) }), { limits, output: { progressIntervalBytes: 30, progressIntervalMs: 0 } });
    const reads = ev.filter((e) => e.type === "progress").map((e) => e.bytesRead);
    assert.deepEqual(reads, [0, 30, 60, 90, 100]);
    const quiet = await run(deps([file("a", body, { splits: Array(10).fill(10) })], { now: () => 0 }), { limits, output: { progressIntervalBytes: 1, progressIntervalMs: 1000 } });
    assert.deepEqual(quiet.filter((e) => e.type === "progress").map((e) => e.bytesRead), [0, 100]);
  });

  test("events are awaited in order (backpressure)", async () => {
    let busy = false, overlap = false;
    const ev = await run(deps([file("a", Buffer.from("1")), file("b", Buffer.from("2"))]), {}, async () => {
      if (busy) overlap = true;
      busy = true;
      await new Promise((r) => setTimeout(r, 2));
      busy = false;
    });
    assert.equal(overlap, false);
    assert.equal(end(ev).outcome, "observed");
  });

  test("a slow sink delays reading the next chunk", async () => {
    const order = [];
    const m = file("a", Buffer.alloc(30), { streamObj: stream(Buffer.alloc(30), [10, 10, 10], { before: (at) => order.push(`read${at}`) }) });
    await run(deps([m]), { limits: { ...L, maxReadChunkBytes: 10 }, output: { progressIntervalBytes: 1, progressIntervalMs: 0 } }, async (e) => { order.push(e.type); await new Promise((r) => setTimeout(r, 1)); });
    assert.ok(order.indexOf("progress") < order.indexOf("read20"), order.join());
  });

  test("cancellation mid-stream rejects with cancelled, cancels stream and releases input", async () => {
    let cancelled = false;
    const token = { get isCancelled() { return cancelled; }, throwIfCancelled() { if (cancelled) throw new Error("cancelled"); } };
    const s = stream(Buffer.alloc(30), [10, 10, 10], { before: (at) => { if (at === 10) cancelled = true; } });
    const m = file("a", Buffer.alloc(30), { streamObj: s });
    let released = false;
    const d = deps([m, file("b", Buffer.from("x"))], {
      withInput: async (_p, _l, use) => { try { return await use({ kind: "directory", root: { directoryPath: "/x" } }); } finally { released = true; } },
    });
    const ev = await run(d, { token, limits: { ...L, maxReadChunkBytes: 10 } });
    assert.deepEqual(end(ev), { type: "end", outcome: "rejected", reason: "inspection/cancelled" });
    assert.equal(s.cancelled, true);
    assert.equal(released, true);
    assert.equal(files(ev).length, 0);
  });

  test("reader failure and thrown stream errors reject without leaking", async () => {
    const m = file("a", Buffer.alloc(4), { streamObj: { chunks: () => (async function* () { throw new Error("EIO"); })(), cancel: async () => {} } });
    assert.equal(end(await run(deps([m]))).reason, "inspection/reader-failed");
    const d = deps([], { readDirectory: () => (async function* () { throw Object.assign(new Error("z"), { code: "intake/compression-ratio" }); })() });
    assert.equal(end(await run(d)).reason, "intake/compression-ratio");
  });

  test("end comes after input release and the stability check; instability rejects", async () => {
    const order = [];
    const d = deps([file("a", Buffer.from("1"))], {
      withInput: async (_p, _l, use) => { try { return await use({ kind: "directory", root: { directoryPath: "/x" } }); } finally { order.push("release"); } },
      checkSourceStable: () => { order.push("stable"); },
    });
    await run(d, {}, (e) => { if (e.type === "end") order.push("end"); });
    assert.deepEqual(order, ["stable", "release", "end"]);
    const bad = await run(deps([file("a", Buffer.from("1"))], { checkSourceStable: () => { throw new Error("mtime"); } }));
    assert.deepEqual(end(bad), { type: "end", outcome: "rejected", reason: "inspection/source-changed" });
  });

  test("input kinds route to the right reader; unsupported handle rejects", async () => {
    const seen = [];
    const mk = (kind) => deps([], {
      withInput: async (_p, _l, use) => use({ kind, root: kind === "directory" ? { directoryPath: "/x" } : { sizeBytes: 1n } }),
      readTar: () => { seen.push("tar"); return (async function* () {})(); },
      readZip: () => { seen.push("zip"); return (async function* () {})(); },
    });
    for (const k of ["tar", "zip", "directory"]) assert.equal(end(await run(mk(k))).outcome, "observed");
    assert.deepEqual(seen, ["tar", "zip"]);
    assert.equal(end(await run(mk("iso"))).reason, "inspection/invalid-input");
    assert.equal(end(await run(deps([]), { inputPath: "" })).reason, "inspection/invalid-input");
  });

  test("withInput early rejection surfaces its code", async () => {
    const d = deps([], { withInput: async () => { throw Object.assign(new Error("big"), { code: "intake/package-too-large" }); } });
    assert.equal(end(await run(d)).reason, "intake/package-too-large");
  });

  test("a throwing sink propagates instead of being swallowed", async () => {
    await assert.rejects(run(deps([file("a", Buffer.from("1"))]), {}, () => { throw new Error("sink"); }), /sink/);
  });
});

describe("heap stays flat as size grows (sparse generated stream)", () => {
  test("hashing 64 MiB vs 1 GiB uses similar heap", async () => {
    async function measure(total) {
      const chunk = Buffer.alloc(1 << 20);
      const limits = { ...L, maxReadChunkBytes: 1 << 20 };
      const s = { chunks: () => (async function* () { for (let i = 0; i < total / chunk.length; i += 1) yield chunk; })(), cancel: async () => {} };
      const m = { path: vp("big.bin"), kind: "file", declaredBytes: BigInt(total), openStream: () => s };
      global.gc?.();
      let peak = process.memoryUsage().heapUsed;
      const ev = [];
      await inspectPackage(deps([m]), { inputPath: "/i", limits }, (e) => { ev.push(e); peak = Math.max(peak, process.memoryUsage().heapUsed); });
      assert.equal(end(ev).outcome, "observed");
      return peak;
    }
    const small = await measure(64 << 20);
    const large = await measure(1 << 30);
    assert.ok(large - small < 32 * 1024 * 1024, `heap grew ${(large - small) / 1048576} MiB`);
  });
});

// ---- the real scanner factories behind the same single stream -------------------------------

const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v); return b; };
const u64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; };
const gstr = (v) => Buffer.concat([u64(Buffer.byteLength(v)), Buffer.from(v)]);
function safetensorsBytes(header, payloadBytes) {
  const h = Buffer.from(typeof header === "string" ? header : JSON.stringify(header));
  return Buffer.concat([u64(h.length), h, Buffer.alloc(payloadBytes, 5)]);
}
const ST_HEADER = { __metadata__: { format: "pt" }, w: { dtype: "F32", shape: [2, 2], data_offsets: [0, 16] }, b: { dtype: "U8", shape: [4], data_offsets: [16, 20] } };
function ggufBytes(tensorCount = 1) {
  const header = Buffer.concat([
    Buffer.from("GGUF"), u32(3), u64(tensorCount), u64(1), gstr("general.alignment"), u32(4), u32(32),
    gstr("weight"), u32(1), u64(32), u32(0), u64(0),
  ]);
  return Buffer.concat([header, Buffer.alloc((32 - (header.length % 32)) % 32), Buffer.alloc(128, 9)]);
}
// protocol 2: os.system("whoami") via GLOBAL + REDUCE. Bytes only; nothing here can run it.
const EVIL = Buffer.concat([Buffer.from([0x80, 2]), Buffer.from("cos\nsystem\nq\0X\x06\0\0\0whoamiq\x01\x85q\x02Rq\x03.", "latin1")]);
const manyImports = (n) => Buffer.concat([
  Buffer.from([0x80, 2]), ...Array.from({ length: n }, (_, i) => Buffer.from(`cmodule_${i}\nname_${"x".repeat(40)}_${i}\n0`, "latin1")), Buffer.from("N."),
]);
function splitsOf(length, size) {
  const out = [];
  for (let left = length; left > 0; left -= size) out.push(Math.min(size, left));
  return out;
}
/** Real factories, each wrapped only to count what the loop does with its scanner. */
function realDeps(members, over = {}) {
  const calls = { created: 0, pushes: 0, pushedBytes: 0, finishes: 0, afterFinish: 0 };
  const spy = (factory) => (...args) => {
    const scanner = factory(...args);
    calls.created += 1;
    let finished = false;
    return {
      push(chunk) { if (finished) calls.afterFinish += 1; calls.pushes += 1; calls.pushedBytes += chunk.byteLength; return scanner.push(chunk); },
      finish() { if (finished) calls.afterFinish += 1; finished = true; calls.finishes += 1; return scanner.finish(); },
    };
  };
  const d = deps(members, {
    createSafetensorsScanner: spy(SCANNER_FACTORIES.createSafetensorsScanner),
    createGgufScanner: spy(SCANNER_FACTORIES.createGgufScanner),
    createPickleScanner: spy(SCANNER_FACTORIES.createPickleScanner),
    ...over,
  });
  d.calls = calls;
  return d;
}
function counted(raw, bytes, opts = {}) {
  const m = file(raw, bytes, opts);
  let opens = 0;
  const open = m.openStream;
  m.openStream = (...a) => { opens += 1; return open(...a); };
  Object.defineProperty(m, "opens", { get: () => opens });
  return m;
}
const kindsOf = (f) => f.findings.map((x) => x.kind);
const eventBytes = (f) => Buffer.byteLength(JSON.stringify({ type: "file", file: f }));

describe("real scanners on the shared hash pass", () => {
  test("exports: the real factories and a version naming every scanner", () => {
    assert.equal(SCANNER_FACTORIES.createSafetensorsScanner, createSafetensorsScanner);
    assert.equal(SCANNER_FACTORIES.createGgufScanner, createGgufScanner);
    assert.equal(SCANNER_FACTORIES.createPickleScanner, createPickleScanner);
    assert.ok(Object.isFrozen(SCANNER_FACTORIES));
    assert.ok(INSPECTION_SCANNER_VERSION.includes(PICKLE_SCANNER_VERSION));
    assert.match(INSPECTION_SCANNER_VERSION, /^inspection\/\d+;safetensors-header\/\d+;gguf-header\/\d+;pickle-opcodes\/\d+$/);
  });

  test("any chunk split gives the same hash and the same findings; one open, one finish", async () => {
    const fixtures = [["m/w.safetensors", safetensorsBytes(ST_HEADER, 20)], ["m/w.gguf", ggufBytes()], ["m/w.pkl", EVIL]];
    for (const [name, bytes] of fixtures) {
      let reference;
      for (const size of [bytes.length, 1, 2, 3, 7, 8, 9, 15, 16, 17, 64]) {
        const m = counted(name, bytes, { splits: splitsOf(bytes.length, size) });
        const d = realDeps([dir("m"), m]);
        const ev = await run(d);
        assert.deepEqual(end(ev), { type: "end", outcome: "observed" }, `${name} split ${size}`);
        const f = files(ev)[0];
        assert.equal(f.sha256, sha(bytes));
        assert.equal(f.size, bytes.length);
        assert.equal(m.opens, 1);
        assert.deepEqual(d.calls, { created: 1, pushes: Math.ceil(bytes.length / size), pushedBytes: bytes.length, finishes: 1, afterFinish: 0 });
        reference ??= f;
        assert.deepEqual(f, reference, `${name} split ${size}`);
      }
    }
  });

  test("headers: counts are relayed, never tensor entries, names or payload", async () => {
    const st = files(await run(realDeps([file("w.safetensors", safetensorsBytes(ST_HEADER, 20))])))[0];
    assert.deepEqual(kindsOf(st), ["safetensors/header", "safetensors/metadata", "tensor-header"]);
    assert.match(st.findings[2].detail, /^format=safetensors headerBytes=\d+ tensors=2$/);
    assert.equal(st.incomplete, false);
    assert.ok(!JSON.stringify(st).includes("data_offsets") && !JSON.stringify(st).includes("F32"));
    const g = files(await run(realDeps([file("w.gguf", ggufBytes())])))[0];
    assert.match(g.findings.at(-1).detail, /^format=gguf headerBytes=\d+ tensors=1$/);
    assert.ok(!JSON.stringify(g).includes("weight"));
  });

  test("malicious pickle: imports are observations, the file is incomplete, nothing claims safety", async () => {
    const before = Object.keys(globalThis).length;
    const f = files(await run(realDeps([file("evil.pkl", EVIL)])))[0];
    assert.equal(Object.keys(globalThis).length, before);
    assert.equal(f.sha256, sha(EVIL));
    const imports = f.findings.filter((x) => x.kind === "pickle-import").map((x) => JSON.parse(x.detail));
    assert.deepEqual(imports, [{ opcode: "GLOBAL", module: "os", name: "system" }]);
    assert.ok(kindsOf(f).includes("pickle-dangerous-opcode"));
    assert.equal(f.incomplete, true);
    assert.ok(kindsOf(f).includes("pickle-incomplete") && kindsOf(f).includes("pickle-scan-truncated") && kindsOf(f).includes("pickle-opcodes"));
    assert.ok(!/\b(safe|clean|benign|trusted|verified|harmless)\b/i.test(JSON.stringify(f)));
    assert.ok(!JSON.stringify(f).includes("whoami"), "operand data is not relayed");
    // A pickle with no imports is reported without a verdict either.
    const plain = files(await run(realDeps([file("n.pkl", Buffer.from([0x80, 2, 0x4e, 0x2e]))])))[0];
    assert.deepEqual(plain.findings, [{ kind: "pickle-opcodes", detail: "opcodes=3 scannedBytes=4" }]);
    assert.equal(plain.incomplete, false);
  });

  test("alias detection: content decides where it widens the scan; a format name is held to its format", async () => {
    for (const name of ["model.txt", "weights.bin", "LICENSE", "a/b.json", "x.npy"]) {
      const members = name.includes("/") ? [dir("a"), file(name, EVIL)] : [file(name, EVIL)];
      const d = realDeps(members);
      const f = files(await run(d))[0];
      assert.equal(d.calls.created, 1, name);
      assert.ok(f.findings.some((x) => x.kind === "pickle-import" && x.detail.includes('"os"')), name);
      assert.equal(f.incomplete, true);
    }
    // GGUF magic under a pickle name is read as GGUF; safetensors layout without its extension is read as safetensors.
    const g = files(await run(realDeps([file("w.pkl", ggufBytes())])))[0];
    assert.match(g.findings.at(-1).detail, /^format=gguf/);
    const s = files(await run(realDeps([file("blob", safetensorsBytes(ST_HEADER, 20))])))[0];
    assert.match(s.findings.at(-1).detail, /^format=safetensors/);
    // safetensors bytes under a pickle name are opcode-scanned and come back incomplete, not accepted as scanned.
    const p = files(await run(realDeps([file("w.pt", safetensorsBytes(ST_HEADER, 20))])))[0];
    assert.equal(p.incomplete, true);
    assert.ok(kindsOf(p).includes("pickle-incomplete"));
    // A pickle renamed to a tensor format fails that format's scanner: the package is rejected, no file event.
    // (Its first eight bytes read as an absurd header length; its magic is not GGUF.)
    for (const [name, reason] of [["evil.safetensors", "intake/header-too-large"], ["evil.gguf", "intake/header-too-large"]]) {
      const m = file(name, EVIL);
      const ev = await run(realDeps([m]));
      assert.deepEqual(end(ev), { type: "end", outcome: "rejected", reason }, name);
      assert.equal(files(ev).length, 0);
      assert.equal(m.s.cancelled, true);
    }
    // protocol 0 has no magic: found by extension only (documented limitation)
    const proto0 = Buffer.from("cos\nsystem\n(S'id'\ntR.", "latin1");
    assert.ok(files(await run(realDeps([file("old.pkl", proto0)])))[0].findings.some((x) => x.kind === "pickle-import"));
    assert.deepEqual(files(await run(realDeps([file("old.dat", proto0)])))[0].findings, []);
  });

  test("oversized or lying header declarations reject before any allocation", async () => {
    const huge = Buffer.concat([u64(0), Buffer.from("{}")]);
    for (const declared of [(1n << 63n), L.maxParsedHeaderBytes + 1n, 0xffff_ffff_ffff_ffffn]) {
      huge.writeBigUInt64LE(declared, 0);
      const m = file("w.safetensors", Buffer.from(huge));
      global.gc?.();
      const heap = process.memoryUsage();
      const ev = await run(realDeps([m]));
      const after = process.memoryUsage();
      assert.deepEqual(end(ev), { type: "end", outcome: "rejected", reason: "intake/header-too-large" });
      assert.ok(after.arrayBuffers - heap.arrayBuffers < 1 << 20 && after.heapUsed - heap.heapUsed < 16 << 20);
      assert.equal(m.s.cancelled, true);
      assert.equal(files(ev).length, 0);
    }
    // the configured cap is inclusive: cap accepted, cap + 1 rejected
    const header = JSON.stringify({ w: { dtype: "U8", shape: [1], data_offsets: [0, 1] } });
    const exact = { ...L, maxParsedHeaderBytes: BigInt(header.length) };
    assert.equal(end(await run(realDeps([file("w.safetensors", safetensorsBytes(header, 1))]), { limits: exact })).outcome, "observed");
    const padded = header + " ";
    assert.equal(end(await run(realDeps([file("w.safetensors", safetensorsBytes(padded, 1))]), { limits: exact })).reason, "intake/header-too-large");
    // a header longer than the file, and offsets outside the payload, are rejected with the fixed scanner code
    const beyond = Buffer.concat([u64(1000), Buffer.from("{}")]);
    assert.equal(end(await run(realDeps([file("w.safetensors", beyond)]))).reason, "inspection/scanner-failed");
    const outside = safetensorsBytes({ w: { dtype: "U8", shape: [8], data_offsets: [0, 8] } }, 4);
    assert.equal(end(await run(realDeps([file("w.safetensors", outside)]))).reason, "inspection/scanner-failed");
    assert.equal(end(await run(realDeps([file("e.safetensors", Buffer.alloc(0))]))).reason, "inspection/scanner-failed");
    // GGUF: absurd tensor/metadata counts and a header past the cap
    const lying = ggufBytes(); lying.writeBigUInt64LE(0xffff_ffff_ffffn, 8);
    assert.equal(end(await run(realDeps([file("w.gguf", lying)]))).reason, "intake/header-too-large");
    const small = { ...L, maxParsedHeaderBytes: 40n };
    assert.equal(end(await run(realDeps([file("w.gguf", ggufBytes())]), { limits: small })).reason, "intake/header-too-large");
    const g = ggufBytes();
    assert.equal(end(await run(realDeps([file("w.gguf", g.subarray(0, g.length - 1))]))).outcome, "rejected");
  });

  test("truncated findings: one 48 KiB event keeps the incomplete and omission summaries", async () => {
    const bytes = manyImports(5000);
    const d = realDeps([file("big.pkl", bytes, { splits: splitsOf(bytes.length, 4093) })]);
    const f = files(await run(d))[0];
    assert.equal(f.sha256, sha(bytes), "the hash covers the whole file although the scan stopped early");
    assert.equal(d.calls.pushedBytes, bytes.length);
    assert.equal(f.incomplete, true);
    assert.ok(eventBytes(f) <= 48 * 1024);
    const imports = f.findings.filter((x) => x.kind === "pickle-import");
    assert.ok(imports.length > 50 && imports.length < 5000);
    for (const x of imports) JSON.parse(x.detail); // details stay whole JSON, never cut
    const summary = JSON.parse(f.findings.find((x) => x.kind === "pickle-incomplete").detail);
    assert.ok(summary.reasons.includes("finding-limit") && summary.omissions === true);
    assert.ok(kindsOf(f).includes("pickle-opcodes") && kindsOf(f).includes("pickle-scan-truncated"));
    // tighter event: observations are left out in favour of the summaries, and the omission is counted
    for (const maxFileEventBytes of [8192, 2048, 1024, 700]) {
      const t = files(await run(realDeps([file("big.pkl", bytes)]), { output: { maxFileEventBytes } }))[0];
      assert.ok(eventBytes(t) <= maxFileEventBytes + 24, String(maxFileEventBytes));
      assert.ok(Buffer.byteLength(JSON.stringify(t)) <= maxFileEventBytes);
      assert.equal(t.incomplete, true);
      assert.ok(kindsOf(t).includes("pickle-incomplete"), String(maxFileEventBytes));
      const note = t.findings.at(-1);
      assert.equal(note.kind, INSPECTION_FINDING_KINDS.omitted);
      const [, omitted, , reported] = /^omitted=(\d+) shortened=(\d+) reported=(\d+);/.exec(note.detail).map(Number);
      assert.equal(reported, t.findings.length - 1);
      assert.equal(omitted + reported, f.findings.length);
    }
    const capped = files(await run(realDeps([file("big.pkl", bytes)]), { output: { maxFindingsPerFile: 6 } }))[0];
    assert.deepEqual(kindsOf(capped), [...kindsOf(f).slice(0, 2), "pickle-incomplete", "pickle-opcodes", "pickle-scan-truncated", INSPECTION_FINDING_KINDS.omitted]);
    assert.deepEqual(capped.findings.slice(0, 2), f.findings.slice(0, 2));
    // long hostile names are bounded by the scanner and still fit one event
    const long = Buffer.concat([Buffer.from([0x80, 2]), ...Array.from({ length: 200 }, (_, i) => Buffer.from(`c${"\x01".repeat(1000)}${i}\n${"n".repeat(1000)}\n0`, "latin1")), Buffer.from("N.")]);
    const l = files(await run(realDeps([file("long.pkl", long)])))[0];
    assert.ok(eventBytes(l) <= 48 * 1024);
    assert.equal(l.incomplete, true);
    assert.ok(kindsOf(l).includes("pickle-incomplete"));
  });

  test("hash coverage: the digest covers every byte whatever the scan covered", async () => {
    const tail = Buffer.concat([EVIL, Buffer.alloc(100_000, 0x41)]);
    const t = files(await run(realDeps([file("tail.pkl", tail, { splits: splitsOf(tail.length, 4096) })])))[0];
    assert.equal(t.sha256, sha(tail));
    assert.equal(t.incomplete, true);
    const cap = { ...L, maxPickleScanBytes: 16n };
    const blob = Buffer.concat([Buffer.from([0x80, 3, 0x42]), u32(50_000), Buffer.alloc(50_000, 1), Buffer.from(".")]);
    const d = realDeps([file("blob.pkl", blob, { splits: splitsOf(blob.length, 1000) })]);
    const c = files(await run(d, { limits: cap }))[0];
    assert.equal(c.sha256, sha(blob));
    assert.equal(d.calls.pushedBytes, blob.length);
    assert.equal(c.incomplete, true);
    const scanned = Number(/scannedBytes=(\d+)$/.exec(c.findings.find((x) => x.kind === "pickle-opcodes").detail)[1]);
    assert.ok(scanned <= 16, "the opcode scan stopped at its byte cap");
    assert.ok(JSON.parse(c.findings.find((x) => x.kind === "pickle-incomplete").detail).reasons.length > 0);
    // payload after a tensor header is hashed but only counted by the scanner
    const st = safetensorsBytes({ w: { dtype: "U8", shape: [300000], data_offsets: [0, 300000] } }, 300000);
    const s = files(await run(realDeps([file("w.safetensors", st, { splits: splitsOf(st.length, 65536) })])))[0];
    assert.equal(s.sha256, sha(st));
  });

  test("exact length and closure: a short, long or changed stream rejects and the scanner is closed once", async () => {
    const st = safetensorsBytes(ST_HEADER, 20);
    for (const [name, bytes] of [["w.safetensors", st], ["w.gguf", ggufBytes()], ["w.pkl", EVIL]]) {
      for (const [declared, reason] of [[bytes.length + 1, "inspection/short-read"], [bytes.length - 1, "inspection/overlong-read"]]) {
        const m = file(name, bytes, { declared, splits: splitsOf(bytes.length, 5) });
        const d = realDeps([m]);
        const ev = await run(d);
        assert.equal(end(ev).outcome, "rejected", `${name} ${reason}`);
        if (name === "w.pkl") assert.equal(end(ev).reason, reason);
        assert.equal(files(ev).length, 0);
        assert.equal(m.s.cancelled, true);
        assert.equal(d.calls.finishes, 1, `${name} ${reason}: closed exactly once`);
        assert.equal(d.calls.afterFinish, 0);
      }
    }
    // a failing stream mid-file closes the scanner too
    const m = file("w.safetensors", st, { streamObj: stream(st, splitsOf(st.length, 4), { before: (at) => { if (at >= 24) throw new Error("io"); } }) });
    const d = realDeps([m]);
    assert.equal(end(await run(d)).reason, "inspection/reader-failed");
    assert.deepEqual([d.calls.finishes, d.calls.afterFinish, m.s.cancelled], [1, 0, true]);
    // cancellation observed by a scanner is reported as cancellation
    let cancelled = false;
    const token = { get isCancelled() { return cancelled; }, throwIfCancelled() { if (cancelled) throw new Error("stop"); } };
    const c = file("w.pkl", EVIL, { streamObj: stream(EVIL, splitsOf(EVIL.length, 4), { before: (at) => { if (at >= 8) cancelled = true; } }) });
    assert.equal(end(await run(realDeps([c]), { token })).reason, "inspection/cancelled");
    // a factory that refuses the member is a scanner failure, not a reader failure
    const refuse = realDeps([file("w.pkl", EVIL)], { createPickleScanner: () => { throw new TypeError("no"); } });
    assert.equal(end(await run(refuse)).reason, "inspection/scanner-failed");
  });

  test("heap stays flat with a real scanner as the payload grows", async () => {
    async function measure(total) {
      const header = Buffer.from(JSON.stringify({ w: { dtype: "U8", shape: [total], data_offsets: [0, total] } }));
      const head = Buffer.concat([u64(header.length), header]);
      const chunk = Buffer.alloc(1 << 20);
      const s = { chunks: () => (async function* () { yield head; for (let i = 0; i < total / chunk.length; i += 1) yield chunk; })(), cancel: async () => {} };
      const m = { path: vp("big.safetensors"), kind: "file", declaredBytes: BigInt(head.length + total), openStream: () => s };
      global.gc?.();
      let peak = process.memoryUsage().heapUsed;
      const ev = [];
      await inspectPackage(realDeps([m]), { inputPath: "/i", limits: L }, (e) => { ev.push(e); peak = Math.max(peak, process.memoryUsage().heapUsed); });
      assert.equal(end(ev).outcome, "observed");
      return peak;
    }
    const small = await measure(32 << 20);
    const large = await measure(512 << 20);
    assert.ok(large - small < 32 * 1024 * 1024, `heap grew ${(large - small) / 1048576} MiB`);
  });
});

test("unrecordable policy is refused before opening input or hashing", async () => {
  let opened = false;
  const limits = { ...L, maxEntries: 100000, maxMetadataBytes: 512n * 1024n * 1024n };
  const events = await run(deps([], { withInput() { opened = true; throw Error("opened input"); } }), { limits });
  assert.equal(opened, false);
  assert.equal(end(events).reason, "intake/result-too-large");
});
