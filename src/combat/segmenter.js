// Splits a combat log into encounters (ADR D2).
//
// Boss encounters run from ENCOUNTER_START to ENCOUNTER_END. Everything
// else starts at the first hostile action by or against the player (or the
// player's own pet) and ends after 6 s with no hostile action involving the
// player's side, so overlapping pulls merge.
//
// Resumability: before the line that opens an encounter is applied, the
// segmenter snapshots its small context with that line's byte offset. A
// reader that persists `safePoint()` and later restarts from it rebuilds the
// open encounter exactly, so the derived encounter keys never change.
import {
  AFFILIATION_MINE, AFFILIATION_PARTY, AFFILIATION_RAID, CONTROL_PLAYER, REACTION_FRIENDLY, REACTION_HOSTILE,
  REACTION_NEUTRAL, TYPE_PLAYER, NIL_GUID, analyzeCombatantInfo, fileDateHints, isRealGuid, parseLine,
} from "./parser.js";
import {
  EncounterBuilder, SIDE_ENEMY, SIDE_FRIEND, SIDE_HOSTILE_PLAYER, SIDE_NONE, SIDE_OTHER, SIDE_PARTY, SIDE_PET, SIDE_SELF,
  isFoe, isMine,
} from "./encounter.js";

export const IDLE_MS = 6_000;
const WALL_SLACK_MS = 30_000;
const BOSS_STALL_MS = 10 * 60_000;
const MAX_ENCOUNTER_MS = 60 * 60_000;
const FARMING_WINDOW_MS = 15 * 60_000;
const FARMING_MAX_MS = 60_000;
const MAX_PETS = 64;
const GROUP_MEMORY_MS = 10 * 60_000;
const MAX_SELF_AURAS = 96;
const MAX_OTHERS = 256;
const HOSTILE_SUFFIXES = new Set(["DAMAGE", "MISSED", "INTERRUPT", "LEECH", "DRAIN", "DISPEL", "STOLEN"]);

export function emptyContext() {
  return {
    v: 1, header: null, owner: null, ownerCombatant: null, zone: null, map: null, boss: null,
    pets: {}, selfAuras: {}, recentSolo: [], timeBasis: null, logStartTs: null, lastTs: null,
    // Group evidence without identities: the last group size observed and
    // when a party/raid member was last seen.
    group: { size: 1, at: null, partySeenAt: null },
    lines: { parsed: 0, unparsed: 0 },
  };
}

function clone(value) {
  return structuredClone(value);
}

function intArg(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

export class Segmenter {
  constructor({ context = null, fileName = "", position = 0 } = {}) {
    this.ctx = context ? clone(context) : emptyContext();
    this.ctx.lines ||= { parsed: 0, unparsed: 0 };
    this.ctx.group ||= { size: 1, at: null, partySeenAt: null };
    this.parseContext = { timeCache: { ...fileDateHints(fileName) }, advancedLength: this.ctx.header?.version >= 20 || !this.ctx.header ? 17 : 16 };
    this.current = null;
    this.openSnapshot = null;
    this.finished = [];
    this.others = new Map();
    this.position = position;
  }

  // Feeds one line; `offset` is its first byte, `end` the byte after it.
  processLine(line, offset, end) {
    const event = parseLine(line, this.parseContext);
    if (!event) {
      this.current?.noteLine(false);
      this.ctx.lines.unparsed += 1;
    } else {
      this.ctx.timeBasis = this.parseContext.hasOffset === false ? "local_tz" : "log_offset";
      this.handle(event, offset);
      this.current?.noteLine(true);
      this.ctx.lines.parsed += 1;
    }
    this.position = end;
  }

  side(guid, flags) {
    if (!guid || guid === NIL_GUID) return SIDE_NONE;
    const owner = this.ctx.owner?.guid;
    if (guid === owner) return SIDE_SELF;
    if (this.ctx.pets[guid]) return SIDE_PET;
    if (flags & AFFILIATION_MINE) return flags & TYPE_PLAYER ? (owner ? SIDE_OTHER : SIDE_SELF) : SIDE_PET;
    if (flags & REACTION_FRIENDLY) return flags & TYPE_PLAYER && flags & (AFFILIATION_PARTY | AFFILIATION_RAID) ? SIDE_PARTY : SIDE_FRIEND;
    if (flags & (REACTION_HOSTILE | REACTION_NEUTRAL)) return flags & CONTROL_PLAYER ? SIDE_HOSTILE_PLAYER : SIDE_ENEMY;
    return SIDE_OTHER;
  }

  setOwner(guid, name) {
    if (this.ctx.owner?.guid === guid) return;
    if (this.ctx.owner) {
      // Another character logged in on the same log.
      if (this.current) this.close({ missingEnd: true });
      this.ctx.pets = {};
      this.ctx.selfAuras = {};
      this.ctx.recentSolo = [];
    }
    this.ctx.owner = { guid, name: name || null };
    this.ctx.ownerCombatant = this.others.get(guid) || null;
    this.others.delete(guid);
  }

  addPet(guid) {
    if (this.ctx.pets[guid]) return;
    const keys = Object.keys(this.ctx.pets);
    if (keys.length >= MAX_PETS) delete this.ctx.pets[keys[0]];
    this.ctx.pets[guid] = 1;
  }

  isHostile(event, srcSide, dstSide) {
    const outgoing = isMine(srcSide) && isFoe(dstSide);
    const incoming = isMine(dstSide) && isFoe(srcSide);
    if (!outgoing && !incoming) return false;
    if (HOSTILE_SUFFIXES.has(event.suffix)) return true;
    if (event.suffix === "AURA_APPLIED" || event.suffix === "AURA_REFRESH" || event.suffix === "AURA_APPLIED_DOSE") return event.auraType === "DEBUFF";
    return event.suffix === "CAST_SUCCESS" && outgoing;
  }

  open(ts, offset, boss = null) {
    this.openSnapshot = { offset, context: clone(this.ctx) };
    this.current = new EncounterBuilder({ startTs: ts, ownerGuid: this.ctx.owner?.guid || null, context: this.ctx, boss });
    if (!boss && this.ctx.logStartTs !== null && ts - this.ctx.logStartTs < IDLE_MS) this.current.missingStart = true;
    if (this.ctx.ownerCombatant) this.current.ownerCombatant = this.ctx.ownerCombatant;
  }

  handle(event, offset) {
    const ts = event.ts;
    const current = this.current;
    if (current) {
      if (!current.boss && ts - current.lastHostileTs > IDLE_MS) this.close({ endTs: current.lastHostileTs });
      else if (current.boss && ts - current.lastHostileTs > BOSS_STALL_MS) this.close({ endTs: current.lastHostileTs, missingEnd: true });
      else if (ts - current.startTs > MAX_ENCOUNTER_MS) this.close({ endTs: current.lastTs, missingEnd: true });
    }
    this.ctx.lastTs = ts;
    if (event.special) {
      this.handleSpecial(event, offset);
      return;
    }

    if ((event.srcFlags & (TYPE_PLAYER | AFFILIATION_MINE)) === (TYPE_PLAYER | AFFILIATION_MINE) && isRealGuid(event.src)) this.setOwner(event.src, event.srcName);
    else if ((event.dstFlags & (TYPE_PLAYER | AFFILIATION_MINE)) === (TYPE_PLAYER | AFFILIATION_MINE) && isRealGuid(event.dst)) this.setOwner(event.dst, event.dstName);
    const ownerGuid = this.ctx.owner?.guid;
    if (ownerGuid) {
      if (event.event === "SPELL_SUMMON" && event.src === ownerGuid && isRealGuid(event.dst)) this.addPet(event.dst);
      const adv = event.adv;
      // An advanced block owned by the player is a pet or guardian, unless
      // the unit it describes is hostile.
      if (adv && adv.ownerGuid === ownerGuid && adv.infoGuid !== ownerGuid && isRealGuid(adv.infoGuid)) {
        const flags = adv.infoGuid === event.src ? event.srcFlags : adv.infoGuid === event.dst ? event.dstFlags : 0;
        if (!(flags & (REACTION_HOSTILE | REACTION_NEUTRAL))) this.addPet(adv.infoGuid);
      }
    }

    const srcSide = this.side(event.src, event.srcFlags);
    const dstSide = this.side(event.dst, event.dstFlags);
    if (srcSide === SIDE_PARTY || dstSide === SIDE_PARTY) this.ctx.group.partySeenAt = ts;
    if (event.suffix === "ABSORBED") event.absorberSide = this.side(event.absorber, event.absorberFlags);
    const hostile = this.isHostile(event, srcSide, dstSide);
    if (hostile && !this.current) this.open(ts, offset);
    if (this.current) {
      this.current.add(event, srcSide, dstSide);
      if (hostile) this.current.lastHostileTs = ts;
    }
    if (dstSide === SIDE_SELF) this.trackSelfAura(event);
  }

  trackSelfAura(event) {
    const auras = this.ctx.selfAuras;
    if (event.suffix === "AURA_APPLIED" || event.suffix === "AURA_REFRESH") {
      if (!auras[event.spellId]) {
        const keys = Object.keys(auras);
        if (keys.length >= MAX_SELF_AURAS) delete auras[keys[0]];
      }
      auras[event.spellId] = { name: event.spellName || "", kind: event.auraType === "DEBUFF" ? "debuff" : "buff" };
    } else if (event.suffix === "AURA_REMOVED") {
      delete auras[event.spellId];
    } else if (event.event === "UNIT_DIED") {
      this.ctx.selfAuras = {};
    }
  }

  handleSpecial(event, offset) {
    const args = event.args;
    switch (event.event) {
      case "COMBAT_LOG_VERSION": {
        if (this.current) this.close({ endTs: this.current.lastHostileTs, missingEnd: true });
        const header = { version: intArg(args[0]), advanced: false, build: null, projectId: null };
        for (let index = 1; index + 1 < args.length; index += 2) {
          if (args[index] === "ADVANCED_LOG_ENABLED") header.advanced = args[index + 1] === "1";
          else if (args[index] === "BUILD_VERSION") header.build = args[index + 1];
          else if (args[index] === "PROJECT_ID") header.projectId = intArg(args[index + 1]);
        }
        this.ctx.header = header;
        this.ctx.logStartTs = event.ts;
        this.parseContext.advancedLength = header.version !== null && header.version < 20 ? 16 : 17;
        break;
      }
      case "ZONE_CHANGE": {
        if (this.current) {
          if (this.current.boss) this.close({ endTs: this.current.lastHostileTs, missingEnd: true });
          else this.close({ endTs: this.current.lastHostileTs });
        }
        const difficultyId = intArg(args[2]);
        this.ctx.zone = { instanceId: intArg(args[0]), name: args[1] || null, difficultyId };
        this.ctx.group = { size: 1, at: null, partySeenAt: null };
        this.ctx.map = null;
        break;
      }
      case "MAP_CHANGE": {
        this.ctx.map = { uiMapId: intArg(args[0]), name: args[1] || null };
        if (this.current && !this.current.map) this.current.map = { ...this.ctx.map };
        break;
      }
      case "ENCOUNTER_START": {
        if (this.current) {
          if (this.current.boss) this.close({ endTs: this.current.lastTs, missingEnd: true });
          else this.close({ endTs: this.current.lastHostileTs });
        }
        const boss = { encounterId: intArg(args[0]), name: args[1] || null, difficultyId: intArg(args[2]), groupSize: intArg(args[3]), instanceId: intArg(args[4]) };
        if (boss.groupSize > 0 && boss.groupSize <= 40) this.ctx.group = { ...this.ctx.group, size: boss.groupSize, at: event.ts };
        this.open(event.ts, offset, boss);
        this.ctx.boss = boss;
        break;
      }
      case "ENCOUNTER_END": {
        const encounterId = intArg(args[0]);
        const result = args[4] === "1" ? "kill" : "wipe";
        const fightTimeMs = intArg(args[5]) || 0;
        const current = this.current;
        if (current?.boss && current.boss.encounterId === encounterId) {
          this.close({ endTs: event.ts, bossResult: result });
        } else if (current && !current.boss && fightTimeMs > 0 && current.startTs >= event.ts - fightTimeMs - 2000) {
          // The start was not logged: promote the open fight to the boss.
          current.boss = { encounterId, name: args[1] || null, difficultyId: intArg(args[2]), groupSize: intArg(args[3]), instanceId: this.ctx.zone?.instanceId ?? null };
          current.missingStart = true;
          this.close({ endTs: event.ts, bossResult: result });
        }
        this.ctx.boss = null;
        break;
      }
      case "COMBATANT_INFO": {
        const info = analyzeCombatantInfo(args);
        if (!info) break;
        if (info.guid === this.ctx.owner?.guid) {
          this.ctx.ownerCombatant = info;
          if (this.current) this.current.ownerCombatant = info;
        } else {
          // Other players: memory only, for class counts.
          if (this.others.size >= MAX_OTHERS && !this.others.has(info.guid)) this.others.delete(this.others.keys().next().value);
          this.others.set(info.guid, { specId: info.specId, classId: info.classId, gear: info.gear, talentsDigest: info.talentsDigest });
          this.current?.applyCombatant(info, false, info.guid);
        }
        break;
      }
      default:
        break;
    }
  }

  classify(draft) {
    if (draft.boss) return "boss";
    if (draft.hostilePlayers > 0) return "pvp";
    const inInstance = (this.ctx.zone?.difficultyId ?? 0) > 0 || (draft.zoneContext?.difficultyId ?? 0) > 0;
    if (inInstance) return draft.groupSize >= 2 ? "dungeon_trash" : "solo";
    return draft.groupSize <= 1 ? "solo" : "unknown";
  }

  close({ endTs = null, missingEnd = false, bossResult = null } = {}) {
    const builder = this.current;
    if (!builder) return;
    this.current = null;
    this.openSnapshot = null;
    if (builder.boss) this.ctx.boss = null;
    // Class ids of party members whose COMBATANT_INFO came before the pull.
    for (const [guid, member] of builder.party) {
      if (!member.classId && this.others.get(guid)?.classId) member.classId = this.others.get(guid).classId;
    }
    const draft = builder.finish({ endTs: endTs ?? builder.lastHostileTs, missingEnd, bossResult, ownerCombatant: this.ctx.ownerCombatant });
    const totals = draft.totals;
    const avoided = Object.values(totals.avoided).reduce((sum, value) => sum + value, 0);
    const anyMisses = draft.abilities.some((ability) => ability.misses > 0) || avoided > 0;
    if (!draft.boss && totals.damageDone + totals.damageTaken + totals.healingDone === 0 && !anyMisses && !totals.interrupts) return;
    // A pull the rest of the group never touched is still a group pull.
    const group = this.ctx.group;
    let groupSize = draft.groupSize;
    if (group.at !== null && draft.startTs - group.at <= GROUP_MEMORY_MS) groupSize = Math.max(groupSize, group.size);
    if (group.partySeenAt !== null && draft.startTs - group.partySeenAt <= GROUP_MEMORY_MS) groupSize = Math.max(groupSize, 2);
    if (draft.groupSize > 1) this.ctx.group = { ...group, size: Math.max(draft.groupSize, group.at !== null && draft.endTs - group.at <= GROUP_MEMORY_MS ? group.size : 0), at: draft.endTs };
    draft.groupSize = groupSize;
    draft.party.size = groupSize;
    draft.kind = this.classify(draft);
    if (draft.kind === "solo" && draft.durationMs <= FARMING_MAX_MS && draft.killedNpcIds.length) {
      const recent = this.ctx.recentSolo.filter((entry) => draft.startTs - entry.endTs <= FARMING_WINDOW_MS);
      const repeats = recent.filter((entry) => entry.npcIds.some((npcId) => draft.killedNpcIds.includes(npcId))).length;
      if (repeats >= 2) draft.tags.push("farming");
      recent.push({ endTs: draft.endTs, npcIds: draft.killedNpcIds.slice(0, 8) });
      this.ctx.recentSolo = recent.slice(-20);
    }
    draft.owner = this.ctx.owner ? { ...this.ctx.owner } : null;
    draft.header = this.ctx.header ? { ...this.ctx.header } : null;
    draft.timeBasis = this.ctx.timeBasis || "log_offset";
    this.finished.push(draft);
  }

  // Closes a fight whose idle window has passed on the wall clock even though
  // no later line has arrived yet: only when the file itself has also been
  // quiet that long, so a skewed clock cannot cut a fight short.
  idleCheck(nowMs, fileMtimeMs) {
    const current = this.current;
    if (!current || current.boss) return;
    if (nowMs - fileMtimeMs > IDLE_MS + WALL_SLACK_MS && nowMs - current.lastHostileTs > IDLE_MS + WALL_SLACK_MS) this.close({ endTs: current.lastHostileTs });
  }

  // End of a closed file: whatever is still open is finished now.
  finishAtEof() {
    const current = this.current;
    if (!current) return;
    if (current.boss) {
      this.close({ endTs: current.lastTs, missingEnd: true });
      return;
    }
    const quietAfter = (this.ctx.lastTs ?? current.lastHostileTs) - current.lastHostileTs >= IDLE_MS;
    this.close({ endTs: current.lastHostileTs, missingEnd: !quietAfter && !current.allEngagedKilled() });
  }

  takeFinished() {
    const finished = this.finished;
    this.finished = [];
    return finished;
  }

  // Where a restarted reader must resume, and the context it resumes with.
  safePoint() {
    if (this.openSnapshot) return { offset: this.openSnapshot.offset, context: clone(this.openSnapshot.context) };
    return { offset: this.position, context: clone(this.ctx) };
  }
}

export const SIDES = { SIDE_ENEMY, SIDE_FRIEND, SIDE_HOSTILE_PLAYER, SIDE_NONE, SIDE_OTHER, SIDE_PARTY, SIDE_PET, SIDE_SELF };
