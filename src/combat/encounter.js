// Accumulates one encounter from parsed events. Other players are only ever
// held in memory, keyed by GUID, to count party size and roles; nothing
// that leaves `finish()` names them, carries their GUIDs or their gear.
import { createHash } from "node:crypto";
import { npcIdFromGuid } from "./parser.js";

export const SIDE_NONE = 0;
export const SIDE_SELF = 1;
export const SIDE_PET = 2;
export const SIDE_PARTY = 3;
export const SIDE_FRIEND = 4;
export const SIDE_ENEMY = 5;
export const SIDE_HOSTILE_PLAYER = 6;
export const SIDE_OTHER = 7;

export const isMine = (side) => side === SIDE_SELF || side === SIDE_PET;
export const isFoe = (side) => side === SIDE_ENEMY || side === SIDE_HOSTILE_PLAYER;
const isFriendly = (side) => side === SIDE_SELF || side === SIDE_PET || side === SIDE_PARTY || side === SIDE_FRIEND;

export const LIMITS = Object.freeze({ abilities: 40, incoming: 20, enemies: 12, enemyCasts: 10, auras: 30, bigrams: 40, opener: 8, events: 20_000, deaths: 20, resources: 8 });

// Compact player-centric event stream codes (local store only).
export const EVENT_CODES = Object.freeze({ dmg_out: 1, dmg_in: 2, heal_out: 3, heal_in: 4, miss_out: 5, miss_in: 6, cast: 7, aura_on: 8, aura_off: 9, energize: 10, interrupt: 11, dispel: 12, death: 13, kill: 14 });
const FLAG_PET = 1;
const FLAG_CRIT = 2;
const FLAG_GLANCING = 4;
const FLAG_CRUSHING = 8;
const FLAG_PERIODIC = 16;
const FLAG_ON_SELF = 32;
const FLAG_ON_PARTY = 64;
const MISS_CODES = { MISS: 1, DODGE: 2, PARRY: 3, BLOCK: 4, IMMUNE: 5, ABSORB: 6, RESIST: 7, EVADE: 8, DEFLECT: 9, REFLECT: 10 };

const AVOID_KEYS = { DODGE: "dodge", PARRY: "parry", MISS: "miss", BLOCK: "block", IMMUNE: "immune" };
const IDLE_SECOND = 1000;

function percentile(sorted, fraction) {
  if (!sorted.length) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1));
  return Math.round(sorted[index]);
}

function limited(list, limit, compare, completeness) {
  const sorted = [...list].sort(compare);
  if (sorted.length > limit) completeness.truncated += sorted.length - limit;
  return sorted.slice(0, limit);
}

export class EncounterBuilder {
  constructor({ startTs, ownerGuid, context, boss = null }) {
    this.startTs = startTs;
    this.lastTs = startTs;
    this.lastHostileTs = startTs;
    this.ownerGuid = ownerGuid || null;
    this.boss = boss;
    this.zone = context.zone ? { ...context.zone } : null;
    this.map = context.map ? { ...context.map } : null;
    this.advanced = Boolean(context.header?.advanced);
    this.headerSeen = Boolean(context.header);
    this.timeBasis = context.timeBasis || "log_offset";
    this.linesParsed = 0;
    this.linesUnparsed = 0;
    this.missingStart = false;
    this.digestParts = [];
    this.totals = {
      damageDone: 0, healingDone: 0, overhealing: 0, absorbsDone: 0, damageTaken: 0,
      mitigated: { absorbed: 0, blocked: 0, resisted: 0 },
      avoided: { dodge: 0, parry: 0, miss: 0, block: 0, immune: 0 },
      deaths: 0, interrupts: 0, dispels: 0,
    };
    this.abilities = new Map();
    this.incoming = new Map();
    this.enemies = new Map();
    this.enemyByGuid = new Map();
    this.killedGuids = new Set();
    this.auras = new Map();
    this.resources = new Map();
    this.casts = [];
    this.deathEvents = [];
    this.lastHitOnSelf = null;
    this.party = new Map();
    this.hostilePlayers = new Set();
    this.enemyMeleeOnFriendly = 0;
    this.enemyMeleeOnSelf = 0;
    this.enemyMeleeOnOthers = 0;
    this.petSeen = false;
    this.buckets = new Map();
    this.activeSeconds = new Set();
    this.events = [];
    this.eventsDropped = 0;
    this.ownDied = false;
    this.ownerItemLevel = null;
    this.ownerUiMapId = null;
    for (const [spellId, aura] of Object.entries(context.selfAuras || {})) {
      this.auraOn(`${aura.kind}|self|${spellId}`, Number(spellId), aura.name, aura.kind, "self", "self", startTs, false);
    }
  }

  noteLine(parsed) {
    if (parsed) this.linesParsed += 1;
    else this.linesUnparsed += 1;
  }

  pushEvent(ts, code, spellId, amount, npcId, flags) {
    if (this.digestParts.length < 8) this.digestParts.push(`${ts - this.startTs}|${code}|${spellId}|${npcId}`);
    if (this.events.length >= LIMITS.events) { this.eventsDropped += 1; return; }
    this.events.push([ts - this.startTs, code, spellId, Math.round(amount) || 0, npcId, flags]);
  }

  active(ts) {
    this.activeSeconds.add(Math.floor((ts - this.startTs) / IDLE_SECOND));
  }

  ability(pet, spellId, name) {
    const key = `${pet ? 1 : 0}:${spellId}`;
    let entry = this.abilities.get(key);
    if (!entry) {
      entry = { spellId, name: name || (spellId ? "" : "Melee"), casts: 0, hits: 0, crits: 0, misses: 0, damage: 0, healing: 0, pet };
      this.abilities.set(key, entry);
    }
    return entry;
  }

  enemy(guid, name) {
    const npcId = npcIdFromGuid(guid);
    if (!npcId) return null;
    let entry = this.enemies.get(npcId);
    if (!entry) {
      entry = { npcId, name: name || "", guids: new Set(), level: 0, maxHp: 0, killed: 0, damageTaken: 0, casts: new Map() };
      this.enemies.set(npcId, entry);
    }
    if (!entry.guids.has(guid)) {
      entry.guids.add(guid);
      this.enemyByGuid.set(guid, entry);
    }
    if (!entry.name && name) entry.name = name;
    return entry;
  }

  partyMember(guid) {
    let entry = this.party.get(guid);
    if (!entry) {
      entry = { damage: 0, healing: 0, melee: 0, classId: null };
      this.party.set(guid, entry);
    }
    return entry;
  }

  auraOn(key, spellId, name, kind, on, holder, ts, counted = true) {
    let aura = this.auras.get(key);
    if (!aura) {
      aura = { spellId, name: name || "", kind, on, holders: new Set(), since: 0, covered: 0, applications: 0 };
      this.auras.set(key, aura);
    }
    if (counted) aura.applications += 1;
    if (!aura.holders.has(holder)) {
      if (aura.holders.size === 0) aura.since = ts;
      aura.holders.add(holder);
    }
  }

  auraOff(key, holder, ts) {
    const aura = this.auras.get(key);
    if (!aura || !aura.holders.delete(holder)) return;
    if (aura.holders.size === 0) aura.covered += ts - aura.since;
  }

  // Records enemy level and health from an advanced block about an enemy.
  noteAdvanced(event, srcSide, dstSide) {
    const adv = event.adv;
    if (!adv) return;
    if (adv.infoGuid === this.ownerGuid) {
      if (adv.level) this.ownerItemLevel = adv.level;
      if (adv.uiMapId) this.ownerUiMapId = adv.uiMapId;
      return;
    }
    let guid = null;
    if (adv.infoGuid === event.src && srcSide === SIDE_ENEMY) guid = event.src;
    else if (adv.infoGuid === event.dst && dstSide === SIDE_ENEMY) guid = event.dst;
    const entry = guid && this.enemyByGuid.get(guid);
    if (!entry) return;
    if (adv.level > 0) entry.level = Math.max(entry.level, adv.level);
    if (adv.maxHp > 0) entry.maxHp = Math.max(entry.maxHp, adv.maxHp);
  }

  add(event, srcSide, dstSide) {
    this.lastTs = event.ts;
    const ts = event.ts;
    const mineSrc = isMine(srcSide);
    const mineDst = isMine(dstSide);
    const pet = srcSide === SIDE_PET;
    if (srcSide === SIDE_PET || dstSide === SIDE_PET) this.petSeen = true;
    if ((mineSrc && dstSide === SIDE_HOSTILE_PLAYER) || (mineDst && srcSide === SIDE_HOSTILE_PLAYER)) {
      this.hostilePlayers.add(mineSrc ? event.dst : event.src);
    }
    if (srcSide === SIDE_PARTY) this.partyMember(event.src);
    if (dstSide === SIDE_PARTY) this.partyMember(event.dst);
    const swing = event.event.startsWith("SWING_");
    const spellId = event.spellId || 0;

    switch (event.suffix) {
      case "DAMAGE": {
        const effective = Math.max(0, event.amount - event.overkill);
        if (mineSrc && isFoe(dstSide)) {
          const enemy = dstSide === SIDE_ENEMY ? this.enemy(event.dst, event.dstName) : null;
          this.totals.damageDone += effective;
          const ability = this.ability(pet, spellId, event.spellName);
          ability.hits += 1;
          if (event.critical) ability.crits += 1;
          ability.damage += effective;
          if (enemy) enemy.damageTaken += effective;
          const second = Math.floor((ts - this.startTs) / IDLE_SECOND);
          let bucket = this.buckets.get(second);
          if (!bucket) { bucket = { targets: new Set(), damage: 0 }; this.buckets.set(second, bucket); }
          bucket.targets.add(event.dst);
          bucket.damage += effective;
          this.active(ts);
          this.pushEvent(ts, EVENT_CODES.dmg_out, spellId, effective, npcIdFromGuid(event.dst),
            (pet ? FLAG_PET : 0) | (event.critical ? FLAG_CRIT : 0) | (event.glancing ? FLAG_GLANCING : 0) | (event.periodic ? FLAG_PERIODIC : 0));
        } else if (srcSide === SIDE_PARTY && isFoe(dstSide)) {
          this.partyMember(event.src).damage += effective;
          if (dstSide === SIDE_ENEMY) this.enemy(event.dst, event.dstName);
        }
        if (isFoe(srcSide) && isFriendly(dstSide)) {
          if (srcSide === SIDE_ENEMY) this.enemy(event.src, event.srcName);
          if (swing) this.countEnemyMelee(event, dstSide);
          if (dstSide === SIDE_SELF) this.damageOnSelf(event, srcSide, effective);
        } else if (dstSide === SIDE_SELF && srcSide !== SIDE_SELF && !isFriendly(srcSide)) {
          this.damageOnSelf(event, srcSide, effective);
        }
        break;
      }
      case "MISSED": {
        if (mineSrc && isFoe(dstSide)) {
          if (dstSide === SIDE_ENEMY) this.enemy(event.dst, event.dstName);
          const ability = this.ability(pet, spellId, event.spellName);
          if (event.missType === "ABSORB") ability.hits += 1;
          else ability.misses += 1;
          this.active(ts);
          this.pushEvent(ts, EVENT_CODES.miss_out, spellId, event.amountMissed, npcIdFromGuid(event.dst), (pet ? FLAG_PET : 0) | ((MISS_CODES[event.missType] || 0) << 8));
        }
        if (isFoe(srcSide) && isFriendly(dstSide)) {
          if (srcSide === SIDE_ENEMY) this.enemy(event.src, event.srcName);
          if (swing) this.countEnemyMelee(event, dstSide);
          if (dstSide === SIDE_SELF) {
            const key = AVOID_KEYS[event.missType];
            if (key) this.totals.avoided[key] += 1;
            if (event.missType === "ABSORB") this.totals.mitigated.absorbed += event.amountMissed;
            if (event.missType === "BLOCK") this.totals.mitigated.blocked += event.amountMissed;
            if (event.missType === "RESIST") this.totals.mitigated.resisted += event.amountMissed;
            const npcId = srcSide === SIDE_ENEMY ? npcIdFromGuid(event.src) : 0;
            this.incomingEntry(spellId, event.spellName, npcId).avoided += 1;
            this.active(ts);
            this.pushEvent(ts, EVENT_CODES.miss_in, spellId, event.amountMissed, npcId, (MISS_CODES[event.missType] || 0) << 8);
          }
        }
        break;
      }
      case "HEAL": {
        const effective = Math.max(0, event.amount - event.overheal);
        if (mineSrc) {
          this.totals.healingDone += effective;
          this.totals.overhealing += event.overheal;
          const ability = this.ability(pet, spellId, event.spellName);
          ability.hits += 1;
          if (event.critical) ability.crits += 1;
          ability.healing += effective;
          if (effective > 0) this.active(ts);
          this.pushEvent(ts, EVENT_CODES.heal_out, spellId, effective, 0,
            (pet ? FLAG_PET : 0) | (event.critical ? FLAG_CRIT : 0) | (event.periodic ? FLAG_PERIODIC : 0) | (dstSide === SIDE_SELF ? FLAG_ON_SELF : dstSide === SIDE_PARTY ? FLAG_ON_PARTY : 0));
        } else if (srcSide === SIDE_PARTY) {
          this.partyMember(event.src).healing += effective;
        }
        if (dstSide === SIDE_SELF && !mineSrc) {
          this.pushEvent(ts, EVENT_CODES.heal_in, spellId, effective, 0, event.periodic ? FLAG_PERIODIC : 0);
        }
        break;
      }
      case "ABSORBED": {
        if (event.absorberSide !== undefined && isMine(event.absorberSide)) this.totals.absorbsDone += event.amount;
        break;
      }
      case "ENERGIZE": {
        if (dstSide === SIDE_SELF) {
          const resource = this.resource(event.powerType);
          resource.gained += Math.max(0, event.amount - (event.overEnergize || 0));
          resource.wasted += event.overEnergize || 0;
          this.pushEvent(ts, EVENT_CODES.energize, spellId, event.amount, 0, 0);
        }
        break;
      }
      case "CAST_SUCCESS": {
        if (mineSrc) {
          this.ability(pet, spellId, event.spellName).casts += 1;
          if (srcSide === SIDE_SELF) {
            this.casts.push([ts, spellId]);
            if (event.adv && event.adv.infoGuid === event.src && event.adv.powerCost > 0) {
              this.resource(event.adv.powerType).spent += event.adv.powerCost;
            }
          }
          this.pushEvent(ts, EVENT_CODES.cast, spellId, 0, isFoe(dstSide) ? npcIdFromGuid(event.dst) : 0, pet ? FLAG_PET : 0);
        } else if (srcSide === SIDE_ENEMY) {
          const enemy = this.enemyByGuid.get(event.src);
          if (enemy) this.enemyCast(enemy, spellId).count += 1;
        }
        break;
      }
      case "INTERRUPT": {
        if (mineSrc) {
          this.totals.interrupts += 1;
          this.pushEvent(ts, EVENT_CODES.interrupt, spellId, 0, npcIdFromGuid(event.dst), pet ? FLAG_PET : 0);
        }
        if (dstSide === SIDE_ENEMY && (mineSrc || srcSide === SIDE_PARTY)) {
          const enemy = this.enemy(event.dst, event.dstName);
          if (enemy && event.extraSpellId) {
            const cast = this.enemyCast(enemy, event.extraSpellId);
            cast.interrupted += 1;
            cast.count += 1;
          }
        }
        break;
      }
      case "DISPEL":
      case "STOLEN": {
        if (mineSrc) {
          this.totals.dispels += 1;
          this.pushEvent(ts, EVENT_CODES.dispel, spellId, 0, isFoe(dstSide) ? npcIdFromGuid(event.dst) : 0, pet ? FLAG_PET : 0);
        }
        break;
      }
      case "AURA_APPLIED":
      case "AURA_REFRESH":
      case "AURA_APPLIED_DOSE": {
        const kind = event.auraType === "DEBUFF" ? "debuff" : "buff";
        const counted = event.suffix !== "AURA_APPLIED_DOSE";
        if (dstSide === SIDE_SELF) {
          this.auraOn(`${kind}|self|${spellId}`, spellId, event.spellName, kind, "self", "self", ts, counted);
          if (event.suffix === "AURA_APPLIED") this.pushEvent(ts, EVENT_CODES.aura_on, spellId, 0, 0, FLAG_ON_SELF);
        } else if (mineSrc && isFoe(dstSide)) {
          this.auraOn(`${kind}|target|${spellId}`, spellId, event.spellName, kind, "target", event.dst, ts, counted);
          if (event.suffix === "AURA_APPLIED") this.pushEvent(ts, EVENT_CODES.aura_on, spellId, 0, npcIdFromGuid(event.dst), pet ? FLAG_PET : 0);
        }
        break;
      }
      case "AURA_REMOVED": {
        const kind = event.auraType === "DEBUFF" ? "debuff" : "buff";
        if (dstSide === SIDE_SELF) {
          this.auraOff(`${kind}|self|${spellId}`, "self", ts);
          this.pushEvent(ts, EVENT_CODES.aura_off, spellId, 0, 0, FLAG_ON_SELF);
        } else if (isFoe(dstSide)) {
          if (this.auras.has(`${kind}|target|${spellId}`)) {
            this.auraOff(`${kind}|target|${spellId}`, event.dst, ts);
          }
        }
        break;
      }
      case "UNIT_DIED":
      case "UNIT_DESTROYED": {
        if (dstSide === SIDE_SELF) {
          this.ownDied = true;
          this.totals.deaths += 1;
          if (this.deathEvents.length < LIMITS.deaths) {
            const hit = this.lastHitOnSelf && ts - this.lastHitOnSelf.ts <= 5000 ? this.lastHitOnSelf : null;
            this.deathEvents.push({ atMs: Math.max(0, ts - this.startTs), killingSpellId: hit ? hit.spellId : 0, killerNpcId: hit ? hit.npcId : 0, overkill: hit ? hit.overkill : 0 });
          }
          this.pushEvent(ts, EVENT_CODES.death, 0, 0, 0, 0);
        } else if (dstSide === SIDE_ENEMY && !this.killedGuids.has(event.dst)) {
          const enemy = this.enemyByGuid.get(event.dst);
          if (enemy) {
            this.killedGuids.add(event.dst);
            enemy.killed += 1;
            this.pushEvent(ts, EVENT_CODES.kill, 0, 0, enemy.npcId, 0);
          }
        }
        break;
      }
      default:
        break;
    }
    this.noteAdvanced(event, srcSide, dstSide);
  }

  countEnemyMelee(event, dstSide) {
    this.enemyMeleeOnFriendly += 1;
    if (dstSide === SIDE_SELF) this.enemyMeleeOnSelf += 1;
    else this.enemyMeleeOnOthers += 1;
    if (dstSide === SIDE_PARTY) this.partyMember(event.dst).melee += 1;
  }

  damageOnSelf(event, srcSide, effective) {
    const spellId = event.spellId || 0;
    const npcId = srcSide === SIDE_ENEMY ? npcIdFromGuid(event.src) : 0;
    this.totals.damageTaken += effective;
    this.totals.mitigated.absorbed += event.absorbed || 0;
    this.totals.mitigated.blocked += event.blocked || 0;
    this.totals.mitigated.resisted += event.resisted || 0;
    const entry = this.incomingEntry(spellId, event.event.startsWith("ENVIRONMENTAL_") ? event.envType : event.spellName, npcId);
    entry.hits += 1;
    entry.damage += effective;
    entry.max = Math.max(entry.max, effective);
    if (event.crushing) entry.crushing += 1;
    this.lastHitOnSelf = { ts: event.ts, spellId, npcId, overkill: event.overkill || 0 };
    this.active(event.ts);
    this.pushEvent(event.ts, EVENT_CODES.dmg_in, spellId, effective, npcId, (event.critical ? FLAG_CRIT : 0) | (event.crushing ? FLAG_CRUSHING : 0) | (event.periodic ? FLAG_PERIODIC : 0));
  }

  incomingEntry(spellId, name, npcId) {
    const key = `${spellId}:${npcId}`;
    let entry = this.incoming.get(key);
    if (!entry) {
      entry = { spellId, name: name || (spellId ? "" : "Melee"), npcId, hits: 0, damage: 0, max: 0, avoided: 0, crushing: 0 };
      this.incoming.set(key, entry);
    }
    return entry;
  }

  enemyCast(enemy, spellId) {
    let cast = enemy.casts.get(spellId);
    if (!cast) {
      cast = { spellId, count: 0, interrupted: 0 };
      enemy.casts.set(spellId, cast);
    }
    return cast;
  }

  resource(powerType) {
    let entry = this.resources.get(powerType);
    if (!entry) {
      entry = { powerType, gained: 0, spent: 0, wasted: 0 };
      this.resources.set(powerType, entry);
    }
    return entry;
  }

  applyCombatant(info, isOwner, guid) {
    if (isOwner) this.ownerCombatant = info;
    else if (this.party.has(guid) && info.classId) this.party.get(guid).classId = info.classId;
  }

  engagedEnemyCount() {
    let count = 0;
    for (const enemy of this.enemies.values()) count += enemy.guids.size;
    return count;
  }

  allEngagedKilled() {
    let engaged = 0;
    for (const enemy of this.enemies.values()) {
      if (enemy.damageTaken > 0) engaged += enemy.guids.size;
    }
    return engaged > 0 && this.killedGuids.size >= engaged;
  }

  // Ends the encounter and returns a draft summary. Nothing in the draft
  // identifies another player.
  finish({ endTs, missingEnd = false, bossResult = null, ownerCombatant = null }) {
    const end = Math.max(endTs ?? this.lastTs, this.startTs);
    const durationMs = Math.max(0, Math.round(end - this.startTs));
    const completeness = {
      missingStart: this.missingStart, missingEnd, advanced: this.advanced, playerIdentified: Boolean(this.ownerGuid),
      linesParsed: this.linesParsed, linesUnparsed: this.linesUnparsed, truncated: 0,
    };
    for (const aura of this.auras.values()) {
      if (aura.holders.size > 0) aura.covered += end - aura.since;
    }

    // Party and roles: counts only.
    const groupMembers = 1 + this.party.size;
    const groupSize = this.boss?.groupSize > 0 && this.boss.groupSize <= 40 ? Math.max(this.boss.groupSize, groupMembers) : groupMembers;
    const otherPlayers = [...this.party.values()];
    const meleeTotal = this.enemyMeleeOnFriendly;
    const tankingSelf = meleeTotal >= 3 && this.enemyMeleeOnSelf / meleeTotal > 0.5 && (this.party.size > 0 || this.petSeen);
    const healingSelf = this.totals.healingDone > 0 && this.totals.healingDone > this.totals.damageDone;
    const selfRole = tankingSelf ? "tank" : healingSelf ? "healer" : this.totals.damageDone > 0 ? "damage" : "unknown";
    const roles = { tank: selfRole === "tank" ? 1 : 0, healer: selfRole === "healer" ? 1 : 0, damage: selfRole === "damage" ? 1 : 0 };
    let topMelee = null;
    if (!tankingSelf && meleeTotal >= 3) {
      for (const member of otherPlayers) if (member.melee / meleeTotal > 0.5) topMelee = member;
    }
    for (const member of otherPlayers) {
      if (member === topMelee) roles.tank += 1;
      else if (member.healing > 0 && member.healing > member.damage) roles.healer += 1;
      else roles.damage += 1;
    }
    const classIds = otherPlayers.map((member) => member.classId).filter(Boolean);

    // Targets per active second, weighted by damage.
    let maxTargets = 0;
    let weighted = 0;
    let weightedDamage = 0;
    for (const bucket of this.buckets.values()) {
      maxTargets = Math.max(maxTargets, bucket.targets.size);
      weighted += bucket.targets.size * bucket.damage;
      weightedDamage += bucket.damage;
    }
    const distinctTargets = new Set();
    for (const enemy of this.enemies.values()) if (enemy.damageTaken > 0) for (const guid of enemy.guids) distinctTargets.add(guid);
    for (const bucket of this.buckets.values()) for (const guid of bucket.targets) distinctTargets.add(guid);

    const tags = [];
    if (distinctTargets.size === 1) tags.push("single_target");
    if (distinctTargets.size >= 2) tags.push("multi_target");
    if (tankingSelf) tags.push("tanking");
    if (healingSelf) tags.push("healing");

    let outcome;
    if (this.boss) outcome = bossResult === "kill" ? "kill" : bossResult === "wipe" ? "wipe" : "incomplete";
    else if (this.ownDied) outcome = "death";
    else if (missingEnd) outcome = "incomplete";
    else if (this.allEngagedKilled()) outcome = "victory";
    else outcome = "unknown";

    const activeSeconds = Math.max(1, this.activeSeconds.size);
    const byImportance = (a, b) => (b.damage + (b.healing || 0)) - (a.damage + (a.healing || 0)) || (b.casts || 0) - (a.casts || 0) || a.spellId - b.spellId;
    const abilities = limited(this.abilities.values(), LIMITS.abilities, byImportance, completeness)
      .map(({ spellId, name, casts, hits, crits, misses, damage, healing, pet }) => ({ spellId, name, casts, hits, crits, misses, damage: Math.round(damage), healing: Math.round(healing), pet }));
    const incoming = limited(this.incoming.values(), LIMITS.incoming, (a, b) => b.damage - a.damage || b.hits + b.avoided - (a.hits + a.avoided) || a.spellId - b.spellId, completeness)
      .map(({ spellId, name, npcId, hits, damage, max, avoided, crushing }) => ({ spellId, name, npcId, hits, damage: Math.round(damage), max: Math.round(max), avoided, crushing }));
    const enemies = limited(this.enemies.values(), LIMITS.enemies, (a, b) => b.damageTaken - a.damageTaken || b.guids.size - a.guids.size || a.npcId - b.npcId, completeness)
      .map((enemy) => ({
        npcId: enemy.npcId, name: enemy.name, count: enemy.guids.size, level: enemy.level || null, maxHp: enemy.maxHp || null,
        killed: enemy.killed, damageTaken: Math.round(enemy.damageTaken),
        casts: limited(enemy.casts.values(), LIMITS.enemyCasts, (a, b) => b.count - a.count || a.spellId - b.spellId, completeness).map((cast) => ({ ...cast })),
      }));
    const auras = limited([...this.auras.values()].filter((aura) => aura.applications > 0 || aura.covered > 0), LIMITS.auras,
      (a, b) => b.covered - a.covered || b.applications - a.applications || a.spellId - b.spellId, completeness)
      .map((aura) => ({ spellId: aura.spellId, name: aura.name, kind: aura.kind, on: aura.on, uptimePct: durationMs ? Math.min(100, Math.round((aura.covered / durationMs) * 100)) : 0, applications: aura.applications }));
    const resources = limited(this.resources.values(), LIMITS.resources, (a, b) => b.gained + b.spent - (a.gained + a.spent), completeness)
      .map((entry) => ({ powerType: entry.powerType, gained: Math.round(entry.gained), spent: Math.round(entry.spent), wasted: Math.round(entry.wasted) }));

    const castIds = this.casts.map(([, spellId]) => spellId);
    const bigramCounts = new Map();
    for (let index = 1; index < castIds.length; index++) {
      const key = `${castIds[index - 1]}:${castIds[index]}`;
      bigramCounts.set(key, (bigramCounts.get(key) || 0) + 1);
    }
    const bigrams = limited([...bigramCounts].map(([key, count]) => [...key.split(":").map(Number), count]), LIMITS.bigrams,
      (a, b) => b[2] - a[2] || a[0] - b[0] || a[1] - b[1], completeness);
    const gaps = [];
    for (let index = 1; index < this.casts.length; index++) gaps.push(this.casts[index][0] - this.casts[index - 1][0]);
    gaps.sort((a, b) => a - b);
    completeness.truncated += this.eventsDropped;

    const combatant = ownerCombatant || this.ownerCombatant || null;
    const digest = createHash("sha256").update(this.digestParts.join("\n")).digest("hex").slice(0, 32);
    return {
      startTs: this.startTs,
      endTs: end,
      durationMs,
      digest,
      boss: this.boss,
      zoneContext: this.zone,
      mapContext: this.map,
      uiMapId: this.map?.uiMapId || this.ownerUiMapId || null,
      groupSize,
      hostilePlayers: this.hostilePlayers.size,
      killedNpcIds: [...this.enemies.values()].filter((enemy) => enemy.killed > 0).map((enemy) => enemy.npcId),
      ownerItemLevel: this.ownerItemLevel,
      timeBasis: this.timeBasis,
      events: this.events,
      tags,
      outcome,
      selfRole,
      player: {
        specId: combatant?.specId ?? null,
        classId: combatant?.classId ?? null,
        gear: combatant?.gear ? combatant.gear.map((item) => ({ ...item })) : [],
        talentsDigest: combatant?.talentsDigest ?? null,
      },
      party: { size: groupSize, roles, classIds },
      targets: { max: maxTargets, weightedAvg: weightedDamage ? Math.round((weighted / weightedDamage) * 10) / 10 : 0 },
      totals: {
        ...this.totals,
        damageDone: Math.round(this.totals.damageDone), healingDone: Math.round(this.totals.healingDone),
        overhealing: Math.round(this.totals.overhealing), absorbsDone: Math.round(this.totals.absorbsDone), damageTaken: Math.round(this.totals.damageTaken),
        mitigated: { absorbed: Math.round(this.totals.mitigated.absorbed), blocked: Math.round(this.totals.mitigated.blocked), resisted: Math.round(this.totals.mitigated.resisted) },
        avoided: { ...this.totals.avoided },
      },
      rates: {
        dps: Math.round(this.totals.damageDone / activeSeconds),
        hps: Math.round(this.totals.healingDone / activeSeconds),
        dtps: Math.round(this.totals.damageTaken / activeSeconds),
      },
      abilities,
      incoming,
      enemies,
      auras,
      resources,
      sequence: {
        opener: castIds.slice(0, LIMITS.opener),
        bigrams,
        gapMs: { p50: percentile(gaps, 0.5), p90: percentile(gaps, 0.9) },
      },
      deathEvents: this.deathEvents.map((death) => ({ ...death })),
      completeness,
    };
  }
}
