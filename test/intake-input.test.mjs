import assert from "node:assert/strict";
import { once } from "node:events";
import {
  appendFile, link, mkdir, mkdtemp, open, realpath, rename, rm, symlink, truncate, utimes, writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { readDirectory, withInput } from "../dist/intake/input.js";
import { DEFAULT_INTAKE_LIMITS as limits } from "../dist/intake/policy.js";

async function fixture(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "intake-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

const zip = Buffer.from([80, 75, 5, 6, ...Array(18).fill(0)]);
const unexpected = async () => assert.fail("unexpected callback");
const collect = async (dir, overrides = {}) => Array.fromAsync(readDirectory(dir, { ...limits, ...overrides }));
const drain = async member => Buffer.concat(await Array.fromAsync(member.openStream().chunks()));

function tar() {
  const bytes = Buffer.alloc(1536);
  bytes.write("model");
  bytes.write("0000000\0", 100);
  bytes.write("00000000000\0", 124);
  bytes.fill(32, 148, 156);
  bytes.write("0", 156);
  bytes.write("ustar\0", 257);
  const sum = bytes.reduce((n, byte) => n + byte, 0);
  bytes.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
  return bytes;
}

test("detects by bytes and preserves the exact original seekable source", async t => {
  const path = join(await fixture(t), "wrong.extension");
  for (const [kind, bytes] of [
    ["tar", tar()], ["tar", gzipSync(tar())], ["tar", gzipSync(Buffer.alloc(8 * 1024 * 1024))],
    ["zip", zip], ["zip", Buffer.from("PK\x03\x04payload")],
  ]) {
    await writeFile(path, bytes);
    const source = await withInput(path, { ...limits, maxReadChunkBytes: 7 }, async handle => {
      assert.equal(handle.kind, kind);
      assert.equal(handle.root.sizeBytes, BigInt(bytes.length));
      assert.deepEqual(Buffer.from(await handle.root.read(0n, bytes.length)), bytes);
      return handle.root;
    });
    await assert.rejects(source.read(0n, 1), /closed/);
    await source.close();
  }
  for (const bytes of [Buffer.alloc(0), Buffer.from("unknown"), gzipSync("plain"), Buffer.from([31, 139])]) {
    await writeFile(path, bytes);
    await assert.rejects(withInput(path, limits, unexpected), e => e.code !== "ERR_ASSERTION");
  }
});

test("raw package plus metadata cap is inclusive and checked before probing", async t => {
  const path = join(await fixture(t), "package");
  const tiny = { ...limits, maxFileBytes: 1n, maxPackageBytes: 2n, maxMetadataBytes: 20n };
  await writeFile(path, zip);
  assert.equal(await withInput(path, tiny, async h => h.kind), "zip");
  await writeFile(path, Buffer.alloc(23, 1));
  await assert.rejects(withInput(path, tiny, unexpected), { code: "intake/package-too-large" });
});

test("positioned reads handle short reads, unsafe ranges, cancellation and sparse offsets", async t => {
  const path = join(await fixture(t), "large");
  const pos = 2 ** 32 + 77;
  const file = await open(path, "w");
  try {
    await file.write(zip);
    await file.write(Buffer.from("tail"), 0, 4, pos);
  } finally {
    await file.close();
  }
  const proto = Object.getPrototypeOf(file);
  const original = proto.read;
  let prematureEof = false;
  t.mock.method(proto, "read", function (buffer, offset, length, position) {
    if (prematureEof) return Promise.resolve({ bytesRead: 0 });
    return original.call(this, buffer, offset, Math.min(2, length), position);
  });
  await withInput(path, limits, async ({ root }) => {
    assert.equal(root.sizeBytes, BigInt(pos + 4));
    assert.deepEqual(Buffer.from(await root.read(BigInt(pos), 12)), Buffer.from("tail"));
    assert.equal((await root.read(0n, 0)).length, 0);
    for (const n of [pos + 4, pos + 5]) assert.equal((await root.read(BigInt(n), 3)).length, 0);
    for (const [p, n] of [[-1n, 1], [2n ** 54n, 1], [0n, -1], [0n, 0.1], [0n, Infinity], [0n, pos]]) {
      await assert.rejects(root.read(p, n), RangeError);
    }
    let checks = 0;
    await assert.rejects(root.read(0n, 10, {
      throwIfCancelled() { if (++checks > 2) throw Error("cancel"); },
    }), /cancel/);
    prematureEof = true;
    await assert.rejects(root.read(0n, 1), /changed/);
  });
});

test("nested raw paths, bounded chunks, one-shot streams and exact accounting", async t => {
  const root = await fixture(t);
  const name = "e\u0301";
  await mkdir(join(root, "d"));
  await writeFile(join(root, "d", name), "abcde");
  await writeFile(join(root, "empty"), "");
  const exact = {
    ...limits, maxEntries: 3, maxSmallFiles: 2, maxFileBytes: 5n, maxPackageBytes: 5n,
    maxMetadataBytes: 11n, maxReadChunkBytes: 2, maxNestingDepth: 2, maxPathBytes: 5,
  };
  await withInput(root, exact, async handle => {
    assert.equal(handle.kind, "directory");
    const names = [];
    for await (const member of readDirectory(handle.root.directoryPath, exact)) {
      names.push(member.path.raw);
      if (member.kind === "directory") {
        assert.equal(member.declaredBytes, 0n);
        assert.equal(member.openStream, undefined);
        continue;
      }
      const stream = member.openStream();
      const chunks = await Array.fromAsync(stream.chunks());
      assert.throws(() => member.openStream());
      assert.throws(() => stream.chunks());
      if (member.path.raw === "empty") assert.deepEqual(chunks, []);
      else {
        assert.equal(member.path.normalized, "d/é");
        assert.deepEqual(chunks.map(c => c.length), [2, 2, 1]);
        assert.equal(Buffer.concat(chunks).toString(), "abcde");
      }
    }
    assert.deepEqual(names.sort(), ["d", "d/" + name, "empty"]);
  });
  for (const [key, value, code] of [
    ["maxEntries", 2, "too-many-entries"], ["maxSmallFiles", 1, "too-many-small-files"],
    ["maxFileBytes", 4n, "entry-too-large"], ["maxMetadataBytes", 10n, "metadata-too-large"],
    ["maxNestingDepth", 1, "nesting-too-deep"], ["maxPathBytes", 4, "path-too-long"],
  ]) {
    await assert.rejects(collect(root, { ...exact, [key]: value }), { code: "intake/" + code });
  }
  await writeFile(join(root, "empty"), "x");
  await assert.rejects(collect(root, exact), { code: "intake/package-too-large" });
});

test("rejects links at any level, hard links and unsafe components", async t => {
  const dir = await fixture(t);
  const root = join(dir, "root");
  const alias = join(dir, "alias");
  await mkdir(root);
  await symlink(root, alias);
  const path = join(root, "x");
  await writeFile(path, zip);
  const rejected = { code: "intake/link-rejected" };
  await assert.rejects(withInput(alias, limits, unexpected), rejected);
  await assert.rejects(withInput(join(alias, "x"), limits, unexpected), rejected);
  await assert.rejects(collect(alias), rejected);
  await assert.rejects(collect(root + "/../root"), { code: "intake/path-ambiguous" });
  await link(path, join(dir, "other"));
  await assert.rejects(withInput(path, limits, unexpected), rejected);
  await assert.rejects(collect(root), rejected);
  await rm(path);
  await symlink(dir, path);
  await assert.rejects(collect(root), rejected);
  await rm(path);
  await writeFile(join(root, "..\\escape"), zip);
  await assert.rejects(collect(root), { code: "intake/path-ambiguous" });
});

test("refuses undecodable bytes and special entries without following them", async t => {
  const root = await fixture(t);
  const bad = Buffer.concat([Buffer.from(root + "/"), Buffer.from([0xff])]);
  await writeFile(bad, "");
  await assert.rejects(collect(root), { code: "intake/path-invalid-utf8" });
  await rm(bad);
  const rejected = { code: "intake/special-file-rejected" };
  // A character device exists on every POSIX host and needs no privilege to name.
  await assert.rejects(withInput("/dev/null", limits, unexpected), rejected);
  await assert.rejects(collect("/dev/null"), rejected);
  const socket = join(root, "s");
  const server = createServer();
  const outcome = Promise.race([once(server, "listening"), once(server, "error").then(([error]) => error)]);
  let failure;
  try {
    server.listen(socket.length < 100 ? socket : relative(process.cwd(), socket));
    failure = await outcome;
  } catch (error) {
    failure = error;
  }
  if (failure instanceof Error) {
    // Some sandboxes forbid binding a socket at all; the device checks above still ran.
    assert.ok(["EPERM", "EACCES"].includes(failure.code), failure.message);
    t.diagnostic("socket fixture unavailable: " + failure.code);
    return;
  }
  try {
    await assert.rejects(collect(root), rejected);
    await assert.rejects(withInput(socket, limits, unexpected), rejected);
  } finally {
    server.close();
  }
});

const mutations = {
  growth: path => appendFile(path, "x"),
  truncation: path => truncate(path, 1),
  async replacement(path) {
    await rename(path, path + ".old");
    await writeFile(path, zip);
  },
  async edit(path) {
    await writeFile(path, Buffer.alloc(zip.length, 1));
    await utimes(path, 1, 1);
  },
};

for (const [label, mutate] of Object.entries(mutations)) {
  test("archive and member postchecks reject " + label, async t => {
    const dir = await fixture(t);
    const archive = join(dir, "archive");
    await writeFile(archive, zip);
    await assert.rejects(withInput(archive, limits, async ({ root }) => {
      await root.read(0n, 4);
      await mutate(archive);
    }), /changed/);
    const tree = join(dir, "tree");
    await mkdir(tree);
    const path = join(tree, "member");
    await writeFile(path, zip);
    await assert.rejects(async () => {
      for await (const member of readDirectory(tree, { ...limits, maxReadChunkBytes: 4 })) {
        for await (const chunk of member.openStream().chunks()) {
          assert.equal(chunk.length, 4);
          await mutate(path);
          break;
        }
      }
    }, /changed/);
  });
}

test("final sweep catches edits to earlier files during a later stream", async t => {
  const root = await fixture(t);
  for (const name of ["a", "b"]) await writeFile(join(root, name), zip);
  const walk = readDirectory(root, { ...limits, maxReadChunkBytes: 2 });
  const first = (await walk.next()).value;
  await drain(first);
  const second = (await walk.next()).value;
  let changed = false;
  for await (const chunk of second.openStream().chunks()) {
    if (!changed) await mutations.edit(join(root, first.path.raw));
    changed = true;
  }
  assert.ok(changed);
  await assert.rejects(walk.next(), /changed/);
});

test("rejects additions in an already enumerated subtree", async t => {
  const root = await fixture(t);
  for (const name of ["d1", "d2"]) await mkdir(join(root, name));
  const walk = readDirectory(root, limits);
  const first = (await walk.next()).value;
  await walk.next();
  await writeFile(join(root, first.path.raw, "late"), "");
  await assert.rejects(walk.next(), /changed/);
});

test("rechecks before opening a suspended member", async t => {
  const root = await fixture(t);
  const path = join(root, "x");
  await writeFile(path, zip);
  const walk = readDirectory(root, limits);
  const member = (await walk.next()).value;
  await rename(path, path + ".old");
  await symlink(path + ".old", path);
  await assert.rejects(drain(member), { code: "intake/link-rejected" });
  await assert.rejects(walk.return());
});

test("callback failure, early return, stream cancellation and token cancellation release handles", async t => {
  const root = await fixture(t);
  const path = join(root, "x");
  await writeFile(path, zip);
  let source;
  await assert.rejects(withInput(path, limits, async handle => {
    source = handle.root;
    throw Error("callback failure");
  }), /callback failure/);
  await assert.rejects(source.read(0n, 1), /closed/);

  const file = await open(path);
  const proto = Object.getPrototypeOf(file);
  await file.close();
  const read = proto.read;
  let handle;
  t.mock.method(proto, "read", function (...args) {
    handle = this;
    return read.apply(this, args);
  });
  for (const mode of ["return", "cancel", "token", "extra", "break", "success"]) {
    const token = {
      isCancelled: false,
      throwIfCancelled() { if (this.isCancelled) throw Error("cancelled"); },
    };
    const walk = readDirectory(root, { ...limits, maxReadChunkBytes: 2 }, mode === "extra" ? undefined : token);
    const member = (await walk.next()).value;
    const stream = member.openStream(mode === "extra" ? token : undefined);
    const chunks = stream.chunks();
    await chunks.next();
    assert.ok(handle.fd >= 0);
    if (mode === "cancel") await stream.cancel();
    if (mode === "token" || mode === "extra") {
      token.isCancelled = true;
      await assert.rejects(chunks.next(), /cancelled/);
    }
    if (mode === "break") await chunks.return();
    if (mode === "success") {
      await Array.fromAsync(chunks);
      assert.equal((await walk.next()).done, true);
    }
    if (mode !== "return") assert.equal(handle.fd, -1);
    await walk.return();
    assert.equal(handle.fd, -1);
    assert.equal((await chunks.next()).done, true);
    assert.throws(() => member.openStream());
  }
});

test("closing the archive early does not bypass the callback postcheck", async t => {
  const path = join(await fixture(t), "archive");
  await writeFile(path, zip);
  await assert.rejects(withInput(path, limits, async ({ root }) => {
    await root.close();
    await appendFile(path, "x");
  }), /changed/);
});

test("sparse directory member stays bounded and an abandoned stream expires", async t => {
  const root = await fixture(t);
  const path = join(root, "sparse");
  await writeFile(path, "");
  await truncate(path, 2 ** 32 + 1);
  const walk = readDirectory(root, limits);
  const member = (await walk.next()).value;
  assert.equal(member.declaredBytes, 2n ** 32n + 1n);
  const chunks = member.openStream().chunks();
  assert.equal((await chunks.next()).value.length, limits.maxReadChunkBytes);
  await walk.return();
  assert.equal((await chunks.next()).done, true);
});

test("gzip probe rejects an unterminated optional name within a fixed prefix", async t => {
  const path = join(await fixture(t), "gzip");
  const body = gzipSync(tar());
  body[3] = 8;
  await writeFile(path, Buffer.concat([body.subarray(0, 10), Buffer.alloc(65536, 97), Buffer.from([0]), body.subarray(10)]));
  await assert.rejects(withInput(path, limits, unexpected), e => e.code !== "ERR_ASSERTION");
});

test("names equal after NFC, and exact depth and small-file limits, end a directory walk early", async t => {
  const root = await fixture(t);
  await mkdir(join(root, "a", "b"), { recursive: true });
  await writeFile(join(root, "a", "b", "c"), "x");
  const exact = { maxNestingDepth: 3, maxSmallFiles: 1, smallFileBytes: 1n, maxEntries: 3 };
  assert.equal((await collect(root, exact)).length, 3);
  for (const [key, code] of [["maxNestingDepth", "nesting-too-deep"], ["maxSmallFiles", "too-many-small-files"], ["maxEntries", "too-many-entries"]]) {
    await assert.rejects(collect(root, { ...exact, [key]: exact[key] - 1 }), { code: "intake/" + code });
  }
  const twins = await fixture(t);
  await writeFile(join(twins, "\u00e9"), "composed");
  await writeFile(join(twins, "e\u0301"), "decomposed");
  let opened = 0;
  await assert.rejects(async () => {
    for await (const member of readDirectory(twins, limits)) { opened++; await drain(member); }
  }, { code: "intake/path-collision" });
  assert.equal(opened, 1);
});

test("unsupported and corrupt archives are coded rejections, a failing source is not", async t => {
  const path = join(await fixture(t), "archive");
  const corrupt = gzipSync(tar());
  corrupt.fill(0xff, 10, 40);
  for (const bytes of [Buffer.alloc(0), Buffer.from("unknown"), gzipSync("plain"), Buffer.from([31, 139]), corrupt]) {
    await writeFile(path, bytes);
    await assert.rejects(withInput(path, limits, unexpected), { code: "intake/path-ambiguous" });
  }
  await writeFile(path, gzipSync(tar()));
  const file = await open(path);
  const proto = Object.getPrototypeOf(file);
  await file.close();
  const read = proto.read;
  let calls = 0;
  t.mock.method(proto, "read", function (...args) {
    if (++calls > 1) return Promise.resolve({ bytesRead: 0 });
    return read.apply(this, args);
  });
  await assert.rejects(withInput(path, limits, unexpected), /changed/);
});
