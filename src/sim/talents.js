// gw.sim.request/1 talents <-> wowsims `talentsString`.
//
// A wowsims talents string is one run of digits per tree joined with "-":
// digit i of tree t is the rank of the i-th talent of that tree in
// ui/sim/talents/trees/warrior.json order (which is also the WarriorTalents
// proto field order). Trailing zeroes of each tree and trailing dashes are
// trimmed (ui/sim/talents/talents_string.ts serializeTalentsString).
import { warriorTalentTrees } from "./wowsimsData.js";

export function emptyPoints(trees = warriorTalentTrees()) {
  return trees.map((tree) => tree.talents.map(() => 0));
}

export function serializeTalentsString(points) {
  return points.map((tree) => tree.join("").replace(/0+$/, "")).join("-").replace(/-+$/, "");
}

export function parseTalentsString(value, trees = warriorTalentTrees()) {
  const parts = String(value).split("-");
  if (parts.length > trees.length) throw new Error("Too many talent trees in " + JSON.stringify(value));
  return trees.map((tree, treeIndex) => {
    const digits = parts[treeIndex] ?? "";
    if (!/^\d*$/.test(digits) || digits.length > tree.talents.length) throw new Error("Invalid talent tree " + treeIndex + " in " + JSON.stringify(value));
    return tree.talents.map((talent, index) => Math.min(talent.maxPoints, Number(digits[index] ?? 0)));
  });
}

// C3 talents { trees: [{ index, ranks: [{ row, col, rank, spellId }] }] } to
// points. A talent the tree does not have goes to `unsupported`.
export function pointsFromRequestTalents(talents, trees = warriorTalentTrees()) {
  const points = emptyPoints(trees);
  const unsupported = [], warnings = [];
  for (const requestTree of Array.isArray(talents?.trees) ? talents.trees : []) {
    const treeIndex = Number(requestTree?.index);
    const tree = trees[treeIndex];
    for (const entry of Array.isArray(requestTree?.ranks) ? requestTree.ranks : []) {
      const rank = Number(entry?.rank);
      if (!Number.isInteger(rank) || rank < 0) { warnings.push("Ignored a talent rank that is not a whole number (tree " + requestTree?.index + ")."); continue; }
      if (rank === 0) continue;
      const spellId = Number(entry?.spellId) || 0;
      const bySpell = spellId && tree ? tree.talents.findIndex((talent) => talent.spellId === spellId) : -1;
      const byPosition = tree ? tree.talents.findIndex((talent) => talent.row === Number(entry?.row) && talent.col === Number(entry?.col)) : -1;
      const index = bySpell >= 0 ? bySpell : byPosition;
      if (index < 0) {
        unsupported.push({ kind: "talent", id: spellId ? String(spellId) : treeIndex + ":" + entry?.row + ":" + entry?.col, reason: "Talent is not in the wowsims Warrior talent tree" });
        continue;
      }
      const talent = tree.talents[index];
      if (rank > talent.maxPoints) warnings.push("Talent " + talent.fieldName + " capped at " + talent.maxPoints + " points (request had " + rank + ").");
      points[treeIndex][index] = Math.min(rank, talent.maxPoints);
    }
  }
  return { points, unsupported, warnings };
}

export function requestTalentsFromPoints(points, trees = warriorTalentTrees()) {
  return {
    trees: trees.map((tree, index) => ({
      index,
      ranks: tree.talents.flatMap((talent, talentIndex) => points[index][talentIndex] > 0
        ? [{ row: talent.row, col: talent.col, rank: points[index][talentIndex], spellId: talent.spellId }] : []),
    })),
  };
}

// The tree with the most points; Protection wins ties for the deepest tree.
// Null when no points are spent.
export function inferWarriorSpec(points) {
  const totals = points.map((tree) => tree.reduce((sum, value) => sum + value, 0));
  const [arms, fury, protection] = totals;
  if (arms + fury + protection === 0) return null;
  if (protection >= arms && protection >= fury) return "protection";
  return fury > arms ? "fury" : "arms";
}
