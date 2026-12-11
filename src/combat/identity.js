// Maps the combat log's own player to a Guildweaver SavedVariables
// character (contract C1 "Character mapping") and finds the addon's dungeon
// run around an encounter. SavedVariables are re-read only when they change.
import fs from "node:fs";
import { findSavedVariablesFiles } from "../discovery.js";
import { parseSavedVariables } from "../savedVariables.js";

const RUN_WINDOW_SECONDS = 120;

export function normalizeName(value) {
  return String(value ?? "").normalize("NFKC").toLowerCase().replace(/[\s'’\-_.]/g, "");
}

// "Name-Realm[-Region]" (retail), "Name-Realm" (classic) or a bare name.
export function splitLogName(value) {
  const text = String(value ?? "").trim();
  if (!text) return { name: "", realm: null };
  const parts = text.split("-");
  return { name: parts[0], realm: parts.length > 1 ? parts[1] : null };
}

function objectOrEmpty(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function readAccounts(files) {
  const accounts = [];
  for (const file of files) {
    let database;
    try {
      database = parseSavedVariables(fs.readFileSync(file, "utf8"));
    } catch {
      continue;
    }
    const meta = objectOrEmpty(database?.meta);
    const characters = objectOrEmpty(database?.characters);
    const entries = [];
    for (const [key, characterId] of Object.entries(objectOrEmpty(meta.characterIds))) {
      if (typeof characterId !== "string" || !characterId) continue;
      const snapshot = objectOrEmpty(characters[key]);
      const separator = key.indexOf(":");
      const keyRealm = separator > 0 ? key.slice(0, separator) : null;
      const keyName = separator > 0 ? key.slice(separator + 1) : key;
      entries.push({
        characterId,
        installationId: typeof meta.installationId === "string" ? meta.installationId : null,
        realm: typeof snapshot.realm === "string" ? snapshot.realm : keyRealm?.startsWith("region-") ? null : keyRealm,
        region: typeof snapshot.region === "string" ? snapshot.region : null,
        locale: typeof snapshot.locale === "string" ? snapshot.locale : typeof meta.locale === "string" ? meta.locale : null,
        names: [snapshot.fullName, snapshot.name, snapshot.firstName, keyName, keyName.split(" ")[0]].filter((value) => typeof value === "string" && value).map(normalizeName),
        fullName: normalizeName(snapshot.fullName || keyName),
        realmKeys: [snapshot.realm, keyRealm].filter(Boolean).map(normalizeName),
        guid: typeof snapshot.guid === "string" ? snapshot.guid : typeof snapshot.playerGuid === "string" ? snapshot.playerGuid : null,
        classId: Number(snapshot.class?.id) || null,
        level: Number(snapshot.level) || null,
        gameBuild: snapshot.gameBuild && typeof snapshot.gameBuild === "object" ? snapshot.gameBuild : null,
      });
    }
    const dungeon = objectOrEmpty(database?.dungeon);
    const runs = [];
    for (const entry of Array.isArray(dungeon.history) ? dungeon.history : Object.values(objectOrEmpty(dungeon.history))) {
      if (entry && typeof entry === "object") runs.push(entry);
    }
    for (const entry of Object.values(objectOrEmpty(dungeon.active))) {
      if (entry && typeof entry === "object") runs.push({ ...entry, open: true });
    }
    accounts.push({ entries, runs });
  }
  return accounts;
}

function signatureOf(files) {
  return files.map((file) => {
    try {
      const stat = fs.statSync(file);
      return `${file}:${stat.mtimeMs}:${stat.size}`;
    } catch {
      return `${file}:missing`;
    }
  }).join("|");
}

export function createIdentityResolver(config) {
  let loaded = null;

  function load() {
    let files = [];
    try {
      files = findSavedVariablesFiles(config);
    } catch {
      files = [];
    }
    const signature = signatureOf(files);
    if (loaded?.signature === signature) return loaded;
    const accounts = readAccounts(files);
    loaded = {
      signature,
      characters: accounts.flatMap((account) => account.entries),
      runs: accounts.flatMap((account) => account.runs),
    };
    return loaded;
  }

  return {
    signature: () => load().signature,
    characterCount: () => load().characters.length,

    // The SavedVariables character for the log's player, or null.
    resolve(owner) {
      if (!owner?.guid && !owner?.name) return { status: "unidentified", character: null };
      const { characters } = load();
      const byGuid = owner.guid ? characters.filter((entry) => entry.guid && entry.guid === owner.guid) : [];
      if (byGuid.length === 1) return { status: "matched", character: byGuid[0] };
      const { name, realm } = splitLogName(owner.name);
      const wanted = normalizeName(name);
      const wantedRealm = realm ? normalizeName(realm) : null;
      if (!wanted) return { status: "unmatched", character: null };
      let candidates = characters.filter((entry) => entry.names.includes(wanted) && (!wantedRealm || entry.realmKeys.includes(wantedRealm)));
      const unique = new Map(candidates.map((entry) => [entry.characterId, entry]));
      candidates = [...unique.values()];
      if (candidates.length > 1) {
        const exact = candidates.filter((entry) => entry.fullName === wanted);
        if (exact.length === 1) candidates = exact;
      }
      if (candidates.length === 1) return { status: "matched", character: candidates[0] };
      return { status: candidates.length ? "ambiguous" : "unmatched", character: null };
    },

    character(characterId) {
      return load().characters.find((entry) => entry.characterId === characterId) || null;
    },

    // The addon's dungeon run whose server-epoch window (±120 s) contains
    // the encounter start.
    dungeonRunId(characterId, startedAtMs, nowMs = Date.now()) {
      const start = startedAtMs / 1000;
      let best = null;
      for (const run of load().runs) {
        if (run.characterId !== characterId || typeof run.runId !== "string") continue;
        const startedAt = Number(run.startedAt);
        if (!Number.isFinite(startedAt) || startedAt <= 0) continue;
        const ends = [Number(run.endedAt), Number(run.lastActiveAt), startedAt + (Number(run.durationSeconds) || 0)].filter(Number.isFinite);
        let endedAt = Math.max(startedAt, ...ends);
        if (run.open) endedAt = Math.max(endedAt, nowMs / 1000);
        if (start >= startedAt - RUN_WINDOW_SECONDS && start <= endedAt + RUN_WINDOW_SECONDS && (!best || startedAt > best.startedAt)) {
          best = { runId: run.runId, startedAt };
        }
      }
      return best ? best.runId : null;
    },
  };
}
