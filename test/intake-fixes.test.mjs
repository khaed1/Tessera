// Regression tests for the Job 5 review findings R1, R2, R3 and W1.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createIntakeService, DEFAULT_INTAKE_LIMITS } from "../dist/intake/index.js";
import { projectIntake } from "../dist/intake/projection.js";
import { createAuthorizer, createMemoryStore } from "../dist/persistence/index.js";
import { inspection } from "./support/intake-adapters.mjs";

const actor = { id: "fixes-operator" };
const grant = { id: "fixes-run", actions: ["intake.run"], actorId: actor.id, recordTypes: "*" };
const hash = text => createHash("sha256").update(text).digest("hex");
const deep = n => Array.from({ length: n - 1 }, (_, i) => `d${i}`).concat("weights.bin").join("/");

async function scratch(t) {
  const dir = await mkdtemp(join(await realpath(tmpdir()), "intake-fixes-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("R1: projection validates paths against the policy the inspection ran under", () => {
  const file = { path: deep(17), size: 1n, sha256: hash("x"), findings: [], incomplete: false };
  const input = { files: [file], scannerVersion: "fixes-1", policyDigest: hash("policy"),
    timestamp: "2026-03-04T00:00:00.000Z", operationRef: "fixes-r1", outcome: "observed" };
  assert.throws(() => projectIntake(input), /nesting|maxNestingDepth/i, "the default policy still refuses depth 17");
  const raised = projectIntake({ ...input, intakeLimits: { maxNestingDepth: 17, maxPathBytes: 4096 } });
  assert.equal(raised.publicRecords[2].status.intakeDisposition, "accepted-for-review");
  assert.equal(raised.publicRecords[1].components.length, 1);
  assert.throws(() => projectIntake({ ...input, intakeLimits: { maxNestingDepth: 0, maxPathBytes: 4096 } }), TypeError);
});

test("R1: a service with a raised depth limit settles a deep package with a disposition", async t => {
  const dir = await scratch(t);
  const store = createMemoryStore();
  t.after(() => store.close());
  const api = createIntakeService({
    store, authorizer: createAuthorizer([grant]), owner: "fixes", scannerVersion: "fixes-1",
    clock: () => new Date().toISOString(), limits: { ...DEFAULT_INTAKE_LIMITS, maxNestingDepth: 17 },
    runner: inspection([[deep(17), "x"]]),
  });
  const result = await api.start(actor, grant, { operationRef: "fixes-r1-service", path: dir, kind: "directory" });
  assert.equal(result.status, "succeeded", result.error?.code ?? result.code);
  const records = await store.read(reader => Promise.all(result.receipt.revisions.map(r => reader.revision(r.revisionId))));
  const disposition = records.map(r => r.record).find(r => r.recordType === "intake-disposition");
  assert.equal(disposition.status.intakeDisposition, "accepted-for-review");
});

test("R3: a heap maximum the process runner would refuse is rejected at construction", () => {
  const options = heap => ({
    store: createMemoryStore(), authorizer: createAuthorizer([grant]), owner: "fixes", scannerVersion: "fixes-1",
    limits: { ...DEFAULT_INTAKE_LIMITS, heap: { baseMs: heap, bytesPerMs: 256n, maxMs: heap } },
  });
  const MiB = 1024 * 1024;
  assert.throws(() => createIntakeService(options(64 * MiB - 1)), err => err.code === "intake/limit-invalid" && /heap/.test(err.message));
  assert.doesNotThrow(() => createIntakeService(options(64 * MiB)));
});

// A copy of the built process runner whose lstat never settles for paths marked as stalled.
async function stalledRunner(t) {
  const { readFile, writeFile, rm: remove } = await import("node:fs/promises");
  const { fileURLToPath, pathToFileURL } = await import("node:url");
  const dir = fileURLToPath(new URL("../dist/intake/", import.meta.url));
  const tag = `${process.pid}-${Date.now()}`;
  const fsShim = join(dir, `.stall-fs-${tag}.js`);
  const copy = join(dir, `.process-stalled-${tag}.js`);
  await writeFile(fsShim, `export * from "node:fs/promises"; import * as fs from "node:fs/promises";
export const lstat = (p, o) => globalThis.__stalled?.has(String(p)) ? new Promise(() => {}) : fs.lstat(p, o);`);
  const source = await readFile(join(dir, "process.js"), "utf8");
  const patched = source.replace(/from "node:fs\/promises"/, `from "./.stall-fs-${tag}.js"`);
  assert.notEqual(patched, source, "process.js no longer imports node:fs/promises");
  await writeFile(copy, patched);
  t.after(() => Promise.all([remove(fsShim, { force: true }), remove(copy, { force: true })]));
  return import(pathToFileURL(copy).href);
}

test("R2: a stalled setup call cannot hold a slot past cancellation or the wall budget", async t => {
  const dir = await scratch(t);
  const mod = await stalledRunner(t);
  globalThis.__stalled = new Set([dir]);
  t.after(() => { delete globalThis.__stalled; });
  const runner = mod.createProcessIsolationRunner();
  const MiB = 1024n * 1024n;
  const job = (timeMs, cancellation) => ({ input: { path: dir, kind: "directory" }, policy: DEFAULT_INTAKE_LIMITS,
    budgets: { timeMs, inactivityMs: 60_000, heapBytes: 64n * MiB, maxConcurrency: 1 }, cancellation });
  const within = (promise, ms) => Promise.race([promise, new Promise((_, reject) =>
    setTimeout(() => reject(new Error(`still pending after ${ms} ms`)), ms))]);

  const controller = new AbortController();
  const pending = runner.run(job(60_000, controller.signal), async () => {});
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(mod.activeInspectionCount(), 1, "setup holds the only slot");
  controller.abort();
  assert.deepEqual({ ...(await within(pending, 1000)) }, { profile: "process", outcome: "cancelled", code: "cancelled" });
  assert.equal(mod.activeInspectionCount(), 0, "cancellation freed the slot");

  const slow = await within(runner.run(job(50, new AbortController().signal), async () => {}), 1000);
  assert.deepEqual({ ...slow }, { profile: "process", outcome: "budget-exceeded", code: "time-exceeded" },
    "a second job is not refused for concurrency, and its own stalled setup ends at the wall budget");
  assert.equal(mod.activeInspectionCount(), 0);
});

// A copy of the built directory reader whose metadata for marked directories never changes after
// the first read: the same situation as an addition within one filesystem timestamp tick.
async function frozenReader(t) {
  const { readFile, writeFile, rm: remove } = await import("node:fs/promises");
  const { fileURLToPath, pathToFileURL } = await import("node:url");
  const dir = fileURLToPath(new URL("../dist/intake/", import.meta.url));
  const tag = `${process.pid}-${Date.now()}`;
  const fsShim = join(dir, `.frozen-fs-${tag}.js`);
  const copy = join(dir, `.input-frozen-${tag}.js`);
  await writeFile(fsShim, `export * from "node:fs/promises"; import * as fs from "node:fs/promises";
const first = new Map();
const freeze = (key, stat) => { if (!first.has(key)) first.set(key, stat); return first.get(key); };
const marked = p => globalThis.__frozen?.has(String(p));
export const lstat = async (p, o) => { const s = await fs.lstat(p, o); return marked(p) ? freeze(String(p), s) : s; };
export const open = async (p, ...rest) => { const h = await fs.open(p, ...rest); if (marked(p)) { const stat = h.stat.bind(h);
  h.stat = async o => freeze(String(p), await stat(o)); } return h; };`);
  const source = await readFile(join(dir, "input.js"), "utf8");
  const patched = source.replace(/from "node:fs\/promises"/, `from "./.frozen-fs-${tag}.js"`);
  assert.notEqual(patched, source, "input.js no longer imports node:fs/promises");
  await writeFile(copy, patched);
  t.after(() => Promise.all([remove(fsShim, { force: true }), remove(copy, { force: true })]));
  return import(pathToFileURL(copy).href);
}

test("W1: an addition to an enumerated directory is rejected even when its metadata looks unchanged", async t => {
  const { mkdir, writeFile } = await import("node:fs/promises");
  const root = await scratch(t);
  for (const name of ["d1", "d2"]) await mkdir(join(root, name));
  globalThis.__frozen = new Set([join(root, "d1"), join(root, "d2")]);
  t.after(() => { delete globalThis.__frozen; });
  const { readDirectory } = await frozenReader(t);
  const walk = readDirectory(root, DEFAULT_INTAKE_LIMITS);
  const first = (await walk.next()).value;
  assert.equal(first.kind, "directory");
  await walk.next();
  await writeFile(join(root, first.path.raw, "late"), "");
  await assert.rejects(walk.next(), { code: "intake/input-changed" });
});

test("W1: an unchanged tree still completes after the re-listing", async t => {
  const { mkdir, writeFile } = await import("node:fs/promises");
  const { readDirectory } = await import("../dist/intake/input.js");
  const root = await scratch(t);
  await mkdir(join(root, "d1"));
  await writeFile(join(root, "d1", "a.bin"), "a");
  await writeFile(join(root, "b.bin"), "b");
  const seen = [];
  for await (const member of readDirectory(root, DEFAULT_INTAKE_LIMITS)) {
    seen.push(member.path.raw);
    if (member.openStream) for await (const _ of member.openStream().chunks());
  }
  assert.deepEqual(seen.sort(), ["b.bin", "d1", "d1/a.bin"]);
});
