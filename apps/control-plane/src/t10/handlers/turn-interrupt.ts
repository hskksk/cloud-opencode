import type { ControlPlaneConfig } from '../../config.js';
import type {
  OperationHandler,
  OperationHandlerContext,
  OperationHandlerOutcome,
} from '../../workers/handlers/types.js';
import { AgentHttpError } from '../runtime-agent-client.js';
import type { RuntimeShutdownService } from '../runtime-shutdown.js';
import type { TurnLifecycleService } from '../turn-lifecycle.js';
import { isTerminalTurnStatus, loadTurnHandlerSnapshot } from './support.js';

export interface TurnInterruptHandlerOptions {
  readonly config: ControlPlaneConfig;
  readonly turnLifecycle: TurnLifecycleService;
  readonly runtimeShutdown: RuntimeShutdownService;
}

export class TurnInterruptHandler implements OperationHandler {
  readonly types = ['turn.interrupt'] as const;
  private readonly config: ControlPlaneConfig;
  private readonly turnLifecycle: TurnLifecycleService;
  private readonly runtimeShutdown: RuntimeShutdownService;

  constructor(options: TurnInterruptHandlerOptions) {
    this.config = options.config;
    this.turnLifecycle = options.turnLifecycle;
    this.runtimeShutdown = options.runtimeShutdown;
  }

  private async failWithoutRuntime(
    context: OperationHandlerContext,
    input: {
      ownerId: string;
      sessionId: string;
      turnId: string;
      runtimeId: string | null;
      code: string;
    },
  ): Promise<OperationHandlerOutcome> {
    await this.turnLifecycle.reconcileAndTerminalize({
      ownerId: input.ownerId,
      sessionId: input.sessionId,
      turnId: input.turnId,
      reason: input.code,
      terminateAs: 'failure',
      failureReason: 'internal_error',
      details: { code: input.code, operationId: context.operation.id },
      beforeTerminal: async () => {
        await this.runtimeShutdown.forceStopRuntime({
          ownerId: input.ownerId,
          sessionId: input.sessionId,
          runtimeId: input.runtimeId,
          operationId: context.operation.id,
        });
      },
    });
    return { status: 'succeeded' };
  }

  async execute(context: OperationHandlerContext): Promise<OperationHandlerOutcome> {
    const { operation, db } = context;
    const ownerId = operation.ownerId;
    if (!operation.sessionId || !operation.turnId) {
      return { status: 'failed', error: 'missing_turn_target' };
    }
    const sessionId = operation.sessionId;
    const turnId = operation.turnId;
    const snapshot = await loadTurnHandlerSnapshot(db, ownerId, sessionId, turnId);
    if (!snapshot.session || !snapshot.turn) {
      return { status: 'failed', error: 'turn_or_session_not_found' };
    }
    const { runtime } = snapshot;
    const turn = snapshot.turn;
    if (turn.executionMode === 'scoped')
      return { status: 'cancelled', error: 'handled_by_scoped_finish' };
    if (isTerminalTurnStatus(turn.status)) {
      return { status: 'succeeded' };
    }
    if (turn.status === 'pending' && turn.dispatchState === 'queued') {
      return { status: 'cancelled', error: 'turn_not_dispatched' };
    }
    if (turn.status !== 'aborting' && turn.status !== 'running' && turn.status !== 'pending') {
      return { status: 'succeeded' };
    }
    if (!runtime || runtime.state === 'stopped' || !runtime.agentEndpoint) {
      return this.failWithoutRuntime(context, {
        ownerId,
        sessionId,
        turnId,
        runtimeId: runtime?.id ?? readRuntimeId(turn),
        code: 'runtime_unavailable',
      });
    }
    if (runtime.state === 'stopping' || runtime.state === 'error') {
      return this.failWithoutRuntime(context, {
        ownerId,
        sessionId,
        turnId,
        runtimeId: runtime.id,
        code: `runtime_${runtime.state}`,
      });
    }

    let response;
    try {
      response = await this.runtimeShutdown.client.interrupt(runtime, turnId, operation.id);
    } catch (error) {
      if (error instanceof AgentHttpError) {
        if (error.retryable) {
          return {
            status: 'retry',
            delayMs: this.config.workerRetryDelayMs,
            error: error.code,
          };
        }
        if (error.code === 'SESSION_BUSY' || error.code === 'RUNTIME_STOPPING') {
          return {
            status: 'retry',
            delayMs: this.config.workerRetryDelayMs,
            error: error.code,
          };
        }
        return this.failWithoutRuntime(context, {
          ownerId,
          sessionId,
          turnId,
          runtimeId: runtime.id,
          code: error.code,
        });
      }
      throw error;
    }

    if (response.unconfirmed === true) {
      await this.turnLifecycle.ensureReconcileDeadline({
        ownerId,
        sessionId,
        turnId,
        runtimeId: runtime.id,
        deadline: new Date(Date.now() + (this.config.promptReconcileTimeoutMs ?? 300_000)),
      });
      return { status: 'succeeded' };
    }

    if (
      response.confirmedAborted === true ||
      response.syntheticTerminal === true ||
      response.alreadyTerminal === true
    ) {
      await this.turnLifecycle.reconcileAndTerminalize({
        ownerId,
        sessionId,
        turnId,
        reason: response.alreadyTerminal ? 'abort_already_terminal' : 'abort_confirmed',
        terminateAs: 'abort',
        failureReason: 'internal_error',
        executionFailureReason: 'internal_error',
        details: {
          operationId: operation.id,
          confirmedAborted: response.confirmedAborted === true,
          syntheticTerminal: response.syntheticTerminal === true,
        },
        beforeTerminal: async () => {
          await this.runtimeShutdown.forceStopRuntime({
            ownerId,
            sessionId,
            runtimeId: runtime.id,
            operationId: operation.id,
          });
        },
      });
      return { status: 'succeeded' };
    }

    // OpenCode accepted the interrupt. Leave the Turn aborting until the
    // agent's execution terminal event arrives; set a deadline so a missing
    // callback is eventually recovered by Reaper.
    if (turn.status === 'aborting') {
      await this.turnLifecycle.ensureReconcileDeadline({
        ownerId,
        sessionId,
        turnId,
        runtimeId: runtime.id,
        deadline: new Date(Date.now() + (this.config.promptReconcileTimeoutMs ?? 300_000)),
      });
    }
    return { status: 'succeeded' };
  }
}

function readRuntimeId(turn: { runtimeId?: string | null }): string | null {
  return turn.runtimeId ?? null;
}
