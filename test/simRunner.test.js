import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createSimRunner, effectiveTimeoutMs, RunnerBusyError } from "../src/sim/runner.js";

// Only the fake engine (a node script) is ever spawned here.
const FAKE = fileURLToPath(new URL("../testSupport/fakeWowsimcli.js", import.meta.url));
const fixture = (name) => JSON.parse(fs.readFileSync(new URL("./fixtures/sim/" + name, import.meta.url), "utf8"));

function setup(mode, extraEnv = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gw-sim-runner-"));
  const tmpRoot = path.join(root, "sim", "tmp");
  const runner = createSimRunner({ engine: { command: process.execPath, args: [FAKE] }, tmpRoot, env: { ...process.env, FAKE_WOWSIM_MODE: mode, ...extraEnv } });
  return { root, tmpRoot, runner, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test("runs the engine with temp in/out files, maps the result and cleans up", async () => {
  const capture = path.join(os.tmpdir(), "gw-sim-capture-" + process.pid + ".json");
  const { tmpRoot, runner, cleanup } = setup("ok", { FAKE_WOWSIM_CAPTURE: capture });
  try {
    const result = await runner.run(fixture("request.fury.json"));
    assert.equal(result.status, "completed");
    assert.equal(result.metrics.dps.mean, 1234.6);
    assert.ok(result.runtimeMs >= 0);
    const sent = JSON.parse(fs.readFileSync(capture, "utf8"));
    assert.equal(sent.requestId, "sim-01JFURY0000000000000000000");
    assert.equal(sent.raid.parties[0].players[0].talentsString, "30303213002-050530045122100231");
    assert.deepEqual(fs.readdirSync(tmpRoot), [], "temp files removed");
  } finally { cleanup(); fs.rmSync(capture, { force: true }); }
});

test("unsupported requests never start the engine", async () => {
  const { tmpRoot, runner, cleanup } = setup("exit");
  try {
    const request = fixture("request.fury.json");
    request.character.level = 42;
    const result = await runner.run(request);
    assert.equal(result.status, "unsupported");
    assert.equal(fs.existsSync(tmpRoot), false);
  } finally { cleanup(); }
});

test("engine failures become failed or unsupported results", async () => {
  for (const [mode, status, code] of [["exit", "failed", "engine_exit"], ["garbage", "failed", "engine_result_invalid"], ["item-error", "unsupported", null]]) {
    const { tmpRoot, runner, cleanup } = setup(mode);
    try {
      const result = await runner.run(fixture("request.fury.json"));
      assert.equal(result.status, status, mode);
      if (code) assert.equal(result.error.code, code);
      if (mode === "exit") assert.match(result.error.message, /proto: syntax error/);
      if (mode === "item-error") assert.deepEqual(result.unsupported.at(-1).id, "99999");
      assert.deepEqual(fs.readdirSync(tmpRoot), []);
    } finally { cleanup(); }
  }
});

test("a hung engine is killed at the request timeout", async () => {
  const { tmpRoot, runner, cleanup } = setup("hang");
  try {
    const request = fixture("request.fury.json");
    request.options.timeoutMs = 400;
    const started = Date.now();
    const result = await runner.run(request);
    assert.equal(result.status, "timeout");
    assert.equal(result.error.code, "timeout");
    assert.ok(Date.now() - started < 5000);
    assert.deepEqual(fs.readdirSync(tmpRoot), []);
  } finally { cleanup(); }
});

test("cancel kills the engine; only one job runs at a time; timeout is capped at 120 s", async () => {
  const { runner, cleanup } = setup("hang");
  try {
    const controller = new AbortController();
    const request = fixture("request.fury.json");
    request.options.timeoutMs = 10 * 60 * 1000;
    const running = runner.run(request, { signal: controller.signal });
    assert.equal(runner.busy, true);
    await assert.rejects(runner.run(request), RunnerBusyError);
    setTimeout(() => controller.abort(), 300);
    const result = await running;
    assert.equal(result.status, "cancelled");
    assert.equal(runner.busy, false);
    assert.equal(effectiveTimeoutMs(request), 120_000);
    assert.equal(effectiveTimeoutMs({ options: {} }), 60_000);
    assert.equal(effectiveTimeoutMs({ options: { timeoutMs: 5000 } }), 5000);
  } finally { cleanup(); }
});
