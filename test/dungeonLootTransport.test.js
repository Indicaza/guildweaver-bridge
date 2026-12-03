import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { parseSavedVariables } from "../src/savedVariables.js";
import { syncOnce } from "../src/sync.js";

// fixtures/savedvariables/dungeon_loot.lua is a SavedVariables file as the
// WoW client writes it for the addon's dungeon loot capture: a boss corpse
// (mob_loot, Systems/MobLootCapture.lua), an unattributed loot window
// (dungeon_loot, Systems/DungeonLoot.lua) and a won group roll (loot_roll,
// Systems/LootRolls.lua), all in one dungeon run, with non-ASCII names.
const FIXTURE = fs.readFileSync(new URL("../fixtures/savedvariables/dungeon_loot.lua", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const EXPECTED = parseSavedVariables(FIXTURE).sync.outbound.telemetry;
const STREAMS = Object.keys(EXPECTED).sort();
const MOB = STREAMS.find((key) => key.startsWith("mob_loot:"));
const WINDOW = STREAMS.find((key) => key.startsWith("dungeon_loot:"));
const ROLL = STREAMS.find((key) => key.startsWith("loot_roll:"));

// The same file with every non-ASCII byte written as a Lua "\ddd" escape.
function byteEscaped(source) {
  let out = "";
  for (const byte of Buffer.from(source, "utf8")) out += byte < 0x80 ? String.fromCharCode(byte) : "\\" + byte;
  return out;
}

// A backend that dedupes on the Idempotency-Key like Holdfast's telemetry
// route (created once, duplicate after) and answers with its receipt.
function createBackend() {
  const stored = new Map();
  const attempts = [];
  let mode = () => "ok";
  async function fetchImpl(_url, request) {
    const body = JSON.parse(request.body);
    const key = request.headers["Idempotency-Key"];
    attempts.push({ streamKey: body.streamKey, revision: body.revision, key, body });
    const action = mode(body);
    if (action === "down") throw new TypeError("fetch failed");
    if (action === "error") return Response.json({ error: "telemetry_ingest_failed" }, { status: 500 });
    const duplicate = stored.has(key);
    if (!duplicate) stored.set(key, body);
    if (action === "lost") throw new DOMException("The operation timed out.", "TimeoutError");
    return Response.json({ status: duplicate ? "duplicate" : "created", recordId: [...stored.keys()].indexOf(key) + 1,
      receiptKey: key, streamKey: body.streamKey, revision: body.revision }, { status: duplicate ? 200 : 201 });
  }
  return { fetchImpl, stored, attempts, setMode: (next) => { mode = next; } };
}

function setup(source = FIXTURE) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "gw-dungeon-loot-"));
  const savedVariablesPath = path.join(directory, "WTF", "Guildweaver.lua");
  const addonPath = path.join(directory, "AddOns", "Guildweaver");
  fs.mkdirSync(path.dirname(savedVariablesPath), { recursive: true });
  fs.mkdirSync(addonPath, { recursive: true });
  fs.writeFileSync(savedVariablesPath, source, "utf8");
  const config = { holdfastUrl: "https://holdfast.example", telemetryEndpoint: "https://holdfast.example/api/bridge/telemetry",
    deviceToken: "gwd_fixture", savedVariablesPath, addonPath, wowRoot: null, questSyncIntervalMs: Number.MAX_SAFE_INTEGER,
    statePath: path.join(directory, "bridge-state.json") };
  const backend = createBackend();
  // A fresh file cache is a restarted bridge; the state file persists.
  const pass = (options = {}) => syncOnce(config, { fetchImpl: backend.fetchImpl, log: () => {}, fileCache: new Map(), ...options });
  const acks = () => {
    const file = path.join(addonPath, "Data", "BridgeAcks.generated.lua");
    if (!fs.existsSync(file)) return {};
    return Object.fromEntries([...fs.readFileSync(file, "utf8").matchAll(/\["([^"]+)"\] = "([^"]*)"/g)].map((m) => [m[1], m[2]]));
  };
  const cleanup = () => fs.rmSync(directory, { recursive: true, force: true });
  return { directory, config, backend, pass, acks, cleanup, savedVariablesPath };
}

test("dungeon loot events are forwarded intact: instance, attribution, role and unicode names", async () => {
  const t = setup();
  try {
    const result = await t.pass();
    assert.equal(result.telemetrySent, 3);
    assert.deepEqual(t.backend.attempts.map((a) => a.streamKey).sort(), STREAMS);
    for (const { body } of t.backend.attempts) {
      const raw = EXPECTED[body.streamKey];
      assert.deepEqual(Object.keys(body).sort(), ["envelope", "kind", "revision", "streamKey"]);
      assert.equal(body.kind, "event");
      assert.equal(body.revision, raw.revision);
      // Nothing stripped or rewritten: the whole envelope arrives as saved
      // (the bridge only adds an explicit null guildId the addon leaves out).
      assert.deepEqual(body.envelope, { ...raw.envelope, guildId: null });
    }
    const sent = Object.fromEntries(t.backend.attempts.map((a) => [a.streamKey, a.body.envelope]));
    const mob = sent[MOB].payload;
    assert.deepEqual(mob.context.instance, { name: "Die Todesminen", type: "party", difficultyId: 1, difficultyName: "Normal", instanceId: 36 });
    assert.equal(mob.context.dungeonRun.runId, "run-7f3a");
    assert.equal(mob.source.role, "boss");
    assert.equal(mob.source.roleBasis, "atlas_npc_id");
    assert.equal(mob.source.name, "Edwin van Cleef – Anführer der Defias");
    assert.equal(mob.capture.attribution, "loot_source_pairs");
    assert.equal(mob.outputs[0].itemLink, "|cff0070dd|Hitem:5191::::::::30:::::::::|h[Kranichfeder-Gürtel]|h|r");
    const window = sent[WINDOW].payload;
    assert.equal(window.attribution, "unattributed");
    assert.equal(window.attributionReason, "source_unreadable");
    assert.equal(window.context.instance.instanceId, 36);
    assert.equal(window.outputs[0].name, "Defias-Hütchen 迪菲亚 데피아즈 𝔇");
    const roll = sent[ROLL].payload;
    assert.equal(roll.context.attribution, "loot_window_single_source");
    assert.deepEqual(roll.context.source, { npcId: 639, name: "Edwin van Cleef – Anführer der Defias", basis: "loot_window_single_source", role: "boss", roleBasis: "atlas_npc_id" });
    assert.equal(roll.context.instance.instanceId, 36);
    assert.equal(sent[ROLL].locale, "deDE");
    assert.deepEqual(sent[ROLL].addon, { name: "Guildweaver", version: "0.31.0" });
    // Every event is acknowledged to the addon by its own fingerprint.
    assert.deepEqual(t.acks(), Object.fromEntries(STREAMS.map((key) => [key, EXPECTED[key].fingerprint])));
  } finally { t.cleanup(); }
});

test("non-ASCII names written as Lua byte escapes decode to the same UTF-8 text and the same idempotency keys", async () => {
  const plain = setup();
  const escaped = setup(byteEscaped(FIXTURE));
  try {
    assert.match(fs.readFileSync(escaped.savedVariablesPath, "utf8"), /Anf\\195\\188hrer/);
    assert.deepEqual(parseSavedVariables(byteEscaped(FIXTURE)), parseSavedVariables(FIXTURE));
    await plain.pass();
    await escaped.pass();
    const keys = (t) => t.backend.attempts.map((a) => a.streamKey + " " + a.key).sort();
    assert.deepEqual(keys(escaped), keys(plain));
    assert.equal(escaped.backend.attempts.find((a) => a.streamKey === WINDOW).body.envelope.payload.outputs[0].name, "Defias-Hütchen 迪菲亚 데피아즈 𝔇");
  } finally { plain.cleanup(); escaped.cleanup(); }
});

test("outage, partial failure, lost response and restart: every event stored exactly once under a stable key", async () => {
  const t = setup();
  try {
    // Backend unreachable: nothing is acknowledged, nothing marked sent.
    t.backend.setMode(() => "down");
    const down = await t.pass();
    assert.equal(down.telemetrySent, 0);
    assert.ok(down.telemetryFailed >= 1);
    assert.equal(t.backend.stored.size, 0);
    assert.deepEqual(t.acks(), {});

    // Back up, but the window fails with a 500 and the roll is stored while
    // its response is lost: only the corpse is confirmed and acknowledged.
    t.backend.setMode((body) => (body.streamKey === WINDOW ? "error" : body.streamKey === ROLL ? "lost" : "ok"));
    const partial = await t.pass();
    assert.equal(partial.telemetrySent, 1);
    assert.equal(partial.telemetryFailed, 2);
    assert.deepEqual(Object.keys(t.acks()), [MOB]);

    // Restarted bridge, backend healthy: the two unconfirmed events are
    // retried, the corpse is not sent again.
    t.backend.setMode(() => "ok");
    const before = t.backend.attempts.length;
    const retry = await t.pass();
    assert.equal(retry.telemetrySent, 2);
    assert.deepEqual(t.backend.attempts.slice(before).map((a) => a.streamKey).sort(), [WINDOW, ROLL].sort());
    assert.deepEqual(Object.keys(t.acks()).sort(), STREAMS);

    // Nothing more to send.
    const settled = await t.pass();
    assert.equal(settled.telemetrySent, 0);
    assert.equal(t.backend.attempts.length, before + 2);

    // Every attempt of a stream reused one idempotency key with one body,
    // and the backend holds exactly one record per event.
    for (const stream of STREAMS) {
      const tries = t.backend.attempts.filter((a) => a.streamKey === stream);
      assert.equal(new Set(tries.map((a) => a.key)).size, 1, stream);
      for (const attempt of tries) assert.deepEqual(attempt.body, tries[0].body);
    }
    assert.equal(t.backend.stored.size, 3);
    assert.deepEqual([...t.backend.stored.values()].map((body) => body.streamKey).sort(), STREAMS);
  } finally { t.cleanup(); }
});

test("a later revision of a dungeon event is sent once with a new key; the earlier one is not resent", async () => {
  const t = setup();
  try {
    await t.pass();
    const firstKey = t.backend.attempts.find((a) => a.streamKey === MOB).key;
    // The corpse is looked at again and shows one more item (revision 3).
    const updated = FIXTURE.replace('["revision"] = 2,\n\t\t\t\t\t["updatedAt"] = 1791243080,\n\t\t\t\t\t["fingerprint"] = "6c1f0e9a",',
      '["revision"] = 3,\n\t\t\t\t\t["updatedAt"] = 1791243080,\n\t\t\t\t\t["fingerprint"] = "6c1f0e9b",')
      .replace('}, -- [2]\n\t\t\t\t\t\t\t},', '}, -- [2]\n\t\t\t\t\t\t\t\t{\n\t\t\t\t\t\t\t\t\t["itemId"] = 2589,\n\t\t\t\t\t\t\t\t\t["name"] = "Leinenstoff",\n\t\t\t\t\t\t\t\t\t["quantity"] = 2,\n\t\t\t\t\t\t\t\t}, -- [3]\n\t\t\t\t\t\t\t},');
    assert.notEqual(updated, FIXTURE);
    fs.writeFileSync(t.savedVariablesPath, updated, "utf8");
    const before = t.backend.attempts.length;
    const result = await t.pass();
    assert.equal(result.telemetrySent, 1);
    const [resent] = t.backend.attempts.slice(before);
    assert.equal(resent.streamKey, MOB);
    assert.equal(resent.revision, 3);
    assert.notEqual(resent.key, firstKey);
    assert.deepEqual(resent.body.envelope.payload.outputs.map((o) => o.itemId), [5191, 10399, 2589]);
    assert.equal(t.acks()[MOB], "6c1f0e9b");
    assert.equal(t.backend.stored.size, 4);
  } finally { t.cleanup(); }
});

test("an older addon save without the new dungeon fields still syncs under the current contract", async () => {
  // schema4.lua predates instance identity, roles, attribution, locale,
  // installation ids and payloadSchemaVersion; add a mob_loot event of that age.
  const old = fs.readFileSync(new URL("../fixtures/savedvariables/schema4.lua", import.meta.url), "utf8")
    .replace(/\["telemetry"\]\s*=\s*\{/, (start) => `${start}
        ["mob_loot:character-fixture:Creature-0-1-2-3-38-00001"] = {
          ["kind"] = "event",
          ["revision"] = 1,
          ["envelope"] = {
            ["schemaVersion"] = 1,
            ["eventType"] = "mob_loot",
            ["capturedAt"] = 1791000000,
            ["characterId"] = "character-fixture",
            ["payload"] = {
              ["source"] = { ["npcId"] = 38, ["name"] = "Defias Thug" },
              ["outputs"] = { { ["itemId"] = 2589, ["quantity"] = 1 } },
            },
          },
        },`);
  const t = setup(old);
  try {
    const expected = parseSavedVariables(old).sync.outbound.telemetry;
    const result = await t.pass();
    assert.equal(result.telemetryFailed, 0);
    assert.equal(result.telemetrySkipped, 0);
    assert.equal(result.telemetrySent, Object.keys(expected).length);
    const mob = t.backend.attempts.find((a) => a.streamKey.startsWith("mob_loot:"));
    assert.deepEqual(mob.body.envelope.payload, expected[mob.streamKey].envelope.payload);
    assert.equal(mob.body.envelope.installationId, null);
    assert.match(mob.key, /^gw-[0-9a-f]{64}$/);
    // Without an addon fingerprint there is nothing to acknowledge; the
    // bridge's own state keeps it from being sent again.
    assert.equal(t.acks()[mob.streamKey], undefined);
    assert.equal((await t.pass()).telemetrySent, 0);
  } finally { t.cleanup(); }
});
