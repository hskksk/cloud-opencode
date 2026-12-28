import { and, eq, sql } from 'drizzle-orm';
import {
  camelizeRow,
  enqueueOperationInTransaction,
  managedSessions,
  recoverExpiredLeases,
  purgeExpiredMessageCache,
  republishStaleOutbox,
  runtimes,
  turns,
  volumes,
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
import { errorCode, safeErrorSummary, type Logger } from '../util/errors.js';
import { AgentHttpError } from './runtime-agent-client.js';
import type { RuntimeShutdownService } from './runtime-shutdown.js';
import type { TurnLifecycleService } from './turn-lifecycle.js';

import { recoverScopedSessions, scanScopedOrphans } from './scoped-reaper.js';

export interface ReaperOptions {
  readonly db: Db;
  readonly config: ControlPlaneConfig;
  readonly workerId: string;
  readonly outboxPublisher: OutboxPublisher;
  readonly runtimes: RuntimeProvider;
  readonly runtimeShutdown: RuntimeShutdownService;
  readonly turnLifecycle: TurnLifecycleService;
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
  readonly observedAliveRuntimes: number;
  readonly purgedTombstones: number;
  readonly errors: readonly string[];
}

interface TurnCandidate {
  id: string;
  sessionId: string;
  ownerId: string;
  status: string;
  dispatchState: string;
  reconcileDeadline: Date | null;
  startedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  runtimeId: string | null;
  runtimeState: string | null;
  heartbeatAt: Date | null;
  runtimeUpdatedAt: Date | null;
}

interface RuntimeCandidate {
  id: string;
  sessionId: string;
  ownerId: string;
  generation: number;
  state: string;
  heartbeatStale: boolean;
  idleExpired: boolean;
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
  private readonly runtimeShutdown: RuntimeShutdownService;
  private readonly turnLifecycle: TurnLifecycleService;
  private readonly logger: Logger;

  constructor(options: ReaperOptions) {
    this.db = options.db;
    this.config = options.config;
    this.workerId = options.workerId;
    this.outboxPublisher = options.outboxPublisher;
    this.runtimes = options.runtimes;
    this.onExhausted = options.onExhausted;
    this.runtimeShutdown = options.runtimeShutdown;
    this.turnLifecycle = options.turnLifecycle;
    this.logger = options.logger ?? {};
  }

  private get jitterMs(): number {
    return this.config.reaperJitterMs ?? 60_000;
  }

  private get staleQueueMs(): number {
    return (this.config.reaperStaleQueueMs ?? 5 * 60_000) + this.jitterMs;
  }

  private get heartbeatTimeoutMs(): number {
    return this.config.reaperHeartbeatTimeoutMs ?? 5 * 60_000;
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
    let observedAliveRuntimes = 0;
    let scheduledRuntimeStops = 0;
    if (this.config.sandboxMode === 'scoped') {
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
    } else {
      try {
        const turnsResult = await this.recoverStalledTurns(workerId, now, limit);
        recoveredTurns = turnsResult.recovered;
        recoveryRequiredTurns = turnsResult.recoveryRequired;
        observedAliveRuntimes += turnsResult.observedAlive;
        if (turnsResult.errors.length > 0) errors.push(...turnsResult.errors);
      } catch (error) {
        errors.push(`recover_turns:${safeErrorSummary(error)}`);
      }

      try {
        const runtimeResult = await this.recoverStalledRuntimes(workerId, now, limit);
        scheduledRuntimeStops = runtimeResult.scheduled;
        observedAliveRuntimes += runtimeResult.observedAlive;
        if (runtimeResult.errors.length > 0) errors.push(...runtimeResult.errors);
      } catch (error) {
        errors.push(`recover_runtimes:${safeErrorSummary(error)}`);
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

    if (
      this.config.sandboxMode === 'scoped' &&
      errors.length === 0 &&
      dispatchedOutbox.failed === 0 &&
      staleOutboxPublishFailed === 0
    ) {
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
      observedAliveRuntimes,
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
        newDelivery: this.config.sandboxMode === 'scoped',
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

  private reaperScope(now: Date): {
    at: string;
    heartbeatCutoff: string;
    stalledCutoff: string;
    reconcileCutoff: string;
    turnCutoff: string;
    tombstoneCutoff: string;
  } {
    const reconcileTimeoutMs = this.config.promptReconcileTimeoutMs ?? 300_000;
    const turnTimeoutMs = this.config.turnTimeoutMs ?? 3_600_000;
    return {
      at: now.toISOString(),
      heartbeatCutoff: new Date(now.getTime() - this.heartbeatTimeoutMs).toISOString(),
      stalledCutoff: new Date(now.getTime() - this.stalledResourceMs).toISOString(),
      reconcileCutoff: new Date(now.getTime() - reconcileTimeoutMs).toISOString(),
      turnCutoff: new Date(now.getTime() - turnTimeoutMs).toISOString(),
      tombstoneCutoff: new Date(now.getTime() - this.tombstoneRetentionMs).toISOString(),
    };
  }

  private async readCrossOwnerRows<T>(
    workerId: string,
    now: Date,
    query: ReturnType<typeof sql>,
  ): Promise<T[]> {
    const scope = this.reaperScope(now);
    return withWorkerScope(this.db, workerId, async (tx) => {
      await tx.execute(sql`
        select
          set_config('control.reaper_at', ${scope.at}, true),
          set_config('control.reaper_heartbeat_cutoff', ${scope.heartbeatCutoff}, true),
          set_config('control.reaper_stalled_cutoff', ${scope.stalledCutoff}, true),
          set_config('control.reaper_reconcile_cutoff', ${scope.reconcileCutoff}, true),
          set_config('control.reaper_turn_cutoff', ${scope.turnCutoff}, true),
          set_config('control.reaper_tombstone_cutoff', ${scope.tombstoneCutoff}, true)
      `);
      const result = await tx.execute(query);
      return Array.from(result).map((row) => camelizeRow<T>(row as Record<string, unknown>));
    });
  }

  private async recoverStalledTurns(
    workerId: string,
    now: Date,
    limit: number,
  ): Promise<{
    recovered: number;
    recoveryRequired: number;
    observedAlive: number;
    errors: string[];
  }> {
    const reconcileTimeoutMs = this.config.promptReconcileTimeoutMs ?? 300_000;
    const turnTimeoutMs = this.config.turnTimeoutMs ?? 3_600_000;
    const candidates = await this.readCrossOwnerRows<TurnCandidate>(
      workerId,
      now,
      sql`
      select
        t.id, t.session_id, t.owner_id, t.status, t.dispatch_state,
        t.reconcile_deadline, t.started_at, t.created_at, t.updated_at,
        coalesce(t.runtime_id, s.current_runtime_id) as runtime_id,
        r.state as runtime_state, r.heartbeat_at,
        r.updated_at as runtime_updated_at
      from control.turns as t
      join control.managed_sessions as s
        on s.id = t.session_id and s.owner_id = t.owner_id
      left join control.runtimes as r
        on r.id = coalesce(t.runtime_id, s.current_runtime_id)
       and r.owner_id = t.owner_id
      where t.status in ('pending', 'running', 'aborting')
        and s.deleting_at is null
        and (
          (
            t.reconcile_deadline is not null
            and t.reconcile_deadline
                <= current_setting('control.reaper_at', true)::timestamptz
          )
          or (
            t.reconcile_deadline is null
            and (
              t.status = 'aborting'
              or (t.status = 'pending' and t.dispatch_state = 'reconciling')
            )
            and t.updated_at
                <= current_setting('control.reaper_reconcile_cutoff', true)::timestamptz
          )
          or coalesce(t.started_at, t.created_at)
             <= current_setting('control.reaper_turn_cutoff', true)::timestamptz
          or (
            r.id is not null
            and (
              (
                r.state in ('ready', 'busy', 'starting')
                and coalesce(r.heartbeat_at, r.updated_at)
                    <= current_setting('control.reaper_heartbeat_cutoff', true)::timestamptz
              )
              or r.state in ('stopping', 'error', 'stopped')
            )
          )
        )
      order by t.updated_at, t.id
      limit ${limit}
    `,
    );

    let recovered = 0;
    let recoveryRequired = 0;
    let observedAlive = 0;
    const errors: string[] = [];
    const heartbeatCutoff = now.getTime() - this.heartbeatTimeoutMs;
    for (const candidate of candidates) {
      try {
        const reconcileExpired =
          candidate.reconcileDeadline !== null &&
          candidate.reconcileDeadline.getTime() <= now.getTime();
        const fallbackReconcileExpired =
          (candidate.status === 'aborting' ||
            (candidate.status === 'pending' && candidate.dispatchState === 'reconciling')) &&
          candidate.updatedAt.getTime() + reconcileTimeoutMs <= now.getTime();
        const timedOut =
          (candidate.startedAt ?? candidate.createdAt).getTime() + turnTimeoutMs <= now.getTime();
        const heartbeatStale =
          candidate.runtimeId !== null &&
          (candidate.heartbeatAt ?? candidate.runtimeUpdatedAt) !== null &&
          (candidate.heartbeatAt ?? candidate.runtimeUpdatedAt)!.getTime() <= heartbeatCutoff;
        const runtimeDead =
          candidate.runtimeState === 'stopping' ||
          candidate.runtimeState === 'error' ||
          candidate.runtimeState === 'stopped';

        let action: {
          reason: string;
          terminateAs: 'abort' | 'failure';
          failureReason: 'internal_error' | 'turn_timeout' | 'runtime_crashed';
          details: Record<string, unknown>;
        } | null = null;

        if (candidate.status === 'aborting' && (reconcileExpired || fallbackReconcileExpired)) {
          action = {
            reason: 'abort_confirmation_timeout',
            terminateAs: 'abort',
            failureReason: 'internal_error',
            details: { code: 'abort_confirmation_timeout' },
          };
        } else if (
          candidate.status === 'pending' &&
          candidate.dispatchState === 'reconciling' &&
          (reconcileExpired || fallbackReconcileExpired)
        ) {
          action = {
            reason: 'prompt_dispatch_timeout',
            terminateAs: 'failure',
            failureReason: 'internal_error',
            details: { code: 'prompt_dispatch_unknown' },
          };
        } else if (timedOut) {
          action = {
            reason: 'turn_timeout',
            terminateAs: 'failure',
            failureReason: 'turn_timeout',
            details: { code: 'turn_timeout' },
          };
        } else if (heartbeatStale || runtimeDead) {
          const liveness = await this.checkRuntimeLiveness(
            candidate.ownerId,
            candidate.sessionId,
            candidate.runtimeId,
          );
          if (liveness === 'alive' && !runtimeDead) {
            await this.observeHeartbeat(
              candidate.ownerId,
              candidate.sessionId,
              candidate.runtimeId!,
            );
            observedAlive += 1;
            continue;
          }
          if (liveness === 'unknown') continue;
          action = {
            reason: 'runtime_heartbeat_missing',
            terminateAs: 'failure',
            failureReason: 'runtime_crashed',
            details: { code: 'runtime_heartbeat_missing', liveness },
          };
        }

        if (action === null) continue;
        const outcome = await this.turnLifecycle.reconcileAndTerminalize({
          ownerId: candidate.ownerId,
          sessionId: candidate.sessionId,
          turnId: candidate.id,
          reason: action.reason,
          terminateAs: action.terminateAs,
          failureReason: action.failureReason,
          executionFailureReason: action.failureReason,
          details: action.details,
          beforeTerminal: async () => {
            await this.runtimeShutdown.forceStopRuntime({
              ownerId: candidate.ownerId,
              sessionId: candidate.sessionId,
              runtimeId: candidate.runtimeId,
            });
          },
        });
        recovered += 1;
        if (outcome.recoveryRequired) recoveryRequired += 1;
      } catch (error) {
        errors.push(`turn:${candidate.id}:${safeErrorSummary(error)}`);
      }
    }
    return { recovered, recoveryRequired, observedAlive, errors };
  }

  private async recoverStalledRuntimes(
    workerId: string,
    now: Date,
    limit: number,
  ): Promise<{ scheduled: number; observedAlive: number; errors: string[] }> {
    const candidates = await this.readCrossOwnerRows<RuntimeCandidate>(
      workerId,
      now,
      sql`
      select
        r.id, r.session_id, r.owner_id, r.generation, r.state,
        (
          r.state in ('ready', 'busy', 'starting')
          and coalesce(r.heartbeat_at, r.updated_at)
              <= current_setting('control.reaper_heartbeat_cutoff', true)::timestamptz
        ) as heartbeat_stale,
        (
          r.state = 'ready'
          and r.idle_deadline is not null
          and r.idle_deadline <= current_setting('control.reaper_at', true)::timestamptz
        ) as idle_expired
      from control.runtimes as r
      join control.managed_sessions as s
        on s.id = r.session_id and s.owner_id = r.owner_id
      where s.deleting_at is null
        and r.state <> 'stopped'
        and not exists (
          select 1
          from control.turns as t
          where t.session_id = r.session_id
            and t.owner_id = r.owner_id
            and t.status in ('pending', 'running', 'aborting')
        )
        and (
          r.state in ('error', 'busy')
          or (
            r.state = 'ready'
            and (
              (
                r.idle_deadline is not null
                and r.idle_deadline <= current_setting('control.reaper_at', true)::timestamptz
              )
              or coalesce(r.heartbeat_at, r.updated_at)
                 <= current_setting('control.reaper_heartbeat_cutoff', true)::timestamptz
            )
          )
          or (
            r.state = 'starting'
            and r.updated_at
                <= current_setting('control.reaper_heartbeat_cutoff', true)::timestamptz
          )
          or (
            r.state = 'stopping'
            and r.updated_at
                <= current_setting('control.reaper_stalled_cutoff', true)::timestamptz
          )
        )
      order by r.updated_at, r.id
      limit ${limit}
    `,
    );

    let scheduled = 0;
    let observedAlive = 0;
    const errors: string[] = [];
    for (const candidate of candidates) {
      try {
        if (candidate.state === 'ready' && candidate.heartbeatStale && !candidate.idleExpired) {
          const liveness = await this.checkRuntimeLiveness(
            candidate.ownerId,
            candidate.sessionId,
            candidate.id,
          );
          if (liveness === 'alive') {
            await this.observeHeartbeat(candidate.ownerId, candidate.sessionId, candidate.id);
            observedAlive += 1;
            continue;
          }
        }
        const outbox = await this.scheduleRuntimeStop({
          ownerId: candidate.ownerId,
          sessionId: candidate.sessionId,
          runtimeId: candidate.id,
          generation: candidate.generation,
        });
        if (outbox !== null) {
          try {
            await this.outboxPublisher.publish(outbox);
          } catch {
            // Dispatcher retries the unpublished outbox row.
          }
          scheduled += 1;
        }
      } catch (error) {
        errors.push(`runtime:${candidate.id}:${safeErrorSummary(error)}`);
      }
    }
    return { scheduled, observedAlive, errors };
  }

  private async scheduleRuntimeStop(input: {
    ownerId: string;
    sessionId: string;
    runtimeId: string;
    generation: number;
  }): Promise<OutboxEventRow | null> {
    return withAppOwnerScope(this.db, input.ownerId, async (tx) => {
      const sessionRows = await tx
        .select()
        .from(managedSessions)
        .where(
          and(eq(managedSessions.id, input.sessionId), eq(managedSessions.ownerId, input.ownerId)),
        )
        .for('update');
      const session = sessionRows[0];
      if (!session || session.deletingAt !== null) return null;
      const runtimeRows = await tx
        .select()
        .from(runtimes)
        .where(
          and(
            eq(runtimes.id, input.runtimeId),
            eq(runtimes.ownerId, input.ownerId),
            eq(runtimes.generation, input.generation),
          ),
        )
        .for('update');
      const runtime = runtimeRows[0];
      if (!runtime || runtime.state === 'stopped') return null;
      const active = await tx
        .select({ id: turns.id })
        .from(turns)
        .where(
          and(
            eq(turns.sessionId, input.sessionId),
            eq(turns.ownerId, input.ownerId),
            sql`${turns.status} in ('pending', 'running', 'aborting')`,
          ),
        )
        .limit(1);
      if (active.length > 0) return null;
      const existing = await tx.execute(sql`
        select id
        from control.operations
        where owner_id = ${input.ownerId}
          and session_id = ${input.sessionId}
          and type = 'runtime.stop'
          and runtime_generation = ${input.generation}
          and state in ('queued', 'running')
        limit 1
      `);
      if (Array.from(existing).length > 0) return null;
      await tx
        .update(runtimes)
        .set({ state: 'stopping', updatedAt: new Date() })
        .where(
          and(
            eq(runtimes.id, runtime.id),
            eq(runtimes.ownerId, input.ownerId),
            sql`${runtimes.state} <> 'stopped'`,
          ),
        );
      const enqueued = await enqueueOperationInTransaction(tx, {
        ownerId: input.ownerId,
        type: 'runtime.stop',
        sessionId: input.sessionId,
        runtimeGeneration: input.generation,
        maxAttempts: this.config.workerMaxAttempts,
      });
      return enqueued.outbox;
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

  private async checkRuntimeLiveness(
    ownerId: string,
    sessionId: string,
    runtimeId: string | null,
  ): Promise<'alive' | 'missing' | 'unreachable' | 'unknown'> {
    if (!runtimeId) return 'missing';
    const loaded = await withAppOwnerScope(this.db, ownerId, async (tx) => {
      const runtimeRows = await tx
        .select()
        .from(runtimes)
        .where(and(eq(runtimes.id, runtimeId), eq(runtimes.ownerId, ownerId)));
      const volumeRows = await tx
        .select()
        .from(volumes)
        .where(and(eq(volumes.sessionId, sessionId), eq(volumes.ownerId, ownerId)));
      return { runtime: runtimeRows[0] ?? null, volume: volumeRows[0] ?? null };
    });
    const runtime = loaded.runtime;
    const volume = loaded.volume;
    if (!runtime || !volume || runtime.state === 'stopped') return 'missing';
    const ref = this.runtimeShutdown.refFor(sessionId, runtime, volume);
    let status;
    try {
      status = await this.runtimes.describe(ref);
    } catch (error) {
      this.logger.warn?.('reaper_runtime_describe_failed', {
        runtimeId,
        code: errorCode(error),
      });
      return 'unknown';
    }
    if (
      !status.exists ||
      status.state === 'missing' ||
      status.state === 'stopped' ||
      status.state === 'error'
    ) {
      return 'missing';
    }
    if (!runtime.agentEndpoint) return 'missing';
    try {
      const response = await this.runtimeShutdown.client.status(runtime);
      const phase = typeof response.status === 'string' ? response.status : null;
      if (phase === 'stopped' || phase === 'finalizing') return 'missing';
      return 'alive';
    } catch (error) {
      if (error instanceof AgentHttpError) {
        if (error.status === 404) return 'alive';
        return 'unreachable';
      }
      return 'unreachable';
    }
  }

  private async observeHeartbeat(
    ownerId: string,
    sessionId: string,
    runtimeId: string,
  ): Promise<void> {
    const now = new Date();
    await withAppOwnerScope(this.db, ownerId, async (tx) => {
      await tx
        .update(runtimes)
        .set({
          heartbeatAt: now,
          idleDeadline: new Date(now.getTime() + this.config.idleTimeoutMs),
          updatedAt: now,
        })
        .where(
          and(
            eq(runtimes.id, runtimeId),
            eq(runtimes.ownerId, ownerId),
            eq(runtimes.sessionId, sessionId),
            sql`${runtimes.state} <> 'stopped'`,
          ),
        );
    });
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
