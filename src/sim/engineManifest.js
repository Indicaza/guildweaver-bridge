// The one simulation engine release this bridge trusts. To move to a newer
// wowsims/forever release, bump `version`, every `sha256` (from the release's
// checksums.txt, cross-checked against the GitHub asset metadata), `apiVersion`
// (ProtoVersion.current_version_number in proto/common.proto at that tag) and
// regenerate src/sim/data/ from the same tag. Nothing else pins a version.
//
// The bridge never calls `wowsimcli update`: the binary on disk is exactly the
// archive whose hash is listed here.

export const ENGINE_ID = "wowsims-forever";

export const ENGINE_MANIFEST = Object.freeze({
  id: ENGINE_ID,
  version: "v1.0.38",
  // proto/common.proto ProtoVersion (current_version_number) at v1.0.38.
  apiVersion: 4,
  source: "https://github.com/wowsims/forever",
  license: "MIT",
  attribution: "Simulation by wowsims — https://github.com/wowsims/forever",
  downloadRoot: "https://github.com/wowsims/forever/releases/download",
  // The zip holds a single file named like this (goreleaser `files: [none*]`).
  binaryBaseName: "wowsimcli",
  // Archive bytes are refused above this before hashing.
  maxArchiveBytes: 200 * 1024 * 1024,
  maxBinaryBytes: 400 * 1024 * 1024,
  assets: Object.freeze({
    "darwin-x64": Object.freeze({ name: "wowsimcli_darwin_amd64.zip", sha256: "465b0327b09c8d92f9566701eaddfa4eae5b37b4400f3cf2f15b35967d744945" }),
    "darwin-arm64": Object.freeze({ name: "wowsimcli_darwin_arm64.zip", sha256: "57b6626be7e6b132c0c6d5c1846596d5b39598c89d304aa070d43f3a5e18855e" }),
    "linux-x64": Object.freeze({ name: "wowsimcli_linux_amd64.zip", sha256: "3618a6abb6e8010ff5111c86d7b44ed71eb525b3b045715d5db9da9e23891eb7" }),
    "linux-arm64": Object.freeze({ name: "wowsimcli_linux_arm64.zip", sha256: "5fa64b43d7b28eb9b7cd40bf63e6cc21cad0cfedc5815c6391fa61b49a7f8b1a" }),
    "win32-x64": Object.freeze({ name: "wowsimcli_windows_amd64.zip", sha256: "f6fcf6ffc5555aafc3e451a1d079faea96524b8b42e1e18b43447ea21b74cee6" }),
    "win32-arm64": Object.freeze({ name: "wowsimcli_windows_arm64.zip", sha256: "13ed0153a296a4368318479d02299fe88b998f4bc95fc688e44674dd0add8a76" }),
  }),
});

// "wowsims-forever@v1.0.38": what the job queue matches on.
export function engineKey(manifest = ENGINE_MANIFEST) {
  return manifest.id + "@" + manifest.version;
}

export function engineAsset(manifest = ENGINE_MANIFEST, platform = process.platform, arch = process.arch) {
  const asset = manifest.assets[platform + "-" + arch];
  if (!asset) throw new Error("No " + manifest.id + " build for " + platform + "-" + arch);
  return { ...asset, url: manifest.downloadRoot + "/" + manifest.version + "/" + asset.name };
}

export function engineBinaryName(manifest = ENGINE_MANIFEST, platform = process.platform) {
  return manifest.binaryBaseName + (platform === "win32" ? ".exe" : "");
}
