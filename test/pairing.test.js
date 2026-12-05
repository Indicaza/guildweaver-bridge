import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { ensurePaired, clearCredentials } from "../src/pairing.js";

test("first run opens browser, polls, and persists a device credential", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "guildweaver-pairing-"));
  const credentialsPath = path.join(directory, "credentials.json");
  const opened = [];
  const requests = [];
  let exchangeCalls = 0;

  const fetchImpl = async (url, options) => {
    requests.push({ url, options });

    if (url.endsWith("/pairing/start")) {
      return new Response(
        JSON.stringify({
          status: "pending",
          deviceCode: "gwp_device_code",
          userCode: "ABCD-2345",
          verificationUri: "https://holdfast.example/guildweaver/connect?code=ABCD-2345",
          expiresIn: 600,
          interval: 1,
        }),
        { status: 201 },
      );
    }

    exchangeCalls += 1;

    if (exchangeCalls === 1) {
      return new Response(JSON.stringify({ status: "pending" }), { status: 202 });
    }

    return new Response(
      JSON.stringify({
        status: "connected",
        deviceId: "device-one",
        deviceToken: "gwd_secret",
        memberId: "discord-member-one",
        deviceName: "Gaming PC",
      }),
      { status: 200 },
    );
  };

  const config = {
    holdfastUrl: "https://holdfast.example",
    credentialsPath,
  };

  try {
    const credentials = await ensurePaired(config, {
      fetchImpl,
      log: () => {},
      openBrowserImpl: (url) => opened.push(url),
      sleepImpl: async () => {},
    });

    assert.equal(credentials.deviceToken, "gwd_secret");
    assert.equal(credentials.memberId, "discord-member-one");
    assert.deepEqual(opened, [
      "https://holdfast.example/guildweaver/connect?code=ABCD-2345",
    ]);
    assert.equal(requests.length, 3);

    const stored = JSON.parse(fs.readFileSync(credentialsPath, "utf8"));
    assert.equal(stored.deviceId, "device-one");
    assert.equal(stored.deviceToken, "gwd_secret");

    const second = await ensurePaired(config, {
      fetchImpl: async () => {
        throw new Error("paired bridge should not call Holdfast again");
      },
      log: () => {},
      openBrowserImpl: () => {
        throw new Error("paired bridge should not reopen browser");
      },
    });

    assert.equal(second.deviceToken, "gwd_secret");
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});


test("account binding survives revoked credentials and prevents a replacement account from uploading", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "gw-owner-"));
  const config = { holdfastUrl: "https://example.test", credentialsPath: path.join(directory, "credentials.json"), statePath: path.join(directory, "state.json") };
  const old = { holdfastUrl: config.holdfastUrl, memberId: "member-original", deviceId: "old-device", deviceToken: "old-token" };
  const bind = (memberId) => ({
    log: () => {}, openBrowserImpl: () => {}, sleepImpl: async () => {},
    fetchImpl: async (url) => new Response(JSON.stringify(url.endsWith("/start")
      ? { deviceCode: "code", verificationUri: config.holdfastUrl, userCode: "ABC" }
      : { status: "connected", memberId, deviceId: "new-device", deviceToken: "new-token" })),
  });
  try {
    fs.writeFileSync(config.credentialsPath, JSON.stringify(old));
    fs.writeFileSync(config.statePath, "preserve me");
    assert.deepEqual(await ensurePaired(config), old);
    assert.equal(JSON.parse(fs.readFileSync(config.credentialsPath + ".owner.json")).memberId, old.memberId);
    clearCredentials(config.credentialsPath);
    await assert.rejects(ensurePaired(config, bind("wrong-member")), /account mismatch/);
    assert.equal(fs.existsSync(config.credentialsPath), false);
    assert.equal(fs.readFileSync(config.statePath, "utf8"), "preserve me");
    const replacement = await ensurePaired(config, bind(old.memberId));
    assert.equal(replacement.deviceId, "new-device");
    await assert.rejects(ensurePaired({ ...config, holdfastUrl: "https://other.test" }), /another website/);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("legacy state without original credentials cannot be silently assigned to a new account", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "gw-owner-legacy-"));
  const config = { holdfastUrl: "https://example.test", credentialsPath: path.join(directory, "credentials.json"), statePath: path.join(directory, "state.json") };
  try {
    fs.writeFileSync(config.statePath, "legacy-state");
    await assert.rejects(ensurePaired(config, { fetchImpl: assert.fail }), /no account binding/);
    assert.equal(fs.readFileSync(config.statePath, "utf8"), "legacy-state");
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("background pairing stays alive, notifies once, and opens one tab per retry window", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "guildweaver-pairing-bg-"));
  const config = { holdfastUrl: "https://holdfast.example", credentialsPath: path.join(directory, "credentials.json") };
  const { pairInBackground, PAIRING_RETRY_MS } = await import("../src/pairing.js");
  let clock = 1_000_000;
  const opened = [];
  const sleeps = [];
  const notices = [];
  let attempts = 0;
  const pair = async (_config, { openBrowserImpl }) => {
    attempts += 1;
    openBrowserImpl(`https://holdfast.example/connect?try=${attempts}`);
    if (attempts < 3) throw new Error("Guildweaver pairing expired before it was finished.");
    return { deviceToken: "gwd_ok" };
  };
  const errors = console.error;
  console.error = () => {};
  try {
    const credentials = await pairInBackground(config, {
      pair,
      announce: async (title) => notices.push(title),
      log: () => {},
      now: () => clock,
      sleepImpl: async (ms) => { sleeps.push(ms); clock += ms; },
      openBrowserImpl: (url) => opened.push({ url, at: clock }),
    });
    assert.equal(credentials.deviceToken, "gwd_ok");
    assert.equal(opened.length, 3);
    for (let i = 1; i < opened.length; i += 1) assert.ok(opened[i].at - opened[i - 1].at >= PAIRING_RETRY_MS);
    assert.deepEqual(notices, ["Finish connecting Guildweaver"]);
    assert.equal(fs.existsSync(`${config.credentialsPath}.pairing-opened`), false);
  } finally {
    console.error = errors;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("background pairing after a restart waits out the window before opening another tab", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "guildweaver-pairing-bg-"));
  const config = { holdfastUrl: "https://holdfast.example", credentialsPath: path.join(directory, "credentials.json") };
  const { pairInBackground, PAIRING_RETRY_MS } = await import("../src/pairing.js");
  const clock = 5_000_000;
  fs.writeFileSync(`${config.credentialsPath}.pairing-opened`, String(clock - 60_000));
  const sleeps = [];
  try {
    await pairInBackground(config, {
      pair: async () => ({ deviceToken: "gwd_ok" }),
      log: () => {},
      now: () => clock,
      sleepImpl: async (ms) => { sleeps.push(ms); },
    });
    assert.deepEqual(sleeps, [PAIRING_RETRY_MS - 60_000]);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
