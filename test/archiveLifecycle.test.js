// Archive lifecycle failure injection against the real replication service
// (src/archive/replication.js) and the fake gw-archive/2 server
// (testSupport/edgeReplicaServer.js): bridge and server restarts, a disk
// filling mid-pass, 503 storms, timeouts, corrupt bodies, revocation,
// malformed manifests, a legacy ZIP imported twice, disabled installations,
// and a long absence.
//
// Invariant, checked at every ack the server receives and after every
// pass: nothing is ever acknowledged unless the bridge verified it and it
// is durably on disk (a manifest line and a file that decodes to exactly
// the acknowledged batch).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runArchiveCommand } from "../src/archive.js";
import { importLegacyArchive } from "../src/archive/legacyImport.js";
import { decodeBatch } from "../src/archive/protocol.js";
import { createReplicationService, runReplicationPass } from "../src/archive/replication.js";
import { verifyStore } from "../src/archive/store.js";
import { BASE_URL, TOKEN, createFakeArchiveServer, makeChain } from "../testSupport/edgeReplicaServer.js";
import { fixtureSyncOnce } from "../testSupport/telemetryReceipt.js";
import { zipDirectory } from "../testSupport/zipWriter.js";

const ROOMY = 100_000_000;

// Every manifest header of a local store, by batch id.
function localHeaders(root) {
  const out = new Map();
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.name === "manifest.jsonl") {
        for (const line of fs.readFileSync(file, "utf8").split("\n").filter(Boolean)) {
          const header = JSON.parse(line);
          assert.ok(!out.has(header.batchId), "INVARIANT: one manifest line per batch: " + header.batchId);
          out.set(header.batchId, header);
        }
      }
    }
  };
  walk(path.join(root, "v2"));
  return out;
}

function assertDurable(root, ack) {
  const header = localHeaders(root).get(ack.batchId);
  assert.ok(header, "INVARIANT: acked " + ack.batchId + " without a manifest line");
  const bytes = fs.readFileSync(path.join(root, ...header.file.split("/")));
  const batch = decodeBatch(bytes, { batchId: ack.batchId, sha256: ack.sha256, recordCount: ack.recordCount });
  assert.equal(batch.batchId, ack.batchId);
}

function setup({ archive = {}, startClock = Date.parse("2026-11-28T12:00:00.000Z") } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "gw-lifecycle-"));
  const credentialsPath = path.join(directory, "credentials.json");
  fs.writeFileSync(credentialsPath, JSON.stringify({ deviceToken: TOKEN }));
  const root = path.join(directory, "archive");
  const config = { holdfastUrl: BASE_URL, credentialsPath, dataDirectory: directory,
    archive: { enabled: true, root, reserveBytes: 0, settingsPath: path.join(directory, "archive-settings.json"), ...archive } };
  let clock = startClock;
  const time = { now: () => clock, advance: (ms) => { clock += ms; } };
  const server = createFakeArchiveServer({ now: time.now });
  const disk = { free: ROOMY };
  let acks = 0;
  // Recorded, not thrown: an exception inside fetch would look like a network error to the bridge.
  const violations = [];
  server.beforeAck = (ack) => {
    acks += 1;
    try { assertDurable(root, ack); } catch (error) { violations.push(error.message); }
  };
  const statfs = () => ({ bavail: Math.floor(disk.free / 4096), bsize: 4096 });
  const pass = (options = {}) => runReplicationPass({ config, fetchImpl: server.fetch, statfs, now: time.now, random: () => 0.5, isWowRunning: () => false, version: "0.9.0-lifecycle", ...options });
  const downloads = (batchId) => server.calls.filter((call) => call.route === "batches" && (!batchId || call.url.endsWith("/" + batchId))).length;
  const state = () => JSON.parse(fs.readFileSync(path.join(root, "state", "sync.json"), "utf8"));
  async function check(label) {
    assert.deepEqual(violations, [], label + ": INVARIANT: acked before verified and durable");
    for (const [batchId] of server.receipts) {
      const batch = server.batches.get(batchId);
      assertDurable(root, { batchId, sha256: batch.sha256, recordCount: batch.recordCount });
    }
    const report = await verifyStore(root);
    assert.ok(report.ok, label + ": " + report.errors.join("; "));
    assert.deepEqual(report.orphans, [], label + ": no orphan files");
    assert.equal(fs.readdirSync(path.join(root, "tmp")).length, 0, label + ": no partial download left behind");
  }
  return { directory, root, config, server, disk, time, pass, downloads, state, check, acks: () => acks, cleanup: () => fs.rmSync(directory, { recursive: true, force: true }) };
}

async function withSetup(options, run) {
  const t = setup(options);
  try { await run(t); } finally { t.cleanup(); }
}

test("bridge restart mid-pass: stored batches are re-acked from disk and never downloaded again", () => withSetup({}, async (t) => {
  const chain = t.server.add(makeChain({ count: 6 }));
  const controller = new AbortController();
  let stored = 0;
  const first = await t.pass({ signal: controller.signal, progress: (event) => { if (event.stage === "stored" && ++stored === 2) controller.abort(new Error("bridge stopped")); } });
  assert.equal(first.status, "aborted");
  assert.equal(t.server.receipts.size, 0, "killed before acking");
  assert.equal(t.state().pendingAcks.length, 2, "the pending acks are durable");
  await t.check("after the kill");
  t.time.advance(601_000); // the server's leases expired meanwhile
  const second = await t.pass();
  assert.equal(second.status, "ok", JSON.stringify(second));
  assert.equal(t.server.receipts.size, chain.length);
  for (const batch of chain) assert.equal(t.downloads(batch.batchId), 1, "each batch downloaded once");
  assert.ok(second.duplicates >= 0 && t.state().pendingAcks.length === 0);
  await t.check("resumed");
}));

test("edge disk full mid-pass: stops before the next download, acks only what is stored, resumes once space returns", () => withSetup({ archive: { reserveBytes: 50_000_000 } }, async (t) => {
  const chain = t.server.add(makeChain({ count: 5 }));
  const full = await t.pass({ progress: (event) => { if (event.stage === "stored") t.disk.free = 50_000_100; } });
  assert.equal(full.diskFull, true);
  assert.equal(full.downloaded, 1);
  assert.equal(t.server.receipts.size, 1, "the stored batch is acknowledged");
  assert.equal(t.state().lastError.code, "disk_full");
  await t.check("disk full");
  const still = await t.pass();
  assert.equal(still.diskFull, true);
  assert.equal(t.server.receipts.size, 1);
  t.disk.free = ROOMY;
  t.time.advance(601_000);
  const resumed = await t.pass();
  assert.equal(resumed.status, "ok");
  assert.equal(t.server.receipts.size, chain.length);
  assert.equal(t.state().lastError, null);
  await t.check("resumed");
}));

test("server restart with every lease id gone: acks are still accepted and replication completes without duplicates", () => withSetup({}, async (t) => {
  const chain = t.server.add(makeChain({ count: 6 }));
  t.server.add(makeChain({ dataset: "ah-raw", count: 3 }));
  let restarted = false;
  const report = await t.pass({ progress: (event) => { if (event.stage === "stored" && !restarted) { restarted = true; t.server.restart(); } } });
  assert.equal(report.status, "ok", JSON.stringify(report));
  assert.equal(t.server.restarts, 1);
  assert.equal(t.server.receipts.size, t.server.order.length);
  assert.ok(t.server.order.every((batchId) => t.downloads(batchId) === 1));
  await t.check("after the server restart");
  // A restart that also drops the receipts' responses (state reset mid-ack).
  t.server.add(makeChain({ count: 2, startSequence: 7, prevBatchId: chain.at(-1).batchId, seqStart: 1000 }));
  t.server.loseAckResponses = 1;
  const lost = await t.pass();
  assert.equal(lost.status, "retry");
  t.server.restart();
  t.time.advance(lost.retryInMs);
  const again = await t.pass();
  assert.equal(again.status, "ok");
  assert.equal(again.downloaded, 0, "nothing downloaded again");
  assert.equal(t.server.receipts.size, t.server.order.length);
  await t.check("done");
}));

test("503 storms and timeouts back off with jitter and Retry-After; background passes wait; then everything completes", () => withSetup({}, async (t) => {
  const chain = t.server.add(makeChain({ count: 4 }));
  t.server.fail("heartbeat", 503, { error: "archive_busy", retryAfterSeconds: 30 }, {}, 3);
  t.server.fail("leases", "timeout", {}, {}, 2);
  t.server.fail("batches", 503, { error: "archive_unavailable" }, { "Retry-After": "120" }, 1);
  const waits = [];
  for (let attempt = 0; attempt < 12 && t.server.receipts.size < chain.length; attempt += 1) {
    const report = await t.pass({ background: true });
    if (report.status === "backoff") {
      const calls = t.server.calls.length;
      assert.equal((await t.pass({ background: true })).status, "backoff");
      assert.equal(t.server.calls.length, calls, "no calls while backing off");
      t.time.advance(report.retryInMs);
      continue;
    }
    if (report.status === "retry") waits.push(report.retryInMs);
    await t.check("attempt " + attempt);
    t.time.advance(1000);
  }
  assert.ok(waits.length >= 5, "each failed pass backed off: " + waits);
  assert.ok(waits[0] >= 30_000, "Retry-After honoured");
  assert.ok(waits[2] >= waits[1], "the wait grows");
  // The 503 on a download is transient: that pass retries rather than skipping the batch.
  t.time.advance(601_000);
  await t.pass();
  assert.equal(t.server.receipts.size, chain.length);
  assert.equal(t.state().failures, 0);
  await t.check("done");
}));

test("truncated bodies and checksum mismatches are never stored or acked; the healthy batches still are", () => withSetup({}, async (t) => {
  const hourly = t.server.add(makeChain({ count: 3 }));
  const raw = t.server.add(makeChain({ dataset: "ah-raw", count: 3, market: "eu-9-horde", source: "addon_scan" }));
  t.server.corrupt.set(hourly[1].batchId, "truncate");
  t.server.corrupt.set(raw[0].batchId, "flip");
  t.server.corrupt.set(raw[2].batchId, "wrong");
  const report = await t.pass();
  assert.ok(report.skipped.length >= 2, JSON.stringify(report.skipped));
  for (const batch of [hourly[1], raw[0], raw[2]]) assert.ok(!t.server.receipts.has(batch.batchId), "corrupt " + batch.batchId + " never acked");
  assert.ok(t.server.receipts.has(hourly[0].batchId));
  await t.check("corrupt");
  t.server.corrupt.clear();
  t.time.advance(601_000);
  await t.pass();
  assert.equal(t.server.receipts.size, t.server.order.length);
  await t.check("repaired");
}));

test("a device revoked mid-pass halts at once; what was stored stays pending, never acked; background makes no calls", () => withSetup({}, async (t) => {
  t.server.add(makeChain({ count: 6 }));
  const report = await t.pass({ maxBatches: 6, progress: (event) => { if (event.stage === "stored") t.server.revoked = true; } });
  assert.equal(report.status, "halted");
  assert.equal(t.server.receipts.size, 0);
  assert.equal(t.state().pendingAcks.length, 1, "the verified batch is kept, its ack pending");
  await t.check("revoked");
  const calls = t.server.calls.length;
  assert.equal((await t.pass({ background: true })).status, "halted");
  assert.equal(t.server.calls.length, calls, "a halted background service makes no calls");
  // Re-granted (gw archive enable runs a foreground pass): the pending ack goes first.
  t.server.revoked = false;
  t.time.advance(601_000);
  const resumed = await t.pass();
  assert.equal(resumed.status, "ok");
  assert.equal(t.server.receipts.size, 6);
  await t.check("re-granted");
}));

test("a malformed manifest during gap repair stores nothing out of order; a sound one repairs in sequence", () => withSetup({}, async (t) => {
  const chain = t.server.add(makeChain({ count: 4 }));
  t.server.malformedManifest = true;
  t.server.forcedLeases = [chain[3].batchId];
  const report = await t.pass({ maxBatches: 1 });
  assert.equal(report.skipped.length, 1);
  assert.equal(localHeaders(t.root).size, 0, "nothing stored");
  assert.equal(t.server.receipts.size, 0);
  await t.check("malformed");
  t.server.malformedManifest = false;
  t.server.forcedLeases = [chain[3].batchId];
  t.time.advance(601_000);
  const repaired = await t.pass({ maxBatches: 1 });
  assert.equal(repaired.gapFilled, 3);
  assert.deepEqual([...localHeaders(t.root).values()].map((header) => header.sequence).sort(), [1, 2, 3, 4]);
  assert.equal(t.server.receipts.size, 4);
  await t.check("repaired");
}));

test("a legacy ZIP imported twice attests once and never disturbs the v2 replica", () => withSetup({}, async (t) => {
  t.server.add(makeChain({ count: 2 }));
  await t.pass();
  const transfer = await makeLegacyTransfer(t.directory);
  const zip = path.join(t.directory, "history.zip");
  fs.writeFileSync(zip, zipDirectory(transfer, { prefix: "transfer-01/" }));
  const first = await importLegacyArchive({ config: t.config, source: zip, fetchImpl: t.server.fetch, now: t.time.now });
  assert.equal(first.attested, true);
  const attestations = t.server.attestations.length;
  assert.ok(attestations > 0);
  const v2 = [...localHeaders(t.root).keys()].sort();
  const second = await importLegacyArchive({ config: t.config, source: zip, fetchImpl: t.server.fetch, now: t.time.now });
  assert.equal(second.importId, first.importId);
  assert.equal(second.alreadyImported, true);
  assert.equal(t.server.attestations.length, attestations, "not attested twice");
  assert.deepEqual([...localHeaders(t.root).keys()].sort(), v2, "the v2 replica is untouched");
  assert.equal(t.server.count("batches"), 2, "the import downloads nothing");
  const after = await t.pass();
  assert.equal(after.status, "ok");
  await t.check("imported twice");
}));

test("a disabled installation makes zero archive calls while telemetry and wishlist sync run normally", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "gw-lifecycle-off-"));
  try {
    const savedVariablesPath = path.join(directory, "Guildweaver.lua");
    fs.copyFileSync(new URL("../fixtures/savedvariables/schema4.lua", import.meta.url), savedVariablesPath);
    const addonPath = path.join(directory, "AddOns", "Guildweaver");
    fs.mkdirSync(path.join(addonPath, "Data"), { recursive: true });
    const config = { holdfastUrl: "https://holdfast.example", telemetryEndpoint: "https://holdfast.example/api/bridge/telemetry", deviceToken: "gwd_secret",
      credentialsPath: path.join(directory, "credentials.json"), dataDirectory: directory, savedVariablesPath, addonPath, wowRoot: null, pollIntervalMs: 1000,
      questSyncIntervalMs: Number.MAX_SAFE_INTEGER, lootSyncIntervalMs: 60_000, statePath: path.join(directory, "state.json"),
      archive: { settingsPath: path.join(directory, "archive-settings.json"), root: path.join(directory, "archive") } };
    const urls = [];
    const fetchImpl = async (url, init = {}) => {
      urls.push(String(url));
      if (String(url).endsWith("/api/bridge/loot/snapshot")) {
        return new Response(JSON.stringify({ schemaVersion: 1, generatedAt: 1791761400, revision: 1, digest: "digest0000000001", characters: [], boe: { floorCopper: 10000, maxAgeSeconds: 259200, markets: {} } }),
          { status: 200, headers: { "Content-Type": "application/json", ETag: "\"digest0000000001\"" } });
      }
      if (String(url).endsWith("/api/bridge/telemetry")) return new Response(JSON.stringify({ status: "accepted" }), { status: 202, headers: { "Content-Type": "application/json" } });
      return new Response(JSON.stringify({}), { status: 200, headers: { "Content-Type": "application/json" } });
    };
    let timers = 0;
    const service = createReplicationService({ config, fetchImpl, setTimer: () => { timers += 1; return null; }, statfs: () => { throw new Error("no disk work"); } });
    assert.equal(service.start(), false);
    assert.deepEqual(await runReplicationPass({ config, fetchImpl }), { status: "disabled" });
    let clock = 1_000_000;
    for (let cycle = 0; cycle < 3; cycle += 1) {
      clock += 61_000;
      const result = await fixtureSyncOnce(config, { fetchImpl, log: () => {}, now: () => clock, fileCache: new Map() });
      if (cycle === 0) assert.ok(result.telemetrySent >= 1, JSON.stringify(result));
    }
    await service.stop();
    assert.ok(urls.some((url) => url.endsWith("/api/bridge/telemetry")), "telemetry was sent");
    assert.ok(urls.some((url) => url.endsWith("/api/bridge/loot/snapshot")), "wishlists were synced");
    assert.equal(urls.filter((url) => url.includes("/archive")).length, 0, "zero archive calls");
    assert.equal(timers, 0);
    assert.equal(fs.existsSync(path.join(directory, "archive")), false, "no archive root created");
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("a long absence catches up across bounded background passes, in order, with nothing acked that is not on disk", () => withSetup({}, async (t) => {
  // Three weeks of batches over three partitions.
  t.server.add(makeChain({ count: 40, recordsPer: 1 }));
  t.server.add(makeChain({ dataset: "ah-raw", count: 25, recordsPer: 1, source: "addon_scan" }));
  t.server.add(makeChain({ dataset: "ah-daily", count: 10, recordsPer: 1, market: "eu-9-horde" }));
  const total = t.server.order.length;
  let passes = 0;
  while (t.server.receipts.size < total && passes < 20) {
    const report = await t.pass({ background: true });
    passes += 1;
    assert.equal(report.status, "ok", JSON.stringify(report.errors));
    assert.ok(report.downloaded + report.gapFilled <= 32, "bounded per pass (" + report.downloaded + ")");
    if (t.server.receipts.size < total) assert.equal(report.more, true);
    t.time.advance(1000);
  }
  assert.equal(t.server.receipts.size, total);
  assert.ok(passes >= Math.ceil(total / 32));
  assert.equal(t.acks(), total, "every ack checked durable when it was received");
  await t.check("caught up");
}));

// A v1 held transfer (gw archive pull-all) of one market.
async function makeLegacyTransfer(root) {
  const credentialsPath = path.join(root, "v1-credentials.json");
  fs.writeFileSync(credentialsPath, JSON.stringify({ deviceToken: "v1-token" }));
  const directory = path.join(root, "transfer-01");
  const holdId = "00000000-0000-0000-0000-0000000000aa";
  const datasets = ["market-current", "market-hourly", "market-daily", "market-weekly", "market-monthly-all"];
  const period = { "market-hourly": ["hour", 492000], "market-daily": ["day", "2026-11-27"], "market-weekly": ["week", "2026-11-23"], "market-monthly-all": ["month", "2026-11-01"] };
  const status = { enabled: true, hold: { id: holdId }, marketsTruncated: false, datasets, markets: [{ key: "us-1234-alliance" }] };
  const rows = (dataset) => (dataset === "market-current" ? [{ market_key: "us-1234-alliance", item_key: "i:1", source_type: "official_api", min_low: 5 }]
    : Array.from({ length: 4 }, (_, i) => ({ market_key: "us-1234-alliance", item_key: "i:" + i, source_type: "official_api", [period[dataset][0]]: period[dataset][1], samples: 2, min_low: 100 + i })));
  const fetchImpl = async (url, options) => {
    if (url.endsWith("/status")) return new Response(JSON.stringify(status));
    if (options.method === "DELETE") return new Response(null, { status: 204 });
    const query = JSON.parse(options.body);
    const batch = { schemaVersion: 1, dataset: query.dataset, market: query.market, holdId: query.holdId, cursor: query.cursor ?? null, nextCursor: null, rows: rows(query.dataset) };
    return new Response(JSON.stringify({ ticket: "00000000-0000-0000-0000-0000000000bb", status: "ready", result: { batch, sha256: createHash("sha256").update(JSON.stringify(batch)).digest("hex") } }));
  };
  const report = await runArchiveCommand({ holdfastUrl: BASE_URL, credentialsPath }, ["pull-all", "--dir", directory], { fetchImpl, log: () => {} });
  assert.equal(report.complete, true);
  return directory;
}
