import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runArchiveCommand } from "../src/archive.js";
import { createArchiveProgress } from "../src/cli/archiveProgress.js";
import { readArchiveSettings } from "../src/archive/settings.js";
import { BASE_URL, TOKEN, createFakeArchiveServer, makeChain } from "../testSupport/edgeReplicaServer.js";

const roomy = () => ({ bavail: 100_000_000, bsize: 4096 });

function setup() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "gw-archive-cli-"));
  const credentialsPath = path.join(directory, "credentials.json");
  fs.writeFileSync(credentialsPath, JSON.stringify({ deviceToken: TOKEN }));
  const config = { holdfastUrl: BASE_URL, credentialsPath, dataDirectory: directory, archive: { reserveBytes: 0, root: path.join(directory, "archive"), settingsPath: path.join(directory, "archive-settings.json") } };
  const server = createFakeArchiveServer();
  const agentCalls = [];
  const options = { fetchImpl: server.fetch, log: () => {}, statfs: roomy, notifyAgent: async (_config, args) => { agentCalls.push(args); return "notified"; } };
  const run = (args, extra = {}) => runArchiveCommand(config, args, { ...options, ...extra });
  return { directory, config, server, agentCalls, run, root: path.join(directory, "archive"), cleanup: () => fs.rmSync(directory, { recursive: true, force: true }) };
}

test("archive enable and disable persist the setting and tell the running agent", async () => {
  const t = setup();
  try {
    assert.equal(readArchiveSettings(t.config).enabled, false);
    const enabled = await t.run(["enable", "--root", path.join(t.directory, "replica")]);
    assert.equal(enabled.enabled, true);
    assert.equal(enabled.root, path.join(t.directory, "replica"));
    assert.equal(readArchiveSettings(t.config).enabled, true);
    assert.deepEqual(t.agentCalls, [["reload"]]);
    const disabled = await t.run(["disable"]);
    assert.equal(disabled.enabled, false);
    assert.equal(readArchiveSettings(t.config).enabled, false);
    assert.equal(readArchiveSettings(t.config).root, path.join(t.directory, "replica"));
    assert.equal(t.agentCalls.length, 2);
    await assert.rejects(t.run(["disable", "--root", "x"]), /Use archive disable/);
    await assert.rejects(t.run(["sync"]), /disabled\. Run gw archive enable/);
    assert.equal(t.server.calls.length, 0);
  } finally { t.cleanup(); }
});

test("archive status while disabled makes only the existing v1 call and creates nothing", async () => {
  const t = setup();
  try {
    let calls = 0;
    const fetchImpl = async (url) => { calls++; assert.ok(url.endsWith("/api/bridge/archive/status")); return new Response(JSON.stringify({ enabled: false })); };
    const report = await t.run(["status"], { fetchImpl });
    assert.equal(calls, 1);
    assert.equal(report.replication.enabled, false);
    assert.match(report.replication.hint, /gw archive enable/);
    assert.equal(fs.existsSync(t.root), false);
  } finally { t.cleanup(); }
});

test("archive sync, status and verify cover the whole local replica", async () => {
  const t = setup();
  try {
    t.server.add(makeChain({ count: 3 }));
    await t.run(["enable"]);
    const events = [];
    const sync = await t.run(["sync"], { progress: (event) => events.push(event.stage) });
    assert.equal(sync.complete, true);
    assert.equal(sync.downloaded, 3);
    assert.ok(events.includes("synced"));
    t.server.add(makeChain({ market: "other", count: 2 }));
    const status = await t.run(["status"]);
    assert.equal(status.enabled, true);
    assert.equal(status.root, t.root);
    assert.equal(status.replicaId, "rep_test_1");
    assert.equal(status.batches, 3);
    assert.equal(status.server.outstandingBatches, 2);
    assert.equal(status.diskFreeBytes, 409_600_000_000);
    assert.ok(status.lastSyncAt);
    assert.equal(status.lastError, null);
    const verify = await t.run(["verify"]);
    assert.equal(verify.complete, true);
    assert.equal(verify.batches, 3);
    const manifest = fs.readdirSync(path.join(t.root, "v2", "ah-hourly", "official_api"))[0];
    const month = path.join(t.root, "v2", "ah-hourly", "official_api", manifest, "2026-11");
    const file = path.join(month, fs.readdirSync(month)[0]);
    const bytes = fs.readFileSync(file); bytes[20] ^= 0xff; fs.writeFileSync(file, bytes);
    assert.equal((await t.run(["verify"])).complete, false);
    // A revoked device reports an actionable error; enable clears the halt.
    t.server.revoked = true;
    const halted = await t.run(["sync"]);
    assert.equal(halted.complete, false);
    const after = await t.run(["status"]);
    assert.match(after.hint, /research-device permission/);
    await t.run(["enable"]);
    assert.equal((await t.run(["status"])).halted, null);
  } finally { t.cleanup(); }
});

test("archive verify --dir keeps v1 behavior and unknown verbs are rejected", async () => {
  const t = setup();
  try {
    await assert.rejects(t.run(["verify", "--dir", path.join(t.directory, "missing")]), /ENOENT/);
    await assert.rejects(t.run(["frobnicate"]), /Use archive status, sync, verify/);
    await assert.rejects(t.run(["import"]), /Use archive import/);
    await assert.rejects(t.run(["verify"]), /No local archive/);
  } finally { t.cleanup(); }
});

test("archive progress renders replica stages", () => {
  let out = "";
  const renderer = createArchiveProgress({ stream: { isTTY: false, write: (text) => { out += text; } } });
  renderer.show({ stage: "stored", dataset: "ah-hourly", market: "m", sequence: 1, records: 2, bytes: 2048, batchId: "b2_x" });
  renderer.show({ stage: "skipped", batchId: "b2_abc", message: "checksum" });
  renderer.show({ stage: "synced", downloaded: 1, acked: 1 });
  renderer.finish();
  assert.match(out, /Verified and stored/);
  assert.match(out, /Skipped/);
  assert.match(out, /sync pass complete/);
});

test("gw archive lists the replica verbs", () => {
  const entry = fileURLToPath(new URL("../src/gw.js", import.meta.url));
  const result = spawnSync(process.execPath, [entry, "archive"], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  for (const verb of ["enable", "disable", "sync", "verify", "import"]) assert.match(result.stdout, new RegExp("gw archive " + verb));
});
