import { and, eq, inArray, sql } from 'drizzle-orm';
import { generateOperationId } from '@cloud-opencode/contracts';
import {
  setLocalOwner,
  withDispatcherScope,
  withScope,
  withWorkerOwnerScope,
  withWorkerScope,
  type Db,
  type DbTransaction,
} from './client.js';
import { DbError } from './errors.js';
import { operations, outboxEvents, type OperationRow, type OutboxEventRow } from './schema.js';
import { camelizeRow, camelizeRows, generateOutboxId } from './utils.js';

export interface EnqueueOperationInput {
  ownerId: string;
  type: string;
  sessionId?: string | null;
  turnId?: string | null;
  runtimeGeneration?: number | null;
  maxAttempts?: number;
  availableAt?: Date | null;
  traceId?: string | null;
  operationId?: string;
  outboxId?: string;
  dedupeKey?: string;
  topic?: string;
}

export interface EnqueuedOperation {
  operation: OperationRow;
  outbox: OutboxEventRow;
  deduplicated?: true;
}

/**
 * Insert an operation and its transactional outbox row. Outbox payload is
 * intentionally limited to IDs / generation / trace ID; never include prompt,
 * conversation or credentials here.
 */
export async function enqueueOperationInTransaction(
  tx: DbTransaction,
  input: EnqueueOperationInput,
): Promise<EnqueuedOperation> {
  const operationId = input.operationId ?? generateOperationId();
  const outboxId = input.outboxId ?? generateOutboxId();
  const runtimeGeneration = input.runtimeGeneration ?? null;
  const sessionId = input.sessionId ?? null;
  const turnId = input.turnId ?? null;

  const operationValues: typeof operations.$inferInsert = {
    id: operationId,
    type: input.type,
    ownerId: input.ownerId,
    sessionId,
    turnId,
    runtimeGeneration,
    state: 'queued',
    attempts: 0,
    dedupeKey: input.dedupeKey,
    maxAttempts: input.maxAttempts ?? 5,
    ...(input.availableAt ? { availableAt: input.availableAt } : {}),
  };
  const insert = tx.insert(operations).values(operationValues);
  const operationRows =
    input.dedupeKey === undefined
      ? await insert.returning()
      : await insert
          .onConflictDoNothing({
            target: [operations.ownerId, operations.dedupeKey],
            where: sql`dedupe_key is not null and state in ('queued', 'running')`,
          })
          .returning();
  const operation = operationRows[0];
  if (!operation) {
    if (input.dedupeKey !== undefined) {
      const [existing] = await tx
        .select({ operation: operations, outbox: outboxEvents })
        .from(operations)
        .innerJoin(outboxEvents, eq(outboxEvents.operationId, operations.id))
        .where(
          and(eq(operations.ownerId, input.ownerId), eq(operations.dedupeKey, input.dedupeKey)),
        )
        .orderBy(
          sql`(${operations.state} in ('queued', 'running')) desc`,
          sql`${operations.createdAt} desc`,
          sql`${operations.id} desc`,
        )
        .limit(1);
      if (existing) return { ...existing, deduplicated: true };
    }
    throw new DbError('INTERNAL_ERROR', 'Failed to insert operation');
  }

  const payload: Record<string, unknown> = {
    operationId,
    ...(sessionId ? { sessionId } : {}),
    ...(turnId ? { turnId } : {}),
    ...(runtimeGeneration !== null ? { runtimeGeneration } : {}),
    ...(input.traceId ? { traceId: input.traceId } : {}),
  };
  const outboxRows = await tx
    .insert(outboxEvents)
    .values({
      id: outboxId,
      operationId,
      topic: input.topic ?? input.type,
      payload,
    })
    .returning();
  const outbox = outboxRows[0];
  if (!outbox) {
    throw new DbError('INTERNAL_ERROR', 'Failed to insert outbox event');
  }
  return { operation, outbox };
}

export interface ClaimOperationsOptions {
  limit?: number;
  leaseSeconds?: number;
  operationId?: string;
}

/**
 * Claim due queue work as the worker role. This transaction commits
 * immediately; the caller then processes each claimed row in a separate
 * owner-scoped transaction (never hold locks across external API calls).
 */
export async function claimOperations(
  db: Db,
  workerId: string,
  options: ClaimOperationsOptions = {},
): Promise<OperationRow[]> {
  const limit = Math.max(1, options.limit ?? 1);
  const leaseSeconds = Math.max(1, options.leaseSeconds ?? 60);
  const operationFilter = options.operationId ? sql`and id = ${options.operationId}` : sql``;
  return withWorkerScope(db, workerId, async (tx) => {
    const result = await tx.execute(sql`
      with candidate as (
        select id
        from control.operations
        where state = 'queued'
          and available_at <= now()
          ${operationFilter}
        order by available_at, id
        for update skip locked
        limit ${limit}
      )
      update control.operations as op
      set state = 'running',
          attempts = op.attempts + 1,
          lease_owner = ${workerId},
          lease_expires_at = now() + (${leaseSeconds} * interval '1 second'),
          updated_at = now()
      from candidate
      where op.id = candidate.id
        and op.state = 'queued'
      returning op.*
    `);
    return camelizeRows<OperationRow>(Array.from(result) as Record<string, unknown>[]);
  });
}

export async function claimOperation(
  db: Db,
  workerId: string,
  options: Omit<ClaimOperationsOptions, 'limit'> = {},
): Promise<OperationRow | null> {
  const rows = await claimOperations(db, workerId, { ...options, limit: 1 });
  return rows[0] ?? null;
}

type OperationExhausted = (tx: DbTransaction, operation: OperationRow) => Promise<void>;

export interface RecoverExpiredLeasesOptions {
  limit?: number;
  /** Defaults to needs_attention; requeue still degrades rows at max_attempts. */
  mode?: 'needs_attention' | 'requeue';
  retryDelayMs?: number;
  headroomMs?: number;
  error?: string;
  onExhausted?: OperationExhausted;
}

/**
 * Reaper recovery of running operations whose lease expired. The worker_id
 * GUC is required because the new row must satisfy the worker claim policy.
 */
export async function recoverExpiredLeases(
  db: Db,
  workerId: string,
  options: RecoverExpiredLeasesOptions = {},
): Promise<OperationRow[]> {
  const limit = Math.max(1, options.limit ?? 10);
  const mode = options.mode ?? 'needs_attention';
  const retryDelayMs = Math.max(0, options.retryDelayMs ?? 0);
  const totalDelayMs = retryDelayMs + Math.max(0, options.headroomMs ?? 0);
  const error = options.error ?? 'lease_expired';
  return withWorkerScope(db, workerId, async (tx) => {
    const result = await tx.execute(sql`
      with expired as (
        select id
        from control.operations
        where state = 'running'
          and lease_expires_at is not null
          and lease_expires_at <= now()
        order by lease_expires_at, id
        for update skip locked
        limit ${limit}::int
      )
      update control.operations as op
      set state = case
            when op.failure_count + 1 >= op.max_attempts or ${mode}::text = 'needs_attention'
              then 'needs_attention'
            else 'queued'
          end,
          lease_owner = ${workerId},
          failure_count = op.failure_count + 1,
          lease_expires_at = case
            when op.failure_count + 1 >= op.max_attempts or ${mode}::text = 'needs_attention'
              then null
            else now() + (${totalDelayMs}::int * interval '1 millisecond')
          end,
          available_at = case
            when op.failure_count + 1 >= op.max_attempts or ${mode}::text = 'needs_attention'
              then op.available_at
            else now() + (${retryDelayMs}::int * interval '1 millisecond')
          end,
          last_error = ${error},
          updated_at = now()
      from expired
      where op.id = expired.id
      returning op.*
    `);
    const recovered = camelizeRows<OperationRow>(Array.from(result) as Record<string, unknown>[]);
    if (options.onExhausted) {
      for (const operation of recovered) {
        if (operation.state !== 'needs_attention') continue;
        await setLocalOwner(tx, operation.ownerId);
        await options.onExhausted(tx, operation);
      }
    }
    return recovered;
  });
}

function requireOwnerScope(ownerId: string): void {
  if (ownerId.trim() === '') {
    throw new DbError('INTERNAL_ERROR', 'ownerId is required for worker operations');
  }
}

export interface CompleteOperationInput {
  ownerId: string;
  workerId: string;
  operationId: string;
  state: 'succeeded' | 'failed' | 'cancelled' | 'needs_attention';
  attempt?: number;
  onExhausted?: OperationExhausted;
  lastError?: string | null;
}

export async function completeOperation(
  db: Db,
  input: CompleteOperationInput,
): Promise<OperationRow> {
  requireOwnerScope(input.ownerId);
  return withWorkerOwnerScope(db, input.workerId, input.ownerId, async (tx) => {
    const rows = await tx
      .select()
      .from(operations)
      .where(and(eq(operations.id, input.operationId), eq(operations.ownerId, input.ownerId)))
      .for('update');
    const operation = rows[0];
    if (!operation) {
      throw new DbError('OPERATION_NOT_FOUND', `Operation ${input.operationId} not found`);
    }
    if (operation.leaseOwner !== input.workerId) {
      throw new DbError('OPERATION_LEASE_MISMATCH', 'Operation is leased by another worker', {
        operationId: input.operationId,
      });
    }
    if (operation.state !== 'running' && operation.state !== 'queued') {
      throw new DbError('ILLEGAL_TRANSITION', `Operation state ${operation.state} cannot complete`);
    }
    if (
      input.attempt !== undefined &&
      (operation.state !== 'running' ||
        operation.attempts !== input.attempt ||
        operation.leaseExpiresAt === null)
    ) {
      throw new DbError('OPERATION_LEASE_MISMATCH', 'Operation claim is no longer current');
    }
    const updated = await tx
      .update(operations)
      .set({
        state: input.state,
        leaseExpiresAt: null,
        lastError: input.lastError ?? null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(operations.id, input.operationId),
          eq(operations.ownerId, input.ownerId),
          eq(operations.leaseOwner, input.workerId),
          input.attempt === undefined ? undefined : eq(operations.attempts, input.attempt),
          input.attempt === undefined
            ? undefined
            : sql`${operations.leaseExpiresAt} > clock_timestamp()`,
        ),
      )
      .returning();
    const row = updated[0];
    if (!row) {
      throw new DbError('OPERATION_LEASE_MISMATCH', 'Operation lease lost');
    }
    if (row.state === 'needs_attention') await input.onExhausted?.(tx, row);
    return row;
  });
}

export interface RequeueOperationInput {
  ownerId: string;
  workerId: string;
  operationId: string;
  delayMs?: number;
  headroomMs?: number;
  error?: string | null;
  maxAttempts?: number;
  attempt?: number;
  waiting?: boolean;
  onExhausted?: OperationExhausted;
}

export async function requeueOperation(
  db: Db,
  input: RequeueOperationInput,
): Promise<{ operation: OperationRow; needsAttention: boolean }> {
  requireOwnerScope(input.ownerId);
  const delayMs = Math.max(0, input.delayMs ?? 0);
  const headroomMs = Math.max(0, input.headroomMs ?? 0);
  return withWorkerOwnerScope(db, input.workerId, input.ownerId, async (tx) => {
    const rows = await tx
      .select()
      .from(operations)
      .where(and(eq(operations.id, input.operationId), eq(operations.ownerId, input.ownerId)))
      .for('update');
    const operation = rows[0];
    if (!operation) {
      throw new DbError('OPERATION_NOT_FOUND', `Operation ${input.operationId} not found`);
    }
    if (operation.leaseOwner !== input.workerId) {
      throw new DbError('OPERATION_LEASE_MISMATCH', 'Operation is leased by another worker');
    }
    if (operation.state !== 'running' && operation.state !== 'queued') {
      throw new DbError('ILLEGAL_TRANSITION', `Operation state ${operation.state} cannot requeue`);
    }
    if (
      input.attempt !== undefined &&
      (operation.state !== 'running' ||
        operation.attempts !== input.attempt ||
        operation.leaseExpiresAt === null)
    ) {
      throw new DbError('OPERATION_LEASE_MISMATCH', 'Operation claim is no longer current');
    }
    const maxAttempts = input.maxAttempts ?? operation.maxAttempts;
    const failureCount = operation.failureCount + (input.waiting ? 0 : 1);
    const needsAttention = !input.waiting && failureCount >= maxAttempts;
    const updated = await tx
      .update(operations)
      .set({
        state: needsAttention ? 'needs_attention' : 'queued',
        failureCount,
        availableAt: needsAttention ? operation.availableAt : new Date(Date.now() + delayMs),
        leaseOwner: input.workerId,
        leaseExpiresAt: needsAttention ? null : new Date(Date.now() + delayMs + headroomMs),
        lastError: input.error ?? null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(operations.id, input.operationId),
          eq(operations.ownerId, input.ownerId),
          eq(operations.leaseOwner, input.workerId),
          input.attempt === undefined ? undefined : eq(operations.attempts, input.attempt),
          input.attempt === undefined
            ? undefined
            : sql`${operations.leaseExpiresAt} > clock_timestamp()`,
        ),
      )
      .returning();
    const row = updated[0];
    if (!row) {
      throw new DbError('OPERATION_LEASE_MISMATCH', 'Operation lease lost');
    }
    if (needsAttention) await input.onExhausted?.(tx, row);
    return { operation: row, needsAttention };
  });
}

export async function cancelQueuedOperationInTransaction(
  tx: DbTransaction,
  input: { ownerId: string; operationId: string },
): Promise<OperationRow | null> {
  const rows = await tx
    .update(operations)
    .set({ state: 'cancelled', leaseExpiresAt: null, updatedAt: new Date() })
    .where(
      and(
        eq(operations.id, input.operationId),
        eq(operations.ownerId, input.ownerId),
        eq(operations.state, 'queued'),
      ),
    )
    .returning();
  return rows[0] ?? null;
}

export async function cancelQueuedOperationsForTurnInTransaction(
  tx: DbTransaction,
  input: { ownerId: string; turnId: string; types?: string[] },
): Promise<OperationRow[]> {
  const conditions = [
    eq(operations.ownerId, input.ownerId),
    eq(operations.turnId, input.turnId),
    eq(operations.state, 'queued'),
  ];
  if (input.types && input.types.length > 0) {
    conditions.push(inArray(operations.type, input.types));
  }
  return tx
    .update(operations)
    .set({ state: 'cancelled', leaseExpiresAt: null, updatedAt: new Date() })
    .where(and(...conditions))
    .returning();
}

export interface OutboxDispatchItem {
  id: string;
  operationId: string;
  topic: string;
  payload: Record<string, unknown>;
  publishAttempts: number;
  deliveryGeneration: number;
  availableAt: Date;
}

/**
 * Dispatcher step 1 (no external call inside): list due unpublished outbox
 * rows. Publish the returned messages after this transaction commits.
 */
export async function listDueOutbox(
  db: Db,
  options: { limit?: number } = {},
): Promise<OutboxDispatchItem[]> {
  const limit = Math.max(1, options.limit ?? 20);
  return withDispatcherScope(db, async (tx) => {
    const result = await tx.execute(sql`
      select
        oe.id,
        oe.operation_id,
        oe.topic,
        oe.payload,
        oe.publish_attempts,
        oe.delivery_generation,
        op.available_at
      from control.outbox_events as oe
      join control.operations as op on op.id = oe.operation_id
      where oe.published_at is null
        and op.available_at <= now()
      order by oe.created_at, oe.id
      limit ${limit}
    `);
    return camelizeRows<OutboxDispatchItem>(Array.from(result) as Record<string, unknown>[]);
  });
}

/**
 * Dispatcher step 2: record publish result in a fresh transaction. The
 * publish_outbox_id GUC makes only the targeted unpublished row visible to
 * the UPDATE new-row policy check.
 */
export async function markOutboxPublished(
  db: Db,
  outboxId: string,
  result: { success: boolean; error?: string | null },
): Promise<OutboxEventRow | null> {
  const lastError = result.success ? null : (result.error ?? 'publish_failed');
  return withScope(
    db,
    { role: 'dispatcher', ownerId: '', publishOutboxId: outboxId },
    async (tx) => {
      const updated = await tx.execute(sql`
        update control.outbox_events
        set published_at = case when ${result.success} then now() else published_at end,
            publish_attempts = publish_attempts + 1,
            last_error = ${lastError}
        where id = ${outboxId}
          and published_at is null
        returning *
      `);
      const rows = Array.from(updated) as Record<string, unknown>[];
      return rows[0] ? camelizeRow<OutboxEventRow>(rows[0]) : null;
    },
  );
}

/**
 * Reaper recovery: reset a published outbox row linked to stale queued or
 * expired-running work back to unpublished so it can be republished with the
 * same operationId idempotency key.
 */
export class OperationRepository {
  constructor(private readonly db: Db) {}

  claim(
    workerId: string,
    options: Omit<ClaimOperationsOptions, 'limit'> = {},
  ): Promise<OperationRow | null> {
    return claimOperation(this.db, workerId, options);
  }

  claimMany(workerId: string, options: ClaimOperationsOptions = {}): Promise<OperationRow[]> {
    return claimOperations(this.db, workerId, options);
  }

  recoverExpired(
    workerId: string,
    options: RecoverExpiredLeasesOptions = {},
  ): Promise<OperationRow[]> {
    return recoverExpiredLeases(this.db, workerId, options);
  }

  complete(input: CompleteOperationInput): Promise<OperationRow> {
    return completeOperation(this.db, input);
  }

  requeue(
    input: RequeueOperationInput,
  ): Promise<{ operation: OperationRow; needsAttention: boolean }> {
    return requeueOperation(this.db, input);
  }

  listDueOutbox(options: { limit?: number } = {}): Promise<OutboxDispatchItem[]> {
    return listDueOutbox(this.db, options);
  }

  markOutboxPublished(
    outboxId: string,
    result: { success: boolean; error?: string | null },
  ): Promise<OutboxEventRow | null> {
    return markOutboxPublished(this.db, outboxId, result);
  }

  republishStaleOutbox(input: {
    ownerId: string;
    workerId: string;
    operationId: string;
    error?: string;
  }): Promise<OutboxEventRow | null> {
    return republishStaleOutbox(this.db, input);
  }
}

export async function republishStaleOutbox(
  db: Db,
  input: {
    ownerId: string;
    workerId: string;
    operationId: string;
    error?: string;
    newDelivery?: boolean;
  },
): Promise<OutboxEventRow | null> {
  requireOwnerScope(input.ownerId);
  return withWorkerOwnerScope(db, input.workerId, input.ownerId, async (tx) => {
    const result = await tx.execute(sql`
      update control.outbox_events as oe
      set published_at = null,
          delivery_generation = oe.delivery_generation + ${input.newDelivery ? 1 : 0}::integer,
          last_error = coalesce(oe.last_error, ${input.error ?? 'stale_published'})
      where oe.operation_id = ${input.operationId}
        and oe.published_at is not null
        and exists (
          select 1
          from control.operations as op
          where op.id = oe.operation_id
            and op.owner_id = ${input.ownerId}
            and (
              (op.state = 'queued' and op.available_at <= now())
              or (
                op.state = 'running'
                and op.lease_expires_at is not null
                and op.lease_expires_at <= now()
              )
            )
        )
      returning oe.*
    `);
    const rows = Array.from(result) as Record<string, unknown>[];
    return rows[0] ? camelizeRow<OutboxEventRow>(rows[0]) : null;
  });
}
