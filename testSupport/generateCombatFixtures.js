// Regenerates fixtures/combatlog/*.txt (synthetic v22 logs). Run with
// `node testSupport/generateCombatFixtures.js`; the files are committed.
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { LogBuilder, UNITS, mob } from "./combatLogFixture.js";

const { me, pet, tank, healer, rogue, bystander, enemyPlayer } = UNITS;

// A 5-player Deadmines run: trash pack (multi-target, interrupt, avoidance,
// absorb), a boss kill, a boss wipe, and a trash pull the player dies in.
export function dungeonLog() {
  const log = new LogBuilder({ start: { y: 2026, m: 12, d: 5, h: 20, mi: 0, s: 0 } });
  log.header();
  log.wait(500).zone(36, "The Deadmines", 1).map(291, "The Deadmines");
  log.wait(500).combatant(me, { items: [{ itemId: 1155, enchantId: 0 }, { itemId: 6585, enchantId: 41 }] });
  log.combatant(tank, { items: [{ itemId: 9999 }, { itemId: 8888 }] });
  log.combatant(healer, { items: [{ itemId: 7777 }] });
  log.aura(me, me, 5487, "Bear Form");
  log.aura(healer, me, 1243, "Power Word: Fortitude");
  log.aura(healer, tank, 1243, "Power Word: Fortitude");

  // Trash: three evokers and a miner, quoted name with a comma.
  const evokers = [mob(1729, 1, "Defias Evoker"), mob(1729, 2, "Defias Evoker"), mob(1729, 3, "Defias Evoker")];
  const miner = mob(4416, 4, "Miner, Strip-Tunnel");
  log.wait(20_000).cast(me, evokers[0], 6795, "Growl");
  for (let round = 0; round < 6; round++) {
    for (const target of [...evokers, miner]) {
      log.wait(250).spell(me, target, 779, "Swipe", 40 + round, { info: me, trailing: "AOE" });
      log.wait(100).swing(target, me, 25, { info: target, level: 18, maxHp: 980 });
      log.wait(50).swing(tank, target, 30, { info: tank });
      log.wait(50).swing(rogue, target, 45, { info: rogue });
    }
    log.wait(200).miss(evokers[1], me, 0, null, "DODGE");
    log.wait(100).miss(evokers[2], me, 0, null, "PARRY");
    log.wait(100).miss(miner, me, 0, null, "BLOCK", 30);
    log.wait(100).heal(healer, me, 2054, "Heal", 120, 10);
    log.wait(100).cast(me, evokers[0], 6807, "Maul", { cost: 150 });
    log.energize(me, me, 17057, "Furor", 100, 20);
  }
  log.wait(100).castStart(evokers[0], 2601, "Fire Shield");
  log.wait(100).interrupt(me, evokers[0], 16979, "Feral Charge", 2601, "Fire Shield");
  log.wait(100).absorbed(evokers[1], me, healer, 17, "Power Word: Shield", 60, { id: 133, name: "Fireball" });
  log.wait(100).absorbed(evokers[2], me, healer, 17, "Power Word: Shield", 40);
  log.wait(100).aura(me, evokers[0], 99, "Demoralizing Roar", "DEBUFF");
  for (const target of [...evokers, miner]) log.wait(300).spell(me, target, 779, "Swipe", 900, { info: me, overkill: 200 }).died(target);

  // Boss kill.
  const boss = mob(644, 10, "Rhahk'Zor");
  log.wait(30_000).encounterStart(2741, "Rhahk'Zor", 1, 5, 36);
  log.combatant(me, { items: [{ itemId: 1155 }, { itemId: 6585, enchantId: 41 }] });
  for (let index = 0; index < 20; index++) {
    log.wait(1000).swing(me, boss, 120 + index, { crit: index % 4 === 0 });
    log.wait(200).swing(boss, me, 200, { info: boss, level: 19, maxHp: 6200, crushing: index === 3 });
    log.wait(100).heal(healer, me, 2054, "Heal", 180, 30);
  }
  log.wait(500).swing(me, boss, 3000, { overkill: 400 }).died(boss);
  log.wait(200).encounterEnd(2741, "Rhahk'Zor", 1, 5, true, 22_000);

  // Boss wipe.
  const sneed = mob(642, 11, "Sneed's Shredder");
  log.wait(40_000).encounterStart(2742, "Sneed's Shredder", 1, 5, 36);
  for (let index = 0; index < 8; index++) log.wait(1000).swing(sneed, me, 400, { info: sneed, level: 20, maxHp: 8000 }).swing(me, sneed, 90);
  log.wait(500).died(me).died(tank).died(healer);
  log.wait(1000).encounterEnd(2742, "Sneed's Shredder", 1, 5, false, 10_000);

  // Trash where the player dies.
  const brute = mob(1732, 12, "Defias Squallshaper");
  log.wait(60_000).swing(me, brute, 50);
  for (let index = 0; index < 6; index++) log.wait(1500).swing(brute, me, 350, { info: brute });
  log.wait(500).spell(brute, me, 3148, "Head Crack", 900, { info: brute, overkill: 212 }).died(me);
  log.wait(30_000).aura(bystander, bystander, 1243, "Power Word: Fortitude");
  return log;
}

// Open world: a hunter with a pet, short farming kills (not synced), one
// longer fight, a world PvP skirmish and a torn last line.
export function soloLog() {
  const log = new LogBuilder({ start: { y: 2026, m: 12, d: 6, h: 9, mi: 0, s: 0 } });
  log.header();
  log.wait(200).zone(0, "Westfall", 0).map(1436, "Westfall");
  log.combatant(me, { items: [{ itemId: 2825 }] });
  log.wait(500).summon(me, pet);
  for (let kill = 0; kill < 4; kill++) {
    const boar = mob(1984, 100 + kill, "Young Thistle Boar");
    log.wait(20_000).cast(me, boar, 3044, "Arcane Shot");
    log.spell(me, boar, 3044, "Arcane Shot", 60, { info: me });
    log.wait(800).swing(pet, boar, 20, { info: pet, owner: me.guid });
    log.wait(800).swing(boar, pet, 5, { info: boar, level: 5, maxHp: 120 });
    log.wait(800).swing(pet, boar, 50, { info: pet, owner: me.guid, overkill: 10 }).died(boar);
  }
  const wolf = mob(1131, 200, "Coyote Packleader");
  log.wait(30_000).cast(me, wolf, 1978, "Serpent Sting").aura(me, wolf, 1978, "Serpent Sting", "DEBUFF");
  for (let tick = 0; tick < 5; tick++) {
    log.wait(2500).spell(me, wolf, 1978, "Serpent Sting", 15, { periodic: true, info: me });
    log.wait(100).swing(pet, wolf, 22, { info: pet, owner: me.guid });
    log.wait(100).swing(wolf, me, 12, { info: wolf, level: 11, maxHp: 400 });
  }
  log.wait(500).swing(pet, wolf, 300, { info: pet, owner: me.guid, overkill: 50 }).died(wolf);

  log.wait(60_000).spell(enemyPlayer, me, 172, "Corruption", 40, { info: enemyPlayer });
  log.wait(1000).cast(me, enemyPlayer, 3044, "Arcane Shot").spell(me, enemyPlayer, 3044, "Arcane Shot", 80, { info: me });
  log.wait(4000).spell(enemyPlayer, me, 686, "Shadow Bolt", 120, { info: enemyPlayer });
  log.wait(4000).spell(me, enemyPlayer, 3044, "Arcane Shot", 90, { info: me });
  log.wait(30_000).aura(bystander, bystander, 1243, "Power Word: Fortitude");
  log.wait(10).aura(bystander, bystander, 1244, "Arcane Intellect");
  return log;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const directory = new URL("../fixtures/combatlog/", import.meta.url);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(new URL("WoWCombatLog-120526_200000.txt", directory), dungeonLog().text());
  fs.writeFileSync(new URL("WoWCombatLog-120626_090000.txt", directory), soloLog().text(true));
  console.log("Wrote fixtures/combatlog");
}
