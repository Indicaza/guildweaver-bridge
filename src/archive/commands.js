// `gw archive status | sync | verify | enable | disable | import` for the
// gw-archive/2 edge replica. v1 commands (pull, pull-all, verify --dir,
// verify-all) stay in src/archive.js.
import fs from "node:fs";
import path from "node:path";
import { requestAgent } from "../agent.js";
import { readCredentials } from "../pairing.js";
import { archiveHttp } from "../archiveTransport.js";
import { createReplicaClient } from "./client.js";
import { freeBytes } from "./fsutil.js";
import { importLegacyArchive, listLegacyImports, verifyLegacyImports } from "./legacyImport.js";
import { runReplicationPass } from "./replication.js";
import { readArchiveSettings, writeArchiveSettings } from "./settings.js";
import { openStore, verifyStore } from "./store.js";

export function replicationEnabled(config) {
  try { return readArchiveSettings(config).enabled; } catch { return false; }
}

async function defaultNotifyAgent(config, args) {
  try {
    await requestAgent(config, "archive", args, { timeoutMs: 15_000 });
    return "notified";
  } catch (error) {
    return /not available/.test(error.message) ? "not running" : "unreachable: " + error.message;
  }
}

function onlyConfig(args, usage) {
  for (let i = 0; i < args.length; i += 2) {
    if (args[i] !== "--config" || !args[i + 1]) throw new Error(usage);
  }
}

// Read-only: never creates the archive root.
export function localArchiveStatus(config, { statfs, settings = readArchiveSettings(config) } = {}) {
  const root = settings.root;
  const status = { enabled: settings.enabled, root, rootExists: Boolean(root && fs.existsSync(root)), replicaId: null, lastSyncAt: null, lastHeartbeatAt: null,
    lastError: null, halted: null, pendingAcks: 0, batches: 0, records: 0, archiveBytes: 0, diskFreeBytes: null, reserveBytes: settings.reserveBytes, legacyImports: [] };
  if (root) { try { status.diskFreeBytes = freeBytes(root, statfs); } catch {} }
  if (!status.rootExists) return status;
  const store = openStore(root);
  try {
    const state = fs.existsSync(store.statePath) ? store.readState() : store.emptyState();
    Object.assign(status, { replicaId: state.replicaId ?? store.readReplica()?.replicaId ?? null, lastSyncAt: state.lastSyncAt, lastHeartbeatAt: state.lastHeartbeatAt,
      lastError: state.lastError, halted: state.halted, pendingAcks: state.pendingAcks.length, batches: state.batches, records: state.records, archiveBytes: state.archiveBytes });
  } catch (error) { status.lastError = { code: error.code || "state_unreadable", message: error.message }; }
  status.legacyImports = listLegacyImports(root);
  return status;
}

export async function replicaCommand(config, args, { fetchImpl = fetch, log = console.log, progress = () => {}, signal, now = Date.now, random, statfs, notifyAgent = defaultNotifyAgent, withLegacyStatus = false } = {}) {
  const command = args[0];
  const settings = readArchiveSettings(config);

  if (command === "status") {
    const report = localArchiveStatus(config, { statfs, settings });
    const credentials = readCredentials(config.credentialsPath);
    if (settings.enabled) {
      if (!credentials?.deviceToken) report.server = { error: "Pair this computer first (gw pair)." };
      else {
        try {
          const data = await createReplicaClient({ config, credentials, fetchImpl, signal, now, timeoutMs: 10_000 }).status();
          const outstanding = data.outstandingBatches ?? data.outstanding?.batches ?? data.outstanding ?? null;
          report.server = { reachable: true, outstandingBatches: Number.isFinite(outstanding) ? outstanding : null, detail: data };
        } catch (error) { report.server = { reachable: false, error: error.message, code: error.code ?? null }; }
        if (withLegacyStatus) {
          try {
            const { response, data } = await archiveHttp(config, credentials, "status", { fetchImpl, signal, timeout: 10_000 });
            report.legacyApi = response.ok ? data : { error: "HTTP " + response.status };
          } catch (error) { report.legacyApi = { error: error.message }; }
        }
      }
    }
    if (!settings.enabled) report.hint = "Archive replication is disabled. A research device can opt in with gw archive enable.";
    else if (report.halted) report.hint = report.halted.message;
    else if (report.lastError) report.hint = report.lastError.message;
    log(JSON.stringify(report, null, 2));
    return report;
  }

  if (command === "enable" || command === "disable") {
    const rest = args.slice(1);
    let root;
    for (let i = 0; i < rest.length; i += 2) {
      if (command === "enable" && rest[i] === "--root" && rest[i + 1] && root === undefined) root = path.resolve(rest[i + 1]);
      else if (rest[i] !== "--config" || !rest[i + 1]) throw new Error("Use archive " + command + (command === "enable" ? " [--root DIRECTORY]" : ""));
    }
    const enabled = command === "enable";
    writeArchiveSettings(config, { enabled, ...(root ? { root } : {}) });
    const next = readArchiveSettings(config);
    if (enabled && next.root && fs.existsSync(path.join(next.root, "state", "sync.json"))) {
      // Explicit re-enable clears a halt (revocation, protocol) and any backoff.
      const store = openStore(next.root);
      const state = store.readState();
      store.writeState({ ...state, halted: null, failures: 0, nextAttemptAt: null });
    }
    const agent = await notifyAgent(config, ["reload"]);
    const report = { enabled, root: next.root, paired: Boolean(readCredentials(config.credentialsPath)?.deviceToken), agent,
      message: enabled ? "Archive replication enabled" + (agent === "notified" ? "; the background bridge starts syncing shortly." : "; it starts with the background bridge. Run gw archive sync for a pass now.")
        : "Archive replication disabled; no further archive requests or downloads will be made. Local files are kept." };
    log(JSON.stringify(report, null, 2));
    return report;
  }

  if (command === "sync") {
    onlyConfig(args.slice(1), "Use archive sync");
    if (!settings.enabled) throw new Error("Archive replication is disabled. Run gw archive enable first.");
    const result = await runReplicationPass({ config, fetchImpl, signal, now, random, statfs, progress, settings, background: false });
    const report = { ...result, root: settings.root, complete: result.status === "ok" && !result.diskFull && !result.skipped?.length && !result.rejected?.length };
    progress({ stage: report.complete ? "synced" : "sync-incomplete", ...report });
    log(JSON.stringify(report, null, 2));
    return report;
  }

  if (command === "verify") {
    onlyConfig(args.slice(1), "Use archive verify [--dir DIRECTORY]");
    if (!settings.root || !fs.existsSync(settings.root)) throw new Error("No local archive at " + settings.root + ". Use archive verify --dir DIRECTORY for a v1 export.");
    const report = await verifyStore(settings.root);
    report.legacy = verifyLegacyImports(settings.root);
    // Batches held through the legacy import are only as good as the import.
    if (report.heldByLegacy > 0 && !report.legacy.some((entry) => entry.ok)) {
      report.errors.push(report.heldByLegacy + " batches are recorded as held by a legacy import, but no legacy import verifies");
      report.ok = false;
    }
    report.complete = report.ok && report.legacy.every((entry) => entry.ok);
    log(JSON.stringify(report, null, 2));
    return report;
  }

  if (command === "import") {
    const source = args[1];
    if (!source || source.startsWith("--")) throw new Error("Use archive import FILE.zip|DIRECTORY");
    onlyConfig(args.slice(2), "Use archive import FILE.zip|DIRECTORY");
    const report = await importLegacyArchive({ config, source, fetchImpl, signal, now, progress, settings });
    report.complete = report.attested;
    log(JSON.stringify(report, null, 2));
    return report;
  }
  throw new Error("Unknown archive command");
}
