// In-process fake of the holdfast gw-archive/2 replica API, built from the
// shared protocol (encodeBatch), with controllable failures. Used as an
// injected fetchImpl, so tests need no sockets.
import * as protocol from "../src/archive/protocol.js";

export const BASE_URL = "https://holdfast.test";
export const TOKEN = "gwd_replica_test";

export function makeChain({ dataset = "ah-hourly", market = "us-1234-alliance", source = "official_api", count = 3, recordsPer = 2, startSequence = 1, prevBatchId = null, seqStart = 100, createdAt = "2026-11-28T00:00:00.000Z" } = {}) {
  const batches = [];
  let prev = prevBatchId, seq = seqStart;
  for (let i = 0; i < count; i++) {
    const sequence = startSequence + i;
    const records = [];
    for (let j = 0; j < recordsPer; j++) {
      seq++;
      const row = dataset === "ah-raw"
        ? { rawId: seq, snapshotId: "s" + sequence, marketKey: market, sourceType: source, sourceId: "api", coverage: "full", scopeKey: "all", contributorKey: "c", observedAt: 1771200000 + seq, receivedAt: 1771200001 + seq, part: 1, parts: 1, itemCount: 1, items: [{ itemKey: "i:" + seq, low: 100 + seq }] }
        : { market_key: market, item_key: "i:" + (sequence * 100 + j), source_type: source, hour: 492000 + sequence, samples: 2, min_low: 100 + j, archive_rev: seq, archive_seq: null, archive_mask: 0 };
      records.push(protocol.recordFromRow(dataset, row, dataset === "ah-raw" ? 1 : seq));
    }
    const body = { protocol: protocol.PROTOCOL, schemaVersion: 1, dataset, kind: "delta", partition: { market, source }, sequence, prevBatchId: prev,
      seqFrom: records.length ? seq - recordsPer + 1 : seq, seqTo: seq, createdAt, recordCount: records.length, records };
    const encoded = protocol.encodeBatch(body);
    batches.push({ ...encoded, dataset, partition: { market, source }, sequence, prevBatchId: prev, recordCount: records.length });
    prev = encoded.batchId;
  }
  return batches;
}

const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

function hang(signal) {
  return new Promise((_, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    signal?.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")), { once: true });
  });
}

export function createFakeArchiveServer({ now = () => Date.now(), replicaId = "rep_test_1" } = {}) {
  let leaseCounter = 0;
  const server = {
    replicaId, batches: new Map(), order: [], receipts: new Map(), leases: new Map(), calls: [], heartbeats: [], attestations: [],
    current: new Map(), revoked: false, protocolUnsupported: false, failures: [], hang: new Set(), corrupt: new Map(),
    loseAckResponses: 0, forcedLeases: null, serveWithoutLease: true, malformedManifest: false, pollAfterSeconds: 60,
    add(chain) { for (const batch of chain) { this.batches.set(batch.batchId, batch); this.order.push(batch.batchId); } return chain; },
    fail(route, status, body = {}, headers = {}, times = 1) { this.failures.push({ route, status, body, headers, times }); },
    // A production restart that loses every lease (ids gone); batches and
    // receipts are durable. Acks naming a forgotten lease are still accepted,
    // as holdfast accepts them when the bytes match.
    restart() { this.leases.clear(); this.restarts = (this.restarts ?? 0) + 1; },
    // Called with each ack entry before it is recorded (lifecycle invariants).
    beforeAck: null,
    count(route, method) { return this.calls.filter((call) => call.route === route && (!method || call.method === method)).length; },
    fetch: null,
  };

  const liveLease = (batchId) => [...server.leases.values()].find((lease) => lease.batchId === batchId && Date.parse(lease.expiresAt) > now());
  // `server.attested`: batchId → attested receipt id (the replica holds the
  // batch through a legacy import); listed in the manifest like the website.
  server.attested = new Map();
  const header = (batch) => ({ batchId: batch.batchId, sha256: batch.sha256, recordCount: batch.recordCount, bytes: batch.gzip.length,
    dataset: batch.dataset, partition: batch.partition, sequence: batch.sequence, prevBatchId: batch.prevBatchId,
    seqFrom: batch.body.seqFrom, seqTo: batch.body.seqTo, kind: batch.body.kind, createdAt: batch.body.createdAt });

  server.fetch = async (url, init = {}) => {
    const parsed = new URL(url);
    const prefix = "/api/bridge/archive/v2/";
    if (parsed.origin !== BASE_URL || !parsed.pathname.startsWith(prefix)) return json({ error: "not_found" }, 404);
    const route = parsed.pathname.slice(prefix.length).split("/")[0];
    const method = init.method || "GET";
    server.calls.push({ route, method, url });
    if (init.headers?.Authorization !== "Bearer " + TOKEN) return json({ error: "invalid_device_token" }, 401);
    if (server.hang.has(route)) return hang(init.signal);
    const failure = server.failures.find((entry) => entry.route === route && entry.times > 0);
    if (failure) {
      failure.times--;
      if (failure.status === "network") throw new TypeError("fetch failed");
      if (failure.status === "timeout") throw new DOMException("The operation timed out.", "TimeoutError");
      return json(failure.body, failure.status, failure.headers);
    }
    if (server.revoked) return json({ error: "replica_revoked" }, 403);
    if (server.protocolUnsupported) return json({ error: "protocol_unsupported" }, 426);
    const body = init.body ? JSON.parse(init.body) : null;

    if (route === "heartbeat" && method === "POST") {
      server.heartbeats.push(body);
      return json({ replicaId: server.replicaId, serverTime: new Date(now()).toISOString(), pollAfterSeconds: server.pollAfterSeconds, leaseSeconds: 600 });
    }
    if (route === "leases" && method === "POST") {
      if (!Number.isInteger(body?.max) || body.max < 1 || body.max > protocol.LIMITS.maxLeasesPerRequest) return json({ error: "invalid_request" }, 400);
      let chosen;
      if (server.forcedLeases) { chosen = server.forcedLeases.slice(0, body.max); server.forcedLeases = null; }
      else chosen = server.order.filter((id) => !server.receipts.has(id) && !server.attested.has(id) && !liveLease(id)).slice(0, body.max);
      const leases = chosen.map((id) => {
        const lease = { leaseId: "lease_" + ++leaseCounter, ...header(server.batches.get(id)), expiresAt: new Date(now() + 600_000).toISOString() };
        server.leases.set(lease.leaseId, lease);
        return lease;
      });
      return json({ leases, pollAfterSeconds: server.pollAfterSeconds });
    }
    if (route === "batches" && method === "GET") {
      const batchId = decodeURIComponent(parsed.pathname.slice(prefix.length + "batches/".length));
      const batch = server.batches.get(batchId);
      if (!batch) return json({ error: "batch_unknown" }, 404);
      if (!server.serveWithoutLease && !liveLease(batchId) && !server.receipts.has(batchId)) return json({ error: "lease_not_held" }, 409);
      let bytes = batch.gzip;
      const mode = server.corrupt.get(batchId);
      if (mode === "truncate") bytes = bytes.subarray(0, Math.floor(bytes.length / 2));
      if (mode === "flip") { bytes = Buffer.from(bytes); bytes[Math.floor(bytes.length / 2)] ^= 0xff; }
      if (mode === "wrong") bytes = [...server.batches.values()].find((other) => other.batchId !== batchId).gzip;
      if (mode === "oversize") {
        let sent = 0;
        const stream = new ReadableStream({ pull(controller) {
          if (sent > protocol.LIMITS.maxBatchCompressedBytes * 2) return controller.close();
          sent += 65536;
          controller.enqueue(new Uint8Array(65536));
        } });
        return new Response(stream, { headers: { "Content-Type": "application/gzip" } });
      }
      if (mode === "drop") {
        let sent = false;
        const stream = new ReadableStream({ pull(controller) {
          if (sent) return controller.error(new Error("socket hang up"));
          sent = true;
          controller.enqueue(new Uint8Array(bytes.subarray(0, 10)));
        } });
        return new Response(stream, { headers: { "Content-Type": "application/gzip" } });
      }
      if (mode === "stall") {
        let sent = false;
        const signal = init.signal;
        const stream = new ReadableStream({ pull(controller) {
          if (!sent) { sent = true; controller.enqueue(new Uint8Array(bytes.subarray(0, 10))); return undefined; }
          return hang(signal).catch((error) => controller.error(error));
        } });
        return new Response(stream, { headers: { "Content-Type": "application/gzip" } });
      }
      return new Response(bytes, { headers: { "Content-Type": "application/gzip", "X-Archive-Batch-Id": batchId, "X-Archive-Sha256": batch.sha256 } });
    }
    if (route === "acks" && method === "POST") {
      if (!Array.isArray(body?.acks) || body.acks.length > protocol.LIMITS.maxAcksPerRequest) return json({ error: "invalid_request" }, 400);
      const receipts = [], rejected = [];
      for (const ack of body.acks) {
        server.beforeAck?.(ack);
        const batch = server.batches.get(ack.batchId);
        if (!batch) { rejected.push({ batchId: ack.batchId, error: "batch_unknown" }); continue; }
        if (ack.sha256 !== batch.sha256 || ack.recordCount !== batch.recordCount) { rejected.push({ batchId: ack.batchId, error: "checksum_mismatch" }); continue; }
        if (server.receipts.has(ack.batchId)) { receipts.push({ batchId: ack.batchId, receiptId: server.receipts.get(ack.batchId), status: "duplicate" }); continue; }
        const receiptId = "rcpt_" + ack.batchId.slice(3, 15);
        server.receipts.set(ack.batchId, receiptId);
        if (ack.leaseId) server.leases.delete(ack.leaseId);
        receipts.push({ batchId: ack.batchId, receiptId, status: "recorded" });
      }
      if (server.loseAckResponses > 0) { server.loseAckResponses--; throw new TypeError("fetch failed"); }
      return json({ receipts, rejected });
    }
    if (route === "attestations" && method === "POST") {
      if (!Array.isArray(body?.records) || body.records.length > protocol.LIMITS.maxAttestationRecords) return json({ error: "invalid_request" }, 400);
      server.attestations.push(body);
      const dataset = protocol.LEGACY_DATASETS[body.legacyDataset];
      let matched = 0, mismatched = 0, unknown = 0;
      const matchedRecords = [];
      for (const record of body.records) {
        const key = dataset + "|" + body.partition.source + "|" + body.partition.market + "|" + record.key;
        if (!server.current.has(key)) unknown++;
        else if (server.current.get(key) === record.dataSha256) { matched++; matchedRecords.push({ key: record.key, revision: 1 }); }
        else mismatched++;
      }
      const receiptId = protocol.attestationReceiptId({ replicaId: server.replicaId, dataset, partition: body.partition, records: matchedRecords });
      return json({ receiptId, matched, mismatched, unknown });
    }
    if (route === "manifest" && method === "GET") {
      if (server.malformedManifest) return json({ batches: [{ batchId: "nope" }], next: null });
      const q = parsed.searchParams;
      const after = Number(q.get("afterSequence"));
      const batches = server.order.map((id) => server.batches.get(id))
        .filter((batch) => batch.dataset === q.get("dataset") && batch.partition.market === q.get("market") && batch.partition.source === q.get("source") && batch.sequence > after)
        .sort((a, b) => a.sequence - b.sequence).slice(0, 500).map((batch) => ({ ...header(batch),
          receipt: server.attested.has(batch.batchId) ? { kind: "attested", receiptId: server.attested.get(batch.batchId) }
            : server.receipts.has(batch.batchId) ? { kind: "ack", receiptId: server.receipts.get(batch.batchId) } : null }));
      return json({ batches, next: null });
    }
    if (route === "status" && method === "GET") {
      const outstanding = server.order.filter((id) => !server.receipts.has(id));
      return json({ replicaId: server.replicaId, permission: "granted", outstandingBatches: outstanding.length,
        outstandingBytes: outstanding.reduce((sum, id) => sum + server.batches.get(id).gzip.length, 0) });
    }
    return json({ error: "not_found" }, 404);
  };
  return server;
}
