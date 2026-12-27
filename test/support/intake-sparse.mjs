// Builtin-only test instrumentation. Run on the full pinned-base + trunk assembly.
// Every production module is real, including projection, publication and memory store.
// Only the scratch copy of child.ts is instrumented; it samples each read chunk
// and waits 2 ms per chunk for repeatable mid-read mutation/progress observation.
import { createHash } from "node:crypto";
import { closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { createReadStream } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const KiB = 1024;
export const MiB = 1024 * KiB;
export const GiB = 1024 * MiB;
export const MARKER = Buffer.from("TESSERA-SPARSE-1");
export const PROBE_KIND = "qa-sparse-memory";

/** The instrumented entry: the real child.ts, with its export renamed and wrapped. */
function instrumentedChild(source) {
  let real = source.replace(/export const runInspection(\s*:\s*InspectionEntry)?\s*=/, "const realRunInspection$1 =");
  if (real === source) throw new Error("child.ts no longer exports runInspection as expected");
  const wired = real.replace("withInput, readDirectory, readTar", "withInput, readDirectory: measuredDirectory, readTar");
  if (wired === real) throw new Error("child.ts directory dependency wiring changed");
  real = wired;
  return `
let sampleChunk = () => {};
async function* measuredDirectory(...args) {
  for await (const member of readDirectory(...args)) {
    if (!member.openStream) { yield member; continue; }
    yield { ...member, openStream: (...openArgs) => {
      const stream = member.openStream(...openArgs);
      return { ...stream, async *chunks() {
        for await (const chunk of stream.chunks()) {
          sampleChunk();
          // Timing only: no content, policy, hash or stability check is changed.
          await new Promise(resolve => setTimeout(resolve, 2));
          yield chunk;
        }
      } };
    } };
  }
}
${real}
// ---- test-only instrumentation (qa/sparse) ----
export const runInspection = async (args) => {
  const peak = { heapUsed: 0, heapTotal: 0, external: 0, arrayBuffers: 0, rss: 0, samples: 0,
    heapFlag: process.execArgv.find(arg => arg.startsWith("--max-old-space-size=")),
    semiSpaceFlag: process.execArgv.find(arg => arg.startsWith("--max-semi-space-size=")) };
  const sample = () => {
    const m = process.memoryUsage();
    peak.samples++;
    for (const key of ["heapUsed", "heapTotal", "external", "arrayBuffers", "rss"]) if (m[key] > peak[key]) peak[key] = m[key];
  };
  sampleChunk = sample;
  sample();
  const timer = setInterval(sample, 5);
  try {
    return await realRunInspection({ ...args, emit: async (event) => {
      sample();
      if (event.type === "file") {
        const detail = JSON.stringify(peak);
        event = { ...event, file: { ...event.file, findings: [...event.file.findings, { kind: ${JSON.stringify(PROBE_KIND)}, detail }] } };
      }
      return args.emit(event);
    } });
  } finally { clearInterval(timer); }
};
`;
}

/** Writes the overlay and returns its directory and a module loader. Remove it with `rmSync(base, { recursive, force })`. */
export function buildOverlay() {
  const scratch = path.join(ROOT, "test", "scratch");
  mkdirSync(scratch, { recursive: true });
  const base = realpathSync(mkdtempSync(path.join(scratch, "tessera-sparse-")));
  const dist = path.join(base, "dist");
  const walk = (dir) => {
    for (const entry of readdirSync(path.join(ROOT, "src", dir), { withFileTypes: true })) {
      const rel = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) { walk(rel); continue; }
      if (!entry.name.endsWith(".ts")) continue;
      const out = path.join(dist, rel.replace(/\.ts$/, ".js"));
      mkdirSync(path.dirname(out), { recursive: true });
      const text = readFileSync(path.join(ROOT, "src", rel), "utf8");
      writeFileSync(out, rel === "intake/child.ts"
        ? stripTypeScriptTypes(instrumentedChild(text), { mode: "transform" })
        : stripTypeScriptTypes(text, { mode: "transform" }));
    }
  };
  if (!existsSync(path.join(ROOT, "src/persistence/jcs.ts"))) {
    removeTree(base);
    throw new Error("Sparse integration requires the full pinned-base + trunk assembly (see qa/sparse.json)");
  }
  try { walk(""); cpSync(path.join(ROOT, "schemas"), path.join(base, "schemas"), { recursive: true }); }
  catch (error) { removeTree(base); throw error; }
  writeFileSync(path.join(base, "package.json"), '{"type":"module"}');
  const load = (rel) => import(pathToFileURL(path.join(dist, rel)).href);
  return { base, dist, load };
}

/** A sparse file: `size` bytes, MARKER at both ends, a hole in between. Nothing in the hole is ever written. */
export function writeSparse(file, size) {
  const fd = openSync(file, "w");
  try {
    writeSync(fd, MARKER, 0, MARKER.length, 0);
    writeSync(fd, MARKER, 0, MARKER.length, size - MARKER.length);
  } finally { closeSync(fd); }
  return statSync(file, { bigint: true });
}

/** SHA-256 of the sparse content computed without touching the file: marker, zeros, marker. */
export function expectedSparseSha256(size) {
  const hash = createHash("sha256").update(MARKER);
  const zeros = Buffer.alloc(4 * MiB);
  let left = size - 2 * MARKER.length;
  while (left > 0) { const n = Math.min(left, zeros.length); hash.update(n === zeros.length ? zeros : zeros.subarray(0, n)); left -= n; }
  return hash.update(MARKER).digest("hex");
}

/** An independent streaming SHA-256 over the file itself (fs read stream, 4 MiB chunks). */
export async function streamSha256(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file, { highWaterMark: 4 * MiB })) hash.update(chunk);
  return hash.digest("hex");
}

/** Parses the probe finding of a file, if any. */
export function probeOf(file) {
  const found = file.findings.find((f) => f.kind === PROBE_KIND);
  return found ? JSON.parse(found.detail) : null;
}

export function removeTree(dir) { rmSync(dir, { recursive: true, force: true }); }
