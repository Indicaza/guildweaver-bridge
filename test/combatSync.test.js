import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { runCombatPass } from "../src/combat/index.js";
import { batchId } from "../src/combat/summary.js";
import { DUNGEON, SOLO, quiet, setupCombat } from "../testSupport/combatTestSetup.js";

// The encounter fields of contract C1 (and holdfast's fixture), in order.
const ENCOUNTER_FIELDS = ["encounterKey", "startedAt", "endedAt", "durationMs", "kind", "tags", "outcome", "encounter", "zone", "dungeonRunId", "player", "party", "targets", "totals", "rates", "abilities", "incoming", "enemies", "auras", "resources", "sequence", "deathEvents", "completeness", "provenance"];
const KINDS = new Set(["boss", "dungeon_trash", "solo", "pvp", "unknown"]);
const OUTCOMES = new Set(["kill", "wipe", "death", "victory", "incomplete", "unknown"]);

// A collector that dedupes on Idempotency-Key like Holdfast's telemetry route
// and applies holdfast's 400 rules for combat_encounter_batch.
function createBackend() {
  const stored = new Map();
  const attempts = [];
  let mode = () => "ok";
  async function fetchImpl(url, request) {
    const body = JSON.parse(request.body);
    const key = request.headers["Idempotency-Key"];
    attempts.push({ url, key, body, headers: request.headers });
    const action = mode(body, attempts.length);
    if (action === "down") throw new TypeError("fetch failed");
    if (action === "error") return Response.json({ error: "telemetry_ingest_failed" }, { status: 500 });
    if (action === "paused") return Response.json({ error: "combat_ingestion_paused", outcome: "paused", source: "combat" }, { status: 423, headers: { "Retry-After": "900" } });
    if (action === "reject") return Response.json({ error: "invalid_combat_encounter_batch" }, { status: 400 });
    const payload = body.envelope?.payload;
    if (body.kind !== "event" || !body.envelope?.characterId || !/^cb-[0-9a-f]{16}$/.test(payload?.batchId || "") || !Array.isArray(payload.encounters) || !payload.encounters.length || payload.encounters.length > 25) {
      return Response.json({ error: "invalid_combat_encounter_batch" }, { status: 400 });
    }
    const duplicate = stored.has(key);
    if (!duplicate) stored.set(key, body);
    return Response.json({ status: duplicate ? "duplicate" : "created", recordId: [...stored.keys()].indexOf(key) + 1, receiptKey: key, streamKey: body.streamKey, revision: body.revision,
      combat: { status: "recorded", recorded: payload.encounters.length } }, { status: duplicate ? 200 : 201 });
  }
  return { fetchImpl, stored, attempts, setMode: (next) => { mode = next; } };
}

function pending(config) {
  return JSON.parse(fs.readFileSync(path.join(config.combat.directory, "state.json"), "utf8")).sync;
}

test("uploads one C1 batch through the telemetry transport and never resends it", async () => {
  const { config, cleanup } = setupCombat({ files: [DUNGEON] });
  const backend = createBackend();
  try {
    const result = await runCombatPass(config, { log: quiet, fetchImpl: backend.fetchImpl, manual: true });
    assert.equal(result.upload.batchesSent, 1);
    assert.equal(result.upload.encountersSent, 4);
    const [{ url, key, body, headers }] = backend.attempts;
    assert.equal(url, config.telemetryEndpoint);
    assert.equal(headers.Authorization, "Bearer gwd_fixture");
    assert.match(key, /^gw-[0-9a-f]{64}$/);
    const { envelope } = body;
    assert.equal(body.kind, "event");
    assert.equal(body.revision, 1);
    assert.equal(body.streamKey, `combat:character-rook:${envelope.payload.batchId}`);
    assert.equal(envelope.eventType, "combat_encounter_batch");
    assert.equal(envelope.payloadSchemaVersion, 1);
    assert.equal(envelope.characterId, "character-rook");
    assert.equal(envelope.installationId, "install-fixture");
    assert.equal(envelope.realm, "Live Realm");
    assert.equal(envelope.region, "us");
    assert.deepEqual(envelope.gameBuild, { version: "1.60.1", build: "71139" });
    assert.equal(envelope.addon.name, "guildweaver-bridge");
    assert.ok(Number.isInteger(envelope.capturedAt));
    const payload = envelope.payload;
    assert.deepEqual(payload.log, { combatLogVersion: 22, advanced: true, buildVersion: "1.60.1", projectId: 14 });
    const keys = payload.encounters.map((encounter) => encounter.encounterKey);
    assert.equal(payload.batchId, batchId("character-rook", keys));
    for (const encounter of payload.encounters) {
      assert.deepEqual(Object.keys(encounter), ENCOUNTER_FIELDS);
      assert.ok(KINDS.has(encounter.kind) && OUTCOMES.has(encounter.outcome));
      assert.equal(encounter.provenance, "observed");
      assert.ok(Number.isFinite(Date.parse(encounter.startedAt)));
      assert.ok(encounter.abilities.length <= 40 && encounter.incoming.length <= 20 && encounter.enemies.length <= 12 && encounter.auras.length <= 30);
    }
    assert.ok(!JSON.stringify(body).match(/Otherguy|Mender|Stabby|Player-4372-0B|Creature-0-/));

    const again = await runCombatPass(config, { log: quiet, fetchImpl: backend.fetchImpl, manual: true });
    assert.equal(again.upload.batchesSent, 0);
    assert.equal(backend.attempts.length, 1);
    assert.equal(pending(config).pending.length, 0);
  } finally { cleanup(); }
});

test("a failed batch is resent unchanged: same batchId and Idempotency-Key", async () => {
  const { config, cleanup } = setupCombat({ files: [DUNGEON] });
  const backend = createBackend();
  try {
    backend.setMode(() => "error");
    const failed = await runCombatPass(config, { log: quiet, fetchImpl: backend.fetchImpl, manual: true });
    assert.equal(failed.upload.status, "transient_failure");
    // New encounters arrive meanwhile; the outbox batch does not change.
    fs.copyFileSync(new URL(`../fixtures/combatlog/${SOLO}`, import.meta.url), path.join(path.dirname(config.combat.logsDirectory), "Logs", SOLO));
    const old = new Date(Date.now() - 1800_000);
    fs.utimesSync(path.join(config.combat.logsDirectory, SOLO), old, old);
    backend.setMode(() => "ok");
    const sent = await runCombatPass(config, { log: quiet, fetchImpl: backend.fetchImpl, manual: true });
    assert.equal(backend.attempts[1].key, backend.attempts[0].key);
    assert.equal(backend.attempts[1].body.envelope.payload.batchId, backend.attempts[0].body.envelope.payload.batchId);
    assert.equal(sent.upload.batchesSent, 2, "the retried batch, then one with the new encounters");
    assert.equal(backend.stored.size, 2);
  } finally { cleanup(); }
});

test("combat_ingestion_paused (423) backs off for Retry-After and keeps everything queued", async () => {
  const { config, cleanup } = setupCombat({ files: [DUNGEON] });
  const backend = createBackend();
  let clock = Date.now();
  const now = () => clock;
  try {
    backend.setMode(() => "paused");
    const paused = await runCombatPass(config, { log: quiet, fetchImpl: backend.fetchImpl, manual: true, now });
    assert.equal(paused.upload.status, "paused");
    const state = pending(config);
    assert.equal(state.pending.length, 4);
    assert.deepEqual(state.rejected, {});
    assert.ok(state.pausedUntil >= clock + 900_000);
    backend.setMode(() => "ok");
    clock += 60_000;
    assert.equal((await runCombatPass(config, { log: quiet, fetchImpl: backend.fetchImpl, manual: true, now })).upload.status, "paused");
    assert.equal(backend.attempts.length, 1, "no request while paused");
    clock += 900_000;
    const resumed = await runCombatPass(config, { log: quiet, fetchImpl: backend.fetchImpl, manual: true, now });
    assert.equal(resumed.upload.encountersSent, 4);
    assert.equal(backend.attempts[1].key, backend.attempts[0].key);
  } finally { cleanup(); }
});

test("a permanent rejection is recorded and not resent", async () => {
  const { config, cleanup } = setupCombat({ files: [DUNGEON] });
  const backend = createBackend();
  try {
    backend.setMode(() => "reject");
    const result = await runCombatPass(config, { log: quiet, fetchImpl: backend.fetchImpl, manual: true });
    assert.equal(result.upload.rejected, 1);
    const state = pending(config);
    assert.equal(state.pending.length, 0);
    assert.equal(Object.values(state.rejected)[0].status, 400);
    await runCombatPass(config, { log: quiet, fetchImpl: backend.fetchImpl, manual: true });
    assert.equal(backend.attempts.length, 1);
  } finally { cleanup(); }
});

test("short solo fights are not sent; the daily cap limits uploads per character", async () => {
  const { config, cleanup } = setupCombat({ files: [DUNGEON, SOLO], combat: { dailyCap: 3 } });
  const backend = createBackend();
  try {
    await runCombatPass(config, { log: quiet, fetchImpl: backend.fetchImpl, manual: true });
    const sent = backend.attempts.flatMap((attempt) => attempt.body.envelope.payload.encounters);
    assert.equal(sent.length, 3);
    assert.equal(pending(config).pending.length, 3, "4 dungeon + 2 solo eligible, 3 sent, 3 wait for tomorrow");
    assert.ok(sent.every((encounter) => encounter.kind !== "solo" || encounter.durationMs >= 8000));
  } finally { cleanup(); }
});

test("batch ids are stable for the same character and keys in any order", () => {
  const keys = ["ce-000000000000000000000002", "ce-000000000000000000000001"];
  assert.equal(batchId("character-rook", keys), batchId("character-rook", [...keys].reverse()));
  assert.notEqual(batchId("character-rook", keys), batchId("character-other", keys));
  assert.match(batchId("character-rook", keys), /^cb-[0-9a-f]{16}$/);
});

test("without upload or a device credential nothing is sent and encounters stay queued", async () => {
  const { config, cleanup } = setupCombat({ files: [DUNGEON], combat: { upload: false } });
  const backend = createBackend();
  try {
    const result = await runCombatPass(config, { log: quiet, fetchImpl: backend.fetchImpl, manual: true });
    assert.equal(result.upload.status, "disabled");
    const noToken = await runCombatPass({ ...config, combat: { ...config.combat, upload: true }, deviceToken: null }, { log: quiet, fetchImpl: backend.fetchImpl, manual: true });
    assert.equal(noToken.upload.status, "deferred");
    assert.equal(backend.attempts.length, 0);
  } finally { cleanup(); }
});

test("sync.js: a combat_ingestion_paused answer is never parked as a rejection", async () => {
  const { syncOnce } = await import("../src/sync.js");
  const { config, cleanup } = setupCombat({ savedVariables: `GuildweaverDB = { gameRelease = "forever-live", schemaVersion = 4, meta = { releaseValidation = { reason = "live" } }, sync = { outbound = { telemetry = {
    ["combat:character-rook:cb-0000000000000001"] = { kind = "event", revision = 1, fingerprint = "f1", envelope = { schemaVersion = 1, eventType = "combat_encounter_batch", capturedAt = 1, realm = "Live Realm", characterId = "character-rook", payload = { batchId = "cb-0000000000000001" } } } } } } }` });
  let requests = 0;
  const fetchImpl = async () => { requests += 1; return Response.json({ error: "combat_ingestion_paused" }, { status: 423, headers: { "Retry-After": "900" } }); };
  try {
    const result = await syncOnce({ ...config, questSyncIntervalMs: Number.MAX_SAFE_INTEGER }, { fetchImpl, log: quiet, domains: ["combat"] });
    assert.equal(requests, 1);
    assert.equal(result.telemetryRejected, 0);
    assert.equal(result.telemetryFailed, 1);
  } finally { cleanup(); }
});
