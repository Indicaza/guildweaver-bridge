// Test-only ZIP writer able to produce well-formed and deliberately hostile
// archives (traversal names, symlinks, encryption flags, lying sizes...).
import fs from "node:fs";
import path from "node:path";
import { deflateRawSync } from "node:zlib";
import { crc32 } from "../src/archive/zip.js";

// entries: [{ name, data, method = 8, flags = 0x0800, madeBy = 0x031e, mode = 0o100644,
//             declaredSize, declaredCrc, rawName (Buffer) }]
export function makeZip(entries) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const data = Buffer.from(entry.data ?? "");
    const method = entry.method ?? 8;
    const compressed = entry.compressed ?? (method === 8 ? deflateRawSync(data) : data);
    const name = entry.rawName ?? Buffer.from(entry.name, "utf8");
    const flags = entry.flags ?? 0x0800;
    const crc = entry.declaredCrc ?? crc32(data);
    const size = entry.declaredSize ?? data.length;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(flags, 6); local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(compressed.length, 18); local.writeUInt32LE(size, 22);
    local.writeUInt16LE(name.length, 26); local.writeUInt16LE(0, 28);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(entry.madeBy ?? 0x031e, 4); central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8); central.writeUInt16LE(method, 10); central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20); central.writeUInt32LE(size, 24); central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(((entry.mode ?? (entry.name?.endsWith("/") ? 0o40755 : 0o100644)) << 16) >>> 0, 38);
    central.writeUInt32LE(entry.localOffset ?? offset, 42);
    locals.push(local, name, compressed);
    centrals.push(central, name);
    offset += local.length + name.length + compressed.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

// Zips a directory tree, optionally under a top-level folder.
export function zipDirectory(directory, { prefix = "" } = {}) {
  const files = fs.readdirSync(directory, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
    .map((entry) => path.relative(directory, path.join(entry.parentPath ?? entry.path, entry.name)).split(path.sep).join("/")).sort();
  return makeZip(files.map((name) => ({ name: prefix + name, data: fs.readFileSync(path.join(directory, ...name.split("/"))), method: name.endsWith(".gz") ? 0 : 8 })));
}
