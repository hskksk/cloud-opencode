import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { Rfc3339Schema } from './common.js';
import { SessionIdSchema, TurnIdSchema } from './ids.js';
import { SessionPhaseSchema } from './public-api.js';

/**
 * Opaque signed keyset cursor payloads. A cursor encodes (createdAt, id)
 * together with the sort and filter scope it was issued for.
 */
export const SessionsCursorPayloadSchema = z.strictObject({
  v: z.literal(1),
  resource: z.literal('sessions'),
  createdAt: Rfc3339Schema,
  id: SessionIdSchema,
  sort: z.literal('created_at_desc'),
  phase: SessionPhaseSchema.nullable(),
  q: z.string().optional(),
});

export const TurnsCursorPayloadSchema = z.strictObject({
  v: z.literal(1),
  resource: z.literal('turns'),
  sessionId: SessionIdSchema,
  createdAt: Rfc3339Schema,
  id: TurnIdSchema,
  sort: z.literal('created_at_desc'),
});

export const MessagesCursorPayloadSchema = z.strictObject({
  v: z.literal(1),
  resource: z.literal('messages'),
  sessionId: SessionIdSchema,
  createdAt: z.number().finite(),
  id: z.string().min(1),
  sort: z.enum(['asc', 'desc']),
  runtime: z.literal('never').optional(),
});

export const ListCursorPayloadSchema = z.discriminatedUnion('resource', [
  SessionsCursorPayloadSchema,
  TurnsCursorPayloadSchema,
  MessagesCursorPayloadSchema,
]);
export type ListCursorPayload = z.infer<typeof ListCursorPayloadSchema>;
export type SessionsCursorPayload = z.infer<typeof SessionsCursorPayloadSchema>;
export type TurnsCursorPayload = z.infer<typeof TurnsCursorPayloadSchema>;
export type MessagesCursorPayload = z.infer<typeof MessagesCursorPayloadSchema>;

export const ListCursorExpectationSchema = z.discriminatedUnion('resource', [
  z.strictObject({
    resource: z.literal('sessions'),
    phase: SessionPhaseSchema.nullable(),
    q: z.string().optional(),
  }),
  z.strictObject({
    resource: z.literal('turns'),
    sessionId: SessionIdSchema,
  }),
  z.strictObject({
    resource: z.literal('messages'),
    sessionId: SessionIdSchema,
    sort: z.enum(['asc', 'desc']),
    runtime: z.literal('never').optional(),
  }),
]);
export type ListCursorExpectation = z.infer<typeof ListCursorExpectationSchema>;

export type CursorDecodeResult<T> =
  { ok: true; payload: T } | { ok: false; code: 'INVALID_CURSOR' };

function cursorKey(secret: string): Buffer {
  if (secret.length === 0) {
    throw new Error('Cursor signing secret must not be empty');
  }
  // Domain-separate cursor signatures from other HMAC uses of the same secret.
  return createHmac('sha256', secret).update('cloud-opencode:list-cursor:v1').digest();
}

function sign(encodedPayload: string, secret: string): Buffer {
  return createHmac('sha256', cursorKey(secret)).update(encodedPayload).digest();
}

export function encodeListCursor(payload: ListCursorPayload, secret: string): string {
  const parsed = ListCursorPayloadSchema.parse(payload);
  const encodedPayload = Buffer.from(JSON.stringify(parsed), 'utf8').toString('base64url');
  const signature = sign(encodedPayload, secret).toString('base64url');
  return `${encodedPayload}.${signature}`;
}

export function matchesListCursorExpectation(
  payload: ListCursorPayload,
  expectation: ListCursorExpectation,
): boolean {
  if (payload.resource !== expectation.resource) {
    return false;
  }
  if (payload.resource === 'sessions' && expectation.resource === 'sessions') {
    return payload.phase === expectation.phase && payload.q === expectation.q;
  }
  if (payload.resource === 'turns' && expectation.resource === 'turns') {
    return payload.sessionId === expectation.sessionId;
  }
  if (payload.resource === 'messages' && expectation.resource === 'messages') {
    return (
      payload.sessionId === expectation.sessionId &&
      payload.sort === expectation.sort &&
      payload.runtime === expectation.runtime
    );
  }
  return false;
}

export function decodeListCursor(
  token: string,
  secret: string,
  expectation?: ListCursorExpectation,
): CursorDecodeResult<ListCursorPayload> {
  const parts = token.split('.');
  if (parts.length !== 2) {
    return { ok: false, code: 'INVALID_CURSOR' };
  }
  const [encodedPayload, encodedSignature] = parts;
  if (!encodedPayload || !encodedSignature) {
    return { ok: false, code: 'INVALID_CURSOR' };
  }
  const expectedSignature = sign(encodedPayload, secret);
  let providedSignature: Buffer;
  try {
    providedSignature = Buffer.from(encodedSignature, 'base64url');
  } catch {
    return { ok: false, code: 'INVALID_CURSOR' };
  }
  if (
    providedSignature.length !== expectedSignature.length ||
    !timingSafeEqual(providedSignature, expectedSignature)
  ) {
    return { ok: false, code: 'INVALID_CURSOR' };
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, code: 'INVALID_CURSOR' };
  }
  const parsed = ListCursorPayloadSchema.safeParse(decoded);
  if (!parsed.success) {
    return { ok: false, code: 'INVALID_CURSOR' };
  }
  if (expectation !== undefined) {
    const parsedExpectation = ListCursorExpectationSchema.safeParse(expectation);
    if (
      !parsedExpectation.success ||
      !matchesListCursorExpectation(parsed.data, parsedExpectation.data)
    ) {
      return { ok: false, code: 'INVALID_CURSOR' };
    }
  }
  return { ok: true, payload: parsed.data };
}

/** Resolve Last-Event-ID (preferred) or after query cursor. */
export function resolveJournalCursor(input: {
  lastEventId?: string | null;
  after?: string | number | null;
}): { ok: true; after: number | null } | { ok: false; code: 'INVALID_CURSOR' } {
  const raw =
    input.lastEventId !== undefined && input.lastEventId !== null ? input.lastEventId : input.after;
  if (raw === undefined || raw === null) {
    return { ok: true, after: null };
  }
  const parsed = parseSeq(raw);
  if (parsed === null) {
    return { ok: false, code: 'INVALID_CURSOR' };
  }
  return { ok: true, after: parsed };
}

function parseSeq(raw: string | number): number | null {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw >= 0 ? raw : null;
  }
  if (!/^\d+$/.test(raw)) {
    return null;
  }
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export type JournalCursorDecision =
  | { ok: true; after: number; lastSeq: number }
  | { ok: false; code: 'INVALID_CURSOR' | 'JOURNAL_EXPIRED' };

/**
 * Apply docs/openapi.yaml GET /turns/{turnId}/events cursor rules.
 * `after: null` means no cursor (internally starts before seq 0).
 * `earliestSeq` is null when the journal is empty, e.g. after TTL GC.
 */
export function evaluateJournalCursor(input: {
  after: number | null;
  earliestSeq: number | null;
  lastSeq: number;
}): JournalCursorDecision {
  const { after, earliestSeq, lastSeq } = input;
  if (!Number.isSafeInteger(lastSeq) || lastSeq < 0) {
    throw new RangeError('lastSeq must be a non-negative integer');
  }
  if (after !== null && (!Number.isSafeInteger(after) || after < 0)) {
    return { ok: false, code: 'INVALID_CURSOR' };
  }
  if (earliestSeq !== null && (!Number.isSafeInteger(earliestSeq) || earliestSeq < 0)) {
    throw new RangeError('earliestSeq must be a non-negative integer or null');
  }
  const effectiveAfter = after ?? -1;
  if (effectiveAfter > lastSeq) {
    return { ok: false, code: 'INVALID_CURSOR' };
  }
  if (earliestSeq === null) {
    if (effectiveAfter < lastSeq) {
      return { ok: false, code: 'JOURNAL_EXPIRED' };
    }
    return { ok: true, after: effectiveAfter, lastSeq };
  }
  if (effectiveAfter < earliestSeq - 1) {
    return { ok: false, code: 'JOURNAL_EXPIRED' };
  }
  return { ok: true, after: effectiveAfter, lastSeq };
}
