import type { OutboxEventRow } from '@cloud-opencode/db';
import type { RuntimeProvider, VolumeProvider } from '@cloud-opencode/runtime-provider';
import type { ControlPlaneConfig } from '../../config.js';
import type { OperationHandler, OperationHandlerContext } from '../../workers/handlers/types.js';
import { deleteScopedSession } from './scoped-session-delete.js';

export class SessionDeleteHandler implements OperationHandler {
  readonly types = ['session.delete'] as const;

  constructor(
    private readonly options: {
      readonly providers: { runtimes: RuntimeProvider; volumes: VolumeProvider };
      readonly config: ControlPlaneConfig;
      readonly publishOutbox: (outbox: OutboxEventRow | null | undefined) => Promise<void>;
    },
  ) {}

  async execute(context: OperationHandlerContext) {
    const { sessionId } = context.operation;
    if (!sessionId) return { status: 'failed', error: 'missing_session_id' } as const;
    return deleteScopedSession(context, sessionId, {
      config: this.options.config,
      ...this.options.providers,
      publishOutbox: this.options.publishOutbox,
    });
  }
}
