import { and, eq, sql } from 'drizzle-orm';
import { managedSessions, runtimes, turns, volumes, withAppOwnerScope } from '@cloud-opencode/db';
import { isProviderError } from '@cloud-opencode/runtime-provider';
import type { ControlPlaneConfig } from '../../config.js';
import type {
  OperationHandler,
  OperationHandlerContext,
  OperationHandlerOutcome,
} from '../../workers/handlers/types.js';
import { OperationLeaseLostError } from '../../workers/handlers/types.js';
import type { RuntimeShutdownService } from '../runtime-shutdown.js';

export interface RuntimeStopHandlerOptions {
  readonly config: ControlPlaneConfig;
  readonly runtimeShutdown: RuntimeShutdownService;
}

export class RuntimeStopHandler implements OperationHandler {
  readonly types = ['runtime.stop'] as const;
  private readonly config: ControlPlaneConfig;
  private readonly runtimeShutdown: RuntimeShutdownService;

  constructor(options: RuntimeStopHandlerOptions) {
    this.config = options.config;
    this.runtimeShutdown = options.runtimeShutdown;
  }

  async execute(context: OperationHandlerContext): Promise<OperationHandlerOutcome> {
    const { operation, db, workerId } = context;
    const ownerId = operation.ownerId;
    if (!operation.sessionId) {
      return { status: 'failed', error: 'missing_session_id' };
    }
    const sessionId = operation.sessionId;
    const generation = operation.runtimeGeneration;
    const snapshot = await withAppOwnerScope(db, ownerId, async (tx) => {
      const sessionRows = await tx
        .select()
        .from(managedSessions)
        .where(and(eq(managedSessions.id, sessionId), eq(managedSessions.ownerId, ownerId)));
      const runtimeRows =
        generation === null
          ? sessionRows[0]?.currentRuntimeId
            ? await tx
                .select()
                .from(runtimes)
                .where(
                  and(
                    eq(runtimes.id, sessionRows[0].currentRuntimeId),
                    eq(runtimes.ownerId, ownerId),
                  ),
                )
            : []
          : await tx
              .select()
              .from(runtimes)
              .where(
                and(
                  eq(runtimes.sessionId, sessionId),
                  eq(runtimes.ownerId, ownerId),
                  eq(runtimes.generation, generation),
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
    });
    if (!snapshot.session) {
      return { status: 'cancelled', error: 'session_not_found' };
    }
    if (snapshot.session.deletingAt !== null) {
      // Delete owns Runtime shutdown while deleting; leave generation/agent
      // intact so the delete worker can still communicate with the agent.
      return { status: 'cancelled', error: 'session_deleting' };
    }
    if (!snapshot.runtime) {
      return { status: 'succeeded' };
    }
    if (!snapshot.volume) {
      return { status: 'failed', error: 'volume_not_found' };
    }
    if (snapshot.runtime.state === 'stopped') {
      await this.runtimeShutdown.stopProviderAndFinalize({
        ownerId,
        sessionId,
        runtime: snapshot.runtime,
        volume: snapshot.volume,
        operationId: operation.id,
        lease: { ownerId, workerId, operationId: operation.id },
      });
      return { status: 'succeeded' };
    }

    const activeTurns = await withAppOwnerScope(db, ownerId, async (tx) => {
      const rows = await tx
        .select({ id: turns.id })
        .from(turns)
        .where(
          and(
            eq(turns.sessionId, sessionId),
            eq(turns.ownerId, ownerId),
            sql`${turns.status} in ('pending', 'running', 'aborting')`,
          ),
        )
        .limit(1);
      return rows;
    });
    if (activeTurns.length > 0) {
      return {
        status: 'retry',
        delayMs: this.config.workerRetryDelayMs,
        error: 'active_turn_present',
      };
    }

    const runtime = await this.runtimeShutdown.markRuntimeStopping({
      ownerId,
      sessionId,
      runtimeId: snapshot.runtime.id,
      lease: { ownerId, workerId, operationId: operation.id },
    });
    if (!runtime) {
      return { status: 'cancelled', error: 'session_not_found' };
    }
    if (runtime.state === 'stopped') {
      await this.runtimeShutdown.stopProviderAndFinalize({
        ownerId,
        sessionId,
        runtime,
        volume: snapshot.volume,
        operationId: operation.id,
        lease: { ownerId, workerId, operationId: operation.id },
      });
      return { status: 'succeeded' };
    }

    // Two-stage shutdown: prepare keeps the agent server alive for spool
    // drain, finalize stops subscription -> OpenCode -> agent.
    await this.runtimeShutdown.prepareShutdown(runtime, operation.id);
    await this.runtimeShutdown.finalizeShutdown(runtime, operation.id);

    try {
      await this.runtimeShutdown.stopProviderAndFinalize({
        ownerId,
        sessionId,
        runtime,
        volume: snapshot.volume,
        operationId: operation.id,
        lease: { ownerId, workerId, operationId: operation.id },
      });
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
