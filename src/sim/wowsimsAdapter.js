// gw.sim.request/1 -> wowsims RaidSimRequest (protobuf JSON), and
// RaidSimResult -> gw.sim.result/1, for wowsims/forever v1.0.38.
//
// wowsimcli reads the request with protojson.UnmarshalOptions{DiscardUnknown:
// true}: a misspelled field is silently dropped, not rejected. Every field and
// enum value name below is the lowerCamelCase JSON name / enum value name from
// the v1.0.38 protos (api.proto, common.proto, buffs.proto, warrior.proto,
// apl.proto), and the golden tests in test/simAdapter.test.js pin them.
import { ENGINE_MANIFEST } from "./engineManifest.js";
import { inferWarriorSpec, pointsFromRequestTalents, serializeTalentsString } from "./talents.js";
import { engineDatabaseIndex, warriorApl } from "./wowsimsData.js";

export const REQUEST_SCHEMA = "gw.sim.request/1";
export const RESULT_SCHEMA = "gw.sim.result/1";
const SUPPORTED_LEVEL = 60;
const MAX_ITERATIONS = 50_000;
const DEFAULT_ITERATIONS = 2000;
const MAX_TARGETS = 20;
const TOP_ABILITIES = 15;

// WoW inventory slot id (C3 slotId) -> wowsims ItemSlot enum number, which is
// also the index into EquipmentSpec.items (sim/core ProtoToEquipmentSpec).
const INVENTORY_TO_ITEM_SLOT = new Map([
  [1, 0], [2, 1], [3, 2], [15, 3], [5, 4], [9, 5], [10, 6], [6, 7], [7, 8], [8, 9],
  [11, 10], [12, 11], [13, 12], [14, 13], [16, 14], [17, 15], [18, 16],
]);
const ITEM_SLOT_NAMES = ["head", "neck", "shoulder", "back", "chest", "wrist", "hands", "waist", "legs", "feet",
  "finger 1", "finger 2", "trinket 1", "trinket 2", "main hand", "off hand", "ranged"];
const COSMETIC_SLOTS = new Set([4, 19]); // shirt, tabard
const ITEM_SLOT_MAIN_HAND = 14, ITEM_SLOT_OFF_HAND = 15;

// ChrRaces id -> proto Race value name.
const RACES = new Map([[1, "RaceHuman"], [2, "RaceOrc"], [3, "RaceDwarf"], [4, "RaceNightElf"], [5, "RaceUndead"],
  [6, "RaceTauren"], [7, "RaceGnome"], [8, "RaceTroll"], [10, "RaceBloodElf"]]);

const MOB_TYPES = new Map([["unknown", "MobTypeUnknown"], ["beast", "MobTypeBeast"], ["demon", "MobTypeDemon"],
  ["dragonkin", "MobTypeDragonkin"], ["elemental", "MobTypeElemental"], ["giant", "MobTypeGiant"],
  ["humanoid", "MobTypeHumanoid"], ["mechanical", "MobTypeMechanical"], ["undead", "MobTypeUndead"]]);

// Stat enum indices (common.proto) used for target stats.
const STAT = { attackPower: 14, blockValue: 24, armor: 27, health: 29 };
const STAT_COUNT = 40;

// The site's default raid target (cmd/wowsimcli sim_request.go siteDefaultTarget
// over sim/core FreshDefaultTargetConfig).
const BOSS_TARGET = { armor: 3731, attackPower: 320, health: 1_428_900, blockValue: 54, minBaseDamage: 2601, swingSpeedMs: 2000 };

const ENCOUNTER_PRESETS = {
  single_target: { targets: [{ level: 63, count: 1 }], tanked: false },
  cleave: { targets: [{ level: 62, count: 2 }], tanked: false },
  aoe: { targets: [{ level: 61, count: 4 }], tanked: false },
  tanking_boss: { targets: [{ level: 63, count: 1 }], tanked: true },
};

// Warrior class options from ui/specs/warrior/{dps,protection}/presets.ts DefaultOptions.
const DPS_CLASS_OPTIONS = { defaultStance: "WarriorStanceBerserker", startingRage: 50, stanceSnapshot: true, hasBsT2: false, useBattleShout: true, queueDelay: 250 };
const PROT_CLASS_OPTIONS = { defaultStance: "WarriorStanceDefensive", startingRage: 0, stanceSnapshot: true, hasBsT2: false, useBattleShout: true, queueDelay: 250 };
// ui/specs/warrior/protection/presets.ts OtherDefaults.healingModel.
const PROT_HEALING_MODEL = { hps: 985, cadenceSeconds: 0.3, cadenceVariation: 0.64, absorbFrac: 0.015, burstWindow: 6, inspirationUptime: 0.25 };

// solo: nothing from others. party: a 5-player dungeon group's usual buffs.
// raid: the wowsims Warrior defaults (ui/specs/warrior/shared/presets.ts).
const BUFF_PRESETS = {
  solo: () => ({ raidBuffs: {}, partyBuffs: {}, individualBuffs: {}, debuffs: {} }),
  party: () => ({
    raidBuffs: { powerWordFortitude: true, markOfTheWild: true },
    partyBuffs: {},
    individualBuffs: { greaterBlessingOfMight: 1 },
    debuffs: { faerieFire: true },
  }),
  raid: (spec) => ({
    raidBuffs: { powerWordFortitude: true, markOfTheWild: true, strengthOfEarthTotem: 1, windfuryTotem: true, graceOfAirTotem: 1, leaderOfThePack: true, ...(spec === "protection" ? { shadowProtection: true } : {}) },
    partyBuffs: {},
    individualBuffs: { greaterBlessingOfKings: true, greaterBlessingOfMight: 1 },
    debuffs: spec === "protection"
      ? { curseOfRecklessness: true, faerieFire: true, exposeArmor: true, insectSwarm: true, curseOfWeakness: true, vindication: true }
      : { giftOfArthas: true, exposeArmor: true, faerieFire: true, sunderArmor: true, curseOfRecklessness: true },
  }),
};

const OTHER_ACTION_NAMES = { OtherActionAttack: "Melee", OtherActionShoot: "Shoot" };

export function engineInfo(manifest = ENGINE_MANIFEST) {
  return { id: manifest.id, version: manifest.version, apiVersion: manifest.apiVersion };
}

export function baseResult(jobId, status, { manifest = ENGINE_MANIFEST, ...rest } = {}) {
  return {
    schema: RESULT_SCHEMA,
    jobId: typeof jobId === "string" ? jobId : null,
    status,
    engine: engineInfo(manifest),
    metrics: {},
    abilities: [],
    iterations: 0,
    seed: null,
    errorPct: null,
    runtimeMs: 0,
    warnings: [],
    unsupported: [],
    error: null,
    provenance: "simulated",
    ...rest,
  };
}

function failed(jobId, code, message, extra = {}) {
  return baseResult(jobId, "failed", { error: { code, message }, ...extra });
}

function intOr(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.trunc(number) : fallback;
}

function targetStats() {
  const stats = new Array(STAT_COUNT).fill(0);
  stats[STAT.armor] = BOSS_TARGET.armor;
  stats[STAT.attackPower] = BOSS_TARGET.attackPower;
  stats[STAT.health] = BOSS_TARGET.health;
  stats[STAT.blockValue] = BOSS_TARGET.blockValue;
  return stats;
}

function buildEncounter(encounter, tanking, unsupported, warnings) {
  const presetName = encounter?.preset ?? "single_target";
  const preset = ENCOUNTER_PRESETS[presetName];
  if (!preset && presetName !== "custom") {
    unsupported.push({ kind: "encounter", id: String(presetName), reason: "Unknown encounter preset" });
    return null;
  }
  const requested = Array.isArray(encounter?.targets) && encounter.targets.length ? encounter.targets : null;
  if (presetName === "custom" && !requested) {
    unsupported.push({ kind: "encounter", id: "custom", reason: "A custom encounter needs targets" });
    return null;
  }
  const specs = requested ?? preset.targets;
  const targets = [];
  for (const spec of specs) {
    const count = Math.max(1, intOr(spec?.count, 1));
    const mobKey = String(spec?.mobType ?? "unknown").toLowerCase();
    if (!MOB_TYPES.has(mobKey)) warnings.push("Unknown target mobType " + JSON.stringify(spec?.mobType) + "; simulated with no creature type.");
    const level = intOr(spec?.level, 63);
    if (level < 60 || level > 63) {
      unsupported.push({ kind: "encounter", id: "level:" + level, reason: "wowsims targets are level 60 to 63" });
      return null;
    }
    const swingSpeedMs = intOr(spec?.swingSpeedMs, BOSS_TARGET.swingSpeedMs);
    const minBaseDamage = Number(spec?.minBaseDamage) > 0 ? Number(spec.minBaseDamage) : BOSS_TARGET.minBaseDamage;
    for (let i = 0; i < count; i++) {
      if (targets.length >= MAX_TARGETS) break;
      targets.push({
        id: 31146,
        name: targets.length ? "Target " + (targets.length + 1) : "Raid Target",
        level,
        mobType: MOB_TYPES.get(mobKey) ?? "MobTypeUnknown",
        stats: targetStats(),
        minBaseDamage,
        damageSpread: 0.5,
        swingSpeed: Math.max(0.5, swingSpeedMs / 1000),
        parryHaste: true,
        canCrush: level >= 63,
        // Index into raid.tanks; -1 leaves the target untanked (it does not attack).
        tankIndex: tanking ? 0 : -1,
      });
    }
  }
  if (targets.length >= MAX_TARGETS && specs.reduce((sum, spec) => sum + Math.max(1, intOr(spec?.count, 1)), 0) > MAX_TARGETS) {
    warnings.push("Encounter capped at " + MAX_TARGETS + " targets.");
  }
  const durationMs = intOr(encounter?.durationMs, 180_000);
  if (durationMs < 10_000 || durationMs > 1_200_000) {
    unsupported.push({ kind: "encounter", id: "durationMs:" + durationMs, reason: "Encounter duration must be 10 s to 20 min" });
    return null;
  }
  const executePct = Number.isFinite(Number(encounter?.executePct)) ? Math.min(100, Math.max(0, Number(encounter.executePct))) : 20;
  return {
    apiVersion: ENGINE_MANIFEST.apiVersion,
    duration: durationMs / 1000,
    durationVariation: Math.max(0, intOr(encounter?.durationVariationMs, 5000)) / 1000,
    executeProportion20: executePct / 100,
    executeProportion35: 0.35,
    targets,
  };
}

function buildEquipment(equipment, unsupported, warnings) {
  const db = engineDatabaseIndex();
  const items = Array.from({ length: 17 }, () => ({}));
  const unknownItems = [];
  for (const entry of Array.isArray(equipment) ? equipment : []) {
    const slotId = intOr(entry?.slotId, 0);
    const itemId = intOr(entry?.itemId, 0);
    if (!itemId || COSMETIC_SLOTS.has(slotId)) continue;
    const slot = INVENTORY_TO_ITEM_SLOT.get(slotId);
    if (slot === undefined) { warnings.push("Ignored item " + itemId + " in unknown slot " + slotId + "."); continue; }
    if (!db.itemIds.has(itemId)) {
      unknownItems.push({ kind: "item", id: String(itemId), reason: "Item is not in the " + ENGINE_MANIFEST.id + " " + ENGINE_MANIFEST.version + " item database" });
      continue;
    }
    const spec = { id: itemId };
    const enchantId = intOr(entry?.enchantId, 0);
    if (enchantId) {
      if (db.enchantEffectIds.has(enchantId)) spec.enchant = enchantId;
      else unsupported.push({ kind: "enchant", id: String(enchantId), reason: "Enchant is not in the engine database; item " + itemId + " simulated without it" });
    }
    const suffixId = intOr(entry?.randomSuffixId, 0);
    if (suffixId) {
      if (db.randomSuffixIds.has(suffixId)) spec.randomSuffix = suffixId;
      else warnings.push("Random suffix " + suffixId + " on item " + itemId + " is not in the engine database and was dropped; its stats are missing.");
    }
    items[slot] = spec;
  }
  const mainHand = items[ITEM_SLOT_MAIN_HAND].id;
  const twoHanded = Boolean(mainHand && db.twoHandItemIds.has(mainHand));
  const empty = items.flatMap((item, slot) => (item.id || (slot === ITEM_SLOT_OFF_HAND && twoHanded) ? [] : [ITEM_SLOT_NAMES[slot]]));
  if (empty.length) warnings.push("Empty equipment slots: " + empty.join(", ") + ".");
  return { equipment: { items }, unknownItems, twoHanded };
}

// Adapts a request. Returns { engineRequest, context } or { result } when the
// request is unsupported or invalid and the engine must not run.
export function adaptRequest(request, { manifest = ENGINE_MANIFEST } = {}) {
  const jobId = typeof request?.jobId === "string" ? request.jobId : null;
  if (!request || typeof request !== "object" || request.schema !== REQUEST_SCHEMA) {
    return { result: failed(jobId, "invalid_request", "Expected " + REQUEST_SCHEMA) };
  }
  if (request.engine?.id && request.engine.id !== manifest.id) {
    return { result: failed(jobId, "engine_mismatch", "This bridge runs " + manifest.id) };
  }
  const warnings = [], unsupported = [];
  const character = request.character ?? {};
  const options = request.options ?? {};
  const seed = Number.isSafeInteger(Number(options.seed)) && Number(options.seed) > 0 ? Number(options.seed) : 1;
  const iterations = Math.min(MAX_ITERATIONS, Math.max(1, intOr(options.iterations, DEFAULT_ITERATIONS)));
  if (intOr(options.iterations, DEFAULT_ITERATIONS) > MAX_ITERATIONS) warnings.push("Iterations capped at " + MAX_ITERATIONS + ".");
  const unsupportedResult = (entries) => ({ result: baseResult(jobId, "unsupported", { manifest, seed, warnings, unsupported: [...unsupported, ...entries] }) });

  const level = intOr(character.level, 0);
  if (level !== SUPPORTED_LEVEL) return unsupportedResult([{ kind: "level", id: String(level), reason: "wowsims simulates level 60 only" }]);
  const isWarrior = intOr(character.classId, 0) === 1 || String(character.class ?? "").toUpperCase() === "WARRIOR";
  if (!isWarrior) return unsupportedResult([{ kind: "spec", id: String(character.class ?? character.classId ?? "unknown"), reason: "Only Warrior is supported by this adapter" }]);

  const talents = pointsFromRequestTalents(character.talents);
  unsupported.push(...talents.unsupported);
  warnings.push(...talents.warnings);
  let spec = character.spec ?? null;
  if (spec === null) {
    spec = inferWarriorSpec(talents.points);
    if (!spec) return unsupportedResult([{ kind: "spec", id: "none", reason: "No spec given and no talent points to infer one from" }]);
    warnings.push("Spec inferred from talents: " + spec + ".");
  }
  if (!["arms", "fury", "protection"].includes(spec)) return unsupportedResult([{ kind: "spec", id: String(spec), reason: "Warrior specs are arms, fury and protection" }]);

  const gear = buildEquipment(character.equipment, unsupported, warnings);
  if (gear.unknownItems.length) return unsupportedResult(gear.unknownItems);

  const metrics = Array.isArray(request.metrics) && request.metrics.length ? request.metrics.filter((m) => ["dps", "threat", "dtps", "tmi"].includes(m)) : ["dps"];
  const tanking = spec === "protection" || request.encounter?.preset === "tanking_boss";
  if (!tanking && metrics.some((m) => m === "dtps" || m === "tmi")) warnings.push("dtps and tmi need a tanked encounter; the targets do not attack here.");
  const encounter = buildEncounter(request.encounter, tanking, unsupported, warnings);
  if (!encounter) return unsupportedResult([]);

  let rotation;
  let aplKey = null;
  if (request.rotation?.engineApl !== undefined) {
    if (!request.rotation.engineApl || typeof request.rotation.engineApl !== "object" || Array.isArray(request.rotation.engineApl)) {
      return unsupportedResult([{ kind: "rotation", id: "engineApl", reason: "engineApl must be an APLRotation object" }]);
    }
    rotation = request.rotation.engineApl;
  } else if ((request.rotation?.preset ?? "default") === "default") {
    aplKey = spec === "protection" ? "protection" : spec === "arms" ? "arms" : gear.twoHanded ? "fury_2h" : "fury";
    rotation = warriorApl(aplKey);
    if (aplKey === "fury_2h") warnings.push("Two-handed main hand: using the wowsims Fury 2H rotation.");
  } else {
    return unsupportedResult([{ kind: "rotation", id: String(request.rotation.preset), reason: "Only the default rotation preset or an engineApl is supported" }]);
  }

  const buffPreset = request.buffs?.preset ?? "solo";
  if (!BUFF_PRESETS[buffPreset]) return unsupportedResult([{ kind: "encounter", id: "buffs:" + buffPreset, reason: "Buff presets are solo, party and raid" }]);
  const buffs = BUFF_PRESETS[buffPreset](spec);

  const raceName = RACES.get(intOr(character.raceId, 0));
  if (!raceName) warnings.push("Race " + character.raceId + " is not modelled by wowsims; simulated as Human.");

  const classOptions = spec === "protection" ? PROT_CLASS_OPTIONS : DPS_CLASS_OPTIONS;
  const player = {
    apiVersion: manifest.apiVersion,
    name: "Guildweaver",
    race: raceName ?? "RaceHuman",
    class: "ClassWarrior",
    equipment: gear.equipment,
    consumables: {},
    buffs: buffs.individualBuffs,
    ...(spec === "protection"
      ? { protectionWarrior: { options: { classOptions: { ...classOptions } } } }
      : { dpsWarrior: { options: { classOptions: { ...classOptions } } } }),
    talentsString: serializeTalentsString(talents.points),
    rotation,
    reactionTimeMs: 150,
    reactionTimeMaxMs: 350,
    inFrontOfTarget: tanking,
    distanceFromTarget: spec === "protection" ? 0 : 25,
    ...(tanking ? { healingModel: { ...PROT_HEALING_MODEL } } : {}),
  };
  const engineRequest = {
    requestId: jobId ?? "gw-sim",
    raid: {
      parties: [{ players: [player], buffs: buffs.partyBuffs }],
      numActiveParties: 1,
      buffs: buffs.raidBuffs,
      debuffs: buffs.debuffs,
      tanks: tanking ? [{ type: "Player", index: 0 }] : [],
    },
    encounter,
    simOptions: { iterations, randomSeed: String(seed) },
    type: "SimTypeIndividual",
  };
  return {
    engineRequest,
    context: { jobId, spec, aplKey, tanking, metrics, seed, iterations, warnings, unsupported, manifest },
  };
}

function round(value, digits = 1) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 0;
  const factor = 10 ** digits;
  return Math.round(number * factor) / factor;
}

function distribution(metric) {
  return { mean: round(metric?.avg), stdev: round(metric?.stdev), min: round(metric?.min), max: round(metric?.max) };
}

function actionKey(id) {
  if (!id || typeof id !== "object") return null;
  if (id.spellId !== undefined && id.spellId !== null && Number(id.spellId) !== 0) return { key: "spell:" + id.spellId, spellId: Number(id.spellId), name: "" };
  if (id.itemId !== undefined && id.itemId !== null && Number(id.itemId) !== 0) return { key: "item:" + id.itemId, spellId: null, itemId: Number(id.itemId), name: "" };
  if (id.otherId) return { key: "other:" + id.otherId, spellId: id.otherId === "OtherActionAttack" ? 0 : null, name: OTHER_ACTION_NAMES[id.otherId] ?? id.otherId };
  return null;
}

// Top abilities by damage. ActionMetrics hold totals over every iteration
// (casts and damage summed across targets); casts are reported per fight.
function topAbilities(unit, iterations) {
  const merged = new Map();
  for (const action of Array.isArray(unit?.actions) ? unit.actions : []) {
    const id = actionKey(action?.id);
    if (!id) continue;
    let damage = 0, casts = 0;
    for (const target of Array.isArray(action.targets) ? action.targets : []) {
      damage += Number(target?.damage) || 0;
      casts += Number(target?.casts) || 0;
    }
    const entry = merged.get(id.key) ?? { ...id, damage: 0, casts: 0 };
    entry.damage += damage;
    entry.casts += casts;
    merged.set(id.key, entry);
  }
  const all = [...merged.values()].filter((entry) => entry.damage > 0);
  const total = all.reduce((sum, entry) => sum + entry.damage, 0);
  return all.sort((a, b) => b.damage - a.damage).slice(0, TOP_ABILITIES).map((entry) => ({
    spellId: entry.spellId,
    ...(entry.itemId ? { itemId: entry.itemId } : {}),
    name: entry.name,
    damageShare: total ? round(entry.damage / total, 4) : 0,
    casts: iterations ? round(entry.casts / iterations, 1) : 0,
  }));
}

// First line of an engine error, without the Go stack trace (which names
// build paths) and bounded in length.
function engineMessage(message) {
  return String(message ?? "").split(/\r?\n/)[0].slice(0, 500);
}

// RaidSimResult (protobuf JSON, EmitUnpopulated) -> gw.sim.result/1.
export function mapResult(engineResult, context, { runtimeMs = 0 } = {}) {
  const { jobId, seed, warnings, manifest = ENGINE_MANIFEST } = context;
  const unsupported = [...context.unsupported];
  const common = { manifest, seed, runtimeMs: Math.round(runtimeMs), warnings: [...warnings], unsupported };
  const errorMessage = engineResult?.error?.message;
  if (errorMessage) {
    const message = engineMessage(errorMessage);
    const item = /No item with id: (\d+)/.exec(message);
    if (item) {
      unsupported.push({ kind: "item", id: item[1], reason: "Item is not in the " + manifest.id + " " + manifest.version + " item database" });
      return baseResult(jobId, "unsupported", common);
    }
    const suffix = /No random suffix with id: (\d+)/.exec(message);
    if (suffix) {
      unsupported.push({ kind: "item", id: "suffix:" + suffix[1], reason: "Random suffix is not in the engine database" });
      return baseResult(jobId, "unsupported", common);
    }
    if (engineResult.error.type === "ErrorOutcomeAborted") return baseResult(jobId, "cancelled", { ...common, error: { code: "engine_aborted", message } });
    return baseResult(jobId, "failed", { ...common, error: { code: "engine_error", message } });
  }
  const unit = engineResult?.raidMetrics?.parties?.[0]?.players?.[0];
  if (!unit) return baseResult(jobId, "failed", { ...common, error: { code: "engine_result_invalid", message: "Result has no player metrics" } });
  const iterations = intOr(engineResult.iterationsDone, 0) || context.iterations;
  const metrics = {};
  for (const name of context.metrics) {
    if (unit[name]) metrics[name] = distribution(unit[name]);
  }
  const dps = unit.dps;
  const computedErrorPct = Number(dps?.avg) > 0 && iterations > 1 ? (1.96 * Number(dps.stdev || 0) / Math.sqrt(iterations)) / Number(dps.avg) * 100 : null;
  const engineErrorPct = Number(engineResult.errorPct);
  return baseResult(jobId, "completed", {
    ...common,
    metrics,
    abilities: topAbilities(unit, iterations),
    iterations,
    errorPct: engineErrorPct > 0 ? round(engineErrorPct, 3) : computedErrorPct === null ? null : round(computedErrorPct, 3),
    ...(Number(unit.chanceOfDeath) > 0 ? { chanceOfDeath: round(unit.chanceOfDeath, 4) } : {}),
  });
}
