// Minimal, bounded ZIP reader for importing copied v1 archives. No
// third-party dependency: central directory parsing plus node:zlib
// inflateRaw with an output cap. Rejects, before writing anything:
//   path traversal (.., absolute paths, drive letters, backslashes, control
//   characters), symlinks and other non-regular entries, encrypted entries,
//   unsupported methods, duplicate names (case-insensitively), overlapping
//   entries, too many entries, oversized entries or totals, and implausible
//   compression ratios. While extracting, every entry is inflated with
//   maxOutputLength = its declared size, so a lying header cannot expand
//   beyond it; size and CRC-32 must then match exactly.
import fs from "node:fs";
import path from "node:path";
import { inflateRawSync } from "node:zlib";

export const ZIP_LIMITS = Object.freeze({
  maxEntries: 200_000,
  maxEntryBytes: 8 * 1024 * 1024,
  maxTotalBytes: 64 * 1024 * 1024 * 1024,
  maxCentralDirectoryBytes: 64 * 1024 * 1024,
  maxRatio: 200,
  maxNameLength: 512,
});

export class ZipError extends Error {
  constructor(message) { super("Unsafe or invalid ZIP: " + message); this.code = "zip_invalid"; }
}

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();
export function crc32(bytes) {
  let crc = -1;
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ -1) >>> 0;
}

function readAt(fd, position, length) {
  const buffer = Buffer.alloc(length);
  let done = 0;
  while (done < length) {
    const read = fs.readSync(fd, buffer, done, length - done, position + done);
    if (!read) throw new ZipError("unexpected end of file");
    done += read;
  }
  return buffer;
}

const u64 = (buffer, offset) => {
  const value = buffer.readBigUInt64LE(offset);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new ZipError("size field too large");
  return Number(value);
};

export function safeEntryName(name, limits = ZIP_LIMITS) {
  if (!name || name.length > limits.maxNameLength) throw new ZipError("entry name length");
  if (/[\u0000-\u001f\u007f\\:*?"<>|]/.test(name)) throw new ZipError("forbidden character in " + JSON.stringify(name));
  if (name.startsWith("/") || /^[a-zA-Z]:/.test(name)) throw new ZipError("absolute path " + JSON.stringify(name));
  const directory = name.endsWith("/");
  const parts = (directory ? name.slice(0, -1) : name).split("/");
  for (const part of parts) {
    if (!part || part === "." || part === ".." || /[. ]$/.test(part)) throw new ZipError("path segment in " + JSON.stringify(name));
  }
  return { parts, directory };
}

function findEnd(fd, size) {
  const window = Math.min(size, 65_535 + 22);
  if (window < 22) throw new ZipError("too small");
  const tail = readAt(fd, size - window, window);
  for (let i = window - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) !== 0x06054b50) continue;
    if (i + 22 + tail.readUInt16LE(i + 20) !== window) continue;
    return { offset: size - window + i, record: tail.subarray(i, i + 22) };
  }
  throw new ZipError("end of central directory not found");
}

// Parses and validates the central directory. Returns entries sorted by name.
export function readZipDirectory(file, limits = ZIP_LIMITS) {
  const fd = fs.openSync(file, "r");
  try {
    const fileSize = fs.fstatSync(fd).size;
    const end = findEnd(fd, fileSize);
    let disk = end.record.readUInt16LE(4), cdDisk = end.record.readUInt16LE(6);
    let count = end.record.readUInt16LE(10), total = end.record.readUInt16LE(8);
    let cdSize = end.record.readUInt32LE(12), cdOffset = end.record.readUInt32LE(16);
    let cdLimit = end.offset;
    if (count === 0xffff || total === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      if (end.offset < 20) throw new ZipError("missing ZIP64 locator");
      const locator = readAt(fd, end.offset - 20, 20);
      if (locator.readUInt32LE(0) !== 0x07064b50) throw new ZipError("missing ZIP64 locator");
      const recordOffset = u64(locator, 8);
      if (recordOffset + 56 > end.offset - 20) throw new ZipError("bad ZIP64 record offset");
      const record = readAt(fd, recordOffset, 56);
      if (record.readUInt32LE(0) !== 0x06064b50) throw new ZipError("bad ZIP64 record");
      disk = record.readUInt32LE(16); cdDisk = record.readUInt32LE(20);
      total = u64(record, 24); count = u64(record, 32); cdSize = u64(record, 40); cdOffset = u64(record, 48);
      cdLimit = recordOffset;
    }
    if (disk !== 0 || cdDisk !== 0 || total !== count) throw new ZipError("multi-disk archives are not supported");
    if (count > limits.maxEntries) throw new ZipError("too many entries (" + count + ")");
    if (cdSize > limits.maxCentralDirectoryBytes || cdOffset + cdSize > cdLimit) throw new ZipError("central directory out of bounds");
    const cd = readAt(fd, cdOffset, cdSize);
    const entries = [];
    const names = new Set();
    let position = 0, totalBytes = 0;
    for (let index = 0; index < count; index++) {
      if (position + 46 > cd.length || cd.readUInt32LE(position) !== 0x02014b50) throw new ZipError("corrupt central directory");
      const madeBy = cd.readUInt16LE(position + 4);
      const flags = cd.readUInt16LE(position + 8);
      const method = cd.readUInt16LE(position + 10);
      const crc = cd.readUInt32LE(position + 16);
      let compressedSize = cd.readUInt32LE(position + 20);
      let size = cd.readUInt32LE(position + 24);
      const nameLength = cd.readUInt16LE(position + 28), extraLength = cd.readUInt16LE(position + 30), commentLength = cd.readUInt16LE(position + 32);
      const diskStart = cd.readUInt16LE(position + 34);
      const external = cd.readUInt32LE(position + 38);
      let localOffset = cd.readUInt32LE(position + 42);
      const nameStart = position + 46;
      const next = nameStart + nameLength + extraLength + commentLength;
      if (next > cd.length) throw new ZipError("corrupt central directory");
      const rawName = cd.subarray(nameStart, nameStart + nameLength);
      const extra = cd.subarray(nameStart + nameLength, nameStart + nameLength + extraLength);
      position = next;
      if (size === 0xffffffff || compressedSize === 0xffffffff || localOffset === 0xffffffff) {
        let found = false;
        for (let at = 0; at + 4 <= extra.length;) {
          const id = extra.readUInt16LE(at), length = extra.readUInt16LE(at + 2);
          if (at + 4 + length > extra.length) throw new ZipError("corrupt extra field");
          if (id === 0x0001) {
            let cursor = at + 4;
            const take = () => { if (cursor + 8 > at + 4 + length) throw new ZipError("corrupt ZIP64 extra field"); const value = u64(extra, cursor); cursor += 8; return value; };
            if (size === 0xffffffff) size = take();
            if (compressedSize === 0xffffffff) compressedSize = take();
            if (localOffset === 0xffffffff) localOffset = take();
            found = true;
          }
          at += 4 + length;
        }
        if (!found) throw new ZipError("missing ZIP64 extra field");
      }
      const utf8 = Boolean(flags & 0x0800);
      if (!utf8 && rawName.some((byte) => byte > 0x7e)) throw new ZipError("non-ASCII entry name without UTF-8 flag");
      const name = rawName.toString(utf8 ? "utf8" : "latin1");
      if (utf8 && Buffer.from(name, "utf8").compare(rawName) !== 0) throw new ZipError("invalid UTF-8 entry name");
      const { directory } = safeEntryName(name, limits);
      if (flags & 0x0001 || flags & 0x0040 || flags & 0x2000) throw new ZipError("encrypted entry " + JSON.stringify(name));
      if (diskStart !== 0) throw new ZipError("multi-disk entry");
      const host = madeBy >>> 8;
      const mode = external >>> 16;
      const type = mode & 0xf000;
      if (host === 3 && type !== 0 && type !== 0x8000 && type !== 0x4000) throw new ZipError("non-regular entry (symlink or device) " + JSON.stringify(name));
      if (host === 3 && type === 0x4000 && !directory) throw new ZipError("directory entry without trailing slash " + JSON.stringify(name));
      if ((external & 0x10) && !directory && host === 0) throw new ZipError("directory entry without trailing slash " + JSON.stringify(name));
      if (method !== 0 && method !== 8) throw new ZipError("unsupported compression method " + method + " for " + JSON.stringify(name));
      if (method === 0 && compressedSize !== size) throw new ZipError("stored entry size mismatch " + JSON.stringify(name));
      if (directory && size !== 0) throw new ZipError("directory entry with data " + JSON.stringify(name));
      if (size > limits.maxEntryBytes) throw new ZipError("entry too large " + JSON.stringify(name));
      if (size > 1024 * 1024 && size / Math.max(1, compressedSize) > limits.maxRatio) throw new ZipError("compression ratio too high for " + JSON.stringify(name));
      totalBytes += size;
      if (totalBytes > limits.maxTotalBytes) throw new ZipError("total uncompressed size too large");
      const folded = name.normalize("NFC").toLowerCase().replace(/\/$/, "");
      if (names.has(folded)) throw new ZipError("duplicate entry " + JSON.stringify(name));
      names.add(folded);
      entries.push({ name, directory, method, crc, compressedSize, size, localOffset, flags });
    }
    if (position !== cd.length) throw new ZipError("trailing data in central directory");
    if (totalBytes > 64 * 1024 * 1024 && totalBytes / Math.max(1, fileSize) > limits.maxRatio) throw new ZipError("archive compression ratio too high");
    // Local headers and data must lie before the central directory without overlapping.
    const ordered = [...entries].sort((a, b) => a.localOffset - b.localOffset);
    for (let i = 0; i < ordered.length; i++) {
      const entry = ordered[i];
      const header = readAt(fd, entry.localOffset, 30);
      if (header.readUInt32LE(0) !== 0x04034b50) throw new ZipError("bad local header for " + JSON.stringify(entry.name));
      const localName = readAt(fd, entry.localOffset + 30, header.readUInt16LE(26));
      if (localName.toString(entry.flags & 0x0800 ? "utf8" : "latin1") !== entry.name) throw new ZipError("local name differs for " + JSON.stringify(entry.name));
      if ((header.readUInt16LE(6) & 0x0001) || header.readUInt16LE(8) !== entry.method) throw new ZipError("local header differs for " + JSON.stringify(entry.name));
      entry.dataOffset = entry.localOffset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
      const limit = i + 1 < ordered.length ? ordered[i + 1].localOffset : cdOffset;
      if (entry.dataOffset + entry.compressedSize > limit) throw new ZipError("overlapping or truncated entry " + JSON.stringify(entry.name));
    }
    return entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  } finally { fs.closeSync(fd); }
}

// Reads one validated entry's bytes (bounded by its declared size).
export function readZipEntry(file, entry) {
  const fd = fs.openSync(file, "r");
  let compressed;
  try { compressed = readAt(fd, entry.dataOffset, entry.compressedSize); } finally { fs.closeSync(fd); }
  let bytes;
  if (entry.method === 0) bytes = compressed;
  else {
    try { bytes = inflateRawSync(compressed, { maxOutputLength: Math.max(1, entry.size) }); }
    catch { throw new ZipError("entry inflates beyond its declared size or is corrupt: " + JSON.stringify(entry.name)); }
  }
  if (bytes.length !== entry.size) throw new ZipError("entry size mismatch " + JSON.stringify(entry.name));
  if (crc32(bytes) !== entry.crc) throw new ZipError("CRC mismatch " + JSON.stringify(entry.name));
  return bytes;
}

// Extracts entries accepted by `select(name)` into `destination` (which
// must be empty). Returns the list of extracted relative names.
export function extractZip(file, destination, { select = () => true, limits = ZIP_LIMITS, writeFile } = {}) {
  const entries = readZipDirectory(file, limits);
  const extracted = [], ignored = [];
  fs.mkdirSync(destination, { recursive: true });
  for (const entry of entries) {
    if (entry.directory) continue;
    const target = select(entry.name);
    if (!target) { ignored.push(entry.name); continue; }
    const output = path.join(destination, ...target.split("/"));
    const relative = path.relative(destination, output);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) throw new ZipError("entry escapes destination " + JSON.stringify(entry.name));
    const bytes = readZipEntry(file, entry);
    fs.mkdirSync(path.dirname(output), { recursive: true });
    (writeFile ?? ((where, data) => fs.writeFileSync(where, data, { flag: "wx", mode: 0o600 })))(output, bytes);
    extracted.push(target);
  }
  return { extracted, ignored };
}
