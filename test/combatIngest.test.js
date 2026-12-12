import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";

import { combatDiagnostics, combatStatus, listEncounters, reparseLogFile, runCombatPass } from "../src/combat/index.js";
import { forgetLiveSegmenters } from "../src/combat/ingest.js";
import { parseCombatConfig } from "../src/combat/settings.js";
import { appendRecords, emptyStoreState, listStoreFiles, pruneStore, readSummaries } from "../src/combat/store.js";
import { LogBuilder, UNITS, mob } from "../testSupport/combatLogFixture.js";
import { dungeonLog } from "../testSupport/generateCombatFixtures.js";

import { DUNGEON, FIXTURES, HOUR, SAVED_VARIABLES, SOLO, quiet, setupCombat } from "../testSupport/combatTestSetup.js";

function storeText(config) {
  const directory = path.join(config.combat.directory, "encounters");
  return listStoreFiles(config.combat).map((file) => zlib.gunzipSync(fs.readFileSync(path.join(directory, file.name)), { finishFlush: zlib.constants.Z_SYNC_FLUSH }).toString("utf8")).join("\n");
}

test("dungeon log: boss kill and wipe, multi-target trash, own death, mapped to the SavedVariables character", async () => {
  const { config, cleanup } = setupCombat({ files: [DUNGEON] });
  try {
    const result = await runCombatPass(config, { log: quiet, upload: false, force: true });
    assert.equal(result.status, "ok");
    assert.equal(result.encountersStored, 4);
    assert.equal(result.linesUnparsed, 0);
    const records = listEncounters(config, { limit: 10 }).reverse();
    const [trash, kill, wipe, death] = records.map((record) => record.summary);
    for (const record of records) {
      assert.equal(record.characterId, "character-rook");
      assert.match(record.key, /^ce-[0-9a-f]{24}$/);
      assert.equal(record.sync, "pending");
    }

    assert.equal(trash.kind, "dungeon_trash");
    assert.deepEqual(trash.tags, ["multi_target", "tanking"]);
    assert.equal(trash.outcome, "victory");
    assert.equal(trash.totals.interrupts, 1);
    assert.deepEqual(trash.totals.avoided, { dodge: 6, parry: 6, miss: 0, block: 6, immune: 0 });
    assert.equal(trash.totals.mitigated.blocked, 180);
    assert.equal(trash.targets.max, 3);
    assert.equal(trash.party.size, 4);
    assert.deepEqual(trash.party.roles, { tank: 1, healer: 1, damage: 2 });
    assert.equal(trash.player.role, "tank");
    assert.equal(trash.player.level, 19);
    assert.equal(trash.player.classId, 11);
    assert.deepEqual(trash.player.gear, [{ slotId: 1, itemId: 1155, enchantId: 0 }, { slotId: 2, itemId: 6585, enchantId: 41 }]);
    assert.equal(trash.zone.instanceId, 36);
    assert.equal(trash.zone.uiMapId, 291);
    assert.equal(trash.dungeonRunId, "dungeon-6ac1f000-1a2b3c-4d5e6f");
    const evoker = trash.enemies.find((enemy) => enemy.npcId === 1729);
    assert.deepEqual([evoker.count, evoker.killed, evoker.casts[0].interrupted], [3, 3, 1]);
    assert.ok(trash.enemies.some((enemy) => enemy.name === "Miner, Strip-Tunnel"), "quoted name with a comma");
    assert.deepEqual(trash.resources, [{ powerType: 1, gained: 480, spent: 900, wasted: 120 }]);
    assert.equal(trash.auras.find((aura) => aura.spellId === 5487).uptimePct, 100);
    assert.equal(trash.sequence.opener[0], 6795);

    assert.equal(kill.kind, "boss");
    assert.equal(kill.outcome, "kill");
    assert.deepEqual(kill.encounter, { encounterId: 2741, name: "Rhahk'Zor", difficultyId: 1, groupSize: 5 });
    assert.equal(kill.incoming[0].crushing, 1);
    assert.equal(wipe.outcome, "wipe");
    assert.equal(wipe.totals.deaths, 1);
    assert.equal(death.kind, "dungeon_trash");
    assert.equal(death.outcome, "death");
    assert.deepEqual(death.deathEvents, [{ atMs: 9500, killingSpellId: 3148, killerNpcId: 1732, overkill: 212 }]);
    assert.equal(new Set(records.map((record) => record.key)).size, 4);
  } finally { cleanup(); }
});

test("solo log: pet credited, farming tagged, short solo fights kept local, truncated last line counted", async () => {
  const { config, cleanup } = setupCombat({ files: [SOLO] });
  try {
    const result = await runCombatPass(config, { log: quiet, upload: false, force: true });
    assert.equal(result.linesUnparsed, 1, "the torn final line of a closed log");
    const records = listEncounters(config, { limit: 20 }).reverse();
    assert.deepEqual(records.map((record) => record.summary.kind), ["solo", "solo", "solo", "solo", "solo", "pvp"]);
    assert.deepEqual(records.map((record) => record.sync), ["local_only", "local_only", "local_only", "local_only", "pending", "pending"]);
    assert.ok(records[2].summary.tags.includes("farming"));
    const petMelee = records[4].summary.abilities.find((ability) => ability.pet);
    assert.deepEqual([petMelee.spellId, petMelee.name, petMelee.damage], [0, "Melee", 110 + 250]);
    assert.equal(records[4].summary.durationMs >= 8000, true);
    const state = JSON.parse(fs.readFileSync(path.join(config.combat.directory, "state.json"), "utf8"));
    assert.equal(state.rollups[0].count, 4);
    assert.equal(state.sync.pending.length, 2);
  } finally { cleanup(); }
});

test("privacy: no other player's name, GUID or gear, and no creature spawn ids, in the store or state", async () => {
  const { config, cleanup } = setupCombat({ files: [DUNGEON, SOLO] });
  try {
    await runCombatPass(config, { log: quiet, upload: false, force: true });
    const text = storeText(config) + fs.readFileSync(path.join(config.combat.directory, "state.json"), "utf8");
    assert.ok(text.includes("Rhahk'Zor"));
    for (const forbidden of ["Otherguy", "Mender", "Stabby", "Passerby", "Gankalot", "0BBBBBB", "0CCCCCC", "0DDDDDD", "Creature-0-", "000000100", "9999", "8888", "7777"]) {
      assert.ok(!text.includes(forbidden), `found ${forbidden}`);
    }
  } finally { cleanup(); }
});

test("a log still being written: partial line waits, resume after a crash creates no duplicate keys", async () => {
  const full = fs.readFileSync(new URL(DUNGEON, FIXTURES), "utf8");
  const reference = setupCombat({ files: [DUNGEON], label: "reference" });
  const live = setupCombat({ label: "live" });
  try {
    await runCombatPass(reference.config, { log: quiet, upload: false, force: true });
    const expected = listEncounters(reference.config, { limit: 50 }).map((record) => record.key).sort();

    const file = path.join(live.logs, DUNGEON);
    const cut = Math.floor(full.length * 0.55);
    fs.writeFileSync(file, full.slice(0, cut));
    let result = await runCombatPass(live.config, { log: quiet, upload: false, force: true });
    assert.equal(result.linesUnparsed, 0, "an unfinished line is not read yet");
    const statePath = path.join(live.config.combat.directory, "state.json");
    const savedState = fs.readFileSync(statePath);

    fs.writeFileSync(file, full.slice(0, Math.floor(full.length * 0.8)));
    await runCombatPass(live.config, { log: quiet, upload: false, force: true });
    // Crash: the store got the new encounters, state.json did not.
    fs.writeFileSync(statePath, savedState);
    forgetLiveSegmenters(live.config.combat.directory);

    fs.writeFileSync(file, full);
    const old = new Date(Date.now() - HOUR);
    fs.utimesSync(file, old, old);
    result = await runCombatPass(live.config, { log: quiet, upload: false, force: true });
    assert.equal(result.status, "ok");
    const keys = readSummaries(live.config.combat).map((record) => record.key).sort();
    assert.deepEqual(keys, expected);
    const raw = storeText(live.config).split("\n").filter(Boolean).filter((line) => line.includes('"summary"'));
    assert.equal(raw.length, expected.length, "uncommitted store bytes were cut, so no key is stored twice");
  } finally { reference.cleanup(); live.cleanup(); }
});

test("rotation and truncation: a replaced or shrunk file is read again from the start", async () => {
  const { config, logs, cleanup } = setupCombat({ files: [SOLO] });
  const messages = [];
  try {
    await runCombatPass(config, { log: quiet, upload: false, force: true });
    const file = path.join(logs, SOLO);
    const replacement = new LogBuilder({ start: { y: 2026, m: 12, d: 6, h: 10, mi: 0, s: 0 } }).header({ projectId: 15 });
    const boar = mob(1984, 900, "Young Thistle Boar");
    replacement.wait(1000).zone(0, "Westfall", 0);
    for (let hit = 0; hit < 6; hit++) replacement.wait(1500).spell(UNITS.me, boar, 3044, "Arcane Shot", 30, { info: UNITS.me });
    replacement.died(boar).wait(20_000).aura(UNITS.me, UNITS.me, 13165, "Aspect of the Hawk");
    fs.writeFileSync(file, replacement.text());
    const old = new Date(Date.now() - HOUR);
    fs.utimesSync(file, old, old);
    const result = await runCombatPass(config, { log: (message) => messages.push(message), upload: false, force: true });
    assert.ok(messages.some((message) => /truncated|replaced/.test(message)), messages.join("\n"));
    assert.equal(result.encountersStored, 1);
    // The same file again: nothing new.
    assert.equal((await runCombatPass(config, { log: quiet, upload: false, force: true })).encountersStored, 0);
  } finally { cleanup(); }
});

test("backfill reads only logs from the last N days", async () => {
  const { config, logs, cleanup } = setupCombat({ files: [DUNGEON, SOLO], combat: { backfillDays: 14 } });
  try {
    const ancient = new Date(Date.now() - 30 * 86_400_000);
    fs.utimesSync(path.join(logs, DUNGEON), ancient, ancient);
    const result = await runCombatPass(config, { log: quiet, upload: false, force: true });
    assert.equal(result.encountersStored, 6, "only the recent solo log");
  } finally { cleanup(); }
});

test("unmatched player: kept locally, not queued; mapped and queued once SavedVariables know the character", async () => {
  const withoutRook = SAVED_VARIABLES.replace('["live realm:rook"] = "character-rook",', "");
  const { config, cleanup } = setupCombat({ files: [DUNGEON], savedVariables: withoutRook });
  try {
    const first = await runCombatPass(config, { log: quiet, upload: false, force: true });
    assert.equal(first.unmatched, 4);
    assert.equal(combatStatus(config).pendingUpload, 0);
    fs.writeFileSync(config.savedVariablesPath, SAVED_VARIABLES);
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(config.savedVariablesPath, later, later);
    await runCombatPass(config, { log: quiet, upload: false, force: true });
    assert.equal(combatStatus(config).pendingUpload, 4);
    const records = listEncounters(config, { limit: 20 });
    assert.equal(records.length, 4, "the unmatched copies are superseded");
    assert.ok(records.every((record) => record.characterId === "character-rook" && record.summary.dungeonRunId));
  } finally { cleanup(); }
});

test("reparse re-reads a whole file without duplicating encounters", async () => {
  const { config, logs, cleanup } = setupCombat({ files: [DUNGEON] });
  try {
    await runCombatPass(config, { log: quiet, upload: false, force: true });
    const result = reparseLogFile(config, path.join(logs, DUNGEON), { log: quiet });
    assert.equal(result.encounters, 4);
    assert.equal(result.queued, 0, "same lines as what is already queued");
    assert.equal(listEncounters(config, { limit: 50 }).length, 4);
  } finally { cleanup(); }
});

test("store byte cap prunes the oldest generations first and keeps the current one", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "gw-combat-store-"));
  try {
    const settings = parseCombatConfig({ maxLocalBytes: 1024 * 1024 }, directory);
    let state = emptyStoreState();
    const start = Date.UTC(2026, 11, 1);
    for (let day = 0; day < 6; day++) {
      const events = Array.from({ length: 800 }, () => Array.from({ length: 50 }, () => Math.random().toString(36).slice(2)).join(""));
      state = appendRecords(settings, state, [{ summary: { key: `ce-${day}`, summary: { startedAt: new Date(start + day * 86_400_000).toISOString(), completeness: { linesParsed: 1 } } }, events: { key: `ce-${day}`, events } }], start + day * 86_400_000);
    }
    const before = listStoreFiles(settings);
    assert.equal(new Set(before.map((file) => file.gen)).size, 6);
    const { removed, bytes } = pruneStore(settings, state, { now: start + 6 * 86_400_000 });
    assert.ok(bytes <= settings.maxLocalBytes);
    assert.ok(removed.length > 0);
    const remaining = new Set(listStoreFiles(settings).map((file) => file.gen));
    assert.ok(remaining.has(state.gen), "current generation kept");
    assert.ok(!remaining.has(1), "oldest generation removed first");
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("prune of WoW's own logs is opt-in and only touches fully read, closed, old logs", async () => {
  const keep = setupCombat({ files: [DUNGEON, SOLO], label: "keep" });
  const prune = setupCombat({ files: [DUNGEON, SOLO], label: "prune", combat: { pruneProcessedLogs: true, pruneProcessedLogsDays: 1 } });
  try {
    const old = new Date(Date.now() - 3 * 86_400_000);
    for (const setup of [keep, prune]) fs.utimesSync(path.join(setup.logs, DUNGEON), old, old);
    const messages = [];
    for (const setup of [keep, prune]) {
      await runCombatPass(setup.config, { log: (message) => messages.push(message), upload: false, force: true });
      await runCombatPass(setup.config, { log: (message) => messages.push(message), upload: false, force: true });
    }
    assert.ok(fs.existsSync(path.join(keep.logs, DUNGEON)), "default never deletes");
    assert.ok(!fs.existsSync(path.join(prune.logs, DUNGEON)), "old, fully read log deleted when enabled");
    assert.ok(fs.existsSync(path.join(prune.logs, SOLO)), "newest log kept");
    assert.ok(messages.some((message) => message.includes("deleted")));
  } finally { keep.cleanup(); prune.cleanup(); }
});

test("doctor: no logs asks for /combatlog; advanced logging off warns", async () => {
  const empty = setupCombat({ label: "doctor-empty" });
  const basic = setupCombat({ label: "doctor-basic" });
  try {
    const none = combatDiagnostics(empty.config);
    assert.equal(none[0].status, "warn");
    assert.match(none[0].detail, /\/combatlog/);
    fs.writeFileSync(path.join(basic.logs, DUNGEON), dungeonLog().text().replace("ADVANCED_LOG_ENABLED,1", "ADVANCED_LOG_ENABLED,0"));
    const checks = combatDiagnostics(basic.config);
    const advanced = checks.find((check) => check.name === "Advanced combat logging");
    assert.equal(advanced.status, "warn");
    assert.ok(!JSON.stringify(checks).includes(basic.directory), "no paths in doctor output");
  } finally { empty.cleanup(); basic.cleanup(); }
});

test("domains: a scoped sync of another domain skips combat; the combat domain runs it", async () => {
  const { config, cleanup } = setupCombat({ files: [SOLO] });
  try {
    assert.equal((await runCombatPass(config, { log: quiet, upload: false, domains: ["character"], manual: true })).status, "skipped");
    assert.equal((await runCombatPass(config, { log: quiet, upload: false, domains: ["combat"], manual: true })).status, "ok");
    assert.equal((await runCombatPass({ ...config, combat: { ...config.combat, enabled: false } }, { log: quiet, force: true })).status, "disabled");
  } finally { cleanup(); }
});
