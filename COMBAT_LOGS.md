# Combat logs

WoW Forever addons cannot read combat events, but the client can write its own combat log files. The bridge reads those files, splits them into encounters, keeps the encounters on this computer and uploads short summaries for Combat Lab. Design: holdfast `docs/combat-lab/ADR-001-combat-lab.md`. Upload format: contract C1 in `docs/combat-lab/contracts.md`.

## Turning it on in the game

Combat logging is off by default in WoW. Type `/combatlog` once per session, or let Guildweaver turn it on. Advanced combat logging (System > Network, or Guildweaver) adds health, power and position data; without it summaries lose enemy levels and health and resource spending. `gw doctor` reports both.

## What is read

- `<WoW>/_forever_/Logs/WoWCombatLog-MMDDYY_HHMMSS.txt` and a legacy `WoWCombatLog.txt`. Other game flavors' folders are never read. `combat.logsDirectory` overrides the folder.
- Each file is read from a saved byte offset, at most `combat.maxBytesPerPass` (8 MiB) and `combat.maxPassMs` (750 ms) per pass, every `combat.pollIntervalMs` (5 s). A line still being written waits for its newline. A file that is replaced or truncated (first-line hash changes or it shrinks) is read again from the start.
- On first sight, files older than `combat.backfillDays` (14) are skipped.
- A log counts as closed when a newer log exists or nothing has written to it for `combat.idleCloseMs` (10 min). Only then is a fight still open at its end finished (flagged `missingEnd`), and a torn last line read.
- SavedVariables (`Guildweaver.lua`) are read for character identity and the addon's dungeon runs.

The parser is driven by the `COMBAT_LOG_VERSION` header. It never stops on a bad line; such lines are counted (`linesUnparsed`). The advanced block is recognised by its two leading GUIDs, and damage, heal and energize layouts are told apart by field count.

## Encounters

- **Boss**: `ENCOUNTER_START` to `ENCOUNTER_END` (kill or wipe). An `ENCOUNTER_END` without a start promotes the open fight and flags `missingStart`.
- **Everything else** starts at the first hostile action by or against the player or the player's own pet, and ends 6 s after the last one. Overlapping pulls merge. A zone change, a new log header or a different character ends it.
- **Kinds**: `boss`; `pvp` (a hostile player fought the player); `dungeon_trash` (in an instance, or inside the addon's dungeon run, with a group of 2+); `solo` (alone, open world or instance); `unknown` (grouped in the open world).
- **Tags**: `single_target`/`multi_target` (enemies damaged), `tanking` (the player took most enemy melee while someone else could have), `healing` (healing done exceeds damage done), `farming` (a short solo kill of an npcId already killed in 2+ short solo fights in the last 15 minutes).
- **Keys**: `encounterKey = "ce-" + sha256(characterId|startedAtMs|digest of the first 8 player events)[0..24]`, so reading a log again yields the same keys.
- Times: the log writes local wall time with a UTC offset in hours (`-5`). Without an offset the machine's time zone is assumed, and the local record says `timeBasis: "local_tz"`.

## Character mapping

The log's own player (flags `TYPE_PLAYER` and `AFFILIATION_MINE`) is matched to a SavedVariables character by GUID when the addon records one, otherwise by name and realm (`Name-Realm`, case, spaces and apostrophes ignored, surnames supported). An encounter that matches nobody, or several characters, stays local. When the character later appears in SavedVariables (written at logout or `/reload`), its stored encounters are mapped and queued.

## Privacy

- Only the player's own character is identified. Other players appear only as counts: group size, roles, class ids when known. Their names, GUIDs, gear and talents are never stored or sent.
- Pets and guardians are credited to their owner (`pet: true` abilities).
- Creatures are identified by npcId and name; their spawn GUIDs are dropped.
- Raw log lines never leave this computer.

## What is stored locally

Under `<data root>/combat/`:

- `state.json`: read offsets, the resume context of an open fight (own character only), store bookkeeping, the upload queue.
- `encounters/enc-<gen>-<day>.summaries.ndjson.gz`: one record per encounter (the C1 summary plus local fields).
- `encounters/enc-<gen>-<day>.events.ndjson.gz`: a compact player-centric event stream per encounter, `[relMs, code, spellId, amount, npcId, flags]` (codes in each record), for future behaviour profiles.

Bounded by `combat.maxLocalBytes` (512 MiB) and `combat.maxAgeDays` (90); the oldest files go first. Encounters are written and fsynced before `state.json` advances, so a crash re-reads the same encounters and stores them once. Short solo fights are also folded into a per-log rollup (`gw combat status`).

WoW's own log files belong to you and are never deleted unless `combat.pruneProcessedLogs` is `true`. Then only fully read, closed logs older than `combat.pruneProcessedLogsDays` (30) are deleted, never the newest, and each deletion is logged.

## What is sent

`combat_encounter_batch` records (contract C1) through the normal telemetry endpoint, with the same device credential, `Idempotency-Key`, receipt check and backpressure as other telemetry.

- Sent: `boss`, `dungeon_trash`, `pvp`, and `solo` lasting at least 8 s, for matched characters only. At most 25 encounters per batch and `combat.dailyCap` (500, can only be lowered) per character per UTC day.
- A batch is formed once and resent unchanged until the website confirms it (`batchId = "cb-" + sha256(characterId + "|" + sorted keys joined by ",")[0..16]`). A re-read with more parsed lines queues an encounter again.
- HTTP 423 `combat_ingestion_paused` pauses uploads for `Retry-After` (900 s) and keeps everything queued. Other 4xx answers record the batch as rejected and do not resend it.
- One batch per automatic pass, after the SavedVariables sync and only when it had no upload failure and the website asked for no backoff. `gw sync combat` (or `gw sync`) uploads up to `combat.manualMaxBatches`.

## Settings

```json
{
  "combat": {
    "enabled": true,
    "upload": true,
    "logsDirectory": null,
    "pollIntervalMs": 5000,
    "maxBytesPerPass": 8388608,
    "maxPassMs": 750,
    "backfillDays": 14,
    "maxLocalBytes": 536870912,
    "maxAgeDays": 90,
    "pruneProcessedLogs": false,
    "pruneProcessedLogsDays": 30,
    "dailyCap": 500
  }
}
```

`combat` is also a sync domain: `gw sync combat` runs only the combat pass; a sync scoped to other domains skips it.

## Commands

```sh
gw combat status            # files, bytes read, advanced logging, queue
gw combat list --limit 20   # newest stored encounters
gw combat show ce-1a2b...   # one encounter (a key prefix is enough); --json for the full summary
gw combat reparse FILE      # read one whole log again (through the running bridge when it is up)
```

## Not yet checked against a real Forever log

The parser follows the retail v22 layout and the field notes on Forever logs; no real Forever log has been parsed yet. The first real log is the acceptance test. Watch `linesUnparsed` in `gw combat status`. Assumptions to verify:

- the advanced block has 17 fields (16 is used for headers below version 20), and its last field is item level for players and level for creatures;
- `SWING_DAMAGE` has no off-hand field; damage suffixes have `baseAmount` (10 fields; 9 is also accepted);
- `SPELL_ABSORBED` has the attacker spell triple only for spell hits;
- `COMBATANT_INFO` equipment is the array of 10–30 `(itemId, ilvl, (enchants), ...)` tuples in slot order (slot = index + 1); the spec id is the last scalar before the arrays, used only if it is a known retail spec id;
- player names in the log are `Name-Realm[-Region]` with the realm's spaces removed;
- whether Forever writes `ENCOUNTER_START`/`END` in 5-player dungeons, and `ZONE_CHANGE` at log start.
