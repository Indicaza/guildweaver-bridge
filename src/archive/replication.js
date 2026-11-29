// Edge replication (gw-archive/2): heartbeat, lease, bounded download,
// verify, persist durably, THEN acknowledge. One download at a time.
//
// Ordering guarantees per batch:
//   1. download to tmp/ under a hard byte limit, fsync
//   2. decodeBatch against the leased {batchId, sha256, recordCount}
//   3. assertContinuity with the partition's last verified batch
//      (gaps are filled in sequence order from /manifest, never skipped)
//   4. atomic rename into place, fsync directory, durable manifest append
//   5. pending ack recorded in state/sync.json (atomic replace)
//   6. POST /acks; the pending entry is dropped only on a receipt or rejection
// A restart at any point either finds the batch in the manifest (re-ack from
// disk, no download) or starts over from a clean tmp/.
import fs from "node:fs";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { readCredentials } from "../pairing.js";
import { isWowRunning as defaultIsWowRunning } from "../wowProcess.js";
import { ArchiveProtocolError, LIMITS, PROTOCOL, assertContinuity, decodeBatch } from "./protocol.js";
import { createReplicaClient, ReplicaError } from "./client.js";
import { freeBytes } from "./fsutil.js";
import { readArchiveSettings } from "./settings.js";
import { listLegacyImports } from "./legacyImport.js";
import { ArchiveStoreError, heldByLegacy, openStore } from "./store.js";

let packageVersion = null;
export function bridgeVersion() {
  if (packageVersion) return packageVersion;
  try { packageVersion = JSON.parse(fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version || "unknown"; }
  catch { packageVersion = "unknown"; }
  return packageVersion;
}

const errorRecord = (error, now) => ({ code: error?.code || "error", message: String(error?.message || error).slice(0, 500), at: new Date(now()).toISOString() });

export function backoffMs(failures, random = Math.random, retryAfter = null) {
  const base = Math.min(2 ** Math.max(0, failures), 3600) * 1000 * (0.5 + random());
  return Math.ceil(Math.max(base, retryAfter ?? 0));
}

function diskMessage(free, reserve, root) {
  const gib = (bytes) => (bytes / 1024 ** 3).toFixed(2) + " GiB";
  return "Archive paused: " + gib(free) + " free on the drive holding " + root + ", below the " + gib(reserve) +
    " reserve. Free disk space, move archive.root to a larger drive, or lower archive.reserveBytes.";
}

// One bounded replication pass. Never throws for server or disk conditions;
// they are reported in the result and persisted in state/sync.json.
export async function runReplicationPass({
  config, fetchImpl = fetch, statfs, now = Date.now, random = Math.random, signal, progress = () => {},
  maxBatches, background = false, isWowRunning = defaultIsWowRunning, version = bridgeVersion(), settings = readArchiveSettings(config),
} = {}) {
  if (!settings.enabled) return { status: "disabled" };
  if (!settings.root) return { status: "error", error: { code: "no_root", message: "Set archive.root in the bridge config." } };
  const credentials = readCredentials(config.credentialsPath);
  if (!credentials?.deviceToken) return { status: "error", error: { code: "not_paired", message: "Pair this computer first (gw pair)." } };

  const store = openStore(settings.root, { now });
  store.init({ website: config.holdfastUrl });
  const release = store.lock();
  if (!release) return { status: "busy", message: "Another archive operation is running on this root." };
  const report = { status: "ok", downloaded: 0, reacked: 0, duplicates: 0, gapFilled: 0, heldByLegacy: 0, acked: 0, rejected: [], skipped: [], errors: [], diskFull: false, pausedForWow: false, more: false, pollAfterSeconds: null, retryInMs: null };
  let state;
  try {
    store.cleanTmp();
    state = store.readState();
    if (state.halted && background) {
      if (state.halted.code === "protocol_unsupported" && state.halted.bridgeVersion !== version) state.halted = null;
      else return { status: "halted", halted: state.halted };
    }
    if (background && state.nextAttemptAt && Date.parse(state.nextAttemptAt) > now()) {
      return { status: "backoff", retryInMs: Date.parse(state.nextAttemptAt) - now() };
    }
    state.halted = null;
    const client = createReplicaClient({ config, credentials, fetchImpl, signal, now });
    const limit = maxBatches ?? (background ? settings.maxBatchesPerPass : settings.foregroundMaxBatches);
    const free = () => freeBytes(settings.root, statfs);
    const save = () => store.writeState(state);

    try {
      const beat = await client.heartbeat({ protocol: PROTOCOL, bridgeVersion: version, freeBytes: free(), archiveBytes: state.archiveBytes });
      store.bindReplica(beat.replicaId);
      state.replicaId = beat.replicaId;
      state.lastHeartbeatAt = new Date(now()).toISOString();
      report.pollAfterSeconds = beat.pollAfterSeconds;
      progress({ stage: "replica", replicaId: beat.replicaId });
      await flushAcks(client, state, report, save, progress);

      const lastError = { value: null };
      if (background && settings.pauseWhileWowRunning && isWowRunning()) {
        report.pausedForWow = true;
      } else {
        let processed = 0;
        while (processed < limit) {
          signal?.throwIfAborted();
          if (free() - LIMITS.maxBatchCompressedBytes < settings.reserveBytes) {
            report.diskFull = true;
            lastError.value = { code: "disk_full", message: diskMessage(free(), settings.reserveBytes, settings.root), at: new Date(now()).toISOString() };
            progress({ stage: "disk", message: lastError.value.message });
            break;
          }
          const { leases, invalid, pollAfterSeconds } = await client.leases(Math.min(LIMITS.maxLeasesPerRequest, limit - processed));
          report.pollAfterSeconds = pollAfterSeconds;
          if (invalid) report.errors.push({ code: "invalid_lease", message: invalid + " malformed lease(s) ignored" });
          if (!leases.length) break;
          progress({ stage: "leases", count: leases.length });
          leases.sort((a, b) => (a.dataset + a.partition.source + a.partition.market).localeCompare(b.dataset + b.partition.source + b.partition.market) || a.sequence - b.sequence);
          let progressed = false;
          for (const lease of leases) {
            signal?.throwIfAborted();
            if (background && settings.pauseWhileWowRunning && isWowRunning()) { report.pausedForWow = true; break; }
            if (free() - lease.bytes < settings.reserveBytes) {
              report.diskFull = true;
              lastError.value = { code: "disk_full", message: diskMessage(free(), settings.reserveBytes, settings.root), at: new Date(now()).toISOString() };
              break;
            }
            try {
              await processLease({ client, store, state, lease, report, save, progress, settings, free });
              progressed = true;
            } catch (error) {
              if (error instanceof ReplicaError && error.kind !== "request" && error.code !== "checksum_mismatch") throw error;
              if (signal?.aborted) throw error;
              const record = errorRecord(error, now);
              report.skipped.push({ batchId: lease.batchId, ...record });
              lastError.value = record;
              progress({ stage: "skipped", batchId: lease.batchId, message: record.message });
            }
            processed++;
            await yieldToEventLoop();
          }
          await flushAcks(client, state, report, save, progress);
          if (report.diskFull || report.pausedForWow || !progressed) break;
          if (processed >= limit) report.more = true;
        }
      }
      state.failures = 0;
      state.nextAttemptAt = null;
      state.lastSyncAt = new Date(now()).toISOString();
      state.lastError = lastError.value;
      if (lastError.value) report.errors.push(lastError.value);
    } catch (error) {
      if (signal?.aborted && !(error instanceof ReplicaError)) {
        report.status = "aborted";
        return report;
      }
      const record = errorRecord(error, now);
      state.lastError = record;
      report.errors.push(record);
      if (error instanceof ReplicaError && (error.kind === "fatal" || error.kind === "disable")) {
        state.halted = { ...record, bridgeVersion: version };
        report.status = "halted";
        report.halted = state.halted;
      } else if (error instanceof ArchiveStoreError && error.code === "root_mismatch") {
        state.halted = { ...record, bridgeVersion: version };
        report.status = "halted";
        report.halted = state.halted;
      } else {
        state.failures = (state.failures || 0) + 1;
        const wait = backoffMs(state.failures, random, error?.retryAfterMs ?? null);
        state.nextAttemptAt = new Date(now() + wait).toISOString();
        report.status = "retry";
        report.retryInMs = wait;
      }
      progress({ stage: "sync-error", message: record.message });
    }
    return report;
  } finally {
    try { if (state) store.writeState(state); } finally { release(); }
  }
}

async function flushAcks(client, state, report, save, progress) {
  while (state.pendingAcks.length) {
    const chunk = state.pendingAcks.slice(0, LIMITS.maxAcksPerRequest);
    const { receipts, rejected } = await client.acks(chunk.map(({ batchId, leaseId, sha256, recordCount }) => ({ batchId, leaseId, sha256, recordCount })));
    const done = new Set();
    for (const receipt of receipts) {
      if (!chunk.some((entry) => entry.batchId === receipt.batchId)) continue;
      done.add(receipt.batchId);
      state.receipts = (state.receipts || 0) + 1;
      state.lastReceiptId = typeof receipt.receiptId === "string" ? receipt.receiptId.slice(0, 128) : state.lastReceiptId;
      report.acked++;
    }
    for (const entry of rejected) {
      if (!chunk.some((pending) => pending.batchId === entry.batchId) || done.has(entry.batchId)) continue;
      done.add(entry.batchId);
      report.rejected.push({ batchId: entry.batchId, error: String(entry.error ?? "rejected").slice(0, 64) });
    }
    state.pendingAcks = state.pendingAcks.filter((entry) => !done.has(entry.batchId));
    save();
    progress({ stage: "acked", count: done.size, pending: state.pendingAcks.length });
    if (!done.size) break; // server ignored every entry; keep them for the next pass
  }
}

function queueAck(state, lease, header, save) {
  const ack = { batchId: header.batchId, leaseId: lease?.leaseId ?? null, sha256: header.sha256, recordCount: header.recordCount };
  const existing = state.pendingAcks.findIndex((entry) => entry.batchId === header.batchId);
  if (existing >= 0) state.pendingAcks[existing] = ack;
  else state.pendingAcks.push(ack);
  save();
}

// Only a completed, attested legacy import lets a batch be recorded without
// downloading it.
function hasAttestedImport(store) {
  return listLegacyImports(store.root).some((entry) => entry.attested);
}

function sameIdentity(a, b) {
  return a.batchId === b.batchId && a.sha256 === b.sha256 && a.recordCount === b.recordCount;
}

async function processLease({ client, store, state, lease, report, save, progress, settings, free }) {
  const partition = { market: lease.partition.market, source: lease.partition.source };
  const last = store.lastVerified(lease.dataset, partition);
  const lastSequence = last?.sequence ?? 0;

  if (lease.sequence <= lastSequence) {
    // Already stored (duplicate lease, or restart after persist before ack).
    const stored = lease.sequence === lastSequence ? last : await store.headerAt(lease.dataset, partition, lease.sequence);
    if (!stored || !sameIdentity(stored, lease)) {
      throw new ArchiveStoreError("partition_conflict", "Server batch " + lease.batchId + " conflicts with the locally verified sequence " + lease.sequence + "; not acknowledged. Run gw archive verify.");
    }
    if (heldByLegacy(stored)) {
      // Held through the legacy import; the website already has its receipt.
      report.duplicates++;
      return;
    }
    try { store.readStoredBatch(stored); } catch {
      // Local file damaged: fetch a fresh copy, verify it, replace the file.
      await downloadVerified({ client, store, expected: lease, progress, free, settings, onVerified: (temporary) => store.repair(temporary, stored) });
    }
    queueAck(state, lease, stored, save);
    report.duplicates++;
    progress({ stage: "duplicate", batchId: lease.batchId });
    return;
  }

  let previous = last;
  if (lease.sequence > lastSequence + 1) {
    progress({ stage: "gap", from: lastSequence + 1, to: lease.sequence - 1 });
    let after = lastSequence;
    while (after < lease.sequence - 1) {
      const page = await client.manifest({ dataset: lease.dataset, market: partition.market, source: partition.source, afterSequence: after });
      const headers = page.batches.filter((header) => header.sequence > after).sort((a, b) => a.sequence - b.sequence);
      if (!headers.length || headers[0].sequence !== after + 1) {
        throw new ReplicaError("sequence_gap", "Website manifest does not list batch " + (after + 1) + " of " + lease.dataset + "/" + partition.source + "/" + partition.market + "; waiting.");
      }
      for (const header of headers) {
        if (header.sequence >= lease.sequence) {
          if (header.sequence === lease.sequence && !sameIdentity(header, lease)) throw new ReplicaError("sequence_gap", "Website manifest disagrees with lease " + lease.batchId);
          break;
        }
        if (header.sequence !== after + 1 || (previous && header.prevBatchId !== previous.batchId)) throw new ReplicaError("sequence_gap", "Website manifest is not contiguous");
        if (header.receipt?.kind === "attested" && hasAttestedImport(store)) {
          // The website holds an attested receipt for this replica: every record
          // is in the verified legacy import. Record it in sequence; no download.
          previous = store.recordHeldByLegacy(header, lease.dataset, partition);
          report.heldByLegacy++;
          progress({ stage: "held_by_legacy", batchId: header.batchId, sequence: header.sequence });
          after = header.sequence;
          continue;
        }
        const expected = { ...header, dataset: lease.dataset, partition, bytes: header.bytes ?? LIMITS.maxBatchCompressedBytes };
        previous = await fetchAndPersist({ client, store, state, lease: null, expected, previous, report, save, progress, settings, free });
        report.gapFilled++;
        after = header.sequence;
      }
      if (after < lease.sequence - 1 && !page.next) {
        throw new ReplicaError("sequence_gap", "Website manifest ended before sequence " + (lease.sequence - 1));
      }
    }
  }
  await fetchAndPersist({ client, store, state, lease, expected: lease, previous, report, save, progress, settings, free });
  report.downloaded++;
}

async function downloadVerified({ client, store, expected, progress, free, settings, onVerified }) {
  if (free() - (expected.bytes ?? LIMITS.maxBatchCompressedBytes) < settings.reserveBytes) {
    throw new ReplicaError("disk_full", "Not enough free disk space to download " + expected.batchId);
  }
  const temporary = store.tmpPath(expected.batchId);
  try {
    progress({ stage: "download", batchId: expected.batchId, sequence: expected.sequence });
    await client.download(expected.batchId, temporary, { maxBytes: LIMITS.maxBatchCompressedBytes, sha256: expected.sha256 });
    const bytes = fs.readFileSync(temporary);
    const batch = decodeBatch(bytes, { batchId: expected.batchId, sha256: expected.sha256, recordCount: expected.recordCount });
    if (batch.dataset !== expected.dataset || batch.partition.market !== expected.partition.market || batch.partition.source !== expected.partition.source ||
        batch.sequence !== expected.sequence || batch.prevBatchId !== expected.prevBatchId) {
      throw new ReplicaError("checksum_mismatch", "Archive batch " + expected.batchId + " does not match its lease");
    }
    return onVerified(temporary, batch, bytes);
  } catch (error) {
    if (error instanceof ArchiveProtocolError) throw new ReplicaError(error.code, "Archive batch " + expected.batchId + " rejected: " + error.message);
    throw error;
  } finally { fs.rmSync(temporary, { force: true }); }
}

async function fetchAndPersist({ client, store, state, lease, expected, previous, report, save, progress, settings, free }) {
  return downloadVerified({ client, store, expected, progress, free, settings, onVerified: (temporary, batch, bytes) => {
    assertContinuity(previous, batch);
    const header = store.persist(temporary, batch, bytes.length);
    state.batches = (state.batches || 0) + 1;
    state.records = (state.records || 0) + batch.recordCount;
    state.archiveBytes = (state.archiveBytes || 0) + bytes.length;
    queueAck(state, lease, header, save);
    progress({ stage: "stored", batchId: header.batchId, sequence: header.sequence, dataset: header.dataset, market: header.partition.market, records: batch.recordCount, bytes: bytes.length, batches: state.batches });
    return header;
  } });
}

// Background scheduler: its own unref'd timer, independent of telemetry,
// wishlist and update timers; never uses the shared telemetry backpressure.
export function createReplicationService({
  config, fetchImpl = fetch, statfs, now = Date.now, random = Math.random, isWowRunning = defaultIsWowRunning,
  setTimer = setTimeout, clearTimer = clearTimeout, log = () => {}, version,
} = {}) {
  let timer = null, controller = null, running = null, active = false, lastResult = null;

  const schedule = (ms) => {
    if (timer) clearTimer(timer);
    timer = setTimer(tick, ms);
    timer?.unref?.();
  };

  async function tick() {
    timer = null;
    if (!active) return;
    const settings = readArchiveSettings(config);
    if (!settings.enabled) { active = false; return; }
    controller = new AbortController();
    let result;
    running = runReplicationPass({ config, fetchImpl, statfs, now, random, isWowRunning, signal: controller.signal, background: true, settings, ...(version ? { version } : {}) })
      .catch((error) => ({ status: "error", errors: [errorRecord(error, now)] }));
    try { result = await running; } finally { running = null; controller = null; }
    lastResult = result;
    if (result.status === "halted") { log("Archive replication stopped: " + (result.halted?.message || "halted")); active = false; return; }
    if (result.errors?.length && result.status !== "aborted") log("Archive replication: " + result.errors.map((entry) => entry.message).join("; "));
    if (!active) return;
    const pollMs = Math.max(settings.minPollSeconds, result.pollAfterSeconds ?? LIMITS.heartbeatSeconds) * 1000;
    const delay = result.retryInMs ?? (result.more ? 1000 : result.pausedForWow ? Math.max(pollMs, LIMITS.heartbeatSeconds * 1000) : pollMs);
    schedule(delay);
  }

  return {
    start({ delayMs } = {}) {
      const settings = readArchiveSettings(config);
      if (!settings.enabled) { active = false; return false; }
      if (active) return true;
      active = true;
      schedule(delayMs ?? settings.startDelaySeconds * 1000);
      return true;
    },
    async stop() {
      active = false;
      if (timer) { clearTimer(timer); timer = null; }
      controller?.abort(new Error("Archive replication stopped"));
      if (running) await running;
    },
    async reload() {
      await this.stop();
      return this.start({ delayMs: 1000 });
    },
    status() {
      return { active, running: Boolean(running), lastStatus: lastResult?.status ?? null,
        lastError: lastResult?.errors?.at(-1)?.message?.slice(0, 300) ?? lastResult?.halted?.message?.slice(0, 300) ?? null };
    },
  };
}
