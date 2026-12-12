// Combat log ingestion settings (`combat` in the optional bridge config).
// Everything has a safe default: reading and local storage are on, uploads
// follow `combat.upload`, and WoW's own log files are never deleted unless
// `combat.pruneProcessedLogs` is set.
import path from "node:path";

const MiB = 1024 * 1024;

export const COMBAT_DEFAULTS = Object.freeze({
  enabled: true,
  upload: true,
  pollIntervalMs: 5_000,
  maxBytesPerPass: 8 * MiB,
  maxPassMs: 750,
  backfillDays: 14,
  maxLocalBytes: 512 * MiB,
  maxAgeDays: 90,
  pruneProcessedLogs: false,
  pruneProcessedLogsDays: 30,
  // A log nobody has written to for this long is treated as closed.
  idleCloseMs: 10 * 60_000,
  maxBatchesPerPass: 1,
  manualMaxBatches: 20,
  dailyCap: 500,
  logsDirectory: null,
});

function positiveNumber(value, fallback, minimum = 0) {
  const number = Number(value);
  return Number.isFinite(number) && number >= minimum ? number : fallback;
}

export function parseCombatConfig(raw = {}, dataDirectory = null) {
  const value = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const settings = {
    enabled: value.enabled !== false,
    upload: value.upload !== false,
    pollIntervalMs: positiveNumber(value.pollIntervalMs, COMBAT_DEFAULTS.pollIntervalMs, 1000),
    maxBytesPerPass: positiveNumber(value.maxBytesPerPass, COMBAT_DEFAULTS.maxBytesPerPass, 64 * 1024),
    maxPassMs: positiveNumber(value.maxPassMs, COMBAT_DEFAULTS.maxPassMs, 50),
    backfillDays: positiveNumber(value.backfillDays, COMBAT_DEFAULTS.backfillDays, 0),
    maxLocalBytes: positiveNumber(value.maxLocalBytes, COMBAT_DEFAULTS.maxLocalBytes, 1024 * 1024),
    maxAgeDays: positiveNumber(value.maxAgeDays, COMBAT_DEFAULTS.maxAgeDays, 1),
    pruneProcessedLogs: value.pruneProcessedLogs === true,
    pruneProcessedLogsDays: positiveNumber(value.pruneProcessedLogsDays, COMBAT_DEFAULTS.pruneProcessedLogsDays, 1),
    idleCloseMs: positiveNumber(value.idleCloseMs, COMBAT_DEFAULTS.idleCloseMs, 10_000),
    maxBatchesPerPass: Math.floor(positiveNumber(value.maxBatchesPerPass, COMBAT_DEFAULTS.maxBatchesPerPass, 1)),
    manualMaxBatches: Math.floor(positiveNumber(value.manualMaxBatches, COMBAT_DEFAULTS.manualMaxBatches, 1)),
    // The contract's cap is 500 per character per day; a config may only lower it.
    dailyCap: Math.min(COMBAT_DEFAULTS.dailyCap, Math.floor(positiveNumber(value.dailyCap, COMBAT_DEFAULTS.dailyCap, 0))),
    logsDirectory: typeof value.logsDirectory === "string" && value.logsDirectory ? path.resolve(value.logsDirectory) : null,
    directory: typeof value.directory === "string" && value.directory
      ? path.resolve(value.directory)
      : dataDirectory ? path.join(dataDirectory, "combat") : null,
  };
  return settings;
}

// Settings for a config object that may predate `combat` (tests, old callers).
export function combatSettings(config) {
  if (config?.combat && typeof config.combat === "object" && "maxBytesPerPass" in config.combat && config.combat.directory) return config.combat;
  const directory = config?.combat?.directory
    || (config?.dataDirectory ? path.join(config.dataDirectory, "combat") : null)
    || (config?.statePath ? path.join(path.dirname(config.statePath), "combat") : null);
  return parseCombatConfig({ ...(config?.combat || {}), directory }, config?.dataDirectory || null);
}
