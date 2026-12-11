import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import { createBackpressure } from "../src/backpressure.js";
import { claimedJob, createSimJobPoller } from "../src/sim/jobPoller.js";
import { baseResult } from "../src/sim/wowsimsAdapter.js";

const request = JSON.parse(fs.readFileSync(new URL("./fixtures/sim/request.fury.json", import.meta.url), "utf8"));
const JOB = "sim-01JFURY0000000000000000000";
const CONFIG = { holdfastUrl: "https://holdfast.example.test", deviceToken: "gwd_test", sim: { enabled: true, runWhileWowRunning: false, pollIntervalMs: 30_000 } };

function harness({ responses, run, config = CONFIG, wow = false, fetchWrap = (f) => f }) {
  const calls = [];
  const beats = [];
  const fetchImpl = fetchWrap(async (url, options = {}) => {
    calls.push({ url, method: options.method ?? "GET", headers: options.headers, body: options.body });
    const next = responses.shift();
    if (!next) throw new Error("unexpected request " + url);
    return typeof next === "function" ? next(url, options) : next;
  });
  const runner = { busy: false, run };
  const poller = createSimJobPoller({
    getConfig: () => config, runner, isWowRunning: () => wow, fetchImpl, log: () => {},
    setRepeat: (fn) => { beats.push(fn); return beats.length; }, clearRepeat: () => {},
    setTimer: (fn) => { fn(); return 0; },
  });
  return { poller, calls, beats };
}

const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

test("claim, heartbeat and result follow contract C4 with device auth and release header", async () => {
  let release;
  const { poller, calls, beats } = harness({
    responses: [json({ jobId: JOB, request }), json({ cancelled: false }), json({ ok: true })],
    run: (job, { signal }) => new Promise((resolve) => { release = () => resolve(baseResult(job.jobId, "completed", { iterations: 2000 })); assert.equal(signal.aborted, false); }),
  });
  const outcome = poller.pollOnce();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(beats.length, 1, "heartbeat scheduled while running");
  beats[0]();
  await new Promise((resolve) => setImmediate(resolve));
  release();
  assert.equal(await outcome, "completed");
  assert.deepEqual(calls.map((c) => [c.method, c.url]), [
    ["GET", "https://holdfast.example.test/api/bridge/sim/jobs/next?engines=wowsims-forever%40v1.0.38"],
    ["POST", "https://holdfast.example.test/api/bridge/sim/jobs/" + JOB + "/heartbeat"],
    ["POST", "https://holdfast.example.test/api/bridge/sim/jobs/" + JOB + "/result"],
  ]);
  for (const call of calls) {
    assert.equal(call.headers.Authorization, "Bearer gwd_test");
    assert.equal(call.headers["X-Guildweaver-Release"], "forever-live");
  }
  const posted = JSON.parse(calls[2].body);
  assert.equal(posted.schema, "gw.sim.result/1");
  assert.equal(posted.jobId, JOB);
  assert.equal(posted.status, "completed");
  assert.equal(calls[2].headers["Idempotency-Key"], "sim-result:" + JOB);
});

test("204 means idle; disabled, unpaired, engine-less and WoW-running bridges make no request", async () => {
  const idle = harness({ responses: [new Response(null, { status: 204 })], run: () => assert.fail("no run when idle") });
  assert.equal(await idle.poller.pollOnce(), "idle");
  assert.equal(idle.calls.length, 1);

  for (const [options, expected] of [
    [{ config: { ...CONFIG, sim: { ...CONFIG.sim, enabled: false } } }, "disabled"],
    [{ config: { ...CONFIG, deviceToken: null } }, "unpaired"],
    [{ wow: true }, "wow-running"],
  ]) {
    const { poller, calls } = harness({ responses: [], run: () => assert.fail("must not run"), ...options });
    assert.equal(await poller.pollOnce(), expected);
    assert.equal(calls.length, 0);
  }
  const noEngine = createSimJobPoller({ getConfig: () => CONFIG, getRunner: () => null, fetchImpl: () => assert.fail("no request"), log: () => {} });
  assert.equal(await noEngine.pollOnce(), "no-engine");
  const wowAllowed = harness({ config: { ...CONFIG, sim: { ...CONFIG.sim, runWhileWowRunning: true } }, wow: true, responses: [new Response(null, { status: 204 })], run: () => {} });
  assert.equal(await wowAllowed.poller.pollOnce(), "idle");
});

test("a cancelled heartbeat aborts the run and posts no result", async () => {
  let aborted = false;
  const { poller, calls, beats } = harness({
    responses: [json({ job: { id: JOB, request } }), json({ cancelled: true })],
    run: (job, { signal }) => new Promise((resolve) => signal.addEventListener("abort", () => { aborted = true; resolve(baseResult(job.jobId, "cancelled")); })),
  });
  const outcome = poller.pollOnce();
  await new Promise((resolve) => setImmediate(resolve));
  beats[0]();
  assert.equal(await outcome, "cancelled");
  assert.equal(aborted, true);
  assert.equal(calls.length, 2, "no result posted for a cancelled job");
});

test("website backpressure stops polling until Retry-After passes", async () => {
  let now = 1_000_000;
  let backpressure;
  const { poller, calls } = harness({
    responses: [new Response("busy", { status: 429, headers: { "Retry-After": "30" } }), new Response(null, { status: 204 })],
    run: () => assert.fail("no run"),
    fetchWrap: (inner) => { backpressure = createBackpressure({ fetchImpl: inner, now: () => now, random: () => 0 }); return backpressure.fetch; },
  });
  await assert.rejects(poller.pollOnce(), (error) => error.name === "BridgeBackpressureError");
  await assert.rejects(poller.pollOnce(), (error) => error.name === "BridgeBackpressureError");
  assert.equal(calls.length, 1, "no request while backing off");
  assert.equal(backpressure.remainingMs(), 30_000);
  now += 30_001;
  assert.equal(await poller.pollOnce(), "idle");
  assert.equal(calls.length, 2);
});

test("a failed result upload is retried; claims without a valid job id are refused", async () => {
  const { poller, calls } = harness({
    responses: [json({ jobId: JOB, request }), new Response("down", { status: 503 }), json({ ok: true })],
    run: async (job) => baseResult(job.jobId, "unsupported"),
  });
  assert.equal(await poller.pollOnce(), "unsupported");
  assert.equal(calls.filter((c) => c.url.endsWith("/result")).length, 2);

  assert.equal(claimedJob({ jobId: "../../etc", request }), null);
  assert.equal(claimedJob({ request: { ...request, jobId: undefined } }), null);
  assert.equal(claimedJob(request).jobId, JOB);
});
