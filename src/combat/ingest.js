// Resumable, bounded reading of combat log files into encounter drafts, and
// turning drafts into stored records.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Segmenter } from "./segmenter.js";
import { headHash } from "./logFiles.js";
import { buildSummary, isSyncEligible, unmatchedCharacterId } from "./summary.js";
import { EVENT_CODES } from "./encounter.js";

const CHUNK_BYTES = 1024 * 1024;

// Live segmenters survive between passes of one process, so a growing log is
// not re-read from the start of an open fight every poll. They are only a
// cache: after a restart the persisted safe point rebuilds them.
const liveSegmenters = new Map();

export function forgetLiveSegmenters(directory) {
  for (const key of [...liveSegmenters.keys()]) if (key.startsWith(directory + "\0")) liveSegmenters.delete(key);
}

// Reads complete lines from `segmenter.position` up to the byte budget. On a
// closed file, a final line without a newline is read too.
export function readLines(file, segmenter, { maxBytes, deadline = Infinity, closed = false, size }) {
  const start = segmenter.position;
  const limit = Math.min(size, start + maxBytes);
  let fd;
  try {
    fd = fs.openSync(file, "r");
    let position = start;
    while (position < limit && Date.now() < deadline) {
      const length = Math.min(CHUNK_BYTES, limit - position);
      const buffer = Buffer.allocUnsafe(length);
      const read = fs.readSync(fd, buffer, 0, length, position);
      if (!read) break;
      let lineStart = 0;
      let newline;
      while ((newline = buffer.indexOf(10, lineStart)) !== -1 && newline < read) {
        segmenter.processLine(buffer.toString("utf8", lineStart, newline), position + lineStart, position + newline + 1);
        lineStart = newline + 1;
      }
      if (lineStart === 0) {
        if (position + read >= size) break;
        // A "line" longer than a chunk is not a combat log line: skip it.
        segmenter.processLine("", position, position + read);
        lineStart = read;
      }
      position += lineStart;
    }
    // A closed file's torn last line (no newline) is still a line.
    if (closed && limit === size && segmenter.position < size && size - segmenter.position < CHUNK_BYTES) {
      const length = size - segmenter.position;
      const buffer = Buffer.allocUnsafe(length);
      const read = fs.readSync(fd, buffer, 0, length, segmenter.position);
      if (read === length && buffer.indexOf(10) === -1) segmenter.processLine(buffer.toString("utf8", 0, read), segmenter.position, size);
    }
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return segmenter.position - start;
}

function newFileEntry(identity) {
  return { offset: 0, context: null, headHash: identity, size: 0, done: false, skipped: null };
}

// One bounded pass over the log files. Mutates `state.files`; returns the
// drafts of every encounter that finished.
export function ingestLogs({ settings, state, files, now, log }) {
  const drafts = [];
  const stats = { files: files.length, bytesRead: 0, linesParsed: 0, linesUnparsed: 0, filesRead: 0 };
  let budget = settings.maxBytesPerPass;
  const deadline = Date.now() + settings.maxPassMs;
  const newest = files[files.length - 1];
  for (const file of files) {
    let entry = state.files[file.path];
    const liveKey = settings.directory + "\0" + file.path;
    if (entry?.deleted) continue;
    const identity = file.size > 0 ? headHash(file.path) : null;
    if (!entry) {
      if (now - file.mtimeMs > settings.backfillDays * 86_400_000) {
        state.files[file.path] = { ...newFileEntry(identity), offset: file.size, size: file.size, done: true, skipped: "backfill_window" };
        continue;
      }
      entry = state.files[file.path] = newFileEntry(identity);
    } else if ((entry.headHash && identity && identity !== entry.headHash) || file.size < entry.offset) {
      log(`Combat log ${file.name} was ${file.size < entry.offset ? "truncated" : "replaced"}; reading it from the start.`);
      liveSegmenters.delete(liveKey);
      entry = state.files[file.path] = newFileEntry(identity);
    }
    if (!entry.headHash && identity) entry.headHash = identity;
    if (!identity) continue;
    const closed = (newest && newest.path !== file.path && newest.mtimeMs > file.mtimeMs) || now - file.mtimeMs > settings.idleCloseMs;
    if (entry.done && file.size === entry.size) continue;
    if (entry.done) entry.done = false;
    if (budget <= 0 || Date.now() >= deadline) break;

    let live = liveSegmenters.get(liveKey);
    if (!live || live.identity !== entry.headHash || live.segmenter.position < entry.offset) {
      live = { identity: entry.headHash, segmenter: new Segmenter({ context: entry.context, fileName: file.name, position: entry.offset }) };
      liveSegmenters.set(liveKey, live);
    }
    const segmenter = live.segmenter;
    const before = { ...segmenter.ctx.lines };
    const read = readLines(file.path, segmenter, { maxBytes: budget, deadline, closed, size: file.size });
    budget -= read;
    stats.bytesRead += read;
    if (read) stats.filesRead += 1;
    stats.linesParsed += segmenter.ctx.lines.parsed - before.parsed;
    stats.linesUnparsed += segmenter.ctx.lines.unparsed - before.unparsed;
    segmenter.idleCheck(now, file.mtimeMs);
    if (closed && segmenter.position >= file.size) segmenter.finishAtEof();
    for (const draft of segmenter.takeFinished()) drafts.push({ draft, logName: file.name });
    const safe = segmenter.safePoint();
    entry.offset = safe.offset;
    entry.context = safe.context;
    entry.size = file.size;
    entry.position = segmenter.position;
    entry.lines = { ...segmenter.ctx.lines };
    entry.header = segmenter.ctx.header;
    entry.timeBasis = segmenter.ctx.timeBasis;
    if (closed && segmenter.position >= file.size && !segmenter.current) {
      entry.done = true;
      liveSegmenters.delete(liveKey);
    }
  }
  return { drafts, stats };
}

function compactEvents(draft) {
  return draft.events;
}

// Builds the stored record, and its sync fate, for one finished draft.
export function finalizeDraft({ draft, logName }, resolver, { now = Date.now() } = {}) {
  const match = draft.owner ? resolver.resolve(draft.owner) : { status: "unidentified", character: null };
  const character = match.character;
  const characterId = character ? character.characterId : unmatchedCharacterId(draft.owner?.guid);
  const startedAtMs = Math.round(draft.startTs);
  const dungeonRunId = character ? resolver.dungeonRunId(character.characterId, startedAtMs, now) : null;
  const summary = buildSummary(draft, { characterId, character, dungeonRunId });
  const eligible = Boolean(character) && isSyncEligible(summary);
  const sync = !character ? "unmatched" : eligible ? "pending" : "local_only";
  const record = {
    v: 1,
    key: summary.encounterKey,
    characterId: character ? characterId : null,
    storedAt: new Date(now).toISOString(),
    sync,
    log: logName,
    header: draft.header,
    timeBasis: draft.timeBasis,
    keyMaterial: { startedAtMs, digest: draft.digest },
    // The player's own character only, kept so it can be mapped later.
    ...(character ? {} : { owner: draft.owner ? { name: draft.owner.name, guidHash: createHash("sha256").update(String(draft.owner.guid)).digest("hex").slice(0, 16) } : null }),
    summary,
  };
  return {
    record,
    events: { v: 1, key: summary.encounterKey, codes: EVENT_CODES, startedAt: summary.startedAt, events: compactEvents(draft) },
    character,
    eligible,
    unmatchedOwner: character ? null : draft.owner,
  };
}

export function logBaseName(file) {
  return path.basename(file);
}
