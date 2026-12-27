// Focused tests of the asynchronous inspection session (Job 5, target "session").
//
// Builtins only, on the checkout alone. src/intake/session.ts and the landed
// src/persistence/intake-state.ts are transpiled in memory with the Node builtin
// `module.stripTypeScriptTypes` and imported as data: modules, as the landed
// "claims" and "identity" checks do. persistence/jcs.ts is base-only (Job 3),
// so canonicalize/sha256Hex are supplied as sorted-key JSON plus node:crypto.
// The store is the real memory intake backend with copy-on-write commits; the
// runner is a scripted IsolationRunner, so no process is started.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";

const source = (dir, name) => readFileSync(new URL(`../src/${dir}/${name}.ts`, import.meta.url), "utf8");
const url = js => "data:text/javascript;base64," + Buffer.from(js).toString("base64");
const compile = (dir, name) => stripTypeScriptTypes(source(dir, name), { mode: "transform" });
function sortedCanonicalize(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(sortedCanonicalize).join(",") + "]";
  return "{" + Object.keys(value).sort().map(k => JSON.stringify(k) + ":" + sortedCanonicalize(value[k])).join(",") + "}";
}
const sha = text => createHash("sha256").update(text).digest("hex");
const jcsUrl = url("import { createHash } from \"node:crypto\";\n" +
  "export const canonicalize = " + sortedCanonicalize.toString() + ";\n" +
  "export const sha256Hex = (t) => createHash(\"sha256\").update(t).digest(\"hex\");\n");
const contractsUrl = url(compile("persistence", "contracts"));
const stateUrl = url(compile("persistence", "intake-state").replace('"./contracts.js"', JSON.stringify(contractsUrl)).replace('"./jcs.js"', JSON.stringify(jcsUrl)));
const state = await import(stateUrl);
const session = await import(url(compile("intake", "session")
  .replace('"../persistence/intake-state.js"', JSON.stringify(stateUrl))
  .replace('"../persistence/jcs.js"', JSON.stringify(jcsUrl))));
const lease = state.claimIntake.lease;

/** A memory store: short transactions, each committing its staged copy only on success. */
function store() {
  let current = state.emptyMemoryIntakeState();
  const stats = { transactions: 0, commits: 0 };
  const transact = async fn => {
    stats.transactions++;
    let staged = null, open = true;
    const read = () => { if (!open) throw new Error("ended"); return staged ?? current; };
    const write = () => { if (!open) throw new Error("ended"); return staged ??= state.copyMemoryIntakeState(current); };
    const tx = state.bindIntakeState({}, state.memoryIntakeBackend(read, write));
    try {
      const value = await fn(tx);
      await state.intakeCallsSettled(tx);
      if (staged !== null) { current = staged; stats.commits++; }
      return value;
    } finally { open = false; }
  };
  return { transact, stats };
}

function clock(start = Date.parse("2026-03-01T10:00:00.000Z")) {
  const c = { ms: start, now: () => new Date(c.ms).toISOString(), advance: d => { c.ms += d; } };
  return c;
}
function manualTimers() {
  const t = { fns: new Set(), every: (_ms, fn) => { t.fns.add(fn); return fn; }, cancel: h => t.fns.delete(h), fire: () => { for (const f of t.fns) f(); } };
  return t;
}
const file = (path, body, findings = []) => ({ path, size: Buffer.byteLength(body), sha256: sha(body), findings, incomplete: false });
/** A scripted runner: emits events (awaiting the sink), then returns its result. Hooks run before each event. */
function runner(events, result = { profile: "process", outcome: "completed", value: { type: "end", outcome: "observed" } }, hook = async () => {}) {
  const r = { calls: 0, sawAbort: false, run: async (job, onEvent) => {
    r.calls++;
    for (const [i, event] of events.entries()) {
      await hook(i, job);
      if (job.cancellation.aborted) { r.sawAbort = true; return { profile: "process", outcome: "cancelled", code: "cancelled" }; }
      try { await onEvent(event); } catch { r.sawAbort = true; return { profile: "process", outcome: "cancelled", code: "cancelled" }; }
    }
    if (result.outcome === "completed") await onEvent(result.value);
    return result;
  } };
  return r;
}
const REQ = { operationRef: "op-1", requestDigest: sha("request"), owner: "worker-a", scannerVersion: "scanner-1", policyDigest: sha("policy"),
  job: { input: { path: "/in/model.safetensors", kind: "file" }, policy: {}, budgets: { timeMs: 1000, inactivityMs: 1000, heapBytes: 1n << 26n, maxConcurrency: 1 } } };
const progress = (path, bytesRead, declaredBytes, phase = "hashing") => ({ type: "progress", path, bytesRead, declaredBytes, phase });

test("a clean completed run returns observations and the live holder; progress is throttled and checkpoints are fenced", async () => {
  const s = store(), c = clock(), timers = manualTimers();
  const f = file("model.safetensors", "body");
  const events = [progress(f.path, 0, 4), progress(f.path, 1, 4), progress(f.path, 2, 4), progress(f.path, 4, 4), { type: "file", file: f }];
  const r = runner(events);
  const out = await session.runIntakeSession({ transact: s.transact, runner: r, now: c.now, timers }, REQ);
  assert.equal(out.outcome, "completed");
  assert.equal(out.profile, "process");
  assert.equal(out.disposition, "observed");
  assert.deepEqual(out.files.map(x => x.sha256), [f.sha256]);
  assert.equal(out.holder.fence, 1);
  assert.equal(timers.fns.size, 0, "renewal stopped");
  const rows = await s.transact(tx => state.intakeProgress(tx, "op-1"));
  assert.deepEqual(rows.map(x => [x.bytesDone, x.bytesTotal]), [[4, 4]]);
  const cp = await s.transact(tx => state.reusableIntakeCheckpoint(tx, { operationRef: "op-1", requestDigest: REQ.requestDigest, path: f.path, sha256: f.sha256, scannerVersion: "scanner-1", policyDigest: REQ.policyDigest }));
  assert.equal(cp.size, 4);
  // The holder settles in its publication transaction.
  const settled = await s.transact(tx => lease.settle(tx, { ...out.holder, at: c.now() }));
  assert.notEqual(settled.settledAt, null);
  // A replay then reports the settled claim and runs nothing.
  const again = runner([]);
  const replay = await session.runIntakeSession({ transact: s.transact, runner: again, now: c.now, timers }, REQ);
  assert.equal(replay.outcome, "settled");
  assert.equal(again.calls, 0);
});

test("an active lease of another owner ends the session at once; after expiry it is taken over with a new fence", async () => {
  const s = store(), c = clock(), timers = manualTimers();
  await s.transact(async tx => { await state.claimIntake(tx, { operationRef: "op-1", requestDigest: REQ.requestDigest, at: c.now() });
    await lease.acquire(tx, { operationRef: "op-1", requestDigest: REQ.requestDigest, owner: "worker-z", at: c.now(), ttlMs: 60_000 }); });
  const r = runner([]);
  const busy = await session.runIntakeSession({ transact: s.transact, runner: r, now: c.now, timers }, REQ);
  assert.equal(busy.outcome, "active");
  assert.equal(r.calls, 0);
  c.advance(60_000);
  const out = await session.runIntakeSession({ transact: s.transact, runner: r, now: c.now, timers }, REQ);
  assert.equal(out.outcome, "completed");
  assert.equal(out.takenOver, true);
  assert.equal(out.holder.fence, 2);
});

test("a different request on the same reference is refused before anything runs", async () => {
  const s = store(), c = clock(), timers = manualTimers();
  await session.runIntakeSession({ transact: s.transact, runner: runner([]), now: c.now, timers }, REQ);
  const r = runner([]);
  await assert.rejects(session.runIntakeSession({ transact: s.transact, runner: r, now: c.now, timers }, { ...REQ, requestDigest: sha("other") }));
  assert.equal(r.calls, 0);
});

test("a crashed or cancelled run relinquishes the lease and returns no observations", async () => {
  for (const result of [{ profile: "process", outcome: "crashed", code: "unclean-exit" }, { profile: "process", outcome: "budget-exceeded", code: "heap-exceeded" }]) {
    const s = store(), c = clock(), timers = manualTimers();
    const out = await session.runIntakeSession({ transact: s.transact, runner: runner([{ type: "file", file: file("a", "x") }], result), now: c.now, timers }, REQ);
    assert.deepEqual(out, { outcome: "failed", code: result.code, profile: "process", relinquished: true });
    assert.equal(timers.fns.size, 0);
    // Relinquished: another owner acquires at once, not after expiry.
    const next = await s.transact(tx => lease.acquire(tx, { operationRef: "op-1", requestDigest: REQ.requestDigest, owner: "worker-b", at: c.now() }));
    assert.equal(next.outcome, "acquired");
  }
});

test("renewal uses the trusted clock; losing the lease to a takeover cancels the run and nothing more is written", async () => {
  const s = store(), c = clock(), timers = manualTimers();
  const events = [progress("a", 0, 10), progress("a", 5, 10, "header-scan"), { type: "file", file: file("a", "x") }];
  const r = runner(events, undefined, async i => {
    if (i === 1) { c.advance(30_000); timers.fire(); await new Promise(res => setTimeout(res, 5)); }
    if (i === 2) {
      c.advance(61_000); // the renewed lease lapses; another worker takes over
      const t = await s.transact(tx => lease.acquire(tx, { operationRef: "op-1", requestDigest: REQ.requestDigest, owner: "worker-b", at: c.now() }));
      assert.equal(t.takenOver, true);
    }
  });
  const out = await session.runIntakeSession({ transact: s.transact, runner: r, now: c.now, timers, }, { ...REQ, leaseTtlMs: 60_000 });
  assert.equal(out.outcome, "failed");
  assert.equal(out.code, "lease-lost");
  assert.equal(out.relinquished, false, "never releases a lease it no longer holds");
  assert.equal(r.sawAbort, true);
  const cp = await s.transact(tx => state.reusableIntakeCheckpoint(tx, { operationRef: "op-1", requestDigest: REQ.requestDigest, path: "a", sha256: sha("x"), scannerVersion: "scanner-1", policyDigest: REQ.policyDigest }));
  assert.equal(cp, null, "the stale holder's checkpoint was fenced out");
});

test("a failed renewal aborts the inspection", async () => {
  const s = store(), c = clock(), timers = manualTimers();
  const r = runner([progress("a", 0, 10), progress("a", 1, 10)], undefined, async i => {
    if (i === 1) { c.advance(120_000); timers.fire(); await new Promise(res => setTimeout(res, 5)); }
  });
  const out = await session.runIntakeSession({ transact: s.transact, runner: r, now: c.now, timers }, REQ);
  assert.equal(out.code, "lease-lost");
  assert.equal(r.sawAbort, true);
});

test("a clock moving backwards stops the session", async () => {
  const s = store(), c = clock(), timers = manualTimers();
  const r = runner([progress("a", 0, 10)], undefined, async () => { c.advance(-1); });
  const out = await session.runIntakeSession({ transact: s.transact, runner: r, now: c.now, timers }, REQ);
  assert.equal(out.outcome, "failed");
});

test("a retry by the same owner resumes its grant and keeps the fence", async () => {
  const s = store(), c = clock(), timers = manualTimers();
  await s.transact(async tx => { await state.claimIntake(tx, { operationRef: "op-1", requestDigest: REQ.requestDigest, at: c.now() });
    await lease.acquire(tx, { operationRef: "op-1", requestDigest: REQ.requestDigest, owner: "worker-a", at: c.now() }); });
  const out = await session.runIntakeSession({ transact: s.transact, runner: runner([]), now: c.now, timers }, REQ);
  assert.equal(out.resumed, true);
  assert.equal(out.holder.fence, 1);
});

test("reuse needs a fresh hash and matching path, size, scanner version and policy", async () => {
  const body = "weights";
  const f = file("model.safetensors", body, [{ kind: "tensor-header", detail: "ok" }]);
  const reuse = { path: f.path, absolutePath: REQ.job.input.path };
  for (const [fresh, change, reused] of [
    [f, {}, true],
    [file(f.path, "changed", f.findings), {}, false],
    [{ ...f, size: 99 }, {}, false],
    [f, { scannerVersion: "scanner-2" }, false],
    [f, { policyDigest: sha("p2") }, false],
    [f, { reuse: { ...reuse, path: "other.safetensors" } }, false],
    [f, { reuse: { ...reuse, absolutePath: "/unrelated" } }, false],
    [{ ...f, findings: [] }, {}, false],
  ]) {
    const s = store(), c = clock(), timers = manualTimers();
    const deps = { transact: s.transact, now: c.now, timers };
    const interrupted = runner([{ type: "file", file: f }], { profile: "process", outcome: "crashed", code: "unclean-exit" });
    assert.equal((await session.runIntakeSession({ ...deps, runner: interrupted }, REQ)).outcome, "failed");
    const other = file("second", "additional");
    const r = runner([fresh, other].map(file => ({ type: "file", file })));
    const out = await session.runIntakeSession({ ...deps, runner: r }, { ...REQ, reuse, ...change });
    assert.equal(out.outcome, "completed");
    assert.equal(out.reused, reused);
    assert.deepEqual(out.files, [fresh, other]);
    assert.equal(r.calls, 1);
  }
});

test("a stored result that does not validate is never reused", () => {
  const good = session.checkpointResult(file("a", "x", [{ kind: "k" }]));
  assert.ok(session.fileFromCheckpoint("a", sha("x"), 1, good));
  for (const bad of [null, [], { ...good, v: 2 }, { ...good, extra: 1 }, { ...good, findings: [1] }, { ...good, incomplete: "no" }]) {
    assert.equal(session.fileFromCheckpoint("a", sha("x"), 1, bad), null);
  }
  assert.equal(session.fileFromCheckpoint("a", "nothex", 1, good), null);
});

test("events and files are bounded; an oversized result is kept but not checkpointed", async () => {
  const s = store(), c = clock(), timers = manualTimers();
  const out = await session.runIntakeSession({ transact: s.transact, runner: runner([progress("a", 0, 9), progress("a", 1, 9), progress("a", 2, 9)]), now: c.now, timers }, { ...REQ, maxEvents: 2 });
  assert.equal(out.code, "events-exceeded");
  const s2 = store();
  const out2 = await session.runIntakeSession({ transact: s2.transact, runner: runner([{ type: "file", file: file("a", "1") }, { type: "file", file: file("b", "2") }]), now: c.now, timers }, { ...REQ, maxFiles: 1 });
  assert.equal(out2.code, "files-exceeded");
  const s3 = store();
  const big = file("big", "z", [{ kind: "k", detail: "x".repeat(70_000) }]);
  const out3 = await session.runIntakeSession({ transact: s3.transact, runner: runner([{ type: "file", file: big }]), now: c.now, timers }, REQ);
  assert.equal(out3.outcome, "completed");
  assert.equal(out3.files.length, 1);
  const cp = await s3.transact(tx => state.reusableIntakeCheckpoint(tx, { operationRef: "op-1", requestDigest: REQ.requestDigest, path: "big", sha256: big.sha256, scannerVersion: "scanner-1", policyDigest: REQ.policyDigest }));
  assert.equal(cp, null);
});

test("a completed result without a matching terminal event is not trusted", async () => {
  const s = store(), c = clock(), timers = manualTimers();
  const r = { run: async () => ({ profile: "process", outcome: "completed", value: { type: "end", outcome: "observed" } }) };
  const out = await session.runIntakeSession({ transact: s.transact, runner: r, now: c.now, timers }, REQ);
  assert.equal(out.code, "result-invalid");
  assert.equal(out.relinquished, true);
});

test("a rejected disposition is returned with its reason; an outer cancellation is honoured", async () => {
  const s = store(), c = clock(), timers = manualTimers();
  const rej = { profile: "process", outcome: "completed", value: { type: "end", outcome: "rejected", reason: "intake/path-unsafe" } };
  const out = await session.runIntakeSession({ transact: s.transact, runner: runner([], rej), now: c.now, timers }, REQ);
  assert.equal(out.disposition, "rejected");
  assert.equal(out.reason, "intake/path-unsafe");
  const s2 = store(), ac = new AbortController();
  ac.abort();
  const out2 = await session.runIntakeSession({ transact: s2.transact, runner: runner([progress("a", 0, 1)]), now: c.now, timers }, { ...REQ, job: { ...REQ.job, cancellation: ac.signal } });
  assert.equal(out2.code, "cancelled");
});

test("request bounds may only tighten the defaults", async () => {
  const s = store(), c = clock(), timers = manualTimers();
  for (const bad of [{ leaseTtlMs: 600_000 }, { maxEvents: 0 }, { maxFiles: 100_001 }, { progressIntervalMs: -1 }]) {
    await assert.rejects(session.runIntakeSession({ transact: s.transact, runner: runner([]), now: c.now, timers }, { ...REQ, ...bad }), RangeError);
  }
});

test("cancellation during the final lease check cannot hand off a completed inspection", async () => {
  const s = store(), c = clock(), timers = manualTimers(), controller = new AbortController();
  const transact = async fn => {
    const value = await s.transact(fn);
    if (s.stats.transactions === 2) controller.abort();
    return value;
  };
  const out = await session.runIntakeSession({ transact, runner: runner([]), now: c.now, timers },
    { ...REQ, job: { ...REQ.job, cancellation: controller.signal } });
  assert.equal(out.code, "cancelled");
  assert.equal(out.relinquished, true);
  assert.equal(timers.fns.size, 0);
});
