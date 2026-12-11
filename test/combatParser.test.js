import assert from "node:assert/strict";
import test from "node:test";

import { analyzeCombatantInfo, parseLine, parseTimestamp, splitFields, splitNested } from "../src/combat/parser.js";
import { LogBuilder, UNITS, benchmarkLog, mob } from "../testSupport/combatLogFixture.js";

const { me, pet, healer } = UNITS;

test("timestamps: UTC offset, missing year, 3-4 fraction digits, no offset", () => {
  assert.equal(parseTimestamp("12/5/2026 20:46:28.1230-5").ms, Date.UTC(2026, 11, 6, 1, 46, 28, 123));
  assert.equal(parseTimestamp("12/5/2026 20:46:28.123+1").ms, Date.UTC(2026, 11, 5, 19, 46, 28, 123));
  assert.equal(parseTimestamp("12/5/2026 20:46:28.123+5:30").ms, Date.UTC(2026, 11, 5, 15, 16, 28, 123));
  const noYear = parseTimestamp("12/5 20:46:28.123", { yearHint: 2026 });
  assert.equal(noYear.ms, new Date(2026, 11, 5, 20, 46, 28, 123).getTime());
  assert.equal(noYear.hasOffset, false);
  // A log started in December keeps running into January.
  assert.equal(new Date(parseTimestamp("1/1 00:00:01.000-5", { yearHint: 2026, monthHint: 12 }).ms).getUTCFullYear(), 2027);
  assert.equal(parseTimestamp("13/45/2026 99:00:00.000"), null);
  assert.equal(parseTimestamp("not a time"), null);
});

test("CSV splitting keeps quoted commas and nests COMBATANT_INFO groups", () => {
  assert.deepEqual(splitFields('a,"Miner, Strip-Tunnel",0x10,', 0), ["a", "Miner, Strip-Tunnel", "0x10", ""]);
  assert.deepEqual(splitNested('G,1,[(1,2),(3,4)],(),[(5,6,(7,0),(),())],x', 0), ["G", "1", [["1", "2"], ["3", "4"]], [], [["5", "6", ["7", "0"], [], []]], "x"]);
});

test("typed events: base params, advanced block, damage/heal/miss/absorb/energize/interrupt suffixes", () => {
  const boss = mob(644, 10, "Rhahk'Zor");
  const log = new LogBuilder()
    .header()
    .spell(me, boss, 779, "Swipe", 40, { info: me, trailing: "AOE", crit: true, blocked: 5, absorbed: 3 })
    .swing(boss, me, 200, { info: boss, level: 19, maxHp: 6200, crushing: true, landed: false })
    .miss(boss, me, 0, null, "PARRY")
    .miss(boss, me, 0, null, "BLOCK", 30)
    .heal(healer, me, 2054, "Heal", 120, 10)
    .absorbed(boss, me, healer, 17, "Power Word: Shield", 60, { id: 133, name: "Fireball" })
    .absorbed(boss, me, healer, 17, "Power Word: Shield", 40)
    .energize(me, me, 17057, "Furor", 100, 20)
    .interrupt(me, boss, 16979, "Feral Charge", 2601, "Fire Shield");
  const context = {};
  const [header, spell, swing, parry, block, heal, absorbSpell, absorbMelee, energize, interrupt] = log.lines.map((line) => parseLine(line, context));
  assert.equal(header.event, "COMBAT_LOG_VERSION");
  assert.deepEqual(header.args.slice(0, 3), ["22", "ADVANCED_LOG_ENABLED", "1"]);
  assert.equal(spell.src, me.guid);
  assert.equal(spell.srcName, "Rook-LiveRealm");
  assert.equal(spell.srcFlags, 0x511);
  assert.equal(spell.spellId, 779);
  assert.equal(spell.adv.infoGuid, me.guid);
  assert.equal(spell.amount, 40);
  assert.equal(spell.critical, true);
  assert.equal(spell.blocked, 5);
  assert.equal(spell.absorbed, 3);
  assert.equal(spell.overkill, 0);
  assert.equal(swing.spellId, 0);
  assert.equal(swing.adv.level, 19);
  assert.equal(swing.adv.maxHp, 6200);
  assert.equal(swing.crushing, true);
  assert.equal(parry.missType, "PARRY");
  assert.equal(block.amountMissed, 30);
  assert.equal(heal.amount, 120);
  assert.equal(heal.overheal, 10);
  assert.equal(absorbSpell.spellId, 133);
  assert.equal(absorbSpell.absorber, healer.guid);
  assert.equal(absorbSpell.amount, 60);
  assert.equal(absorbMelee.spellId, 0);
  assert.equal(absorbMelee.absorbSpellId, 17);
  assert.equal(absorbMelee.amount, 40);
  assert.equal(energize.amount, 100);
  assert.equal(energize.overEnergize, 20);
  assert.equal(energize.powerType, 1);
  assert.equal(interrupt.extraSpellId, 2601);
});

test("an older 9-field damage suffix (no baseAmount) is read by field count", () => {
  const line = `12/5/2026 20:00:00.000-5  SWING_DAMAGE,${me.guid},"Rook",0x511,0x0,${pet.guid},"Grumble",0x1111,0x0,55,-1,1,0,0,0,1,nil,nil`;
  const event = parseLine(line, {});
  assert.equal(event.adv, null);
  assert.equal(event.amount, 55);
  assert.equal(event.critical, true);
});

test("COMBATANT_INFO: equipment located by shape, talents digested, spec only when known", () => {
  const log = new LogBuilder().combatant(me, { items: [{ itemId: 1155, enchantId: 0 }, { itemId: 6585, enchantId: 41 }], specId: 104 });
  const info = analyzeCombatantInfo(parseLine(log.lines[0], {}).args);
  assert.equal(info.guid, me.guid);
  assert.deepEqual(info.gear, [{ slotId: 1, itemId: 1155, enchantId: 0 }, { slotId: 2, itemId: 6585, enchantId: 41 }]);
  assert.match(info.talentsDigest, /^sha1-[0-9a-f]{16}$/);
  assert.equal(info.specId, 104);
  assert.equal(info.classId, 11);
  assert.equal(analyzeCombatantInfo(["junk"]), null);
});

test("bad input never throws and is reported as unparsed", () => {
  const samples = ["", "garbage", "12/5/2026 20:00:00.000-5  ", "12/5/2026 20:00:00.000-5  SPELL_DAMAGE,1,2", "\u0000\u0001,,,", "12/5/2026 25:61:00.000  X",
    '12/5/2026 20:00:00.000-5  SPELL_DAMAGE,Player-1-2,"unterminated'];
  let seed = 7;
  for (let index = 0; index < 2000; index++) {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    const length = seed % 200;
    let text = "";
    for (let char = 0; char < length; char++) text += String.fromCharCode(32 + ((seed >> (char % 16)) + char * 31) % 95);
    samples.push(text, "12/5/2026 20:00:00.000-5  SPELL_DAMAGE," + text);
  }
  for (const sample of samples) assert.doesNotThrow(() => parseLine(sample, {}));
  assert.equal(parseLine("garbage", {}), null);
});

test("parser throughput on a generated fixture", () => {
  const lines = benchmarkLog(60_000).split("\n").filter(Boolean);
  const context = {};
  const started = performance.now();
  for (const line of lines) parseLine(line, context);
  const perSecond = Math.round(lines.length / ((performance.now() - started) / 1000));
  console.log(`combat parser: ${perSecond} lines/s over ${lines.length} lines`);
  // Laptop target is 100k+/s; the assertion is loose for shared CI runners.
  assert.ok(perSecond > 20_000, `parser too slow: ${perSecond} lines/s`);
});
