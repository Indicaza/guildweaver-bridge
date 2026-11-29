// Local gw-archive/2 replica store. Layout (ARCHIVE_PROTOCOL.md "Bridge"):
//
//   <root>/README.md, replica.json
//   <root>/legacy/<import-id>/
//   <root>/v2/<dataset>/<source>/<market-slug>/<YYYY-MM>/<sequence>-<batchId>.json.gz
//   <root>/v2/<dataset>/<source>/<market-slug>/manifest.jsonl
//   <root>/state/sync.json
//   <root>/tmp/
//
// A batch file is immutable once renamed into place. manifest.jsonl lists,
// in sequence order, one header per verified and durably stored batch; it is
// the store's source of truth for continuity.
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { DATASETS, LIMITS, PROTOCOL, SOURCES, assertContinuity, decodeBatch, isBatchId } from "./protocol.js";
import { acquireFileLock, appendDurable, fsyncDirectory, readBounded, renameDurable, writeFileAtomic } from "./fsutil.js";

export const STATE_VERSION = 1;
const MAX_STATE_BYTES = 4 * 1024 * 1024;
const MAX_MANIFEST_LINE = 16 * 1024;
const HEX64 = /^[a-f0-9]{64}$/;

export class ArchiveStoreError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

// Filesystem-safe and collision-proof (same rule as the v1 transfer plan):
// readable prefix + 16 hex chars of SHA-256 of the exact market key.
export function marketSlug(market) {
  return market.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 60) + "-" + createHash("sha256").update(market).digest("hex").slice(0, 16);
}

const monthOf = (createdAt) => {
  const iso = new Date(createdAt).toISOString().slice(0, 7);
  return /^\d{4}-\d{2}$/.test(iso) ? iso : "0000-00";
};

export const batchFileName = (sequence, batchId) => String(sequence).padStart(9, "0") + "-" + batchId + ".json.gz";

function assertPartition(dataset, partition) {
  if (!DATASETS[dataset] || !partition || !SOURCES.includes(partition.source) ||
      typeof partition.market !== "string" || !partition.market || partition.market.length > LIMITS.maxMarketLength) {
    throw new ArchiveStoreError("invalid_partition", "Invalid archive partition");
  }
}

// A batch this replica holds through its legacy import (the website's
// manifest said so: an `attested` receipt). It has no v2 file; its records
// are in legacy/<import-id>/, verified when imported and by gw archive verify.
const ATTESTED_RECEIPT = /^at_[a-f0-9]{40}$/;
export const heldByLegacy = (header) => header?.heldBy === "legacy";

export function validManifestHeader(header) {
  if (heldByLegacy(header)) {
    return Boolean(isBatchId(header.batchId) && HEX64.test(header.sha256) && Number.isSafeInteger(header.recordCount) && header.recordCount >= 0 &&
      DATASETS[header.dataset] && header.partition && SOURCES.includes(header.partition.source) && typeof header.partition.market === "string" &&
      Number.isSafeInteger(header.sequence) && header.sequence >= 1 && (header.sequence === 1 ? header.prevBatchId === null : isBatchId(header.prevBatchId)) &&
      Number.isSafeInteger(header.seqFrom) && Number.isSafeInteger(header.seqTo) && header.file === undefined && header.bytes === 0 &&
      typeof header.receiptId === "string" && ATTESTED_RECEIPT.test(header.receiptId));
  }
  return Boolean(header && typeof header === "object" && isBatchId(header.batchId) && HEX64.test(header.sha256) &&
    Number.isSafeInteger(header.recordCount) && header.recordCount >= 0 && DATASETS[header.dataset] &&
    header.partition && SOURCES.includes(header.partition.source) && typeof header.partition.market === "string" &&
    Number.isSafeInteger(header.sequence) && header.sequence >= 1 &&
    (header.sequence === 1 ? header.prevBatchId === null : isBatchId(header.prevBatchId)) &&
    Number.isSafeInteger(header.seqFrom) && Number.isSafeInteger(header.seqTo) &&
    typeof header.file === "string" && /^v2\/[a-z-]+\/[a-z_]+\/[A-Za-z0-9_-]+\/\d{4}-\d{2}\/\d{9}-b2_[a-f0-9]{40}\.json\.gz$/.test(header.file) &&
    Number.isSafeInteger(header.bytes) && header.bytes > 0);
}

const README = `# Guildweaver archive replica

This folder is a verified, append-only replica of Guildweaver Auction House
history (protocol ${PROTOCOL}). It is written by the Guildweaver bridge when
archive replication is enabled (\`gw archive enable\`). Do not edit files here;
check integrity with \`gw archive verify\`.

## Layout

- \`replica.json\` — website, replica id, protocol and creation time.
- \`v2/<dataset>/<source>/<market>/<YYYY-MM>/<sequence>-<batchId>.json.gz\` —
  immutable gzip-compressed canonical JSON batches. \`batchId\` and \`sha256\`
  are derived from the batch content, and every record carries its own
  \`recordSha256\`.
- \`v2/<dataset>/<source>/<market>/manifest.jsonl\` — one header per verified
  batch, in sequence order. Batches chain by \`prevBatchId\`.
- \`legacy/<import-id>/\` — imported gw-archive/1 transfers, kept byte-for-byte
  under \`archive/\`, with \`report.json\` (local verification) and
  \`attestation.json\` (website receipts).
- \`state/sync.json\` — replication checkpoints. \`tmp/\` holds partial
  downloads and is never counted.

## Datasets

| Dataset | Contents | Record key |
|---|---|---|
| ah-raw | each accepted Auction House snapshot part, exactly as ingested (items, coverage, provenance) | raw:<rawId> |
| ah-hourly | hourly price/quantity aggregates per item | agg:<item_key>\\|<hour> |
| ah-daily | daily aggregates | agg:<item_key>\\|<day> |
| ah-weekly | weekly aggregates (week = Monday) | agg:<item_key>\\|<week> |
| ah-monthly | monthly aggregates (month = first day) | agg:<item_key>\\|<month> |
| ah-current | current price summaries, sealed as snapshots at most daily | cur:<item_key> |

Sources are kept apart: \`official_api\` (Blizzard API) and \`addon_scan\`
(in-game scans). Prices are integer copper; \`hour\`, \`observedAt\`,
\`first_at\`, \`last_at\` are Unix seconds (hour = floor(seconds / 3600));
\`day\`, \`week\` and \`month\` are ISO dates. Mutable datasets carry a
\`revision\` per record: a later batch may contain a newer revision of the same
key. An observed listing is never a sale.
`;

export function openStore(root, { now = Date.now } = {}) {
  if (!root) throw new ArchiveStoreError("no_root", "Archive root is not configured");
  const join = (...parts) => path.join(root, ...parts);
  const statePath = join("state", "sync.json");
  const tmpDir = join("tmp");
  const lastByPartition = new Map();

  const partitionRel = (dataset, partition) => {
    assertPartition(dataset, partition);
    return ["v2", dataset, partition.source, marketSlug(partition.market)];
  };
  const manifestPath = (dataset, partition) => join(...partitionRel(dataset, partition), "manifest.jsonl");
  const partitionKey = (dataset, partition) => dataset + "/" + partition.source + "/" + partition.market;

  function init({ website }) {
    for (const dir of ["v2", "legacy", "state", "tmp"]) fs.mkdirSync(join(dir), { recursive: true });
    const readme = join("README.md");
    if (!fs.existsSync(readme)) writeFileAtomic(readme, Buffer.from(README));
    const replica = readReplica();
    if (!replica) writeReplica({ website, replicaId: null, protocol: PROTOCOL, created: new Date(now()).toISOString() });
    else if (replica.website !== website) {
      throw new ArchiveStoreError("root_mismatch", "Archive root " + root + " belongs to " + replica.website + "; choose another archive.root for " + website + ".");
    }
  }

  function readReplica() {
    try { return JSON.parse(readBounded(join("replica.json"), 64 * 1024, "replica.json").toString("utf8")); }
    catch (error) { if (error?.code === "ENOENT") return null; throw new ArchiveStoreError("replica_malformed", "replica.json is unreadable: " + error.message); }
  }
  function writeReplica(replica) { writeFileAtomic(join("replica.json"), Buffer.from(JSON.stringify(replica, null, 2))); }

  function bindReplica(replicaId) {
    const replica = readReplica();
    if (replica.replicaId && replica.replicaId !== replicaId) {
      throw new ArchiveStoreError("root_mismatch", "Archive root " + root + " belongs to replica " + replica.replicaId + " but the website identified this device as " + replicaId + ". Use a separate archive.root.");
    }
    if (!replica.replicaId) writeReplica({ ...replica, replicaId });
  }

  function emptyState() {
    return { schemaVersion: STATE_VERSION, replicaId: null, lastHeartbeatAt: null, lastSyncAt: null, lastError: null, halted: null,
      failures: 0, nextAttemptAt: null, pendingAcks: [], batches: 0, records: 0, archiveBytes: 0, receipts: 0, lastReceiptId: null };
  }
  function readState() {
    try {
      const state = JSON.parse(readBounded(statePath, MAX_STATE_BYTES, "sync.json").toString("utf8"));
      if (state?.schemaVersion !== STATE_VERSION || !Array.isArray(state.pendingAcks)) throw new Error("unsupported state");
      return { ...emptyState(), ...state };
    } catch (error) {
      if (error?.code === "ENOENT") return emptyState();
      throw new ArchiveStoreError("state_malformed", "state/sync.json is unreadable (" + error.message + "); move it aside and run gw archive verify.");
    }
  }
  function writeState(state) { writeFileAtomic(statePath, Buffer.from(JSON.stringify(state, null, 2))); }

  function cleanTmp() {
    let names = [];
    try { names = fs.readdirSync(tmpDir); } catch { return 0; }
    for (const name of names) fs.rmSync(path.join(tmpDir, name), { recursive: true, force: true });
    return names.length;
  }
  const tmpPath = (label) => path.join(tmpDir, label + "." + randomBytes(6).toString("hex") + ".part");

  // Last verified header of a partition. Repairs a torn final line (a crash
  // during append); rejects any other malformed line.
  function lastVerified(dataset, partition) {
    const key = partitionKey(dataset, partition);
    if (lastByPartition.has(key)) return lastByPartition.get(key);
    const file = manifestPath(dataset, partition);
    let fd;
    try { fd = fs.openSync(file, "r+"); } catch (error) {
      if (error?.code === "ENOENT") { lastByPartition.set(key, null); return null; }
      throw error;
    }
    let last = null;
    try {
      const size = fs.fstatSync(fd).size;
      const window = Math.min(size, MAX_MANIFEST_LINE * 2);
      const buffer = Buffer.alloc(window);
      fs.readSync(fd, buffer, 0, window, size - window);
      let end = window;
      if (size && buffer[window - 1] !== 0x0a) {
        const cut = buffer.lastIndexOf(0x0a);
        if (cut < 0 && window !== size) throw new ArchiveStoreError("manifest_malformed", "Manifest line too long: " + file);
        end = cut + 1;
        fs.ftruncateSync(fd, size - window + end);
        fs.fsyncSync(fd);
      }
      const body = buffer.subarray(0, end);
      const finalBreak = body.length ? body.lastIndexOf(0x0a, body.length - 2) : -1;
      const lastLine = body.subarray(finalBreak + 1, Math.max(finalBreak + 1, body.length - 1)).toString("utf8");
      if (finalBreak < 0 && window !== size && body.length) throw new ArchiveStoreError("manifest_malformed", "Manifest line too long: " + file);
      if (lastLine) {
        try { last = JSON.parse(lastLine); } catch { last = null; }
        if (!validManifestHeader(last) || last.dataset !== dataset || last.partition.market !== partition.market || last.partition.source !== partition.source) {
          throw new ArchiveStoreError("manifest_malformed", "Malformed manifest " + file + "; run gw archive verify.");
        }
      }
    } finally { fs.closeSync(fd); }
    lastByPartition.set(key, last);
    return last;
  }

  // Streams the manifest; returns the header for `sequence` (or null).
  async function headerAt(dataset, partition, sequence) {
    const file = manifestPath(dataset, partition);
    if (!fs.existsSync(file)) return null;
    const stream = fs.createReadStream(file, { encoding: "utf8" });
    const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
    try {
      for await (const line of lines) {
        if (!line) continue;
        let header;
        try { header = JSON.parse(line); } catch { throw new ArchiveStoreError("manifest_malformed", "Malformed manifest " + file); }
        if (header?.sequence === sequence) return header;
        if (header?.sequence > sequence) return null;
      }
      return null;
    } finally { lines.close(); stream.destroy(); }
  }

  const absolute = (relative) => join(...relative.split("/"));

  function readStoredBatch(header) {
    const bytes = readBounded(absolute(header.file), LIMITS.maxBatchCompressedBytes, header.file);
    return { bytes, batch: decodeBatch(bytes, { batchId: header.batchId, sha256: header.sha256, recordCount: header.recordCount }) };
  }

  // Moves a verified download into place and appends its manifest header.
  // The caller has already fsynced `temporary` and checked continuity.
  function persist(temporary, batch, bytes) {
    const partition = { market: batch.partition.market, source: batch.partition.source };
    const previous = lastVerified(batch.dataset, partition);
    assertContinuity(previous, batch);
    const rel = [...partitionRel(batch.dataset, partition), monthOf(batch.createdAt), batchFileName(batch.sequence, batch.batchId)];
    const destination = join(...rel);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    let duplicate = false;
    if (fs.existsSync(destination)) {
      // Left behind by a crash between rename and manifest append.
      try { decodeBatch(fs.readFileSync(destination), { batchId: batch.batchId, sha256: batch.sha256, recordCount: batch.recordCount }); duplicate = true; }
      catch { fs.rmSync(destination, { force: true }); }
    }
    if (duplicate) fs.rmSync(temporary, { force: true });
    else renameDurable(temporary, destination);
    fsyncDirectory(join(...rel.slice(0, -1)));
    const header = {
      batchId: batch.batchId, sha256: batch.sha256, recordCount: batch.recordCount, dataset: batch.dataset, partition,
      sequence: batch.sequence, prevBatchId: batch.prevBatchId, seqFrom: batch.seqFrom, seqTo: batch.seqTo, kind: batch.kind,
      createdAt: batch.createdAt, file: rel.join("/"), bytes, storedAt: new Date(now()).toISOString(),
    };
    appendDurable(manifestPath(batch.dataset, partition), JSON.stringify(header) + "\n");
    lastByPartition.set(partitionKey(batch.dataset, partition), header);
    return header;
  }

  // Records a batch the website says this replica already holds through a
  // legacy attestation, in sequence, without downloading it. Continuity is
  // checked on the website's header exactly as for a downloaded batch.
  function recordHeldByLegacy(remote, dataset, partition) {
    if (!Number.isSafeInteger(remote.seqFrom) || !Number.isSafeInteger(remote.seqTo) || !ATTESTED_RECEIPT.test(remote.receipt?.receiptId ?? "")) {
      throw new ArchiveStoreError("manifest_malformed", "Website header for " + remote.batchId + " cannot be recorded as held by the legacy import");
    }
    const previous = lastVerified(dataset, partition);
    const header = {
      batchId: remote.batchId, sha256: remote.sha256, recordCount: remote.recordCount, dataset, partition,
      sequence: remote.sequence, prevBatchId: remote.prevBatchId, seqFrom: remote.seqFrom, seqTo: remote.seqTo, kind: remote.kind,
      createdAt: remote.createdAt, heldBy: "legacy", receiptId: remote.receipt.receiptId, bytes: 0, storedAt: new Date(now()).toISOString(),
    };
    assertContinuity(previous, header);
    fs.mkdirSync(join(...partitionRel(dataset, partition)), { recursive: true });
    appendDurable(manifestPath(dataset, partition), JSON.stringify(header) + "\n");
    lastByPartition.set(partitionKey(dataset, partition), header);
    return header;
  }

  // Replaces a corrupt stored file with a freshly verified copy of the same batch.
  function repair(temporary, header) {
    const destination = absolute(header.file);
    fs.rmSync(destination, { force: true });
    renameDurable(temporary, destination);
  }

  function lock() { return acquireFileLock(join("state", "pass.lock")); }

  return { root, init, readReplica, bindReplica, readState, writeState, emptyState, cleanTmp, tmpPath, lastVerified, headerAt,
    readStoredBatch, persist, recordHeldByLegacy, repair, lock, manifestPath, absolute, partitionRel, statePath };
}

// Full local verification: every batch file's checksums, every record
// checksum, per-partition continuity, manifest/file agreement and counts.
export async function verifyStore(root) {
  const report = { root, partitions: 0, batches: 0, records: 0, bytes: 0, heldByLegacy: 0, errors: [], orphans: [], ignoredTmp: 0, ok: false };
  const v2 = path.join(root, "v2");
  if (!fs.existsSync(path.join(root, "replica.json"))) {
    report.errors.push("No archive replica at " + root + " (replica.json missing)");
    return report;
  }
  try { report.ignoredTmp = fs.readdirSync(path.join(root, "tmp")).length; } catch {}
  const list = (dir) => { try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; } };
  for (const datasetDir of list(v2)) {
    if (!datasetDir.isDirectory() || !DATASETS[datasetDir.name]) { report.errors.push("Unexpected entry v2/" + datasetDir.name); continue; }
    for (const sourceDir of list(path.join(v2, datasetDir.name))) {
      if (!sourceDir.isDirectory() || !SOURCES.includes(sourceDir.name)) { report.errors.push("Unexpected entry v2/" + datasetDir.name + "/" + sourceDir.name); continue; }
      for (const marketDir of list(path.join(v2, datasetDir.name, sourceDir.name))) {
        if (!marketDir.isDirectory()) continue;
        report.partitions++;
        await verifyPartition(root, datasetDir.name, sourceDir.name, marketDir.name, report);
      }
    }
  }
  report.ok = report.errors.length === 0;
  return report;
}

async function verifyPartition(root, dataset, source, slug, report) {
  const relDir = ["v2", dataset, source, slug].join("/");
  const dir = path.join(root, "v2", dataset, source, slug);
  const manifest = path.join(dir, "manifest.jsonl");
  const listed = new Set();
  const fail = (message) => report.errors.push(relDir + ": " + message);
  if (fs.existsSync(manifest)) {
    const stream = fs.createReadStream(manifest, { encoding: "utf8" });
    const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
    let previous = null, lineNo = 0, broken = false;
    try {
      for await (const line of lines) {
        lineNo++;
        if (!line) continue;
        let header;
        try { header = JSON.parse(line); } catch { header = null; }
        if (!validManifestHeader(header) || header.dataset !== dataset || header.partition.source !== source || marketSlug(header.partition.market) !== slug ||
            (!heldByLegacy(header) && (!header.file.startsWith(relDir + "/") || !header.file.endsWith("/" + batchFileName(header.sequence, header.batchId))))) {
          fail("malformed manifest line " + lineNo);
          broken = true;
          break;
        }
        if (heldByLegacy(header)) {
          // No v2 file: the records are in the legacy import (checked by the caller).
          report.heldByLegacy++;
          try { assertContinuity(previous, { ...header, dataset }); }
          catch { fail("continuity broken at sequence " + header.sequence); }
          previous = { ...header, dataset };
          continue;
        }
        listed.add(header.file);
        let batch;
        try {
          const file = path.join(root, ...header.file.split("/"));
          const bytes = readBounded(file, LIMITS.maxBatchCompressedBytes, header.file);
          if (bytes.length !== header.bytes) throw new Error("size differs from manifest");
          batch = decodeBatch(bytes, { batchId: header.batchId, sha256: header.sha256, recordCount: header.recordCount });
          if (batch.sequence !== header.sequence || batch.prevBatchId !== header.prevBatchId || batch.dataset !== dataset ||
              batch.partition.source !== source || batch.partition.market !== header.partition.market || batch.seqFrom !== header.seqFrom || batch.seqTo !== header.seqTo) {
            throw new Error("header differs from batch");
          }
          report.bytes += bytes.length;
          report.records += batch.recordCount;
          report.batches++;
        } catch (error) {
          fail("batch " + header.sequence + " (" + header.batchId + "): " + (error.code ? error.code + " " : "") + error.message);
          batch = { ...header, partition: header.partition };
        }
        try { assertContinuity(previous, { ...batch, dataset, partition: header.partition }); }
        catch { fail("continuity broken at sequence " + header.sequence); }
        previous = { ...header, dataset };
      }
    } finally { lines.close(); stream.destroy(); }
    if (!broken) {
      const raw = fs.readFileSync(manifest);
      if (raw.length && raw[raw.length - 1] !== 0x0a) fail("manifest ends with a torn line (repaired on next sync)");
    }
  } else fail("manifest.jsonl missing");
  for (const month of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!month.isDirectory()) { if (month.name !== "manifest.jsonl") report.orphans.push(relDir + "/" + month.name); continue; }
    for (const name of fs.readdirSync(path.join(dir, month.name))) {
      const rel = relDir + "/" + month.name + "/" + name;
      if (!listed.has(rel)) report.orphans.push(rel);
    }
  }
}
