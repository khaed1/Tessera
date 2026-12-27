import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { createHash } from "node:crypto";
import { gzipTarArchive, hostile, loadTypeScript, setTypeScriptOverride, tarArchive, zipArchive } from "./support/intake-hostile.mjs";

const { inspectPackage, SCANNER_FACTORIES } = await import(loadTypeScript("src/intake/inspection.ts"));
const { readDirectory, withInput } = await import(loadTypeScript("src/intake/input.ts"));
const { readTar } = await import(loadTypeScript("src/intake/tar.ts"));
const { readZip } = await import(loadTypeScript("src/intake/zip.ts"));
const { DEFAULT_INTAKE_LIMITS } = await import(loadTypeScript("src/intake/policy.ts"));

const deps = { withInput, readTar, readZip, readDirectory, ...SCANNER_FACTORIES };
const hash = (v) => createHash("sha256").update(v).digest("hex");
const run = async (file, limits = DEFAULT_INTAKE_LIMITS) => {
  const events = [];
  await inspectPackage(deps, { inputPath: file, limits }, (event) => events.push(event));
  return events;
};
const temporary = async (fn) => {
  const scratch = path.resolve("test/scratch/intake-hostile");
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(path.join(scratch, "fixture-"));
  try { return await fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
};
const archive = (dir, name, data) => { const p = path.join(dir, name); writeFileSync(p, data); return p; };
const result = (events) => events.find((e) => e.type === "end");

test("public service publishes only the real reader's disposition and exact manifest hashes", async () => temporary(async (dir) => {
  const payload = Buffer.from("service model bytes");
  const packagePath = path.join(dir, "service-package"); mkdirSync(packagePath);
  writeFileSync(path.join(packagePath, "weights.bin"), payload);
  const publications = [];
  globalThis.__hostileService = { publications };
  setTypeScriptOverride("src/intake/process.ts", `export const defaultInspectionBudgets = () => ({timeMs:1,inactivityMs:1,heapBytes:1n,maxConcurrency:1}); export const createProcessIsolationRunner = () => ({run: async () => ({profile:"process",outcome:"refused",code:"runtime-unavailable"})});`);
  setTypeScriptOverride("src/intake/projection.ts", `export function projectIntake(input) { return {publicRecords:[{recordType:"source",sourceId:"source-1"},{recordType:"package-manifest",manifestId:"manifest-1"},{recordType:"intake-disposition",intakeId:"intake-1"}],sealed:[],overflow:false,input}; }`);
  setTypeScriptOverride("src/intake/publication.ts", `export function createIntakePublication(){ return {publish: async (_a,_c,r) => { globalThis.__hostileService.publications.push(r); return {status:"succeeded",operationRef:r.operationRef,replayed:false,receipt:{operationRef:r.operationRef,committedAt:"2026-04-01T00:00:00.000Z",revisions:[]}}; }}; }`);
  setTypeScriptOverride("src/intake/release.ts", `export function createIntakeRelease(){ return {release:async()=>({status:"nothing-due",operationRef:null})}; }`);
  setTypeScriptOverride("src/persistence/operations.ts", `export const verifyOperationReceipt = async (_r,e) => e.receipt;`);
  setTypeScriptOverride("src/persistence/jcs.ts", `import {createHash} from "node:crypto"; export const canonicalize=(v)=>JSON.stringify(v); export const sha256Hex=(v)=>createHash("sha256").update(v).digest("hex"); export const canonicalDigest=(v)=>sha256Hex(canonicalize(v));`);
  const serviceMod = await import(loadTypeScript("src/intake/service.ts"));
  const authMod = await import(loadTypeScript("src/persistence/authz.ts"));
  const stateMod = await import(loadTypeScript("src/persistence/intake-state.ts"));
  let snapshot = stateMod.emptyMemoryIntakeState();
  const operations = new Map();
  const reader = () => stateMod.bindIntakeState({operation: async (ref) => operations.get(ref) ?? null}, stateMod.memoryIntakeBackend(() => snapshot));
  const store = {
    async read(fn) { return fn(reader()); },
    async transact(fn) {
      let staged = null, stagedOps = null;
      const tx = stateMod.bindIntakeState({operation: async (ref) => (stagedOps ?? operations).get(ref) ?? null,
        recordOperation(ref, row) { stagedOps ??= new Map(operations); stagedOps.set(ref, row); }},
        stateMod.memoryIntakeBackend(() => staged ?? snapshot, () => staged ??= stateMod.copyMemoryIntakeState(snapshot)));
      const value = await fn(tx); await stateMod.intakeCallsSettled(tx);
      if (staged) snapshot = staged; if (stagedOps) for (const [k,v] of stagedOps) operations.set(k,v);
      return value;
    },
  };
  const actor = {id:"hostile-worker"};
  const capability = {id:"hostile-run",actorId:actor.id,actions:["intake.run"],recordTypes:"*"};
  const authorizer = authMod.createAuthorizer([capability]);
  const service = serviceMod.createIntakeService({store,authorizer,scannerVersion:"hostile-1",owner:"worker-hostile",clock:()=>"2026-04-01T00:00:00.000Z",
    runner:{run:async(job,onEvent)=>{
      const events=[]; await inspectPackage(deps,{inputPath:job.input.path,limits:job.policy},(event)=>events.push(event));
      for (const event of events) await onEvent(event);
      const end=events.at(-1); return {profile:"process",outcome:"completed",value:end};
    }}});
  const outcome = await service.start(actor,capability,{operationRef:"hostile-service-1",path:packagePath,kind:"directory"});
  assert.equal(outcome.status,"succeeded",JSON.stringify(outcome));
  assert.equal(outcome.profile,"process");
  assert.equal(publications.length,1);
  const projection = publications[0].projection;
  assert.equal(projection.input.outcome,"observed");
  assert.equal(projection.input.files[0].sha256,hash(payload));
  assert.deepEqual((await (await import("node:fs/promises")).readdir(packagePath)).sort(),["weights.bin"]);
  const hostileArchive = archive(dir,"service-traversal.tar",tarArchive([{name:"../outside",data:"x"}]));
  const rejected = await service.start(actor,capability,{operationRef:"hostile-service-2",path:hostileArchive,kind:"file",encoding:"stored"});
  assert.equal(rejected.status,"succeeded",JSON.stringify(rejected));
  assert.equal(publications[1].projection.input.outcome,"rejected");
  assert.equal(existsSync(path.join(dir,"outside")),false);
}));

test("valid directory, tar, gzip tar and ZIP hash exact bytes without extracting", async () => temporary(async (dir) => {
  const content = Buffer.from("weights: inert\n");
  const folder = path.join(dir, "folder"); mkdirSync(folder); writeFileSync(path.join(folder, "weights.bin"), content);
  const inputs = [folder, archive(dir, "m.tar", tarArchive([{ name: "weights.bin", data: content }])),
    archive(dir, "m.tgz", gzipTarArchive([{ name: "weights.bin", data: content }])),
    archive(dir, "m.zip", zipArchive([{ name: "weights.bin", data: content }]))];
  for (const input of inputs) {
    const events = await run(input);
    assert.deepEqual(result(events), { type: "end", outcome: "observed" });
    const files = events.filter((e) => e.type === "file");
    assert.equal(files.length, 1);
    assert.equal(files[0].file.sha256, hash(content));
    assert.equal(files[0].file.size, content.length);
  }
  assert.deepEqual((await (await import("node:fs/promises")).readdir(dir)).sort(), ["folder", "m.tar", "m.tgz", "m.zip"]);
}));

test("hostile path classes, links, special files, nesting and NFC aliases are rejected", async () => temporary(async (dir) => {
  const limits = { ...DEFAULT_INTAKE_LIMITS, maxNestingDepth: 2, maxPathBytes: 80 };
  const cases = [
    tarArchive([{ name: "../escape", data: "x" }]),
    tarArchive([{ name: "/absolute", data: "x" }]),
    tarArchive([{ name: "link", type: "2", link: "../outside" }]),
    tarArchive([{ name: "device", type: "3" }]),
    tarArchive([{ name: "a/b/c/d.bin", data: "x" }]),
    tarArchive([{ name: "caf\u00e9", data: "x" }, { name: "cafe\u0301", data: "y" }]),
  ];
  for (let i = 0; i < cases.length; i++) {
    const input = archive(dir, `bad-${i}.tar`, cases[i]);
    assert.equal(result(await run(input, limits)).outcome, "rejected", `case ${i}`);
  }
  const tree = path.join(dir, "tree"); mkdirSync(tree);
  writeFileSync(path.join(tree, "plain"), "x"); symlinkSync(path.join(dir, "outside"), path.join(tree, "link"));
  assert.equal(result(await run(tree)).outcome, "rejected");
}));

test("forged lengths, count and expansion limits reject before accepting member bytes", async () => temporary(async (dir) => {
  const limits = { ...DEFAULT_INTAKE_LIMITS, maxFileBytes: 8n, maxPackageBytes: 16n, maxEntries: 1,
    maxCompressionRatio: 2, maxMetadataBytes: 32n };
  const overFile = tarArchive([{ name: "large.bin", data: Buffer.alloc(9) }]);
  const tooMany = tarArchive([{ name: "a", data: "1" }, { name: "b", data: "2" }]);
  const bomb = gzipTarArchive([{ name: "x", data: Buffer.alloc(8192) }]);
  const forged = zipArchive([{ name: "forged.bin", data: "x", uncompressedSize: 0xffffffff }]);
  for (const [i, bytes] of [overFile, tooMany, bomb, forged].entries()) {
    assert.equal(result(await run(archive(dir, `limit-${i}.${i === 2 ? "tgz" : i === 3 ? "zip" : "tar"}`, bytes), limits)).outcome, "rejected", `limit ${i}`);
  }
  const metadata = tarArchive([{ name: "x".repeat(101), data: "" }]);
  assert.equal(result(await run(archive(dir, "metadata.tar", metadata), { ...limits, maxMetadataBytes: 16n })).outcome, "rejected");
  const manyTiny = tarArchive([{ name: "tiny-a", data: "1" }, { name: "tiny-b", data: "2" }]);
  assert.equal(result(await run(archive(dir, "tiny.tar", manyTiny), { ...DEFAULT_INTAKE_LIMITS, maxSmallFiles: 1 })).outcome, "rejected");
  const longPath = tarArchive([{ name: "p".repeat(81), data: "" }]);
  assert.equal(result(await run(archive(dir, "long-path.tar", longPath), { ...DEFAULT_INTAKE_LIMITS, maxPathBytes: 80 })).outcome, "rejected");
}));

test("malformed tensor declarations reject and malicious pickle imports are findings only", async () => temporary(async (dir) => {
  const tensorPath = path.join(dir, "bad.safetensors"); writeFileSync(tensorPath, hostile.badSafeHeader);
  assert.equal(result(await run(tensorPath)).outcome, "rejected");
  const huge = path.join(dir, "huge.safetensors"); writeFileSync(huge, hostile.tensorHeaderLength);
  assert.equal(result(await run(huge)).outcome, "rejected");
  const picklePath = path.join(dir, "payload.pkl"); mkdirSync(picklePath); writeFileSync(path.join(picklePath, "payload.pkl"), hostile.pickle);
  const events = await run(picklePath);
  assert.equal(result(events).outcome, "observed", JSON.stringify(events));
  const file = events.find((e) => e.type === "file").file;
  assert.equal(file.sha256, hash(hostile.pickle));
  assert.ok(file.findings.some((finding) => /pickle|import/i.test(finding.kind + finding.detail)));
  assert.ok(file.findings.every((finding) => !/safe|trusted|harmless/i.test(finding.kind + finding.detail)));
  assert.equal(existsSync(path.join(dir, "INTAKE_PICKLE_EXECUTED")), false);
}));
