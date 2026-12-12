// `gw combat status|list [--limit N]|show <encounterKey>|reparse <file>`
import path from "node:path";
import { heading, rows, muted, green, warn } from "../cli/output.js";
import { combatStatus, findEncounter, listEncounters, reparseLogFile } from "./index.js";

function duration(ms) {
  const seconds = Math.round((ms || 0) / 1000);
  return seconds >= 60 ? `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s` : `${seconds}s`;
}

function bytes(value) {
  if (value >= 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MiB`;
  if (value >= 1024) return `${Math.round(value / 1024)} KiB`;
  return `${value} B`;
}

function label(summary) {
  return summary.encounter?.name || summary.enemies?.[0]?.name || summary.zone?.name || "—";
}

const USAGE = "Use gw combat status | list [--limit N] | show <encounterKey> | reparse <file>";

export async function runCombatCommand(config, args, { json = false, requestAgent = null } = {}) {
  const [sub = "status", ...rest] = args;
  if (sub === "status") {
    const status = combatStatus(config);
    if (json) { console.log(JSON.stringify(status, null, 2)); return; }
    heading("Combat log");
    rows([
      ["Reading", status.enabled ? green("On") : warn("Off")],
      ["Upload", status.upload ? "On" : "Off"],
      ["Log files", status.logsFound ? `${status.logsFound} (${bytes(status.bytesRead)} of ${bytes(status.logBytes)} read)` : warn("None found")],
      ["Advanced logging", status.advanced === null ? muted("Unknown") : status.advanced ? green("On") : warn("Off")],
      ["Lines", `${status.linesParsed} parsed, ${status.linesUnparsed} unreadable`],
      ["Local store", bytes(status.storeBytes)],
      ["Queued for upload", String(status.pendingUpload)],
      ["Uploaded", String(status.sent)],
      ["Unmatched", String(status.unmatched)],
      ...(status.pausedUntil ? [["Website", warn("Paused until " + status.pausedUntil)]] : []),
    ]);
    if (!status.logsFound) console.log(warn("Type /combatlog in WoW (or turn on combat logging in Guildweaver) to start recording."));
    else console.log(muted("gw combat list · gw combat show KEY"));
    return;
  }
  if (sub === "list") {
    let limit = 20;
    for (let index = 0; index < rest.length; index++) {
      if (rest[index] === "--limit") limit = Number(rest[++index]);
      else throw new Error(USAGE);
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new Error("--limit must be 1-500");
    const records = listEncounters(config, { limit });
    if (json) { console.log(JSON.stringify(records.map((record) => ({ key: record.key, sync: record.sync, summary: record.summary })), null, 2)); return; }
    heading(`Combat encounters · newest ${records.length}`);
    if (!records.length) { console.log(muted("  No encounters stored yet.")); return; }
    rows(records.map((record) => {
      const s = record.summary;
      return [new Date(s.startedAt).toLocaleString(), `${s.kind.padEnd(13)} ${s.outcome.padEnd(10)} ${duration(s.durationMs).padStart(7)} ${String(s.rates.dps).padStart(5)} dps  ${label(s)}  ${muted(record.key)}`];
    }));
    return;
  }
  if (sub === "show") {
    if (rest.length !== 1) throw new Error(USAGE);
    const record = findEncounter(config, rest[0]);
    if (!record) throw new Error("No stored encounter " + rest[0]);
    if (json) { console.log(JSON.stringify(record.summary, null, 2)); return; }
    const s = record.summary;
    heading(`Encounter ${record.key}`);
    rows([
      ["Started", new Date(s.startedAt).toLocaleString()],
      ["Kind", `${s.kind}${s.tags.length ? " · " + s.tags.join(", ") : ""}`],
      ["Outcome", s.outcome],
      ["Duration", duration(s.durationMs)],
      ["Where", s.zone?.name || "—"],
      ...(s.encounter ? [["Boss", s.encounter.name || String(s.encounter.encounterId)]] : []),
      ["Damage", `${s.totals.damageDone} (${s.rates.dps} dps)`],
      ["Healing", `${s.totals.healingDone} (${s.rates.hps} hps)`],
      ["Taken", `${s.totals.damageTaken} (${s.rates.dtps} dtps)`],
      ["Deaths", String(s.totals.deaths)],
      ["Group", `${s.party.size} · role ${s.player.role}`],
      ["Enemies", s.enemies.map((enemy) => `${enemy.name || enemy.npcId} ×${enemy.count}`).join(", ") || "—"],
      ["Top abilities", s.abilities.slice(0, 5).map((ability) => `${ability.name || ability.spellId}${ability.pet ? " (pet)" : ""} ${ability.damage || ability.healing}`).join(", ") || "—"],
      ["Sync", record.sync],
      ["Lines", `${s.completeness.linesParsed} parsed${s.completeness.missingStart ? " · start missing" : ""}${s.completeness.missingEnd ? " · end missing" : ""}`],
    ]);
    return;
  }
  if (sub === "reparse") {
    if (rest.length !== 1) throw new Error(USAGE);
    const file = path.resolve(rest[0]);
    // The running bridge owns the store; ask it, or do it here when it is not running.
    let result;
    if (requestAgent) {
      try { result = await requestAgent(config, "combat", ["reparse", file]); }
      catch (error) { if (!/not available/.test(error.message)) throw error; }
    }
    result ||= reparseLogFile(config, file, { log: () => {} });
    if (json) { console.log(JSON.stringify(result)); return; }
    heading("Combat log reparse");
    rows([["File", result.file], ["Encounters", String(result.encounters)], ["Queued for upload", String(result.queued)], ["Unmatched", String(result.unmatched)], ["Lines", `${result.linesParsed} parsed, ${result.linesUnparsed} unreadable`]]);
    return;
  }
  throw new Error(USAGE);
}
