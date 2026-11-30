import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { fixtureSyncOnce } from "../testSupport/telemetryReceipt.js";

// The add-on deletes a record once the bridge acknowledges its fingerprint,
// so only content the server has may ever be acknowledged.

const FIXTURE = fs.readFileSync(new URL("../fixtures/savedvariables/schema4.lua", import.meta.url), "utf8");
const STREAM_KEY = "mob_loot:rook:1";
const created = () => Response.json({ status: "created" });

function record({ revision, fingerprint, kind = "event", content = fingerprint }) {
  return `["${STREAM_KEY}"] = { kind = "${kind}", revision = ${revision},${fingerprint ? ` fingerprint = "${fingerprint}",` : ""} envelope = {
    schemaVersion = 1, eventType = "mob_loot", capturedAt = 1791000000, characterId = "rook", payload = { content = "${content}" } } },`;
}

async function withBridge(run) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "guildweaver-events-"));
  const savedVariablesPath = path.join(directory, "SavedVariables", "Guildweaver.lua");
  const addonPath = path.join(directory, "AddOns", "Guildweaver");
  const statePath = path.join(directory, "state.json");
  fs.mkdirSync(path.dirname(savedVariablesPath), { recursive: true });
  fs.mkdirSync(addonPath, { recursive: true });
  const config = {
    holdfastUrl: "https://holdfast.example", telemetryEndpoint: "https://holdfast.example/api/bridge/telemetry", deviceToken: "gwd_secret",
    savedVariablesPath, addonPath, wowRoot: null, questSyncIntervalMs: Number.MAX_SAFE_INTEGER, statePath,
  };
  const uploads = [];
  const fileCache = new Map();

  // Saves the record as the add-on would and runs one pass.
  async function sync(saved, { respond = created, ...options } = {}) {
    if (saved) {
      const source = FIXTURE.replace(/(\["telemetry"\]|telemetry)\s*=\s*\{/, (start) => `${start} ${record(saved)}`);
      assert.notEqual(source, FIXTURE);
      fs.writeFileSync(savedVariablesPath, source);
    }
    return fixtureSyncOnce(config, {
      fileCache, log: () => {}, ...options,
      fetchImpl: async (_url, request) => {
        const body = JSON.parse(request.body);
        if (body.streamKey !== STREAM_KEY) return created();
        uploads.push({ revision: body.revision, content: body.envelope.payload.content, key: request.headers["Idempotency-Key"] });
        return respond();
      },
    });
  }

  function acknowledgedFingerprint() {
    const file = path.join(addonPath, "Data", "BridgeAcks.generated.lua");
    if (!fs.existsSync(file)) return null;
    return fs.readFileSync(file, "utf8").match(new RegExp(`\\["${STREAM_KEY}"\\] = "([^"]*)"`))?.[1] ?? null;
  }

  function editState(change) {
    const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
    change(state, Object.keys(state.sentTelemetryRevisions).find((key) => key.endsWith(STREAM_KEY)));
    fs.writeFileSync(statePath, JSON.stringify(state));
    fileCache.clear();
  }

  try {
    await run({ sync, uploads, acknowledgedFingerprint, editState });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

for (const [name, revision] of [["a lower", 1], ["the same", 5]]) {
  test(`an event with new content at ${name} revision is uploaded, then acknowledged`, () => withBridge(async ({ sync, uploads, acknowledgedFingerprint }) => {
    await sync({ revision: 5, fingerprint: "first" });
    await sync({ revision, fingerprint: "second" });
    assert.deepEqual(uploads.map((upload) => upload.content), ["first", "second"]);
    assert.notEqual(uploads[0].key, uploads[1].key);
    assert.equal(acknowledgedFingerprint(), "second");
  }));
}

for (const [name, respond] of [
  ["fails", () => new Response("{}", { status: 503 })],
  ["is rejected", () => Response.json({ error: "telemetry_revision_conflict" }, { status: 409 })],
  ["has no valid receipt", () => Response.json({ status: "unknown" })],
]) {
  test(`new event content is never acknowledged while its upload ${name}`, () => withBridge(async ({ sync, uploads, acknowledgedFingerprint }) => {
    await sync({ revision: 5, fingerprint: "first" });
    await sync({ revision: 1, fingerprint: "second" }, { respond });
    assert.equal(uploads.length, 2);
    assert.notEqual(acknowledgedFingerprint(), "second");
    // Later passes must not acknowledge it either.
    await sync(null, { respond });
    assert.notEqual(acknowledgedFingerprint(), "second");
  }));
}

test("a reused event is retried after a temporary failure", () => withBridge(async ({ sync, uploads, acknowledgedFingerprint }) => {
  await sync({ revision: 5, fingerprint: "first" });
  await sync({ revision: 1, fingerprint: "second" }, { respond: () => new Response("{}", { status: 503 }) });
  await sync(null);
  assert.equal(uploads.length, 3);
  assert.equal(uploads[1].key, uploads[2].key, "a retry keeps its idempotency key");
  assert.equal(acknowledgedFingerprint(), "second");
}));

test("an event without an add-on fingerprint is compared by its content", () => withBridge(async ({ sync, uploads }) => {
  await sync({ revision: 5, content: "first" });
  await sync({ revision: 1, content: "first" });
  await sync({ revision: 1, content: "second" });
  assert.deepEqual(uploads.map((upload) => upload.content), ["first", "second"]);
}));

for (const kind of ["event", "state"]) {
  test(`an already sent ${kind} is not uploaded again${kind === "event" ? ", even on reconcile," : ""} and stays acknowledged`, () => withBridge(async ({ sync, uploads, acknowledgedFingerprint }) => {
    await sync({ revision: 5, fingerprint: "same", kind });
    await sync({ revision: 5, fingerprint: "same", kind });
    await sync({ revision: 3, fingerprint: "same", kind });
    await sync(null, { reconcileState: kind === "event" });
    assert.equal(uploads.length, 1);
    assert.equal(acknowledgedFingerprint(), "same");
  }));

  test(`${kind === "event" ? "an event" : "a state"} whose sent content is unknown is neither acknowledged nor uploaded again`, () => withBridge(async ({ sync, uploads, acknowledgedFingerprint, editState }) => {
    await sync({ revision: 5, fingerprint: "first", kind });
    // Bridge state from before fingerprints were recorded.
    editState((state, key) => {
      delete state.sentTelemetryFingerprints[key];
      state.telemetryAckDigest = "";
    });
    const result = await sync({ revision: 5, fingerprint: "unknown", kind });
    assert.equal(uploads.length, 1);
    assert.equal(result.telemetryFailed, 0);
    assert.notEqual(acknowledgedFingerprint(), "unknown");
    // A higher revision is new data whatever was sent before.
    await sync({ revision: 6, fingerprint: "newer", kind });
    assert.equal(acknowledgedFingerprint(), "newer");
  }));
}
