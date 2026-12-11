import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import { adaptRequest, mapResult } from "../src/sim/wowsimsAdapter.js";
import { inferWarriorSpec, parseTalentsString, pointsFromRequestTalents, requestTalentsFromPoints, serializeTalentsString } from "../src/sim/talents.js";
import { warriorApl } from "../src/sim/wowsimsData.js";

const fixture = (name) => JSON.parse(fs.readFileSync(new URL("./fixtures/sim/" + name, import.meta.url), "utf8"));

// Preset talent strings from wowsims/forever v1.0.38 ui/specs/warrior/{dps,protection}/presets.ts.
const PRESET_TALENTS = {
  fury: "30303213002-050530045122100231",
  furyAlt: "30303213102-050530035122100231",
  arms: "30303213132215201-55050000002-2",
  fury2h: "30303213032-050500350122110231",
  protOffensive: "3-0505000501-050032120331021351",
  protBalanced: "05-05050005-150531120300001351",
};

for (const spec of ["fury", "arms", "protection"]) {
  test("golden: level-60 " + spec + " request becomes the expected RaidSimRequest", () => {
    const adapted = adaptRequest(fixture("request." + spec + ".json"));
    assert.equal(adapted.result, undefined, JSON.stringify(adapted.result));
    const player = adapted.engineRequest.raid.parties[0].players[0];
    const expected = fixture("raid-sim-request." + spec + ".golden.json");
    const aplKey = expected.raid.parties[0].players[0].rotation.$apl;
    // The preset APL is passed through verbatim.
    assert.deepEqual(player.rotation, warriorApl(aplKey));
    assert.equal(player.rotation.type, "TypeAPL");
    player.rotation = { $apl: adapted.context.aplKey };
    assert.deepEqual(adapted.engineRequest, expected);
  });
}

test("the RaidSimRequest uses v1.0.38 protobuf JSON names and enum value names", () => {
  const { engineRequest } = adaptRequest(fixture("request.protection.json"));
  assert.deepEqual(Object.keys(engineRequest).sort(), ["encounter", "raid", "requestId", "simOptions", "type"]);
  assert.equal(engineRequest.type, "SimTypeIndividual");
  assert.equal(engineRequest.simOptions.randomSeed, "42", "int64 is a JSON string in protojson");
  assert.deepEqual(engineRequest.raid.tanks, [{ type: "Player", index: 0 }]);
  const player = engineRequest.raid.parties[0].players[0];
  assert.equal(player.apiVersion, 4);
  assert.equal(player.class, "ClassWarrior");
  assert.equal(player.race, "RaceDwarf");
  assert.equal(player.equipment.items.length, 17, "one ItemSpec per ItemSlot");
  assert.equal(player.protectionWarrior.options.classOptions.defaultStance, "WarriorStanceDefensive");
  const target = engineRequest.encounter.targets[0];
  assert.equal(target.mobType, "MobTypeDragonkin");
  assert.equal(target.tankIndex, 0);
  assert.equal(target.stats[27], 3731, "StatArmor index");
});

test("talents strings round-trip through the C3 talent shape for every wowsims preset", () => {
  for (const value of Object.values(PRESET_TALENTS)) {
    const requestTalents = requestTalentsFromPoints(parseTalentsString(value));
    const { points, unsupported, warnings } = pointsFromRequestTalents(requestTalents);
    assert.deepEqual(unsupported, []);
    assert.deepEqual(warnings, []);
    assert.equal(serializeTalentsString(points), value);
  }
  // Empty middle tree and trailing trees are trimmed like ui/sim/talents/talents_string.ts.
  const points = parseTalentsString("3030321300-");
  assert.equal(serializeTalentsString(points), "30303213");
  assert.equal(serializeTalentsString(parseTalentsString("--05")), "--05");
});

test("spec inference picks the deepest tree and Protection when it is deepest", () => {
  assert.equal(inferWarriorSpec(parseTalentsString(PRESET_TALENTS.arms)), "arms");
  assert.equal(inferWarriorSpec(parseTalentsString(PRESET_TALENTS.fury)), "fury");
  assert.equal(inferWarriorSpec(parseTalentsString(PRESET_TALENTS.protBalanced)), "protection");
  assert.equal(inferWarriorSpec(parseTalentsString("")), null);
});

test("talents are matched by spellId first, unknown talents become unsupported caveats, ranks are capped", () => {
  const { points, unsupported, warnings } = pointsFromRequestTalents({ trees: [
    { index: 0, ranks: [{ row: 9, col: 9, rank: 1, spellId: 12294 }, { row: 0, col: 0, rank: 7, spellId: 0 }] },
    { index: 1, ranks: [{ row: 8, col: 3, rank: 1, spellId: 0 }] },
  ] });
  assert.equal(points[0][16], 1, "Mortal Strike found by spellId");
  assert.equal(points[0][0], 3, "Improved Heroic Strike capped at 3");
  assert.equal(unsupported.length, 1);
  assert.equal(unsupported[0].kind, "talent");
  assert.match(warnings[0], /capped/);
});

test("a fury warrior wielding a two-hander gets the Fury 2H rotation", () => {
  const request = fixture("request.fury.json");
  request.character.equipment = request.character.equipment.filter((item) => item.slotId !== 17).map((item) => (item.slotId === 16 ? { ...item, itemId: 647 } : item));
  const adapted = adaptRequest(request);
  assert.equal(adapted.context.aplKey, "fury_2h");
  assert.ok(!adapted.context.warnings.some((w) => /off hand/.test(w)), "no empty off-hand warning with a two-hander");
});

test("level 42 is unsupported without running the engine", () => {
  const request = fixture("request.fury.json");
  request.character.level = 42;
  const { result, engineRequest } = adaptRequest(request);
  assert.equal(engineRequest, undefined);
  assert.equal(result.schema, "gw.sim.result/1");
  assert.equal(result.status, "unsupported");
  assert.deepEqual(result.unsupported, [{ kind: "level", id: "42", reason: "wowsims simulates level 60 only" }]);
  assert.deepEqual(result.metrics, {});
  assert.equal(result.engine.version, "v1.0.38");
});

test("other classes, unknown items and unknown presets are unsupported; unknown enchants are caveats", () => {
  const mage = fixture("request.fury.json");
  mage.character.classId = 8; mage.character.class = "MAGE";
  assert.equal(adaptRequest(mage).result.unsupported[0].kind, "spec");

  const unknownItem = fixture("request.fury.json");
  unknownItem.character.equipment[0].itemId = 99999999;
  const itemResult = adaptRequest(unknownItem).result;
  assert.equal(itemResult.status, "unsupported");
  assert.deepEqual(itemResult.unsupported.map((u) => [u.kind, u.id]), [["item", "99999999"]]);

  const enchant = fixture("request.fury.json");
  enchant.character.equipment[0].enchantId = 987654;
  enchant.character.equipment[1].randomSuffixId = 424242;
  enchant.character.equipment = enchant.character.equipment.filter((item) => item.slotId !== 13);
  const adapted = adaptRequest(enchant);
  assert.equal(adapted.result, undefined);
  assert.deepEqual(adapted.context.unsupported.map((u) => [u.kind, u.id]), [["enchant", "987654"]]);
  assert.equal(adapted.engineRequest.raid.parties[0].players[0].equipment.items[0].enchant, undefined, "unknown enchant stripped");
  assert.ok(adapted.context.warnings.some((w) => /Random suffix 424242/.test(w)));
  assert.ok(adapted.context.warnings.some((w) => /Empty equipment slots: trinket 1/.test(w)));

  const rotation = fixture("request.fury.json");
  rotation.rotation = { preset: "aggressive" };
  assert.equal(adaptRequest(rotation).result.unsupported[0].kind, "rotation");
  const custom = fixture("request.fury.json");
  custom.rotation = { engineApl: { type: "TypeAPL", priorityList: [] } };
  assert.deepEqual(adaptRequest(custom).engineRequest.raid.parties[0].players[0].rotation, { type: "TypeAPL", priorityList: [] });
});

test("solo buffs are empty and aoe targets are level 61", () => {
  const request = fixture("request.fury.json");
  request.buffs = { preset: "solo" };
  request.encounter = { preset: "aoe", durationMs: 60000 };
  const { engineRequest } = adaptRequest(request);
  assert.deepEqual(engineRequest.raid.buffs, {});
  assert.deepEqual(engineRequest.raid.debuffs, {});
  assert.deepEqual(engineRequest.raid.parties[0].players[0].buffs, {});
  assert.equal(engineRequest.encounter.targets.length, 4);
  assert.ok(engineRequest.encounter.targets.every((t) => t.level === 61 && t.tankIndex === -1));
});

test("a RaidSimResult maps to gw.sim.result/1", () => {
  const { context } = adaptRequest(fixture("request.fury.json"));
  const result = mapResult(fixture("raid-sim-result.fury.json"), context, { runtimeMs: 812.4 });
  assert.equal(result.status, "completed");
  assert.equal(result.jobId, "sim-01JFURY0000000000000000000");
  assert.deepEqual(result.engine, { id: "wowsims-forever", version: "v1.0.38", apiVersion: 4 });
  assert.deepEqual(result.metrics, {
    dps: { mean: 1234.6, stdev: 88.4, min: 980.1, max: 1510.9 },
    threat: { mean: 1602.2, stdev: 120.5, min: 1201.3, max: 2003.4 },
  });
  assert.equal(result.iterations, 2000);
  assert.equal(result.seed, 42);
  assert.equal(result.runtimeMs, 812);
  assert.equal(result.errorPct, 0.314, "95% CI half-width from dps stdev");
  assert.equal(result.provenance, "simulated");
  assert.equal(result.error, null);
  assert.deepEqual(result.abilities[0], { spellId: 0, name: "Melee", damageShare: 0.5189, casts: 250 });
  assert.deepEqual(result.abilities[1], { spellId: 23881, name: "", damageShare: 0.1946, casts: 30 });
  assert.deepEqual(result.abilities.map((a) => a.spellId), [0, 23881, 1680, 20662, 11567, 12721, 7373]);
  assert.ok(Math.abs(result.abilities.reduce((s, a) => s + a.damageShare, 0) - 1) < 0.001);
});

test("engine errors map to unsupported (unknown item) or failed, without the stack trace", () => {
  const { context } = adaptRequest(fixture("request.fury.json"));
  const item = mapResult({ error: { type: "ErrorOutcomeError", message: "No item with id: 99999\nStack Trace:\ngoroutine 1 [running]:\n/home/runner/x.go" } }, context);
  assert.equal(item.status, "unsupported");
  assert.deepEqual(item.unsupported.at(-1), { kind: "item", id: "99999", reason: "Item is not in the wowsims-forever v1.0.38 item database" });
  const other = mapResult({ error: { type: "ErrorOutcomeError", message: "Couldn't find proto field\nStack Trace:\n/home/runner/x.go" } }, context);
  assert.equal(other.status, "failed");
  assert.deepEqual(other.error, { code: "engine_error", message: "Couldn't find proto field" });
  assert.equal(mapResult({ error: { type: "ErrorOutcomeAborted", message: "aborted" } }, context).status, "cancelled");
  assert.equal(mapResult({ error: null, raidMetrics: { parties: [] } }, context).error.code, "engine_result_invalid");
});
