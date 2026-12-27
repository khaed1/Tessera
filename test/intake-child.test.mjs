// The real inspection child: real readers, real scanners, real isolation.
// Every case goes through the process runner, so only the child reads bytes.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync, closeSync, cpSync, ftruncateSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync,
  renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { crc32, deflateRawSync, gzipSync } from "node:zlib";
import { DEFAULT_INTAKE_LIMITS as limits } from "../dist/intake/policy.js";
import { INSPECTION_WIRE_LIMITS } from "../dist/intake/process-protocol.js";
import * as adapter from "../dist/intake/process.js";

const DIST = path.resolve(import.meta.dirname, "../dist");
const MiB = 1024 * 1024;
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

// ---- inert byte fixtures
const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v); return b; };
const u64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; };
const text = (v) => Buffer.concat([u64(Buffer.byteLength(v)), Buffer.from(v)]);
function safetensors() {
  const header = Buffer.from(JSON.stringify({ w: { dtype: "U8", shape: [64], data_offsets: [0, 64] } }));
  return Buffer.concat([u64(header.length), header, Buffer.alloc(64, 3)]);
}
function gguf() {
  const header = Buffer.concat([
    Buffer.from("GGUF"), u32(3), u64(1), u64(1), text("general.alignment"), u32(4), u32(32), text("weight"), u32(1), u64(64), u32(0), u64(0),
  ]);
  return Buffer.concat([header, Buffer.alloc((32 - (header.length % 32)) % 32), Buffer.alloc(256, 9)]);
}
// Unpickling this would call os.system. It is only ever scanned by opcode.
const EVIL = Buffer.from("\x80\x02cos\nsystem\nX\x06\0\0\0whoami\x85R.", "latin1");
// Incompressible, so honest archives stay far from the ratio limit, and more than two 1 MiB chunks long.
const NOISE = Buffer.concat(Array.from({ length: 70_000 }, (_, i) => createHash("sha256").update(`${i}`).digest()));
const PACKAGE = {
  "README.md": Buffer.from("# model\n"), "empty": Buffer.alloc(0), "nested/deep/m\u00e9ta.pkl": EVIL,
  "weights/model.gguf": gguf(), "weights/model.safetensors": safetensors(), "weights/noise.dat": NOISE,
};

function tarEntry(name, body, type = "0", link = "") {
  const h = Buffer.alloc(512);
  h.write(name, 0); h.write("0000644\0", 100); h.write("0000000\0", 108); h.write("0000000\0", 116);
  h.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124); h.write("00000000000\0", 136);
  h.fill(" ", 148, 156); h.write(type, 156); h.write(link, 157); h.write("ustar\0" + "00", 257);
  h.write(`${h.reduce((a, b) => a + b, 0).toString(8).padStart(6, "0")}\0 `, 148);
  return Buffer.concat([h, body, Buffer.alloc((512 - (body.length % 512)) % 512)]);
}
const tar = (entries) => Buffer.concat([...entries.map((entry) => tarEntry(...entry)), Buffer.alloc(1024)]);

function zip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, body, stored = false] of entries) {
    const raw = Buffer.from(name);
    const data = stored ? body : deflateRawSync(body);
    const common = Buffer.alloc(26); // version .. extra length
    common.writeUInt16LE(20, 0); common.writeUInt16LE(0x800, 2); common.writeUInt16LE(stored ? 0 : 8, 4); common.writeUInt16LE(0x21, 8);
    common.writeUInt32LE(crc32(body), 10); common.writeUInt32LE(data.length, 14); common.writeUInt32LE(body.length, 18); common.writeUInt16LE(raw.length, 22);
    const local = Buffer.concat([u32(0x04034b50), common, raw, data]);
    const tail = Buffer.alloc(14); // comment length, disk, internal and external attributes, offset
    tail.writeUInt32LE(offset, 10);
    centrals.push(Buffer.concat([u32(0x02014b50), Buffer.from([20, 0]), common, tail, raw]));
    locals.push(local);
    offset += local.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(18);
  end.writeUInt16LE(entries.length, 4); end.writeUInt16LE(entries.length, 6); end.writeUInt32LE(directory.length, 8); end.writeUInt32LE(offset, 12);
  return Buffer.concat([...locals, directory, u32(0x06054b50), end]);
}

// ---- running
let base;
let made = 0;
const place = (name = "input") => { const dir = path.join(base, `case${made += 1}`); mkdirSync(dir); return path.join(dir, name); };
function directory(files) {
  const root = place();
  mkdirSync(root);
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), body);
  }
  return root;
}
const archive = (bytes) => { const file = place(); writeFileSync(file, bytes); return file; };
function sparse(size, target = place()) {
  const fd = openSync(target, "w");
  ftruncateSync(fd, size);
  closeSync(fd);
  return target;
}

/** Runs one inspection. `events` is everything that was delivered, `files` only what may be kept. */
async function inspect(target, { kind = "directory", policy = {}, budgets = {}, cancellation, encoding, onEvent, module = adapter } = {}) {
  const events = [];
  const runner = module.createProcessIsolationRunner();
  const watched = { run: (job, sink) => runner.run(job, async (event) => { events.push(event); await onEvent?.(event); await sink(event); }) };
  const { result, files } = await module.collectInspection(watched, {
    input: { path: target, kind, encoding }, policy: { ...limits, ...policy },
    budgets: { timeMs: 60_000, inactivityMs: 30_000, heapBytes: 256n * BigInt(MiB), maxConcurrency: 4, ...budgets }, cancellation,
  });
  assert.equal(module.activeInspectionCount(), 0);
  return { result, files, events };
}
const observed = { profile: "process", outcome: "completed", value: { type: "end", outcome: "observed" } };
const rejected = (reason) => ({ profile: "process", outcome: "completed", value: { type: "end", outcome: "rejected", reason } });
const failed = (outcome, code) => ({ profile: "process", outcome, code });
async function refuses(target, reason, options) {
  const { result, files } = await inspect(target, options);
  assert.deepEqual([result, files], [rejected(reason), []]);
}
/** The one inspection child of this process, found without any help from the adapter. */
const child = () => process._getActiveHandles().find((handle) => handle?.constructor?.name === "ChildProcess"
  && handle.exitCode === null && handle.signalCode === null);

function install(name, edits) {
  const root = path.join(base, name);
  cpSync(DIST, path.join(root, "dist"), { recursive: true });
  writeFileSync(path.join(root, "package.json"), '{"type":"module"}');
  for (const [file, edit] of Object.entries(edits)) {
    const full = path.join(root, "dist", file);
    const before = readFileSync(full, "utf8");
    const edited = edit(before);
    assert.notEqual(edited, before, `edit did not apply to ${file}`);
    writeFileSync(full, edited);
  }
  return import(pathToFileURL(path.join(root, "dist/intake/process.js")).href);
}

before(() => { base = realpathSync(mkdtempSync(path.join(tmpdir(), "tessera-child-"))); });
after(() => rmSync(base, { recursive: true, force: true }));

describe("inspection child", { timeout: 300_000 }, () => {
  test("the allowlists are exactly what the entry imports", () => {
    const modules = new Set();
    const builtins = new Set();
    const visit = (name) => {
      if (modules.has(name)) return;
      modules.add(name);
      for (const [, specifier] of readFileSync(path.join(DIST, name), "utf8").matchAll(/^(?:import|export)\b[^;]*?\bfrom\s*["']([^"']+)["']/gm)) {
        if (specifier.startsWith(".")) visit(path.posix.join(path.posix.dirname(name), specifier));
        else builtins.add(specifier);
      }
    };
    visit(adapter.INSPECTION_MODULES[0]);
    visit("intake/process-protocol.js"); // the bootstrap imports it before the entry
    assert.deepEqual([...modules].sort(), [...adapter.INSPECTION_MODULES].sort());
    assert.deepEqual([...builtins].sort(), [...adapter.INSPECTION_BUILTINS].sort());
    assert.ok(builtins.has("node:util/types"));
  });

  test("checkpoint aliases scan stored and deflated pickles with member attribution", async () => {
    const data = Buffer.from("cos\nsystem\n.");
    const checkpoint = zip([["net/data.pkl", data], ["net/extra.pickle", Buffer.from("cmath\nsqrt\n."), true],
      ["net/data/0", Buffer.alloc(20, 1)]]);
    const { result, files } = await inspect(directory(Object.fromEntries(
      ["pt", "pth", "ckpt", "bin"].map(ext => ["weights." + ext, checkpoint]))));
    assert.deepEqual(result, observed);
    assert.equal(files.length, 4);
    for (const file of files) {
      assert.equal(file.sha256, sha256(checkpoint));
      assert.equal(file.incomplete, false, JSON.stringify(file.findings));
      const imports = file.findings.filter(f => f.kind === "pickle-import").map(f => JSON.parse(f.detail));
      assert.deepEqual(imports.map(f => f.member), ["net/data.pkl", "net/extra.pickle"]);
      assert.match(imports[0].detail, /system/);
      assert.match(imports[1].detail, /sqrt/);
    }
  });

  test("an extensionless protocol 0 or 1 member cannot hide behind data.pkl", async () => {
    const data = zip([["net/data.pkl", Buffer.from("N."), true], ["net/hidden", Buffer.from("cos\nsystem\n."), true],
      ["net/binary", Buffer.from("K\x01.")]]);
    const { files, result } = await inspect(directory(Object.fromEntries(
      ["pt", "pth", "ckpt", "bin"].map(suffix => ["model." + suffix, data]))));
    assert.deepEqual(result, observed);
    assert.equal(files.length, 4);
    for (const file of files) {
      assert.equal(file.incomplete, false);
      assert.deepEqual(file.findings.filter(f => f.kind === "pickle-opcodes").map(f => JSON.parse(f.detail).member),
        ["net/data.pkl", "net/hidden", "net/binary"]);
      const fact = JSON.parse(file.findings.find(f => f.kind === "pickle-import").detail);
      assert.equal(fact.member, "net/hidden");
      assert.match(fact.detail, /system/);
    }
  });

  test("checkpoint bomb, traversal, duplicate, truncation and deeper ZIP cannot claim complete coverage", async () => {
    const data = Buffer.from("cos\nsystem\n.");
    const good = ["data.pkl", data];
    const valid = zip([good]);
    const damaged = Buffer.from(valid);
    damaged[30 + good[0].length] ^= 0xff;
    const cases = {
      bomb: zip([["data.pkl", Buffer.alloc(200000)]]),
      traversal: zip([["../data.pkl", data]]),
      duplicate: zip([good, good]),
      truncated: zip([good, ["other.pkl", data.subarray(0, -2)]]),
      damaged, short: valid.subarray(0, -8),
      nested: zip([good, ["inner.zip", valid]]),
    };
    const { result, files } = await inspect(directory(Object.fromEntries(
      Object.entries(cases).map(([name, bytes]) => [name + ".pt", bytes]))));
    assert.deepEqual(result, observed);
    assert.equal(files.length, Object.keys(cases).length);
    for (const file of files) {
      assert.equal(file.incomplete, true, file.path);
      assert.ok(file.findings.length);
    }
    for (const [name, reason] of [["bomb", "compression-ratio"], ["traversal", "path-traversal"], ["duplicate", "path-collision"]]) {
      assert.match(JSON.stringify(files.find(f => f.path === name + ".pt").findings), new RegExp(reason));
    }
    const limited = await inspect(directory({ "count.pt": zip([good, ["other.pkl", data]]) }), { policy: { maxEntries: 1 } });
    assert.match(JSON.stringify(limited.files[0].findings), /too-many-entries/);
  });

  test("a directory, tar, gzip tar and ZIP of one package give the same files, digests and findings", async () => {
    const entries = Object.entries(PACKAGE);
    const plain = tar(entries);
    const inputs = [
      [directory(PACKAGE), {}], [archive(plain), { kind: "file" }], [archive(gzipSync(plain)), { kind: "file", encoding: "compressed" }],
      [archive(zip(entries)), { kind: "file", encoding: "compressed" }], [archive(zip(entries.map((e) => [...e, true]))), { kind: "file" }],
    ];
    let first;
    for (const [target, options] of inputs) {
      const { result, files, events } = await inspect(target, options);
      assert.deepEqual(result, observed);
      const seen = Object.fromEntries(files.map((file) => [file.path, file]));
      assert.deepEqual(Object.keys(seen).sort(), Object.keys(PACKAGE).sort());
      for (const [name, body] of entries) assert.deepEqual([seen[name].size, seen[name].sha256], [body.length, sha256(body)], name);
      const kinds = (name) => seen[name].findings.map(({ kind }) => kind);
      assert.ok(seen["nested/deep/m\u00e9ta.pkl"].findings.some(({ kind, detail }) => kind === "pickle-import" && /"os".*"system"/.test(detail)));
      assert.ok(kinds("weights/model.gguf").includes("tensor-header") && kinds("weights/model.safetensors").includes("tensor-header"));
      assert.deepEqual([seen["README.md"].findings, seen["weights/noise.dat"].findings], [[], []]);
      first ??= seen;
      assert.deepEqual(seen, { ...first });
      // Each file's progress comes first and ends with "done"; one terminal event closes the stream.
      assert.deepEqual(events.filter((event) => event.type === "end"), [events.at(-1)]);
      for (const [at, event] of events.entries()) {
        if (event.type !== "file") continue;
        const { type, path: name, bytesRead, phase } = events[at - 1];
        assert.deepEqual([type, name, bytesRead, phase], ["progress", event.file.path, event.file.size, "done"]);
      }
      assert.ok(events.some((event) => event.type === "progress" && event.path === "weights/noise.dat" && event.bytesRead === 0));
    }
  });

  test("an empty directory is observed with no files", async () => {
    const { result, files } = await inspect(directory({}));
    assert.deepEqual([result, files], [observed, []]);
  });

  test("links, special files and colliding names in a directory are rejected without being followed or opened", async () => {
    const outside = directory({ secret: "secret" });
    for (const [name, target] of [["file", path.join(outside, "secret")], ["dir", outside], ["dangling", "/nowhere"]]) {
      const dir = directory({ sub: "x" });
      symlinkSync(target, path.join(dir, name));
      await refuses(dir, "intake/link-rejected");
    }
    const hard = directory({});
    linkSync(path.join(outside, "secret"), path.join(hard, "hard"));
    await refuses(hard, "intake/link-rejected");

    const special = directory({});
    // Reading a FIFO would block for ever, so a timely rejection also shows that it was not opened for
    // reading. Node cannot make one, so it is a case where the system's mkfifo works.
    if (spawnSync("mkfifo", [path.join(special, "pipe")]).status === 0) await refuses(special, "intake/special-file-rejected");
    // A Unix socket is a special file Node can make itself, where a sandbox lets it bind one. It is
    // bound by a relative name, so a long checkout path cannot exceed the socket address limit.
    const socket = directory({});
    const server = createServer();
    const cwd = process.cwd();
    process.chdir(socket);
    let bound = false;
    try {
      bound = await new Promise((resolve) => { server.once("error", () => resolve(false)); server.listen("socket", () => resolve(true)); });
    } finally {
      process.chdir(cwd);
    }
    if (bound) {
      try {
        await refuses(socket, "intake/special-file-rejected");
      } finally {
        await new Promise((resolve) => { server.close(resolve); });
      }
    }

    const colliding = directory({ "caf\u00e9": "1", "cafe\u0301": "2" });
    if (readdirSync(colliding).length === 2) await refuses(colliding, "intake/path-collision");
  });

  test("hostile archives are rejected with a policy code", async () => {
    const x = Buffer.from("x");
    const zeros = Buffer.alloc(8 * MiB);
    for (const [bytes, reason] of [
      [tar([["../up", x]]), "intake/path-traversal"], [tar([["/abs", x]]), "intake/path-absolute"], [tar([["l", Buffer.alloc(0), "2", "../outside"]]), "intake/link-rejected"],
      [tar([["d", Buffer.alloc(0), "3"]]), "intake/special-file-rejected"], [tar([["caf\u00e9", x], ["cafe\u0301", x]]), "intake/path-collision"],
      [zip([["../up", x]]), "intake/path-traversal"], [zip([["caf\u00e9", x], ["cafe\u0301", x]]), "intake/path-collision"],
      [gzipSync(tar([["bomb", zeros]])), "intake/compression-ratio"], [zip([["bomb", zeros]]), "intake/compression-ratio"],
      [tar([["a", x]]).subarray(0, 700), "intake/path-ambiguous"], [Buffer.from("not an archive"), "intake/path-ambiguous"],
      [tar([["inner.tar", tar([["a", x]])]]), "intake/format-unsupported"],
    ]) await refuses(archive(bytes), reason, { kind: "file" });
  });

  test("scanner refusals and policy limits map to closed codes", async () => {
    const oversized = Buffer.concat([u64(limits.maxParsedHeaderBytes + 1n), Buffer.from("{}")]);
    await refuses(directory({ "m.safetensors": oversized }), "intake/header-too-large");
    await refuses(directory({ "m.safetensors": Buffer.concat([u64(2), Buffer.from("{x")]) }), "intake/format-invalid");
    await refuses(directory({ a: "1", b: "2" }), "intake/too-many-entries", { policy: { maxEntries: 1 } });
    await refuses(directory({ "a/b/c": "1" }), "intake/nesting-too-deep", { policy: { maxNestingDepth: 2 } });
    await refuses(directory({ a: "12345" }), "intake/entry-too-large", { policy: { maxFileBytes: 4n } });
    assert.deepEqual((await inspect(directory({ a: "1234" }), { policy: { maxFileBytes: 4n } })).result, observed);
  });

  test("a package that changes while it is read is rejected and its partial results are dropped", async () => {
    for (const change of [
      (dir) => appendFileSync(path.join(dir, "big"), "x"),
      (dir) => rmSync(path.join(dir, "big")),
      (dir) => writeFileSync(path.join(dir, "late"), "x"),
      (dir) => renameSync(dir, `${dir}-moved`),
    ]) {
      const dir = directory({ "first/a": "1" });
      sparse(1024 * MiB, path.join(dir, "big"));
      let done = false;
      const { result, files } = await inspect(dir, { onEvent: (event) => {
        if (!done && event.type === "progress" && event.path === "big") { done = true; change(dir); }
      } });
      assert.ok(done);
      assert.deepEqual([result, files], [rejected("intake/input-changed"), []], String(change));
    }
    const file = archive(tar([["a", NOISE], ["b", NOISE]]));
    let changed = false;
    const { result, files, events } = await inspect(file, { kind: "file", onEvent: (event) => {
      if (event.type === "file" && !changed) { changed = true; appendFileSync(file, Buffer.alloc(512)); }
    } });
    assert.deepEqual([result, files], [rejected("intake/input-changed"), []]);
    assert.ok(events.some((event) => event.type === "file"), "one file was delivered before the change was seen");
  });

  test("timeout, inactivity, a stuck consumer, cancellation and a crash give no files and leave no child", async () => {
    const dir = directory({});
    sparse(Number(limits.maxFileBytes), path.join(dir, "huge")); // hours of work
    writeFileSync(path.join(dir, "a"), "x");
    const controller = new AbortController();
    for (const [expected, options] of [
      [failed("budget-exceeded", "time-exceeded"), { budgets: { timeMs: 2000 } }],
      [failed("budget-exceeded", "inactivity-exceeded"), { budgets: { inactivityMs: 2000 }, onEvent: () => { child()?.kill("SIGSTOP"); } }],
      [failed("budget-exceeded", "delivery-timeout"), { budgets: { inactivityMs: 2000 }, onEvent: () => new Promise(() => {}) }],
      [failed("cancelled", "cancelled"), { cancellation: controller.signal, onEvent: () => { controller.abort(); } }],
      [failed("crashed", "unclean-exit"), { onEvent: () => { child().kill("SIGKILL"); } }],
      [failed("crashed", "delivery-failed"), { onEvent: () => { throw new Error("secret"); } }],
    ]) {
      const { result, files, events } = await inspect(dir, options);
      assert.deepEqual([result, files], [expected, []]);
      assert.ok(events.length > 0 && events.every((event) => event.type !== "end"), expected.code);
      assert.equal(child(), undefined, expected.code);
    }
    assert.deepEqual((await inspect(directory({ a: "x" }))).result, observed);
  });

  test("malformed frames, a lost terminal event and a missing or unlisted module fail closed", async () => {
    const encode = "export function encodeInspectionFrame(event, limits) {";
    const frames = (inject) => ({ "intake/process-protocol.js": (code) => code.replace(encode, `$&\n${inject}`) });
    const cases = [
      ["garbage", frames('if (event.type === "file" && event.file.path === "b") return Buffer.from("garbage!");'), failed("crashed", "protocol-violation")],
      ["short", frames('if (event.type === "end") return Buffer.from([0, 0, 0, 9, 123]);'), failed("crashed", "protocol-violation")],
      ["silent", frames('if (event.type === "end") return Buffer.alloc(0);'), failed("crashed", "terminal-missing")],
      ["unlisted", { "intake/process.js": (code) => code.replace(/"intake\/zip\.js",?/, "") }, failed("refused", "runtime-unavailable")],
      ["builtin", { "intake/process.js": (code) => code.replace(/"node:util\/types",?/, "") }, failed("refused", "runtime-unavailable")],
    ];
    const target = archive(tar([["a", Buffer.from("1")], ["b", Buffer.from("2")]]));
    for (const [name, edits, expected] of cases) {
      const module = await install(name, edits);
      const { result, files } = await inspect(target, { kind: "file", module });
      assert.deepEqual([result, files], [expected, []], name);
    }
  });

  test("collected results are bounded and frozen, whatever a runner delivers", async () => {
    const detail = "d".repeat(INSPECTION_WIRE_LIMITS.maxFindingDetailLength);
    const file = { path: "a", size: 0, sha256: sha256(""), findings: Array(60).fill({ kind: "k", detail }), incomplete: false };
    let sent = 0;
    const endless = { run: async (_job, sink) => {
      try { for (; sent < 1000; sent += 1) await sink({ type: "file", file }); } catch { return failed("crashed", "delivery-failed"); }
      return observed;
    } };
    const { result, files } = await adapter.collectInspection(endless, {});
    assert.deepEqual([result, files], [failed("crashed", "delivery-failed"), []]);
    assert.ok(sent * JSON.stringify(file).length <= INSPECTION_WIRE_LIMITS.maxResultBytes);
    assert.ok(Object.isFrozen(files));
  });
});
