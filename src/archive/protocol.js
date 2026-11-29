// Guildweaver archive protocol, version 2 (gw-archive/2).
//
// SHARED CONTRACT. This file is byte-identical in Indicaza/holdfast
// (backend/src/Archive/protocol.js) and Indicaza/guildweaver-bridge
// (src/archive/protocol.js); both repositories test that its SHA-256 matches
// test/fixtures/archive/protocol.sha256. Change it only in a dedicated
// contract PR to both repositories, never inside a feature worktree.
// docs/ARCHIVE_PROTOCOL.md explains every rule here.
//
// Dependencies: node:crypto and node:zlib only, so the bridge can share it.

import { createHash } from "node:crypto";
import { gunzipSync, gzipSync, constants as zlibConstants } from "node:zlib";

export const PROTOCOL = "gw-archive/2";
export const PROTOCOL_VERSION = 2;

// Datasets. `mutable` records gain revisions; `pruneGated` datasets may be
// pruned from production only once every required replica holds the exact
// current revision of a record.
export const DATASETS = Object.freeze({
  "ah-raw": { mutable: false, pruneGated: true, schemaVersion: 1, period: "hour" },
  "ah-hourly": { mutable: true, pruneGated: true, schemaVersion: 1, period: "hour" },
  "ah-daily": { mutable: true, pruneGated: true, schemaVersion: 1, period: "day" },
  "ah-weekly": { mutable: true, pruneGated: true, schemaVersion: 1, period: "week" },
  "ah-monthly": { mutable: true, pruneGated: true, schemaVersion: 1, period: "month" },
  "ah-current": { mutable: true, pruneGated: false, schemaVersion: 1, period: "day" },
});
export const DATASET_NAMES = Object.freeze(Object.keys(DATASETS));

// Source identity. Never conflated: a partition holds exactly one source.
export const SOURCES = Object.freeze(["official_api", "addon_scan"]);

// Batch kinds. `delta`: records whose revision changed since the partition's
// previous batch. `backfill`: records that existed before the ledger.
// `snapshot`: point-in-time copy of a non-gated projection. Attestations of
// legacy archives are not batches: they are receipts for exact record
// revisions (attestationReceiptId below).
export const BATCH_KINDS = Object.freeze(["delta", "backfill", "snapshot"]);

export const LIMITS = Object.freeze({
  maxRecordsPerBatch: 2000,
  maxBatchUncompressedBytes: 4 * 1024 * 1024,
  maxBatchCompressedBytes: 1536 * 1024,
  maxRecordBytes: 512 * 1024,
  maxKeyLength: 512,
  maxMarketLength: 256,
  maxLeasesPerRequest: 4,
  maxAcksPerRequest: 32,
  maxAttestationRecords: 2000,
  leaseSeconds: 600,
  heartbeatSeconds: 120,
  // A replica that has not polled for this long is offline.
  offlineAfterSeconds: 600,
});

export const ERRORS = Object.freeze({
  invalid_request: 400,
  replica_not_authorized: 403,
  replica_revoked: 403,
  batch_unknown: 404,
  lease_expired: 409,
  lease_not_held: 409,
  sequence_gap: 409,
  checksum_mismatch: 422,
  count_mismatch: 422,
  protocol_unsupported: 426,
  archive_busy: 503,
  archive_unavailable: 503,
});

// Canonical JSON: object keys sorted by UTF-16 code unit order, recursively;
// arrays keep order; no whitespace; `undefined` members omitted; non-finite
// numbers rejected. Every checksum in the protocol is over these bytes.
export function canonicalJson(value) {
  return JSON.stringify(canonicalize(value));
}

function canonicalize(value) {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("Archive values must be finite numbers");
    return value;
  }
  if (Array.isArray(value)) return value.map((entry) => (entry === undefined ? null : canonicalize(entry)));
  if (typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) out[key] = canonicalize(value[key]);
    }
    return out;
  }
  throw new TypeError("Unsupported archive value: " + typeof value);
}

export const sha256Hex = (bytes) => createHash("sha256").update(bytes).digest("hex");

// Record identity inside a dataset and partition. Raw records use the
// production raw id; aggregate records use item_key + period.
export function recordKey(dataset, fields) {
  if (dataset === "ah-raw") return "raw:" + fields.rawId;
  if (dataset === "ah-current") return "cur:" + fields.itemKey;
  return "agg:" + fields.itemKey + "|" + fields.period;
}

export function recordSha256(record) {
  return sha256Hex(canonicalJson({ key: record.key, revision: record.revision, data: record.data }));
}

export const partitionId = ({ dataset, market, source }) => dataset + "/" + source + "/" + market;

// The batch body is everything except batchId and sha256. batchId is derived
// from the body, so equal content always has the same identity and a batch
// can never change under a fixed id.
export function sealBatch(body) {
  const normalized = canonicalize(body);
  const bytes = Buffer.from(JSON.stringify(normalized), "utf8");
  const sha256 = sha256Hex(bytes);
  return { batchId: "b2_" + sha256.slice(0, 40), sha256, bytes, body: normalized };
}

export function encodeBatch(body) {
  const sealed = sealBatch(body);
  const envelope = Buffer.from(canonicalJson({ ...sealed.body, batchId: sealed.batchId, sha256: sealed.sha256 }), "utf8");
  return { ...sealed, gzip: gzipSync(envelope, { level: 6 }) };
}

// Decodes and fully verifies a downloaded batch. Throws ArchiveProtocolError
// with a stable code; never returns a partially verified batch.
export function decodeBatch(gzipBytes, expected = {}) {
  if (!Buffer.isBuffer(gzipBytes) || gzipBytes.length === 0) throw protocolError("invalid_request", "Empty archive batch");
  if (gzipBytes.length > LIMITS.maxBatchCompressedBytes) throw protocolError("invalid_request", "Archive batch exceeds its compressed size limit");
  let text;
  try {
    text = gunzipSync(gzipBytes, { maxOutputLength: LIMITS.maxBatchUncompressedBytes, finishFlush: zlibConstants.Z_SYNC_FLUSH }).toString("utf8");
  } catch { throw protocolError("checksum_mismatch", "Archive batch is truncated, corrupt or too large"); }
  let envelope;
  try { envelope = JSON.parse(text); } catch { throw protocolError("checksum_mismatch", "Archive batch is not valid JSON"); }
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) throw protocolError("invalid_request", "Archive batch is not an object");
  const { batchId, sha256, ...body } = envelope;
  validateBatchBody(body);
  const sealed = sealBatch(body);
  if (sealed.sha256 !== sha256 || sealed.batchId !== batchId) throw protocolError("checksum_mismatch", "Archive batch checksum mismatch");
  if (expected.batchId && expected.batchId !== batchId) throw protocolError("checksum_mismatch", "Archive batch identity mismatch");
  if (expected.sha256 && expected.sha256 !== sha256) throw protocolError("checksum_mismatch", "Archive batch checksum mismatch");
  if (expected.recordCount !== undefined && expected.recordCount !== body.recordCount) throw protocolError("count_mismatch", "Archive batch record count mismatch");
  return { batchId, sha256, ...body };
}

const isInt = (value, min = 0) => Number.isSafeInteger(value) && value >= min;
const isText = (value, max) => typeof value === "string" && value.length > 0 && value.length <= max;
const HEX64 = /^[a-f0-9]{64}$/;
const BATCH_ID = /^b2_[a-f0-9]{40}$/;
export const isBatchId = (value) => typeof value === "string" && BATCH_ID.test(value);

export function validateBatchBody(body) {
  const fail = (why) => { throw protocolError("invalid_request", "Malformed archive batch: " + why); };
  if (body.protocol !== PROTOCOL) throw protocolError("protocol_unsupported", "Unsupported archive protocol");
  const spec = DATASETS[body.dataset];
  if (!spec) fail("dataset");
  if (body.schemaVersion !== spec.schemaVersion) fail("schemaVersion");
  if (!BATCH_KINDS.includes(body.kind)) fail("kind");
  if (!body.partition || !SOURCES.includes(body.partition.source) || !isText(body.partition.market, LIMITS.maxMarketLength)) fail("partition");
  if (!isInt(body.sequence, 1)) fail("sequence");
  if (body.sequence === 1 ? body.prevBatchId !== null : !isBatchId(body.prevBatchId)) fail("prevBatchId");
  if (!isInt(body.seqFrom) || !isInt(body.seqTo) || body.seqTo < body.seqFrom) fail("seq range");
  if (typeof body.createdAt !== "string" || Number.isNaN(Date.parse(body.createdAt))) fail("createdAt");
  if (!Array.isArray(body.records)) fail("records");
  if (body.records.length > LIMITS.maxRecordsPerBatch || body.recordCount !== body.records.length) throw protocolError("count_mismatch", "Archive batch record count mismatch");
  const seen = new Set();
  for (const record of body.records) {
    if (!record || !isText(record.key, LIMITS.maxKeyLength) || !isInt(record.revision, 1) || !HEX64.test(record.recordSha256)) fail("record header");
    if (seen.has(record.key)) fail("duplicate record key");
    seen.add(record.key);
    if (!spec.mutable && record.revision !== 1) fail("immutable record revision");
    if (!record.data || typeof record.data !== "object" || Array.isArray(record.data)) fail("record data");
    if (recordSha256(record) !== record.recordSha256) throw protocolError("checksum_mismatch", "Archive record checksum mismatch: " + record.key);
  }
}

// Record payloads. Aggregate and current records are the production row as
// stored, every column except the ledger's own `archive_*` columns, so the
// archive is the original evidence rather than a reinterpretation. Raw
// records carry one ingested snapshot part exactly as accepted (RAW_FIELDS).
export const PERIOD_COLUMNS = Object.freeze({ "ah-hourly": "hour", "ah-daily": "day", "ah-weekly": "week", "ah-monthly": "month" });
export const RAW_FIELDS = Object.freeze(["rawId", "snapshotId", "marketKey", "sourceType", "sourceId", "coverage", "scopeKey",
  "contributorKey", "observedAt", "receivedAt", "part", "parts", "itemCount", "items"]);

export function recordData(row) {
  const data = {};
  for (const key of Object.keys(row)) if (!key.startsWith("archive_")) data[key] = row[key];
  return data;
}

export function recordFromRow(dataset, row, revision) {
  const data = dataset === "ah-raw" ? row : recordData(row);
  const key = dataset === "ah-raw" ? recordKey(dataset, { rawId: row.rawId })
    : dataset === "ah-current" ? recordKey(dataset, { itemKey: row.item_key })
      : recordKey(dataset, { itemKey: row.item_key, period: row[PERIOD_COLUMNS[dataset]] });
  const record = { key, revision, data };
  return { ...record, recordSha256: recordSha256(record) };
}

export const dataSha256 = (data) => sha256Hex(canonicalJson(data));

// gw-archive/1 (held transfer, `gw archive pull-all`) datasets and the v2
// dataset each one's rows belong to. Legacy pages carry `SELECT *` rows, so
// recordData() of a legacy row equals recordData() of the same unchanged
// production row today.
export const LEGACY_DATASETS = Object.freeze({
  "market-hourly": "ah-hourly",
  "market-daily": "ah-daily",
  "market-weekly": "ah-weekly",
  "market-monthly-all": "ah-monthly",
});

// A legacy attestation: the replica submits (key, dataSha256) for records it
// already holds and has independently verified. Production compares each
// with the record's CURRENT data and receipts the current revision for exact
// matches only; anything else stays an outstanding obligation. The receipt
// id names the exact (replica, dataset, partition, key, revision) set, so a
// repeated attestation yields the same receipt.
export function attestationReceiptId({ replicaId, dataset, partition, records }) {
  const sorted = records.map(({ key, revision }) => ({ key, revision }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return "a2_" + sha256Hex(canonicalJson({ protocol: PROTOCOL, replicaId, dataset, partition, records: sorted })).slice(0, 40);
}

// Verifies that `next` directly follows `previous` in one partition.
export function assertContinuity(previous, next) {
  if (!previous) {
    if (next.sequence !== 1 || next.prevBatchId !== null) throw protocolError("sequence_gap", "Archive partition must start at sequence 1");
    return;
  }
  if (partitionId({ dataset: previous.dataset, ...previous.partition }) !== partitionId({ dataset: next.dataset, ...next.partition })) {
    throw protocolError("sequence_gap", "Archive batch belongs to another partition");
  }
  if (next.sequence !== previous.sequence + 1 || next.prevBatchId !== previous.batchId || next.seqFrom <= previous.seqTo) {
    throw protocolError("sequence_gap", "Archive batch does not follow the previous batch");
  }
}

export class ArchiveProtocolError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
    this.status = ERRORS[code] ?? 400;
  }
}

export const protocolError = (code, message) => new ArchiveProtocolError(code, message);
