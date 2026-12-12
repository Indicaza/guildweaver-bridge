const EVENT_TYPES_BY_DOMAIN = {
  character: ["character", "character_snapshot", "stats", "equipment", "talents", "inventory_snapshot", "talent_tree_definition"],
  professions: ["professions", "profession_snapshot", "profession_recipe", "recipe_definition", "profession_recipe_definition"],
  ah: ["auction_scan"],
  dungeons: ["dungeon_run", "dungeon_session", "dungeon_loot", "loot_catalog_snapshot"],
  gathering: ["gathering_loot", "farming_session"],
  loot: ["mob_loot", "loot_roll", "game_item_definition", "loot_catalog_snapshot"],
  quests: ["quest_state"],
  // Encounter summaries the bridge derives from WoW's combat log files.
  combat: ["combat_encounter_batch"],
  wishlist: [],
};

export const SYNC_DOMAINS = ["all", "telemetry", ...Object.keys(EVENT_TYPES_BY_DOMAIN)];

// The requested domains, or null for a full sync.
export function normalizeDomains(input = []) {
  if (!Array.isArray(input) || input.some((domain) => !SYNC_DOMAINS.includes(domain))) {
    throw new Error(`Unknown sync domain. Choose ${SYNC_DOMAINS.join(", ")}`);
  }
  if (!input.length || input.includes("all")) return null;
  return new Set(input);
}

export function includesEvent(domains, eventType) {
  if (!domains || domains.has("telemetry")) return true;
  return [...domains].some((domain) => EVENT_TYPES_BY_DOMAIN[domain]?.includes(eventType));
}
