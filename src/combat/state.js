// <dataRoot>/combat/state.json: per-log read positions, the store's
// committed bytes, and sync bookkeeping. Written atomically.
import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "../archive/fsutil.js";
import { emptyStoreState } from "./store.js";

const STATE_VERSION = 1;

export function emptySyncState() {
  return { pending: [], sent: {}, outbox: null, daily: {}, rejected: {}, pausedUntil: 0 };
}

export function emptyCombatState() {
  return {
    v: STATE_VERSION, initializedAt: null, files: {}, store: emptyStoreState(), sync: emptySyncState(),
    unmatched: [], rollups: [], lastPass: null, lastStorePruneAt: 0,
  };
}

export function combatStatePath(settings) {
  return path.join(settings.directory, "state.json");
}

function object(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

export function readCombatState(settings) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(combatStatePath(settings), "utf8"));
  } catch {
    return emptyCombatState();
  }
  if (parsed?.v !== STATE_VERSION) return emptyCombatState();
  const base = emptyCombatState();
  return {
    ...base,
    ...parsed,
    files: object(parsed.files),
    store: { ...base.store, ...object(parsed.store) },
    sync: { ...base.sync, ...object(parsed.sync), pending: Array.isArray(parsed.sync?.pending) ? parsed.sync.pending : [] },
    unmatched: Array.isArray(parsed.unmatched) ? parsed.unmatched : [],
    rollups: Array.isArray(parsed.rollups) ? parsed.rollups : [],
  };
}

export function writeCombatState(settings, state) {
  writeFileAtomic(combatStatePath(settings), `${JSON.stringify(state)}\n`);
}
