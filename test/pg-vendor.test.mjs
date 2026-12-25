// Exercise npm's actual locked-integrity rejection, without touching the source
// archives or a shared npm cache. check.mjs already verifies a clean offline ci.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("pg vendor: npm ci rejects an altered pg archive with EINTEGRITY using an empty offline cache", () => {
  const probe = mkdtempSync(path.join(ROOT, "dist/.pg-integrity-"));
  try {
    for (const file of ["package.json", "package-lock.json", "vendor"]) {
      cpSync(path.join(ROOT, file), path.join(probe, file), { recursive: true });
    }
    const manifest = JSON.parse(readFileSync(path.join(ROOT, "vendor/npm/manifest.json"), "utf8"));
    const pg = manifest.packages.find((entry) => entry.name === "pg");
    const pool = manifest.packages.find((entry) => entry.name === "pg-pool");
    // Substitute another valid gzip/tar, so failure must be the locked digest
    // rather than a damaged gzip header or an inability to extract the archive.
    writeFileSync(path.join(probe, "vendor/npm", pg.file), readFileSync(path.join(probe, "vendor/npm", pool.file)));
    const npmCli = process.env.npm_execpath;
    const command = npmCli && /npm-cli\.js$/.test(npmCli)
      ? { cmd: process.execPath, args: [npmCli], shell: false }
      : { cmd: process.platform === "win32" ? "npm.cmd" : "npm", args: [], shell: process.platform === "win32" };
    const result = spawnSync(command.cmd, [...command.args,
      "ci", "--offline", "--ignore-scripts", "--no-audit", "--no-fund",
      "--cache", path.join(probe, "cache"), "--registry", "http://127.0.0.1:9/",
    ], { cwd: probe, encoding: "utf8", shell: command.shell, timeout: 30_000 });
    assert.ifError(result.error);
    assert.notEqual(result.status, 0, "altered archive must not install");
    assert.match(result.stdout + result.stderr, /EINTEGRITY/, result.stdout + result.stderr);
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
});
