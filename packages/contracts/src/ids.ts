import { createHash, randomBytes } from 'node:crypto';
import {
  ApiKeyIdSchema,
  EventIdSchema,
  MessageIdSchema,
  OpencodeSessionIdSchema,
  OperationIdSchema,
  RuntimeIdSchema,
  SessionIdSchema,
  TurnIdSchema,
  VolumeIdSchema,
  type ApiKeyId,
  type OpencodeSessionId,
  type EventId,
  type MessageId,
  type OperationId,
  type RuntimeId,
  type SessionId,
  type TurnId,
  type VolumeId,
} from './id-schemas.js';

export * from './id-schemas.js';

const CROCKFORD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const RANDOM_CHARS = 16;

function encodeTime(timestampMs: number): string {
  let time = timestampMs;
  let encoded = '';
  for (let i = 0; i < 10; i += 1) {
    encoded = CROCKFORD_ALPHABET[time % 32] + encoded;
    time = Math.floor(time / 32);
  }
  return encoded;
}

function encodeRandom(): string {
  const bytes = randomBytes(10);
  let random = 0n;
  for (const byte of bytes) {
    random = (random << 8n) | BigInt(byte);
  }
  let encoded = '';
  for (let i = 0; i < RANDOM_CHARS; i += 1) {
    encoded = CROCKFORD_ALPHABET[Number(random & 31n)] + encoded;
    random >>= 5n;
  }
  return encoded;
}

/** Generate a ULID-compatible, time-sortable body for prefixed IDs. */
export function generateUlid(at: Date = new Date()): string {
  return `${encodeTime(at.getTime())}${encodeRandom()}`;
}

function prefixedUlid(prefix: string, at?: Date): string {
  return `${prefix}${generateUlid(at)}`;
}

export function generateSessionId(at?: Date): SessionId {
  return SessionIdSchema.parse(prefixedUlid('ses_', at));
}

export function generateTurnId(at?: Date): TurnId {
  return TurnIdSchema.parse(prefixedUlid('trn_', at));
}

export function generateRuntimeId(at?: Date): RuntimeId {
  return RuntimeIdSchema.parse(prefixedUlid('rtm_', at));
}

export function generateVolumeId(at?: Date): VolumeId {
  return VolumeIdSchema.parse(prefixedUlid('vol_', at));
}

export function generateMessageId(at?: Date): MessageId {
  return MessageIdSchema.parse(prefixedUlid('msg_', at));
}

export function generateOperationId(at?: Date): OperationId {
  return OperationIdSchema.parse(prefixedUlid('op_', at));
}

export function generateApiKeyId(at?: Date): ApiKeyId {
  return ApiKeyIdSchema.parse(prefixedUlid('key_', at));
}

/** OpenCode session IDs share the ses_ prefix namespace with OpenCode, never with ManagedSession IDs. */
export function generateOpencodeSessionId(at?: Date): OpencodeSessionId {
  return OpencodeSessionIdSchema.parse(prefixedUlid('ses_', at));
}

/**
 * Deterministic CP-generated event ID. Retries for the same logical event
 * must reuse the same ID so Event Ingest can dedupe it.
 */
export function deriveEventId(...parts: readonly string[]): EventId {
  const digest = createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 26);
  return EventIdSchema.parse(`evt_${digest}`);
}

export function scopedSandboxName(sessionId: string): string {
  return `co-sbx-scoped-${sessionId.toLowerCase()}`;
}
