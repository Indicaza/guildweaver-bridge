// Contract C4: claims simulation jobs from holdfast, runs them locally and
// posts gw.sim.result/1 back.
//
//   GET  /api/bridge/sim/jobs/next?engines=wowsims-forever@v1.0.38  (204 = idle)
//   POST /api/bridge/sim/jobs/:id/heartbeat  every 30 s while running -> {cancelled}
//   POST /api/bridge/sim/jobs/:id/result     gw.sim.result/1 (idempotent)
//
// Device bearer auth, X-Guildweaver-Release and website backpressure (429 /
// 503 + X-Guildweaver-Backpressure, honoring Retry-After) exactly as
// src/sync.js uses them. Inert when simulation is disabled, when the engine is
// not installed, and while World of Warcraft runs (unless
// sim.runWhileWowRunning). One job at a time; never blocks the watch loop.
import { createBackpressure } from "../backpressure.js";
import { engineKey, ENGINE_MANIFEST } from "./engineManifest.js";
import { baseResult } from "./wowsimsAdapter.js";

const GAME_RELEASE = "forever-live";
const REQUEST_TIMEOUT_MS = 10_000;
export const HEARTBEAT_INTERVAL_MS = 30_000;
const MAX_REQUEST_BYTES = 64 * 1024;
const MAX_RESULT_BYTES = 256 * 1024;
const RESULT_ATTEMPTS = 4;
const JOB_ID = /^[A-Za-z0-9_.:-]{1,128}$/;

function headers(token, json = false) {
  return {
    Authorization: "Bearer " + token,
    Accept: "application/json",
    "X-Guildweaver-Release": GAME_RELEASE,
    ...(json ? { "Content-Type": "application/json" } : {}),
  };
}

async function readJson(response, limit) {
  const text = await response.text();
  if (Buffer.byteLength(text) > limit) throw Object.assign(new Error("Response exceeds " + limit + " bytes"), { code: "too_large" });
  return text ? JSON.parse(text) : null;
}

// The claim body: the request itself, or { jobId, request } / { job: {...} }.
export function claimedJob(body) {
  const request = body?.request ?? body?.job?.request ?? body;
  const jobId = body?.jobId ?? body?.job?.id ?? body?.job?.jobId ?? body?.id ?? request?.jobId;
  if (!request || typeof request !== "object" || typeof jobId !== "string" || !JOB_ID.test(jobId)) return null;
  return { jobId, request: { ...request, jobId } };
}

function boundedResult(result) {
  let body = JSON.stringify(result);
  if (Buffer.byteLength(body) <= MAX_RESULT_BYTES) return body;
  body = JSON.stringify({ ...result, abilities: result.abilities.slice(0, 5), warnings: result.warnings.slice(0, 10).map((w) => String(w).slice(0, 300)), unsupported: result.unsupported.slice(0, 50) });
  if (Buffer.byteLength(body) <= MAX_RESULT_BYTES) return body;
  return JSON.stringify(baseResult(result.jobId, "failed", { error: { code: "result_too_large", message: "Result exceeded 256 KB" } }));
}

export function createSimJobPoller({
  getConfig,                          // () => runtime config with holdfastUrl, deviceToken, sim settings
  runner = null,                      // createSimRunner(...), or use getRunner
  getRunner = () => runner,           // the current runner, null when no engine is installed
  isEngineInstalled = () => Boolean(getRunner()),
  isWowRunning = () => false,
  fetchImpl,                          // a backpressure-wrapped fetch (shared with sync in the watch loop)
  manifest = ENGINE_MANIFEST,
  log = console.log,
  setTimer = setTimeout, clearTimer = clearTimeout,
  setRepeat = setInterval, clearRepeat = clearInterval,
  heartbeatIntervalMs = HEARTBEAT_INTERVAL_MS,
  backpressureRemainingMs = () => 0,  // the shared backpressure's remainingMs
  random = Math.random,
} = {}) {
  const transport = fetchImpl ?? createBackpressure().fetch;
  let timer = null, stopped = true, inFlight = null, current = null, polling = false;

  const base = () => getConfig().holdfastUrl + "/api/bridge/sim/jobs";

  async function claim() {
    const config = getConfig();
    const url = base() + "/next?engines=" + encodeURIComponent(engineKey(manifest));
    const response = await transport(url, { headers: headers(config.deviceToken), signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (response.status === 204) { try { await response.body?.cancel(); } catch {} return null; }
    if (!response.ok) {
      try { await response.body?.cancel(); } catch {}
      throw new Error("Simulation job claim failed: HTTP " + response.status);
    }
    let body;
    try { body = await readJson(response, MAX_REQUEST_BYTES); }
    catch (error) { throw new Error("Simulation job claim was unreadable: " + error.message); }
    const job = claimedJob(body);
    if (!job) throw new Error("Simulation job claim had no valid job id");
    return job;
  }

  async function heartbeat(jobId) {
    const config = getConfig();
    const response = await transport(base() + "/" + encodeURIComponent(jobId) + "/heartbeat", {
      method: "POST", headers: headers(config.deviceToken, true), body: "{}", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) { try { await response.body?.cancel(); } catch {} return { cancelled: response.status === 404 || response.status === 410 }; }
    const body = await readJson(response, 16 * 1024).catch(() => null);
    return { cancelled: body?.cancelled === true };
  }

  async function postResult(jobId, result) {
    const body = boundedResult(result);
    let lastError;
    for (let attempt = 0; attempt < RESULT_ATTEMPTS; attempt++) {
      if (attempt) await new Promise((resolve) => setTimer(resolve, Math.min(8000, 1000 * 2 ** attempt) + Math.floor(random() * 500)));
      try {
        const config = getConfig();
        const response = await transport(base() + "/" + encodeURIComponent(jobId) + "/result", {
          method: "POST", headers: { ...headers(config.deviceToken, true), "Idempotency-Key": "sim-result:" + jobId }, body, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        try { await response.body?.cancel(); } catch {}
        if (response.ok) return true;
        // 4xx other than 408/429: the server will refuse this exact body again
        // (or the job is gone); the lease expiry handles the job.
        if (response.status >= 400 && response.status < 500 && ![408, 429].includes(response.status)) {
          log("Simulation result for " + jobId + " rejected: HTTP " + response.status);
          return false;
        }
        lastError = new Error("HTTP " + response.status);
      } catch (error) {
        lastError = error;
        if (error?.name === "BridgeBackpressureError") break;
      }
    }
    log("Simulation result for " + jobId + " not delivered: " + (lastError?.message ?? "unknown error"));
    return false;
  }

  // One poll: claim at most one job and run it to completion. Resolves to
  // "disabled" | "no-engine" | "wow-running" | "busy" | "idle" | "cancelled" | result status.
  async function pollOnce() {
    if (polling) return "busy";
    polling = true;
    try { return await pollJob(); } finally { polling = false; }
  }

  async function pollJob() {
    const config = getConfig();
    if (!config?.sim?.enabled) return "disabled";
    if (!config.deviceToken) return "unpaired";
    if (!isEngineInstalled()) return "no-engine";
    const runner = getRunner();
    if (!runner) return "no-engine";
    if (runner.busy) return "busy";
    if (!config.sim.runWhileWowRunning && isWowRunning()) return "wow-running";
    const job = await claim();
    if (!job) return "idle";

    const controller = new AbortController();
    let cancelledByServer = false;
    current = { jobId: job.jobId, controller };
    const beat = setRepeat(() => {
      heartbeat(job.jobId).then(({ cancelled }) => {
        if (cancelled && !controller.signal.aborted) { cancelledByServer = true; controller.abort(); }
      }).catch(() => {});
    }, heartbeatIntervalMs);
    let result;
    try {
      log("Simulation " + job.jobId + " started.");
      result = await runner.run(job.request, { signal: controller.signal });
    } catch (error) {
      result = baseResult(job.jobId, "failed", { manifest, error: { code: error?.code ?? "runner_error", message: String(error?.message ?? error).slice(0, 300) } });
    } finally {
      clearRepeat(beat);
      current = null;
    }
    if (cancelledByServer) { log("Simulation " + job.jobId + " cancelled by the website."); return "cancelled"; }
    if (stopped && result.status === "cancelled") return "cancelled";
    await postResult(job.jobId, result);
    log("Simulation " + job.jobId + " " + result.status + ".");
    return result.status;
  }

  function schedule(delayMs) {
    if (stopped) return;
    timer = setTimer(tick, delayMs);
    timer?.unref?.();
  }

  function tick() {
    timer = null;
    if (stopped) return;
    inFlight = pollOnce().catch((error) => {
      log("Simulation jobs: " + error.message);
      return "error";
    }).finally(() => {
      inFlight = null;
    });
    inFlight.then((outcome) => {
      const interval = getConfig()?.sim?.pollIntervalMs ?? 30_000;
      // After finishing a job, look for the next one soon; otherwise idle.
      const next = ["completed", "failed", "unsupported", "timeout", "cancelled"].includes(outcome) ? 1000 : interval + Math.floor(random() * 2000);
      schedule(Math.max(next, backpressureRemainingMs()));
    });
  }

  return {
    pollOnce,
    start({ initialDelayMs = 5000 } = {}) {
      if (!stopped) return false;
      stopped = false;
      schedule(initialDelayMs);
      return true;
    },
    async stop() {
      stopped = true;
      if (timer) clearTimer(timer);
      timer = null;
      current?.controller.abort();
      await inFlight?.catch(() => {});
    },
    status() { return { running: !stopped, job: current?.jobId ?? null }; },
  };
}
