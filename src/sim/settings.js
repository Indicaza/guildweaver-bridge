// `sim` section of guildweaver-bridge.json. Simulation is enabled by default
// but inert until the engine is installed with `gw sim install` (or
// `sim.autoInstall: true`).
import path from "node:path";

export const SIM_DEFAULTS = Object.freeze({
  enabled: true,
  autoInstall: false,
  runWhileWowRunning: false,
  pollIntervalMs: 30_000,
});

export const MIN_SIM_POLL_INTERVAL_MS = 15_000;

function bool(value, fallback, name) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "boolean") throw new Error("sim." + name + " must be true or false");
  return value;
}

export function parseSimConfig(raw = {}, dataDirectory) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new Error("sim must be an object");
  const pollIntervalMs = raw.pollIntervalMs === undefined ? SIM_DEFAULTS.pollIntervalMs : Number(raw.pollIntervalMs);
  if (!Number.isFinite(pollIntervalMs) || pollIntervalMs < MIN_SIM_POLL_INTERVAL_MS) {
    throw new Error("sim.pollIntervalMs must be at least " + MIN_SIM_POLL_INTERVAL_MS);
  }
  return {
    enabled: bool(raw.enabled, SIM_DEFAULTS.enabled, "enabled"),
    autoInstall: bool(raw.autoInstall, SIM_DEFAULTS.autoInstall, "autoInstall"),
    runWhileWowRunning: bool(raw.runWhileWowRunning, SIM_DEFAULTS.runWhileWowRunning, "runWhileWowRunning"),
    pollIntervalMs,
    engineRoot: path.join(dataDirectory, "engines"),
    tmpRoot: path.join(dataDirectory, "sim", "tmp"),
  };
}

// Tolerates configs built by hand (tests, older callers) without a sim section.
export function simSettings(config) {
  return config.sim ?? parseSimConfig({}, config.dataDirectory);
}
