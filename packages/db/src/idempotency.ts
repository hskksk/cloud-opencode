import { and, eq, sql } from 'drizzle-orm';
import type { DbTransaction } from './client.js';
import { DbError } from './errors.js';
import { idempotencyKeys, type IdempotencyKeyRow } from './schema.js';
import { camelizeRow, normalizeIdempotencyMethod, normalizeIdempotencyPath } from './utils.js';

export interface IdempotencyKeyParts {
  ownerId: string;
  method: string;
  path: string;
  key: string;
}

export interface BeginIdempotencyInput extends IdempotencyKeyParts {
  requestHash: string;
  /** In-progress lease duration; defaults to 30 seconds. */
  leaseMs?: number;
  /** Retention TTL; defaults to 48 hours. */
  ttlMs?: number;
}

export type IdempotencyAcquireResult =
  | { kind: 'acquired'; record: IdempotencyKeyRow }
  | { kind: 'replay'; record: IdempotencyKeyRow }
  | { kind: 'in_progress'; record: IdempotencyKeyRow; retryAfterMs: number };

export interface CompleteIdempotencyInput extends IdempotencyKeyParts {
  resourceType?: string | null;
  resourceId?: string | null;
  responseStatus: number;
  responseBody?: Record<string, unknown> | null;
}

export interface FailIdempotencyInput extends IdempotencyKeyParts {
  resourceType?: string | null;
  resourceId?: string | null;
  responseStatus?: number | null;
  responseBody?: Record<string, unknown> | null;
}

const DEFAULT_LEASE_MS = 30_000;
const DEFAULT_TTL_MS = 48 * 60 * 60 * 1000;

function normalizedParts(parts: IdempotencyKeyParts): IdempotencyKeyParts {
  return {
    ownerId: parts.ownerId,
    method: normalizeIdempotencyMethod(parts.method),
    path: normalizeIdempotencyPath(parts.path),
    key: parts.key,
  };
}

function jsonbParameter(value: Record<string, unknown> | null | undefined) {
  if (value === null || value === undefined) {
    return sql`null`;
  }
  return sql`${JSON.stringify(value)}::jsonb`;
}

/**
 * Acquire an idempotency record inside an owner-scoped transaction.
 * Must be called before the main domain mutation in the same transaction so
 * a crash rolls back both the key and the resource.
 */
export async function beginIdempotency(
  tx: DbTransaction,
  input: BeginIdempotencyInput,
): Promise<IdempotencyAcquireResult> {
  const parts = normalizedParts(input);
  const leaseMs = input.leaseMs ?? DEFAULT_LEASE_MS;
  const ttlMs = input.ttlMs ?? DEFAULT_TTL_MS;

  const insertResult = await tx.execute(sql`
    insert into control.idempotency_keys (
      owner_id, method, path, key, request_hash, state, locked_until, expires_at
    )
    values (
      ${parts.ownerId}, ${parts.method}, ${parts.path}, ${parts.key}, ${input.requestHash},
      'in_progress',
      now() + (${leaseMs} * interval '1 millisecond'),
      now() + (${ttlMs} * interval '1 millisecond')
    )
    on conflict (owner_id, method, path, key) do nothing
    returning *
  `);
  const insertedRows = Array.from(insertResult) as Record<string, unknown>[];
  const inserted = insertedRows[0];
  if (inserted) {
    return { kind: 'acquired', record: camelizeRow<IdempotencyKeyRow>(inserted) };
  }

  const existingRows = await tx
    .select()
    .from(idempotencyKeys)
    .where(
      and(
        eq(idempotencyKeys.ownerId, parts.ownerId),
        eq(idempotencyKeys.method, parts.method),
        eq(idempotencyKeys.path, parts.path),
        eq(idempotencyKeys.key, parts.key),
      ),
    )
    .for('update');
  const existing = existingRows[0];
  if (!existing) {
    // Should not happen after ON CONFLICT DO NOTHING, but guard against a
    // concurrent delete/TTL race.
    throw new DbError('INTERNAL_ERROR', 'Idempotency key disappeared while acquiring');
  }

  if (existing.requestHash !== input.requestHash) {
    throw new DbError('IDEMPOTENCY_CONFLICT', 'Idempotency-Key reused with different request', {
      key: parts.key,
    });
  }

  const replayable =
    existing.state === 'completed' ||
    (existing.state === 'failed' &&
      (existing.responseStatus !== null || existing.responseBody !== null));
  if (replayable) {
    return { kind: 'replay', record: existing };
  }

  const lockedUntilMs = existing.lockedUntil ? existing.lockedUntil.getTime() : null;
  if (existing.state === 'in_progress' && lockedUntilMs !== null && lockedUntilMs > Date.now()) {
    return {
      kind: 'in_progress',
      record: existing,
      retryAfterMs: Math.max(0, lockedUntilMs - Date.now()),
    };
  }

  // Expired in-progress lease (or failed without a stored response): reclaim
  // using the database clock to avoid client clock skew.
  const reclaimResult = await tx.execute(sql`
    update control.idempotency_keys
    set state = 'in_progress',
        locked_until = now() + (${leaseMs} * interval '1 millisecond'),
        expires_at = now() + (${ttlMs} * interval '1 millisecond'),
        resource_type = null,
        resource_id = null,
        response_status = null,
        response_body = null,
        updated_at = now()
    where owner_id = ${parts.ownerId}
      and method = ${parts.method}
      and path = ${parts.path}
      and key = ${parts.key}
      and (locked_until is null or locked_until <= now())
      and state <> 'completed'
    returning *
  `);
  const reclaimedRows = Array.from(reclaimResult) as Record<string, unknown>[];
  const reclaimed = reclaimedRows[0];
  if (reclaimed) {
    return { kind: 'acquired', record: camelizeRow<IdempotencyKeyRow>(reclaimed) };
  }

  return {
    kind: 'in_progress',
    record: existing,
    retryAfterMs: Math.max(0, (lockedUntilMs ?? 0) - Date.now()),
  };
}

export async function completeIdempotency(
  tx: DbTransaction,
  input: CompleteIdempotencyInput,
): Promise<IdempotencyKeyRow> {
  const parts = normalizedParts(input);
  const result = await tx.execute(sql`
    update control.idempotency_keys
    set state = 'completed',
        resource_type = ${input.resourceType ?? null},
        resource_id = ${input.resourceId ?? null},
        response_status = ${input.responseStatus},
        response_body = ${jsonbParameter(input.responseBody)},
        locked_until = null,
        updated_at = now()
    where owner_id = ${parts.ownerId}
      and method = ${parts.method}
      and path = ${parts.path}
      and key = ${parts.key}
    returning *
  `);
  const rows = Array.from(result) as Record<string, unknown>[];
  const row = rows[0];
  if (!row) {
    throw new DbError('INTERNAL_ERROR', 'Idempotency key not found while completing');
  }
  return camelizeRow<IdempotencyKeyRow>(row);
}

export async function failIdempotency(
  tx: DbTransaction,
  input: FailIdempotencyInput,
): Promise<IdempotencyKeyRow> {
  const parts = normalizedParts(input);
  const result = await tx.execute(sql`
    update control.idempotency_keys
    set state = 'failed',
        resource_type = ${input.resourceType ?? null},
        resource_id = ${input.resourceId ?? null},
        response_status = ${input.responseStatus ?? null},
        response_body = ${jsonbParameter(input.responseBody)},
        locked_until = null,
        updated_at = now()
    where owner_id = ${parts.ownerId}
      and method = ${parts.method}
      and path = ${parts.path}
      and key = ${parts.key}
    returning *
  `);
  const rows = Array.from(result) as Record<string, unknown>[];
  const row = rows[0];
  if (!row) {
    throw new DbError('INTERNAL_ERROR', 'Idempotency key not found while failing');
  }
  return camelizeRow<IdempotencyKeyRow>(row);
}
