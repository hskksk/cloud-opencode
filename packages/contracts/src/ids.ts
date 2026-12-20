import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';

// Patterns mirroring docs/openapi.yaml and docs/design/data-model.md §6.1.
export const SESSION_ID_PATTERN = /^ses_[A-Za-z0-9]+$/;
export const TURN_ID_PATTERN = /^trn_[A-Za-z0-9]+$/;
export const RUNTIME_ID_PATTERN = /^rtm_[A-Za-z0-9]+$/;
export const VOLUME_ID_PATTERN = /^vol_[A-Za-z0-9]+$/;
export const MESSAGE_ID_PATTERN = /^msg_[A-Za-z0-9]+$/;
export const OPERATION_ID_PATTERN = /^op_[A-Za-z0-9]+$/;
export const API_KEY_ID_PATTERN = /^key_[A-Za-z0-9]+$/;

export const SessionIdSchema = z.string().regex(SESSION_ID_PATTERN).brand<'SessionId'>();
export const TurnIdSchema = z.string().regex(TURN_ID_PATTERN).brand<'TurnId'>();
export const RuntimeIdSchema = z.string().regex(RUNTIME_ID_PATTERN).brand<'RuntimeId'>();
export const VolumeIdSchema = z.string().regex(VOLUME_ID_PATTERN).brand<'VolumeId'>();
export const MessageIdSchema = z.string().regex(MESSAGE_ID_PATTERN).brand<'MessageId'>();
export const OperationIdSchema = z.string().regex(OPERATION_ID_PATTERN).brand<'OperationId'>();
export const ApiKeyIdSchema = z.string().regex(API_KEY_ID_PATTERN).brand<'ApiKeyId'>();

// OpenCode owns its own event IDs and session IDs; they are not our prefixed namespaces.
export const OpencodeSessionIdSchema = z.string().min(1).max(256);
export const EventIdSchema = z.string().min(1).max(256).brand<'EventId'>();

// Owner IDs are stored in Supabase and are not minted by the public API.
export const OwnerIdSchema = z.string().min(1).max(128).brand<'OwnerId'>();

export type SessionId = z.infer<typeof SessionIdSchema>;
export type TurnId = z.infer<typeof TurnIdSchema>;
export type RuntimeId = z.infer<typeof RuntimeIdSchema>;
export type VolumeId = z.infer<typeof VolumeIdSchema>;
export type MessageId = z.infer<typeof MessageIdSchema>;
export type OperationId = z.infer<typeof OperationIdSchema>;
export type ApiKeyId = z.infer<typeof ApiKeyIdSchema>;
export type OpencodeSessionId = z.infer<typeof OpencodeSessionIdSchema>;
export type EventId = z.infer<typeof EventIdSchema>;
export type OwnerId = z.infer<typeof OwnerIdSchema>;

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
