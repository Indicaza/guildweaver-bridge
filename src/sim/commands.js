// `gw sim install|status|remove` and the watch-loop service.
import { ENGINE_MANIFEST, engineAsset } from "./engineManifest.js";
import { engineStatus, installEngine, removeEngine } from "./engineInstall.js";
import { createSimJobPoller } from "./jobPoller.js";
import { createSimRunner } from "./runner.js";
import { simSettings } from "./settings.js";

function formatBytes(bytes) {
  return bytes >= 1024 * 1024 ? (bytes / 1024 / 1024).toFixed(1) + " MB" : Math.ceil(bytes / 1024) + " KB";
}

export function simStatusReport(config, { verify = false } = {}) {
  const settings = simSettings(config);
  const status = engineStatus(settings, { verify });
  return {
    enabled: settings.enabled,
    autoInstall: settings.autoInstall,
    runWhileWowRunning: settings.runWhileWowRunning,
    engine: status.id,
    version: status.version,
    apiVersion: status.apiVersion,
    installed: status.installed,
    path: status.installed ? status.binaryPath : null,
    installedAt: status.receipt?.installedAt ?? null,
    hashOk: verify ? Boolean(status.hashOk) : undefined,
    problem: status.installed ? null : status.problem ?? null,
    attribution: ENGINE_MANIFEST.attribution,
  };
}

export async function runSimCommand(config, args, { json = false, fetchImpl = fetch, out = console.log } = {}) {
  const [action = "status", ...rest] = args;
  const settings = simSettings(config);
  if (action === "status") {
    const report = simStatusReport(config, { verify: rest.includes("--verify") });
    if (json) out(JSON.stringify(report, null, 2));
    else {
      out("Simulation engine: " + report.engine + " " + report.version + " (api " + report.apiVersion + ")");
      out("Installed: " + (report.installed ? "yes" : "no" + (report.problem ? " (" + report.problem + ")" : "")));
      if (report.path) out("Path: " + report.path);
      if (report.hashOk !== undefined) out("Binary hash: " + (report.hashOk ? "matches install receipt" : "DOES NOT MATCH install receipt"));
      out("Simulation jobs: " + (!report.enabled ? "disabled (sim.enabled = false)" : report.installed ? "enabled" : "inert until `gw sim install`"));
      out(report.attribution);
    }
    return report;
  }
  if (action === "install") {
    const asset = engineAsset();
    if (!json) out("Installing " + ENGINE_MANIFEST.id + " " + ENGINE_MANIFEST.version + " from " + asset.url + "\nPinned SHA-256 " + asset.sha256);
    let lastStage = null;
    const result = await installEngine(settings, {
      fetchImpl,
      progress: (event) => {
        if (json || event.stage === lastStage) return;
        lastStage = event.stage;
        if (event.stage === "downloading" && event.total) out("Downloading " + formatBytes(event.total) + "…");
        else if (event.stage === "verifying") out("Verifying SHA-256 before extracting…");
      },
    });
    const report = { status: result.status, engine: result.id, version: result.version, path: result.binaryPath };
    if (json) out(JSON.stringify(report, null, 2));
    else out(result.status === "current" ? "Already installed and verified: " + result.binaryPath : "Installed " + result.binaryPath + "\n" + ENGINE_MANIFEST.attribution);
    return report;
  }
  if (action === "remove") {
    const result = removeEngine(settings);
    if (json) out(JSON.stringify(result, null, 2));
    else out(result.removed ? "Simulation engine removed." : "No simulation engine was installed.");
    return result;
  }
  throw new Error("Use gw sim [status [--verify]|install|remove]");
}

// Starts the background job poller when simulation is enabled. Cheap when the
// engine is not installed: one receipt read per poll, no network.
export function startSimService(config, { getRuntimeConfig, fetchImpl, backpressureRemainingMs, isWowRunning, log = console.log }) {
  const settings = simSettings(config);
  if (!settings.enabled) return null;
  let runner = null, runnerPath = null;
  const ensureRunner = () => {
    const status = engineStatus(settings);
    if (!status.installed) { runner = null; runnerPath = null; return false; }
    if (!runner || runnerPath !== status.binaryPath) {
      runner = createSimRunner({ engine: { command: status.binaryPath }, tmpRoot: settings.tmpRoot });
      runnerPath = status.binaryPath;
    }
    return true;
  };
  if (settings.autoInstall && !engineStatus(settings).installed) {
    installEngine(settings, { fetchImpl: fetch })
      .then(() => log("Simulation engine installed (sim.autoInstall)."))
      .catch((error) => log("Simulation engine install failed: " + error.message));
  }
  const poller = createSimJobPoller({
    getConfig: () => ({ ...getRuntimeConfig(), sim: settings }),
    getRunner: () => runner,
    isEngineInstalled: ensureRunner,
    isWowRunning,
    fetchImpl,
    backpressureRemainingMs,
    log,
  });
  poller.start();
  return poller;
}
