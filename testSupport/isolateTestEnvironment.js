// Loaded with `node --import` before every test file (see package.json "test").
// Points every data-root source the bridge reads (GUILDWEAVER_DATA_ROOT,
// APPDATA, LOCALAPPDATA, XDG dirs and the home directory) at a throwaway
// sandbox, so tests and any CLI they spawn never see a developer's real data,
// credentials or running background agent. The test runner process creates the
// sandbox; the test processes it spawns inherit and reuse it.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

if (!process.env.GUILDWEAVER_TEST_SANDBOX) {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "gw-test-sandbox-"));
  const dir = (name) => { const full = path.join(sandbox, name); fs.mkdirSync(full, { recursive: true }); return full; };
  const home = dir("home");
  Object.assign(process.env, {
    GUILDWEAVER_TEST_SANDBOX: sandbox,
    GUILDWEAVER_TEST_ISOLATION: "1",
    GUILDWEAVER_DATA_ROOT: dir("data"),
    APPDATA: dir("appdata-roaming"),
    LOCALAPPDATA: dir("appdata-local"),
    XDG_STATE_HOME: dir("xdg-state"),
    XDG_CONFIG_HOME: dir("xdg-config"),
    XDG_DATA_HOME: dir("xdg-data"),
    HOME: home,
    USERPROFILE: home,
  });
  process.on("exit", () => { try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch {} });
}
