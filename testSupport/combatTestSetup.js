// Shared setup for the combat tests: a temp `_forever_` tree with Logs and
// SavedVariables, and a bridge config pointing at it.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { forgetLiveSegmenters } from "../src/combat/ingest.js";
import { parseCombatConfig } from "../src/combat/settings.js";

export const FIXTURES = new URL("../fixtures/combatlog/", import.meta.url);
export const DUNGEON = "WoWCombatLog-120526_200000.txt";
export const SOLO = "WoWCombatLog-120626_090000.txt";
export const SAVED_VARIABLES = fs.readFileSync(new URL("../fixtures/savedvariables/combat_identity.lua", import.meta.url), "utf8");
export const HOUR = 3_600_000;

export function setupCombat({ files = [], savedVariables = SAVED_VARIABLES, combat = {}, label = "combat" } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `gw-${label}-`));
  const logs = path.join(directory, "_forever_", "Logs");
  fs.mkdirSync(logs, { recursive: true });
  const savedVariablesPath = path.join(directory, "_forever_", "WTF", "Account", "ACCT", "SavedVariables", "Guildweaver.lua");
  fs.mkdirSync(path.dirname(savedVariablesPath), { recursive: true });
  if (savedVariables) fs.writeFileSync(savedVariablesPath, savedVariables);
  const dataDirectory = path.join(directory, "data");
  const old = Date.now() - HOUR;
  files.forEach((name, index) => {
    const target = path.join(logs, name);
    fs.copyFileSync(new URL(name, FIXTURES), target);
    fs.utimesSync(target, new Date(old + index * 1000), new Date(old + index * 1000));
  });
  const config = {
    holdfastUrl: "https://holdfast.example", telemetryEndpoint: "https://holdfast.example/api/bridge/telemetry", deviceToken: "gwd_fixture",
    savedVariablesPath, wowRoot: null, dataDirectory, statePath: path.join(dataDirectory, "bridge-state.json"),
    combat: parseCombatConfig({ logsDirectory: logs, ...combat }, dataDirectory),
  };
  return { directory, logs, config, cleanup: () => { forgetLiveSegmenters(config.combat.directory); fs.rmSync(directory, { recursive: true, force: true }); } };
}

export const quiet = () => {};

