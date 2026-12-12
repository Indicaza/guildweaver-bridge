// Opt-in check against the real wowsimcli binary, for engine-version bumps:
//   GW_REAL_WOWSIMCLI=/path/to/wowsimcli npm test -- test/simRealEngine.test.js
// Skipped everywhere else (CI never downloads the engine).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createSimRunner } from "../src/sim/runner.js";

const binary = process.env.GW_REAL_WOWSIMCLI;
const fixture = (name) => JSON.parse(fs.readFileSync(new URL("./fixtures/sim/request." + name + ".json", import.meta.url), "utf8"));

test("real wowsimcli simulates every Warrior fixture", { skip: !binary && "GW_REAL_WOWSIMCLI not set" }, async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gw-real-sim-"));
  try {
    const runner = createSimRunner({ engine: { command: binary }, tmpRoot });
    for (const name of ["fury", "arms", "protection"]) {
      const result = await runner.run(fixture(name));
      assert.equal(result.status, "completed", name + ": " + JSON.stringify(result.error ?? result.unsupported));
      assert.ok(result.metrics.dps.mean > 0, name + " dps");
      assert.ok(result.abilities.length > 0, name + " abilities");
      assert.deepEqual(result.unsupported, []);
    }
    const tank = await runner.run(fixture("protection"));
    for (const metric of ["threat", "dtps", "tmi"]) assert.ok(tank.metrics[metric], "protection " + metric);

    const bogus = fixture("fury");
    bogus.character.equipment[0].itemId = 9_999_991;
    const refused = await runner.run(bogus);
    assert.equal(refused.status, "unsupported");
    assert.ok(refused.unsupported.some((entry) => entry.kind === "item" && entry.id === "9999991"));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
