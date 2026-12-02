// Loot inbox: the player's character wishlists and the valuable
// Bind-on-Equip watchlist, fetched from the website and written into the
// add-on folder as Data/BridgeLoot.generated.lua.
//
// It has its own change tracking, apart from the quest inbox: the file is
// rewritten when its own content digest changes, so a wishlist edit reaches
// the game whether or not a quest did, and an unchanged answer never
// touches the file. WoW reads the file at login or /reload, never while
// playing: a /reload is only worth it after this file changed, and only a
// wishlist change (not a refreshed BoE value) is announced as needing one.
//
// Whatever goes wrong (the website is down or older, the answer is not
// what the contract says, it is older than what was last written), the
// file already in the add-on folder is left exactly as it is: the add-on
// keeps the last valid wishlist. Nothing here can fail quest sync or
// telemetry delivery.

import { createHash } from "node:crypto";

import { readGeneratedMarker, writeLootInbox } from "./bridgeInbox.js";

const LOOT_SCHEMA_VERSION = 1;
// Additions to schema 1 that older add-ons ignore (holdfast
// docs/DUNGEON_LOOT.md): 2 adds item.instanceId and item.sources.
const LOOT_CONTRACT_VERSION = 2;
// Bounds on what is written into the game folder, whatever the server sends.
export const LOOT_LIMITS = Object.freeze({
  responseBytes: 2 * 1024 * 1024,
  characters: 20,
  aliases: 8,
  wishlistItems: 200,
  itemSources: 3,
  label: 80,
  markets: 4,
  boeItems: 300,
  note: 140,
  name: 80,
  key: 160,
  captureMarkets: 16,
});
const CAPTURE_MARKET_KEY_PATTERN = /^game:(us|eu|kr|tw):[a-z0-9]+(-[a-z0-9]+)*:(alliance|horde|neutral)$/;
// An older website has no loot endpoint: ask again this often, not every poll.
const UNSUPPORTED_RETRY_MS = 30 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_ITEM_ID = 2_147_483_647;
const PRIORITIES = new Set(["high", "normal", "low"]);
const CONFIDENCES = new Set(["high", "medium"]);
const ITEM_KEY_PATTERN = /^i:(\d+)(:s-?\d+)?(:b\d+(\.\d+)*)?$/;

export function emptyLootState() {
  return { etag: "", digest: "", wishlistDigest: "", revision: 0, generatedAt: 0, lastSyncAt: 0, unsupportedUntil: 0 };
}

export function readLootState(value) {
  const state = emptyLootState();
  if (!value || typeof value !== "object") return state;
  for (const key of ["etag", "digest", "wishlistDigest"]) if (typeof value[key] === "string") state[key] = value[key];
  for (const key of ["revision", "generatedAt", "lastSyncAt", "unsupportedUntil"]) {
    if (Number.isFinite(Number(value[key])) && Number(value[key]) > 0) state[key] = Number(value[key]);
  }
  return state;
}

class InvalidSnapshotError extends Error {}

function rejectSnapshot(message) {
  throw new InvalidSnapshotError(message);
}

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function requireInteger(value, label, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) rejectSnapshot(`${label} must be a whole number`);
  return value;
}

function requireText(value, label, max, { optional = false } = {}) {
  if (value === undefined || value === null) {
    if (optional) return "";
    rejectSnapshot(`${label} is missing`);
  }
  if (typeof value !== "string") rejectSnapshot(`${label} must be text`);
  return value.slice(0, max);
}

function requireList(value, label) {
  // An empty Lua-style table ({}) is an empty list.
  if (isObject(value) && Object.keys(value).length === 0) return [];
  if (!Array.isArray(value)) rejectSnapshot(`${label} must be a list`);
  return value;
}

// Where an item drops (contract 2). An addition older add-ons ignore, so a
// malformed source is left out rather than costing the wishlist.
function normalizeItemSources(raw) {
  if (!Array.isArray(raw)) return [];
  const sources = [];
  for (const entry of raw) {
    if (sources.length >= LOOT_LIMITS.itemSources) break;
    if (!isObject(entry) || !Number.isSafeInteger(entry.instanceId) || entry.instanceId < 1 || entry.instanceId > MAX_ITEM_ID) continue;
    const label = (value, max = LOOT_LIMITS.label) => (typeof value === "string" ? value.slice(0, max) : "");
    sources.push({
      instanceId: entry.instanceId, dungeon: label(entry.dungeon), boss: label(entry.boss), kind: label(entry.kind, 24), confidence: label(entry.confidence, 24),
      npcId: Number.isSafeInteger(entry.npcId) && entry.npcId > 0 && entry.npcId <= MAX_ITEM_ID ? entry.npcId : null,
    });
  }
  return sources;
}

function requireItemKey(value, itemId, label) {
  const match = typeof value === "string" ? ITEM_KEY_PATTERN.exec(value) : null;
  if (!match || Number(match[1]) !== itemId) rejectSnapshot(`${label} is not a key of item ${itemId}`);
  return value;
}

function normalizeWishlistItem(raw, label) {
  if (!isObject(raw)) rejectSnapshot(`${label} must be an object`);
  const itemId = requireInteger(raw.itemId, `${label}.itemId`, { min: 1, max: MAX_ITEM_ID });
  if (!PRIORITIES.has(raw.priority)) rejectSnapshot(`${label}.priority is not high, normal or low`);
  return {
    itemId,
    itemKey: requireItemKey(raw.itemKey, itemId, `${label}.itemKey`),
    priority: raw.priority,
    note: requireText(raw.note, `${label}.note`, LOOT_LIMITS.note, { optional: true }),
    name: requireText(raw.name, `${label}.name`, LOOT_LIMITS.name, { optional: true }),
    qualityId: raw.qualityId === undefined || raw.qualityId === null ? null : requireInteger(raw.qualityId, `${label}.qualityId`, { max: 20 }),
    source: requireText(raw.source, `${label}.source`, LOOT_LIMITS.name, { optional: true }),
    instanceId: Number.isSafeInteger(raw.instanceId) && raw.instanceId > 0 && raw.instanceId <= MAX_ITEM_ID ? raw.instanceId : null,
    sources: normalizeItemSources(raw.sources),
  };
}

function normalizeCharacter(raw, label, knownMarketKeys) {
  if (!isObject(raw)) rejectSnapshot(`${label} must be an object`);
  if (!isObject(raw.wishlist)) rejectSnapshot(`${label}.wishlist is missing`);
  const marketKey = raw.marketKey === undefined || raw.marketKey === null ? null : requireText(raw.marketKey, `${label}.marketKey`, LOOT_LIMITS.key);
  const seenItemKeys = new Set();
  const items = [];
  for (const [index, entry] of requireList(raw.wishlist.items, `${label}.wishlist.items`).entries()) {
    const item = normalizeWishlistItem(entry, `${label}.wishlist.items[${index}]`);
    // The same identity twice would alert twice: the first one stands.
    if (seenItemKeys.has(item.itemKey)) continue;
    seenItemKeys.add(item.itemKey);
    if (items.length < LOOT_LIMITS.wishlistItems) items.push(item);
  }
  return {
    id: requireText(raw.id, `${label}.id`, 400),
    name: requireText(raw.name, `${label}.name`, LOOT_LIMITS.name),
    realm: requireText(raw.realm, `${label}.realm`, 120, { optional: true }),
    region: requireText(raw.region, `${label}.region`, 32, { optional: true }),
    aliases: requireList(raw.aliases ?? [], `${label}.aliases`).slice(0, LOOT_LIMITS.aliases).map((alias, index) => requireText(alias, `${label}.aliases[${index}]`, 400)),
    // A market the snapshot does not carry cannot value anything.
    marketKey: marketKey && knownMarketKeys.has(marketKey) ? marketKey : null,
    wishlist: { revision: requireInteger(raw.wishlist.revision ?? 0, `${label}.wishlist.revision`), updatedAt: requireInteger(raw.wishlist.updatedAt ?? 0, `${label}.wishlist.updatedAt`), items },
  };
}

function normalizeBoeItem(raw, label) {
  if (!isObject(raw)) rejectSnapshot(`${label} must be an object`);
  const itemId = requireInteger(raw.itemId, `${label}.itemId`, { min: 1, max: MAX_ITEM_ID });
  if (!CONFIDENCES.has(raw.confidence)) rejectSnapshot(`${label}.confidence is not high or medium`);
  return {
    itemKey: requireItemKey(raw.itemKey, itemId, `${label}.itemKey`),
    itemId,
    value: requireInteger(raw.value, `${label}.value`, { min: 1, max: 1e12 }),
    observedAt: requireInteger(raw.observedAt, `${label}.observedAt`, { min: 1 }),
    confidence: raw.confidence,
  };
}

// The add-on's Auction House capture switch (holdfast docs/AUCTION_HOUSE.md).
// Anything but a well-formed "on" is off: a bad switch never costs the
// wishlists, and never turns capture on.
function normalizeAuctionCapture(raw) {
  if (!isObject(raw) || raw.enabled !== true) return { enabled: false };
  if (!Number.isSafeInteger(raw.expiresAt) || raw.expiresAt < 1) return { enabled: false };
  let marketKeys;
  try {
    marketKeys = requireList(raw.markets, "auctionCapture.markets");
  } catch {
    return { enabled: false };
  }
  const validMarketKeys = [...new Set(marketKeys.filter((key) => typeof key === "string" && key.length <= LOOT_LIMITS.key && CAPTURE_MARKET_KEY_PATTERN.test(key)))]
    .slice(0, LOOT_LIMITS.captureMarkets);
  return validMarketKeys.length
    ? { enabled: true, expiresAt: raw.expiresAt, markets: validMarketKeys }
    : { enabled: false };
}

// The website's answer as the bounded, checked document that is written to
// disk. Throws on anything the contract does not allow: a malformed part
// rejects the whole snapshot, because a half-read wishlist is worse than
// yesterday's. Lists longer than the bounds are cut, not refused.
export function normalizeLootSnapshot(body) {
  if (!isObject(body)) rejectSnapshot("the snapshot must be an object");
  if (body.schemaVersion !== LOOT_SCHEMA_VERSION) rejectSnapshot(`unsupported loot snapshot schema ${JSON.stringify(body.schemaVersion)}`);
  const boe = isObject(body.boe) ? body.boe : rejectSnapshot("boe is missing");
  const markets = {};
  for (const [key, market] of Object.entries(isObject(boe.markets) ? boe.markets : {}).slice(0, LOOT_LIMITS.markets)) {
    if (!isObject(market)) rejectSnapshot(`boe.markets[${key}] must be an object`);
    const items = requireList(market.items, `boe.markets[${key}].items`).slice(0, LOOT_LIMITS.boeItems).map((entry, index) => normalizeBoeItem(entry, `boe.markets[${key}].items[${index}]`));
    markets[requireText(key, "boe market key", LOOT_LIMITS.key)] = { name: requireText(market.name, `boe.markets[${key}].name`, LOOT_LIMITS.name, { optional: true }), items };
  }
  const knownMarketKeys = new Set(Object.keys(markets));
  const snapshot = {
    schemaVersion: LOOT_SCHEMA_VERSION,
    revision: requireInteger(body.revision, "revision"),
    generatedAt: requireInteger(body.generatedAt, "generatedAt", { min: 1 }),
    characters: requireList(body.characters, "characters").slice(0, LOOT_LIMITS.characters).map((entry, index) => normalizeCharacter(entry, `characters[${index}]`, knownMarketKeys)),
    boe: { floorCopper: requireInteger(boe.floorCopper, "boe.floorCopper", { min: 1 }), maxAgeSeconds: requireInteger(boe.maxAgeSeconds, "boe.maxAgeSeconds", { min: 60 }), markets },
    auctionCapture: normalizeAuctionCapture(body.auctionCapture),
  };
  return { ...snapshot, digest: lootContentDigest(snapshot), wishlistDigest: wishlistContentDigest(snapshot) };
}

function stringifyWithSortedKeys(value) {
  if (Array.isArray(value)) return `[${value.map(stringifyWithSortedKeys).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stringifyWithSortedKeys(value[key])}`).join(",")}}`;
  return JSON.stringify(value ?? null);
}

// A digest of what the add-on will read, without the time it was generated:
// the same wishlists and values are the same file.
export function lootContentDigest({ revision, characters, boe, auctionCapture: capture }) {
  return createHash("sha256").update(stringifyWithSortedKeys({ revision, characters, boe, ...(capture ? { auctionCapture: capture } : {}) })).digest("hex").slice(0, 16);
}

// The wishlists alone: what decides whether a new file is worth a /reload.
// BoE values and the capture switch also live in the file, but a refreshed
// price is no reason to interrupt a game.
export function wishlistContentDigest({ characters }) {
  return createHash("sha256").update(stringifyWithSortedKeys(characters)).digest("hex").slice(0, 16);
}

function lootInboxMarker(digest) {
  return `-- Guildweaver Bridge loot ${digest}`;
}

// Lua string: every control character escaped, so website text can only
// ever be data. A lone UTF-16 surrogate has no UTF-8 form: it is written as
// U+FFFD, or the file would not read back as written and every later write
// would fail.
export function quoteLuaString(value) {
  let quoted = '"';
  for (const character of String(value)) {
    const code = character.codePointAt(0);
    if (character === "\\") quoted += "\\\\";
    else if (character === '"') quoted += '\\"';
    else if (code < 32 || code === 127) quoted += `\\${String(code).padStart(3, "0")}`;
    else if (code >= 0xd800 && code <= 0xdfff) quoted += "\uFFFD";
    else quoted += character;
  }
  return `${quoted}"`;
}

function formatLuaNumber(value) {
  if (!Number.isFinite(value)) throw new Error("Cannot serialize a non-finite Lua number");
  return String(value);
}

function itemSourcesSource(sources) {
  if (!sources?.length) return "";
  return `, sources = { ${sources.map((source) => `{ instanceId = ${formatLuaNumber(source.instanceId)}, dungeon = ${quoteLuaString(source.dungeon)}, boss = ${quoteLuaString(source.boss)}`
    + `, kind = ${quoteLuaString(source.kind)}, confidence = ${quoteLuaString(source.confidence)}${source.npcId ? `, npcId = ${formatLuaNumber(source.npcId)}` : ""} }`).join(", ")} }`;
}

// One item per line and short keys for the watchlist, so the file stays
// small: a few hundred bytes per wishlist item, about fifty per BoE item.
// `writtenAt` (when this content was written, Unix seconds) is outside the
// digest: the file is only ever rewritten when the digest changes.
export function lootInboxSource(snapshot, { writtenAt = 0 } = {}) {
  const lines = [lootInboxMarker(snapshot.digest), "local _, GW = ...", "", "GW.BridgeLoot = {",
    `    schemaVersion = ${LOOT_SCHEMA_VERSION}, contractVersion = ${LOOT_CONTRACT_VERSION}, digest = ${quoteLuaString(snapshot.digest)}, revision = ${formatLuaNumber(snapshot.revision)}, generatedAt = ${formatLuaNumber(snapshot.generatedAt)},`
      + `${writtenAt > 0 ? ` writtenAt = ${formatLuaNumber(writtenAt)},` : ""}`,
    "    characters = {"];
  for (const entry of snapshot.characters) {
    lines.push(`        { id = ${quoteLuaString(entry.id)}, name = ${quoteLuaString(entry.name)}, realm = ${quoteLuaString(entry.realm)}, region = ${quoteLuaString(entry.region)},`
      + `${entry.marketKey ? ` marketKey = ${quoteLuaString(entry.marketKey)},` : ""} aliases = { ${entry.aliases.map(quoteLuaString).join(", ")} },`);
    lines.push(`          wishlist = { revision = ${formatLuaNumber(entry.wishlist.revision)}, updatedAt = ${formatLuaNumber(entry.wishlist.updatedAt)}, items = {`);
    for (const item of entry.wishlist.items) {
      lines.push(`            { itemId = ${formatLuaNumber(item.itemId)}, itemKey = ${quoteLuaString(item.itemKey)}, priority = ${quoteLuaString(item.priority)}`
        + `${item.note ? `, note = ${quoteLuaString(item.note)}` : ""}${item.name ? `, name = ${quoteLuaString(item.name)}` : ""}`
        + `${item.qualityId === null ? "" : `, qualityId = ${formatLuaNumber(item.qualityId)}`}${item.source ? `, source = ${quoteLuaString(item.source)}` : ""}`
        + `${item.instanceId ? `, instanceId = ${formatLuaNumber(item.instanceId)}` : ""}${itemSourcesSource(item.sources)} },`);
    }
    lines.push("          } } },");
  }
  lines.push("    },", `    boe = { floorCopper = ${formatLuaNumber(snapshot.boe.floorCopper)}, maxAgeSeconds = ${formatLuaNumber(snapshot.boe.maxAgeSeconds)}, markets = {`);
  for (const [key, market] of Object.entries(snapshot.boe.markets).sort(([left], [right]) => (left < right ? -1 : 1))) {
    lines.push(`        [${quoteLuaString(key)}] = { name = ${quoteLuaString(market.name)}, items = {`);
    // k: item key, id: item id, v: copper, t: observed at, c: confidence.
    for (const item of market.items) {
      lines.push(`            { k = ${quoteLuaString(item.itemKey)}, id = ${formatLuaNumber(item.itemId)}, v = ${formatLuaNumber(item.value)}, t = ${formatLuaNumber(item.observedAt)}, c = ${quoteLuaString(item.confidence)} },`);
    }
    lines.push("        } },");
  }
  lines.push("    } },");
  const capture = snapshot.auctionCapture || { enabled: false };
  lines.push(capture.enabled
    ? `    auctionCapture = { enabled = true, expiresAt = ${formatLuaNumber(capture.expiresAt)}, markets = { ${capture.markets.map(quoteLuaString).join(", ")} } },`
    : "    auctionCapture = { enabled = false },");
  lines.push("}", "");
  return lines.join("\n");
}

async function fetchLootSnapshot(config, etag, fetchImpl) {
  const response = await fetchImpl(`${config.holdfastUrl}/api/bridge/loot/snapshot`, {
    headers: { Authorization: `Bearer ${config.deviceToken}`, ...(etag ? { "If-None-Match": `"${etag}"` } : {}) },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (response.status === 304) return { status: 304 };
  const raw = await response.text();
  if (!response.ok) return { status: response.status, raw };
  return { status: 200, raw, etag: String(response.headers?.get?.("etag") || "").replace(/^W\//, "").replace(/"/g, "") };
}

// One loot sync, when it is due. Changes `state` (the bridge state's loot
// section) and returns what happened:
//   skipped      not due yet, or the bridge is not paired
//   unsupported  the website has no loot endpoint (older release)
//   unchanged    the website has nothing newer than the file
//   updated      a new file was written
//   stale        the answer is older than what was last written; ignored
//   invalid      the answer broke the contract; the file was not touched
//   failed       no answer (offline, server error); tried again next time
export async function syncLoot(config, state, { fetchImpl = fetch, log = console.log, now = Date.now } = {}) {
  const timestamp = now();
  if (!config.lootSyncIntervalMs || !config.deviceToken || !config.holdfastUrl) return { status: "skipped" };
  if (timestamp < state.unsupportedUntil) return { status: "skipped" };
  if (state.lastSyncAt && timestamp >= state.lastSyncAt && timestamp - state.lastSyncAt < config.lootSyncIntervalMs) return { status: "skipped" };

  // The file must still be the one last written: after an add-on update or
  // a damaged file, the whole snapshot is fetched and written again.
  let marker = null;
  try {
    marker = readGeneratedMarker(config);
  } catch {
    marker = null;
  }
  const isFileCurrent = Boolean(state.digest) && marker === lootInboxMarker(state.digest);

  let answer;
  try {
    answer = await fetchLootSnapshot(config, isFileCurrent ? state.etag : "", fetchImpl);
  } catch (error) {
    state.lastSyncAt = timestamp;
    log(`Loot sync will retry: ${error.message}`);
    return { status: "failed" };
  }
  state.lastSyncAt = timestamp;

  if (answer.status === 304) return { status: "unchanged" };
  if (answer.status === 404) {
    state.unsupportedUntil = timestamp + UNSUPPORTED_RETRY_MS;
    return { status: "unsupported" };
  }
  if (answer.status !== 200) {
    // A revoked device is the quest sync's to report and repair.
    if (answer.status !== 401) log(`Loot sync will retry: Holdfast answered HTTP ${answer.status}.`);
    return { status: "failed", httpStatus: answer.status };
  }

  let snapshot;
  try {
    if (Buffer.byteLength(answer.raw, "utf8") > LOOT_LIMITS.responseBytes) rejectSnapshot("the snapshot is too large");
    let body;
    try {
      body = JSON.parse(answer.raw);
    } catch {
      rejectSnapshot("the snapshot is not JSON");
    }
    snapshot = normalizeLootSnapshot(body);
  } catch (error) {
    if (!(error instanceof InvalidSnapshotError)) throw error;
    log(`Ignored an invalid loot snapshot (${error.message}); the wishlist already in the add-on is kept.`);
    return { status: "invalid", error: error.message };
  }

  // Older than what is on disk (a delayed answer, a lagging replica): the
  // newer file stays. A lower revision generated later is the website
  // itself having been restored, and is accepted.
  const isOlderThanFile =
    snapshot.generatedAt < state.generatedAt ||
    (snapshot.generatedAt === state.generatedAt && snapshot.revision < state.revision);
  if (isFileCurrent && isOlderThanFile) {
    log(`Ignored a stale loot snapshot (revision ${snapshot.revision}, older than the one in the add-on).`);
    return { status: "stale" };
  }

  let written;
  try {
    written = writeLootInbox(config, lootInboxSource(snapshot, { writtenAt: Math.floor(timestamp / 1000) }));
  } catch (error) {
    log(`Could not write the loot inbox: ${error.message}`);
    return { status: "failed" };
  }
  const wishlistChanged = written.changed && snapshot.wishlistDigest !== state.wishlistDigest;
  Object.assign(state, { etag: answer.etag, digest: snapshot.digest, wishlistDigest: snapshot.wishlistDigest, revision: snapshot.revision, generatedAt: snapshot.generatedAt });
  if (!written.changed) return { status: "unchanged" };
  const wishlistItemCount = snapshot.characters.reduce((sum, entry) => sum + entry.wishlist.items.length, 0);
  log(wishlistChanged
    ? `Loot inbox updated (wishlist revision ${snapshot.revision}, ${wishlistItemCount} wanted item${wishlistItemCount === 1 ? "" : "s"} on ${snapshot.characters.length} character${snapshot.characters.length === 1 ? "" : "s"}); /reload to apply in WoW.`
    : `Loot inbox refreshed (BoE values or Auction House capture; wishlists unchanged); WoW picks it up at the next login or /reload.`);
  return { status: "updated", revision: snapshot.revision, characters: snapshot.characters.length, wanted: wishlistItemCount, wishlistChanged };
}
