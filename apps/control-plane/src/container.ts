import { eq, sql } from 'drizzle-orm';
import {
  acquireJournalLocks,
  lockRuntimeForUpdate,
  lockSessionForUpdate,
  managedSessions,
  requestFinish,
  type Db,
  type CompleteOperationInput,
} from '@cloud-opencode/db';
import type { RuntimeProvider, VolumeProvider } from '@cloud-opencode/runtime-provider';
import { validateScopedTurnLimits, type ControlPlaneConfig } from './config.js';
import { DbApiKeyService, type ApiKeyService } from './services/api-keys.js';
import { SessionService } from './services/session-service.js';
import {
  DefaultSessionDeletionService,
  type SessionDeletionService,
} from './services/session-delete.js';
import { RuntimeService } from './services/runtime-service.js';
import {
  DefaultHistoryService,
  type ConversationHistoryReader,
  type HistoryService,
} from './services/history-service.js';
import {
  OutboxPublisher,
  dispatchDueOutbox,
  type DispatchDueOutboxSummary,
} from './outbox/publisher.js';
import type { QueuePublisher } from './queue/types.js';
import { OperationWorker, generateWorkerId } from './workers/operation-worker.js';
import { VolumeProvisionHandler } from './workers/handlers/volume-provision.js';
import { RuntimeStartHandler } from './workers/handlers/runtime-start.js';
import { TurnDispatchHandler } from './t09/turn-dispatch.js';
import { NoopRealtimeWakeService, type RealtimeWakeService } from './t09/realtime.js';
import { DefaultReaperService } from './t10/reaper.js';
import { RuntimeShutdownService } from './t10/runtime-shutdown.js';
import { TurnLifecycleService } from './t10/turn-lifecycle.js';
import { SessionDeleteHandler } from './t10/handlers/session-delete.js';
import { RuntimeStopHandler } from './t10/handlers/runtime-stop.js';
import { SandboxCleanupHandler } from './t10/handlers/sandbox-cleanup.js';
import { TurnFinishHandler } from './t10/handlers/turn-finish.js';
import { TurnInterruptHandler } from './t10/handlers/turn-interrupt.js';
import { TurnReconcileHandler } from './t10/handlers/turn-reconcile.js';
import type { OperationHandler } from './workers/handlers/types.js';
import { silentLogger, type Logger } from './util/errors.js';
import { InMemoryRateLimiter, type RateLimiter } from './services/rate-limit.js';

export type AfterCommitScheduler = (task: () => Promise<unknown>) => void;

export interface ControlPlaneProviderSet {
  readonly volumes: VolumeProvider;
  readonly runtimes: RuntimeProvider;
}

export interface CreateControlPlaneOptions {
  readonly db: Db;
  readonly config: ControlPlaneConfig;
  readonly providers: ControlPlaneProviderSet;
  readonly queue: QueuePublisher;
  readonly historyReader?: ConversationHistoryReader;
  readonly historyService?: HistoryService;
  readonly deletionService?: SessionDeletionService;
  readonly apiKeys?: ApiKeyService;
  readonly afterCommit?: AfterCommitScheduler;
  readonly logger?: Logger;
  readonly workerId?: string;
  readonly extraHandlers?: readonly OperationHandler[];
  readonly outboxLimit?: number;
  readonly realtime?: RealtimeWakeService;
  readonly fetch?: typeof globalThis.fetch;
  readonly rateLimiter?: RateLimiter | null;
}

export interface OutboxDispatcherService {
  dispatchDue(limit?: number): Promise<DispatchDueOutboxSummary>;
}

export interface ControlPlaneContainer {
  readonly config: ControlPlaneConfig;
  readonly db: Db;
  readonly rateLimiter?: RateLimiter;
  readonly providers: ControlPlaneProviderSet;
  readonly queue: QueuePublisher;
  readonly apiKeys: ApiKeyService;
  readonly sessions: SessionService;
  readonly deletion: SessionDeletionService;
  readonly runtime: RuntimeService;
  readonly history: HistoryService;
  readonly outboxPublisher: OutboxPublisher;
  readonly dispatcher: OutboxDispatcherService;
  readonly worker: OperationWorker;
  readonly handlers: readonly OperationHandler[];
  readonly realtime: RealtimeWakeService;
  readonly reaper: DefaultReaperService;
  readonly turnLifecycle: TurnLifecycleService;
  readonly runtimeShutdown: RuntimeShutdownService;
  readonly afterCommit?: AfterCommitScheduler;
  readonly logger: Logger;
}

/**
 * Wires the T08 Control Plane core. T09/T10 extend it through:
 * - `extraHandlers` / `worker.registerHandler()` for turn.dispatch, turn.interrupt,
 *   turn.reconcile, runtime.stop, session.delete, Reaper work, etc.
 * - `historyReader` for runtime-agent/OpenCode conversation history.
 * - `deletionService` for a custom DELETE orchestrator (default marks deleting
 *   and enqueues session.delete).
 * - route extensions passed to `createApp`.
 */
export function createControlPlane(options: CreateControlPlaneOptions): ControlPlaneContainer {
  if (options.config.sandboxMode === 'scoped') validateScopedTurnLimits(options.config);
  const logger = options.logger ?? silentLogger;
  const apiKeys =
    options.apiKeys ??
    new DbApiKeyService(options.db, options.config.apiKeyPepper, {
      previousPepper: options.config.apiKeyPepperPrevious ?? null,
    });
  // Rate limiting is opt-in for pre-T12 configs (fields undefined) so existing
  // tests and callers keep working; loadConfigFromEnv sets production defaults.
  const rateLimiter: RateLimiter | undefined =
    options.rateLimiter === null
      ? undefined
      : (options.rateLimiter ??
        (options.config.rateLimitPerMinute !== undefined ||
        options.config.rateLimitWritePerMinute !== undefined
          ? new InMemoryRateLimiter({
              globalPerMinute: options.config.rateLimitPerMinute ?? 0,
              writePerMinute: options.config.rateLimitWritePerMinute ?? 0,
            })
          : undefined));
  const sessions = new SessionService({ db: options.db, config: options.config });
  const deletion =
    options.deletionService ?? new DefaultSessionDeletionService({ db: options.db, sessions });
  const runtime = new RuntimeService({ db: options.db, config: options.config, sessions });
  const history =
    options.historyService ??
    new DefaultHistoryService({
      db: options.db,
      config: options.config,
      sessions,
      runtimes: options.providers.runtimes,
      volumeProvider: options.providers.volumes,
      ...(options.historyReader ? { reader: options.historyReader } : {}),
    });
  const outboxPublisher = new OutboxPublisher({
    db: options.db,
    queue: options.queue,
    queueTopic: options.config.queueTopic,
    logger,
  });
  const realtime = options.realtime ?? new NoopRealtimeWakeService();
  const turnLifecycle = new TurnLifecycleService({
    db: options.db,
    config: options.config,
    realtime,
    logger,
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  const runtimeShutdown = new RuntimeShutdownService({
    db: options.db,
    config: options.config,
    runtimes: options.providers.runtimes,
    volumes: options.providers.volumes,
    logger,
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  const handlers: OperationHandler[] = [
    new VolumeProvisionHandler({
      db: options.db,
      config: options.config,
      volumes: options.providers.volumes,
    }),
    new RuntimeStartHandler({
      db: options.db,
      config: options.config,
      runtimes: options.providers.runtimes,
    }),
    new TurnDispatchHandler({
      volumes: options.providers.volumes,
      db: options.db,
      config: options.config,
      runtimes: options.providers.runtimes,
      realtime,
      logger,
    }),
    new SandboxCleanupHandler({
      config: options.config,
      runtimes: options.providers.runtimes,
      volumes: options.providers.volumes,
    }),
    new TurnFinishHandler({
      config: options.config,
      runtimes: options.providers.runtimes,
      volumes: options.providers.volumes,
      historyReader: options.historyReader,
      realtime,
    }),
    new TurnInterruptHandler({
      config: options.config,
      turnLifecycle,
      runtimeShutdown,
    }),
    new TurnReconcileHandler({
      turnLifecycle,
      runtimeShutdown,
    }),
    new RuntimeStopHandler({
      config: options.config,
      runtimeShutdown,
    }),
    new SessionDeleteHandler({
      providers: options.providers,
      db: options.db,
      config: options.config,
      runtimeShutdown,
      turnLifecycle,
      publishOutbox: async (outbox) => {
        if (!outbox || outbox.publishedAt !== null) return;
        await outboxPublisher.publish(outbox);
      },
    }),
    ...(options.extraHandlers ?? []),
  ];
  const workerId = options.workerId ?? options.config.workerId ?? generateWorkerId();
  const dispatcher: OutboxDispatcherService = {
    dispatchDue: (limit?: number) =>
      dispatchDueOutbox({
        db: options.db,
        publisher: outboxPublisher,
        limit: limit ?? options.outboxLimit ?? 20,
      }),
  };
  const onExhausted: NonNullable<CompleteOperationInput['onExhausted']> = async (tx, operation) => {
    if (operation.type === 'sandbox.cleanup' && operation.sessionId) {
      const session = await lockSessionForUpdate(tx, operation.ownerId, operation.sessionId);
      const runtime =
        session.currentRuntimeId &&
        (await lockRuntimeForUpdate(tx, operation.ownerId, session.currentRuntimeId));
      if (
        runtime &&
        runtime.generation === operation.runtimeGeneration &&
        session.activeTurnId === null
      ) {
        await tx
          .update(managedSessions)
          .set({
            cleanupStep: 'blocked',
            cleanupError:
              session.cleanupStep === 'idle_delete'
                ? 'scoped_idle_delete_unconfirmed'
                : 'scoped_orphan_unconfirmed',
            version: sql`version + 1`,
            updatedAt: sql`clock_timestamp()`,
          })
          .where(eq(managedSessions.id, operation.sessionId));
      }
      return;
    }
    if (operation.type === 'turn.finish' && operation.sessionId && operation.turnId) {
      const locks = await acquireJournalLocks(tx, {
        ownerId: operation.ownerId,
        sessionId: operation.sessionId,
        turnId: operation.turnId,
      });
      if (
        locks.turn.executionMode === 'scoped' &&
        locks.session.activeTurnId === operation.turnId
      ) {
        await tx
          .update(managedSessions)
          .set({
            cleanupStep: 'blocked',
            cleanupError: 'scoped_finish_unconfirmed',
            version: sql`version + 1`,
            updatedAt: sql`clock_timestamp()`,
          })
          .where(eq(managedSessions.id, operation.sessionId));
      }
      return;
    }
    if (
      options.config.sandboxMode === 'scoped' &&
      operation.type === 'turn.dispatch' &&
      operation.turnId !== null
    ) {
      await requestFinish(tx, {
        ownerId: operation.ownerId,
        turnId: operation.turnId,
        cause: 'startup',
        candidate: { status: 'failed', failureReason: 'runtime_start_failed' },
      });
    }
  };
  const reaper = new DefaultReaperService({
    db: options.db,
    config: options.config,
    workerId,
    onExhausted,
    outboxPublisher,
    runtimes: options.providers.runtimes,
    runtimeShutdown,
    turnLifecycle,
    logger,
  });
  const worker = new OperationWorker({
    db: options.db,
    workerId,
    handlers,
    leaseSeconds: options.config.workerLeaseSeconds,
    retryDelayMs: options.config.workerRetryDelayMs,
    reaperRunner: reaper,
    onExhausted,
    logger,
  });
  return {
    config: options.config,
    db: options.db,
    ...(rateLimiter ? { rateLimiter } : {}),
    providers: options.providers,
    queue: options.queue,
    apiKeys,
    sessions,
    deletion,
    runtime,
    history,
    outboxPublisher,
    dispatcher,
    worker,
    handlers,
    realtime,
    reaper,
    turnLifecycle,
    runtimeShutdown,
    ...(options.afterCommit ? { afterCommit: options.afterCommit } : {}),
    logger,
  };
}
