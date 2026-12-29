import type { RuntimeProvider, VolumeProvider } from '@cloud-opencode/runtime-provider';
import type { ControlPlaneConfig } from '../config.js';
import type { OperationHandler, OperationHandlerContext } from '../workers/handlers/types.js';
import { dispatchScopedTurn } from './scoped-dispatch.js';

export class TurnDispatchHandler implements OperationHandler {
  readonly types = ['turn.dispatch'] as const;

  constructor(
    private readonly options: {
      readonly config: ControlPlaneConfig;
      readonly runtimes: RuntimeProvider;
      readonly volumes: VolumeProvider;
      readonly fetch?: typeof globalThis.fetch;
      readonly commandTimeoutMs?: number;
    },
  ) {}

  async execute(context: OperationHandlerContext) {
    const { sessionId, turnId } = context.operation;
    if (!sessionId || !turnId)
      return { status: 'failed', error: 'missing_turn_or_session_id' } as const;
    const { config, runtimes, volumes, fetch, commandTimeoutMs } = this.options;
    return dispatchScopedTurn(
      context,
      {
        config,
        runtimes,
        volumes,
        fetch: fetch ?? globalThis.fetch,
        commandTimeoutMs: commandTimeoutMs ?? 15_000,
      },
      sessionId,
      turnId,
    );
  }
}
