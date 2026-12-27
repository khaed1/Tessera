import { deflateRawSync, gzipSync } from "node:zlib";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const bytes = (value) => Buffer.from(value);

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const modules = new Map();
const overrides = new Map();
export function setTypeScriptOverride(relative, source) { overrides.set(path.resolve(root, relative), source); }
export function loadTypeScript(relative) {
  const absolute = path.resolve(root, relative);
  if (modules.has(absolute)) return modules.get(absolute);
  let code = overrides.get(absolute) ?? stripTypeScriptTypes(readFileSync(absolute, "utf8"), { mode: "transform" });
  code = code.replace(/(\bfrom\s*[\"'])(\.[^\"']+\.js)([\"'])/g, (_all, before, specifier, after) => {
    const child = path.resolve(path.dirname(absolute), specifier.slice(0, -3) + ".ts");
    return before + loadTypeScript(path.relative(root, child)) + after;
  });
  const url = "data:text/javascript;base64," + Buffer.from(code).toString("base64");
  modules.set(absolute, url);
  return url;
}

export function tarEntry(name, data = Buffer.alloc(0), type = "0", link = "") {
  const body = bytes(data);
  const h = Buffer.alloc(512);
  const field = (at, width, value) => bytes(value).copy(h, at, 0, width);
  const octal = (at, width, value) => field(at, width, `${value.toString(8).padStart(width - 1, "0")}\0`);
  field(0, 100, name); octal(100, 8, 0o644); octal(108, 8, 0); octal(116, 8, 0);
  octal(124, 12, body.length); octal(136, 12, 0); h.fill(32, 148, 156);
  field(257, 6, "ustar\0"); field(263, 2, "00"); field(156, 1, type); field(157, 100, link);
  const sum = h.reduce((a, b) => a + b, 0);
  field(148, 8, `${sum.toString(8).padStart(6, "0")}\0 `);
  return Buffer.concat([h, body, Buffer.alloc((512 - body.length % 512) % 512)]);
}

export function tarArchive(entries) {
  return Buffer.concat([...entries.map((e) => tarEntry(e.name, e.data, e.type, e.link)), Buffer.alloc(1024)]);
}

export function zipArchive(entries) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const name = bytes(entry.name), data = bytes(entry.data ?? "");
    const compressed = entry.method === 8 ? deflateRawSync(data) : data;
    const method = entry.method ?? 0;
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50); local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8); local.writeUInt32LE(entry.crc ?? 0, 14);
    local.writeUInt32LE(compressed.length, 18); local.writeUInt32LE(entry.uncompressedSize ?? data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const crc = entry.crc === undefined ? crc32(data) : entry.crc;
    local.writeUInt32LE(crc, 14);
    locals.push(local, name, compressed);
    const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50); central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6); central.writeUInt16LE(method, 10); central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20); central.writeUInt32LE(entry.uncompressedSize ?? data.length, 24);
    central.writeUInt16LE(name.length, 28); central.writeUInt32LE(entry.externalAttributes ?? 0, 38);
    central.writeUInt32LE(offset, 42); centrals.push(central, name); offset += local.length + name.length + compressed.length;
  }
  const centralBytes = Buffer.concat(centrals), localBytes = Buffer.concat(locals);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50); end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(centralBytes.length, 12); end.writeUInt32LE(localBytes.length, 16);
  return Buffer.concat([localBytes, centralBytes, end]);
}

export function crc32(input) {
  let crc = 0xffffffff;
  for (const byte of input) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export const hostile = Object.freeze({
  pickle: Buffer.from("cos\nsystem\n.", "latin1"),
  badSafeHeader: Buffer.concat([Buffer.from([0xff, 0xff, 0xff, 0x7f, 0, 0, 0, 0]), Buffer.from("{\"x\":1}")]),
  tensorHeaderLength: Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f]),
});

export function gzipTarArchive(entries) { return gzipSync(tarArchive(entries)); }
