// Writes synthetic WoW Forever combat log lines (COMBAT_LOG_VERSION 22,
// advanced logging) for tests and the parser benchmark. Layout follows the
// retail v22 format the parser expects; no real log content is used.

export const UNITS = {
  me: { guid: "Player-4372-0A1B2C3D", name: "Rook-LiveRealm", flags: "0x511" },
  pet: { guid: "Pet-0-4372-0-21-416-0102F0D1F7", name: "Grumble", flags: "0x1111" },
  tank: { guid: "Player-4372-0BBBBBB1", name: "Otherguy-LiveRealm", flags: "0x512" },
  healer: { guid: "Player-4372-0BBBBBB2", name: "Mender-LiveRealm", flags: "0x512" },
  rogue: { guid: "Player-4372-0BBBBBB3", name: "Stabby-LiveRealm", flags: "0x512" },
  bystander: { guid: "Player-4372-0DDDDDD1", name: "Passerby-LiveRealm", flags: "0x518" },
  enemyPlayer: { guid: "Player-4372-0CCCCCC1", name: "Gankalot-OtherRealm", flags: "0x548" },
  nil: { guid: "0000000000000000", name: "nil", flags: "0x80000000" },
};

export function mob(npcId, spawn, name) {
  return { guid: `Creature-0-4372-0-21-${npcId}-0000${String(spawn).padStart(6, "0")}`, name, flags: "0xa48", npcId };
}

function q(name) {
  return name === "nil" ? "nil" : `"${name}"`;
}

export class LogBuilder {
  // `start` is local wall time; offsetHours is written after the time
  // (v22 style) unless null.
  constructor({ start = { y: 2026, m: 12, d: 5, h: 20, mi: 0, s: 0 }, offsetHours = -5, year = true } = {}) {
    this.baseMs = Date.UTC(start.y, start.m - 1, start.d, start.h, start.mi, start.s);
    this.offsetHours = offsetHours;
    this.year = year;
    this.t = 0;
    this.lines = [];
  }

  at(ms) { this.t = ms; return this; }
  wait(ms) { this.t += ms; return this; }

  stamp() {
    const d = new Date(this.baseMs + this.t);
    const frac = String(d.getUTCMilliseconds()).padStart(3, "0") + "0";
    const date = `${d.getUTCMonth() + 1}/${d.getUTCDate()}${this.year ? "/" + d.getUTCFullYear() : ""}`;
    const time = `${d.getUTCHours()}:${String(d.getUTCMinutes()).padStart(2, "0")}:${String(d.getUTCSeconds()).padStart(2, "0")}.${frac}`;
    const offset = this.offsetHours === null ? "" : (this.offsetHours >= 0 ? "+" : "") + this.offsetHours;
    return `${date} ${time}${offset}`;
  }

  // UTC epoch ms of the current fixture time.
  utcMs() {
    return this.baseMs + this.t - (this.offsetHours ?? 0) * 3_600_000;
  }

  raw(text) { this.lines.push(`${this.stamp()}  ${text}`); return this; }
  garbage(text) { this.lines.push(text); return this; }

  header({ advanced = 1, build = "1.60.1", projectId = 14 } = {}) {
    return this.raw(`COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,${advanced},BUILD_VERSION,${build},PROJECT_ID,${projectId}`);
  }

  zone(instanceId, name, difficultyId) { return this.raw(`ZONE_CHANGE,${instanceId},"${name}",${difficultyId}`); }
  map(uiMapId, name) { return this.raw(`MAP_CHANGE,${uiMapId},"${name}",0,0,0,0`); }
  encounterStart(id, name, difficulty, size, instanceId) { return this.raw(`ENCOUNTER_START,${id},"${name}",${difficulty},${size},${instanceId}`); }
  encounterEnd(id, name, difficulty, size, success, fightMs) { return this.raw(`ENCOUNTER_END,${id},"${name}",${difficulty},${size},${success ? 1 : 0},${fightMs}`); }

  combatant(unit, { items = [], specId = 0 } = {}) {
    const stats = [unit.guid, 1, 120, 80, 150, 40, 5, 6, 3, 10, 9, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 900, specId].join(",");
    const talents = "[(1,2,5),(3,4,2)]";
    const slots = [];
    for (let slot = 0; slot < 19; slot++) {
      const item = items[slot];
      slots.push(item ? `(${item.itemId},${item.ilvl || 20},(${item.enchantId || 0},0,0),(),())` : "(0,0,(),(),())");
    }
    const auras = `[${UNITS.healer.guid},1243,${unit.guid},6673]`;
    return this.raw(`COMBATANT_INFO,${stats},${talents},(0,0,0,0),[${slots.join(",")}],${auras},0,0,0`);
  }

  base(src, dst) {
    return `${src.guid},${q(src.name)},${src.flags},0x0,${dst.guid},${q(dst.name)},${dst.flags},0x0`;
  }

  adv(unit, { hp = 1000, maxHp = 1000, level = 20, owner = "0000000000000000", powerType = 1, cost = 0 } = {}) {
    return `${unit.guid},${owner},${hp},${maxHp},120,0,500,0,${powerType},100,1000,${cost},-1234.50,567.80,1426,1.5700,${level}`;
  }

  dmgSuffix(amount, { overkill = -1, crit = false, absorbed = 0, blocked = 0, resisted = 0, crushing = false, glancing = false } = {}) {
    return `${amount},${amount + absorbed + blocked + resisted},${overkill},1,${resisted},${blocked},${absorbed},${crit ? 1 : "nil"},${glancing ? 1 : "nil"},${crushing ? 1 : "nil"}`;
  }

  swing(src, dst, amount, options = {}) {
    const info = options.info || src;
    this.raw(`SWING_DAMAGE,${this.base(src, dst)},${this.adv(info, options)},${this.dmgSuffix(amount, options)}`);
    if (options.landed !== false) this.raw(`SWING_DAMAGE_LANDED,${this.base(src, dst)},${this.adv(dst, { ...options, owner: undefined })},${this.dmgSuffix(amount, options)}`);
    return this;
  }

  spell(src, dst, spellId, name, amount, options = {}) {
    const event = options.periodic ? "SPELL_PERIODIC_DAMAGE" : "SPELL_DAMAGE";
    const extra = options.trailing ? `,${options.trailing}` : "";
    return this.raw(`${event},${this.base(src, dst)},${spellId},"${name}",${options.school || 1},${this.adv(options.info || src, options)},${this.dmgSuffix(amount, options)}${extra}`);
  }

  miss(src, dst, spellId, name, missType, amountMissed = null) {
    const amount = amountMissed === null ? "" : `,${amountMissed}`;
    if (!spellId) return this.raw(`SWING_MISSED,${this.base(src, dst)},${missType},nil${amount}`);
    return this.raw(`SPELL_MISSED,${this.base(src, dst)},${spellId},"${name}",1,${missType},nil${amount}`);
  }

  heal(src, dst, spellId, name, amount, overheal = 0, options = {}) {
    return this.raw(`SPELL_HEAL,${this.base(src, dst)},${spellId},"${name}",2,${this.adv(src, options)},${amount},${amount},${overheal},0,${options.crit ? 1 : "nil"}`);
  }

  cast(src, dst, spellId, name, options = {}) {
    return this.raw(`SPELL_CAST_SUCCESS,${this.base(src, dst)},${spellId},"${name}",1,${this.adv(src, options)}`);
  }

  castStart(src, spellId, name) {
    return this.raw(`SPELL_CAST_START,${this.base(src, UNITS.nil)},${spellId},"${name}",32`);
  }

  aura(src, dst, spellId, name, kind = "BUFF", event = "SPELL_AURA_APPLIED") {
    return this.raw(`${event},${this.base(src, dst)},${spellId},"${name}",1,${kind}`);
  }

  interrupt(src, dst, spellId, name, extraId, extraName) {
    return this.raw(`SPELL_INTERRUPT,${this.base(src, dst)},${spellId},"${name}",1,${extraId},"${extraName}",32`);
  }

  energize(src, dst, spellId, name, amount, over = 0, powerType = 1) {
    return this.raw(`SPELL_ENERGIZE,${this.base(src, dst)},${spellId},"${name}",1,${this.adv(src)},${amount},${over},${powerType},1000`);
  }

  absorbed(attacker, victim, caster, absorbSpellId, absorbName, amount, attackSpell = null) {
    const spell = attackSpell ? `${attackSpell.id},"${attackSpell.name}",1,` : "";
    return this.raw(`SPELL_ABSORBED,${this.base(attacker, victim)},${spell}${caster.guid},${q(caster.name)},${caster.flags},0x0,${absorbSpellId},"${absorbName}",2,${amount},${amount},nil`);
  }

  summon(src, pet, spellId = 883, name = "Call Pet") {
    return this.raw(`SPELL_SUMMON,${this.base(src, pet)},${spellId},"${name}",1`);
  }

  died(unit) {
    return this.raw(`UNIT_DIED,0000000000000000,nil,0x80000000,0x80000000,${unit.guid},${q(unit.name)},${unit.flags},0x0,0`);
  }

  text(truncateLast = false) {
    const body = this.lines.join("\n") + "\n";
    return truncateLast ? body.slice(0, body.length - Math.floor(this.lines[this.lines.length - 1].length / 2) - 1) : body;
  }
}

// A busy synthetic log of about `lines` lines, for the throughput benchmark.
export function benchmarkLog(lines = 200_000) {
  const log = new LogBuilder().header().zone(0, "Elwynn Forest", 0).map(1429, "Elwynn Forest");
  log.combatant(UNITS.me, { items: [{ itemId: 1155 }, { itemId: 6585 }] });
  let spawn = 1;
  while (log.lines.length < lines) {
    const target = mob(1729, spawn++, "Defias Evoker");
    for (let hit = 0; hit < 20; hit++) {
      log.wait(300).swing(UNITS.me, target, 50 + hit, { crit: hit % 5 === 0 });
      log.wait(200).spell(UNITS.me, target, 6807, "Maul", 80, { info: UNITS.me });
      log.wait(100).swing(target, UNITS.me, 30, { info: target });
      log.wait(50).miss(target, UNITS.me, 0, null, "DODGE");
      log.wait(50).aura(UNITS.bystander, UNITS.bystander, 1243, "Power Word: Fortitude");
    }
    log.wait(100).died(target).wait(8000);
  }
  return log.text();
}
