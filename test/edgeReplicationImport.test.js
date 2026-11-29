import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runArchiveCommand } from "../src/archive.js";
import { importLegacyArchive, listLegacyImports, verifyLegacyImports } from "../src/archive/legacyImport.js";
import { readZipDirectory, ZIP_LIMITS } from "../src/archive/zip.js";
import { dataSha256, recordData } from "../src/archive/protocol.js";
import { BASE_URL, TOKEN, createFakeArchiveServer } from "../testSupport/edgeReplicaServer.js";
import { makeZip, zipDirectory } from "../testSupport/zipWriter.js";

const holdId = "00000000-0000-0000-0000-0000000000aa";
const ticket = "00000000-0000-0000-0000-0000000000bb";
const datasets = ["market-current", "market-hourly", "market-daily", "market-weekly", "market-monthly-all"];
const json = (body) => new Response(JSON.stringify(body));
const periodColumn = { "market-hourly": ["hour", 492000], "market-daily": ["day", "2026-11-27"], "market-weekly": ["week", "2026-11-23"], "market-monthly-all": ["month", "2026-11-01"] };

function rowsFor(dataset, market) {
  if (dataset === "market-current") return [{ market_key: market, item_key: "i:1", source_type: "official_api", min_low: 5 }];
  const [column, value] = periodColumn[dataset];
  const count = dataset === "market-hourly" ? 2500 : 3;
  return Array.from({ length: count }, (_, i) => ({ market_key: market, item_key: "i:" + i, source_type: i % 2 ? "addon_scan" : "official_api", [column]: value, samples: 2, min_low: 100 + i }));
}

async function makeTransfer(root, markets = ["us-1234-alliance"]) {
  const credentialsPath = path.join(root, "v1-credentials.json");
  fs.writeFileSync(credentialsPath, JSON.stringify({ deviceToken: "v1-token" }));
  const directory = path.join(root, "transfer-01");
  const status = { enabled: true, hold: { id: holdId }, marketsTruncated: false, datasets, markets: markets.map((key) => ({ key })) };
  const fetchImpl = async (url, options) => {
    if (url.endsWith("/status")) return json(status);
    if (options.method === "DELETE") return new Response(null, { status: 204 });
    const query = JSON.parse(options.body);
    const batch = { schemaVersion: 1, dataset: query.dataset, market: query.market, holdId: query.holdId, cursor: query.cursor ?? null, nextCursor: null, rows: rowsFor(query.dataset, query.market) };
    return json({ ticket, status: "ready", result: { batch, sha256: createHash("sha256").update(JSON.stringify(batch)).digest("hex") } });
  };
  const report = await runArchiveCommand({ holdfastUrl: BASE_URL, credentialsPath }, ["pull-all", "--dir", directory], { fetchImpl, log: () => {} });
  assert.equal(report.complete, true);
  return directory;
}

function setup() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "gw-legacy-"));
  const credentialsPath = path.join(directory, "credentials.json");
  fs.writeFileSync(credentialsPath, JSON.stringify({ deviceToken: TOKEN }));
  const root = path.join(directory, "replica");
  const config = { holdfastUrl: BASE_URL, credentialsPath, dataDirectory: directory, archive: { enabled: false, root, settingsPath: path.join(directory, "s.json") } };
  const server = createFakeArchiveServer();
  const run = (source, options = {}) => importLegacyArchive({ config, source, fetchImpl: server.fetch, ...options });
  return { directory, root, config, server, run, cleanup: () => fs.rmSync(directory, { recursive: true, force: true }) };
}

const listAll = (dir) => fs.readdirSync(dir, { recursive: true }).map(String).sort();

test("a v1 held transfer imports without re-downloading, is verified, attested in bounded chunks, and is idempotent", async () => {
  const t = setup();
  try {
    const transfer = await makeTransfer(t.directory);
    const hourly = rowsFor("market-hourly", "us-1234-alliance");
    // The website still holds most rows unchanged; one changed; others unknown.
    for (const row of hourly.slice(0, 1500)) t.server.current.set("ah-hourly|" + row.source_type + "|us-1234-alliance|agg:" + row.item_key + "|492000", dataSha256(recordData(row)));
    t.server.current.set("ah-hourly|official_api|us-1234-alliance|agg:i:0|492000", "0".repeat(64));
    const before = listAll(transfer);
    const result = await t.run(transfer);
    assert.match(result.importId, /^l1_[a-f0-9]{40}$/);
    assert.equal(result.attested, true);
    assert.equal(result.alreadyImported, false);
    assert.equal(t.server.count("batches"), 0);
    assert.equal(t.server.count("leases"), 0);
    // 2500 hourly rows over two sources (1250 each) → 1 chunk each; 3 rows for daily/weekly/monthly across two sources.
    const hourlyRequests = t.server.attestations.filter((a) => a.legacyDataset === "market-hourly");
    assert.equal(hourlyRequests.length, 2);
    assert.ok(t.server.attestations.every((a) => a.records.length <= 2000 && a.holdId === holdId && a.partition.market === "us-1234-alliance"));
    assert.equal(t.server.attestations.some((a) => a.legacyDataset === "market-current"), false);
    assert.equal(result.attestation.matched, 1499);
    assert.equal(result.attestation.mismatched, 1);
    assert.equal(result.attestation.submitted, 2509);
    assert.deepEqual(listAll(transfer), before, "original archive untouched");
    const legacy = path.join(t.root, "legacy", result.importId);
    assert.ok(fs.existsSync(path.join(legacy, "archive", "transfer.json")));
    assert.ok(fs.existsSync(path.join(legacy, "archive", "verified.json")));
    assert.ok(fs.existsSync(path.join(legacy, "report.json")));
    assert.equal(JSON.parse(fs.readFileSync(path.join(legacy, "attestation.json"), "utf8")).complete, true);
    const sample = path.join(transfer, JSON.parse(fs.readFileSync(path.join(transfer, "transfer.json"))).entries[1].directory, "batch-000001.json.gz");
    const copy = path.join(legacy, "archive", path.relative(transfer, sample));
    assert.deepEqual(fs.readFileSync(copy), fs.readFileSync(sample));

    const files = listAll(t.root);
    const calls = t.server.attestations.length;
    const again = await t.run(transfer);
    assert.equal(again.importId, result.importId);
    assert.equal(again.alreadyImported, true);
    assert.equal(t.server.attestations.length, calls);
    assert.deepEqual(listAll(t.root), files);

    // The same archive copied as a ZIP (with a top-level folder) is the same import.
    const zip = path.join(t.directory, "copy.zip");
    fs.writeFileSync(zip, zipDirectory(transfer, { prefix: "transfer-01/" }));
    const zipped = await t.run(zip);
    assert.equal(zipped.importId, result.importId);
    assert.equal(zipped.alreadyImported, true);
    assert.deepEqual(listAll(t.root), files);
    assert.deepEqual(listLegacyImports(t.root).map((entry) => entry.attested), [true]);
    assert.deepEqual(verifyLegacyImports(t.root).map((entry) => entry.ok), [true]);
  } finally { t.cleanup(); }
});

test("an interrupted attestation resumes without resubmitting receipted chunks", async () => {
  const t = setup();
  try {
    const transfer = await makeTransfer(t.directory);
    t.server.fail("attestations", 503, { error: "archive_busy" }, {}, 0);
    let seen = 0;
    const flaky = async (url, init) => {
      if (url.includes("/attestations") && ++seen === 3) throw new TypeError("fetch failed");
      return t.server.fetch(url, init);
    };
    await assert.rejects(t.run(transfer, { fetchImpl: flaky }), /unreachable/);
    const submitted = t.server.attestations.length;
    assert.equal(submitted, 2);
    const resumed = await t.run(transfer);
    assert.equal(resumed.attested, true);
    assert.equal(t.server.attestations.length, submitted + 6);
  } finally { t.cleanup(); }
});

test("tampered, incomplete, foreign and malformed legacy archives are rejected and leave nothing behind", async () => {
  const t = setup();
  try {
    const transfer = await makeTransfer(t.directory);
    const plan = JSON.parse(fs.readFileSync(path.join(transfer, "transfer.json")));
    const page = path.join(transfer, plan.entries[2].directory, "batch-000001.json.gz");
    const original = fs.readFileSync(page);
    const flipped = Buffer.from(original); flipped[flipped.length - 10] ^= 0xff;
    fs.writeFileSync(page, flipped);
    await assert.rejects(t.run(transfer), /failed verification/);
    fs.writeFileSync(page, original);

    const receipt = path.join(transfer, "verified.json");
    const receiptBytes = fs.readFileSync(receipt);
    fs.rmSync(receipt);
    await assert.rejects(t.run(transfer), /incomplete|verified\.json/);
    fs.writeFileSync(receipt, receiptBytes);

    const planBytes = fs.readFileSync(path.join(transfer, "transfer.json"));
    fs.writeFileSync(path.join(transfer, "transfer.json"), "{not json");
    await assert.rejects(t.run(transfer), /Malformed transfer\.json/);
    fs.writeFileSync(path.join(transfer, "transfer.json"), JSON.stringify({ ...plan, entries: [{ ...plan.entries[0], directory: "../../escape" }] }));
    await assert.rejects(t.run(transfer), /Invalid transfer plan/);
    fs.writeFileSync(path.join(transfer, "transfer.json"), planBytes);

    const foreign = setup();
    try {
      await assert.rejects(importLegacyArchive({ config: { ...foreign.config, holdfastUrl: "https://other.test" }, source: transfer, fetchImpl: foreign.server.fetch }), /belongs to/);
    } finally { foreign.cleanup(); }

    assert.deepEqual(fs.readdirSync(path.join(t.root, "legacy")), []);
    assert.deepEqual(fs.readdirSync(path.join(t.root, "tmp")), []);
    assert.equal(t.server.attestations.length, 0);
  } finally { t.cleanup(); }
});

test("ZIP attacks are rejected before anything is written", async () => {
  const t = setup();
  try {
    const transfer = await makeTransfer(t.directory);
    const good = zipDirectory(transfer);
    const planEntry = { name: "transfer.json", data: fs.readFileSync(path.join(transfer, "transfer.json")) };
    const attacks = {
      traversal: [planEntry, { name: "../evil.json", data: "x" }],
      nestedTraversal: [planEntry, { name: "a/../../evil.json", data: "x" }],
      absolute: [planEntry, { name: "/etc/evil", data: "x" }],
      drive: [planEntry, { name: "C:/evil", data: "x" }],
      backslash: [planEntry, { name: "a\\..\\evil", data: "x" }],
      symlink: [planEntry, { name: "link", data: "/etc/passwd", mode: 0o120777 }],
      device: [planEntry, { name: "dev", data: "", mode: 0o020644 }],
      encrypted: [planEntry, { name: "secret.json", data: "x", flags: 0x0801 }],
      duplicate: [planEntry, { name: "transfer.json", data: "{}" }],
      caseDuplicate: [planEntry, { name: "TRANSFER.json", data: "{}" }],
      method: [planEntry, { name: "x.bin", data: "x", method: 12 }],
      oversizedEntry: [planEntry, { name: "big.json", data: "x", declaredSize: ZIP_LIMITS.maxEntryBytes + 1 }],
      ratio: [planEntry, { name: "bomb.json", data: Buffer.alloc(4 * 1024 * 1024, 32) }],
      controlChar: [planEntry, { name: "a\u0001b", data: "x" }],
      trailingDot: [planEntry, { name: "dir./x", data: "x" }],
    };
    for (const [label, entries] of Object.entries(attacks)) {
      const zip = path.join(t.directory, label + ".zip");
      fs.writeFileSync(zip, makeZip(entries));
      await assert.rejects(t.run(zip), /Unsafe or invalid ZIP/, label);
    }
    // A header that lies about its size cannot inflate past it (enforced while inflating).
    const bombData = Buffer.alloc(1024 * 1024, 65);
    const lying = path.join(t.directory, "lying.zip");
    fs.writeFileSync(lying, makeZip([{ ...planEntry }, { name: "x/market-hourly/batch-000001.json.gz", data: bombData, declaredSize: 1000 }]));
    await assert.rejects(t.run(lying), /Unsafe or invalid ZIP/);
    // Too many entries.
    const many = path.join(t.directory, "many.zip");
    fs.writeFileSync(many, makeZip([planEntry, ...Array.from({ length: 6 }, (_, i) => ({ name: "f" + i, data: "x" }))]));
    await assert.rejects(t.run(many, { zipLimits: { ...ZIP_LIMITS, maxEntries: 5 } }), /too many entries/);
    // Total size limit.
    await assert.rejects(t.run(many, { zipLimits: { ...ZIP_LIMITS, maxTotalBytes: 3 } }), /total uncompressed/);
    // Overlapping entries (both central records point at the same data).
    const overlap = path.join(t.directory, "overlap.zip");
    fs.writeFileSync(overlap, makeZip([planEntry, { name: "b.json", data: "x", localOffset: 0 }]));
    await assert.rejects(t.run(overlap), /Unsafe or invalid ZIP/);
    // Truncated archive.
    const truncated = path.join(t.directory, "truncated.zip");
    fs.writeFileSync(truncated, good.subarray(0, good.length - 30));
    await assert.rejects(t.run(truncated), /Unsafe or invalid ZIP/);
    // CRC mismatch.
    const crc = path.join(t.directory, "crc.zip");
    fs.writeFileSync(crc, makeZip([{ ...planEntry, declaredCrc: 1 }]));
    await assert.rejects(t.run(crc), /CRC mismatch/);
    // Malformed manifest inside a well-formed ZIP.
    const badPlan = path.join(t.directory, "badplan.zip");
    fs.writeFileSync(badPlan, makeZip([{ name: "transfer.json", data: "{\"schemaVersion\":1" }]));
    await assert.rejects(t.run(badPlan), /failed verification/);
    // Non-ASCII names require the UTF-8 flag.
    assert.throws(() => { const f = path.join(t.directory, "latin.zip"); fs.writeFileSync(f, makeZip([{ name: "x", rawName: Buffer.from([0x61, 0xe9]), data: "x", flags: 0 }])); readZipDirectory(f); }, /UTF-8/);

    assert.deepEqual(fs.readdirSync(path.join(t.root, "legacy")), []);
    assert.deepEqual(fs.readdirSync(path.join(t.root, "tmp")), []);
    assert.equal(fs.existsSync(path.join(t.directory, "evil.json")), false);
    assert.equal(fs.existsSync(path.join(t.root, "evil.json")), false);
    // The well-formed ZIP still imports.
    const goodZip = path.join(t.directory, "good.zip");
    fs.writeFileSync(goodZip, good);
    assert.equal((await t.run(goodZip)).attested, true);
  } finally { t.cleanup(); }
});
