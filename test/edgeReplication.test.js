import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig } from "../src/config.js";
import { createReplicationService, runReplicationPass, backoffMs } from "../src/archive/replication.js";
import { marketSlug, verifyStore, openStore } from "../src/archive/store.js";
import { readArchiveSettings, writeArchiveSettings } from "../src/archive/settings.js";
import { fixtureSyncOnce } from "../testSupport/telemetryReceipt.js";
import { BASE_URL, TOKEN, createFakeArchiveServer, makeChain } from "../testSupport/edgeReplicaServer.js";

const roomy = () => ({ bavail: 100_000_000, bsize: 4096 });

function setup({ enabled = true, reserveBytes = 0, ...archive } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "gw-edge-"));
  const credentialsPath = path.join(directory, "credentials.json");
  fs.writeFileSync(credentialsPath, JSON.stringify({ deviceToken: TOKEN }));
  const root = path.join(directory, "archive root");
  const config = { holdfastUrl: BASE_URL, credentialsPath, dataDirectory: directory,
    archive: { enabled, root, reserveBytes, settingsPath: path.join(directory, "archive-settings.json"), ...archive } };
  let clock = Date.parse("2026-11-28T12:00:00.000Z");
  const time = { now: () => clock, advance: (ms) => { clock += ms; } };
  const server = createFakeArchiveServer({ now: time.now });
  const pass = (options = {}) => runReplicationPass({ config, fetchImpl: server.fetch, statfs: roomy, now: time.now, random: () => 0.5, isWowRunning: () => false, version: "0.9.0-test", ...options });
  const cleanup = () => fs.rmSync(directory, { recursive: true, force: true });
  return { directory, root, config, server, pass, time, cleanup };
}

function listFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => path.relative(dir, path.join(entry.parentPath ?? entry.path, entry.name)).split(path.sep).join("/")).sort();
}
const state = (root) => JSON.parse(fs.readFileSync(path.join(root, "state", "sync.json"), "utf8"));
const manifestLines = (root, market = "us-1234-alliance", dataset = "ah-hourly", source = "official_api") =>
  fs.readFileSync(path.join(root, "v2", dataset, source, marketSlug(market), "manifest.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));

test("replication is off by default and a disabled service does no network or disk work", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "gw-edge-off-"));
  try {
    const configPath = path.join(directory, "guildweaver-bridge.json");
    fs.writeFileSync(configPath, JSON.stringify({ holdfastUrl: BASE_URL }));
    const config = { ...loadConfig(configPath), dataDirectory: directory };
    config.archive = { ...config.archive, settingsPath: path.join(directory, "archive-settings.json"), root: path.join(directory, "archive") };
    assert.equal(readArchiveSettings(config).enabled, false);
    let calls = 0, timers = 0;
    const fetchImpl = async () => { calls++; return new Response("{}"); };
    const service = createReplicationService({ config, fetchImpl, setTimer: () => { timers++; return null; }, statfs: () => { throw new Error("statfs must not run"); } });
    assert.equal(service.start(), false);
    assert.equal(timers, 0);
    assert.deepEqual(await runReplicationPass({ config, fetchImpl }), { status: "disabled" });
    await service.stop();
    assert.equal(calls, 0);
    assert.equal(fs.existsSync(path.join(directory, "archive")), false);
    assert.deepEqual(fs.readdirSync(directory).sort(), ["guildweaver-bridge.json"]);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("archive root follows config, then GUILDWEAVER_DATA_ROOT, then the app data directory; enable persists", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "gw-edge-root-"));
  try {
    const config = { dataDirectory: directory, archive: { settingsPath: path.join(directory, "s.json") } };
    assert.equal(readArchiveSettings(config, { env: {} }).root, path.join(directory, "archive"));
    assert.equal(readArchiveSettings(config, { env: { GUILDWEAVER_DATA_ROOT: path.join(directory, "data") } }).root, path.join(directory, "data", "archive"));
    assert.equal(readArchiveSettings({ ...config, archive: { ...config.archive, root: path.join(directory, "x") } }, { env: { GUILDWEAVER_DATA_ROOT: "/elsewhere" } }).root, path.join(directory, "x"));
    writeArchiveSettings(config, { enabled: true });
    assert.equal(readArchiveSettings(config).enabled, true);
    writeArchiveSettings(config, { enabled: false });
    assert.equal(readArchiveSettings(config).enabled, false);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("a pass downloads, verifies, stores in the documented layout, then acknowledges", async () => {
  const t = setup();
  try {
    const chain = t.server.add(makeChain({ count: 3 }));
    t.server.add(makeChain({ dataset: "ah-raw", market: "eu/Ä 9:x", source: "addon_scan", count: 1 }));
    const events = [];
    const result = await t.pass({ progress: (event) => events.push(event.stage) });
    assert.equal(result.status, "ok", JSON.stringify(result));
    assert.equal(result.downloaded, 4);
    assert.equal(result.acked, 4);
    assert.equal(t.server.receipts.size, 4);
    assert.ok(events.includes("stored") && events.includes("acked"));
    const files = listFiles(t.root);
    assert.ok(files.includes("README.md") && files.includes("replica.json") && files.includes("state/sync.json"));
    const slug = marketSlug("us-1234-alliance");
    assert.ok(files.includes(`v2/ah-hourly/official_api/${slug}/2026-11/000000001-${chain[0].batchId}.json.gz`));
    assert.ok(files.includes(`v2/ah-hourly/official_api/${slug}/manifest.jsonl`));
    assert.ok(files.some((file) => file.startsWith("v2/ah-raw/addon_scan/eu___9_x-")));
    assert.deepEqual(manifestLines(t.root).map((line) => line.sequence), [1, 2, 3]);
    assert.equal(JSON.parse(fs.readFileSync(path.join(t.root, "replica.json"), "utf8")).replicaId, "rep_test_1");
    assert.equal(t.server.heartbeats[0].protocol, "gw-archive/2");
    assert.equal(t.server.heartbeats[0].bridgeVersion, "0.9.0-test");
    const saved = state(t.root);
    assert.deepEqual(saved.pendingAcks, []);
    assert.equal(saved.batches, 4);
    assert.equal(listFiles(path.join(t.root, "tmp")).length, 0);
    const verified = await verifyStore(t.root);
    assert.equal(verified.ok, true, verified.errors.join("; "));
    assert.equal(verified.batches, 4);
    assert.equal(verified.records, 8);
    const again = await t.pass();
    assert.equal(again.downloaded, 0);
    assert.equal(t.server.count("batches"), 4);
  } finally { t.cleanup(); }
});

test("market slugs are filesystem-safe and collision-proof", () => {
  const a = marketSlug("a/b"), b = marketSlug("a_b"), c = marketSlug("CON"), d = marketSlug("..\\x:y*");
  assert.notEqual(a, b);
  for (const slug of [a, b, c, d]) assert.match(slug, /^[A-Za-z0-9_-]+-[a-f0-9]{16}$/);
  assert.notEqual(marketSlug("x".repeat(70) + "1"), marketSlug("x".repeat(70) + "2"));
});

test("a lost ack response is re-acked from disk on the next pass without re-downloading", async () => {
  const t = setup();
  try {
    t.server.add(makeChain({ count: 2 }));
    t.server.loseAckResponses = 1;
    const first = await t.pass();
    assert.equal(first.status, "retry");
    assert.equal(state(t.root).pendingAcks.length, 2);
    assert.equal(t.server.receipts.size, 2); // server recorded them; the response was lost
    t.time.advance(10 * 60_000);
    const second = await t.pass();
    assert.equal(second.status, "ok");
    assert.equal(second.acked, 2);
    assert.equal(state(t.root).pendingAcks.length, 0);
    assert.equal(t.server.count("batches"), 2);
  } finally { t.cleanup(); }
});

test("restart after persist but before ack re-acks the persisted batch without downloading it", async () => {
  const t = setup();
  try {
    const chain = t.server.add(makeChain({ count: 2 }));
    t.server.fail("acks", 503, { error: "archive_busy", retryAfterSeconds: 30 }, {}, 1);
    const first = await t.pass();
    assert.equal(first.status, "retry");
    assert.ok(first.retryInMs >= 30_000);
    assert.equal(t.server.receipts.size, 0);
    // Simulate a crash that lost the pending-ack checkpoint as well.
    const saved = state(t.root);
    fs.writeFileSync(path.join(t.root, "state", "sync.json"), JSON.stringify({ ...saved, pendingAcks: [], nextAttemptAt: null }));
    t.time.advance(11 * 60_000); // leases expired; the server re-leases both batches
    const second = await t.pass();
    assert.equal(second.status, "ok", JSON.stringify(second));
    assert.equal(second.duplicates, 2);
    assert.equal(second.downloaded, 0);
    assert.deepEqual([...t.server.receipts.keys()].sort(), chain.map((b) => b.batchId).sort());
    assert.equal(t.server.count("batches"), 2);
    assert.equal(manifestLines(t.root).length, 2);
  } finally { t.cleanup(); }
});

test("a duplicate lease of a stored batch is verified from disk and acked, never stored twice", async () => {
  const t = setup();
  try {
    const chain = t.server.add(makeChain({ count: 2 }));
    await t.pass();
    const before = listFiles(t.root).filter((f) => f.startsWith("v2/"));
    t.server.forcedLeases = [chain[0].batchId];
    const result = await t.pass();
    assert.equal(result.duplicates, 1);
    assert.equal(result.acked, 1);
    assert.equal(t.server.count("batches"), 2);
    assert.deepEqual(listFiles(t.root).filter((f) => f.startsWith("v2/")), before);
    assert.equal(manifestLines(t.root).length, 2);
  } finally { t.cleanup(); }
});

test("corrupt, truncated, wrong, dropped and oversized downloads are rejected, never stored and never acked", async () => {
  for (const mode of ["truncate", "flip", "wrong", "oversize", "drop"]) {
    const t = setup();
    try {
      const chain = t.server.add(makeChain({ count: 1 }));
      t.server.add(makeChain({ market: "other", count: 1 }));
      t.server.corrupt.set(chain[0].batchId, mode);
      const result = await t.pass();
      assert.equal(t.server.receipts.has(chain[0].batchId), false, mode);
      assert.equal(listFiles(path.join(t.root, "tmp")).length, 0, mode);
      assert.equal(fs.existsSync(path.join(t.root, "v2", "ah-hourly", "official_api", marketSlug("us-1234-alliance"))), false, mode);
      if (mode !== "drop") {
        assert.equal(result.skipped[0].batchId, chain[0].batchId, mode);
        assert.ok(["checksum_mismatch", "count_mismatch", "batch_too_large", "invalid_request"].includes(result.skipped[0].code), mode + " " + result.skipped[0].code);
      } else assert.equal(result.status, "retry");
      t.server.corrupt.clear();
      t.time.advance(11 * 60_000);
      const healed = await t.pass();
      assert.equal(healed.status, "ok", mode);
      assert.equal(t.server.receipts.size, 2, mode);
      assert.equal((await verifyStore(t.root)).ok, true, mode);
    } finally { t.cleanup(); }
  }
});

test("a sequence gap is repaired from the website manifest in order, never skipped", async () => {
  const t = setup();
  try {
    const chain = t.server.add(makeChain({ count: 4 }));
    t.server.forcedLeases = [chain[3].batchId];
    const result = await t.pass({ maxBatches: 1 });
    assert.equal(result.status, "ok", JSON.stringify(result));
    assert.equal(result.gapFilled, 3);
    assert.deepEqual(manifestLines(t.root).map((line) => line.sequence), [1, 2, 3, 4]);
    assert.equal(t.server.count("manifest"), 1);
    assert.equal(t.server.receipts.size, 4);
    assert.equal((await verifyStore(t.root)).ok, true);
  } finally { t.cleanup(); }
});

function attestedImport(root) {
  const dir = path.join(root, "legacy", "l1_" + "a".repeat(40));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "attestation.json"), JSON.stringify({ schemaVersion: 1, complete: true, totals: { matched: 4 } }));
}
const attestedId = (n) => "at_" + String(n).repeat(40).slice(0, 40);

test("batches held through the legacy import are recorded in sequence, never downloaded again", async () => {
  const t = setup();
  try {
    const chain = t.server.add(makeChain({ count: 4 }));
    attestedImport(t.root);
    t.server.attested.set(chain[0].batchId, attestedId(1));
    t.server.attested.set(chain[1].batchId, attestedId(2));
    const result = await t.pass();
    assert.equal(result.status, "ok", JSON.stringify(result));
    assert.equal(result.heldByLegacy, 2);
    assert.equal(t.server.count("batches/" + chain[0].batchId), 0, "attested batch 1 is not downloaded");
    assert.equal(t.server.count("batches/" + chain[1].batchId), 0, "attested batch 2 is not downloaded");
    const lines = manifestLines(t.root);
    assert.deepEqual(lines.map((line) => [line.sequence, line.heldBy ?? "v2"]), [[1, "legacy"], [2, "legacy"], [3, "v2"], [4, "v2"]]);
    assert.equal(lines[0].receiptId, attestedId(1));
    assert.deepEqual([...t.server.receipts.keys()].sort(), [chain[2].batchId, chain[3].batchId].sort(), "only downloaded batches are acked");
    const verified = await verifyStore(t.root);
    assert.equal(verified.ok, true, JSON.stringify(verified.errors));
    assert.equal(verified.heldByLegacy, 2);
    assert.equal(verified.batches, 2);
    // A later pass changes nothing.
    const again = await t.pass();
    assert.equal(again.heldByLegacy, 0);
    assert.equal(manifestLines(t.root).length, 4);
  } finally { t.cleanup(); }
});

test("an attested receipt without a completed local import is downloaded normally", async () => {
  const t = setup();
  try {
    const chain = t.server.add(makeChain({ count: 3 }));
    t.server.attested.set(chain[0].batchId, attestedId(1));
    t.server.forcedLeases = [chain[2].batchId];
    const result = await t.pass({ maxBatches: 1 });
    assert.equal(result.status, "ok", JSON.stringify(result));
    assert.equal(result.heldByLegacy, 0);
    assert.equal(result.gapFilled, 2);
    assert.ok(manifestLines(t.root).every((line) => line.heldBy === undefined));
  } finally { t.cleanup(); }
});

test("an unrepairable gap or malformed website manifest stores nothing out of order", async () => {
  const t = setup();
  try {
    const chain = t.server.add(makeChain({ count: 3 }));
    t.server.serveWithoutLease = false;
    t.server.forcedLeases = [chain[2].batchId];
    const refused = await t.pass({ maxBatches: 1 });
    assert.equal(refused.skipped[0].batchId, chain[2].batchId);
    assert.equal(t.server.receipts.size, 0);
    assert.equal(fs.existsSync(path.join(t.root, "v2", "ah-hourly")), false);
    t.server.malformedManifest = true;
    t.server.forcedLeases = [chain[2].batchId];
    const malformed = await t.pass({ maxBatches: 1 });
    assert.equal(malformed.skipped[0].code, "manifest_malformed");
    assert.equal(t.server.receipts.size, 0);
    t.server.malformedManifest = false;
    t.time.advance(11 * 60_000);
    const resumed = await t.pass();
    assert.equal(resumed.status, "ok");
    assert.deepEqual(manifestLines(t.root).map((line) => line.sequence), [1, 2, 3]);
  } finally { t.cleanup(); }
});

test("insufficient disk space stops downloads but keeps heartbeating and reports an actionable error", async () => {
  const t = setup({ reserveBytes: 10 * 1024 ** 3 });
  try {
    t.server.add(makeChain({ count: 2 }));
    const full = () => ({ bavail: 1000, bsize: 4096 });
    const result = await t.pass({ statfs: full });
    assert.equal(result.diskFull, true);
    assert.equal(t.server.count("leases"), 0);
    assert.equal(t.server.count("batches"), 0);
    assert.equal(t.server.heartbeats[0].freeBytes, 4_096_000);
    assert.equal(state(t.root).lastError.code, "disk_full");
    assert.match(state(t.root).lastError.message, /reserve/);
    await t.pass({ statfs: full, background: true });
    assert.equal(t.server.heartbeats.length, 2);
    const ok = await t.pass({ statfs: roomy });
    assert.equal(ok.downloaded, 2);
    assert.equal(state(t.root).lastError, null);
  } finally { t.cleanup(); }
});

test("a revoked device halts replication; background passes then make no calls until re-enabled", async () => {
  const t = setup();
  try {
    t.server.add(makeChain({ count: 1 }));
    t.server.revoked = true;
    const halted = await t.pass({ background: true });
    assert.equal(halted.status, "halted");
    assert.match(halted.halted.message, /revoked/);
    const calls = t.server.calls.length;
    t.time.advance(24 * 3600_000);
    assert.equal((await t.pass({ background: true })).status, "halted");
    assert.equal(t.server.calls.length, calls);
    t.server.revoked = false;
    const foreground = await t.pass();
    assert.equal(foreground.status, "ok");
    assert.equal(t.server.receipts.size, 1);
  } finally { t.cleanup(); }
});

test("protocol_unsupported disables sync with an update instruction until the bridge version changes", async () => {
  const t = setup();
  try {
    t.server.protocolUnsupported = true;
    const result = await t.pass({ background: true });
    assert.equal(result.status, "halted");
    assert.match(result.halted.message, /gw update bridge/);
    const calls = t.server.calls.length;
    await t.pass({ background: true });
    assert.equal(t.server.calls.length, calls);
    t.server.protocolUnsupported = false;
    assert.equal((await t.pass({ background: true, version: "0.9.1" })).status, "ok");
  } finally { t.cleanup(); }
});

test("503 and 429 back off with jitter honoring Retry-After; background waits it out", async () => {
  const t = setup();
  try {
    t.server.fail("heartbeat", 429, { error: "rate_limited" }, { "Retry-After": "120" });
    const first = await t.pass({ background: true });
    assert.equal(first.status, "retry");
    assert.ok(first.retryInMs >= 120_000);
    const calls = t.server.calls.length;
    const waiting = await t.pass({ background: true });
    assert.equal(waiting.status, "backoff");
    assert.equal(t.server.calls.length, calls);
    t.time.advance(first.retryInMs);
    assert.equal((await t.pass({ background: true })).status, "ok");
    assert.equal(backoffMs(1, () => 0), 1000);
    assert.equal(backoffMs(1, () => 1), 3000);
    assert.equal(backoffMs(30, () => 0.5), 3_600_000);
    assert.equal(backoffMs(0, () => 0, 9000), 9000);
  } finally { t.cleanup(); }
});

test("shutdown mid-download leaves no partial file; stale tmp files are ignored and cleaned", async () => {
  const t = setup();
  try {
    const chain = t.server.add(makeChain({ count: 2 }));
    t.server.corrupt.set(chain[0].batchId, "stall");
    const controller = new AbortController();
    const running = t.pass({ signal: controller.signal, progress: (event) => { if (event.stage === "download") setTimeout(() => controller.abort(new Error("shutdown")), 20); } });
    const result = await running;
    assert.equal(result.status, "aborted");
    assert.equal(listFiles(path.join(t.root, "tmp")).length, 0);
    assert.equal(t.server.receipts.size, 0);
    fs.writeFileSync(path.join(t.root, "tmp", "leftover.part"), "partial");
    assert.equal((await verifyStore(t.root)).ignoredTmp, 1);
    assert.equal((await verifyStore(t.root)).ok, true);
    t.server.corrupt.clear();
    t.time.advance(11 * 60_000);
    assert.equal((await t.pass()).status, "ok");
    assert.equal(listFiles(path.join(t.root, "tmp")).length, 0);
    assert.equal(t.server.receipts.size, 2);
  } finally { t.cleanup(); }
});

test("a restarted bridge resumes from the local manifest; torn manifest tails are repaired", async () => {
  const t = setup();
  try {
    const first = t.server.add(makeChain({ count: 2 }));
    await t.pass();
    const manifest = path.join(t.root, "v2", "ah-hourly", "official_api", marketSlug("us-1234-alliance"), "manifest.jsonl");
    fs.appendFileSync(manifest, '{"batchId":"b2_trunc');
    t.server.add(makeChain({ count: 2, startSequence: 3, prevBatchId: first[1].batchId, seqStart: 200 }));
    const resumed = await t.pass();
    assert.equal(resumed.status, "ok", JSON.stringify(resumed));
    assert.equal(resumed.downloaded, 2);
    assert.deepEqual(manifestLines(t.root).map((line) => line.sequence), [1, 2, 3, 4]);
    assert.equal((await verifyStore(t.root)).ok, true);
  } finally { t.cleanup(); }
});

test("verify detects tampered files, malformed manifests, broken continuity and orphans", async () => {
  const t = setup();
  try {
    t.server.add(makeChain({ count: 3 }));
    await t.pass();
    const lines = manifestLines(t.root);
    const file = path.join(t.root, ...lines[1].file.split("/"));
    const bytes = fs.readFileSync(file);
    bytes[bytes.length - 12] ^= 0xff;
    fs.writeFileSync(file, bytes);
    const tampered = await verifyStore(t.root);
    assert.equal(tampered.ok, false);
    assert.match(tampered.errors.join("\n"), /batch 2/);
    // Local self-heal on re-lease: the damaged file is replaced by a verified copy.
    t.server.forcedLeases = [lines[1].batchId];
    await t.pass();
    assert.equal((await verifyStore(t.root)).ok, true);
    const manifest = path.join(t.root, "v2", "ah-hourly", "official_api", marketSlug("us-1234-alliance"), "manifest.jsonl");
    const original = fs.readFileSync(manifest, "utf8");
    fs.writeFileSync(manifest, original.split("\n").filter(Boolean).slice(0, 2).join("\n") + "\nnot json\n");
    const malformed = await verifyStore(t.root);
    assert.match(malformed.errors.join("\n"), /malformed manifest line 3/);
    assert.ok(malformed.orphans.some((orphan) => orphan.includes(lines[2].batchId)));
    // Sync refuses to extend a partition whose manifest is malformed.
    t.server.add(makeChain({ count: 1, startSequence: 4, prevBatchId: lines[2].batchId, seqStart: 300 }));
    const refused = await t.pass();
    assert.equal(refused.skipped[0].code, "manifest_malformed");
    fs.writeFileSync(manifest, [original.split("\n")[0], original.split("\n")[2]].join("\n") + "\n");
    assert.match((await verifyStore(t.root)).errors.join("\n"), /continuity broken at sequence 3/);
  } finally { t.cleanup(); }
});

test("WoW running pauses downloads in the background but foreground sync still runs", async () => {
  const t = setup();
  try {
    t.server.add(makeChain({ count: 1 }));
    const paused = await t.pass({ background: true, isWowRunning: () => true });
    assert.equal(paused.pausedForWow, true);
    assert.equal(t.server.count("leases"), 0);
    assert.equal(t.server.heartbeats.length, 1);
    assert.equal((await t.pass({ isWowRunning: () => true })).downloaded, 1);
  } finally { t.cleanup(); }
});

test("a blocked archive server does not delay a telemetry sync cycle", async () => {
  const t = setup({ startDelaySeconds: 0 });
  try {
    t.server.hang.add("heartbeat");
    let fired = 0;
    const service = createReplicationService({ config: t.config, fetchImpl: t.server.fetch, statfs: roomy, isWowRunning: () => false,
      setTimer: (fn) => { fired++; queueMicrotask(fn); return { unref() {} }; }, clearTimer: () => {} });
    assert.equal(service.start({ delayMs: 0 }), true);
    for (let waited = 0; t.server.count("heartbeat") === 0 && waited < 5000; waited += 10) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(service.status().running, true);
    assert.equal(t.server.count("heartbeat"), 1);

    const telemetryDir = path.join(t.directory, "wow", "SavedVariables");
    fs.mkdirSync(telemetryDir, { recursive: true });
    fs.copyFileSync(new URL("../fixtures/savedvariables/schema4.lua", import.meta.url), path.join(telemetryDir, "Guildweaver.lua"));
    const config = { holdfastUrl: "https://holdfast.example", telemetryEndpoint: "https://collector.example/v1/telemetry", deviceToken: "gwd_secret",
      savedVariablesPath: path.join(telemetryDir, "Guildweaver.lua"), wowRoot: null, pollIntervalMs: 3000, questSyncIntervalMs: Number.MAX_SAFE_INTEGER,
      statePath: path.join(t.directory, "bridge-state.json") };
    const started = Date.now();
    const result = await fixtureSyncOnce(config, { fetchImpl: async () => new Response(JSON.stringify({ status: "accepted" }), { headers: { "Content-Type": "application/json" } }), log: () => {} });
    assert.equal(result.telemetrySent, 1);
    assert.ok(Date.now() - started < 5000);
    assert.equal(service.status().running, true);
    await service.stop();
    assert.equal(service.status().running, false);
    assert.ok(fired >= 1);
  } finally { t.cleanup(); }
});

test("the scheduler runs passes on its own timer and stops cleanly", async () => {
  const t = setup();
  try {
    t.server.add(makeChain({ count: 2 }));
    const timers = [];
    const service = createReplicationService({ config: t.config, fetchImpl: t.server.fetch, statfs: roomy, now: t.time.now, random: () => 0.5, isWowRunning: () => false,
      setTimer: (fn, ms) => { const handle = { fn, ms, unref() {} }; timers.push(handle); return handle; }, clearTimer: (handle) => { handle.cleared = true; } });
    assert.equal(service.start(), true);
    assert.equal(timers[0].ms, 30_000);
    await timers[0].fn();
    assert.equal(t.server.receipts.size, 2);
    assert.equal(timers[1].ms, 60_000);
    writeArchiveSettings(t.config, { enabled: false });
    await timers[1].fn();
    assert.equal(timers.length, 2);
    assert.equal(service.status().active, false);
    writeArchiveSettings(t.config, { enabled: true });
    assert.equal(await service.reload(), true);
    await service.stop();
    assert.equal(timers.at(-1).cleared, true);
  } finally { t.cleanup(); }
});

test("an archive root bound to another website or replica is refused", async () => {
  const t = setup();
  try {
    t.server.add(makeChain({ count: 1 }));
    await t.pass();
    t.server.replicaId = "rep_other";
    const other = await t.pass();
    assert.equal(other.status, "halted");
    assert.match(other.halted.message, /belongs to replica/);
    const store = openStore(t.root);
    assert.throws(() => store.init({ website: "https://elsewhere.test" }), /belongs to/);
  } finally { t.cleanup(); }
});
