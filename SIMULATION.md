# Local combat simulation

Simulation by wowsims — https://github.com/wowsims/forever

Combat Lab simulations run **on your computer, through the bridge**, never on the Guildweaver website. The website queues a simulation job. The bridge claims it, runs the simulation engine locally in a child process, and posts the numbers back. If no bridge is online, the job expires.

## What runs

- **Engine:** `wowsimcli` from [wowsims/forever](https://github.com/wowsims/forever) (MIT license), pinned to release **v1.0.38**. Its protobuf API version is 4.
- **Command:** `wowsimcli sim --infile request.json --outfile result.json`. The input is a `RaidSimRequest` in protobuf JSON, and the output is a `RaidSimResult`. The bridge never runs `wowsimcli update` or any other subcommand.
- **Supported characters:** level 60 Warriors only (Arms, Fury, Fury with a two-hander, and Protection). wowsims models level 60 only, so **leveling characters are not simulated**. Their jobs return `unsupported`, and Combat Lab labels any figures it shows for them as estimates, not simulations.

## Installing the engine (opt-in)

Nothing is downloaded until you ask for it:

```
gw sim install     # download, verify and install the pinned engine
gw sim status      # engine, version, install path (add --verify to re-hash the binary)
gw sim remove      # delete the engine
```

`gw sim install` downloads one archive from the official GitHub release:

`https://github.com/wowsims/forever/releases/download/v1.0.38/wowsimcli_<os>_<arch>.zip`

The archive is a single Go binary of a few tens of megabytes, and the installer prints the exact size before it downloads. Before anything is extracted, the archive's SHA-256 must match the hash pinned in `src/sim/engineManifest.js`:

| Asset | SHA-256 |
|---|---|
| `wowsimcli_darwin_amd64.zip` | `465b0327b09c8d92f9566701eaddfa4eae5b37b4400f3cf2f15b35967d744945` |
| `wowsimcli_darwin_arm64.zip` | `57b6626be7e6b132c0c6d5c1846596d5b39598c89d304aa070d43f3a5e18855e` |
| `wowsimcli_linux_amd64.zip` | `3618a6abb6e8010ff5111c86d7b44ed71eb525b3b045715d5db9da9e23891eb7` |
| `wowsimcli_linux_arm64.zip` | `5fa64b43d7b28eb9b7cd40bf63e6cc21cad0cfedc5815c6391fa61b49a7f8b1a` |
| `wowsimcli_windows_amd64.zip` | `f6fcf6ffc5555aafc3e451a1d079faea96524b8b42e1e18b43447ea21b74cee6` |
| `wowsimcli_windows_arm64.zip` | `13ed0153a296a4368318479d02299fe88b998f4bc95fc688e44674dd0add8a76` |

If the hash matches, the installer extracts only the binary. It uses the bridge's bounded ZIP reader, which refuses path traversal, symlinks and oversized entries. The binary goes to `<app data>/engines/wowsims-forever/v1.0.38/`, next to an `install.json` receipt that records both hashes. `gw doctor` re-hashes the binary and reports whether it still matches the receipt.

Setting `"sim": { "autoInstall": true }` in `guildweaver-bridge.json` makes the background bridge install the engine on its own. This setting is off by default.

## Running jobs

When the engine is installed and `sim.enabled` is `true` (the default), the background bridge does the following:

- It polls `GET /api/bridge/sim/jobs/next` every 30 s while idle. You can change this with `sim.pollIntervalMs`, which has a minimum of 15 s. Polling uses the same device credential, release header and website backpressure as telemetry sync.
- It skips work while World of Warcraft is running, unless `sim.runWhileWowRunning` is `true`.
- It runs **one job at a time** at below-normal process priority. Each job has a timeout taken from the job, capped at 120 s. The temporary request and result files go under `<app data>/sim/tmp` and are removed afterwards.
- It sends a heartbeat every 30 s and stops the engine if the website cancels the job.
- It posts a `gw.sim.result/1`. The result holds only numbers (DPS, threat, DTPS and TMI as mean, stdev, min and max), the top 15 abilities by damage share, the number of iterations, the error percentage and the runtime. No names or file paths are sent.

With no engine installed, the poller is inert: it makes no network requests and does no work.

## Limits and caveats

- **Level 60 only.** Other levels, other classes, and items missing from the engine's item database return `status: "unsupported"` with no numbers.
- **Unknown enchants** are removed and listed in `unsupported[]`. The result still completes, and Combat Lab shows the gap as a caveat. The engine itself would ignore them without saying so.
- **Random suffixes** that the engine does not know are dropped with a warning. Empty equipment slots also produce a warning.
- Rotations are the wowsims preset APLs for each spec, or an APL that Combat Lab passes through unchanged.
- The simulated warrior uses no consumables. Buffs come from presets: `solo` adds nothing, `party` adds common 5-player buffs, and `raid` adds the wowsims Warrior defaults.

## Attribution

The engine, plus the talent tree ordering, rotation presets and item, enchant and suffix id lists in `src/sim/data/`, come from wowsims/forever v1.0.38. They are © 2022 wowsims team and used under the MIT license (`src/sim/data/LICENSE-wowsims.txt`). Combat Lab shows "Simulation by wowsims" with every simulated result.
