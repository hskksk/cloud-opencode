import { waitUntil } from '@vercel/functions';
import { createDbFromEnv, type DbHandle } from '@cloud-opencode/db';
import {
  VercelRuntimeProvider,
  VercelVolumeProvider,
  type RuntimeProvider,
  type VolumeProvider,
} from '@cloud-opencode/runtime-provider';
import { loadConfigFromEnv, type ControlPlaneConfig } from './config.js';
import { createControlPlane, type ControlPlaneContainer } from './container.js';
import type { ConversationHistoryReader } from './services/history-service.js';
import { RuntimeAgentConversationHistoryReader } from './t09/history-reader.js';
import { createRealtimeWakeServiceFromEnv, type RealtimeWakeService } from './t09/realtime.js';
import type { SessionDeletionService } from './services/session-delete.js';
import type { ApiKeyService } from './services/api-keys.js';
import type { AfterCommitScheduler } from './container.js';
import { VercelQueuePublisher } from './queue/vercel-queue.js';
import type { QueuePublisher } from './queue/types.js';
import type { Logger } from './util/errors.js';
import { createJsonLogger, parseLogLevel } from './util/logging.js';

export interface CreateDefaultContainerOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly config?: ControlPlaneConfig;
  readonly providers?: { volumes: VolumeProvider; runtimes: RuntimeProvider };
  readonly queue?: QueuePublisher;
  readonly historyReader?: ConversationHistoryReader;
  readonly deletionService?: SessionDeletionService;
  readonly apiKeys?: ApiKeyService;
  readonly afterCommit?: AfterCommitScheduler;
  readonly logger?: Logger;
  readonly workerId?: string;
  readonly realtime?: RealtimeWakeService;
}

export interface DefaultControlPlane extends ControlPlaneContainer {
  readonly dbHandle: DbHandle;
  close(): Promise<void>;
}

export function vercelWaitUntilScheduler(logger?: Logger): AfterCommitScheduler {
  return (task) => {
    const promise = Promise.resolve()
      .then(task)
      .catch((error: unknown) => {
        logger?.warn?.('after_commit_task_failed', {
          message: error instanceof Error ? error.message : String(error),
        });
      });
    try {
      waitUntil(promise);
    } catch {
      // Outside a Vercel request context waitUntil is a no-op; the promise
      // above still runs, and the durable outbox row remains as the fallback.
    }
  };
}

export function createDefaultControlPlane(
  options: CreateDefaultContainerOptions = {},
): DefaultControlPlane {
  const env = options.env ?? process.env;
  const config = options.config ?? loadConfigFromEnv(env);
  const dbHandle = createDbFromEnv(env);
  const logger =
    options.logger ?? createJsonLogger({ level: parseLogLevel(env.LOG_LEVEL) ?? 'info' });
  const volumes = options.providers?.volumes ?? new VercelVolumeProvider();
  const runtimes =
    options.providers?.runtimes ??
    new VercelRuntimeProvider({
      volumes,
      ...(config.opencodeGoApiKey ? { opencodeGoApiKey: config.opencodeGoApiKey } : {}),
      ...(config.githubToken ? { githubToken: config.githubToken } : {}),
      ...(config.githubAllowPush ? { githubAllowPush: true } : {}),
      ...(config.githubAllowPrCreate ? { githubAllowPrCreate: true } : {}),
      controlPlaneUrl: config.controlPlaneUrl,
    });
  const queue =
    options.queue ??
    new VercelQueuePublisher({
      ...(env.VERCEL_REGION ? { region: env.VERCEL_REGION } : {}),
    });
  const realtime =
    options.realtime ??
    createRealtimeWakeServiceFromEnv({
      url: config.supabaseUrl ?? env.SUPABASE_URL,
      secretKey: config.supabaseSecretKey ?? env.SUPABASE_SECRET_KEY,
    });
  const historyReader =
    options.historyReader ?? new RuntimeAgentConversationHistoryReader({ config });
  const container = createControlPlane({
    db: dbHandle.db,
    config,
    providers: { volumes, runtimes },
    queue,
    afterCommit: options.afterCommit ?? vercelWaitUntilScheduler(logger),
    logger,
    realtime,
    historyReader,
    ...(options.deletionService ? { deletionService: options.deletionService } : {}),
    ...(options.apiKeys ? { apiKeys: options.apiKeys } : {}),
    ...(options.workerId ? { workerId: options.workerId } : {}),
  });
  return {
    ...container,
    dbHandle,
    close: () => dbHandle.close(),
  };
}
