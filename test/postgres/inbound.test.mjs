import assert from "node:assert/strict";
import test from "node:test";
import { MIGRATIONS } from "../../dist/persistence/index.js";
import { id, sample } from "../support/canonical/index.mjs";
import { revisionRow } from "../support/persistence/conformance.mjs";
import { sandbox } from "../support/persistence/real-postgres.mjs";

const base = sample("model");
const target = id("source", 2);
const rare = id("source", 3);
const inbound = { kind: "inbound", targetKind: "subject", id: target };

function model(n, start) {
  const sourceId = n === 1 ? rare : n > start ? target : id("source", 1);
  // Growing the prefix leaves the matching records identical apart from sequence.
  const key = n > start ? 10000 + n - start : n;
  const modelId = id("model", key === 2 ? 1 : key);
  const record = {
    ...base, modelId, revisionId: id("revision", key), name: "Model " + key,
    alternativeNames: ["Common"], sources: [{ sourceId }],
    ...(n === 2 ? { previousRevisionId: id("revision", 1) } : {}),
  };
  return revisionRow(n, { subjectId: modelId, revisionId: record.revisionId,
    previousRevisionId: record.previousRevisionId ?? null, record });
}

const explain = "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ";
function checkSeek(plan, count) {
  assert.equal(plan["Node Type"], "Limit");
  const [scan] = plan.Plans;
  assert.equal(scan["Node Type"], "Index Scan");
  assert.equal(scan["Index Name"], "tessera_inbound");
  assert.match(scan["Index Cond"], /target_kind = .*target_key = .*sequence \+ 0.*ordinal.*>/);
  assert.equal(scan["Actual Loops"], 1);
  assert.equal(scan["Actual Rows"], count);
  assert.equal(scan["Rows Removed by Filter"] ?? 0, 0);
  assert.equal(scan["Rows Removed by Index Recheck"] ?? 0, 0);
}

for (const [size, start] of [[5000, 2500], [10000, 7500], [10000, 5000]]) {
  test("inbound seeks past unrelated records at " + size + " with prefix " + start, async t => {
    const fixture = await sandbox(t);
    const client = fixture.client();
    const { server_version } = (await client.query("SHOW server_version")).rows[0];
    const seeks = [];
    const store = await fixture.store(true, {
      ...client,
      transaction: fn => client.transaction(tx => fn({
        query(sql, params) {
          if (/FROM tessera_links\s+WHERE target_kind/.test(sql)) seeks.push({ sql, params });
          return tx.query(sql, params);
        },
      })),
    });
    for (let offset = 0; offset < size; offset += 250) {
      const rows = Array.from({ length: 250 }, (_, i) => model(offset + i + 1, start));
      await store.transact(tx => tx.appendRevisions(rows));
    }
    await client.query("ANALYZE tessera_links");
    const read = query => store.read(reader => reader.discover(query));
    const first = await read(inbound);
    assert.ok(first.nextCursor);
    const second = await read({ ...inbound, cursor: first.nextCursor });
    assert.ok(second.nextCursor);
    assert.deepEqual([...first.items, ...second.items].map(x => x.sequence),
      Array.from({ length: 50 }, (_, i) => start + i + 1));
    assert.equal(seeks.length, 2);
    const pages = seeks.slice();
    // Replay the same parameters against the released v2 index and SQL.
    // Roll back the DDL to restore the production index on the very same rows.
    const rollback = new Error("restore v3");
    const before = [];
    await assert.rejects(client.transaction(async tx => {
      await tx.query("DROP INDEX tessera_inbound");
      await tx.query(MIGRATIONS[1].sql.match(/CREATE INDEX tessera_inbound [^;]+/)[0]);
      for (const { sql, params } of pages) {
        const old = sql.replaceAll("sequence + 0", "sequence");
        before.push((await tx.query(explain + old, params)).rows[0]["QUERY PLAN"][0]);
        assert.deepEqual((await tx.query(old, params)).rows, (await tx.query(sql, params)).rows);
      }
      throw rollback;
    }), error => error === rollback);
    for (const limit of [1, 100]) {
      const page = await read({ ...inbound, limit });
      assert.equal(page.items.length, limit);
      assert.ok(page.nextCursor);
      const next = await read({ ...inbound, limit, cursor: page.nextCursor });
      assert.equal(next.items.length, limit);
      assert.equal(next.items[0].sequence, start + limit + 1);
    }
    assert.deepEqual((await read({ ...inbound, id: rare })).items.map(x => x.sequence), [1]);
    assert.deepEqual((await read({ ...inbound, targetKind: "revision", id: id("revision", 1) }))
      .items.map(x => x.sequence), [2]);
    assert.equal(seeks.length, 8);
    for (const [i, { sql, params }] of seeks.entries()) {
      const after = (await client.query(explain + sql, params)).rows[0]["QUERY PLAN"][0];
      console.log("INBOUND " + JSON.stringify({ server_version, size, start, sql, params, before: before[i], after }));
      checkSeek(after.Plan, i < 6 ? params[4] : 1);
    }
  });
}
