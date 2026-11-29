import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fixtureSyncOnce as syncOnce } from "../testSupport/telemetryReceipt.js";

// How the bridge treats the website's "AH ingestion paused" answers.
const envelope = JSON.parse(fs.readFileSync(new URL('../fixtures/telemetry/auction_scan.v1.json', import.meta.url), 'utf8'));
const streamKey = `auction_scan:character-rook:${envelope.payload.scanId}`;
function lua(value) {
  if (value == null) return 'nil';
  if (Array.isArray(value)) return `{${value.map(lua).join(',')}}`;
  if (typeof value === 'object') return `{${Object.entries(value).map(([key, entry]) => `[${JSON.stringify(key)}]=${lua(entry)}`).join(',')}}`;
  return JSON.stringify(value);
}
function setup(label) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `gw pause ${label} `));
  const savedVariablesPath = path.join(directory, 'SavedVariables', 'Guildweaver.lua');
  fs.mkdirSync(path.dirname(savedVariablesPath), { recursive: true });
  fs.writeFileSync(savedVariablesPath, `GuildweaverDB = ${lua({ gameRelease: 'forever-live', schemaVersion: 4, sync: { outbound: { telemetry: {
    [streamKey]: { kind: 'event', revision: 1, fingerprint: 'fp1', envelope } } } } })}`);
  return { directory, config: { holdfastUrl: 'https://holdfast.example', telemetryEndpoint: `https://collector.example/telemetry/${label}`,
    deviceToken: 'test-device', savedVariablesPath, wowRoot: null, questSyncIntervalMs: Number.MAX_SAFE_INTEGER, statePath: path.join(directory, 'state.json') } };
}
for (const [status, label] of [[503, 'deferral'], [423, 'held']]) {
  test(`paused answer ${status}: parses and requests across five polls`, async () => {
    const { directory, config } = setup(label);
    let requests = 0;
    const fetchImpl = async () => { requests += 1; return new Response(JSON.stringify({ error: 'auction_ingestion_paused' }), { status, headers: { 'Retry-After': '900' } }); };
    try {
      const results = [];
      for (let poll = 0; poll < 5; poll += 1) results.push(await syncOnce(config, { fetchImpl, log: () => {} }));
      const reparsed = results.slice(1).filter((result) => result.unchangedFiles === 0).length;
      console.log(JSON.stringify({ status, requests, reparsedOfLaterPolls: reparsed, unchanged: results.map((r) => r.unchangedFiles) }));
      if (status === 503) assert.equal(reparsed, 4, '503: the save is re-parsed every poll while the scan is queued');
      else {
        assert.equal(reparsed, 0, '423: the file settles; no re-parse until it changes');
        assert.equal(requests, 1, '423: held, not re-sent every poll');
        const reconcile = await syncOnce(config, { fetchImpl, log: () => {}, reconcileState: true });
        assert.equal(requests, 2, 'retried on the reconcile pass');
        assert.equal(reconcile.telemetryRejected, 1);
      }
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  });
}
