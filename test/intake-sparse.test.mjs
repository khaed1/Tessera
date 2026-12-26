// Streaming proof for large models (Job 5, target "sparse").
//
// Drives the real intake service, session, intake-state backend, process
// runner and inspection child (see test/support/intake-sparse.mjs for the
// test-only child instrumentation) over sparse files of increasing size
// up to 1 GiB, with the child's V8 heap fixed at the 64 MiB hard minimum.
// Peak child heapUsed and external memory are measured inside the child by
// test-only instrumentation; parent RSS is sampled separately in this process.
// Every run must also commit its disposition and measured manifest.
// Everything is created under test/scratch and removed afterwards.
//
// Set TESSERA_SPARSE_EVIDENCE=<file> to have the measurements written as JSON.
import assert from "node:assert/strict";
import { mkdirSync, openSync, closeSync, renameSync, statSync, truncateSync, writeFileSync, writeSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import {
  GiB, MARKER, MiB, buildOverlay, expectedSparseSha256, probeOf, removeTree, streamSha256, writeSparse,
} from "./support/intake-sparse.mjs";

export const SIZES = [64 * MiB, 256 * MiB, 1 * GiB];
export const HEAP_CAP_BYTES = 64 * MiB;
// Bounds, justified in qa/sparse.json: the child streams in maxReadChunkBytes
// (1 MiB) chunks, so nothing it holds may scale with file size.
export const BOUNDS = Object.freeze({
  childHeapUsedMax: 24 * MiB, // well under the 64 MiB cap; observed about 7 MiB
  childExternalMax: 48 * MiB, // read buffers + pipe frames; observed about 25 MiB
  childHeapUsedGrowthMax: 4 * MiB, // largest minus smallest size
  childExternalGrowthMax: 8 * MiB,
  parentRssGrowthMax: 128 * MiB, // parent never reads the input; RSS must not track it
});

let overlay, service, runner, limits, inputs, store;
const observedFiles = [];
const actor = { id: "worker" };
const capability = { id: "run", actorId: actor.id, actions: ["intake.run"], recordTypes: "*" };
const evidence = { runs: [], mutations: [], progress: null, publication: [] };
let inspected;
let refs = 0;

before(async () => {
  overlay = buildOverlay();
  const { createIntakeService } = await overlay.load("intake/service.js");
  const { createAuthorizer } = await overlay.load("persistence/authz.js");
  const { DEFAULT_INTAKE_LIMITS } = await overlay.load("intake/policy.js");
  const proc = await overlay.load("intake/process.js");
  const { createMemoryStore } = await overlay.load("persistence/memory-store.js");
  store = createMemoryStore();
  // Fixed tight heap: base = max = 64 MiB whatever the size.
  limits = Object.freeze({ ...DEFAULT_INTAKE_LIMITS, heap: Object.freeze({ baseMs: HEAP_CAP_BYTES, bytesPerMs: 1n, maxMs: HEAP_CAP_BYTES }) });
  for (const size of SIZES) {
    const plan = proc.planInspectionBudgets(limits, proc.defaultInspectionBudgets(limits), { totalBytes: BigInt(size) });
    assert.equal(plan.heapBytes, BigInt(HEAP_CAP_BYTES), "the child heap is the same tight cap at every size");
  }
  const real = proc.createProcessIsolationRunner();
  runner = { hook: null, run: async (job, onEvent) => { inspected = await real.run(job, async (event) => {
    if (event.type === "file") {
      observedFiles.push(event.file);
      event = { ...event, file: { ...event.file, findings: event.file.findings.filter(f => f.kind !== "qa-sparse-memory") } };
    }
    await onEvent(event);
    if (runner.hook) await runner.hook(event, job);
  }); return inspected; } };
  service = createIntakeService({
    store, authorizer: createAuthorizer([capability]), clock: () => new Date().toISOString(),
    scannerVersion: "scanner-sparse-1", owner: "worker-sparse", limits, runner,
  });
  inputs = path.join(overlay.base, "inputs");
  mkdirSync(inputs);
});

after(() => {
  try {
    if (process.env.TESSERA_SPARSE_EVIDENCE) writeFileSync(process.env.TESSERA_SPARSE_EVIDENCE, JSON.stringify(evidence, null, 2));
  } finally { if (overlay) removeTree(overlay.base); }
});

async function intake(dir, size, poll) {
  const operationRef = `op-sparse-${++refs}`;
  const before = observedFiles.length;
  let rssPeak = process.memoryUsage().rss;
  const rssStart = rssPeak;
  const statuses = [];
  const polls = new Set();
  let pollError;
  const timer = setInterval(() => {
    rssPeak = Math.max(rssPeak, process.memoryUsage().rss);
    if (!poll) return;
    const pending = service.status(actor, capability, {
      operationRef, path: dir, scannerVersion: "scanner-sparse-1", policyDigest: poll.digest, totalBytes: BigInt(size),
    }).then(status => {
      assert.ok(["active", "settled", "unknown"].includes(status.status), JSON.stringify(status));
      if (status.status === "active") for (const f of status.files) statuses.push({ ...f });
    }).catch(error => { pollError = error; }).finally(() => polls.delete(pending));
    polls.add(pending);
  }, 25);
  const started = Date.now();
  let result;
  try {
    result = await service.start(actor, capability, { operationRef, path: dir, kind: "directory", totalBytes: BigInt(size) });
  } finally { clearInterval(timer); await Promise.all(polls); }
  if (pollError) throw pollError;
  rssPeak = Math.max(rssPeak, process.memoryUsage().rss);
  assert.equal(observedFiles.length - before <= 1, true);
  assert.equal(inspected.profile, "process");
  assert.equal(inspected.outcome, "completed", JSON.stringify(inspected));
  evidence.publication.push({ operationRef, status: result.status, code: result.error?.code ?? null });
  assert.equal(result.status, "succeeded", result.error?.code ?? result.code);
  const records = await store.read(async reader => {
    const ledger = await reader.operation(operationRef);
    assert.ok(ledger, "real publication committed an operation");
    return Promise.all(result.receipt.revisions.map(async ref => {
      const row = await reader.revision(ref.revisionId);
      assert.ok(row, "receipt revision persisted");
      return row.record;
    }));
  });
  const disposition = records.find(r => r.recordType === "intake-disposition");
  const manifest = records.find(r => r.recordType === "package-manifest");
  assert.equal(disposition.profile, "process");
  assert.equal(manifest.basis, "intake-observed");
  assert.equal(await service.cancel(operationRef, actor, capability).then(r => r.status), "not-running");
  return { result, inspection: inspected, records, disposition, manifest, files: observedFiles.slice(before), ms: Date.now() - started, rssStart, rssPeak, statuses };
}

test("heap and external memory stay flat as sparse files grow to 1 GiB, and hashes match two independent computations", async () => {
  const { intakePolicyDigest } = await overlay.load("intake/service.js");
  const digest = intakePolicyDigest(limits);
  for (const size of SIZES) {
    const dir = path.join(inputs, `flat-${size}`);
    mkdirSync(dir);
    const file = path.join(dir, "model.bin");
    const st = writeSparse(file, size);
    assert.equal(Number(st.size), size);
    const run = await intake(dir, size, size === SIZES.at(-1) ? { digest } : null);
    assert.equal(run.inspection.value.outcome, "observed");
    if (run.disposition) assert.equal(run.disposition.status.intakeDisposition, "accepted-for-review");
    const [observed] = run.files;
    assert.equal(observed.path, "model.bin");
    assert.equal(observed.size, size);
    const expected = expectedSparseSha256(size);
    const streamed = await streamSha256(file);
    assert.equal(streamed, expected, "independent stream hash equals the constructed hash");
    assert.equal(observed.sha256, expected, "service hash equals both independent hashes");
    if (run.manifest) {
      const [component] = run.manifest.components;
      assert.equal(run.manifest.components.length, 1);
      assert.equal(component.relationship, `byteLength=${size}`);
      assert.equal(component.fingerprints[0].digest, expected, "persisted manifest hash matches");
    }
    const probe = probeOf(observed);
    assert.ok(probe && probe.samples >= size / MiB, "child sampled every input chunk");
    assert.equal(probe.heapFlag, "--max-old-space-size=40", "actual child launch flag fixes its old-space cap");
    assert.equal(probe.semiSpaceFlag, "--max-semi-space-size=8", "24 MiB young generation plus 40 MiB old space");
    const allocated = Number(statSync(file, { bigint: true }).blocks) * 512;
    evidence.runs.push({
      bytes: size, allocatedBytes: allocated, ms: run.ms, sha256: observed.sha256, independentStreamSha256: streamed,
      child: { heapUsedPeak: probe.heapUsed, heapTotalPeak: probe.heapTotal, externalPeak: probe.external,
        arrayBuffersPeak: probe.arrayBuffers, rssPeak: probe.rss, samples: probe.samples, heapFlag: probe.heapFlag, semiSpaceFlag: probe.semiSpaceFlag },
      parent: { rssStart: run.rssStart, rssPeak: run.rssPeak, rssGrowth: run.rssPeak - run.rssStart },
    });
    assert.ok(probe.heapUsed <= BOUNDS.childHeapUsedMax, `child heapUsed ${probe.heapUsed} at ${size}`);
    assert.ok(probe.external <= BOUNDS.childExternalMax, `child external ${probe.external} at ${size}`);
    assert.ok(probe.heapTotal <= HEAP_CAP_BYTES, "heap stays inside the cap");
    assert.ok(run.rssPeak - run.rssStart <= BOUNDS.parentRssGrowthMax, `parent RSS growth ${run.rssPeak - run.rssStart}`);
    if (size === SIZES.at(-1)) {
      const rows = run.statuses.filter((s) => s.path === "model.bin");
      evidence.progress = { polls: rows.length, distinctBytesDone: [...new Set(rows.map((r) => r.bytesDone))], bytesTotal: rows[0]?.bytesTotal ?? null };
      assert.ok(rows.length > 0, "operation status reported per-file progress while running");
      for (const row of rows) assert.equal(row.bytesTotal, size);
      for (let i = 1; i < rows.length; i++) assert.ok(rows[i].bytesDone >= rows[i - 1].bytesDone, "progress never goes back");
      assert.ok(rows.some((r) => r.bytesDone > 0 && r.bytesDone < size), "progress was observed mid-file");
    }
  }
  for (const [metric, bound] of [["heapUsedPeak", BOUNDS.childHeapUsedGrowthMax], ["externalPeak", BOUNDS.childExternalGrowthMax]]) {
    const peaks = evidence.runs.map(r => r.child[metric]);
    assert.ok(Math.max(...peaks) - Math.min(...peaks) <= bound, `${metric} is flat across ALL sizes`);
  }
});

const MUTATIONS = {
  overwrite(file, size) {
    const fd = openSync(file, "r+");
    try { writeSync(fd, MARKER, 0, MARKER.length, size - 64 * MiB); } finally { closeSync(fd); }
  },
  replacement(file, size) {
    const other = `${file}.next`;
    writeSparse(other, size);
    renameSync(other, file);
  },
  truncation(file, size) { truncateSync(file, size / 2); },
};

for (const [name, mutate] of Object.entries(MUTATIONS)) {
  test(`a file changed mid-read by ${name} is rejected as intake/input-changed`, async () => {
    const size = 256 * MiB;
    const dir = path.join(inputs, `mut-${name}`);
    mkdirSync(dir);
    const file = path.join(dir, "model.bin");
    writeSparse(file, size);
    let at = null;
    runner.hook = (event) => {
      if (at === null && event.type === "progress" && event.bytesRead > 0 && event.bytesRead < size) {
        at = event.bytesRead;
        mutate(file, size);
      }
    };
    let run;
    try { run = await intake(dir, size, null); } finally { runner.hook = null; }
    assert.ok(at !== null, "the mutation happened while the file was being read");
    assert.equal(run.inspection.value.outcome, "rejected");
    assert.equal(run.inspection.value.reason, "intake/input-changed");
    if (run.disposition) {
      assert.equal(run.disposition.status.intakeDisposition, "rejected-at-intake");
      assert.ok(run.records.some(r => r.recordType === "finding" &&
        r.finding.result.conclusion === "Inspection rejected with code intake/input-changed."));
    }
    evidence.mutations.push({ mutation: name, bytes: size, mutatedAtBytesRead: at,
      outcome: "rejected", reasonCode: "intake/input-changed" });
  });
}
