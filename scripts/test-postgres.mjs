#!/usr/bin/env node
// Deliberately separate from scripts/check.mjs and its offline network guard.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const suites = ["test/postgres/conformance.test.mjs", "test/postgres/concurrency.test.mjs", "test/postgres/silent.test.mjs",
  "test/postgres/inbound.test.mjs", "test/intake-private.test.mjs",
  "test/intake-adapters.test.mjs", "test/intake-privacy.test.mjs", "test/intake-large.test.mjs"];
function fail(message) {
  console.error(`[test:postgres] ${message}`);
  process.exit(1);
}

// Check before building or importing the driver, including on an offline checkout.
if (!process.env.TESSERA_PG_URL?.trim()) {
  fail("TESSERA_PG_URL is required: set it to a PostgreSQL test database URL (role must be able to CREATE SCHEMA).");
}
try {
  const url = new URL(process.env.TESSERA_PG_URL);
  if (!["postgres:", "postgresql:"].includes(url.protocol)) throw new Error();
} catch {
  fail("TESSERA_PG_URL must be a postgres:// or postgresql:// URL; its value is never printed.");
}
for (const suite of suites) {
  if (!existsSync(new URL(`../${suite}`, import.meta.url))) fail(`Missing suite: ${suite}`);
}
if (!existsSync(new URL("../src/persistence/pg-client.ts", import.meta.url))) {
  fail("Integrate src/persistence/pg-client.ts exporting createPgSqlClient(connectionString) before running live tests.");
}
const compiler = new URL("../node_modules/typescript/bin/tsc", import.meta.url);
if (!existsSync(compiler)) fail("Install the vendored dependencies with npm run install:offline first.");
function run(args) {
  const result = spawnSync(process.execPath, args, { cwd: root, stdio: "inherit" });
  if (result.error || result.signal) fail("The build or live test process could not complete.");
  if (result.status !== 0) process.exit(result.status ?? 1);
}
run([fileURLToPath(compiler), "-p", "tsconfig.json"]);
run(["--test", "--test-concurrency=1", ...suites]);
