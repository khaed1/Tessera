import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { TOOL_ID } from "../dist/version.js";

const cli = fileURLToPath(new URL("../dist/cli/inspect.js", import.meta.url));
const preloads = process.execArgv.filter((arg, i, argv) =>
  arg === "--import" || argv[i - 1] === "--import" || arg.startsWith("--import="));

// Replace only the transport with the child's private duplex pipe. Capture the
// destination pg actually connects to, then let pg perform the real handshake.
const transport = "data:text/javascript," + encodeURIComponent(`
  import { Socket } from "node:net";
  import { Connection } from ${JSON.stringify(import.meta.resolve("pg"))};
  const connect = Connection.prototype.connect;
  Connection.prototype.connect = function (...args) {
    this.stream = new Socket({ fd: 3, readable: true, writable: true });
    this.stream.connect = function (port, host) {
      this.write(JSON.stringify({ port, host }) + "\\n");
      process.nextTick(() => this.emit("connect"));
      return this;
    };
    return connect.apply(this, args);
  };
`);

async function inspect(url, env, { code = 5, silent = false } = {}) {
  const start = performance.now();
  const child = spawn(process.execPath, [...preloads, "--import", transport,
    cli, "--postgres", "--type", "model", "--json"], {
    env: { ...env, TESSERA_PG_URL: url }, timeout: 5000, stdio: ["ignore", "pipe", "pipe", "pipe"],
  });
  let stdout = "", stderr = "";
  child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  const wire = child.stdio[3];
  const session = {};
  let bytes = Buffer.alloc(0);
  wire.on("data", chunk => {
    bytes = Buffer.concat([bytes, chunk]);
    if (!session.destination) {
      const end = bytes.indexOf(10);
      if (end < 0) return;
      session.destination = JSON.parse(bytes.subarray(0, end).toString());
      bytes = bytes.subarray(end + 1);
    }
    const offset = session.startup ? 1 : 0;
    if (bytes.length < offset + 4 || bytes.length < offset + bytes.readUInt32BE(offset)) return;
    if (!session.startup) {
      session.protocol = bytes.readUInt32BE(4);
      const fields = bytes.subarray(8).toString().split("\0");
      session.startup = {};
      for (let i = 0; fields[i]; i += 2) session.startup[fields[i]] = fields[i + 1];
      bytes = Buffer.alloc(0);
      // AuthenticationCleartextPassword, followed by a deliberate disconnect.
      if (!silent) wire.write(Buffer.from([82, 0, 0, 0, 8, 0, 0, 0, 3]));
    } else {
      session.type = bytes.toString("ascii", 0, 1);
      session.password = bytes.subarray(5).toString();
      wire.end();
    }
  });
  const [status, signal] = await once(child, "close");
  assert.equal(signal, null);
  assert.ok(performance.now() - start < 5000);
  assert.equal(status, code);
  assert.equal(stderr, code === 4
    ? "Usage: inspect (--archive DIR | --postgres) QUERY [--json]\n"
    : "inspect: store-error\n");
  assert.equal(stdout, JSON.stringify({
    toolId: TOOL_ID, reasonCode: code === 4 ? "bad-usage" : "store-error", exitCode: code,
  }) + "\n");
  return session;
}

function expected(user, database, password, port = 5432, extra = {}) {
  return {
    destination: { port, host: "private.invalid" }, protocol: 196608,
    startup: { user, database, client_encoding: "UTF8", statement_timeout: "45000",
      idle_in_transaction_session_timeout: "30000", ...extra },
    type: "p", password: password + "\0",
  };
}

const conflicts = {
  PGHOST: "wrong.invalid", PGPORT: "3456", PGUSER: "wrong-user", PGDATABASE: "wrong-db",
  PGPASSWORD: "wrong-password", PGSSLMODE: "require", PGOPTIONS: "-c search_path=wrong",
  PGSERVICE: "wrong-service", PGAPPNAME: "wrong-app", PGCONNECT_TIMEOUT: "90",
  PGSSLNEGOTIATION: "direct", PGREPLICATION: "database", PGCLIENT_ENCODING: "LATIN1",
  USER: "wrong-os-user", USERNAME: "wrong-os-user", PGPASSFILE: "wrong-file",
};

test("explicit URL fields win over conflicting PostgreSQL settings", async () => {
  const session = await inspect("postgresql://reader:private@private.invalid:6543/catalog" +
    "?sslmode=disable&application_name=inspector&options=-c%20search_path%3Dcatalog&connect_timeout=1", conflicts);
  assert.deepEqual(session, expected("reader", "catalog", "private", 6543, {
    application_name: "inspector", options: "-c search_path=catalog",
  }));
});

for (const port of ["3456", "notaport", "99999", ""]) {
  test(`omitted fields use fixed defaults despite PGPORT=${JSON.stringify(port)}`, async () => {
    const session = await inspect("postgres://private.invalid", { ...conflicts, PGPORT: port });
    assert.deepEqual(session, expected("tessera", "tessera", ""));
  });
}

test("omitted database uses URL user and omitted password ignores both password files", async t => {
  const dir = await mkdtemp(join(tmpdir(), "inspect-env-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const custom = join(dir, "custom");
  await writeFile(join(dir, ".pgpass"), "*:*:*:*:home-password\n", { mode: 0o600 });
  await writeFile(custom, "*:*:*:*:custom-password\n", { mode: 0o600 });
  for (const env of [{ HOME: dir }, { HOME: dir, PGPASSFILE: custom }]) {
    const session = await inspect("postgres://reader@private.invalid/", { ...env, PGDATABASE: "wrong-db" });
    assert.deepEqual(session, expected("reader", "reader", ""));
  }
});

test("a missing host is usage even when PGHOST supplies one", async () => {
  assert.deepEqual(await inspect("postgres:///private", conflicts, { code: 4 }), {});
});

test("a silent handshake stays bounded despite PGCONNECT_TIMEOUT", async () => {
  const session = await inspect("postgres:///private?host=%2Fprivate", { PGCONNECT_TIMEOUT: "90" }, { silent: true });
  assert.deepEqual(session.destination, { port: "/private/.s.PGSQL.5432" });
  assert.equal(session.protocol, 196608);
});
