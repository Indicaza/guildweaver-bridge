// Local encounter store: gzip NDJSON under <dataRoot>/combat/encounters.
//
// Files come in generations: `enc-<gen>-<YYYYMMDD>.summaries.ndjson.gz` and
// the matching `.events.ndjson.gz` (the player-centric event streams). Each
// write appends one gzip member per file and fsyncs it. The combat state
// records how many bytes of the current generation are committed; bytes past
// that (a crash before the state was written) are cut off on the next open,
// and the reader re-derives the same encounters from the log.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const NAME = /^enc-(\d{6})-(\d{8})\.(summaries|events)\.ndjson\.gz$/;
const MAX_ROLL_BYTES = 8 * 1024 * 1024;

export function emptyStoreState() {
  return { gen: 0, day: null, committed: { summaries: 0, events: 0 } };
}

function dayOf(ms) {
  return new Date(ms).toISOString().slice(0, 10).replace(/-/g, "");
}

export function storeDirectory(settings) {
  return path.join(settings.directory, "encounters");
}

export function fileName(gen, day, type) {
  return `enc-${String(gen).padStart(6, "0")}-${day}.${type}.ndjson.gz`;
}

export function listStoreFiles(settings) {
  const directory = storeDirectory(settings);
  let names = [];
  try {
    names = fs.readdirSync(directory);
  } catch {
    return [];
  }
  const files = [];
  for (const name of names) {
    const match = NAME.exec(name);
    if (!match) continue;
    try {
      const stat = fs.statSync(path.join(directory, name));
      files.push({ name, gen: Number(match[1]), day: match[2], type: match[3], size: stat.size, mtimeMs: stat.mtimeMs });
    } catch {}
  }
  return files.sort((a, b) => a.gen - b.gen || a.type.localeCompare(b.type));
}

function appendDurable(file, bytes) {
  const fd = fs.openSync(file, "a", 0o600);
  try {
    fs.writeSync(fd, bytes);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

// Brings the files back to what the state says is committed. Returns the
// (possibly updated) store state.
export function repairStore(settings, storeState) {
  const state = storeState && typeof storeState === "object" ? { ...emptyStoreState(), ...storeState, committed: { ...emptyStoreState().committed, ...(storeState.committed || {}) } } : emptyStoreState();
  const directory = storeDirectory(settings);
  for (const file of listStoreFiles(settings)) {
    // A generation the state never committed: written just before a crash.
    if (file.gen > state.gen) fs.rmSync(path.join(directory, file.name), { force: true });
  }
  if (!state.day) return state;
  let rolled = false;
  for (const type of ["summaries", "events"]) {
    const file = path.join(directory, fileName(state.gen, state.day, type));
    let size = 0;
    try {
      size = fs.statSync(file).size;
    } catch {
      size = 0;
    }
    if (size > state.committed[type]) fs.truncateSync(file, state.committed[type]);
    else if (size < state.committed[type]) rolled = true;
  }
  // A current file shorter than committed was changed by someone else:
  // start a new generation instead of appending to it.
  if (rolled) return { gen: state.gen + 1, day: null, committed: { summaries: 0, events: 0 } };
  return state;
}

// Appends records ({summary line object, events line object}) durably.
// Returns the new store state; the caller persists it.
export function appendRecords(settings, storeState, records, now = Date.now()) {
  if (!records.length) return storeState;
  const directory = storeDirectory(settings);
  fs.mkdirSync(directory, { recursive: true });
  const day = dayOf(now);
  const rollBytes = Math.min(MAX_ROLL_BYTES, Math.max(64 * 1024, Math.floor(settings.maxLocalBytes / 16)));
  let state = { ...storeState, committed: { ...storeState.committed } };
  if (!state.day || state.day !== day || state.committed.events >= rollBytes || state.committed.summaries >= rollBytes) {
    state = { gen: state.day ? state.gen + 1 : Math.max(state.gen, 1), day, committed: { summaries: 0, events: 0 } };
  }
  const summaries = zlib.gzipSync(records.map((record) => JSON.stringify(record.summary)).join("\n") + "\n");
  const events = zlib.gzipSync(records.map((record) => JSON.stringify(record.events)).join("\n") + "\n");
  appendDurable(path.join(directory, fileName(state.gen, state.day, "summaries")), summaries);
  appendDurable(path.join(directory, fileName(state.gen, state.day, "events")), events);
  state.committed.summaries += summaries.length;
  state.committed.events += events.length;
  return state;
}

export function currentSummariesFile(storeState) {
  return storeState?.day ? fileName(storeState.gen, storeState.day, "summaries") : null;
}

// Reads one store file into objects. A torn tail is ignored.
export function readStoreFile(settings, name) {
  let bytes;
  try {
    bytes = fs.readFileSync(path.join(storeDirectory(settings), name));
  } catch {
    return [];
  }
  let text = "";
  try {
    text = zlib.gunzipSync(bytes, { finishFlush: zlib.constants.Z_SYNC_FLUSH }).toString("utf8");
  } catch {
    return [];
  }
  const out = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    try {
      out.push(JSON.parse(line));
    } catch {}
  }
  return out;
}

// Stored summary records, newest generation first, one per encounter key
// (the most complete read wins; superseded keys are hidden).
export function readSummaries(settings, { limit = Infinity, filter = null } = {}) {
  const files = listStoreFiles(settings).filter((file) => file.type === "summaries").reverse();
  const byKey = new Map();
  const superseded = new Set();
  for (const file of files) {
    for (const record of readStoreFile(settings, file.name).reverse()) {
      if (record.supersedes) superseded.add(record.supersedes);
      const key = record.key;
      if (!key || superseded.has(key)) continue;
      const known = byKey.get(key);
      const lines = record.summary?.completeness?.linesParsed ?? 0;
      if (!known || lines > (known.summary?.completeness?.linesParsed ?? 0)) byKey.set(key, { ...record, storeFile: file.name });
    }
    if (byKey.size >= limit * 2 && limit !== Infinity) break;
  }
  let records = [...byKey.values()].filter((record) => !superseded.has(record.key));
  if (filter) records = records.filter(filter);
  records.sort((a, b) => String(b.summary?.startedAt).localeCompare(String(a.summary?.startedAt)));
  return records.slice(0, limit);
}

export function readEvents(settings, key) {
  const files = listStoreFiles(settings).filter((file) => file.type === "events").reverse();
  for (const file of files) {
    const found = readStoreFile(settings, file.name).reverse().find((record) => record.key === key);
    if (found) return found;
  }
  return null;
}

export function storeBytes(settings) {
  return listStoreFiles(settings).reduce((sum, file) => sum + file.size, 0);
}

// Deletes whole generations, oldest first, past the age cap and until the
// store fits the byte cap. The current generation is kept.
export function pruneStore(settings, storeState, { now = Date.now() } = {}) {
  const directory = storeDirectory(settings);
  const files = listStoreFiles(settings);
  const generations = new Map();
  for (const file of files) {
    const entry = generations.get(file.gen) || { gen: file.gen, files: [], size: 0, mtimeMs: 0 };
    entry.files.push(file);
    entry.size += file.size;
    entry.mtimeMs = Math.max(entry.mtimeMs, file.mtimeMs);
    generations.set(file.gen, entry);
  }
  let total = files.reduce((sum, file) => sum + file.size, 0);
  const removed = [];
  for (const generation of [...generations.values()].sort((a, b) => a.gen - b.gen)) {
    if (generation.gen === storeState?.gen && storeState?.day) continue;
    const tooOld = now - generation.mtimeMs > settings.maxAgeDays * 86_400_000;
    if (!tooOld && total <= settings.maxLocalBytes) continue;
    for (const file of generation.files) fs.rmSync(path.join(directory, file.name), { force: true });
    total -= generation.size;
    removed.push(...generation.files.map((file) => file.name));
  }
  return { removed, bytes: total };
}
