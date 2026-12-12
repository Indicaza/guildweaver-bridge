// Explicit, opt-in install of the pinned simulation engine (`gw sim install`).
//
// The archive is downloaded into a private staging directory, its SHA-256 is
// checked against src/sim/engineManifest.js BEFORE anything is extracted, then
// the single binary is extracted with the bounded ZIP reader from
// src/archive/zip.js (path traversal, symlinks, lying sizes and oversized
// entries are refused), made executable, hashed again for the install receipt
// and renamed into place. Nothing in the archive is ever executed here.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { extractZip, ZIP_LIMITS } from "../archive/zip.js";
import { downloadUpdate } from "../updateDownload.js";
import { ENGINE_MANIFEST, engineAsset, engineBinaryName } from "./engineManifest.js";

const RECEIPT = "install.json";
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;

export class EngineInstallError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

export function sha256File(file) {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(file, "r");
  try {
    const buffer = Buffer.alloc(1024 * 1024);
    let read;
    while ((read = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, read));
  } finally { fs.closeSync(fd); }
  return hash.digest("hex");
}

export function engineDirectory(settings, manifest = ENGINE_MANIFEST) {
  return path.join(settings.engineRoot, manifest.id, manifest.version);
}

function readReceipt(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}

// Cheap check (no hashing) unless `verify`: receipt present for the pinned
// version and archive hash, binary present. `verify` re-hashes the binary.
export function engineStatus(settings, { manifest = ENGINE_MANIFEST, platform = process.platform, arch = process.arch, verify = false } = {}) {
  const directory = engineDirectory(settings, manifest);
  const binaryPath = path.join(directory, engineBinaryName(manifest, platform));
  const base = { id: manifest.id, version: manifest.version, apiVersion: manifest.apiVersion, directory, binaryPath, installed: false };
  let asset;
  try { asset = engineAsset(manifest, platform, arch); } catch (error) { return { ...base, problem: error.message }; }
  const receipt = readReceipt(path.join(directory, RECEIPT));
  if (!receipt) return { ...base, problem: fs.existsSync(directory) ? "install receipt missing" : "not installed" };
  if (receipt.id !== manifest.id || receipt.version !== manifest.version || receipt.archiveSha256 !== asset.sha256) {
    return { ...base, receipt, problem: "install receipt does not match the pinned engine" };
  }
  let stat;
  try { stat = fs.statSync(binaryPath); } catch { return { ...base, receipt, problem: "engine binary missing" }; }
  if (!stat.isFile()) return { ...base, receipt, problem: "engine binary missing" };
  if (!verify) return { ...base, receipt, installed: true };
  const binarySha256 = sha256File(binaryPath);
  const hashOk = binarySha256 === receipt.binarySha256;
  return { ...base, receipt, installed: hashOk, hashOk, problem: hashOk ? undefined : "engine binary changed since install" };
}

function cleanupStaging(parent) {
  try {
    for (const name of fs.readdirSync(parent)) {
      if (name.startsWith(".staging-")) fs.rmSync(path.join(parent, name), { recursive: true, force: true });
    }
  } catch {}
}

// Verifies the archive's hash, then extracts exactly one entry, the binary.
// Exported for tests (tampered and hostile archives).
export function verifyAndExtractEngine(archivePath, destination, { manifest = ENGINE_MANIFEST, platform = process.platform, expectedSha256 }) {
  const size = fs.statSync(archivePath).size;
  if (size > manifest.maxArchiveBytes) throw new EngineInstallError("engine_too_large", "Engine archive exceeds " + manifest.maxArchiveBytes + " bytes");
  const archiveSha256 = sha256File(archivePath);
  if (archiveSha256 !== expectedSha256) {
    throw new EngineInstallError("engine_hash_mismatch", "Engine archive SHA-256 " + archiveSha256 + " does not match the pinned " + expectedSha256 + "; nothing was extracted");
  }
  const binaryName = engineBinaryName(manifest, platform);
  const limits = { ...ZIP_LIMITS, maxEntries: 16, maxEntryBytes: manifest.maxBinaryBytes, maxTotalBytes: manifest.maxBinaryBytes, maxRatio: 50 };
  const { extracted } = extractZip(archivePath, destination, {
    limits,
    select: (name) => (name.split("/").pop() === binaryName && !name.includes("/") ? binaryName : null),
  });
  if (extracted.length !== 1) throw new EngineInstallError("engine_archive_layout", "Engine archive does not contain " + binaryName + " at its root");
  const binaryPath = path.join(destination, binaryName);
  fs.chmodSync(binaryPath, 0o755);
  return { archiveSha256, archiveBytes: size, binaryPath, binarySha256: sha256File(binaryPath) };
}

export async function installEngine(settings, {
  fetchImpl = fetch, manifest = ENGINE_MANIFEST, platform = process.platform, arch = process.arch,
  progress = () => {}, now = () => new Date(), force = false,
} = {}) {
  const asset = engineAsset(manifest, platform, arch);
  const current = engineStatus(settings, { manifest, platform, arch, verify: true });
  if (current.installed && !force) return { status: "current", ...current };

  const parent = path.join(settings.engineRoot, manifest.id);
  fs.mkdirSync(parent, { recursive: true });
  cleanupStaging(parent);
  const staging = fs.mkdtempSync(path.join(parent, ".staging-"));
  try {
    progress({ stage: "requesting", url: asset.url });
    const response = await fetchImpl(asset.url, { redirect: "follow", signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
    if (!response.ok) {
      try { await response.body?.cancel(); } catch {}
      throw new EngineInstallError("engine_download_failed", "Engine download failed: HTTP " + response.status);
    }
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > manifest.maxArchiveBytes) {
      try { await response.body?.cancel(); } catch {}
      throw new EngineInstallError("engine_too_large", "Engine archive exceeds " + manifest.maxArchiveBytes + " bytes");
    }
    const archivePath = path.join(staging, asset.name);
    await downloadUpdate(response, archivePath, progress);
    progress({ stage: "verifying" });
    const versionStaging = path.join(staging, manifest.version);
    const extracted = verifyAndExtractEngine(archivePath, versionStaging, { manifest, platform, expectedSha256: asset.sha256 });
    fs.rmSync(archivePath, { force: true });
    const receipt = {
      schema: "gw.engine.install/1",
      id: manifest.id,
      version: manifest.version,
      apiVersion: manifest.apiVersion,
      platform: platform + "-" + arch,
      asset: asset.name,
      source: asset.url,
      archiveSha256: extracted.archiveSha256,
      archiveBytes: extracted.archiveBytes,
      binary: engineBinaryName(manifest, platform),
      binarySha256: extracted.binarySha256,
      installedAt: now().toISOString(),
      license: manifest.license,
      attribution: manifest.attribution,
    };
    fs.writeFileSync(path.join(versionStaging, RECEIPT), JSON.stringify(receipt, null, 2) + "\n", { mode: 0o644 });
    const target = engineDirectory(settings, manifest);
    fs.rmSync(target, { recursive: true, force: true });
    fs.renameSync(versionStaging, target);
    progress({ stage: "installed" });
    return { status: "installed", ...engineStatus(settings, { manifest, platform, arch }) };
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

export function removeEngine(settings, { manifest = ENGINE_MANIFEST } = {}) {
  const directory = path.join(settings.engineRoot, manifest.id);
  const existed = fs.existsSync(directory);
  fs.rmSync(directory, { recursive: true, force: true });
  return { removed: existed, directory };
}
