// HTTP client for gw-archive/2 under {holdfastUrl}/api/bridge/archive/v2.
// Validates every response shape and classifies failures:
//   fatal   — 401/403 (device or replica permission revoked): stop, do not retry
//   disable — 426 protocol_unsupported: stop until the bridge is updated
//   transient — 408/429/5xx, timeouts, network errors: back off with jitter
//   request — anything else: the single operation failed
import fs from "node:fs";
import { DATASETS, LIMITS, SOURCES, isBatchId } from "./protocol.js";

const MAX_JSON_BYTES = 1024 * 1024;
const HEX64 = /^[a-f0-9]{64}$/;
const TRANSIENT = new Set([408, 425, 429, 500, 502, 503, 504]);
const FATAL_CODES = new Set(["replica_not_authorized", "replica_revoked", "invalid_device_token", "device_revoked"]);

export class ReplicaError extends Error {
  constructor(code, message, { status = null, kind = "request", retryAfterMs = null } = {}) {
    super(message);
    this.code = code;
    this.status = status;
    this.kind = kind;
    this.retryAfterMs = retryAfterMs;
  }
}

function retryAfterMs(response, data, now) {
  const values = [];
  if (Number.isFinite(data?.retryAfterSeconds) && data.retryAfterSeconds >= 0) values.push(data.retryAfterSeconds * 1000);
  const raw = response?.headers?.get?.("Retry-After");
  if (raw && /^\d+(\.\d+)?$/.test(raw)) values.push(Number(raw) * 1000);
  else if (raw && Number.isFinite(Date.parse(raw))) values.push(Math.max(0, Date.parse(raw) - now()));
  return values.length ? Math.min(Math.max(...values), 24 * 3600_000) : null;
}

async function readLimited(response, maxBytes) {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) { await reader.cancel().catch(() => {}); throw new ReplicaError("response_too_large", "Archive response exceeded its size limit"); }
      chunks.push(Buffer.from(value));
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks);
}

function classify(response, data, route, now) {
  const code = typeof data?.error === "string" ? data.error.slice(0, 64) : "http_" + response.status;
  const retry = retryAfterMs(response, data, now);
  if (response.status === 426 || code === "protocol_unsupported") {
    return new ReplicaError("protocol_unsupported", "The website requires a newer archive protocol. Run gw update bridge; replication is paused until then.", { status: response.status, kind: "disable" });
  }
  if (response.status === 401 || FATAL_CODES.has(code) || (response.status === 403 && route !== "batches")) {
    const message = code === "replica_revoked" ? "This device's research archive permission was revoked."
      : response.status === 401 ? "The website no longer accepts this device's credentials. Pair this computer again."
        : "This device is not authorized as an archive replica.";
    return new ReplicaError(code, message + " Ask a site administrator to grant research-device permission, then run gw archive enable.", { status: response.status, kind: "fatal" });
  }
  if (TRANSIENT.has(response.status)) {
    return new ReplicaError(code, "Archive server busy or unavailable (HTTP " + response.status + ")", { status: response.status, kind: "transient", retryAfterMs: retry });
  }
  if (response.status === 404 && route === "heartbeat") {
    return new ReplicaError("archive_v2_unavailable", "The website does not offer gw-archive/2 replication yet; retrying later.", { status: 404, kind: "request", retryAfterMs: retry });
  }
  return new ReplicaError(code, "Archive " + route + " request failed (HTTP " + response.status + (data?.error ? ", " + code : "") + ")", { status: response.status, kind: "request", retryAfterMs: retry });
}

const text = (value, max) => typeof value === "string" && value.length > 0 && value.length <= max;
const int = (value, min = 0) => Number.isSafeInteger(value) && value >= min;
const seconds = (value, fallback, max = 86_400) => (Number.isFinite(value) && value >= 0 ? Math.min(value, max) : fallback);

export function validLease(lease) {
  return Boolean(lease && typeof lease === "object" && text(lease.leaseId, 128) && isBatchId(lease.batchId) && HEX64.test(lease.sha256) &&
    int(lease.recordCount) && lease.recordCount <= LIMITS.maxRecordsPerBatch && int(lease.bytes, 1) && lease.bytes <= LIMITS.maxBatchCompressedBytes &&
    DATASETS[lease.dataset] && lease.partition && SOURCES.includes(lease.partition.source) && text(lease.partition.market, LIMITS.maxMarketLength) &&
    int(lease.sequence, 1) && (lease.sequence === 1 ? lease.prevBatchId === null : isBatchId(lease.prevBatchId)));
}

// `receipt` (optional): what this replica already holds, per the website.
const validReceipt = (receipt) => receipt === undefined || receipt === null ||
  (typeof receipt === "object" && ["ack", "attested"].includes(receipt.kind) && typeof receipt.receiptId === "string" && receipt.receiptId.length <= 64);

export function validRemoteHeader(header) {
  return Boolean(header && typeof header === "object" && isBatchId(header.batchId) && HEX64.test(header.sha256) && int(header.recordCount) &&
    int(header.sequence, 1) && (header.sequence === 1 ? header.prevBatchId === null : isBatchId(header.prevBatchId)) && validReceipt(header.receipt));
}

export function createReplicaClient({ config, credentials, fetchImpl = fetch, signal, now = Date.now, timeoutMs = 20_000, downloadTimeoutMs = 120_000 }) {
  const base = config.holdfastUrl + "/api/bridge/archive/v2/";

  async function call(route, { method = "GET", path = route, body, query, accept = "application/json", timeout = timeoutMs } = {}) {
    signal?.throwIfAborted();
    const headers = { Authorization: "Bearer " + credentials.deviceToken, Accept: accept };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const url = base + path + (query ? "?" + new URLSearchParams(query).toString() : "");
    const timer = AbortSignal.timeout(timeout);
    try {
      return await fetchImpl(url, {
        method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }), redirect: "error",
        signal: signal ? AbortSignal.any([signal, timer]) : timer,
      });
    } catch (error) {
      if (signal?.aborted) throw signal.reason ?? error;
      throw new ReplicaError(timer.aborted ? "timeout" : "network_error", "Archive server unreachable (" + (timer.aborted ? "timed out" : error.message) + ")", { kind: "transient" });
    }
  }

  async function json(route, options = {}) {
    const response = await call(route, options);
    let bytes;
    try { bytes = await readLimited(response, MAX_JSON_BYTES); } catch (error) {
      if (signal?.aborted) throw signal.reason ?? error;
      if (error instanceof ReplicaError) throw error;
      throw new ReplicaError("network_error", "Archive response interrupted (" + error.message + ")", { kind: "transient" });
    }
    let data = null;
    try { data = bytes.length ? JSON.parse(bytes.toString("utf8")) : null; } catch {}
    if (!response.ok) throw classify(response, data, route, now);
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new ReplicaError("invalid_response", "Archive " + route + " returned an invalid response", { kind: "transient" });
    return data;
  }

  return {
    async heartbeat(body) {
      const data = await json("heartbeat", { method: "POST", body });
      if (!text(data.replicaId, 128)) throw new ReplicaError("invalid_response", "Archive heartbeat returned no replica id", { kind: "transient" });
      return { replicaId: data.replicaId, serverTime: data.serverTime ?? null, pollAfterSeconds: seconds(data.pollAfterSeconds, 60), leaseSeconds: seconds(data.leaseSeconds, LIMITS.leaseSeconds) };
    },
    async leases(max) {
      const data = await json("leases", { method: "POST", body: { max } });
      if (!Array.isArray(data.leases) || data.leases.length > LIMITS.maxLeasesPerRequest) throw new ReplicaError("invalid_response", "Archive leases response is malformed", { kind: "transient" });
      const leases = [], invalid = [];
      for (const lease of data.leases) (validLease(lease) ? leases : invalid).push(lease);
      return { leases, invalid: invalid.length, pollAfterSeconds: seconds(data.pollAfterSeconds, 60) };
    },
    // Streams GET /batches/:batchId into `file` (already-created tmp path)
    // with a hard byte limit; fsyncs before returning.
    async download(batchId, file, { maxBytes = LIMITS.maxBatchCompressedBytes, sha256 } = {}) {
      const response = await call("batches", { path: "batches/" + encodeURIComponent(batchId), accept: "application/gzip", timeout: downloadTimeoutMs });
      if (!response.ok) {
        let data = null;
        try { data = JSON.parse((await readLimited(response, 64 * 1024)).toString("utf8")); } catch {}
        throw classify(response, data, "batches", now);
      }
      const headerId = response.headers.get("X-Archive-Batch-Id");
      const headerSha = response.headers.get("X-Archive-Sha256");
      if ((headerId && headerId !== batchId) || (headerSha && sha256 && headerSha !== sha256)) {
        await response.body?.cancel().catch(() => {});
        throw new ReplicaError("checksum_mismatch", "Archive server sent a different batch than leased");
      }
      const declared = Number(response.headers.get("Content-Length"));
      if (Number.isFinite(declared) && declared > maxBytes) {
        await response.body?.cancel().catch(() => {});
        throw new ReplicaError("batch_too_large", "Archive batch exceeds the protocol size limit");
      }
      const fd = fs.openSync(file, "wx", 0o600);
      let total = 0;
      try {
        if (response.body) {
          const reader = response.body.getReader();
          try {
            for (;;) {
              let chunk;
              try { chunk = await reader.read(); } catch (error) {
                if (signal?.aborted) throw signal.reason ?? error;
                throw new ReplicaError("network_error", "Archive download interrupted (" + error.message + ")", { kind: "transient" });
              }
              if (chunk.done) break;
              total += chunk.value.byteLength;
              if (total > maxBytes) {
                await reader.cancel().catch(() => {});
                throw new ReplicaError("batch_too_large", "Archive batch exceeds the protocol size limit");
              }
              fs.writeSync(fd, chunk.value);
            }
          } finally { reader.releaseLock(); }
        }
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      return total;
    },
    async acks(acks) {
      const data = await json("acks", { method: "POST", body: { acks } });
      const receipts = Array.isArray(data.receipts) ? data.receipts.filter((entry) => isBatchId(entry?.batchId) && ["recorded", "duplicate"].includes(entry.status)) : [];
      const rejected = Array.isArray(data.rejected) ? data.rejected.filter((entry) => isBatchId(entry?.batchId)) : [];
      return { receipts, rejected };
    },
    async attest(body) {
      const data = await json("attestations", { method: "POST", body });
      if (!text(data.receiptId, 128) || ![data.matched, data.mismatched, data.unknown].every((value) => int(value))) {
        throw new ReplicaError("invalid_response", "Archive attestation response is malformed", { kind: "transient" });
      }
      return { receiptId: data.receiptId, matched: data.matched, mismatched: data.mismatched, unknown: data.unknown };
    },
    async manifest({ dataset, market, source, afterSequence }) {
      const data = await json("manifest", { query: { dataset, market, source, afterSequence: String(afterSequence) } });
      if (!Array.isArray(data.batches) || data.batches.length > 500 || !data.batches.every(validRemoteHeader)) {
        throw new ReplicaError("manifest_malformed", "Archive manifest response is malformed");
      }
      return { batches: data.batches, next: data.next ?? null };
    },
    status() { return json("status"); },
  };
}
