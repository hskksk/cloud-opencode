import { and, eq, sql } from 'drizzle-orm';
import {
  camelizeRow,
  enqueueOperationInTransaction,
  managedSessions,
  recoverExpiredLeases,
  purgeExpiredMessageCache,
  republishStaleOutbox,
  withAppOwnerScope,
  withWorkerScope,
  type Db,
  type RecoverExpiredLeasesOptions,
  type DbTransaction,
  type OutboxEventRow,
} from '@cloud-opencode/db';
import type { RuntimeProvider } from '@cloud-opencode/runtime-provider';
import type { ControlPlaneConfig } from '../config.js';
import { dispatchDueOutbox, type OutboxPublisher } from '../outbox/publisher.js';
import { safeErrorSummary, type Logger } from '../util/errors.js';

import { recoverScopedSessions, scanScopedOrphans } from './scoped-reaper.js';

export interface ReaperOptions {
  readonly db: Db;
  readonly config: ControlPlaneConfig;
  readonly workerId: string;
  readonly outboxPublisher: OutboxPublisher;
  readonly runtimes: RuntimeProvider;
  readonly logger?: Logger;
  readonly onExhausted?: RecoverExpiredLeasesOptions['onExhausted'];
}

export interface ReaperRunInput {
  readonly limit?: number;
  readonly workerId?: string;
  readonly now?: Date;
}

export interface ReaperRunSummary {
  readonly workerId: string;
  readonly now: string;
  readonly dispatchedOutbox: { attempted: number; published: number; failed: number };
  readonly recoveredLeases: number;
  readonly republishedStaleOutbox: number;
  readonly staleOutboxPublishFailed: number;
  readonly expiredTurnEvents: number;
  readonly expiredIdempotencyKeys: number;
  readonly recoveredTurns: number;
  readonly recoveryRequiredTurns: number;
  readonly scheduledRuntimeStops: number;
  readonly scheduledDeletes: number;
  readonly purgedTombstones: number;
  readonly errors: readonly string[];
}

interface SessionCandidate {
  id: string;
  ownerId: string;
}

interface TombstoneCandidate {
  id: string;
  ownerId: string;
}

export class DefaultReaperService {
  private readonly db: Db;
  private readonly config: ControlPlaneConfig;
  private readonly workerId: string;
  private readonly outboxPublisher: OutboxPublisher;
  private readonly runtimes: RuntimeProvider;
  private readonly onExhausted: ReaperOptions['onExhausted'];
  private readonly logger: Logger;

  constructor(options: ReaperOptions) {
    this.db = options.db;
    this.config = options.config;
    this.workerId = options.workerId;
    this.outboxPublisher = options.outboxPublisher;
    this.runtimes = options.runtimes;
    this.onExhausted = options.onExhausted;
    this.logger = options.logger ?? {};
  }

  private get jitterMs(): number {
    return this.config.reaperJitterMs ?? 60_000;
  }

  private get staleQueueMs(): number {
    return (this.config.reaperStaleQueueMs ?? 5 * 60_000) + this.jitterMs;
  }

  private get stalledResourceMs(): number {
    return (this.config.reaperStalledResourceMs ?? 5 * 60_000) + this.jitterMs;
  }

  private get tombstoneRetentionMs(): number {
    return this.config.reaperTombstoneRetentionMs ?? 30 * 24 * 60 * 60 * 1000;
  }

  async runOnce(input: ReaperRunInput = {}): Promise<ReaperRunSummary> {
    const now = input.now ?? new Date();
    const limit = Math.max(1, Math.min(input.limit ?? 50, 200));
    const workerId = input.workerId ?? this.workerId;
    const errors: string[] = [];

    let recoveredLeases = 0;
    try {
      const recovered = await recoverExpiredLeases(this.db, workerId, {
        limit,
        mode: 'requeue',
        retryDelayMs: this.config.workerRetryDelayMs,
        headroomMs: this.jitterMs,
        error: 'lease_expired',
        onExhausted: this.onExhausted,
      });
      recoveredLeases = recovered.length;
    } catch (error) {
      errors.push(`recover_leases:${safeErrorSummary(error)}`);
    }

    let republishedStaleOutbox = 0;
    let staleOutboxPublishFailed = 0;
    try {
      const result = await this.republishStaleQueuedOutbox(workerId, now, limit);
      republishedStaleOutbox = result.published;
      staleOutboxPublishFailed = result.failed;
    } catch (error) {
      errors.push(`republish_stale_outbox:${safeErrorSummary(error)}`);
    }

    let dispatchedOutbox = { attempted: 0, published: 0, failed: 0 };
    try {
      const dispatched = await dispatchDueOutbox({
        db: this.db,
        publisher: this.outboxPublisher,
        limit,
      });
      dispatchedOutbox = {
        attempted: dispatched.attempted,
        published: dispatched.published,
        failed: dispatched.failed,
      };
    } catch (error) {
      errors.push(`dispatch_outbox:${safeErrorSummary(error)}`);
    }

    let expiredTurnEvents = 0;
    let expiredIdempotencyKeys = 0;
    try {
      const gc = await this.gcExpiredRows(workerId, limit);
      expiredTurnEvents = gc.turnEvents;
      expiredIdempotencyKeys = gc.idempotencyKeys;
      await purgeExpiredMessageCache(this.db, limit);
    } catch (error) {
      errors.push(`ttl_gc:${safeErrorSummary(error)}`);
    }

    let recoveredTurns = 0;
    let recoveryRequiredTurns = 0;
    let scheduledRuntimeStops = 0;
    {
      const publish = async (outbox: OutboxEventRow) => {
        const result = await this.outboxPublisher.publish(outbox);
        if (result.status === 'failed') errors.push('publish_scoped_reaper_outbox');
        return result;
      };
      try {
        const result = await recoverScopedSessions({ db: this.db, workerId, now, limit, publish });
        recoveredTurns = result.scheduled;
        recoveryRequiredTurns = result.blocked;
        this.logger.info?.('scoped_reaper_health', {
          overdue: result.overdue,
          blocked: result.blocked,
          dirty: result.dirty,
        });
      } catch (error) {
        errors.push(`recover_scoped_turns:${safeErrorSummary(error)}`);
      }
      try {
        scheduledRuntimeStops = await scanScopedOrphans({
          db: this.db,
          workerId,
          runtimeProvider: this.runtimes,
          config: this.config,
          now,
          limit,
          publish,
        });
      } catch (error) {
        errors.push(`recover_scoped_orphans:${safeErrorSummary(error)}`);
      }
    }

    let scheduledDeletes = 0;
    try {
      scheduledDeletes = await this.recoverStalledDeletes(workerId, now, limit);
    } catch (error) {
      errors.push(`recover_deletes:${safeErrorSummary(error)}`);
    }

    let purgedTombstones = 0;
    try {
      purgedTombstones = await this.gcTombstones(workerId, now, limit);
    } catch (error) {
      errors.push(`gc_tombstones:${safeErrorSummary(error)}`);
    }

    if (errors.length === 0 && dispatchedOutbox.failed === 0 && staleOutboxPublishFailed === 0) {
      try {
        await withWorkerScope(this.db, workerId, (tx) =>
          tx.execute(sql`
          update control.reaper_scan set last_success_at = clock_timestamp() where id = 1
        `),
        );
      } catch (error) {
        errors.push(`record_reaper_success:${safeErrorSummary(error)}`);
      }
    }

    const summary: ReaperRunSummary = {
      workerId,
      now: now.toISOString(),
      dispatchedOutbox,
      recoveredLeases,
      republishedStaleOutbox,
      staleOutboxPublishFailed,
      expiredTurnEvents,
      expiredIdempotencyKeys,
      recoveredTurns,
      recoveryRequiredTurns,
      scheduledRuntimeStops,
      scheduledDeletes,
      purgedTombstones,
      errors,
    };
    if (errors.length > 0) {
      this.logger.warn?.('reaper_run_completed_with_errors', {
        workerId,
        errors,
      });
    }
    return summary;
  }

  private async republishStaleQueuedOutbox(
    workerId: string,
    now: Date,
    limit: number,
  ): Promise<{ published: number; failed: number }> {
    const threshold = new Date(now.getTime() - this.staleQueueMs);
    const rows = await withWorkerScope(this.db, workerId, async (tx) => {
      const result = await tx.execute(sql`
        select op.id as operation_id, op.owner_id, oe.id as outbox_id
        from control.operations as op
        join control.outbox_events as oe on oe.operation_id = op.id
        where op.state = 'queued'
          and op.available_at <= ${threshold.toISOString()}::timestamptz
          and oe.published_at is not null
        order by op.available_at, op.id
        limit ${limit}
      `);
      return Array.from(result).map((row) =>
        camelizeRow<{ operationId: string; ownerId: string; outboxId: string }>(
          row as Record<string, unknown>,
        ),
      );
    });
    let published = 0;
    let failed = 0;
    for (const row of rows) {
      const reset = await republishStaleOutbox(this.db, {
        ownerId: row.ownerId,
        workerId,
        operationId: row.operationId,
        error: 'stale_queued_message',
        newDelivery: true,
      });
      if (!reset) continue;
      try {
        const result = await this.outboxPublisher.publish({
          ...reset,
          publishedAt: null,
        });
        if (result.status === 'published') published += 1;
        else if (result.status === 'failed') failed += 1;
      } catch {
        failed += 1;
      }
    }
    return { published, failed };
  }

  private async gcExpiredRows(
    workerId: string,
    limit: number,
  ): Promise<{ turnEvents: number; idempotencyKeys: number }> {
    return withWorkerScope(this.db, workerId, async (tx) => {
      const deletedEvents = await tx.execute(sql`
        with doomed as (
          select turn_id, seq
          from control.turn_events
          where expires_at is not null
            and expires_at <= now()
          order by expires_at, turn_id, seq
          limit ${limit}
        )
        delete from control.turn_events as te
        using doomed
        where te.turn_id = doomed.turn_id
          and te.seq = doomed.seq
        returning te.turn_id
      `);
      const deletedKeys = await tx.execute(sql`
        with doomed as (
          select owner_id, method, path, key
          from control.idempotency_keys
          where expires_at <= now()
          order by expires_at, owner_id, method, path, key
          limit ${limit}
        )
        delete from control.idempotency_keys as k
        using doomed
        where k.owner_id = doomed.owner_id
          and k.method = doomed.method
          and k.path = doomed.path
          and k.key = doomed.key
        returning k.key
      `);
      return {
        turnEvents: Array.from(deletedEvents).length,
        idempotencyKeys: Array.from(deletedKeys).length,
      };
    });
  }

  private async readCrossOwnerRows<T>(
    workerId: string,
    now: Date,
    query: ReturnType<typeof sql>,
  ): Promise<T[]> {
    const stalledCutoff = new Date(now.getTime() - this.stalledResourceMs).toISOString();
    const tombstoneCutoff = new Date(now.getTime() - this.tombstoneRetentionMs).toISOString();
    return withWorkerScope(this.db, workerId, async (tx) => {
      await tx.execute(sql`
        select
          set_config('control.reaper_stalled_cutoff', ${stalledCutoff}, true),
          set_config('control.reaper_tombstone_cutoff', ${tombstoneCutoff}, true)
      `);
      const result = await tx.execute(query);
      return Array.from(result).map((row) => camelizeRow<T>(row as Record<string, unknown>));
    });
  }

  private async recoverStalledDeletes(workerId: string, now: Date, limit: number): Promise<number> {
    const candidates = await this.readCrossOwnerRows<SessionCandidate>(
      workerId,
      now,
      sql`
      select s.id, s.owner_id
      from control.managed_sessions as s
      join control.volumes as v
        on v.session_id = s.id and v.owner_id = s.owner_id
      where s.deleting_at is not null
        and s.deleting_at
            <= current_setting('control.reaper_stalled_cutoff', true)::timestamptz
        and v.state <> 'deleted'
        and not exists (
          select 1
          from control.operations as o
          where o.session_id = s.id
            and o.owner_id = s.owner_id
            and o.type = 'session.delete'
            and o.state in ('queued', 'running', 'succeeded')
        )
      order by s.deleting_at, s.id
      limit ${limit}
    `,
    );
    let scheduled = 0;
    for (const candidate of candidates) {
      const outbox = await withAppOwnerScope(this.db, candidate.ownerId, async (tx) => {
        const sessionRows = await tx
          .select()
          .from(managedSessions)
          .where(
            and(
              eq(managedSessions.id, candidate.id),
              eq(managedSessions.ownerId, candidate.ownerId),
            ),
          )
          .for('update');
        const session = sessionRows[0];
        if (!session || session.deletingAt === null) return null;
        const existing = await tx.execute(sql`
          select id
          from control.operations
          where owner_id = ${candidate.ownerId}
            and session_id = ${candidate.id}
            and type = 'session.delete'
            and state in ('queued', 'running', 'succeeded')
          limit 1
        `);
        if (Array.from(existing).length > 0) return null;
        const enqueued = await enqueueOperationInTransaction(tx, {
          ownerId: candidate.ownerId,
          type: 'session.delete',
          sessionId: candidate.id,
          runtimeGeneration: null,
          maxAttempts: this.config.workerMaxAttempts,
        });
        return enqueued.outbox;
      });
      if (outbox !== null) {
        try {
          await this.outboxPublisher.publish(outbox);
        } catch {
          // Dispatcher retries the unpublished outbox row.
        }
        scheduled += 1;
      }
    }
    return scheduled;
  }

  private async gcTombstones(workerId: string, now: Date, limit: number): Promise<number> {
    const cutoff = new Date(now.getTime() - this.tombstoneRetentionMs);
    const candidates = await this.readCrossOwnerRows<TombstoneCandidate>(
      workerId,
      now,
      sql`
      select s.id, s.owner_id
      from control.managed_sessions as s
      where s.deleting_at is not null
        and s.deleting_at
            <= current_setting('control.reaper_tombstone_cutoff', true)::timestamptz
        and coalesce(
          (select v.state from control.volumes as v
           where v.session_id = s.id and v.owner_id = s.owner_id),
          'deleted'
        ) = 'deleted'
        and not exists (
          select 1
          from control.runtimes as r
          where r.session_id = s.id
            and r.owner_id = s.owner_id
            and r.state <> 'stopped'
        )
        and not exists (
          select 1
          from control.operations as o
          where o.session_id = s.id
            and o.owner_id = s.owner_id
            and o.state in ('queued', 'running')
        )
      order by s.deleting_at, s.id
      limit ${limit}
    `,
    );
    let purged = 0;
    for (const candidate of candidates) {
      const purgedCandidate = await withAppOwnerScope(this.db, candidate.ownerId, async (tx) => {
        const sessionRows = await tx
          .select({ id: managedSessions.id })
          .from(managedSessions)
          .where(
            and(
              eq(managedSessions.id, candidate.id),
              eq(managedSessions.ownerId, candidate.ownerId),
            ),
          )
          .for('update');
        if (sessionRows.length === 0) return false;
        // Worker-visible policies can hide live runtimes, active turns or
        // operations of deleting sessions (under-visibility). Re-check every
        // purge precondition in owner scope before physically deleting rows.
        const eligible = await tx.execute(sql`
          select 1
          from control.managed_sessions as s
          where s.id = ${candidate.id}
            and s.owner_id = ${candidate.ownerId}
            and s.deleting_at is not null
            and s.deleting_at <= ${cutoff.toISOString()}::timestamptz
            and coalesce(
              (select v.state from control.volumes as v
               where v.session_id = s.id and v.owner_id = s.owner_id),
              'deleted'
            ) = 'deleted'
            and not exists (
              select 1
              from control.runtimes as r
              where r.session_id = s.id
                and r.owner_id = s.owner_id
                and r.state <> 'stopped'
            )
            and not exists (
              select 1
              from control.operations as o
              where o.session_id = s.id
                and o.owner_id = s.owner_id
                and o.state in ('queued', 'running')
            )
            and not exists (
              select 1
              from control.turns as t
              where t.session_id = s.id
                and t.owner_id = s.owner_id
                and t.status in ('pending', 'running', 'aborting')
            )
          limit 1
        `);
        if (Array.from(eligible).length === 0) return false;
        await purgeTombstoneInTransaction(tx, candidate.ownerId, candidate.id);
        return true;
      });
      if (purgedCandidate) purged += 1;
    }
    return purged;
  }
}

async function purgeTombstoneInTransaction(
  tx: DbTransaction,
  ownerId: string,
  sessionId: string,
): Promise<void> {
  await tx
    .update(managedSessions)
    .set({
      activeTurnId: null,
      currentRuntimeId: null,
      recoverTurnId: null,
      updatedAt: new Date(),
    })
    .where(and(eq(managedSessions.id, sessionId), eq(managedSessions.ownerId, ownerId)));
  await tx.execute(sql`
    delete from control.outbox_events as oe
    using control.operations as op
    where oe.operation_id = op.id
      and op.session_id = ${sessionId}
      and op.owner_id = ${ownerId}
  `);
  await tx.execute(sql`
    delete from control.operations
    where session_id = ${sessionId}
      and owner_id = ${ownerId}
  `);
  await tx.execute(sql`
    delete from control.turn_events
    where session_id = ${sessionId}
      and owner_id = ${ownerId}
  `);
  await tx.execute(sql`
    delete from control.turn_reconciliations
    where session_id = ${sessionId}
      and owner_id = ${ownerId}
  `);
  await tx.execute(
    sql`delete from control.message_cache where session_id = ${sessionId} and owner_id = ${ownerId}`,
  );
  await tx.execute(sql`
    delete from control.turns
    where session_id = ${sessionId}
      and owner_id = ${ownerId}
  `);
  await tx.execute(sql`
    delete from control.runtimes
    where session_id = ${sessionId}
      and owner_id = ${ownerId}
  `);
  await tx.execute(sql`
    delete from control.volumes
    where session_id = ${sessionId}
      and owner_id = ${ownerId}
  `);
  await tx.execute(sql`
    delete from control.managed_sessions
    where id = ${sessionId}
      and owner_id = ${ownerId}
  `);
}
