import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import * as intake from "../../dist/intake/index.js";
import * as persistence from "../../dist/persistence/index.js";
import { consumeDueIntakeFindings } from "../../dist/persistence/intake-state.js";
import { dump } from "./persistence/conformance.mjs";

export const farFuture = "2031-01-01T00:00:00.000Z";

// Test oracle only. Observe the actual randomly generated IDs and payloads via
// the private writer port, abort the transaction and never expose a read API.
export async function pending(store) {
  const abort = new Error("discard test probe");
  let rows;
  await assert.rejects(store.transact(async tx => {
    rows = await consumeDueIntakeFindings(tx, { now: farFuture });
    throw abort;
  }), error => error === abort);
  return rows;
}

export async function noReader(store, service) {
  assert.deepEqual(Object.keys(service).sort(), ["cancel", "release", "start", "status"]);
  function check(api) {
    for (const name of Object.getOwnPropertyNames(api)) {
      assert.doesNotMatch(name, /seal|embargo|queue|consumeDue|listFindings|readFinding|intakeState/i);
    }
  }
  for (const api of [intake, persistence, store]) check(api);
  await store.read(async reader => {
    check(reader);
    await assert.rejects(consumeDueIntakeFindings(reader, { now: farFuture }), { code: "invalid-request" });
  });
  await store.transact(async tx => check(tx));
}

// Check both serialized output and decoded strings (including nested error
// details). Avoid printing either the matching token or the output on failure.
export function privateCheck(secrets) {
  return (label, value) => {
    const text = inspect(value, { depth: null, maxStringLength: null, maxArrayLength: null, breakLength: Infinity });
    const json = JSON.stringify(value, (_, v) => typeof v === "bigint" ? String(v) : v);
    for (const secret of secrets) {
      assert.ok(!text.includes(secret) && !json.includes(secret), `private data in ${label}`);
    }
  };
}

async function discovery(reader, all, visible, check) {
  async function query(input) {
    const page = await persistence.discover(reader, input);
    check("discovery", page);
    assert.equal(page.nextCursor, null);
    return page.items;
  }
  const listed = await query({ kind: "type", recordType: "finding" });
  assert.deepEqual(listed.map(row => row.record), visible);
  for (const { payload } of all) {
    const { findingId, revisionId, manifest, finding } = payload;
    const shown = visible.includes(payload);
    const expected = shown ? [payload] : [];
    check("direct reads", [await reader.head(findingId), await reader.revision(revisionId)]);
    for (const kind of ["head", "history", "revision"]) {
      const rows = await query({ kind, id: kind === "revision" ? revisionId : findingId });
      assert.deepEqual(rows.map(row => row.record), expected);
    }
    const targets = [
      ["subject", manifest.manifestId], ["revision", manifest.manifestRevisionId],
      ["subject", finding.assessor.sourceId],
    ];
    for (const [targetKind, id] of [["subject", findingId], ["revision", revisionId]]) {
      const edges = await query({ kind: "outbound", targetKind, id });
      assert.deepEqual(edges.map(edge => [edge.kind, edge.id]), shown ? targets : []);
    }
    for (const [targetKind, id] of targets) {
      const edges = await query({ kind: "inbound", targetKind, id });
      assert.equal(edges.filter(edge => edge.subjectId === findingId && edge.revisionId === revisionId).length, Number(shown));
    }
  }
  return listed;
}

async function inspectArchive(dir, archive, listed, hidden, check) {
  await mkdir(dir);
  await persistence.writeArchiveDir(dir, archive);
  for (const name of await readdir(dir)) check("archive file", [name, await readFile(join(dir, name), "utf8")]);
  const cli = fileURLToPath(new URL("../../dist/cli/inspect.js", import.meta.url));
  function items(...args) {
    const result = spawnSync(process.execPath, [cli, "--archive", dir, ...args, "--json"],
      { encoding: "utf8", env: {} });
    check("inspect", [result.stdout, result.stderr]);
    assert.equal(result.status, 0);
    return JSON.parse(result.stdout).items;
  }
  assert.deepEqual(items("--type", "finding"), listed);
  assert.deepEqual(items("--subject", hidden.findingId, "--history"), []);
  assert.deepEqual(items("--revision", hidden.revisionId, "--outgoing"), []);
}

export async function roundTrip({ store, open, all, visible, check, dir, actor, backup, authorizer, clock, release }) {
  const archiveService = target => persistence.createArchiveService({ store: target, authorizer, clock });
  const state = await store.read(dump);
  check("records, heads, operations and history", state);
  assert.deepEqual(state.revisions.filter(row => row.recordType === "finding").map(row => row.record), visible);
  const operations = persistence.createOperations({ store, authorizer, clock });
  for (const entry of state.operations) {
    const status = await operations.status(entry.operationRef);
    check("operation status", status);
    assert.equal(status.status, "succeeded");
  }
  const listed = await store.read(reader => discovery(reader, all, visible, check));
  const exported = await archiveService(store).exportArchive(actor, backup);
  check("export", exported);
  assert.equal(exported.status, "succeeded");
  check("parsed archive", persistence.readArchive(exported.archive));
  await inspectArchive(dir, exported.archive, listed, all.at(-1).payload, check);

  const restored = await open();
  try {
    const result = await archiveService(restored).importArchive(actor, backup, exported.archive);
    check("restore", result);
    assert.equal(result.status, "succeeded");
    const copy = await restored.read(dump);
    check("restored public store", copy);
    assert.deepEqual(copy, state);
    await restored.read(reader => discovery(reader, all, visible, check));
    // A restore must not transfer even a hidden, still-consumable queue.
    const attempt = await release(restored);
    check("restored release", attempt);
    assert.equal(attempt.status, "nothing-due");
  } finally {
    await restored.close();
  }
}
