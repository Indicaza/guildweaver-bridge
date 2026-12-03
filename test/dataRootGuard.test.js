import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { guardDataRoot, underTestRunner } from "../src/dataRootGuard.js";
import { loadConfig } from "../src/config.js";
import { readArchiveSettings } from "../src/archive/settings.js";
import { findWowRoots } from "../src/discovery.js";

// A path outside the temp directory, shaped like a real machine-wide data root
// (e.g. GUILDWEAVER_DATA_ROOT=D:\Data\Guildweaver). Nothing is ever created there.
const realRoot = path.join(path.parse(os.tmpdir()).root, "gw-guard-probe-real-data");

function withEnv(patch, fn) {
  const saved = Object.fromEntries(Object.keys(patch).map((key) => [key, process.env[key]]));
  Object.assign(process.env, patch);
  try { return fn(); } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
}

test("npm test runs inside an isolated sandbox, never the machine's real data roots", () => {
  assert.equal(underTestRunner(), true);
  const sandbox = process.env.GUILDWEAVER_TEST_SANDBOX;
  assert.ok(sandbox, "testSupport/isolateTestEnvironment.js must be loaded via --import");
  for (const key of ["GUILDWEAVER_DATA_ROOT", "APPDATA", "LOCALAPPDATA", "XDG_STATE_HOME", "HOME", "USERPROFILE"]) {
    assert.ok(!path.relative(sandbox, process.env[key]).startsWith(".."), key + " must point into the sandbox");
  }
  assert.ok(!path.relative(sandbox, loadConfig(path.join(sandbox, "missing.json")).dataDirectory).startsWith(".."));
});

test("guard refuses a data root outside temp under the test runner and is a no-op in production", () => {
  assert.throws(() => guardDataRoot(realRoot), /Refusing data root outside the temp directory/);
  const inside = path.join(os.tmpdir(), "gw-guard", "archive");
  assert.equal(guardDataRoot(inside), inside);
  // Production: no test runner markers, the configured root is returned unchanged.
  assert.equal(guardDataRoot(realRoot, { env: {}, execArgv: [] }), realRoot);
  assert.equal(underTestRunner({}, []), false);
  assert.equal(underTestRunner({ NODE_TEST_CONTEXT: "child-v8" }, []), true);
});

test("archive root from a real GUILDWEAVER_DATA_ROOT or explicit config is refused in tests", () => {
  const config = { dataDirectory: path.join(os.tmpdir(), "gw-guard-unused"), archive: { settingsPath: path.join(os.tmpdir(), "gw-guard-unused", "s.json") } };
  assert.throws(() => readArchiveSettings(config, { env: { GUILDWEAVER_DATA_ROOT: realRoot } }), /Refusing data root/);
  assert.throws(() => readArchiveSettings({ ...config, archive: { ...config.archive, root: realRoot } }), /Refusing data root/);
});

test("loadConfig refuses the real OS app-data directory in tests", () => {
  const real = path.join(realRoot, "profile");
  withEnv({ LOCALAPPDATA: real, APPDATA: real, XDG_STATE_HOME: real, HOME: real, USERPROFILE: real }, () => {
    assert.throws(() => loadConfig(path.join(os.tmpdir(), "gw-guard-missing.json")), /Refusing data root/);
  });
});

test("WoW installs at the default locations are never discovered in tests", () => {
  for (const root of findWowRoots()) assert.ok(!path.relative(os.tmpdir(), root).startsWith(".."), root);
});
