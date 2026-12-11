// Line parser for WoW Forever native combat logs (COMBAT_LOG_VERSION 22,
// retail-style). One line becomes one plain event object, or null when the
// line cannot be read. It never throws on bad input.
//
// Line format: `<M/D[/YYYY] HH:MM:SS.fff[f][+-offset]>  EVENT,params...`
// (two spaces). Params are CSV with double-quoted strings; COMBATANT_INFO
// also nests `[...]` and `(...)` groups.
//
// The layout below is derived from the retail v20+ format. Where Forever may
// differ, suffix boundaries are taken from field counts and the advanced
// block is recognised by its two leading GUIDs instead of assumed.
import { createHash } from "node:crypto";

export const AFFILIATION_MINE = 0x1;
export const AFFILIATION_PARTY = 0x2;
export const AFFILIATION_RAID = 0x4;
export const AFFILIATION_OUTSIDER = 0x8;
export const REACTION_FRIENDLY = 0x10;
export const REACTION_NEUTRAL = 0x20;
export const REACTION_HOSTILE = 0x40;
export const CONTROL_PLAYER = 0x100;
export const CONTROL_NPC = 0x200;
export const TYPE_PLAYER = 0x400;
export const TYPE_NPC = 0x800;
export const TYPE_PET = 0x1000;
export const TYPE_GUARDIAN = 0x2000;
export const TYPE_OBJECT = 0x4000;

export const NIL_GUID = "0000000000000000";
const GUID_PREFIXES = new Set(["Player", "Creature", "Pet", "Vehicle", "GameObject", "Item", "Vignette", "Corpse", "Cast", "BattlePet", "Instance", "Uniq", "AreaTrigger"]);

// Events without the 8 base unit params.
const SPECIAL_EVENTS = new Set([
  "COMBAT_LOG_VERSION", "ENCOUNTER_START", "ENCOUNTER_END", "ZONE_CHANGE", "MAP_CHANGE", "COMBATANT_INFO",
  "CHALLENGE_MODE_START", "CHALLENGE_MODE_END", "WORLD_MARKER_PLACED", "WORLD_MARKER_REMOVED", "EMOTE",
  "ARENA_MATCH_START", "ARENA_MATCH_END", "COMBAT_LOG_INFO",
]);

const FAMILY_SPELL = 1;
const FAMILY_SWING = 2;
const FAMILY_ENV = 3;
const FAMILY_PLAIN = 4;

const eventInfoCache = new Map();

function eventInfo(event) {
  let info = eventInfoCache.get(event);
  if (info) return info;
  let family = FAMILY_PLAIN;
  let suffix = event;
  if (event.startsWith("SPELL_PERIODIC_") || event.startsWith("SPELL_BUILDING_")) { family = FAMILY_SPELL; suffix = event.slice(15); }
  else if (event.startsWith("SPELL_") || event.startsWith("RANGE_")) { family = FAMILY_SPELL; suffix = event.slice(6); }
  else if (event.startsWith("SWING_")) { family = FAMILY_SWING; suffix = event.slice(6); }
  else if (event.startsWith("ENVIRONMENTAL_")) { family = FAMILY_ENV; suffix = event.slice(14); }
  else if (event === "DAMAGE_SHIELD" || event === "DAMAGE_SPLIT") { family = FAMILY_SPELL; suffix = "DAMAGE"; }
  else if (event === "DAMAGE_SHIELD_MISSED") { family = FAMILY_SPELL; suffix = "MISSED"; }
  info = { family, suffix, periodic: event.startsWith("SPELL_PERIODIC_") };
  if (eventInfoCache.size < 512) eventInfoCache.set(event, info);
  return info;
}

export function isGuidLike(value) {
  if (typeof value !== "string") return false;
  if (value === NIL_GUID) return true;
  const dash = value.indexOf("-");
  return dash > 0 && GUID_PREFIXES.has(value.slice(0, dash));
}

export function isRealGuid(value) {
  return typeof value === "string" && value !== NIL_GUID && value.indexOf("-") > 0;
}

const npcIdCache = new Map();

export function npcIdFromGuid(guid) {
  if (typeof guid !== "string") return 0;
  const cached = npcIdCache.get(guid);
  if (cached !== undefined) return cached;
  const id = npcIdOf(guid);
  if (npcIdCache.size >= 4096) npcIdCache.clear();
  npcIdCache.set(guid, id);
  return id;
}

function npcIdOf(guid) {
  if (!(guid.startsWith("Creature-") || guid.startsWith("Vehicle-") || guid.startsWith("Pet-") || guid.startsWith("GameObject-"))) return 0;
  const parts = guid.split("-");
  const id = Number(parts[5]);
  return Number.isInteger(id) && id > 0 ? id : 0;
}

export function parseFlags(value) {
  if (!value) return 0;
  const number = value.charCodeAt(0) === 48 && (value.charCodeAt(1) === 120 || value.charCodeAt(1) === 88)
    ? parseInt(value.slice(2), 16)
    : parseInt(value, 10);
  return Number.isFinite(number) ? number >>> 0 : 0;
}

function num(value) {
  if (value === undefined) return 0;
  const number = +value;
  return number === number ? number : 0;
}

function bool(value) {
  return value === "1" || value === "true";
}

// ---------------------------------------------------------------------------
// Field splitting

// Flat CSV with double-quoted strings (every event except COMBATANT_INFO).
export function splitFields(line, start) {
  const out = [];
  const length = line.length;
  let index = start;
  while (index <= length) {
    if (line.charCodeAt(index) === 34) {
      let end = line.indexOf('"', index + 1);
      if (end < 0) end = length;
      out.push(line.slice(index + 1, end));
      index = end + 1;
      if (index < length && line.charCodeAt(index) !== 44) {
        const comma = line.indexOf(",", index);
        if (comma < 0) return out;
        index = comma;
      }
      index += 1;
    } else {
      let end = line.indexOf(",", index);
      if (end < 0) end = length;
      out.push(line.slice(index, end));
      index = end + 1;
    }
  }
  return out;
}

// CSV with nested `[...]`/`(...)` groups; each group becomes an array.
export function splitNested(line, start) {
  const root = [];
  const stack = [root];
  let current = root;
  let fieldStart = start;
  let quoted = null;
  let afterGroup = false;
  const length = line.length;
  const pushValue = (end) => {
    if (quoted !== null) current.push(quoted);
    else current.push(line.slice(fieldStart, end).trim());
    quoted = null;
  };
  for (let index = start; index < length; index++) {
    const code = line.charCodeAt(index);
    if (code === 34) {
      let end = line.indexOf('"', index + 1);
      if (end < 0) end = length;
      quoted = line.slice(index + 1, end);
      index = end;
    } else if (code === 91 || code === 40) {
      const group = [];
      current.push(group);
      stack.push(group);
      current = group;
      fieldStart = index + 1;
      quoted = null;
      afterGroup = false;
    } else if (code === 93 || code === 41) {
      if (!afterGroup && (index > fieldStart || quoted !== null || current.length > 0)) pushValue(index);
      if (stack.length > 1) stack.pop();
      current = stack[stack.length - 1];
      afterGroup = true;
      fieldStart = index + 1;
      quoted = null;
    } else if (code === 44) {
      if (afterGroup) afterGroup = false;
      else pushValue(index);
      fieldStart = index + 1;
    }
  }
  if (!afterGroup && (length > fieldStart || quoted !== null || root.length > 0)) pushValue(length);
  return root;
}

// ---------------------------------------------------------------------------
// Timestamps

const DATE_PATTERN = /^(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\s+(\d{1,2}):(\d{2}):(\d{2})$/;

// Parses one timestamp into UTC epoch ms. `cache` is a per-file object that
// remembers the last whole second, so most lines skip the regex.
export function parseTimestamp(text, cache = {}) {
  const dot = text.indexOf(".");
  let secondsEnd = dot;
  if (secondsEnd < 0) {
    // No fraction: the offset (if any) follows the seconds directly.
    const match = /[+-]\d/.exec(text.slice(text.lastIndexOf(":") + 1));
    secondsEnd = match ? text.lastIndexOf(":") + 1 + match.index : text.length;
  }
  const prefix = text.slice(0, secondsEnd);
  let fractionMs = 0;
  let index = dot < 0 ? secondsEnd : dot + 1;
  if (dot >= 0) {
    let digits = 0;
    let value = 0;
    while (index < text.length) {
      const code = text.charCodeAt(index);
      if (code < 48 || code > 57) break;
      if (digits < 6) { value = value * 10 + (code - 48); digits += 1; }
      index += 1;
    }
    fractionMs = digits ? Math.round((value / 10 ** digits) * 1000) : 0;
  }
  const offsetText = text.slice(index).trim();
  let offsetHours = null;
  if (offsetText) {
    const match = /^([+-])(\d{1,2})(?:[.:](\d{1,2}))?$/.exec(offsetText);
    if (!match) return null;
    const minutes = match[3] ? (offsetText.includes(":") ? Number(match[3]) : Number("0." + match[3]) * 60) : 0;
    offsetHours = (match[1] === "-" ? -1 : 1) * (Number(match[2]) + minutes / 60);
  }
  let base;
  if (cache.prefix === prefix && cache.offsetHours === offsetHours) {
    base = cache.base;
  } else {
    const match = DATE_PATTERN.exec(prefix.trim());
    if (!match) return null;
    const month = Number(match[1]);
    const day = Number(match[2]);
    let year = match[3] ? Number(match[3]) : null;
    if (year !== null && year < 100) year += 2000;
    if (year === null) {
      year = cache.yearHint || new Date().getUTCFullYear();
      // A log started in December that runs into January.
      if (cache.monthHint && month < cache.monthHint) year += 1;
    }
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = Number(match[6]);
    if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 60) return null;
    base = offsetHours === null
      ? new Date(year, month - 1, day, hour, minute, second).getTime()
      : Date.UTC(year, month - 1, day, hour, minute, second) - Math.round(offsetHours * 3_600_000);
    if (!Number.isFinite(base)) return null;
    cache.prefix = prefix;
    cache.offsetHours = offsetHours;
    cache.base = base;
  }
  return { ms: base + fractionMs, hasOffset: offsetHours !== null };
}

// Year and month hints from `WoWCombatLog-MMDDYY_HHMMSS.txt`.
export function fileDateHints(fileName) {
  const match = /WoWCombatLog-(\d{2})(\d{2})(\d{2})_\d{6}/i.exec(fileName || "");
  if (!match) return {};
  return { yearHint: 2000 + Number(match[3]), monthHint: Number(match[1]) };
}

// ---------------------------------------------------------------------------
// Events

// Only the advanced fields the bridge uses are converted (speed); the
// position, power and stat fields are left in the line.
function readAdvanced(fields, index) {
  return {
    infoGuid: fields[index],
    ownerGuid: fields[index + 1],
    hp: num(fields[index + 2]),
    maxHp: num(fields[index + 3]),
    powerType: parseInt(fields[index + 8], 10) || 0,
    powerCost: parseInt(fields[index + 11], 10) || 0,
    uiMapId: num(fields[index + 14]),
    level: num(fields[index + 16]),
  };
}

function hasAdvancedAt(fields, index, length) {
  return fields.length >= index + length && isGuidLike(fields[index]) && isGuidLike(fields[index + 1]);
}

function decodeSuffix(event, fields, index) {
  const count = fields.length - index;
  switch (event.suffix) {
    case "DAMAGE":
    case "DAMAGE_LANDED": {
      // amount, baseAmount, overkill, school, resisted, blocked, absorbed,
      // critical, glancing, crushing[, isOffHand...]; older layouts lack
      // baseAmount (9 fields).
      const hasBase = count >= 10;
      const at = hasBase ? index + 1 : index;
      event.amount = num(fields[index]);
      event.baseAmount = hasBase ? num(fields[index + 1]) : event.amount;
      event.overkill = Math.max(0, num(fields[at + 1]));
      event.damageSchool = num(fields[at + 2]);
      event.resisted = num(fields[at + 3]);
      event.blocked = num(fields[at + 4]);
      event.absorbed = num(fields[at + 5]);
      event.critical = bool(fields[at + 6]);
      event.glancing = bool(fields[at + 7]);
      event.crushing = bool(fields[at + 8]);
      event.offHand = count >= 11 && hasBase ? bool(fields[at + 9]) : null;
      return true;
    }
    case "MISSED":
      event.missType = fields[index] || "MISS";
      event.offHand = bool(fields[index + 1]);
      event.amountMissed = num(fields[index + 2]);
      event.critical = bool(fields[index + 3]);
      return true;
    case "HEAL": {
      const hasBase = count >= 5;
      const at = hasBase ? index + 1 : index;
      event.amount = num(fields[index]);
      event.overheal = Math.max(0, num(fields[at + 1]));
      event.absorbed = num(fields[at + 2]);
      event.critical = bool(fields[at + 3]);
      return true;
    }
    case "ENERGIZE":
      event.amount = num(fields[index]);
      if (count >= 3) {
        event.overEnergize = num(fields[index + 1]);
        event.powerType = parseInt(fields[index + 2], 10) || 0;
      } else {
        event.overEnergize = 0;
        event.powerType = parseInt(fields[index + 1], 10) || 0;
      }
      return true;
    case "DRAIN":
    case "LEECH":
      event.amount = num(fields[index]);
      event.powerType = parseInt(fields[index + 1], 10) || 0;
      return true;
    case "INTERRUPT":
    case "DISPEL":
    case "DISPEL_FAILED":
    case "STOLEN":
    case "AURA_BROKEN_SPELL":
      event.extraSpellId = num(fields[index]);
      event.extraSpellName = fields[index + 1] || "";
      event.auraType = fields[index + 3] || null;
      return true;
    case "AURA_APPLIED":
    case "AURA_REMOVED":
    case "AURA_REFRESH":
    case "AURA_APPLIED_DOSE":
    case "AURA_REMOVED_DOSE":
    case "AURA_BROKEN":
      event.auraType = fields[index] === "DEBUFF" ? "DEBUFF" : "BUFF";
      return true;
    default:
      return true;
  }
}

// SPELL_ABSORBED: [attacker spell triple,] casterGUID, casterName, casterFlags,
// casterRaidFlags, absorbSpellId, absorbSpellName, absorbSchool, amount, ...
function decodeAbsorbed(event, fields) {
  let index = 8;
  if (!isGuidLike(fields[index])) {
    event.spellId = num(fields[8]);
    event.spellName = fields[9] || "";
    event.school = num(fields[10]);
    index = 11;
  }
  if (!isGuidLike(fields[index]) || fields.length < index + 8) return false;
  event.absorber = fields[index];
  event.absorberFlags = parseFlags(fields[index + 2]);
  event.absorbSpellId = num(fields[index + 4]);
  event.absorbSpellName = fields[index + 5] || "";
  event.amount = num(fields[index + 7]);
  return true;
}

// Parses one line. `context` carries per-file state: timestamp cache and
// year hints, and `advancedLength` (17 for v20+).
export function parseLine(line, context = {}) {
  if (!line) return null;
  if (line.charCodeAt(line.length - 1) === 13) line = line.slice(0, -1);
  let separator = line.indexOf("  ");
  let eventStart = separator + 2;
  if (separator <= 0) {
    // Tolerate a single space between the time and the event.
    const match = /^(\S+ \S+?) ([A-Z][A-Z0-9_]*(?:,|$))/.exec(line);
    if (!match) return null;
    separator = match[1].length;
    eventStart = separator + 1;
  }
  const timestamp = parseTimestamp(line.slice(0, separator), context.timeCache || (context.timeCache = {}));
  if (!timestamp) return null;
  while (line.charCodeAt(eventStart) === 32) eventStart += 1;
  const comma = line.indexOf(",", eventStart);
  const name = comma < 0 ? line.slice(eventStart) : line.slice(eventStart, comma);
  if (!name || !/^[A-Z][A-Z0-9_]*$/.test(name)) return null;
  const ts = timestamp.ms;
  context.hasOffset = timestamp.hasOffset;

  if (SPECIAL_EVENTS.has(name)) {
    const args = comma < 0 ? [] : name === "COMBATANT_INFO" ? splitNested(line, comma + 1) : splitFields(line, comma + 1);
    return { ts, event: name, special: true, args };
  }

  const fields = comma < 0 ? [] : splitFields(line, comma + 1);
  if (fields.length < 8 || !isGuidLike(fields[0]) || !isGuidLike(fields[4])) {
    // An event we do not know with its own layout: readable, not interpreted.
    return fields.length && !isGuidLike(fields[0]) ? { ts, event: name, special: true, args: fields, unknown: true } : null;
  }
  const info = eventInfo(name);
  const event = {
    ts,
    event: name,
    suffix: info.suffix,
    periodic: info.periodic,
    src: fields[0],
    srcName: fields[1],
    srcFlags: parseFlags(fields[2]),
    dst: fields[4],
    dstName: fields[5],
    dstFlags: parseFlags(fields[6]),
    spellId: 0,
    spellName: null,
    school: 1,
    adv: null,
  };
  const advancedLength = context.advancedLength || 17;
  let index = 8;
  if (info.family === FAMILY_SPELL) {
    if (info.suffix === "ABSORBED") return decodeAbsorbed(event, fields) ? event : null;
    event.spellId = num(fields[8]);
    event.spellName = fields[9] || "";
    event.school = num(fields[10]);
    index = 11;
  } else if (info.family === FAMILY_ENV) {
    // Retail writes the advanced block before the environmental type.
    if (hasAdvancedAt(fields, index, advancedLength)) {
      event.adv = readAdvanced(fields, index);
      index += advancedLength;
    }
    event.envType = fields[index] || "";
    event.spellName = event.envType;
    index += 1;
  } else if (info.family === FAMILY_SWING) {
    event.spellName = "Melee";
  }
  if (!event.adv && hasAdvancedAt(fields, index, advancedLength)) {
    event.adv = readAdvanced(fields, index);
    index += advancedLength;
  }
  decodeSuffix(event, fields, index);
  return event;
}

// ---------------------------------------------------------------------------
// COMBATANT_INFO

// Retail spec ids → class ids. Used only when a COMBATANT_INFO scalar is a
// known spec id; Forever may write 0 there.
const SPEC_CLASS = new Map([
  [71, 1], [72, 1], [73, 1], [65, 2], [66, 2], [70, 2], [253, 3], [254, 3], [255, 3], [259, 4], [260, 4], [261, 4],
  [256, 5], [257, 5], [258, 5], [250, 6], [251, 6], [252, 6], [262, 7], [263, 7], [264, 7], [62, 8], [63, 8], [64, 8],
  [265, 9], [266, 9], [267, 9], [268, 10], [269, 10], [270, 10], [102, 11], [103, 11], [104, 11], [105, 11],
]);

function isNumeric(value) {
  return typeof value === "string" && value !== "" && Number.isFinite(+value);
}

function equipmentScore(array) {
  if (!Array.isArray(array) || array.length < 10 || array.length > 30) return 0;
  let score = 0;
  for (const item of array) {
    if (Array.isArray(item) && item.length >= 2 && isNumeric(item[0]) && Number.isInteger(+item[0])) score += 1;
  }
  return score >= Math.min(10, array.length * 0.8) ? score : 0;
}

// Never assumes stat positions: the GUID is first, the equipment is the
// array that looks like 10-30 `(itemId, ilvl, ...)` tuples, the talents are
// the array before it, and the spec is the last scalar before any array.
export function analyzeCombatantInfo(args) {
  if (!Array.isArray(args) || !isGuidLike(args[0])) return null;
  const firstArray = args.findIndex(Array.isArray);
  const scalars = args.slice(1, firstArray < 0 ? args.length : firstArray);
  let equipmentIndex = -1;
  let best = 0;
  args.forEach((value, index) => {
    const score = equipmentScore(value);
    if (score > best) { best = score; equipmentIndex = index; }
  });
  const gear = [];
  if (equipmentIndex >= 0) {
    args[equipmentIndex].forEach((item, index) => {
      if (!Array.isArray(item)) return;
      const itemId = Number(item[0]);
      if (!Number.isInteger(itemId) || itemId <= 0) return;
      const enchants = item[2];
      const enchantId = Array.isArray(enchants) ? Number(enchants[0]) || 0 : Number(enchants) || 0;
      gear.push({ slotId: index + 1, itemId, enchantId });
    });
  }
  let talents = null;
  for (let index = (equipmentIndex >= 0 ? equipmentIndex : args.length) - 1; index > 0; index--) {
    if (Array.isArray(args[index])) { talents = args[index]; break; }
  }
  const specCandidate = scalars.length ? Number(scalars[scalars.length - 1]) : NaN;
  const specId = SPEC_CLASS.has(specCandidate) ? specCandidate : null;
  return {
    guid: args[0],
    faction: scalars.length ? Number(scalars[0]) : null,
    specId,
    classId: specId ? SPEC_CLASS.get(specId) : null,
    gear,
    talentsDigest: talents ? "sha1-" + createHash("sha1").update(JSON.stringify(talents)).digest("hex").slice(0, 16) : null,
  };
}
