// Combat log ingestion: one bounded pass reads new log bytes, stores the
// encounters that finished, then uploads queued summaries.
//
// Order matters for crash safety: encounters are appended to the store and
// fsynced first, and only then does state.json advance the log offsets and
// the store's committed length.
import fs from "node:fs";
import path from "node:path";
import { findCombatLogDirectories } from "../discovery.js";
import { includesEvent, normalizeDomains } from "../domains.js";
import { combatSettings } from "./settings.js";
import { readCombatState, writeCombatState } from "./state.js";
import { appendRecords, currentSummariesFile, pruneStore, readStoreFile, readSummaries, repairStore, storeBytes } from "./store.js";
import { finalizeDraft, forgetLiveSegmenters, ingestLogs, readLines } from "./ingest.js";
import { createIdentityResolver } from "./identity.js";
import { buildSummary, isSyncEligible, encounterKey } from "./summary.js";
import { listCombatLogFiles, pruneProcessedLogs, readLogHeader, headHash } from "./logFiles.js";
import { Segmenter } from "./segmenter.js";
import { EVENT_TYPE, enqueue, pruneSyncState, uploadPending } from "./upload.js";

const STORE_PRUNE_INTERVAL_MS = 60_000;
const MAX_UNMATCHED = 2000;
const MAX_ROLLUPS = 100;
const lastPassAt = new Map();
const resolvers = new Map();

function resolverFor(config) {
  const key = `${config.savedVariablesPath || ""}|${config.wowRoot || ""}`;
  if (!resolvers.has(key)) {
    if (resolvers.size > 16) resolvers.clear();
    resolvers.set(key, createIdentityResolver(config));
  }
  return resolvers.get(key);
}

export function combatDomainEnabled(domains) {
  return includesEvent(domains, EVENT_TYPE);
}

function logDirectories(config, settings) {
  return findCombatLogDirectories(config, settings.logsDirectory);
}

function rollupShortSolo(state, record, logName) {
  const summary = record.summary;
  const id = `${logName}|${record.characterId || "unmatched"}`;
  let rollup = state.rollups.find((entry) => entry.id === id);
  if (!rollup) {
    rollup = { id, log: logName, characterId: record.characterId, count: 0, durationMs: 0, damageDone: 0, deaths: 0, kills: {}, first: summary.startedAt, last: summary.startedAt };
    state.rollups.push(rollup);
    if (state.rollups.length > MAX_ROLLUPS) state.rollups.splice(0, state.rollups.length - MAX_ROLLUPS);
  }
  rollup.count += 1;
  rollup.durationMs += summary.durationMs;
  rollup.damageDone += summary.totals.damageDone;
  rollup.deaths += summary.totals.deaths;
  rollup.last = summary.startedAt;
  for (const enemy of summary.enemies) if (enemy.killed) rollup.kills[enemy.npcId] = (rollup.kills[enemy.npcId] || 0) + enemy.killed;
}

// Stores finalized records and updates queues. Returns counts.
function storeFinalized(settings, state, finalized, logNames, now) {
  const counts = { stored: 0, queued: 0, unmatched: 0, localOnly: 0 };
  if (!finalized.length) return counts;
  state.store = appendRecords(settings, state.store, finalized.map((item) => ({ summary: item.record, events: item.events })), now);
  const file = currentSummariesFile(state.store);
  finalized.forEach((item, index) => {
    counts.stored += 1;
    const { record } = item;
    if (item.eligible) {
      if (enqueue(state.sync, { key: record.key, characterId: record.characterId, file, startedAtMs: record.keyMaterial.startedAtMs, kind: record.summary.kind, lp: record.summary.completeness.linesParsed })) counts.queued += 1;
    } else if (!item.character) {
      counts.unmatched += 1;
      if (item.unmatchedOwner) {
        state.unmatched.push({ key: record.key, file, owner: item.unmatchedOwner, startedAtMs: record.keyMaterial.startedAtMs });
        if (state.unmatched.length > MAX_UNMATCHED) state.unmatched.splice(0, state.unmatched.length - MAX_UNMATCHED);
      }
    } else {
      counts.localOnly += 1;
      if (record.summary.kind === "solo") rollupShortSolo(state, record, logNames[index]);
    }
  });
  return counts;
}

// Encounters stored before their character was in SavedVariables (a new
// character's SavedVariables are written at logout or /reload).
function remapUnmatched(settings, state, resolver, now) {
  if (!state.unmatched.length) return [];
  const signature = resolver.signature();
  if (state.unmatchedSignature === signature) return [];
  state.unmatchedSignature = signature;
  const remapped = [];
  const remaining = [];
  const files = new Map();
  for (const entry of state.unmatched) {
    const match = resolver.resolve(entry.owner);
    if (!match.character) { remaining.push(entry); continue; }
    if (!files.has(entry.file)) files.set(entry.file, readStoreFile(settings, entry.file));
    const old = files.get(entry.file).find((record) => record.key === entry.key);
    if (!old) continue;
    const character = match.character;
    const startedAtMs = old.keyMaterial.startedAtMs;
    const dungeonRunId = resolver.dungeonRunId(character.characterId, startedAtMs, now);
    const summary = {
      ...old.summary,
      encounterKey: encounterKey(character.characterId, startedAtMs, old.keyMaterial.digest),
      dungeonRunId,
      player: { ...old.summary.player, level: character.level ?? null, classId: character.classId ?? old.summary.player.classId },
      completeness: { ...old.summary.completeness, playerIdentified: true },
    };
    if (dungeonRunId && (summary.kind === "solo" || summary.kind === "unknown") && summary.party.size >= 2) summary.kind = "dungeon_trash";
    const eligible = isSyncEligible(summary);
    const { owner: _owner, ...rest } = old;
    const record = { ...rest, key: summary.encounterKey, characterId: character.characterId, sync: eligible ? "pending" : "local_only", supersedes: entry.key, storedAt: new Date(now).toISOString(), summary };
    remapped.push({ record, events: { v: 1, key: record.key, aliasOf: entry.key }, character, eligible, unmatchedOwner: null });
  }
  state.unmatched = remaining;
  return remapped;
}

// One bounded combat pass. Never throws for log or store problems: they are
// logged and the pass reports them.
export async function runCombatPass(config, {
  fetchImpl = fetch, log = console.log, now = Date.now, domains = [], manual = false, force = false, upload = true,
} = {}) {
  const settings = combatSettings(config);
  if (!settings.enabled || !settings.directory) return { status: "disabled" };
  const normalized = normalizeDomains(domains);
  if (!combatDomainEnabled(normalized)) return { status: "skipped" };
  const passKey = settings.directory;
  const startedAt = now();
  if (!manual && !force && startedAt - (lastPassAt.get(passKey) || 0) < settings.pollIntervalMs) return { status: "not_due" };
  lastPassAt.set(passKey, startedAt);

  const state = readCombatState(settings);
  const persist = () => writeCombatState(settings, state);
  const result = { status: "ok", files: 0, bytesRead: 0, linesParsed: 0, linesUnparsed: 0, encountersStored: 0, queued: 0, unmatched: 0, upload: null };
  try {
    state.store = repairStore(settings, state.store);
    if (!state.initializedAt) state.initializedAt = new Date(startedAt).toISOString();
    const files = listCombatLogFiles(logDirectories(config, settings));
    const { drafts, stats } = ingestLogs({ settings, state, files, now: startedAt, log });
    Object.assign(result, { files: stats.files, bytesRead: stats.bytesRead, linesParsed: stats.linesParsed, linesUnparsed: stats.linesUnparsed });
    const resolver = resolverFor(config);
    const finalized = drafts.map((item) => finalizeDraft(item, resolver, { now: startedAt }));
    const logNames = drafts.map((item) => item.logName);
    const remapped = remapUnmatched(settings, state, resolver, startedAt);
    const counts = storeFinalized(settings, state, [...finalized, ...remapped], [...logNames, ...remapped.map(() => null)], startedAt);
    result.encountersStored = counts.stored;
    result.queued = counts.queued;
    result.unmatched = counts.unmatched;
    if (counts.stored) log(`Combat log: stored ${counts.stored} encounter(s), ${counts.queued} queued for upload${counts.unmatched ? `, ${counts.unmatched} not matched to a Guildweaver character (kept locally)` : ""}.`);
    if (settings.pruneProcessedLogs) pruneProcessedLogs(files, state.files, { days: settings.pruneProcessedLogsDays, now: startedAt, log });
    pruneSyncState(state.sync, { now: startedAt, maxAgeDays: settings.maxAgeDays });
    state.lastPass = { at: new Date(startedAt).toISOString(), ...stats, encountersStored: counts.stored };
    persist();
    if (manual || startedAt - (state.lastStorePruneAt || 0) >= STORE_PRUNE_INTERVAL_MS) {
      const pruned = pruneStore(settings, state.store, { now: startedAt });
      if (pruned.removed.length) log(`Combat store pruned ${pruned.removed.length} file(s) to stay within limits.`);
      state.lastStorePruneAt = startedAt;
      persist();
    }
  } catch (error) {
    // Offsets did not advance past anything unstored; rebuild from disk.
    forgetLiveSegmenters(settings.directory);
    log(`Combat log pass failed: ${error.message}`);
    return { ...result, status: "failed", error: error.message };
  }

  if (upload) {
    try {
      result.upload = await uploadPending({
        config, settings, state, resolver: resolverFor(config), persist, fetchImpl, log, now,
        maxBatches: manual ? settings.manualMaxBatches : settings.maxBatchesPerPass,
      });
    } catch (error) {
      if (String(error?.message || "").includes("invalid_device_token")) throw error;
      log(`Combat upload failed: ${error.message}`);
      result.upload = { status: "failed" };
    }
  }
  return result;
}

// Re-reads one whole log file from the start with a fresh context. Encounters
// are stored again (the most complete read of a key wins) and re-queued when
// they hold more lines than what was sent. Read positions are not touched.
export function reparseLogFile(config, file, { log = console.log, now = Date.now } = {}) {
  const settings = combatSettings(config);
  if (!settings.directory) throw new Error("No combat data directory");
  const resolved = path.resolve(file);
  const stat = fs.statSync(resolved);
  if (!/^WoWCombatLog.*\.txt$/i.test(path.basename(resolved))) throw new Error("Not a WoWCombatLog file");
  const state = readCombatState(settings);
  state.store = repairStore(settings, state.store);
  const segmenter = new Segmenter({ fileName: path.basename(resolved) });
  readLines(resolved, segmenter, { maxBytes: stat.size, closed: true, size: stat.size });
  segmenter.finishAtEof();
  const resolver = resolverFor(config);
  const drafts = segmenter.takeFinished().map((draft) => ({ draft, logName: path.basename(resolved) }));
  const finalized = drafts.map((item) => finalizeDraft(item, resolver, { now: now() }));
  const counts = storeFinalized(settings, state, finalized, drafts.map((item) => item.logName), now());
  writeCombatState(settings, state);
  log(`Reparsed ${path.basename(resolved)}: ${counts.stored} encounter(s), ${counts.queued} queued.`);
  return { file: path.basename(resolved), encounters: counts.stored, queued: counts.queued, unmatched: counts.unmatched, linesParsed: segmenter.ctx.lines.parsed, linesUnparsed: segmenter.ctx.lines.unparsed };
}

export function combatStatus(config) {
  const settings = combatSettings(config);
  const state = settings.directory ? readCombatState(settings) : null;
  let files = [];
  try { files = listCombatLogFiles(logDirectories(config, settings)); } catch {}
  const tracked = state ? Object.values(state.files) : [];
  const lines = tracked.reduce((sum, entry) => ({ parsed: sum.parsed + (entry.lines?.parsed || 0), unparsed: sum.unparsed + (entry.lines?.unparsed || 0) }), { parsed: 0, unparsed: 0 });
  const newest = files[files.length - 1];
  const header = newest ? readLogHeader(newest.path) : null;
  return {
    enabled: settings.enabled,
    upload: settings.upload,
    logsFound: files.length,
    logBytes: files.reduce((sum, file) => sum + file.size, 0),
    bytesRead: files.reduce((sum, file) => sum + Math.min(file.size, state?.files[file.path]?.position ?? state?.files[file.path]?.offset ?? 0), 0),
    newestLogAt: newest ? new Date(newest.mtimeMs).toISOString() : null,
    advanced: header ? header.advanced : null,
    combatLogVersion: header ? header.version : null,
    linesParsed: lines.parsed,
    linesUnparsed: lines.unparsed,
    storeBytes: settings.directory ? storeBytes(settings) : 0,
    pendingUpload: state?.sync.pending.length || 0,
    sent: state ? Object.keys(state.sync.sent).length : 0,
    unmatched: state?.unmatched.length || 0,
    pausedUntil: state?.sync.pausedUntil > Date.now() ? new Date(state.sync.pausedUntil).toISOString() : null,
    rollups: state?.rollups.slice(-5).map(({ log: logName, count, durationMs, damageDone }) => ({ log: logName, count, durationMs, damageDone })) || [],
    lastPass: state?.lastPass || null,
  };
}

export function listEncounters(config, { limit = 20 } = {}) {
  return readSummaries(combatSettings(config), { limit });
}

export function findEncounter(config, key) {
  return readSummaries(combatSettings(config), { filter: (record) => record.key === key || record.key.startsWith(key) })[0] || null;
}

// Checks for `gw doctor`. No paths, names or identifiers.
export function combatDiagnostics(config) {
  const settings = combatSettings(config);
  if (!settings.enabled) return [{ name: "Combat logging", status: "info", detail: "Combat log reading is turned off (combat.enabled)" }];
  let files = [];
  try { files = listCombatLogFiles(logDirectories(config, settings)); } catch {}
  if (!files.length) {
    return [{ name: "Combat logging", status: "warn", detail: "No combat log found; type /combatlog in WoW or turn on combat logging in Guildweaver" }];
  }
  const newest = files[files.length - 1];
  const header = readLogHeader(newest.path);
  const checks = [];
  const ageHours = Math.round((Date.now() - newest.mtimeMs) / 3_600_000);
  checks.push({ name: "Combat logging", status: "pass", detail: `${files.length} log file(s); newest written ${ageHours < 1 ? "within the hour" : ageHours + "h ago"}` });
  if (!header) checks.push({ name: "Advanced combat logging", status: "warn", detail: "Newest log has no readable header yet" });
  else if (!header.advanced) checks.push({ name: "Advanced combat logging", status: "warn", detail: "Off; turn on Advanced Combat Logging (Guildweaver or System > Network) for health, power and position data" });
  else checks.push({ name: "Advanced combat logging", status: "pass", detail: `On (log version ${header.version})` });
  try {
    const status = combatStatus(config);
    checks.push({ name: "Combat encounters", status: status.linesParsed && status.linesUnparsed / (status.linesParsed + status.linesUnparsed) > 0.05 ? "warn" : "info",
      detail: `${status.pendingUpload} queued for upload; ${status.unmatched} not matched to a character; ${status.linesUnparsed} unreadable line(s)` });
  } catch {}
  return checks;
}

export { headHash };
