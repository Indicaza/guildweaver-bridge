// Uploads stored encounter summaries as contract C1 combat_encounter_batch
// records through the existing telemetry transport (same headers,
// Idempotency-Key, receipt check and backpressure).
//
// A batch is formed once and kept in `state.sync.outbox` until the server
// confirms it, so a retry after a failure or restart resends exactly the
// same batch (same batchId, same Idempotency-Key).
import fs from "node:fs";
import { normalizeTelemetryRecord } from "../telemetry.js";
import { TelemetryRejectedError, isIngestionPause, isPermanentRejection, postTelemetry } from "../sync.js";
import { batchId as computeBatchId } from "./summary.js";
import { readStoreFile } from "./store.js";

export const EVENT_TYPE = "combat_encounter_batch";
export const MAX_BATCH = 25;
const MAX_PENDING = 5000;
const MAX_REJECTED = 500;
const UPLOAD_BUDGET_MS = 5_000;
const DEFAULT_PAUSE_SECONDS = 900;

let bridgeVersion = null;
function packageVersion() {
  if (bridgeVersion) return bridgeVersion;
  try {
    bridgeVersion = JSON.parse(fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version || "0.0.0";
  } catch {
    bridgeVersion = "0.0.0";
  }
  return bridgeVersion;
}

function utcDay(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

// Adds a stored, sync-eligible encounter to the queue unless the server
// already has it with at least as many parsed lines.
export function enqueue(syncState, entry) {
  const sent = syncState.sent[entry.key];
  if (sent && sent.lp >= entry.lp) return false;
  const index = syncState.pending.findIndex((pending) => pending.key === entry.key);
  if (index >= 0) {
    if (syncState.pending[index].lp >= entry.lp) return false;
    syncState.pending[index] = entry;
    return true;
  }
  syncState.pending.push(entry);
  if (syncState.pending.length > MAX_PENDING) {
    syncState.pending.sort((a, b) => a.startedAtMs - b.startedAtMs);
    syncState.pending.splice(0, syncState.pending.length - MAX_PENDING);
  }
  return true;
}

function formBatch(syncState, settings, now) {
  const day = utcDay(now);
  const pending = [...syncState.pending].sort((a, b) => a.startedAtMs - b.startedAtMs || a.key.localeCompare(b.key));
  const characters = [...new Set(pending.map((entry) => entry.characterId))];
  for (const characterId of characters) {
    const used = syncState.daily[`${characterId}|${day}`] || 0;
    const room = Math.min(MAX_BATCH, settings.dailyCap - used);
    if (room <= 0) continue;
    const entries = pending.filter((entry) => entry.characterId === characterId).slice(0, room);
    const keys = entries.map((entry) => entry.key);
    return {
      batchId: computeBatchId(characterId, keys),
      characterId,
      entries: entries.map(({ key, file, lp }) => ({ key, file, lp })),
      capturedAt: Math.floor(now / 1000),
    };
  }
  return null;
}

function loadRecords(settings, outbox) {
  const byFile = new Map();
  for (const entry of outbox.entries) {
    if (!byFile.has(entry.file)) byFile.set(entry.file, new Map(readStoreFile(settings, entry.file).filter((record) => record.key).map((record) => [record.key, record])));
  }
  return outbox.entries.map((entry) => byFile.get(entry.file)?.get(entry.key) || null);
}

export function buildRecord(outbox, records, character) {
  const header = records.find((record) => record.header)?.header || {};
  const keys = records.map((record) => record.summary.encounterKey);
  const batchId = computeBatchId(outbox.characterId, keys);
  const payload = {
    batchId,
    log: {
      combatLogVersion: header.version ?? null,
      advanced: Boolean(header.advanced),
      buildVersion: header.build ?? null,
      projectId: header.projectId ?? null,
    },
    encounters: records.map((record) => record.summary),
  };
  const gameBuild = character.gameBuild || {};
  const envelope = {
    schemaVersion: 1,
    eventType: EVENT_TYPE,
    payloadSchemaVersion: 1,
    capturedAt: outbox.capturedAt,
    characterId: outbox.characterId,
    installationId: character.installationId,
    realm: character.realm,
    region: character.region ? String(character.region).toLowerCase() : null,
    locale: character.locale,
    gameBuild: {
      version: header.build || (gameBuild.version != null ? String(gameBuild.version) : null),
      build: gameBuild.build != null ? String(gameBuild.build) : null,
    },
    addon: { name: "guildweaver-bridge", version: packageVersion() },
    payload,
  };
  return normalizeTelemetryRecord(`combat:${outbox.characterId}:${batchId}`, { kind: "event", revision: 1, envelope });
}

function dropFromPending(syncState, keys) {
  const drop = new Set(keys);
  syncState.pending = syncState.pending.filter((entry) => !drop.has(entry.key));
}

export async function uploadPending({ config, settings, state, resolver, persist, fetchImpl, log, now, maxBatches }) {
  const syncState = state.sync;
  const result = { status: "idle", batchesSent: 0, encountersSent: 0, rejected: 0, failed: 0, pending: syncState.pending.length };
  if (!settings.upload) return { ...result, status: "disabled" };
  if (!config.telemetryEndpoint || !config.deviceToken) return { ...result, status: "deferred" };
  if (now() < (syncState.pausedUntil || 0)) return { ...result, status: "paused" };
  const startedAt = now();
  while (result.batchesSent < maxBatches && now() - startedAt < UPLOAD_BUDGET_MS) {
    let outbox = syncState.outbox;
    if (!outbox) {
      outbox = formBatch(syncState, settings, now());
      if (!outbox) break;
      syncState.outbox = outbox;
      persist();
    }
    const records = loadRecords(settings, outbox);
    const missing = outbox.entries.filter((_, index) => !records[index]).map((entry) => entry.key);
    if (missing.length) {
      // Pruned from the local store before it could be sent.
      dropFromPending(syncState, missing);
      syncState.outbox = null;
      persist();
      continue;
    }
    const character = resolver.character(outbox.characterId);
    if (!character || !character.installationId) {
      result.status = "waiting_for_character";
      break;
    }
    let record;
    try {
      record = buildRecord(outbox, records, character);
    } catch (error) {
      log(`Combat batch ${outbox.batchId} cannot be sent: ${error.message}`);
      dropFromPending(syncState, outbox.entries.map((entry) => entry.key));
      syncState.outbox = null;
      persist();
      continue;
    }
    try {
      const receipt = await postTelemetry(config, record, fetchImpl);
      const day = utcDay(now());
      for (const entry of outbox.entries) syncState.sent[entry.key] = { lp: entry.lp, at: now() };
      const dailyKey = `${outbox.characterId}|${day}`;
      syncState.daily[dailyKey] = (syncState.daily[dailyKey] || 0) + outbox.entries.length;
      dropFromPending(syncState, outbox.entries.map((entry) => entry.key));
      syncState.outbox = null;
      persist();
      result.batchesSent += 1;
      result.encountersSent += outbox.entries.length;
      const combat = receipt?.combat?.status ? ` (${receipt.combat.status})` : "";
      log(`Synced combat batch ${record.envelope.payload.batchId}: ${outbox.entries.length} encounter(s)${combat}.`);
    } catch (error) {
      if (String(error?.message || "").includes("invalid_device_token")) throw error;
      result.failed += 1;
      if (isIngestionPause(error, EVENT_TYPE)) {
        const seconds = error.retryAfterSeconds || DEFAULT_PAUSE_SECONDS;
        syncState.pausedUntil = now() + seconds * 1000;
        persist();
        log(`Combat uploads paused by the website for ${seconds}s; encounters stay queued.`);
        result.status = "paused";
        break;
      }
      if (error instanceof TelemetryRejectedError && isPermanentRejection(error.status)) {
        result.rejected += 1;
        syncState.rejected[outbox.batchId] = { status: error.status, error: String(error.detail).slice(0, 200), keys: outbox.entries.length, at: now() };
        const ids = Object.keys(syncState.rejected);
        if (ids.length > MAX_REJECTED) delete syncState.rejected[ids[0]];
        dropFromPending(syncState, outbox.entries.map((entry) => entry.key));
        syncState.outbox = null;
        persist();
        log(`Combat batch ${outbox.batchId} rejected (HTTP ${error.status}): ${error.detail}; not resent.`);
        continue;
      }
      result.status = "transient_failure";
      log(`Combat batch ${outbox.batchId} remains queued: ${error.message}`);
      break;
    }
  }
  if (result.status === "idle" && result.batchesSent) result.status = "sent";
  result.pending = syncState.pending.length;
  return result;
}

// Drops bookkeeping older than the local age cap.
export function pruneSyncState(syncState, { now, maxAgeDays }) {
  const cutoff = now - maxAgeDays * 86_400_000;
  for (const [key, value] of Object.entries(syncState.sent)) if (!(value?.at >= cutoff)) delete syncState.sent[key];
  const today = utcDay(now);
  const yesterday = utcDay(now - 86_400_000);
  for (const key of Object.keys(syncState.daily)) {
    const day = key.slice(key.lastIndexOf("|") + 1);
    if (day !== today && day !== yesterday) delete syncState.daily[key];
  }
}
