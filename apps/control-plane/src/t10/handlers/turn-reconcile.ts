import type {
  OperationHandler,
  OperationHandlerContext,
  OperationHandlerOutcome,
} from '../../workers/handlers/types.js';
import type { RuntimeShutdownService } from '../runtime-shutdown.js';
import type { TurnLifecycleService } from '../turn-lifecycle.js';
import { isTerminalTurnStatus, loadTurnHandlerSnapshot } from './support.js';

export interface TurnReconcileHandlerOptions {
  readonly turnLifecycle: TurnLifecycleService;
  readonly runtimeShutdown: RuntimeShutdownService;
}

export class TurnReconcileHandler implements OperationHandler {
  readonly types = ['turn.reconcile'] as const;
  private readonly turnLifecycle: TurnLifecycleService;
  private readonly runtimeShutdown: RuntimeShutdownService;

  constructor(options: TurnReconcileHandlerOptions) {
    this.turnLifecycle = options.turnLifecycle;
    this.runtimeShutdown = options.runtimeShutdown;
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
    const turn = snapshot.turn;
    if (turn.executionMode === 'scoped')
      return { status: 'cancelled', error: 'handled_by_scoped_finish' };
    const runtime = snapshot.runtime;
    if (isTerminalTurnStatus(turn.status)) {
      return { status: 'succeeded' };
    }
    if (turn.dispatchState === 'accepted' && turn.status === 'aborting') {
      // Prompt was accepted; run the ordinary interrupt path instead of
      // quarantine drain when no deadline has expired yet.
      const deadline = turn.reconcileDeadline;
      if (deadline === null || deadline.getTime() > Date.now()) {
        return { status: 'succeeded' };
      }
    }

    const aborting = turn.status === 'aborting';
    const reason = aborting ? 'abort_reconcile' : 'reconcile_command';
    const failureReason = 'internal_error' as const;
    await this.turnLifecycle.reconcileAndTerminalize({
      ownerId,
      sessionId,
      turnId,
      reason,
      terminateAs: aborting ? 'abort' : 'failure',
      failureReason,
      executionFailureReason: failureReason,
      details: {
        operationId: operation.id,
        dispatchState: turn.dispatchState,
        ...(aborting ? {} : { code: 'prompt_dispatch_unknown' }),
      },
      beforeTerminal: async () => {
        await this.runtimeShutdown.forceStopRuntime({
          ownerId,
          sessionId,
          runtimeId: runtime?.id ?? null,
          operationId: operation.id,
        });
      },
    });
    return { status: 'succeeded' };
  }
}
