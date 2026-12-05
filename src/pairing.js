import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function deviceName() {
  return `${os.hostname()} (${process.platform})`;
}

function readJson(filePath) {
  if (!fs.existsSync(filePath)) {
    return null;
  }

  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  fs.renameSync(temporary, filePath);
}

async function responseJson(response) {
  const text = await response.text();

  if (!text) {
    return null;
  }

  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function ownerPath(config) {
  return config.credentialsPath + ".owner.json";
}

function accountOwner(config, credentials) {
  const memberId = credentials?.memberId;
  const holdfastUrl = String(credentials?.holdfastUrl || "").replace(/\/+$/, "");
  if (typeof memberId !== "string" || !memberId.trim() || !holdfastUrl || holdfastUrl !== config.holdfastUrl) {
    throw new Error("Guildweaver pairing lacks a verified account or matches a different website. Sync blocked to protect local data.");
  }
  return { schemaVersion: 1, memberId, holdfastUrl };
}

function readOwner(config) {
  const file = ownerPath(config);
  if (!fs.existsSync(file)) return null;
  const value = readJson(file);
  if (value?.schemaVersion !== 1 || typeof value.memberId !== "string" || !value.memberId.trim()
      || typeof value.holdfastUrl !== "string" || !value.holdfastUrl) {
    throw new Error("Guildweaver account binding is unreadable. Restore the local account binding before syncing.");
  }
  return value;
}

function verifyOwner(config, credentials) {
  const wanted = accountOwner(config, credentials);
  const file = ownerPath(config);
  const assertMatch = (existing) => {
    if (!existing || existing.memberId !== wanted.memberId || existing.holdfastUrl !== wanted.holdfastUrl) {
      throw new Error("Guildweaver account mismatch. Pair using the original account; local telemetry was not uploaded.");
    }
  };
  const existing = readOwner(config);
  if (existing) { assertMatch(existing); return; }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    fs.writeFileSync(file, JSON.stringify(wanted) + "\n", { mode: 0o600, flag: "wx" });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    assertMatch(readOwner(config));
  }
}

export function readCredentials(credentialsPath) {
  const value = readJson(credentialsPath);

  if (!value?.deviceToken) {
    return null;
  }

  return value;
}

export function clearCredentials(credentialsPath) {
  try {
    fs.rmSync(credentialsPath, { force: true });
  } catch {
    // A missing/unremovable credential will surface naturally on the next run.
  }
}

export function openBrowser(url, spawnImpl = spawn) {
  let child;

  if (process.platform === "win32") {
    child = spawnImpl("cmd.exe", ["/c", "start", "", url], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
  } else if (process.platform === "darwin") {
    child = spawnImpl("open", [url], { detached: true, stdio: "ignore" });
  } else {
    child = spawnImpl("xdg-open", [url], { detached: true, stdio: "ignore" });
  }

  child.unref?.();
}

export async function ensurePaired(
  config,
  {
    fetchImpl = fetch,
    log = console.log,
    openBrowserImpl = openBrowser,
    sleepImpl = sleep,
  } = {},
) {
  const existing = readCredentials(config.credentialsPath);
  const owner = readOwner(config);
  if (owner && owner.holdfastUrl !== config.holdfastUrl) {
    throw new Error("Guildweaver is bound to another website. Sync blocked to protect local data.");
  }
  if (existing?.deviceToken) {
    verifyOwner(config, existing);
    return existing;
  }
  if (!owner && config.statePath && fs.existsSync(config.statePath)) {
    throw new Error("Existing synchronization state has no account binding. Restore the original credentials before pairing; local data has been preserved.");
  }

  const startResponse = await fetchImpl(`${config.holdfastUrl}/api/bridge/pairing/start`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ deviceName: deviceName() }),
  });
  const start = await responseJson(startResponse);

  if (!startResponse.ok || !start?.deviceCode || !start?.verificationUri) {
    throw new Error(
      `Unable to start Guildweaver pairing: ${start?.error || `HTTP ${startResponse.status}`}`,
    );
  }

  log("Guildweaver needs to connect to your account once.");
  log(`Opening ${start.verificationUri}`);
  log(`Pairing code: ${start.userCode}`);

  try {
    openBrowserImpl(start.verificationUri);
  } catch {
    log("Could not open your browser automatically. Open the pairing URL above.");
  }

  const intervalMs = Math.max(1000, Number(start.interval || 2) * 1000);
  const deadline = Date.now() + Math.max(30_000, Number(start.expiresIn || 600) * 1000);

  while (Date.now() < deadline) {
    const response = await fetchImpl(`${config.holdfastUrl}/api/bridge/pairing/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deviceCode: start.deviceCode }),
    });
    const body = await responseJson(response);

    if (response.ok && body?.status === "connected" && body?.deviceToken) {
      const credentials = {
        schemaVersion: 1,
        holdfastUrl: config.holdfastUrl,
        deviceId: body.deviceId,
        deviceToken: body.deviceToken,
        memberId: body.memberId || null,
        deviceName: body.deviceName || deviceName(),
        pairedAt: new Date().toISOString(),
      };

      verifyOwner(config, credentials);
      writeJsonAtomic(config.credentialsPath, credentials);
      log("Guildweaver is connected.");
      return credentials;
    }

    if (response.status === 202 || body?.status === "pending") {
      await sleepImpl(intervalMs);
      continue;
    }

    if (response.status === 410) {
      throw new Error("Guildweaver pairing expired before it was finished.");
    }

    throw new Error(
      `Holdfast pairing failed: ${body?.error || `HTTP ${response.status}`}`,
    );
  }

  throw new Error("Guildweaver pairing timed out before it was finished.");
}

// Background pairing. A login agent restarts a bridge that exits, so a
// pairing that is never finished must not exit: each restart would open
// another browser tab. Instead the bridge stays alive, tells the player once,
// and offers a fresh pairing at most once per retry window. The last time a
// tab was opened is kept on disk so a restart inside the window waits too.
export const PAIRING_RETRY_MS = 30 * 60 * 1000;

function pairingMarkerPath(config) {
  return `${config.credentialsPath}.pairing-opened`;
}

function readPairingOpenedAt(config) {
  try {
    const at = Number(fs.readFileSync(pairingMarkerPath(config), "utf8"));
    return Number.isFinite(at) ? at : 0;
  } catch {
    return 0;
  }
}

function writePairingOpenedAt(config, at) {
  try { fs.writeFileSync(pairingMarkerPath(config), String(at)); } catch {}
}

export async function pairInBackground(
  config,
  {
    pair = ensurePaired,
    announce = async () => {},
    log = console.log,
    sleepImpl = sleep,
    now = Date.now,
    retryMs = PAIRING_RETRY_MS,
    openBrowserImpl = openBrowser,
  } = {},
) {
  let lastMessage = null;
  for (;;) {
    if (!readCredentials(config.credentialsPath)?.deviceToken) {
      const wait = readPairingOpenedAt(config) + retryMs - now();
      if (wait > 0) {
        log(`Waiting ${Math.ceil(wait / 60000)} min before offering a new pairing code.`);
        await sleepImpl(wait);
      }
    }
    try {
      const credentials = await pair(config, {
        log,
        openBrowserImpl: (url) => {
          writePairingOpenedAt(config, now());
          openBrowserImpl(url);
        },
      });
      try { fs.rmSync(pairingMarkerPath(config), { force: true }); } catch {}
      return credentials;
    } catch (error) {
      const message = error?.message || String(error);
      console.error(`Guildweaver Bridge: ${message}`);
      if (message !== lastMessage) {
        lastMessage = message;
        await announce("Finish connecting Guildweaver", "Open the Guildweaver dashboard to connect this computer.");
      }
      log(`Trying again in ${Math.round(retryMs / 60000)} min.`);
      await sleepImpl(retryMs);
    }
  }
}
