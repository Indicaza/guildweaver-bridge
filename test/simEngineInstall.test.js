import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { ENGINE_MANIFEST, engineAsset, engineKey } from "../src/sim/engineManifest.js";
import { engineStatus, installEngine, removeEngine, verifyAndExtractEngine } from "../src/sim/engineInstall.js";
import { parseSimConfig } from "../src/sim/settings.js";
import { makeZip } from "../testSupport/zipWriter.js";

const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const BINARY = Buffer.from("#!/bin/sh\necho fake engine, never executed by these tests\n");

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gw-sim-install-"));
  return { root, settings: parseSimConfig({}, root), cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

function manifestFor(zip) {
  return { ...ENGINE_MANIFEST, downloadRoot: "https://downloads.example.test", assets: { "linux-x64": { name: "wowsimcli_linux_amd64.zip", sha256: sha256(zip) } } };
}

function serve(bytes, seen = []) {
  return async (url, options) => {
    seen.push({ url, options });
    return new Response(bytes, { status: 200, headers: { "content-length": String(bytes.length) } });
  };
}

test("the pinned manifest covers six platforms with SHA-256 hashes and one engine key", () => {
  assert.equal(engineKey(), "wowsims-forever@v1.0.38");
  assert.equal(ENGINE_MANIFEST.apiVersion, 4);
  assert.deepEqual(Object.keys(ENGINE_MANIFEST.assets).sort(), ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-arm64", "win32-x64"]);
  for (const asset of Object.values(ENGINE_MANIFEST.assets)) assert.match(asset.sha256, /^[0-9a-f]{64}$/);
  assert.equal(engineAsset(ENGINE_MANIFEST, "darwin", "arm64").url, "https://github.com/wowsims/forever/releases/download/v1.0.38/wowsimcli_darwin_arm64.zip");
  assert.equal(engineAsset(ENGINE_MANIFEST, "win32", "x64").sha256, "f6fcf6ffc5555aafc3e451a1d079faea96524b8b42e1e18b43447ea21b74cee6");
  assert.throws(() => engineAsset(ENGINE_MANIFEST, "freebsd", "x64"), /No wowsims-forever build/);
});

test("install verifies the archive, extracts only the binary and writes a receipt; remove deletes it", async () => {
  const { settings, cleanup } = sandbox();
  try {
    const zip = makeZip([{ name: "wowsimcli", data: BINARY, mode: 0o100755 }]);
    const manifest = manifestFor(zip);
    const seen = [];
    assert.equal(engineStatus(settings, { manifest, platform: "linux", arch: "x64" }).installed, false);
    const result = await installEngine(settings, { manifest, platform: "linux", arch: "x64", fetchImpl: serve(zip, seen), now: () => new Date("2026-12-11T00:00:00Z") });
    assert.equal(result.status, "installed");
    assert.equal(seen[0].url, "https://downloads.example.test/v1.0.38/wowsimcli_linux_amd64.zip");
    assert.deepEqual(fs.readFileSync(result.binaryPath), BINARY);
    if (process.platform !== "win32") assert.equal(fs.statSync(result.binaryPath).mode & 0o777, 0o755);
    const receipt = JSON.parse(fs.readFileSync(path.join(result.directory, "install.json"), "utf8"));
    assert.equal(receipt.archiveSha256, sha256(zip));
    assert.equal(receipt.binarySha256, sha256(BINARY));
    assert.equal(receipt.version, "v1.0.38");
    assert.deepEqual(fs.readdirSync(result.directory).sort(), ["install.json", "wowsimcli"]);
    assert.deepEqual(fs.readdirSync(path.dirname(result.directory)), ["v1.0.38"], "staging and archive removed");

    const verified = engineStatus(settings, { manifest, platform: "linux", arch: "x64", verify: true });
    assert.equal(verified.installed, true);
    assert.equal(verified.hashOk, true);
    const again = await installEngine(settings, { manifest, platform: "linux", arch: "x64", fetchImpl: () => assert.fail("no download when current") });
    assert.equal(again.status, "current");

    fs.appendFileSync(result.binaryPath, "tampered");
    const tampered = engineStatus(settings, { manifest, platform: "linux", arch: "x64", verify: true });
    assert.equal(tampered.installed, false);
    assert.equal(tampered.hashOk, false);

    assert.equal(removeEngine(settings, { manifest }).removed, true);
    assert.equal(engineStatus(settings, { manifest, platform: "linux", arch: "x64" }).installed, false);
  } finally { cleanup(); }
});

test("a tampered archive is rejected before anything is extracted", async () => {
  const { settings, cleanup } = sandbox();
  try {
    const genuine = makeZip([{ name: "wowsimcli", data: BINARY }]);
    const tampered = makeZip([{ name: "wowsimcli", data: Buffer.concat([BINARY, Buffer.from("evil")]) }]);
    await assert.rejects(
      installEngine(settings, { manifest: manifestFor(genuine), platform: "linux", arch: "x64", fetchImpl: serve(tampered) }),
      (error) => error.code === "engine_hash_mismatch" && /nothing was extracted/.test(error.message),
    );
    const parent = path.join(settings.engineRoot, "wowsims-forever");
    assert.deepEqual(fs.readdirSync(parent), [], "no binary, staging or archive left behind");
  } finally { cleanup(); }
});

test("archives with traversal names, extra layout or a failed download are refused", async () => {
  const { root, settings, cleanup } = sandbox();
  try {
    const destination = path.join(root, "out");
    for (const name of ["../wowsimcli", "/wowsimcli", "bin/../../wowsimcli"]) {
      const zip = makeZip([{ name, data: BINARY }]);
      const zipPath = path.join(root, "hostile.zip");
      fs.writeFileSync(zipPath, zip);
      assert.throws(() => verifyAndExtractEngine(zipPath, destination, { platform: "linux", expectedSha256: sha256(zip) }), /Unsafe or invalid ZIP/);
      assert.equal(fs.existsSync(path.join(root, "wowsimcli")), false);
    }
    const nested = makeZip([{ name: "dist/wowsimcli", data: BINARY }, { name: "README.md", data: "x" }]);
    const nestedPath = path.join(root, "nested.zip");
    fs.writeFileSync(nestedPath, nested);
    assert.throws(() => verifyAndExtractEngine(nestedPath, path.join(root, "out2"), { platform: "linux", expectedSha256: sha256(nested) }), (error) => error.code === "engine_archive_layout");
    const symlink = makeZip([{ name: "wowsimcli", data: "/etc/passwd", method: 0, mode: 0o120777 }]);
    const symlinkPath = path.join(root, "symlink.zip");
    fs.writeFileSync(symlinkPath, symlink);
    assert.throws(() => verifyAndExtractEngine(symlinkPath, path.join(root, "out3"), { platform: "linux", expectedSha256: sha256(symlink) }), /symlink/);

    await assert.rejects(
      installEngine(settings, { manifest: manifestFor(nested), platform: "linux", arch: "x64", fetchImpl: async () => new Response("gone", { status: 404 }) }),
      (error) => error.code === "engine_download_failed",
    );
  } finally { cleanup(); }
});

test("doctor reports the installed engine and its hash without exposing paths", async () => {
  const { root, settings, cleanup } = sandbox();
  try {
    const { diagnose } = await import("../src/doctor.js");
    const config = { addonPath: path.join(root, "addon"), savedVariablesPath: path.join(root, "x.lua"), credentialsPath: path.join(root, "c.json"), lockPath: path.join(root, "lock"), logPath: path.join(root, "log"), holdfastUrl: "https://example.test", dataDirectory: root, sim: settings };
    const options = { runtime: () => null, fetchImpl: async () => new Response("{}") };
    let check = (await diagnose(config, options)).checks.find((c) => c.name === "Simulation engine");
    assert.equal(check.status, "info");
    const zip = makeZip([{ name: process.platform === "win32" ? "wowsimcli.exe" : "wowsimcli", data: BINARY }]);
    const manifest = { ...ENGINE_MANIFEST, assets: { [process.platform + "-" + process.arch]: { name: "x.zip", sha256: sha256(zip) } } };
    await installEngine(settings, { manifest, fetchImpl: serve(zip) });
    // Doctor checks against the real pinned manifest: a receipt for another archive hash is a failure.
    check = (await diagnose(config, options)).checks.find((c) => c.name === "Simulation engine");
    assert.equal(check.status, "fail");
    assert.match(check.detail, /does not match the pinned engine/);
    check = (await diagnose(config, { ...options, simManifest: manifest })).checks.find((c) => c.name === "Simulation engine");
    assert.equal(check.status, "pass");
    assert.match(check.detail, /wowsims-forever v1\.0\.38 installed; binary hash matches/);
    const report = JSON.stringify(await diagnose(config, { ...options, simManifest: manifest }));
    assert.ok(!report.includes(root));
  } finally { cleanup(); }
});
