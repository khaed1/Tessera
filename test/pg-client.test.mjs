// Offline transport tests: stub Pool's I/O boundary, retaining the real pg Pool
// constructor and the public SqlClient API. No server or network is needed.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { Pool } from "pg";
import { createPgSqlClient } from "../dist/persistence/pg-client.js";
import { createPgSqlClient as publicFactory } from "../dist/persistence/index.js";
import { inTransaction } from "../dist/persistence/postgres/sql.js";

const URL = "postgresql:///tessera";
// BEGIN with the default server-side bounds, as sent on every lease.
const BEGIN = "BEGIN; SET LOCAL statement_timeout = 45000; SET LOCAL idle_in_transaction_session_timeout = 30000";
const sqlError = (code) => Object.assign(new Error("driver failure"), { code });

function transport(t, { statement = async () => ({ rows: [] }), connectError, end = async () => {}, options, socket = true } = {}) {
  const calls = [];
  const connections = [];
  let pool;
  t.mock.method(Pool.prototype, "query", async function (sql, params) {
    pool = this;
    calls.push(["pool-query", sql, params]);
    return statement(sql, params, "pool");
  });
  t.mock.method(Pool.prototype, "connect", async function () {
    pool = this;
    calls.push(["connect"]);
    if (connectError) throw connectError;
    const id = connections.length;
    // A destroyed socket rejects every pending statement, as pg does on 'end'.
    const pending = new Set();
    const connection = Object.assign(new EventEmitter(), {
      async query(sql, params) {
        calls.push([id, sql, params]);
        return new Promise((resolve, reject) => {
          pending.add(reject);
          Promise.resolve().then(() => statement(sql, params, id)).then(resolve, reject)
            .finally(() => pending.delete(reject));
        });
      },
      release(discard) { calls.push([id, "release", discard]); },
      connection: socket && { stream: { destroy() {
        calls.push([id, "destroy"]);
        for (const reject of pending) reject(new Error("Connection terminated unexpectedly"));
      } } },
    });
    connections.push(connection);
    return connection;
  });
  t.mock.method(Pool.prototype, "end", function () {
    pool = this;
    calls.push(["end"]);
    return end();
  });
  const client = createPgSqlClient(URL, options);
  t.after(() => client.close());
  return { client, calls, connections, pool: () => pool };
}

const statements = (calls) => calls.filter(([id]) => typeof id === "number");

test("pg client: public factory, pool configuration, parameter and row forwarding", async (t) => {
  assert.equal(publicFactory, createPgSqlClient);
  const rows = [{ n: 7, big: "9007199254740993" }];
  const { client, calls, pool } = transport(t, { statement: async () => ({ rows }) });
  const params = [7];
  assert.deepEqual(await client.query("SELECT $1::integer AS n", params), { rows });
  assert.deepEqual(calls, [["pool-query", "SELECT $1::integer AS n", params]]);
  assert.equal(calls[0][2], params);
  assert.equal(pool().options.connectionString, URL);
});

test("pg client: one lease for BEGIN, all callback queries and COMMIT, then release", async (t) => {
  const { client, calls, connections } = transport(t, {
    statement: async (sql, params) => ({ rows: sql === "SELECT $1" ? [{ value: params[0] }] : [] }),
  });
  const result = await client.transaction(async (tx) => {
    assert.deepEqual(await tx.query("SELECT $1", [42]), { rows: [{ value: 42 }] });
    await tx.query("SELECT 2");
    return { committed: true };
  });
  assert.deepEqual(result, { committed: true });
  assert.equal(connections.length, 1);
  assert.deepEqual(calls, [
    ["connect"], [0, BEGIN, undefined], [0, "SELECT $1", [42]],
    [0, "SELECT 2", []], [0, "COMMIT", undefined], [0, "release", false],
  ]);
});

for (const stage of ["BEGIN", "callback", "SELECT 1", "COMMIT"]) {
  test(`pg client: ${stage} failure rolls back on the lease, releases once and preserves SQLSTATE`, async (t) => {
    const failure = sqlError("40001");
    const { client, calls } = transport(t, {
      statement: async (sql) => {
        if (sql === (stage === "BEGIN" ? BEGIN : stage)) throw failure;
        return { rows: [] };
      },
    });
    await assert.rejects(client.transaction(async (tx) => {
      if (stage === "callback") throw failure;
      await tx.query("SELECT 1");
    }), (error) => error === failure && error.code === "40001");
    assert.deepEqual(statements(calls).slice(-2), [[0, "ROLLBACK", undefined], [0, "release", false]]);
    assert.equal(calls.filter(([, sql]) => sql === "release").length, 1);
    assert.equal(calls.filter(([id]) => id === "pool-query").length, 0);
  });
}

test("pg client: even a non-Error callback rejection is rethrown unchanged", async (t) => {
  const { client, calls } = transport(t);
  await assert.rejects(client.transaction(async () => { throw null; }), (error) => error === null);
  assert.deepEqual(statements(calls), [[0, BEGIN, undefined], [0, "ROLLBACK", undefined], [0, "release", false]]);
});

test("pg client: failed rollback destroys the lease without hiding the original error", async (t) => {
  const failure = sqlError("40P01");
  const { client, calls } = transport(t, {
    statement: async (sql) => {
      if (sql === "ROLLBACK") throw new Error("connection lost during cleanup");
      return { rows: [] };
    },
  });
  await assert.rejects(client.transaction(async () => { throw failure; }), (error) => error === failure);
  assert.deepEqual(statements(calls), [[0, BEGIN, undefined], [0, "ROLLBACK", undefined], [0, "release", true]]);
});

test("pg client: a rejected checkout never starts the callback or tries to release", async (t) => {
  const failure = sqlError("08006");
  const { client, calls } = transport(t, { connectError: failure });
  await assert.rejects(client.transaction(async () => assert.fail("callback must not run")), (error) => error === failure);
  assert.deepEqual(calls, [["connect"]]);
});

test("pg client: a direct pool query failure retains the original driver error", async (t) => {
  const failure = sqlError("23505");
  const { client } = transport(t, { statement: async () => { throw failure; } });
  await assert.rejects(client.query("SELECT 1"), (error) => error === failure);
});

for (const code of ["40001", "40P01"]) {
  test(`pg client: SQLSTATE ${code} reaches the existing retry policy on a fresh lease`, async (t) => {
    let attempts = 0;
    const { client, calls } = transport(t, {
      statement: async (sql) => {
        if (sql === "SELECT 1" && attempts++ === 0) throw sqlError(code);
        return { rows: [{ n: 1 }] };
      },
    });
    const result = await inTransaction(client, [], 1, (session) => session.query("SELECT 1"));
    assert.deepEqual(result, [{ n: 1 }]);
    assert.equal(attempts, 2);
    assert.deepEqual(statements(calls), [
      [0, BEGIN, undefined], [0, "SELECT 1", []], [0, "ROLLBACK", undefined], [0, "release", false],
      [1, BEGIN, undefined], [1, "SELECT 1", []], [1, "COMMIT", undefined], [1, "release", false],
    ]);
  });
}

test("pg client: concurrent transactions use distinct leases throughout", async (t) => {
  const { client, calls } = transport(t);
  const ready = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const first = client.transaction(async (tx) => {
    await tx.query("SELECT 'first'");
    ready.resolve();
    await finish.promise;
    await tx.query("SELECT 'first again'");
  });
  await ready.promise;
  try {
    await client.transaction((tx) => tx.query("SELECT 'second'"));
  } finally {
    finish.resolve();
    await first;
  }
  assert.deepEqual(statements(calls), [
    [0, BEGIN, undefined], [0, "SELECT 'first'", []],
    [1, BEGIN, undefined], [1, "SELECT 'second'", []], [1, "COMMIT", undefined], [1, "release", false],
    [0, "SELECT 'first again'", []], [0, "COMMIT", undefined], [0, "release", false],
  ]);
});

for (const fail of [false, true]) {
  test(`pg client: an escaped transaction handle is closed after ${fail ? "rollback" : "commit"}`, async (t) => {
    const { client, calls } = transport(t);
    let handle;
    const work = client.transaction(async (tx) => {
      handle = tx;
      if (fail) throw new Error("abort");
    });
    if (fail) await assert.rejects(work, /abort/);
    else await work;
    const before = calls.length;
    await assert.rejects(handle.query("SELECT 1"), /transaction has ended/);
    assert.equal(calls.length, before);
  });
}

test("pg client: idle pool errors are handled, subsequent operations remain usable", async (t) => {
  const { client, pool } = transport(t);
  await client.query("SELECT 1");
  assert.equal(pool().emit("error", sqlError("08006")), true);
  assert.deepEqual(await client.query("SELECT 2"), { rows: [] });
});

test("pg client: an error on a leased connection is handled and the connection is destroyed", async (t) => {
  const lost = sqlError("57P01");
  let dead = false;
  const { client, calls, connections } = transport(t, {
    statement: async () => {
      if (dead) throw new Error("Client has encountered a connection error and is not queryable");
      return { rows: [] };
    },
  });
  await assert.rejects(client.transaction(async (tx) => {
    await tx.query("SELECT 1");
    assert.equal(connections[0].listenerCount("error"), 1);
    dead = true;
    // Without a listener EventEmitter throws here, as Node does for the process.
    assert.equal(connections[0].emit("error", lost), true);
    connections[0].emit("error", new Error("Connection terminated unexpectedly"));
    await tx.query("SELECT 2");
  }), (error) => error === lost && error.code === "57P01");
  assert.equal(connections[0].listenerCount("error"), 0);
  assert.deepEqual(statements(calls).slice(-2), [[0, "ROLLBACK", undefined], [0, "release", true]]);
  assert.equal(calls.filter(([, sql]) => sql === "release").length, 1);
  dead = false;
  assert.equal(await client.transaction(async () => 5), 5);
  assert.deepEqual(statements(calls).at(-1), [1, "release", false]);
  assert.equal(connections[1].listenerCount("error"), 0);
});

for (const code of ["57P01", "25P03"]) {
  test(`pg client: saved ${code} prevents COMMIT after the callback resolves`, async (t) => {
    const lost = sqlError(code);
    const { client, calls, connections } = transport(t, {
      statement: async (sql) => {
        if (sql !== BEGIN) throw new Error("not queryable");
      },
    });
    await assert.rejects(client.transaction(async () => {
      connections[0].emit("error", lost);
      connections[0].emit("error", new Error("connection ended"));
    }), (error) => error === lost);
    assert.deepEqual(statements(calls), [[0, BEGIN, undefined], [0, "ROLLBACK", undefined], [0, "release", true]]);
    assert.equal(connections[0].listenerCount("error"), 0);
  });
}

for (const stage of ["callback", "coded COMMIT", "uncoded COMMIT"]) {
  test(`pg client: lease loss cannot replace a ${stage} rejection`, async (t) => {
    const primary = stage === "coded COMMIT" ? sqlError("23514") : new Error(stage);
    const { client, connections, calls } = transport(t, {
      statement: async (sql) => {
        if (sql === "COMMIT") {
          connections[0].emit("error", sqlError("57P01"));
          throw primary;
        }
        if (sql === "ROLLBACK") throw new Error("cleanup failed");
      },
    });
    await assert.rejects(client.transaction(async () => {
      if (stage === "callback") {
        connections[0].emit("error", sqlError("57P01"));
        throw primary;
      }
    }), (error) => error === primary);
    assert.equal(connections[0].listenerCount("error"), 0);
    assert.deepEqual(statements(calls).slice(-2), [[0, "ROLLBACK", undefined], [0, "release", true]]);
  });
}

test("pg client: time bounds have defaults, accept overrides and reject invalid values", async (t) => {
  const { pool, client } = transport(t);
  await client.query("SELECT 1");
  assert.equal(pool().options.connectionTimeoutMillis, 30_000);
  assert.equal(pool().options.idle_in_transaction_session_timeout, 30_000);
  assert.equal(pool().options.statement_timeout, 45_000);
  const custom = createPgSqlClient(URL, { connectionTimeoutMs: 1234, idleInTransactionTimeoutMs: 567,
    statementTimeoutMs: 678, leaseTimeoutMs: 890 });
  t.after(() => custom.close());
  // Both server-side bounds must expire before the client's lease.
  for (const bad of [{ leaseTimeoutMs: 30_000 }, { statementTimeoutMs: 60_000 }, { idleInTransactionTimeoutMs: 70_000 },
    { leaseTimeoutMs: 100, statementTimeoutMs: 100, idleInTransactionTimeoutMs: 50 }]) {
    assert.throws(() => createPgSqlClient(URL, bad), /below leaseTimeoutMs/);
  }
  for (const name of ["leaseTimeoutMs", "statementTimeoutMs", "idleInTransactionTimeoutMs", "connectionTimeoutMs"]) {
    for (const value of [0, -1, 1.5, Number.NaN, Infinity, "10"]) {
      assert.throws(() => createPgSqlClient(URL, { [name]: value }), RangeError);
    }
  }
});

const hang = () => new Promise(() => {});
for (const stage of ["callback statement", "callback work", "COMMIT"]) {
  test(`pg client: a lease that expires during the ${stage} destroys the socket and sends nothing more`, async (t) => {
    const { client, calls } = transport(t, {
      options: { leaseTimeoutMs: 50, statementTimeoutMs: 40, idleInTransactionTimeoutMs: 30 },
      statement: async (sql) => {
        if (stage === "callback statement" && sql === "SELECT 1") return hang();
        if (stage === "COMMIT" && sql === "COMMIT") return hang();
        return { rows: [] };
      },
    });
    const started = Date.now();
    await assert.rejects(client.transaction(async (tx) => {
      await tx.query("SELECT 1");
      if (stage === "callback work") {
        await new Promise((resolve) => setTimeout(resolve, 150));
        await tx.query("SELECT 2");
      }
    }), /lease deadline/);
    assert.ok(Date.now() - started < 1_000);
    const sent = statements(calls).map(([, sql]) => sql);
    assert.ok(sent.includes("destroy"));
    assert.deepEqual(sent.slice(-1), ["release"]);
    assert.deepEqual(statements(calls).at(-1), [0, "release", true]);
    assert.ok(!sent.includes("ROLLBACK"));
    if (stage !== "COMMIT") assert.ok(!sent.includes("COMMIT"));
    assert.ok(!sent.includes("SELECT 2"));
  });
}

test("pg client: server-side bounds are set with SET LOCAL in the BEGIN round trip", async (t) => {
  const { client, calls } = transport(t, {
    options: { leaseTimeoutMs: 9000, statementTimeoutMs: 8000, idleInTransactionTimeoutMs: 7000 } });
  await client.transaction((tx) => tx.query("SELECT 1"));
  assert.deepEqual(statements(calls)[0], [0,
    "BEGIN; SET LOCAL statement_timeout = 8000; SET LOCAL idle_in_transaction_session_timeout = 7000", undefined]);
});

test("pg client: a connection without a reachable socket is refused before BEGIN", async (t) => {
  const { client, calls } = transport(t, { socket: false });
  let ran = false;
  await assert.rejects(client.transaction(async () => { ran = true; }), /lease deadline cannot be enforced/);
  assert.equal(ran, false);
  assert.deepEqual(statements(calls), [[0, "release", true]]);
});

test("pg client: a deadline during ROLLBACK keeps the original SQLSTATE", async (t) => {
  const failure = sqlError("23505");
  const { client, calls } = transport(t, {
    options: { leaseTimeoutMs: 50, statementTimeoutMs: 40, idleInTransactionTimeoutMs: 30 },
    statement: async (sql) => {
      if (sql === "SELECT 1") throw failure;
      if (sql === "ROLLBACK") return hang();
      return { rows: [] };
    },
  });
  await assert.rejects(client.transaction((tx) => tx.query("SELECT 1")), (error) => error === failure);
  assert.ok(calls.some(([, sql]) => sql === "destroy"));
  assert.deepEqual(statements(calls).at(-1), [0, "release", true]);
});

test("pg client: a transaction that finishes in time clears its deadline", async (t) => {
  const { client, calls } = transport(t, { options: { leaseTimeoutMs: 40, statementTimeoutMs: 30, idleInTransactionTimeoutMs: 20 } });
  assert.equal(await client.transaction(async (tx) => { await tx.query("SELECT 1"); return 7; }), 7);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(!calls.some(([, sql]) => sql === "destroy"));
  assert.deepEqual(statements(calls).at(-1), [0, "release", false]);
});

test("pg client: close ends the pool once, shares its pending result and rejects new work", async (t) => {
  const ended = Promise.withResolvers();
  const { client, calls } = transport(t, { end: () => ended.promise });
  const first = client.close();
  const second = client.close();
  assert.equal(first, second);
  await assert.rejects(client.query("SELECT 1"), /client is closed/);
  await assert.rejects(client.transaction(async () => assert.fail("closed")), /client is closed/);
  assert.deepEqual(calls, [["end"]]);
  ended.resolve();
  await first;
  await client.close();
  assert.deepEqual(calls, [["end"]]);
});

test("pg client: a pool shutdown rejection is shared without a second end", async (t) => {
  const failure = new Error("shutdown failure");
  const { client, calls } = transport(t, { end: async () => { throw failure; } });
  // The after hook should see a handled, successful close for this test only.
  const close = client.close;
  const first = close();
  await assert.rejects(first, (error) => error === failure);
  assert.equal(close(), first);
  await assert.rejects(close(), (error) => error === failure);
  assert.deepEqual(calls, [["end"]]);
  client.close = async () => {};
});

for (const stage of ["COMMIT", "ROLLBACK"]) {
  test(`pg client: the lease stays checked out until ${stage} has completed`, async (t) => {
    const started = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const failure = new Error("callback failed");
    const { client, calls } = transport(t, {
      statement: async (sql) => {
        if (sql === stage) {
          started.resolve();
          await finish.promise;
        }
        return { rows: [] };
      },
    });
    const work = client.transaction(async () => {
      if (stage === "ROLLBACK") throw failure;
      return 12;
    });
    await started.promise;
    assert.deepEqual(statements(calls), [[0, BEGIN, undefined], [0, stage, undefined]]);
    finish.resolve();
    if (stage === "ROLLBACK") await assert.rejects(work, (error) => error === failure);
    else assert.equal(await work, 12);
    assert.deepEqual(statements(calls).at(-1), [0, "release", false]);
  });
}
