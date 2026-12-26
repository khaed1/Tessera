// Offline, on the real pg driver (no stubs): the lease deadline relies on the
// socket pg keeps privately, so this checks the pinned pg release still exposes
// it and that destroying it rejects a statement the server never answers.
// A minimal PostgreSQL wire-protocol peer on a Unix socket stands in for the
// server; it answers the handshake and BEGIN, then goes silent on pg_sleep.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createPgSqlClient } from "../dist/persistence/pg-client.js";

const message = (type, body) => {
  const head = Buffer.alloc(5);
  head.write(type, 0, "latin1");
  head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
};
const complete = (tag) => message("C", Buffer.from(`${tag}\0`));
const ready = (status) => message("Z", Buffer.from(status));

async function silentPeer(t) {
  const socket = ".s.PGSQL.5432";
  const prefix = "pgsock-";
  const full = path.join(tmpdir(), prefix + "XXXXXX", socket);
  const dir = await mkdtemp(path.join(Buffer.byteLength(full) <= 100 ? tmpdir() : "/tmp", prefix));
  const seen = [];
  const closed = [];
  const server = net.createServer((socket) => {
    let buffer = Buffer.alloc(0);
    let started = false;
    let silent = false;
    socket.on("error", () => {});
    socket.on("close", () => closed.push(Date.now()));
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        const offset = started ? 1 : 0;
        if (buffer.length < offset + 4) return;
        const length = buffer.readInt32BE(offset);
        if (buffer.length < offset + length) return;
        const type = started ? String.fromCharCode(buffer[0]) : "startup";
        const body = buffer.subarray(offset + 4, offset + length);
        buffer = buffer.subarray(offset + length);
        if (!started) {
          started = true;
          socket.write(Buffer.concat([message("R", Buffer.from([0, 0, 0, 0])), ready("I")]));
          continue;
        }
        if (type === "X") return socket.end();
        const sql = body.toString("utf8").replace(/\0$/, "");
        seen.push(sql);
        if (silent || sql.includes("pg_sleep")) {
          silent = true; // Keep the socket open and answer nothing: no FIN, no RST.
          continue;
        }
        const tags = sql.split(";").map((part) => part.trim().split(" ")[0].toUpperCase());
        const state = tags[tags.length - 1] === "COMMIT" || tags[tags.length - 1] === "ROLLBACK" ? "I" : "T";
        socket.write(Buffer.concat([...tags.map(complete), ready(state)]));
      }
    });
  });
  t.after(async () => {
    server.close();
    await rm(dir, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(path.join(dir, socket), () => {
      server.off("error", reject);
      resolve();
    });
  });
  return { url: `postgresql://tessera@localhost/tessera?host=${encodeURIComponent(dir)}`, seen, closed };
}

test("pg client on the real driver: a silent active statement ends at the lease deadline", async (t) => {
  const peer = await silentPeer(t);
  const client = createPgSqlClient(peer.url,
    { leaseTimeoutMs: 300, statementTimeoutMs: 200, idleInTransactionTimeoutMs: 100, connectionTimeoutMs: 2_000 });
  const started = Date.now();
  await assert.rejects(client.transaction((tx) => tx.query("SELECT pg_sleep(1000)")), /lease deadline/);
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 290 && elapsed < 2_000, `rejected after ${elapsed} ms`);
  assert.deepEqual(peer.seen, [
    "BEGIN; SET LOCAL statement_timeout = 200; SET LOCAL idle_in_transaction_session_timeout = 100",
    "SELECT pg_sleep(1000)",
  ], "nothing, COMMIT or ROLLBACK included, was sent after the silent statement");
  // The real socket was destroyed, and the peer saw the connection close.
  for (let i = 0; i < 50 && peer.closed.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(peer.closed.length, 1);
  // The pool slot is free: a new transaction opens a fresh connection and commits.
  assert.equal(await client.transaction(async (tx) => (await tx.query("SELECT 1")).rows.length), 0);
  assert.equal(peer.seen.at(-1), "COMMIT");
  await client.close();
});
