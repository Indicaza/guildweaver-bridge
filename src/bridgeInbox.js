import fs from "node:fs";
import path from "node:path";

import { findAddonPath } from "./discovery.js";

const GENERATED_INBOX = "Data/BridgeInbox.generated.lua";
const GENERATED_ACKS = "Data/BridgeAcks.generated.lua";
const GENERATED_LOOT = "Data/BridgeLoot.generated.lua";

function luaString(value) {
  return `"${String(value)
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("\r", "\\r")
    .replaceAll("\n", "\\n")
    .replaceAll("\t", "\\t")}"`;
}

function luaValue(value, depth = 0) {
  if (value === null || value === undefined) return "nil";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Cannot serialize non-finite Lua number");
    return String(value);
  }
  if (typeof value === "string") return luaString(value);

  const indent = "    ".repeat(depth);
  const childIndent = "    ".repeat(depth + 1);

  if (Array.isArray(value)) {
    if (!value.length) return "{}";
    return `\n${indent}{\n${value
      .map((item) => `${childIndent}${luaValue(item, depth + 1)},`)
      .join("\n")}\n${indent}}`;
  }

  if (typeof value === "object") {
    const entries = Object.entries(value).sort(([left], [right]) =>
      left.localeCompare(right),
    );
    if (!entries.length) return "{}";

    return `\n${indent}{\n${entries
      .map(
        ([key, item]) =>
          `${childIndent}[${luaString(key)}] = ${luaValue(item, depth + 1)},`,
      )
      .join("\n")}\n${indent}}`;
  }

  throw new Error(`Unsupported inbox value type: ${typeof value}`);
}

function inboxMarker(quests, acknowledgedQuestActions) {
  const revision = Number(quests?.revision) || 0;
  const acknowledgements = [...acknowledgedQuestActions].map(String).sort().join(",");
  return `-- Guildweaver Bridge inbox ${revision}:${acknowledgements}`;
}

// When the add-on folder is a git checkout, generated files must not show up
// as changes in it.
function excludeGeneratedFileFromCheckout(addonPath, generated) {
  if (!fs.existsSync(addonPath)) return;

  const realPath = fs.realpathSync.native(addonPath);
  const gitDirectory = path.join(realPath, ".git");
  if (!fs.existsSync(gitDirectory) || !fs.statSync(gitDirectory).isDirectory()) return;

  const excludePath = path.join(gitDirectory, "info", "exclude");
  fs.mkdirSync(path.dirname(excludePath), { recursive: true });
  const existingExcludes = fs.existsSync(excludePath)
    ? fs.readFileSync(excludePath, "utf8")
    : "";
  const excludedPaths = existingExcludes.split(/\r?\n/).map((line) => line.trim());

  if (excludedPaths.includes(generated)) return;

  const separator = existingExcludes && !existingExcludes.endsWith("\n") ? "\n" : "";
  fs.appendFileSync(excludePath, `${separator}${generated}\n`, "utf8");
}

export function bridgeInboxSource({ quests, acknowledgedQuestActions = [] }) {
  const payload = {
    schemaVersion: 1,
    acknowledgedQuestActions,
    quests,
  };
  const marker = inboxMarker(quests, acknowledgedQuestActions);

  return `${marker}\nlocal _, GW = ...\n\nGW.BridgeInbox = ${luaValue(payload)}\n`;
}

function generatedFilePath(addonPath, generated) {
  return path.join(addonPath, ...generated.split("/"));
}

// A generated file's first line identifies its content.
function markerOf(source) {
  return source.split("\n", 1)[0];
}

function hasSameMarker(filePath, source) {
  return fs.existsSync(filePath) && markerOf(fs.readFileSync(filePath, "utf8")) === markerOf(source);
}

// Returns whether the file changed.
function writeGenerated(filePath, source) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  if (hasSameMarker(filePath, source)) return false;
  const temporaryPath = `${filePath}.tmp`;
  fs.writeFileSync(temporaryPath, source, "utf8");
  fs.rmSync(filePath, { force: true });
  fs.renameSync(temporaryPath, filePath);
  return true;
}

// The telemetry the server has: addon stream key -> record fingerprint. On
// its next login the addon drops matching records from SavedVariables, so
// delivered data is not carried (in memory and in every save) until the
// outbound queue's cap. Kept apart from the quest inbox so it is written
// without a network round trip.
export function telemetryAcksSource(acknowledged, digest) {
  return `-- Guildweaver Bridge telemetry acknowledgements ${digest || "none"}\nlocal _, GW = ...\n\nGW.BridgeAcks = ${luaValue({
    schemaVersion: 1,
    telemetry: acknowledged,
  })}\n`;
}

export function writeTelemetryAcks(config, acknowledged, digest) {
  const addonPath = findAddonPath(config);
  excludeGeneratedFileFromCheckout(addonPath, GENERATED_ACKS);
  const acksPath = generatedFilePath(addonPath, GENERATED_ACKS);
  return { path: acksPath, changed: writeGenerated(acksPath, telemetryAcksSource(acknowledged, digest)) };
}

// The first line of the loot inbox in the add-on folder (its change
// marker), or null when there is no file.
export function readGeneratedMarker(config, generated = GENERATED_LOOT) {
  const filePath = generatedFilePath(findAddonPath(config), generated);
  if (!fs.existsSync(filePath)) return null;
  return markerOf(fs.readFileSync(filePath, "utf8")).replace(/\r$/, "");
}

// Character wishlists and the valuable-BoE watchlist (lootSync.js). The
// new file is written beside the old one, read back, and only then moved
// over it: at no point is there a half-written or missing loot inbox, so a
// crash or a full disk leaves the last valid one in place.
export function writeLootInbox(config, source) {
  const addonPath = findAddonPath(config);
  excludeGeneratedFileFromCheckout(addonPath, GENERATED_LOOT);
  const lootPath = generatedFilePath(addonPath, GENERATED_LOOT);
  fs.mkdirSync(path.dirname(lootPath), { recursive: true });
  if (hasSameMarker(lootPath, source)) {
    return { path: lootPath, changed: false };
  }
  const temporaryPath = `${lootPath}.tmp`;
  try {
    fs.writeFileSync(temporaryPath, source, "utf8");
    if (fs.readFileSync(temporaryPath, "utf8") !== source) throw new Error("the loot inbox did not read back as written");
    try {
      fs.renameSync(temporaryPath, lootPath);
    } catch (error) {
      // Some Windows setups refuse to rename over an existing file.
      if (!["EPERM", "EEXIST", "EACCES"].includes(error?.code)) throw error;
      fs.rmSync(lootPath, { force: true });
      fs.renameSync(temporaryPath, lootPath);
    }
  } finally {
    fs.rmSync(temporaryPath, { force: true });
  }
  return { path: lootPath, changed: true };
}

export function writeBridgeInbox(config, payload) {
  const addonPath = findAddonPath(config);
  excludeGeneratedFileFromCheckout(addonPath, GENERATED_INBOX);

  const inboxPath = generatedFilePath(addonPath, GENERATED_INBOX);
  return { path: inboxPath, changed: writeGenerated(inboxPath, bridgeInboxSource(payload)) };
}
