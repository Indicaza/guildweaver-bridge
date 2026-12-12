// Runs the engine for one gw.sim.request/1 in a child process:
//   wowsimcli sim --infile <tmp>/request.json --outfile <tmp>/result.json
// One job at a time, below-normal priority (best effort), a hard timeout
// (request.options.timeoutMs, capped at 120 s), kill on cancel, bounded
// stdout/stderr and result size, and temp files removed afterwards.
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { ENGINE_MANIFEST } from "./engineManifest.js";
import { adaptRequest, baseResult, mapResult } from "./wowsimsAdapter.js";

export const MAX_TIMEOUT_MS = 120_000;
export const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_RESULT_BYTES = 32 * 1024 * 1024;
const MAX_CAPTURE_BYTES = 16 * 1024;
const KILL_GRACE_MS = 2000;

export function effectiveTimeoutMs(request) {
  const requested = Number(request?.options?.timeoutMs);
  return Math.min(MAX_TIMEOUT_MS, Number.isFinite(requested) && requested > 0 ? requested : DEFAULT_TIMEOUT_MS);
}

export class RunnerBusyError extends Error {
  constructor() { super("A simulation is already running"); this.code = "runner_busy"; }
}

function capture() {
  let text = "";
  return {
    push(chunk) { if (text.length < MAX_CAPTURE_BYTES) text += String(chunk).slice(0, MAX_CAPTURE_BYTES - text.length); },
    get text() { return text; },
  };
}

function lowerPriority(pid) {
  try { os.setPriority(pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch {}
}

function lastLine(text) {
  return text.trim().split(/\r?\n/).filter(Boolean).pop()?.slice(0, 300) ?? "";
}

// engine: { command, args = [] } — the binary and any leading arguments (the
// tests run a fake engine as `node fakeWowsimcli.js`).
export function createSimRunner({ engine, tmpRoot, manifest = ENGINE_MANIFEST, env, now = () => performance.now() }) {
  let busy = false;

  async function execute(engineRequest, { timeoutMs, signal }) {
    fs.mkdirSync(tmpRoot, { recursive: true, mode: 0o700 });
    const directory = fs.mkdtempSync(path.join(tmpRoot, "job-" + crypto.randomBytes(4).toString("hex") + "-"));
    const infile = path.join(directory, "request.json");
    const outfile = path.join(directory, "result.json");
    try {
      fs.writeFileSync(infile, JSON.stringify(engineRequest), { mode: 0o600 });
      const started = now();
      const outcome = await new Promise((resolve) => {
        const stdout = capture(), stderr = capture();
        let settled = false, reason = null, killTimer = null;
        const child = spawn(engine.command, [...(engine.args ?? []), "sim", "--infile", infile, "--outfile", outfile], {
          cwd: directory,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
          env: env ?? process.env,
        });
        if (child.pid) lowerPriority(child.pid);
        child.stdout.on("data", stdout.push);
        child.stderr.on("data", stderr.push);
        const stop = (why) => {
          if (reason || settled) return;
          reason = why;
          try { child.kill("SIGTERM"); } catch {}
          killTimer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, KILL_GRACE_MS);
          killTimer.unref?.();
        };
        const timer = setTimeout(() => stop("timeout"), timeoutMs);
        const onAbort = () => stop("cancelled");
        if (signal?.aborted) onAbort();
        else signal?.addEventListener("abort", onAbort, { once: true });
        const finish = (value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (killTimer) clearTimeout(killTimer);
          signal?.removeEventListener("abort", onAbort);
          resolve(value);
        };
        child.on("error", (error) => finish({ reason: "spawn", error, stderr: stderr.text, stdout: stdout.text }));
        child.on("close", (code, killSignal) => finish({ reason, code, killSignal, stderr: stderr.text, stdout: stdout.text }));
      });
      const runtimeMs = now() - started;
      if (outcome.reason === "timeout" || outcome.reason === "cancelled") return { kind: outcome.reason, runtimeMs };
      if (outcome.reason === "spawn") return { kind: "error", code: "engine_spawn_failed", message: outcome.error.message, runtimeMs };
      if (outcome.code !== 0) {
        return { kind: "error", code: "engine_exit", message: "Engine exited with " + (outcome.code ?? outcome.killSignal) + (lastLine(outcome.stderr) ? ": " + lastLine(outcome.stderr) : ""), runtimeMs };
      }
      let size;
      try { size = fs.statSync(outfile).size; } catch { return { kind: "error", code: "engine_no_result", message: "Engine wrote no result", runtimeMs }; }
      if (size > MAX_RESULT_BYTES) return { kind: "error", code: "engine_result_too_large", message: "Engine result exceeds " + MAX_RESULT_BYTES + " bytes", runtimeMs };
      try { return { kind: "result", result: JSON.parse(fs.readFileSync(outfile, "utf8")), runtimeMs }; }
      catch { return { kind: "error", code: "engine_result_invalid", message: "Engine result is not valid JSON", runtimeMs }; }
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }

  // Never throws for engine problems: always resolves to a gw.sim.result/1.
  // Throws RunnerBusyError if a job is already running.
  async function run(request, { signal } = {}) {
    if (busy) throw new RunnerBusyError();
    busy = true;
    try {
      const adapted = adaptRequest(request, { manifest });
      if (adapted.result) return adapted.result;
      const { engineRequest, context } = adapted;
      const timeoutMs = effectiveTimeoutMs(request);
      const outcome = await execute(engineRequest, { timeoutMs, signal });
      const common = { manifest, seed: context.seed, runtimeMs: Math.round(outcome.runtimeMs), warnings: context.warnings, unsupported: context.unsupported };
      if (outcome.kind === "timeout") return baseResult(context.jobId, "timeout", { ...common, error: { code: "timeout", message: "Simulation exceeded " + timeoutMs + " ms" } });
      if (outcome.kind === "cancelled") return baseResult(context.jobId, "cancelled", common);
      if (outcome.kind === "error") return baseResult(context.jobId, "failed", { ...common, error: { code: outcome.code, message: outcome.message } });
      return mapResult(outcome.result, context, { runtimeMs: outcome.runtimeMs });
    } finally {
      busy = false;
    }
  }

  return { run, get busy() { return busy; } };
}
