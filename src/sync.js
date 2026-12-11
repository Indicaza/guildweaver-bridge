import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { writeBridgeInbox, writeTelemetryAcks } from "./bridgeInbox.js";
import { findSavedVariablesFiles } from "./discovery.js";
import { emptyLootState, readLootState, syncLoot } from "./lootSync.js";
import { normalizeDomains, includesEvent } from "./domains.js";
import { releaseIssue } from "./releaseValidation.js";
import { httpErrorDetail } from "./httpErrors.js";
import {
  assertSupportedSavedVariablesSchema,
  outboundTelemetry,
  parseSavedVariables,
} from "./savedVariables.js";
import {
  normalizeTelemetryRecord,
  telemetryIdempotencyKey,
  telemetryTransportBody,
} from "./telemetry.js";

export const GAME_RELEASE = "forever-live";

function emptyState() {
  return {
    gameRelease: GAME_RELEASE,
    sentTelemetryRevisions: {},
    sentTelemetryFingerprints: {},
    rejectedTelemetry: {},
    questActions: {},
    lastQuestSyncAt: 0,
    telemetryAckDigest: "",
    loot: emptyLootState(),
  };
}

// syncOnce runs every pollIntervalMs (1s by default), and parsing a large
// SavedVariables file costs hundreds of milliseconds. A file whose mtime and
// size match the last fully settled pass has nothing new to send, so it is
// skipped until it changes or a reconcile is due. Entries remember the quest
// action ids the file carried so skipping it does not prune their state.
const settledFiles = new Map();

const fileWarnings = new Map();
const FILE_WARNING_INTERVAL_MS = 60_000;
const MAX_FILE_WARNINGS = 128;
const MAX_PAUSED_ENDPOINTS = 128;
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_UPLOAD_ATTEMPTS = 32;
const UPLOAD_BUDGET_MS = 10_000;
const MAX_CONSECUTIVE_UPLOAD_FAILURES = 3;
const UPLOAD_STOPPING_ERRORS = new Set(["TimeoutError", "AbortError", "BridgeBackpressureError"]);
const MAX_REJECTION_DETAIL_LENGTH = 500;
const QUEST_ACTION_BATCH_SIZE = 100;
const AUCTION_PAUSE_MS = 300_000;
const auctionPausedUntil = new Map();

function logFileWarning(key, message, timestamp, log) {
  const previousWarning = fileWarnings.get(key);
  const wasJustLogged =
    previousWarning?.message === message &&
    timestamp >= previousWarning.timestamp &&
    timestamp - previousWarning.timestamp < FILE_WARNING_INTERVAL_MS;
  if (wasJustLogged) return;

  if (!fileWarnings.has(key) && fileWarnings.size >= MAX_FILE_WARNINGS) {
    fileWarnings.delete(fileWarnings.keys().next().value);
  }
  fileWarnings.set(key, { message, timestamp });
  log(message);
}

function fileSignature(stat) {
  return `${stat.mtimeMs}:${stat.size}`;
}

// 4xx means the server will refuse this exact content again. 401 is a device
// credential problem, 408 and 429 are retry-later signals; everything else
// waits for the addon to produce different content.
export function isPermanentRejection(status) {
  return status >= 400 && status < 500 && ![401, 408, 429].includes(status);
}

// Storage-controller pauses, by the event type each pauses. A combat pause
// (HTTP 423, Retry-After) is retried later and never parked as a rejection;
// a 423 auction pause keeps its existing hold-until-reconcile behaviour.
export const INGESTION_PAUSES = Object.freeze({
  auction_ingestion_paused: "auction_scan",
  combat_ingestion_paused: "combat_encounter_batch",
});

export function isIngestionPause(error, eventType) {
  return error instanceof TelemetryRejectedError && INGESTION_PAUSES[error.detail] === eventType;
}

export class TelemetryRejectedError extends Error {
  constructor(status, detail, retryAfterSeconds = null) {
    super(`Telemetry ingestion rejected record: ${detail}`);
    this.status = status;
    this.detail = detail;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

// Reconcile exists to repair website state for live character data. Catalog
// streams (item, game item and talent tree definitions) and streams without a
// character are resent whenever their fingerprint changes anyway, so
// replaying hundreds of them every interval only adds load.
function shouldReplayOnReconcile(record) {
  return (
    record.kind === "state" &&
    Boolean(record.envelope.characterId) &&
    !record.envelope.eventType.endsWith("_definition")
  );
}

// A revision at or below the last one sent normally means "already sent".
// When its content differs from what was sent, the addon's counter was reset
// (SavedVariables wiped, or a pruned stream recreated at revision 1). Skipping
// it would freeze a state stream on the website until the counter caught up
// again, and would lose an event.
function hasRevisionReset(fingerprint, sentFingerprint) {
  return Boolean(fingerprint && sentFingerprint && fingerprint !== sentFingerprint);
}

function isAuctionScan(record) {
  return record.envelope.eventType === "auction_scan";
}

function objectOrEmpty(value) {
  return value && typeof value === "object" ? value : {};
}

function readState(statePath) {
  if (!fs.existsSync(statePath)) {
    return emptyState();
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, "utf8"));
    if (parsed?.gameRelease !== GAME_RELEASE) return emptyState();
    return {
      gameRelease: GAME_RELEASE,
      sentTelemetryRevisions: objectOrEmpty(parsed.sentTelemetryRevisions),
      sentTelemetryFingerprints: objectOrEmpty(parsed.sentTelemetryFingerprints),
      rejectedTelemetry: objectOrEmpty(parsed.rejectedTelemetry),
      questActions: objectOrEmpty(parsed.questActions),
      lastQuestSyncAt: Number(parsed.lastQuestSyncAt) || 0,
      telemetryAckDigest:
        typeof parsed.telemetryAckDigest === "string" ? parsed.telemetryAckDigest : "",
      loot: readLootState(parsed.loot),
    };
  } catch {
    return emptyState();
  }
}

function writeState(statePath, state) {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const temporaryPath = `${statePath}.tmp`;
  fs.writeFileSync(temporaryPath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  fs.renameSync(temporaryPath, statePath);
}

function buildStateKey(filePath, recordKey) {
  return `${path.resolve(filePath)}::${recordKey}`;
}

function outboundQuestActions(database) {
  const actions = database?.sync?.outbound?.questActions;
  if (!actions || typeof actions !== "object" || Array.isArray(actions)) return {};
  return actions;
}

function isValidQuestAction(value) {
  return (
    value &&
    typeof value === "object" &&
    typeof value.id === "string" &&
    ["join", "leave"].includes(value.action) &&
    typeof value.questId === "string" &&
    typeof value.objectiveId === "string"
  );
}

function isInvalidDeviceToken(error) {
  return String(error?.message || "").includes("invalid_device_token");
}

async function readResponseBody(response) {
  const rawBody = await response.text();

  try {
    return { rawBody, body: rawBody ? JSON.parse(rawBody) : null };
  } catch {
    return { rawBody, body: null };
  }
}

// Whether the server confirms that it stored exactly this record.
function isReceiptFor(receipt, record) {
  return (
    Boolean(receipt) &&
    ["created", "duplicate"].includes(receipt.status) &&
    Number.isSafeInteger(receipt.recordId) &&
    receipt.recordId > 0 &&
    receipt.streamKey === record.streamKey &&
    receipt.revision === record.revision &&
    receipt.receiptKey === telemetryIdempotencyKey(record)
  );
}

export async function postTelemetry(config, record, fetchImpl) {
  if (!config.telemetryEndpoint) {
    return null;
  }

  if (!config.deviceToken) {
    throw new Error("Generic telemetry transport requires a paired device credential");
  }

  const response = await fetchImpl(config.telemetryEndpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.deviceToken}`,
      "Content-Type": "application/json",
      "X-Guildweaver-Release": GAME_RELEASE,
      "Idempotency-Key": telemetryIdempotencyKey(record),
    },
    body: JSON.stringify(telemetryTransportBody(record)),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const { rawBody, body } = await readResponseBody(response);

  if (!response.ok) {
    const detail = httpErrorDetail(response.status, body, rawBody);
    const retryAfter = Number(response.headers?.get?.("Retry-After"));
    throw new TelemetryRejectedError(response.status, detail, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : null);
  }

  if (!isReceiptFor(body, record)) {
    throw new Error("Unverified telemetry receipt; record remains queued");
  }

  return body;
}

async function postQuestActions(config, actions, fetchImpl) {
  const response = await fetchImpl(`${config.holdfastUrl}/api/bridge/quests/actions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.deviceToken}`,
      "Content-Type": "application/json",
      "X-Guildweaver-Release": GAME_RELEASE,
    },
    body: JSON.stringify({ actions }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const { rawBody, body } = await readResponseBody(response);

  if (!response.ok) {
    const detail = httpErrorDetail(response.status, body, rawBody);
    throw new Error(`Holdfast rejected quest actions: ${detail}`);
  }

  return Array.isArray(body?.results) ? body.results : [];
}

async function getQuestSnapshot(config, fetchImpl) {
  const response = await fetchImpl(`${config.holdfastUrl}/api/bridge/quests/snapshot`, {
    headers: { Authorization: `Bearer ${config.deviceToken}` },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const { rawBody, body } = await readResponseBody(response);

  if (!response.ok) {
    const detail = httpErrorDetail(response.status, body, rawBody);
    throw new Error(`Holdfast quest sync failed: ${detail}`);
  }

  if (
    !body ||
    Number(body.schemaVersion) !== 1 ||
    !Array.isArray(body.items) ||
    !Number.isInteger(Number(body.revision))
  ) {
    throw new Error("Holdfast returned an invalid quest snapshot");
  }

  return body;
}

// Identifies a set of acknowledgements, so the inbox is only rewritten when
// they change. Empty when there are none.
function acknowledgementDigest(acknowledged) {
  const entries = Object.entries(acknowledged);
  if (!entries.length) return "";
  entries.sort(([left], [right]) => (left < right ? -1 : 1));
  return createHash("sha1").update(JSON.stringify(entries)).digest("hex").slice(0, 16);
}

export async function syncOnce(
  config,
  {
    fetchImpl = fetch,
    log = console.log,
    now = Date.now,
    reconcileState = false,
    fileCache = settledFiles,
    maxUploadAttempts = MAX_UPLOAD_ATTEMPTS,
    uploadBudgetMs = UPLOAD_BUDGET_MS,
    domains: requestedDomains = [],
    manual = false,
    trace = null,
  } = {},
) {
  const domains = normalizeDomains(requestedDomains);
  const questsEnabled = !domains || domains.has("quests");
  const wishlistEnabled = !domains || domains.has("wishlist");
  const files = findSavedVariablesFiles(config);
  const state = readState(config.statePath);
  let stateDirty = false;
  const flushState = () => {
    if (!stateDirty) return;
    writeState(config.statePath, state);
    stateDirty = false;
  };
  const settledThisPass = new Map();
  // Telemetry the server has, by the addon's stream key and fingerprint.
  // Written to the addon's inbox so the next login drops it from
  // SavedVariables instead of carrying it until the queue's cap.
  const acknowledgedTelemetry = new Map();
  const acknowledge = (streamKey, fingerprint) => {
    if (typeof fingerprint !== "string" || !fingerprint) return;
    const known = acknowledgedTelemetry.get(streamKey);
    // Two accounts with different content under one key: acknowledge neither.
    acknowledgedTelemetry.set(streamKey, known === undefined || known === fingerprint ? fingerprint : null);
  };
  const pendingQuestActions = new Map();
  const currentQuestActionIds = new Set();
  let skippedFiles = 0;
  let blockedFiles = 0;
  let telemetryDiscovered = 0;
  let telemetrySent = 0;
  let telemetrySkipped = 0;
  let telemetryDeferred = 0;
  let telemetryFailed = 0;
  let telemetryRejected = 0;
  let unchangedFiles = 0;
  let uploadAttempts = 0;
  let transientUploadFailure = false;
  let consecutiveUploadFailures = 0;
  let stopUploads = false;
  const uploadStartedAt = now();
  let pausedAuctionUntil = auctionPausedUntil.get(config.telemetryEndpoint) || 0;
  const isAuctionPaused = (record) => isAuctionScan(record) && now() < pausedAuctionUntil;
  // The time limit never stops a pass's first upload.
  const isUploadBudgetSpent = () =>
    stopUploads ||
    uploadAttempts >= maxUploadAttempts ||
    (uploadAttempts > 0 && now() - uploadStartedAt >= uploadBudgetMs);

  try {
    for (const filePath of files) {
      const cacheKey = `${path.resolve(config.statePath)}::${path.resolve(filePath)}`;
      let signature = null;
      try {
        signature = fileSignature(fs.statSync(filePath));
      } catch {
        // Reading the file below reports why it cannot be used.
      }

      const settledFile = fileCache.get(cacheKey);
      if (!domains && !manual && !reconcileState && signature && settledFile?.signature === signature) {
        unchangedFiles += 1;
        telemetryDiscovered += settledFile.telemetryCount;
        telemetrySkipped += settledFile.telemetryCount;
        for (const actionId of settledFile.questActionIds) currentQuestActionIds.add(actionId);
        for (const [streamKey, fingerprint] of settledFile.telemetryAcks || []) acknowledge(streamKey, fingerprint);
        continue;
      }
      if (!domains) fileCache.delete(cacheKey);

      let database;
      let fileOutstanding = false;
      const fileQuestActionIds = [];
      const fileTelemetryAcks = [];
      const markDelivered = (streamKey, rawRecord) => {
        fileTelemetryAcks.push([streamKey, rawRecord?.fingerprint]);
        acknowledge(streamKey, rawRecord?.fingerprint);
      };

      try {
        const source = fs.readFileSync(filePath, "utf8");
        database = parseSavedVariables(source);
        assertSupportedSavedVariablesSchema(database);
        const issue = releaseIssue(database, filePath);
        if (issue) {
          skippedFiles += 1;
          blockedFiles += 1;
          logFileWarning(cacheKey, `Skipping Guildweaver SavedVariables ${filePath}: ${issue}`, now(), log);
          continue;
        }
      } catch (error) {
        skippedFiles += 1;
        logFileWarning(cacheKey, `Skipping Guildweaver SavedVariables ${filePath}: ${error.message}`, now(), log);
        continue;
      }
      fileWarnings.delete(cacheKey);

      // Character data arrives as one telemetry stream per data type. Older
      // addons also kept whole snapshots in sync.outbound.characters for the
      // retired /api/bridge/characters/snapshot endpoint; those are ignored.
      const telemetryPrefix = buildStateKey(filePath, "telemetry:");
      const currentTelemetryKeys = new Set();

      for (const [streamKey, rawRecord] of Object.entries(outboundTelemetry(database))) {
        currentTelemetryKeys.add(`${telemetryPrefix}${streamKey.trim()}`);
        if (!includesEvent(domains, rawRecord?.envelope?.eventType)) continue;
        telemetryDiscovered += 1;
        let record;

        try {
          record = normalizeTelemetryRecord(streamKey, rawRecord);
          if (database.meta?.releaseValidation?.reason === "live_realm_unavailable" && isAuctionScan(record)) {
            // A realm-free save can contain scans queued before the fix,
            // including surname-shaped realm values. Do not publish or
            // acknowledge them until a trustworthy market scope is available.
            telemetryDeferred += 1;
            continue;
          }
        } catch (error) {
          telemetrySkipped += 1;
          log(`Skipping malformed telemetry ${streamKey}: ${error.message}`);
          continue;
        }

        const key = buildStateKey(filePath, `telemetry:${record.streamKey}`);
        const previousRevision = Number(state.sentTelemetryRevisions[key]) || 0;
        const forceStateReplay = reconcileState && shouldReplayOnReconcile(record);
        const rejection = state.rejectedTelemetry[key];

        if (rejection && rejection.fingerprint !== record.fingerprint) {
          delete state.rejectedTelemetry[key];
          stateDirty = true;
        } else if (rejection && !reconcileState) {
          // Retried only on reconcile passes, so a server-side fix eventually
          // gets the record through without hammering the endpoint every poll.
          telemetrySkipped += 1;
          continue;
        }

        const sentFingerprint = state.sentTelemetryFingerprints[key];
        const wasAlreadySent =
          previousRevision >= record.revision &&
          !hasRevisionReset(record.fingerprint, sentFingerprint);
        const isUnchangedState =
          record.kind === "state" && record.fingerprint && sentFingerprint === record.fingerprint;

        if (!forceStateReplay && wasAlreadySent) {
          telemetrySkipped += 1;
          // The addon deletes what is acknowledged. Bridge state from before
          // fingerprints were kept cannot say this content was the one sent.
          if (sentFingerprint === record.fingerprint) markDelivered(streamKey, rawRecord);
          continue;
        }

        if (!forceStateReplay && isUnchangedState) {
          state.sentTelemetryRevisions[key] = record.revision;
          stateDirty = true;
          telemetrySkipped += 1;
          markDelivered(streamKey, rawRecord);
          log(`Skipped unchanged telemetry ${record.streamKey} revision ${record.revision}.`);
          continue;
        }

        if (!config.telemetryEndpoint || isAuctionPaused(record) || isUploadBudgetSpent()) {
          telemetryDeferred += 1;
          fileOutstanding = true;
          continue;
        }

        uploadAttempts += 1;
        const startedAt = now();
        const traceId = trace ? telemetryIdempotencyKey(record) : null;
        const traceUpload = (stage, level, message, fields = {}) => {
          if (!trace) return;
          try {
            trace({ level, domain: record.envelope.eventType, traceId, stage, revision: record.revision, message, ...fields });
          } catch {
            // Tracing never affects delivery.
          }
        };
        traceUpload("upload_start", "DEBUG", "Telemetry upload started");
        try {
          const result = await postTelemetry(config, record, fetchImpl);
          consecutiveUploadFailures = 0;
          traceUpload("receipt_verified", "DEBUG", "Verified persisted telemetry receipt", { elapsedMs: now() - startedAt, recordId: result?.recordId ?? null });
          state.sentTelemetryRevisions[key] = record.revision;
          if (record.fingerprint) {
            state.sentTelemetryFingerprints[key] = record.fingerprint;
          }
          delete state.rejectedTelemetry[key];
          stateDirty = true;
          telemetrySent += 1;
          markDelivered(streamKey, rawRecord);
          log(
            `Synced telemetry ${record.envelope.eventType} revision ${record.revision}` +
              (result?.status ? ` (${result.status})` : ""),
          );
        } catch (error) {
          traceUpload("upload_failed", "ERROR", "Telemetry upload failed", { elapsedMs: now() - startedAt, httpStatus: error.status ?? null });
          if (isInvalidDeviceToken(error)) throw error;
          telemetryFailed += 1;

          if (error instanceof TelemetryRejectedError && isPermanentRejection(error.status) && !isIngestionPause(error, "combat_encounter_batch")) {
            telemetryRejected += 1;
            if (!rejection) {
              log(
                `Telemetry ${record.streamKey} revision ${record.revision} rejected ` +
                  `(HTTP ${error.status}): ${error.detail}; holding it until its content changes.`,
              );
            }
            state.rejectedTelemetry[key] = {
              fingerprint: record.fingerprint,
              revision: record.revision,
              status: error.status,
              error: String(error.detail).slice(0, MAX_REJECTION_DETAIL_LENGTH),
              rejectedAt: rejection?.rejectedAt ?? now(),
            };
            stateDirty = true;
            continue;
          }

          fileOutstanding = true;
          const isAuctionPauseResponse = isIngestionPause(error, "auction_scan") && isAuctionScan(record);
          if (isAuctionPauseResponse) {
            pausedAuctionUntil = now() + AUCTION_PAUSE_MS;
            if (auctionPausedUntil.size >= MAX_PAUSED_ENDPOINTS) auctionPausedUntil.clear();
            auctionPausedUntil.set(config.telemetryEndpoint, pausedAuctionUntil);
          } else {
            // A record-specific server error must not starve later streams.
            // Stop after several in a row, a timeout or local backpressure.
            transientUploadFailure = true;
            consecutiveUploadFailures += 1;
            stopUploads =
              consecutiveUploadFailures >= MAX_CONSECUTIVE_UPLOAD_FAILURES ||
              UPLOAD_STOPPING_ERRORS.has(error.name);
          }
          log(`Telemetry ${record.streamKey} remains queued: ${error.message}`);
        }
      }

      // Streams the addon has dropped (pruned events, removed characters) no
      // longer need dedupe bookkeeping; without this the state file only grows.
      if (!domains) {
        for (const store of [
          state.sentTelemetryRevisions,
          state.sentTelemetryFingerprints,
          state.rejectedTelemetry,
        ]) {
          for (const key of Object.keys(store)) {
            if (key.startsWith(telemetryPrefix) && !currentTelemetryKeys.has(key)) {
              delete store[key];
              stateDirty = true;
            }
          }
        }
      }

      if (questsEnabled) {
        for (const [actionId, action] of Object.entries(outboundQuestActions(database))) {
          currentQuestActionIds.add(actionId);
          fileQuestActionIds.push(actionId);
          if (state.questActions[actionId]) continue;

          if (!isValidQuestAction(action)) {
            state.questActions[actionId] = {
              status: "rejected",
              error: "invalid_local_quest_action",
              updatedAt: now(),
            };
            stateDirty = true;
            continue;
          }

          pendingQuestActions.set(actionId, action);
        }
      }

      flushState();
      if (!domains && signature && !fileOutstanding) {
        settledThisPass.set(cacheKey, {
          signature,
          questActionIds: fileQuestActionIds,
          telemetryCount: currentTelemetryKeys.size,
          telemetryAcks: fileTelemetryAcks,
        });
      }
    }
  } finally {
    // A thrown pass (revoked device) still keeps what was already acknowledged.
    flushState();
  }

  let questActionsSent = 0;
  let questSyncFailed = false;

  if (pendingQuestActions.size > 0) {
    let results = [];
    try {
      results = await postQuestActions(config, [...pendingQuestActions.values()].slice(0, QUEST_ACTION_BATCH_SIZE), fetchImpl);
    } catch (error) {
      if (isInvalidDeviceToken(error)) throw error;
      questSyncFailed = true;
      log(`Quest actions remain queued: ${error.message}`);
    }

    for (const result of results) {
      const actionId = String(result?.id || "");
      if (!pendingQuestActions.has(actionId)) continue;
      if (!["applied", "already-applied", "rejected"].includes(result.status)) continue;

      state.questActions[actionId] = {
        status: result.status,
        ...(result.error ? { error: result.error } : {}),
        updatedAt: now(),
      };
      questActionsSent += 1;
      log(
        result.status === "rejected"
          ? `Quest action ${actionId} rejected: ${result.error || "unknown"}`
          : `Quest action ${actionId} ${result.status}.`,
      );
    }

    writeState(config.statePath, state);
  }

  if (!domains) {
    for (const actionId of Object.keys(state.questActions)) {
      if (!currentQuestActionIds.has(actionId)) {
        delete state.questActions[actionId];
        stateDirty = true;
      }
    }
  }
  flushState();

  // Only files with nothing left to send (every quest action answered, no
  // queued telemetry) may be skipped by later polls.
  for (const [cacheKey, entry] of settledThisPass) {
    if (entry.questActionIds.every((actionId) => state.questActions[actionId])) {
      fileCache.set(cacheKey, entry);
    }
  }

  const acknowledged = Object.fromEntries(
    [...acknowledgedTelemetry].filter(([, fingerprint]) => fingerprint !== null),
  );
  const ackDigest = acknowledgementDigest(acknowledged);

  // A scoped pass must not replace the complete acknowledgement mailbox.
  // Its persisted revisions are picked up and acknowledged by the next full pass.
  if (!domains && ackDigest !== state.telemetryAckDigest) {
    try {
      writeTelemetryAcks(config, acknowledged, ackDigest);
      state.telemetryAckDigest = ackDigest;
      stateDirty = true;
      flushState();
    } catch (error) {
      log(`Could not write telemetry acknowledgements: ${error.message}`);
    }
  }

  // Wishlists and the BoE watchlist: their own schedule, digest and file.
  // Run before the quest snapshot and never allowed to throw, so neither
  // can hold the other up.
  let lootResult = { status: "skipped" };
  if (wishlistEnabled) {
    try {
      const lootStateBefore = JSON.stringify(state.loot);
      if (manual) state.loot.lastSyncAt = 0;
      lootResult = await syncLoot(config, state.loot, { fetchImpl, log, now });
      if (JSON.stringify(state.loot) !== lootStateBefore) {
        stateDirty = true;
        flushState();
      }
    } catch (error) {
      log(`Loot sync failed: ${error.message}`);
      lootResult = { status: "failed" };
    }
  }

  const timestamp = now();
  const questSyncDue =
    questActionsSent > 0 ||
    timestamp - state.lastQuestSyncAt >= config.questSyncIntervalMs;
  let questSnapshotUpdated = false;

  if (questsEnabled && (manual || questSyncDue)) {
    try {
      const snapshot = await getQuestSnapshot(config, fetchImpl);
      const acknowledgedQuestActions = [...currentQuestActionIds].filter(
        (actionId) => state.questActions[actionId],
      );
      const inbox = writeBridgeInbox(config, {
        quests: snapshot,
        acknowledgedQuestActions,
      });

      state.lastQuestSyncAt = timestamp;
      writeState(config.statePath, state);
      questSnapshotUpdated = inbox.changed;

      if (inbox.changed) {
        log(
          `Quest inbox updated to Holdfast revision ${snapshot.revision}; /reload to apply in WoW.`,
        );
      }
    } catch (error) {
      if (isInvalidDeviceToken(error)) throw error;
      questSyncFailed = true;
      // Honor the normal polling interval even if the endpoint is unavailable.
      state.lastQuestSyncAt = timestamp;
      writeState(config.statePath, state);
      log(`Quest snapshot will retry: ${error.message}`);
    }
  }

  return {
    files: files.length,
    skippedFiles,
    blockedFiles,
    unreadableFiles: skippedFiles - blockedFiles,
    telemetryDiscovered,
    telemetrySent,
    telemetrySkipped,
    telemetryDeferred,
    telemetryFailed,
    telemetryRejected,
    unchangedFiles,
    questActionsDiscovered: currentQuestActionIds.size,
    questActionsSent,
    questSnapshotUpdated,
    questSyncFailed,
    transientUploadFailure,
    lootSync: lootResult.status,
    reconciledState: Boolean(reconcileState),
    domains: domains ? [...domains] : ["all"],
  };
}
