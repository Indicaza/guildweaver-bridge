// Import of a gw-archive/1 held transfer (`gw archive pull-all` output:
// transfer.json, verified.json, <dir>/archive.json, <dir>/batch-NNNNNN.json.gz)
// from a directory or a ZIP copy, WITHOUT re-downloading its records.
//
//   1. copy (or safely extract) only the expected files into tmp/import-*/archive
//   2. independently verify the copy with the v1 verifier (checksums, cursor
//      chains, verified.json receipt); anything incomplete is rejected
//   3. content-addressed import id; move into legacy/<import-id>/ (idempotent)
//   4. submit (key, dataSha256) attestations per (dataset, market, source),
//      at most LIMITS.maxAttestationRecords per request, and record receipts
//
// The copy counts toward replication only for records the website matched.
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { readCredentials } from "../pairing.js";
import { transferEntryRows, validateTransferPlan, verifyTransfer, V1_PAGE_LIMIT_BYTES } from "../archive.js";
import { LEGACY_DATASETS, LIMITS, PERIOD_COLUMNS, SOURCES, dataSha256, recordData, recordKey } from "./protocol.js";
import { createReplicaClient } from "./client.js";
import { readBounded, readJsonBounded, renameDurable, writeFileAtomic } from "./fsutil.js";
import { readArchiveSettings } from "./settings.js";
import { openStore } from "./store.js";
import { extractZip, readZipDirectory, ZipError } from "./zip.js";

const MAX_PLAN_BYTES = 16 * 1024 * 1024;
const MAX_DESCRIPTOR_BYTES = 64 * 1024;
const CONFLICT = Symbol("conflict");
const DATASET_DIR = /^(market-current|market-hourly|market-daily|market-weekly|market-monthly-all)$/;
const ENTRY_DIR = /^[A-Za-z0-9_-]{1,80}$/;

export class LegacyImportError extends Error {
  constructor(message) { super(message); this.code = "legacy_invalid"; }
}

// Maps a path inside a v1 transfer to itself if it is an expected file.
function expectedRelative(relative) {
  if (relative === "transfer.json" || relative === "verified.json") return relative;
  const parts = relative.split("/");
  if (parts.length === 3 && ENTRY_DIR.test(parts[0]) && DATASET_DIR.test(parts[1]) && (parts[2] === "archive.json" || /^batch-\d{6}\.json\.gz$/.test(parts[2]))) return relative;
  return null;
}

const sizeLimit = (relative) => (relative.endsWith(".json.gz") ? V1_PAGE_LIMIT_BYTES : relative.endsWith("archive.json") ? MAX_DESCRIPTOR_BYTES : MAX_PLAN_BYTES);

function stageFromZip(file, staging, limits) {
  const entries = readZipDirectory(file, limits).filter((entry) => !entry.directory);
  const plans = entries.filter((entry) => entry.name === "transfer.json" || (/^[^/]+\/transfer\.json$/.test(entry.name) && !entry.name.startsWith("__MACOSX/")));
  if (plans.length !== 1) throw new LegacyImportError("The ZIP must contain exactly one transfer.json at its top level or inside one folder.");
  const prefix = plans[0].name.slice(0, -"transfer.json".length);
  const { extracted, ignored } = extractZip(file, staging, {
    limits,
    select: (name) => {
      if (!name.startsWith(prefix)) return null;
      const relative = expectedRelative(name.slice(prefix.length));
      return relative;
    },
    writeFile: (where, bytes) => {
      const relative = path.relative(staging, where).split(path.sep).join("/");
      if (bytes.length > sizeLimit(relative)) throw new LegacyImportError("Archive file exceeds its size limit: " + relative);
      fs.writeFileSync(where, bytes, { flag: "wx", mode: 0o600 });
    },
  });
  return { copied: extracted.length, ignored };
}

function stageFromDirectory(source, staging) {
  const stat = fs.lstatSync(source);
  if (!stat.isDirectory()) throw new LegacyImportError("Import source must be a directory or a .zip file");
  const plan = validateTransferPlan(readJsonBounded(path.join(source, "transfer.json"), MAX_PLAN_BYTES, "transfer.json"));
  const files = ["transfer.json", "verified.json"];
  for (const entry of plan.entries) {
    const dir = path.join(source, ...entry.directory.split("/"));
    if (!fs.existsSync(dir)) continue;
    if (!fs.lstatSync(dir).isDirectory()) throw new LegacyImportError("Not a directory: " + entry.directory);
    for (const name of fs.readdirSync(dir).sort()) {
      const relative = expectedRelative(entry.directory + "/" + name);
      if (relative) files.push(relative);
    }
  }
  let copied = 0;
  for (const relative of files) {
    const from = path.join(source, ...relative.split("/"));
    if (!fs.existsSync(from)) continue;
    const bytes = readBounded(from, sizeLimit(relative), relative); // lstat: rejects symlinks and non-regular files
    const to = path.join(staging, ...relative.split("/"));
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.writeFileSync(to, bytes, { flag: "wx", mode: 0o600 });
    copied++;
  }
  return { copied, ignored: [] };
}

function contentId(directory) {
  const files = fs.readdirSync(directory, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
    .map((entry) => path.relative(directory, path.join(entry.parentPath ?? entry.path, entry.name)).split(path.sep).join("/")).sort();
  const hash = createHash("sha256");
  for (const relative of files) hash.update(relative + "\0" + createHash("sha256").update(fs.readFileSync(path.join(directory, ...relative.split("/")))).digest("hex") + "\n");
  return { importId: "l1_" + hash.digest("hex").slice(0, 40), files: files.length };
}

// Attestation groups: (legacyDataset, market, source) → Map(key → dataSha256).
function attestationGroups(directory, plan) {
  const groups = [];
  let unprovable = 0;
  for (const entry of plan.entries) {
    const dataset = LEGACY_DATASETS[entry.dataset];
    if (!dataset) continue; // market-current has no v2 attestation; raw never existed in v1
    const bySource = new Map();
    for (const row of transferEntryRows(directory, entry)) {
      const period = row?.[PERIOD_COLUMNS[dataset]];
      if (!row || typeof row !== "object" || !SOURCES.includes(row.source_type) || typeof row.item_key !== "string" || !row.item_key || period === undefined || period === null) { unprovable++; continue; }
      let records = bySource.get(row.source_type);
      if (!records) bySource.set(row.source_type, (records = new Map()));
      const key = recordKey(dataset, { itemKey: row.item_key, period });
      if (key.length > LIMITS.maxKeyLength) { unprovable++; continue; }
      const hash = dataSha256(recordData(row));
      const previous = records.get(key);
      records.set(key, previous === undefined || previous === hash ? hash : CONFLICT);
    }
    for (const [source, records] of [...bySource.entries()].sort()) groups.push({ legacyDataset: entry.dataset, dataset, partition: { market: entry.market, source }, records });
  }
  return { groups, unprovable };
}

async function attest({ config, legacyDir, plan, fetchImpl, signal, now, progress }) {
  const file = path.join(legacyDir, "attestation.json");
  let record;
  try { record = JSON.parse(fs.readFileSync(file, "utf8")); } catch { record = null; }
  if (record?.complete) return { ...record, alreadyAttested: true };
  record = record && typeof record === "object" ? record : { schemaVersion: 1, holdId: plan.holdId, website: plan.website, requests: {} };
  const credentials = readCredentials(config.credentialsPath);
  if (!credentials?.deviceToken) return { ...record, complete: false, error: "Pair this computer to submit attestations; rerun gw archive import." };
  const client = createReplicaClient({ config, credentials, fetchImpl, signal, now });
  const { groups, unprovable } = attestationGroups(path.join(legacyDir, "archive"), plan);
  let conflicting = 0;
  const totals = { matched: 0, mismatched: 0, unknown: 0, submitted: 0 };
  for (const group of groups) {
    const keys = [...group.records.keys()].sort();
    const records = [];
    for (const key of keys) {
      const hash = group.records.get(key);
      if (hash === CONFLICT) conflicting++;
      else records.push({ key, dataSha256: hash });
    }
    for (let start = 0, index = 0; start < records.length; start += LIMITS.maxAttestationRecords, index++) {
      const id = group.legacyDataset + "|" + group.partition.source + "|" + group.partition.market + "|" + index;
      const chunk = records.slice(start, start + LIMITS.maxAttestationRecords);
      const chunkSha256 = createHash("sha256").update(JSON.stringify(chunk)).digest("hex");
      let done = record.requests[id];
      if (!done || done.chunkSha256 !== chunkSha256) {
        progress({ stage: "attest", dataset: group.legacyDataset, market: group.partition.market, records: chunk.length });
        const answer = await client.attest({ legacyDataset: group.legacyDataset, partition: group.partition, holdId: plan.holdId, records: chunk });
        done = { legacyDataset: group.legacyDataset, dataset: group.dataset, partition: group.partition, records: chunk.length, chunkSha256, ...answer, at: new Date(now()).toISOString() };
        record.requests[id] = done;
        writeFileAtomic(file, Buffer.from(JSON.stringify(record, null, 2)));
      }
      totals.matched += done.matched; totals.mismatched += done.mismatched; totals.unknown += done.unknown; totals.submitted += chunk.length;
    }
  }
  record = { ...record, totals: { ...totals, conflicting, unprovable }, complete: true, completedAt: new Date(now()).toISOString() };
  writeFileAtomic(file, Buffer.from(JSON.stringify(record, null, 2)));
  return record;
}

export async function importLegacyArchive({ config, source, fetchImpl = fetch, signal, now = Date.now, progress = () => {}, zipLimits, settings = readArchiveSettings(config) }) {
  if (!settings.root) throw new LegacyImportError("Set archive.root in the bridge config.");
  if (!source) throw new LegacyImportError("Use gw archive import FILE.zip|DIRECTORY");
  const resolved = path.resolve(source);
  if (!fs.existsSync(resolved)) throw new LegacyImportError("Import source not found: " + resolved);
  const store = openStore(settings.root, { now });
  store.init({ website: config.holdfastUrl });
  const release = store.lock();
  if (!release) throw new LegacyImportError("Another archive operation is running; retry in a moment.");
  const work = path.join(settings.root, "tmp", "import-" + randomBytes(6).toString("hex"));
  const staging = path.join(work, "archive");
  try {
    fs.mkdirSync(staging, { recursive: true });
    const isZip = fs.statSync(resolved).isFile();
    progress({ stage: "import-copy", source: resolved });
    let staged;
    try {
      staged = isZip ? stageFromZip(resolved, staging, zipLimits) : stageFromDirectory(resolved, staging);
    } catch (error) {
      if (error instanceof ZipError || error instanceof LegacyImportError) throw error;
      throw new LegacyImportError("Cannot copy legacy archive: " + error.message);
    }
    let verification;
    try { verification = verifyTransfer(staging); }
    catch (error) { throw new LegacyImportError("Legacy archive failed verification: " + error.message); }
    if (!verification.complete) throw new LegacyImportError("Legacy archive is incomplete or lacks its verified.json receipt (" + verification.pending.length + " pending); finish it with gw archive pull-all first.");
    const plan = validateTransferPlan(JSON.parse(fs.readFileSync(path.join(staging, "transfer.json"), "utf8")));
    if (plan.website !== config.holdfastUrl) throw new LegacyImportError("Legacy archive belongs to " + plan.website + ", not " + config.holdfastUrl + ".");
    const { importId, files } = contentId(staging);
    const legacyDir = path.join(settings.root, "legacy", importId);
    let alreadyImported = fs.existsSync(path.join(legacyDir, "report.json"));
    progress({ stage: "import-verified", importId, rows: verification.rows });
    if (!alreadyImported) {
      if (fs.existsSync(legacyDir)) fs.rmSync(legacyDir, { recursive: true, force: true }); // incomplete earlier move
      const report = { schemaVersion: 1, importId, website: plan.website, holdId: plan.holdId, importedAt: new Date(now()).toISOString(), source: isZip ? "zip" : "directory",
        files, ignored: staged.ignored.slice(0, 100), verification: { ...verification, directory: undefined, receipt: verification.receipt ? "archive/verified.json" : null } };
      writeFileAtomic(path.join(work, "report.json"), Buffer.from(JSON.stringify(report, null, 2)));
      renameDurable(work, legacyDir);
    }
    const attestation = await attest({ config, legacyDir, plan, fetchImpl, signal, now, progress });
    return { importId, directory: legacyDir, alreadyImported, files, rows: verification.rows, pages: verification.pages,
      attested: attestation.complete === true, attestation: attestation.totals ?? null, error: attestation.error ?? null };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
    release();
  }
}

export function listLegacyImports(root) {
  const dir = path.join(root, "legacy");
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((name) => /^l1_[a-f0-9]{40}$/.test(name)).sort().map((importId) => {
    let attestation = null;
    try { attestation = JSON.parse(fs.readFileSync(path.join(dir, importId, "attestation.json"), "utf8")); } catch {}
    return { importId, attested: attestation?.complete === true, totals: attestation?.totals ?? null };
  });
}

export function verifyLegacyImports(root) {
  return listLegacyImports(root).map(({ importId }) => {
    try {
      const report = verifyTransfer(path.join(root, "legacy", importId, "archive"));
      const actual = contentId(path.join(root, "legacy", importId, "archive")).importId;
      return { importId, ok: report.complete && actual === importId, rows: report.rows, ...(actual === importId ? {} : { error: "content changed since import" }) };
    } catch (error) { return { importId, ok: false, error: error.message }; }
  });
}
