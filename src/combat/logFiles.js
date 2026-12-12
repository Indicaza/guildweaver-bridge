// The client's combat log files: listing, identity, and (opt-in) pruning.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const LOG_NAME = /^WoWCombatLog(?:-\d{6}_\d{6})?\.txt$/i;
const HEAD_BYTES = 4096;

export function listCombatLogFiles(directories) {
  const files = [];
  for (const directory of directories) {
    let entries = [];
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !LOG_NAME.test(entry.name)) continue;
      const file = path.join(directory, entry.name);
      try {
        const stat = fs.statSync(file);
        files.push({ path: file, name: entry.name, size: stat.size, mtimeMs: stat.mtimeMs });
      } catch {
        // Deleted between readdir and stat.
      }
    }
  }
  return files.sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));
}

// Hash of the first complete line (the COMBAT_LOG_VERSION header). A file
// replaced at the same path gets a different hash. Null until a whole first
// line has been written.
export function headHash(file) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const buffer = Buffer.alloc(HEAD_BYTES);
    const read = fs.readSync(fd, buffer, 0, HEAD_BYTES, 0);
    const newline = buffer.subarray(0, read).indexOf(10);
    const end = newline >= 0 ? newline : read === HEAD_BYTES ? read : -1;
    if (end < 0) return null;
    return createHash("sha1").update(buffer.subarray(0, end)).digest("hex").slice(0, 20);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// The header of a log, for doctor: version and advanced flag.
export function readLogHeader(file) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const buffer = Buffer.alloc(HEAD_BYTES);
    const read = fs.readSync(fd, buffer, 0, HEAD_BYTES, 0);
    const text = buffer.subarray(0, read).toString("utf8");
    const match = /COMBAT_LOG_VERSION,(\d+)(?:,ADVANCED_LOG_ENABLED,(\d))?(?:,BUILD_VERSION,([^,\r\n]+))?/.exec(text);
    if (!match) return null;
    return { version: Number(match[1]), advanced: match[2] === "1", build: match[3] || null };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// Deletes fully read, closed logs older than `days` (only when
// combat.pruneProcessedLogs is on). Never the newest log.
export function pruneProcessedLogs(files, fileStates, { days, now = Date.now(), log = () => {} }) {
  const newest = files[files.length - 1]?.path;
  const removed = [];
  for (const file of files) {
    if (file.path === newest) continue;
    const entry = fileStates[file.path];
    if (!entry?.done || entry.offset < file.size || entry.size !== file.size) continue;
    if (now - file.mtimeMs < days * 86_400_000) continue;
    try {
      fs.rmSync(file.path);
      removed.push(file.name);
      entry.deleted = true;
      log(`Combat log ${file.name} deleted: fully read and older than ${days} days (combat.pruneProcessedLogs).`);
    } catch (error) {
      log(`Could not delete combat log ${file.name}: ${error.code || error.message}`);
    }
  }
  return removed;
}
