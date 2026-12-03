// Replication settings. The service is OFF unless a user explicitly enables
// it with `gw archive enable` (persisted in <data>/archive-settings.json) or
// sets `archive.enabled: true` in the bridge config file. The persisted
// setting wins so the CLI and the background agent always agree, whatever
// working directory each was started from.
import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "./fsutil.js";
import { guardDataRoot } from "../dataRootGuard.js";

export const ARCHIVE_DEFAULTS = Object.freeze({
  reserveBytes: 2 * 1024 * 1024 * 1024,
  minPollSeconds: 60,
  maxBatchesPerPass: 32,
  foregroundMaxBatches: 256,
  startDelaySeconds: 30,
  pauseWhileWowRunning: true,
});

export function archiveSettingsPath(config) {
  if (config?.archive?.settingsPath) return config.archive.settingsPath;
  return config?.dataDirectory ? path.join(config.dataDirectory, "archive-settings.json") : null;
}

function readSaved(config) {
  const file = archiveSettingsPath(config);
  if (!file) return {};
  try {
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    return saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
  } catch { return {}; }
}

export function defaultArchiveRoot(config, env = process.env) {
  if (env.GUILDWEAVER_DATA_ROOT) return path.resolve(env.GUILDWEAVER_DATA_ROOT, "archive");
  if (config?.dataDirectory) return path.join(config.dataDirectory, "archive");
  return null;
}

export function readArchiveSettings(config, { env = process.env } = {}) {
  const base = config?.archive || {};
  const saved = readSaved(config);
  const enabled = typeof saved.enabled === "boolean" ? saved.enabled : base.enabled === true;
  const configured = typeof saved.root === "string" && saved.root ? saved.root : base.root || defaultArchiveRoot(config, env);
  return {
    enabled,
    root: configured ? guardDataRoot(path.resolve(configured)) : null,
    reserveBytes: base.reserveBytes ?? ARCHIVE_DEFAULTS.reserveBytes,
    minPollSeconds: base.minPollSeconds ?? ARCHIVE_DEFAULTS.minPollSeconds,
    maxBatchesPerPass: base.maxBatchesPerPass ?? ARCHIVE_DEFAULTS.maxBatchesPerPass,
    foregroundMaxBatches: base.foregroundMaxBatches ?? ARCHIVE_DEFAULTS.foregroundMaxBatches,
    startDelaySeconds: base.startDelaySeconds ?? ARCHIVE_DEFAULTS.startDelaySeconds,
    pauseWhileWowRunning: base.pauseWhileWowRunning ?? ARCHIVE_DEFAULTS.pauseWhileWowRunning,
  };
}

export function writeArchiveSettings(config, patch) {
  const file = archiveSettingsPath(config);
  if (!file) throw new Error("Cannot persist archive settings without a data directory");
  const next = { ...readSaved(config), ...patch, updatedAt: new Date().toISOString() };
  writeFileAtomic(file, Buffer.from(JSON.stringify(next, null, 2)));
  return next;
}

// Validates the `archive` block of guildweaver-bridge.json (config.js).
export function parseArchiveConfig(raw = {}, dataDirectory) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new Error("archive must be an object");
  const number = (key, min) => {
    if (raw[key] === undefined) return undefined;
    const value = Number(raw[key]);
    if (!Number.isFinite(value) || value < min) throw new Error("archive." + key + " must be at least " + min);
    return value;
  };
  return {
    enabled: raw.enabled === true,
    root: raw.root ? path.resolve(String(raw.root)) : null,
    reserveBytes: number("reserveBytes", 0),
    minPollSeconds: number("minPollSeconds", 15),
    maxBatchesPerPass: number("maxBatchesPerPass", 1),
    foregroundMaxBatches: number("foregroundMaxBatches", 1),
    startDelaySeconds: number("startDelaySeconds", 0),
    pauseWhileWowRunning: raw.pauseWhileWowRunning === undefined ? undefined : raw.pauseWhileWowRunning !== false,
    settingsPath: dataDirectory ? path.join(dataDirectory, "archive-settings.json") : null,
  };
}
