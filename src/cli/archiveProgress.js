import { gold, green, muted, warn } from "./output.js";

function size(bytes = 0) {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KiB";
  return (bytes / (1024 * 1024)).toFixed(1) + " MiB";
}

export function createArchiveProgress({ stream = process.stderr, json = false } = {}) {
  let last = "", live = false;
  const clear = () => { if (live) { stream.write("\r\x1b[2K"); live = false; } };
  const show = (event) => {
    if (json) return;
    let line;
    const page = event.page ? "page " + event.page + " · " : "";
    const counts = (event.pages ?? 0) + " pages · " + (event.rows ?? 0).toLocaleString("en-US") + " rows · " + size(event.bytes);
    if (event.stage === "dataset") line = gold("◆") + " " + event.index + "/" + event.total + " · " + event.market + " · " + event.dataset;
    else if (event.stage === "queued") line = gold("◆") + " " + page + "Queued · position " + event.position;
    else if (event.stage === "running") line = gold("◆") + " " + page + "Reading archive page";
    else if (event.stage === "retry") line = warn("↻") + " " + page + (event.busy ? "Server busy" : "Connection retry") + " · next attempt in " + Math.ceil(event.delayMs / 1000) + "s";
    else if (event.stage === "expired") line = warn("↻") + " " + page + "Queue ticket expired; requesting a new one";
    else if (event.stage === "received") line = gold("◆") + " " + page + "Downloaded · checking SHA-256";
    else if (event.stage === "verified") line = green("✓") + " " + page + "Checksum verified · saving";
    else if (event.stage === "resume") line = muted("↳") + " Verified existing archive · " + counts;
    else if (event.stage === "saved") line = green("✓") + " Saved · " + counts;
    else if (event.stage === "complete") line = green("✓") + " Export complete · " + counts;
    else if (event.stage === "paused") line = warn("◆") + " Export paused · rerun to resume · " + counts;
    // gw-archive/2 replica sync and legacy import.
    else if (event.stage === "replica") line = gold("◆") + " Replica " + event.replicaId + " · checking leases";
    else if (event.stage === "download") line = gold("◆") + " Downloading batch " + event.sequence + " · " + event.batchId.slice(0, 15);
    else if (event.stage === "stored") line = green("✓") + " Verified and stored · " + event.dataset + " · " + event.market + " #" + event.sequence + " · " + (event.records ?? 0).toLocaleString("en-US") + " records · " + size(event.bytes);
    else if (event.stage === "duplicate") line = muted("↳") + " Already stored · " + event.batchId.slice(0, 15) + " · re-acknowledging";
    else if (event.stage === "gap") line = warn("↻") + " Filling sequence gap " + event.from + "–" + event.to;
    else if (event.stage === "acked") line = green("✓") + " Acknowledged " + event.count + (event.pending ? " · " + event.pending + " pending" : "");
    else if (event.stage === "skipped") line = warn("!") + " Skipped " + event.batchId.slice(0, 15) + " · " + event.message;
    else if (event.stage === "disk" || event.stage === "sync-error") line = warn("!") + " " + event.message;
    else if (event.stage === "synced") line = green("✓") + " Archive sync pass complete · " + (event.downloaded ?? 0) + " downloaded · " + (event.acked ?? 0) + " acknowledged" + (event.more ? " · more available" : "");
    else if (event.stage === "sync-incomplete") line = warn("◆") + " Archive sync pass ended early · see gw archive status";
    else if (event.stage === "import-copy") line = gold("◆") + " Copying legacy archive · " + event.source;
    else if (event.stage === "import-verified") line = green("✓") + " Legacy archive verified · " + (event.rows ?? 0).toLocaleString("en-US") + " rows · " + event.importId;
    else if (event.stage === "attest") line = gold("◆") + " Attesting " + event.records + " records · " + event.market + " · " + event.dataset;
    else return;
    if (line === last) return;
    last = line;
    const durable = ["dataset", "resume", "complete", "paused", "stored", "gap", "skipped", "disk", "sync-error", "synced", "sync-incomplete", "import-verified"].includes(event.stage) || (event.stage === "saved" && (event.pages === 1 || event.pages % 10 === 0));
    if (stream.isTTY) {
      clear();
      stream.write(line + (durable ? "\n" : ""));
      live = !durable;
    } else if (durable || ["retry", "queued", "running", "expired"].includes(event.stage)) stream.write(line + "\n");
  };
  return { show, finish() { if (live) { stream.write("\n"); live = false; } } };
}
