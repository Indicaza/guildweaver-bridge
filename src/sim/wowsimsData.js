// Read-only reference data copied from wowsims/forever v1.0.38 (MIT; see
// src/sim/data/LICENSE-wowsims.txt). Loaded lazily and cached.
import fs from "node:fs";

const cache = new Map();

function load(name) {
  if (!cache.has(name)) cache.set(name, JSON.parse(fs.readFileSync(new URL("./data/" + name, import.meta.url), "utf8")));
  return cache.get(name);
}

function decodeIds(encoded) {
  const ids = new Set();
  let value = 0;
  for (const part of String(encoded || "").split(",")) {
    if (!part) continue;
    value += parseInt(part, 36);
    ids.add(value);
  }
  return ids;
}

// [{ name, talents: [{ fieldName, row, col, maxPoints, spellId }] }] in
// talentsString order.
export function warriorTalentTrees() {
  if (!cache.has("trees")) {
    cache.set("trees", load("warrior-talents.json").trees.map((tree) => ({
      name: tree.name,
      talents: tree.talents.map(([fieldName, row, col, maxPoints, spellId]) => ({ fieldName, row, col, maxPoints, spellId })),
    })));
  }
  return cache.get("trees");
}

// A fresh deep copy each call, so a caller can never edit the cached preset.
export function warriorApl(key) {
  const apl = load("warrior-apls.json").apls[key];
  if (!apl) throw new Error("No wowsims APL preset " + key);
  return structuredClone(apl);
}

export function engineDatabaseIndex() {
  if (!cache.has("db")) {
    const raw = load("wowsims-forever-db-index.json");
    cache.set("db", {
      itemIds: decodeIds(raw.itemIds),
      twoHandItemIds: decodeIds(raw.twoHandItemIds),
      enchantEffectIds: decodeIds(raw.enchantEffectIds),
      randomSuffixIds: decodeIds(raw.randomSuffixIds),
      counts: raw.counts,
    });
  }
  return cache.get("db");
}
