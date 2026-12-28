import { and, eq, inArray, sql } from 'drizzle-orm';
import {
  abortTurnInTransaction,
  operations,
  turns,
  withAppOwnerScope,
  type Db,
  type OutboxEventRow,
} from '@cloud-opencode/db';
import {
  isProviderError,
  type RuntimeProvider,
  type VolumeProvider,
} from '@cloud-opencode/runtime-provider';
import type { ControlPlaneConfig } from '../../config.js';
import { withOperationLease } from '../../workers/lease.js';
import {
  OperationLeaseLostError,
  type OperationHandler,
  type OperationHandlerContext,
  type OperationHandlerOutcome,
} from '../../workers/handlers/types.js';
import type { RuntimeShutdownService } from '../runtime-shutdown.js';
import type { TurnLifecycleService } from '../turn-lifecycle.js';

import { deleteScopedSession } from './scoped-session-delete.js';

export interface SessionDeleteHandlerOptions {
  readonly db: Db;
  readonly providers?: { runtimes: RuntimeProvider; volumes: VolumeProvider };
  readonly config: ControlPlaneConfig;
  readonly runtimeShutdown: RuntimeShutdownService;
  readonly turnLifecycle: TurnLifecycleService;
  readonly publishOutbox?: (outbox: OutboxEventRow | null | undefined) => Promise<void>;
}

export class SessionDeleteHandler implements OperationHandler {
  readonly types = ['session.delete'] as const;
  private readonly db: Db;
  private readonly providers: SessionDeleteHandlerOptions['providers'];
  private readonly config: ControlPlaneConfig;
  private readonly runtimeShutdown: RuntimeShutdownService;
  private readonly turnLifecycle: TurnLifecycleService;
  private readonly publishOutbox: (outbox: OutboxEventRow | null | undefined) => Promise<void>;

  constructor(options: SessionDeleteHandlerOptions) {
    this.db = options.db;
    this.providers = options.providers;
    this.config = options.config;
    this.runtimeShutdown = options.runtimeShutdown;
    this.turnLifecycle = options.turnLifecycle;
    this.publishOutbox = options.publishOutbox ?? (async () => undefined);
  }

  private async publishAll(outboxes: readonly OutboxEventRow[]): Promise<void> {
    for (const outbox of outboxes) {
      try {
        await this.publishOutbox(outbox);
      } catch {
        // Leave unpublished; the dispatcher / Reaper republishes with the same operationId.
      }
    }
  }

  private async activeTurn(
    ownerId: string,
    sessionId: string,
  ): Promise<{
    id: string;
    status: string;
    dispatchState: string;
    reconcileDeadline: Date | null;
  } | null> {
    return withAppOwnerScope(this.db, ownerId, async (tx) => {
      const rows = await tx
        .select({
          id: turns.id,
          status: turns.status,
          dispatchState: turns.dispatchState,
          reconcileDeadline: turns.reconcileDeadline,
        })
        .from(turns)
        .where(
          and(
            eq(turns.sessionId, sessionId),
            eq(turns.ownerId, ownerId),
            sql`${turns.status} in ('pending', 'running', 'aborting')`,
          ),
        )
        .limit(1);
      return rows[0] ?? null;
    });
  }

  async execute(context: OperationHandlerContext): Promise<OperationHandlerOutcome> {
    const { operation, db, workerId } = context;
    const ownerId = operation.ownerId;
    if (!operation.sessionId) {
      return { status: 'failed', error: 'missing_session_id' };
    }
    const sessionId = operation.sessionId;
    if (this.config.sandboxMode === 'scoped' && this.providers) {
      return deleteScopedSession(context, sessionId, {
        config: this.config,
        ...this.providers,
        publishOutbox: this.publishOutbox,
      });
    }
    const lease = { ownerId, workerId, operationId: operation.id };

    const initial = await this.runtimeShutdown.latestRuntimeForSession(ownerId, sessionId);
    if (!initial) {
      return { status: 'cancelled', error: 'session_not_found' };
    }
    if (initial.session.deletingAt === null) {
      return { status: 'cancelled', error: 'session_not_deleting' };
    }

    // Workers that observed the Session before deletion may still be creating
    // the named Drive or Sandbox. Wait before checking that it is gone.
    const provisioning = await withAppOwnerScope(db, ownerId, (tx) =>
      tx
        .select({ id: operations.id })
        .from(operations)
        .where(
          and(
            eq(operations.ownerId, ownerId),
            eq(operations.sessionId, sessionId),
            eq(operations.state, 'running'),
            inArray(operations.type, ['volume.provision', 'runtime.start']),
          ),
        )
        .limit(1),
    );
    if (provisioning.length > 0) {
      return {
        status: 'retry',
        delayMs: Math.max(this.config.workerRetryDelayMs, 15_000),
        error: 'resource_provisioning',
      };
    }

    let preparedRuntimeId: string | null = null;
    const prepareRuntime = async (): Promise<void> => {
      if (preparedRuntimeId !== null) return;
      if (!initial.runtime || initial.runtime.state === 'stopped') return;
      await this.runtimeShutdown.markRuntimeStopping({
        ownerId,
        sessionId,
        runtimeId: initial.runtime.id,
        lease,
      });
      await this.runtimeShutdown.prepareShutdown(initial.runtime, operation.id);
      preparedRuntimeId = initial.runtime.id;
    };

    // 1. Abort any active Turn on behalf of delete with a confirmation deadline.
    const active = await this.activeTurn(ownerId, sessionId);
    if (active !== null) {
      const deadline = new Date(Date.now() + (this.config.promptReconcileTimeoutMs ?? 300_000));
      const outcome = await withOperationLease(db, lease, async (tx) => {
        const aborted = await abortTurnInTransaction(tx, {
          ownerId,
          sessionId,
          requestedTurnId: active.id,
          origin: 'delete',
          at: new Date(),
        });
        if (aborted.status === 'aborting') {
          await tx
            .update(turns)
            .set({
              reconcileDeadline: sql`coalesce(${turns.reconcileDeadline}, ${deadline.toISOString()}::timestamptz)`,
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(turns.id, active.id),
                eq(turns.ownerId, ownerId),
                sql`${turns.status} in ('pending', 'running', 'aborting')`,
              ),
            );
        }
        return {
          outboxes: aborted.operations.map((entry) => entry.outbox),
          status: aborted.status,
        };
      });
      await this.publishAll(outcome.outboxes);
      await prepareRuntime();

      if (outcome.status === 'aborting') {
        await this.turnLifecycle.reconcileAndTerminalize({
          ownerId,
          sessionId,
          turnId: active.id,
          reason: 'session_delete',
          terminateAs: 'abort',
          failureReason: 'internal_error',
          executionFailureReason: 'internal_error',
          details: {
            operationId: operation.id,
            code: 'abort_confirmation_timeout',
          },
          beforeTerminal: async () => {
            await this.runtimeShutdown.forceStopRuntime({
              ownerId,
              sessionId,
              operationId: operation.id,
            });
          },
        });
      }
    }

    await prepareRuntime();

    // 2. Stop/finalize the current agent and delete Sandbox + snapshots, then
    //    Drive in strict order once both Sandbox and snapshots are confirmed gone.
    const loaded = await this.runtimeShutdown.latestRuntimeForSession(ownerId, sessionId);
    if (!loaded) {
      return { status: 'cancelled', error: 'session_not_found' };
    }
    if (loaded.session.deletingAt === null) {
      return { status: 'cancelled', error: 'session_not_deleting' };
    }
    const remainingActive = await this.activeTurn(ownerId, sessionId);
    if (remainingActive !== null) {
      return {
        status: 'retry',
        delayMs: this.config.workerRetryDelayMs,
        error: 'active_turn_present',
      };
    }
    if (!loaded.volume) {
      return { status: 'failed', error: 'volume_not_found' };
    }

    try {
      let result;
      if (loaded.runtime) {
        if (loaded.runtime.state !== 'stopped') {
          if (preparedRuntimeId !== loaded.runtime.id) {
            await this.runtimeShutdown.markRuntimeStopping({
              ownerId,
              sessionId,
              runtimeId: loaded.runtime.id,
              lease,
            });
            await this.runtimeShutdown.prepareShutdown(loaded.runtime, operation.id);
          }
          await this.runtimeShutdown.finalizeShutdown(loaded.runtime, operation.id);
        }
        result = await this.runtimeShutdown.deleteRuntimeResources({
          ownerId,
          sessionId,
          runtime: loaded.runtime,
          volume: loaded.volume,
          lease,
        });
      } else {
        result = await this.runtimeShutdown.deleteVolumeOnly({
          ownerId,
          sessionId,
          volume: loaded.volume,
          lease,
        });
      }
      if (result.status === 'pending') {
        return {
          status: 'retry',
          delayMs: this.config.workerRetryDelayMs,
          error: result.code,
        };
      }
      return { status: 'succeeded' };
    } catch (error) {
      if (error instanceof OperationLeaseLostError) throw error;
      if (isProviderError(error)) {
        if (error.retryable && operation.attempts < operation.maxAttempts) {
          return {
            status: 'retry',
            delayMs: this.config.workerRetryDelayMs,
            error: error.code,
          };
        }
        return { status: 'needs_attention', error: error.code };
      }
      throw error;
    }
  }
}
