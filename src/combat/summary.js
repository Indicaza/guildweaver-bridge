// Turns an encounter draft into a contract C1 EncounterSummary, plus the
// keys that make it stable across re-reads.
import { createHash } from "node:crypto";

export const SYNC_KINDS = new Set(["boss", "dungeon_trash", "pvp"]);
export const SOLO_MIN_SYNC_MS = 8_000;

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

// ce-<24 hex> = sha256(characterId|startedAtMs|digest of first 8 player events)
export function encounterKey(characterId, startedAtMs, digest) {
  return "ce-" + sha256(`${characterId}|${startedAtMs}|${digest}`).slice(0, 24);
}

// cb-<16 hex> = sha256(characterId + "|" + sorted encounterKeys joined by ",")
export function batchId(characterId, keys) {
  return "cb-" + sha256(`${characterId}|${[...keys].sort().join(",")}`).slice(0, 16);
}

// Placeholder identity for a player not (yet) found in SavedVariables.
export function unmatchedCharacterId(ownerGuid) {
  return "unmatched-" + sha256(String(ownerGuid || "unknown")).slice(0, 12);
}

export function isSyncEligible(summary) {
  return SYNC_KINDS.has(summary.kind) || (summary.kind === "solo" && summary.durationMs >= SOLO_MIN_SYNC_MS);
}

export function buildSummary(draft, { characterId, character = null, dungeonRunId = null }) {
  const startedAtMs = Math.round(draft.startTs);
  let kind = draft.kind;
  // Without a ZONE_CHANGE in this log, the addon's dungeon run still says
  // where the group was.
  if (dungeonRunId && (kind === "solo" || kind === "unknown") && draft.groupSize >= 2) kind = "dungeon_trash";
  const tags = kind === "solo" ? draft.tags : draft.tags.filter((tag) => tag !== "farming");
  const zone = draft.zoneContext || draft.uiMapId || draft.boss?.instanceId
    ? {
        instanceId: draft.zoneContext?.instanceId ?? draft.boss?.instanceId ?? null,
        uiMapId: draft.uiMapId ?? null,
        name: draft.zoneContext?.name ?? draft.mapContext?.name ?? null,
      }
    : null;
  return {
    encounterKey: encounterKey(characterId, startedAtMs, draft.digest),
    startedAt: new Date(startedAtMs).toISOString(),
    endedAt: new Date(Math.round(draft.endTs)).toISOString(),
    durationMs: draft.durationMs,
    kind,
    tags,
    outcome: draft.outcome,
    encounter: draft.boss
      ? { encounterId: draft.boss.encounterId, name: draft.boss.name, difficultyId: draft.boss.difficultyId, groupSize: draft.boss.groupSize }
      : null,
    zone,
    dungeonRunId: dungeonRunId || null,
    player: {
      level: character?.level ?? null,
      classId: character?.classId ?? draft.player.classId ?? null,
      specId: draft.player.specId ?? null,
      role: draft.selfRole,
      gear: draft.player.gear,
      talentsDigest: draft.player.talentsDigest,
    },
    party: draft.party,
    targets: draft.targets,
    totals: draft.totals,
    rates: draft.rates,
    abilities: draft.abilities,
    incoming: draft.incoming,
    enemies: draft.enemies,
    auras: draft.auras,
    resources: draft.resources,
    sequence: draft.sequence,
    deathEvents: draft.deathEvents,
    completeness: { ...draft.completeness, playerIdentified: Boolean(character) && draft.completeness.playerIdentified },
    provenance: "observed",
  };
}
