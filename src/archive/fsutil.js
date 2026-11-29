// Durable file primitives for the local archive replica. Every function here
// is Windows-safe: handles are closed before rename/unlink, rename retries
// transient sharing violations (antivirus, indexers), and directory fsync is
// best effort because not every desktop filesystem supports it.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const RETRY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

function pause(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function fsyncDirectory(directory) {
  // Directory fsync is not available on every desktop filesystem (Windows, some network drives).
  try {
    const fd = fs.openSync(directory, "r");
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } catch {}
}

export function renameDurable(from, to) {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(from, to);
      break;
    } catch (error) {
      if (!RETRY_CODES.has(error?.code) || attempt >= 5) throw error;
      pause(25 * (attempt + 1));
    }
  }
  fsyncDirectory(path.dirname(to));
}

export function writeFileDurable(file, bytes) {
  const fd = fs.openSync(file, "wx", 0o600);
  try {
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
}

// Atomic replace: readers see the old or the new content, never a mix.
export function writeFileAtomic(file, bytes) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = file + ".tmp-" + randomBytes(6).toString("hex");
  try {
    writeFileDurable(temporary, bytes);
    renameDurable(temporary, file);
  } finally { fs.rmSync(temporary, { force: true }); }
}

export function appendDurable(file, text) {
  const created = !fs.existsSync(file);
  const fd = fs.openSync(file, "a", 0o600);
  try {
    fs.writeSync(fd, text);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  if (created) fsyncDirectory(path.dirname(file));
}

export function readBounded(file, maxBytes, label = "file") {
  const stat = fs.lstatSync(file);
  if (!stat.isFile()) throw new Error("Not a regular file: " + label);
  if (stat.size > maxBytes) throw new Error(label + " exceeds its size limit");
  const bytes = fs.readFileSync(file);
  if (bytes.length > maxBytes) throw new Error(label + " exceeds its size limit");
  return bytes;
}

export function readJsonBounded(file, maxBytes, label) {
  const bytes = readBounded(file, maxBytes, label);
  try { return JSON.parse(bytes.toString("utf8")); } catch { throw new Error("Malformed " + label); }
}

// Free bytes available to this user on the filesystem holding `target`
// (walks up to the nearest existing directory).
export function freeBytes(target, statfs = fs.statfsSync) {
  let current = path.resolve(target);
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  const stats = statfs(current);
  return Number(stats.bavail) * Number(stats.bsize);
}

function processExists(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === "EPERM"; }
}

// Exclusive cross-process lock for one archive root. Returns a release
// function, or null while another live process holds it.
export function acquireFileLock(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(file, "wx", 0o600);
      try { fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() })); } finally { fs.closeSync(fd); }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        try { if (JSON.parse(fs.readFileSync(file, "utf8")).pid === process.pid) fs.rmSync(file, { force: true }); } catch {}
      };
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      let holder = null;
      try { holder = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
      if (holder && processExists(Number(holder.pid))) return null;
      fs.rmSync(file, { force: true });
    }
  }
  return null;
}
