import crypto from "node:crypto";

const TELEMETRY_SCHEMA_VERSION = 1;
const TELEMETRY_KINDS = new Set(["state", "event"]);

function optionalString(value) {
  if (value === null || value === undefined) return null;
  const normalized = String(value).trim();
  return normalized || null;
}

function isValidTimestamp(value) {
  return (
    (typeof value === "number" && Number.isFinite(value) && value >= 0) ||
    (typeof value === "string" && value.trim().length > 0)
  );
}

// The text a fingerprint is computed from. Any change to it changes every
// fingerprint and idempotency key, and resends everything.
function appendWithSortedKeys(parts, value) {
  if (Array.isArray(value)) {
    parts.push("[");
    for (const entry of value) appendWithSortedKeys(parts, entry);
    parts.push("]");
    return;
  }

  if (value && typeof value === "object") {
    parts.push("{");
    for (const key of Object.keys(value).sort()) {
      parts.push(JSON.stringify(key), ":");
      appendWithSortedKeys(parts, value[key]);
      parts.push(",");
    }
    parts.push("}");
    return;
  }

  parts.push(JSON.stringify(value));
}

export function telemetryPayloadFingerprint(payload) {
  const parts = [];
  appendWithSortedKeys(parts, payload);
  return crypto.createHash("sha256").update(parts.join("")).digest("hex");
}

export function normalizeTelemetryRecord(streamKey, record) {
  if (typeof streamKey !== "string" || !streamKey.trim()) {
    throw new Error("Telemetry stream key must be a non-empty string");
  }

  if (!record || typeof record !== "object" || Array.isArray(record)) {
    throw new Error(`Telemetry ${streamKey} must be an object`);
  }

  const kind = optionalString(record.kind) || "state";
  if (!TELEMETRY_KINDS.has(kind)) {
    throw new Error(`Telemetry ${streamKey} has unsupported kind ${kind}`);
  }

  const revision = Number(record.revision);
  if (!Number.isInteger(revision) || revision < 1) {
    throw new Error(`Telemetry ${streamKey} has an invalid revision`);
  }

  const envelope = record.envelope;
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) {
    throw new Error(`Telemetry ${streamKey} is missing its envelope`);
  }

  if (Number(envelope.schemaVersion) !== TELEMETRY_SCHEMA_VERSION) {
    throw new Error(
      `Telemetry ${streamKey} uses unsupported envelope schema ${envelope.schemaVersion}`,
    );
  }

  const realmSources = [envelope, envelope.payload];
  if (realmSources.some((source) => /\b(beta|ptr)\b/i.test(source?.realm || ""))) {
    throw new Error("beta_game_data_rejected");
  }

  const eventType = optionalString(envelope.eventType);
  if (!eventType) {
    throw new Error(`Telemetry ${streamKey} is missing eventType`);
  }

  if (!isValidTimestamp(envelope.capturedAt)) {
    throw new Error(`Telemetry ${streamKey} has an invalid capturedAt`);
  }

  if (
    !envelope.payload ||
    typeof envelope.payload !== "object" ||
    Array.isArray(envelope.payload)
  ) {
    throw new Error(`Telemetry ${streamKey} payload must be an object`);
  }

  if (
    envelope.payloadSchemaVersion !== undefined &&
    (!Number.isInteger(Number(envelope.payloadSchemaVersion)) || Number(envelope.payloadSchemaVersion) < 1)
  ) {
    throw new Error(`Telemetry ${streamKey} has an invalid payloadSchemaVersion`);
  }

  const sessionId = optionalString(envelope.sessionId);
  const checkpoint = optionalString(envelope.checkpoint);
  const normalizedEnvelope = {
    ...envelope,
    schemaVersion: TELEMETRY_SCHEMA_VERSION,
    eventType,
    gameBuild:
      envelope.gameBuild && typeof envelope.gameBuild === "object"
        ? envelope.gameBuild
        : null,
    realm: optionalString(envelope.realm),
    region: optionalString(envelope.region),
    installationId: optionalString(envelope.installationId),
    characterId: optionalString(envelope.characterId),
    guildId: optionalString(envelope.guildId),
    ...(sessionId ? { sessionId } : {}),
    ...(checkpoint ? { checkpoint } : {}),
  };

  return {
    streamKey: streamKey.trim(),
    kind,
    revision,
    fingerprint:
      optionalString(record.fingerprint) || telemetryPayloadFingerprint(envelope.payload),
    updatedAt: record.updatedAt ?? envelope.capturedAt,
    envelope: normalizedEnvelope,
  };
}

export function telemetryIdempotencyKey(record) {
  const stableIdentity = JSON.stringify({
    streamKey: record.streamKey,
    kind: record.kind,
    revision: record.revision,
    installationId: record.envelope.installationId,
    characterId: record.envelope.characterId,
    eventType: record.envelope.eventType,
    // A reset revision counter reuses revision numbers with new content; the
    // fingerprint keeps those distinct while retries of the same content
    // still share a key.
    fingerprint: record.fingerprint,
  });

  return `gw-${crypto.createHash("sha256").update(stableIdentity).digest("hex")}`;
}

export function telemetryTransportBody(record) {
  return {
    streamKey: record.streamKey,
    kind: record.kind,
    revision: record.revision,
    envelope: record.envelope,
  };
}
