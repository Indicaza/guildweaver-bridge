// gw-archive/2 shared contract. The same assertions run in holdfast
// (backend/test/archiveProtocol.test.js) against the same bytes.
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import * as protocol from "../src/archive/protocol.js";

const fixture = (name) => fs.readFileSync(new URL("./fixtures/archive/" + name, import.meta.url));
const expected = JSON.parse(fixture("expected.json"));

test("protocol.js is the frozen shared contract", () => {
  const digest = createHash("sha256").update(fs.readFileSync(new URL("../src/archive/protocol.js", import.meta.url))).digest("hex");
  assert.equal(digest, fixture("protocol.sha256").toString("utf8").trim(), "protocol.js changed: update both repositories in a contract PR");
});

test("canonical JSON sorts keys recursively and rejects non-finite numbers", () => {
  assert.equal(protocol.canonicalJson({ b: 1, a: { d: [3, { y: 1, x: 2 }], c: null }, u: undefined }), '{"a":{"c":null,"d":[3,{"x":2,"y":1}]},"b":1}');
  assert.throws(() => protocol.canonicalJson({ a: NaN }), TypeError);
  assert.throws(() => protocol.canonicalJson({ a: Infinity }), TypeError);
});

test("fixture batches decode, verify and chain", () => {
  const [first, second, raw] = expected.batches.map((entry) => protocol.decodeBatch(fixture(entry.file), entry));
  assert.equal(first.records.length, 2);
  protocol.assertContinuity(null, first);
  protocol.assertContinuity(first, second);
  protocol.assertContinuity(null, raw);
  assert.throws(() => protocol.assertContinuity(null, second), { code: "sequence_gap" });
  assert.throws(() => protocol.assertContinuity(second, first), { code: "sequence_gap" });
  assert.throws(() => protocol.assertContinuity(first, raw), { code: "sequence_gap" });
  // The late observation is a new revision of the same record identity.
  assert.equal(second.records[0].key, first.records[0].key);
  assert.ok(second.records[0].revision > first.records[0].revision);
});

test("batch identity is content-derived and deterministic", () => {
  const decoded = protocol.decodeBatch(fixture(expected.batches[0].file));
  const { batchId, sha256, ...body } = decoded;
  const shuffled = Object.fromEntries(Object.entries(body).reverse());
  assert.equal(protocol.sealBatch(shuffled).batchId, batchId);
  assert.equal(protocol.sealBatch(shuffled).sha256, sha256);
  assert.notEqual(protocol.sealBatch({ ...body, createdAt: "2026-11-28T00:00:01.000Z" }).batchId, batchId);
});

test("corrupt, truncated, tampered, oversized and malformed batches are rejected", () => {
  assert.throws(() => protocol.decodeBatch(fixture("truncated.json.gz")), { code: "checksum_mismatch" });
  assert.throws(() => protocol.decodeBatch(gzipSync(fixture("tampered-record.json"))), { code: "checksum_mismatch" });
  assert.throws(() => protocol.decodeBatch(Buffer.alloc(0)), { code: "invalid_request" });
  assert.throws(() => protocol.decodeBatch(Buffer.from("not gzip")), { code: "checksum_mismatch" });
  // Decompression bomb: tiny gzip, huge output.
  assert.throws(() => protocol.decodeBatch(gzipSync(Buffer.alloc(protocol.LIMITS.maxBatchUncompressedBytes + 1, 32))), { code: "checksum_mismatch" });
  assert.throws(() => protocol.decodeBatch(gzipSync('{"protocol":"gw-archive/9"}')), { code: "protocol_unsupported" });
  assert.throws(() => protocol.decodeBatch(gzipSync("[]")), { code: "invalid_request" });
  const good = protocol.decodeBatch(fixture(expected.batches[0].file));
  assert.throws(() => protocol.decodeBatch(fixture(expected.batches[0].file), { recordCount: 3 }), { code: "count_mismatch" });
  assert.throws(() => protocol.decodeBatch(fixture(expected.batches[0].file), { sha256: "0".repeat(64) }), { code: "checksum_mismatch" });
  const { batchId, sha256, ...body } = good;
  const dup = { ...body, records: [body.records[0], body.records[0]], recordCount: 2 };
  assert.throws(() => protocol.decodeBatch(protocol.encodeBatch(dup).gzip), { code: "invalid_request" });
  const immutable = protocol.encodeBatch({ ...body, dataset: "ah-raw", records: [{ ...body.records[0], revision: 2, recordSha256: protocol.recordSha256({ ...body.records[0], revision: 2 }) }], recordCount: 1 });
  assert.throws(() => protocol.decodeBatch(immutable.gzip), { code: "invalid_request" });
});

test("legacy v1 rows hash comparably to the same unchanged production row", () => {
  const { legacy } = expected;
  assert.equal(protocol.LEGACY_DATASETS[legacy.dataset], legacy.v2Dataset);
  assert.equal(protocol.dataSha256(protocol.recordData(legacy.row)), legacy.dataSha256);
  const productionRow = { ...legacy.row, archive_rev: 40, archive_seq: null, archive_mask: 3 };
  const record = protocol.recordFromRow(legacy.v2Dataset, productionRow, 40);
  assert.equal(record.key, legacy.key);
  assert.equal(protocol.dataSha256(record.data), legacy.dataSha256);
  const a = protocol.attestationReceiptId({ replicaId: "r1", dataset: "ah-hourly", partition: { market: "m", source: "official_api" }, records: [{ key: "b", revision: 2 }, { key: "a", revision: 1 }] });
  const b = protocol.attestationReceiptId({ replicaId: "r1", dataset: "ah-hourly", partition: { market: "m", source: "official_api" }, records: [{ key: "a", revision: 1 }, { key: "b", revision: 2 }] });
  assert.equal(a, b);
  assert.match(a, /^a2_[a-f0-9]{40}$/);
});

test("every protocol error code maps to an HTTP status", () => {
  for (const [code, status] of Object.entries(protocol.ERRORS)) {
    assert.equal(protocol.protocolError(code, "x").status, status);
  }
});
