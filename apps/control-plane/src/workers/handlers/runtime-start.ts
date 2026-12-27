import { and, eq } from 'drizzle-orm';
import type { RuntimeState } from '@cloud-opencode/contracts';
import { managedSessions, runtimes, volumes, type Db } from '@cloud-opencode/db';
import { transitionRuntime } from '@cloud-opencode/domain';
import { isProviderError, type RuntimeProvider } from '@cloud-opencode/runtime-provider';
import type { ControlPlaneConfig } from '../../config.js';
import { ApiProblemError } from '../../errors.js';
import { assertOwnerRuntimeQuotaInTransaction } from '../../services/quota.js';
import { buildEnsureRuntimeInput } from '../../services/runtime-bootstrap.js';
import { withOperationLease } from '../lease.js';
import { errorCode } from '../../util/errors.js';
import type {
  OperationHandler,
  OperationHandlerContext,
  OperationHandlerOutcome,
} from './types.js';

function providerFailureCode(error: unknown): string {
  if (isProviderError(error)) return error.code;
  return errorCode(error);
}

function isRetryable(error: unknown): boolean {
  if (isProviderError(error)) return error.retryable;
  return true;
}

export class RuntimeStartHandler implements OperationHandler {
  readonly types = ['runtime.start'] as const;
  private readonly db: Db;
  private readonly config: ControlPlaneConfig;
  private readonly runtimes: RuntimeProvider;

  constructor(options: { db: Db; config: ControlPlaneConfig; runtimes: RuntimeProvider }) {
    this.db = options.db;
    this.config = options.config;
    this.runtimes = options.runtimes;
  }

  async execute(context: OperationHandlerContext): Promise<OperationHandlerOutcome> {
    if (this.config.sandboxMode === 'scoped')
      return { status: 'cancelled', error: 'runtime_api_gone' };
    const { operation, workerId, db } = context;
    const ownerId = operation.ownerId;
    if (!operation.sessionId || operation.runtimeGeneration === null) {
      return { status: 'failed', error: 'missing_runtime_target' };
    }
    const sessionId = operation.sessionId;
    const runtimeGeneration = operation.runtimeGeneration;

    const snapshot = await withOperationLease(
      db,
      { ownerId, workerId, operationId: operation.id },
      async (tx) => {
        const sessionRows = await tx
          .select()
          .from(managedSessions)
          .where(and(eq(managedSessions.id, sessionId), eq(managedSessions.ownerId, ownerId)));
        const runtimeRows = await tx
          .select()
          .from(runtimes)
          .where(
            and(
              eq(runtimes.sessionId, sessionId),
              eq(runtimes.ownerId, ownerId),
              eq(runtimes.generation, runtimeGeneration),
            ),
          );
        const volumeRows = await tx
          .select()
          .from(volumes)
          .where(and(eq(volumes.sessionId, sessionId), eq(volumes.ownerId, ownerId)));
        return {
          session: sessionRows[0] ?? null,
          runtime: runtimeRows[0] ?? null,
          volume: volumeRows[0] ?? null,
        };
      },
    );

    if (!snapshot.session || !snapshot.runtime) {
      return { status: 'failed', error: 'runtime_target_not_found' };
    }
    const session = snapshot.session;
    const runtime = snapshot.runtime;
    const volume = snapshot.volume;

    if (runtime.state === 'ready' || runtime.state === 'busy') {
      return { status: 'succeeded' };
    }
    if (runtime.state === 'stopped' || runtime.state === 'stopping') {
      return { status: 'cancelled', error: `runtime_${runtime.state}` };
    }
    if (session.deletingAt !== null) {
      return { status: 'cancelled', error: 'session_deleting' };
    }
    if (!volume || volume.state === 'error' || volume.state === 'deleted') {
      await this.markRuntimeFailed(
        ownerId,
        workerId,
        operation.id,
        runtime.id,
        'volume_unavailable',
      );
      return { status: 'failed', error: 'volume_unavailable' };
    }
    if (volume.state === 'deleting') {
      return { status: 'cancelled', error: 'volume_deleting' };
    }
    if (volume.state !== 'ready') {
      return {
        status: 'retry',
        delayMs: this.config.workerRetryDelayMs,
        error: 'volume_not_ready',
      };
    }

    try {
      await withOperationLease(db, { ownerId, workerId, operationId: operation.id }, async (tx) => {
        await assertOwnerRuntimeQuotaInTransaction(tx, {
          ownerId,
          maxConcurrent: this.config.maxConcurrentRuntimesPerOwner,
          excludeRuntimeId: runtime.id,
        });
      });
    } catch (error) {
      if (error instanceof ApiProblemError && error.code === 'RATE_LIMITED') {
        await this.markRuntimeFailed(
          ownerId,
          workerId,
          operation.id,
          runtime.id,
          'owner_quota_exceeded',
        );
        return { status: 'failed', error: 'owner_quota_exceeded' };
      }
      throw error;
    }

    try {
      const handle = await this.runtimes.ensureRunning(
        buildEnsureRuntimeInput({
          config: this.config,
          session,
          runtime,
          volume,
        }),
      );
      const now = new Date();
      const finalized = await withOperationLease(
        db,
        { ownerId, workerId, operationId: operation.id },
        async (tx) => {
          const runtimeRows = await tx
            .select()
            .from(runtimes)
            .where(and(eq(runtimes.id, runtime.id), eq(runtimes.ownerId, ownerId)))
            .for('update');
          const current = runtimeRows[0];
          if (!current) return 'missing' as const;
          if (current.state === 'stopped' || current.state === 'stopping') {
            return 'cancelled' as const;
          }
          let nextState: RuntimeState = 'ready';
          if (current.state === 'starting') {
            const transition = transitionRuntime('starting', { type: 'ready' });
            if (transition.ok) nextState = transition.state;
          }
          await tx
            .update(runtimes)
            .set({
              state: nextState,
              sandboxName: handle.sandboxName,
              sandboxSessionId: handle.sandboxSessionId,
              agentEndpoint: handle.endpoint,
              agentStartedAt: new Date(handle.startedAt),
              heartbeatAt: now,
              idleDeadline: new Date(now.getTime() + this.config.idleTimeoutMs),
              opencodeVersion: this.config.opencodeVersion,
              lastError: null,
              endedAt: null,
              updatedAt: now,
            })
            .where(and(eq(runtimes.id, current.id), eq(runtimes.ownerId, ownerId)));
          await tx
            .update(managedSessions)
            .set({ lastActivityAt: now, updatedAt: now })
            .where(and(eq(managedSessions.id, session.id), eq(managedSessions.ownerId, ownerId)));
          return 'ready' as const;
        },
      );
      if (finalized === 'missing') return { status: 'failed', error: 'runtime_target_not_found' };
      if (finalized === 'cancelled') return { status: 'cancelled', error: 'runtime_cancelled' };
      context.logger?.info?.('runtime_started', {
        sessionId,
        runtimeId: runtime.id,
        generation: runtimeGeneration,
        operationId: operation.id,
      });
      return { status: 'succeeded' };
    } catch (error) {
      if (error instanceof Error && error.name === 'OperationLeaseLostError') throw error;
      const code = providerFailureCode(error);
      const retryable = isRetryable(error);
      const attemptsLeft = operation.attempts < operation.maxAttempts;
      if (retryable && attemptsLeft) {
        await this.markRuntimeLastError(ownerId, workerId, operation.id, runtime.id, code);
        return { status: 'retry', delayMs: this.config.workerRetryDelayMs, error: code };
      }
      await this.markRuntimeFailed(ownerId, workerId, operation.id, runtime.id, code);
      if (retryable) {
        return { status: 'needs_attention', error: code };
      }
      return { status: 'failed', error: code };
    }
  }

  private async markRuntimeLastError(
    ownerId: string,
    workerId: string,
    operationId: string,
    runtimeId: string,
    error: string,
  ): Promise<void> {
    await withOperationLease(this.db, { ownerId, workerId, operationId }, async (tx) => {
      await tx
        .update(runtimes)
        .set({ lastError: error, updatedAt: new Date() })
        .where(and(eq(runtimes.id, runtimeId), eq(runtimes.ownerId, ownerId)));
    });
  }

  private async markRuntimeFailed(
    ownerId: string,
    workerId: string,
    operationId: string,
    runtimeId: string,
    error: string,
  ): Promise<void> {
    await withOperationLease(this.db, { ownerId, workerId, operationId }, async (tx) => {
      const rows = await tx
        .select()
        .from(runtimes)
        .where(and(eq(runtimes.id, runtimeId), eq(runtimes.ownerId, ownerId)))
        .for('update');
      const current = rows[0];
      if (!current || current.state !== 'starting') return;
      const transition = transitionRuntime(current.state as RuntimeState, { type: 'fail' });
      const nextState = transition.ok ? transition.state : 'error';
      await tx
        .update(runtimes)
        .set({ state: nextState, lastError: error, updatedAt: new Date() })
        .where(and(eq(runtimes.id, runtimeId), eq(runtimes.ownerId, ownerId)));
    });
  }
}
