import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { serve } from '@hono/node-server';
import { createDbFromEnv } from '@cloud-opencode/db';
import { createFakeProviders } from '@cloud-opencode/runtime-provider';
import { loadConfigFromEnv } from './config.js';
import { createControlPlane } from './container.js';
import { createApp } from './http/app.js';
import { FakeQueuePublisher } from './queue/fake-queue.js';
import { createT09RouteExtensions } from './t09/routes.js';
import { errorCode } from './util/errors.js';
import { createJsonLogger, parseLogLevel } from './util/logging.js';

/**
 * Local development entry for the Control Plane.
 *
 * Serves the same Hono app as the Vercel Functions entry over plain Node HTTP
 * (no Vercel account or deployment needed) and wires the Vercel-only services
 * to local substitutes:
 * - Vercel Sandbox / Drive -> FakeRuntimeProvider / FakeVolumeProvider
 * - Vercel Queue -> FakeQueuePublisher, drained in-process by OperationWorker
 * - Vercel Realtime -> NoopRealtimeWakeService (default of createControlPlane)
 *
 * DATABASE_URL (local Supabase or any Postgres), API_KEY_PEPPER and
 * RUNTIME_TOKEN_SECRET are still required. The Control Plane callback URL is
 * derived from the actual local listen address. `.env.local` and `.env` are
 * loaded when present without overriding already-exported variables.
 */

const DEFAULT_PORT = 3000;
const DEFAULT_HOST = '127.0.0.1';
const QUEUE_DRAIN_INTERVAL_MS = 200;
const REAPER_INTERVAL_MS = 60_000;

export interface DevServerOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
  readonly stdout?: (text: string) => void;
}

export interface DevServerHandle {
  readonly url: string;
  readonly queue: FakeQueuePublisher;
  close(): Promise<void>;
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'ENOENT'
  );
}

function workspaceRootOf(cwd: string): string {
  let current = resolve(cwd);
  for (;;) {
    if (existsSync(join(current, 'pnpm-workspace.yaml'))) return current;
    const parent = dirname(current);
    if (parent === current) return resolve(cwd);
    current = parent;
  }
}

export function loadEnvFiles(cwd: string): string[] {
  const loaded: string[] = [];
  // The dev server is normally started from apps/control-plane through pnpm,
  // while operators keep .env.local at the repository root. Load cwd first,
  // then the workspace root; process.loadEnvFile never overrides values that
  // are already set, so the closest file wins. .env.local precedes .env.
  const directories = [resolve(cwd), workspaceRootOf(cwd)];
  const seen = new Set<string>();
  for (const directory of directories) {
    if (seen.has(directory)) continue;
    seen.add(directory);
    for (const name of ['.env.local', '.env']) {
      const path = join(directory, name);
      try {
        process.loadEnvFile(path);
        loaded.push(path);
      } catch (error) {
        if (!isNotFound(error)) throw error;
      }
    }
  }
  return loaded;
}

function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw.trim().length === 0) return DEFAULT_PORT;
  const value = Number(raw.trim());
  if (!Number.isInteger(value) || value < 0 || value > 65_535) {
    throw new Error('PORT must be an integer between 0 (ephemeral) and 65535');
  }
  return value;
}

function boundPortOf(server: ReturnType<typeof serve>, fallback: number): Promise<number> {
  const address = server.address();
  if (typeof address === 'object' && address !== null) return Promise.resolve(address.port);
  return new Promise((resolvePort) => {
    server.once('listening', () => {
      const bound = server.address();
      resolvePort(typeof bound === 'object' && bound !== null ? bound.port : fallback);
    });
  });
}

function closeHttpServer(server: ReturnType<typeof serve>): Promise<void> {
  return new Promise((resolveClose) => {
    server.close(() => resolveClose());
  });
}

export async function startDevServer(options: DevServerOptions = {}): Promise<DevServerHandle> {
  const stdout = options.stdout ?? ((text: string) => process.stdout.write(text));
  const cwd = options.cwd ?? process.cwd();
  const loadedEnvFiles = options.env === undefined ? loadEnvFiles(cwd) : [];
  const env = options.env ?? process.env;

  const port = parsePort(env.PORT);
  const host = env.HOST?.trim() || DEFAULT_HOST;
  let app: ReturnType<typeof createApp> | null = null;
  const server = serve({
    fetch: (request) => {
      if (app === null) return new Response('Service Unavailable', { status: 503 });
      return app.fetch(request);
    },
    port,
    hostname: host,
  });
  // PORT=0 binds an ephemeral port; the callback URL must use the actual port.
  let boundPort: number;
  try {
    boundPort = await boundPortOf(server, port);
  } catch (error) {
    await closeHttpServer(server);
    throw error;
  }
  const url = `http://${host}:${boundPort}`;
  let dbHandle: ReturnType<typeof createDbFromEnv> | null = null;
  let drainTimer: NodeJS.Timeout | null = null;
  let reaperTimer: NodeJS.Timeout | null = null;

  try {
    const config = loadConfigFromEnv(env, { controlPlaneUrl: url });
    const logger = createJsonLogger({ level: parseLogLevel(env.LOG_LEVEL) ?? 'info' });
    dbHandle = createDbFromEnv(env);
    const providers = createFakeProviders();
    const queue = new FakeQueuePublisher({ dedupe: false });
    const container = createControlPlane({
      db: dbHandle.db,
      config,
      providers: { volumes: providers.volumes, runtimes: providers.runtimes },
      queue,
      logger,
      afterCommit: (task) => {
        task().catch((error: unknown) => {
          logger.warn?.('dev_after_commit_failed', { code: errorCode(error) });
        });
      },
    });
    const localApp = createApp(container, createT09RouteExtensions(container));
    app = localApp;

    // Drain everything the outbox publisher put on the in-memory queue through
    // the same OperationWorker the Vercel Queue consumer uses.
    let cursor = 0;
    let draining = false;
    const drain = async (): Promise<void> => {
      if (draining) return;
      draining = true;
      try {
        while (cursor < queue.accepted.length) {
          const message = queue.accepted[cursor];
          cursor += 1;
          if (message === undefined) continue;
          const operationId =
            typeof message.payload.operationId === 'string' ? message.payload.operationId : null;
          try {
            const outcome = await container.worker.handleMessage(message.payload, {
              messageId: message.idempotencyKey,
              deliveryCount: 1,
            });
            logger.info?.('dev_queue_message_processed', {
              operationId,
              outcome: outcome.outcome,
            });
          } catch (error) {
            logger.error?.('dev_queue_message_failed', {
              operationId,
              code: errorCode(error),
            });
          }
        }
      } finally {
        draining = false;
      }
    };
    drainTimer = setInterval(() => void drain(), QUEUE_DRAIN_INTERVAL_MS);

    if (env.DEV_REAPER === '1') {
      reaperTimer = setInterval(() => {
        container.reaper
          .runOnce()
          .then((summary) => {
            logger.info?.('dev_reaper_run', {
              errors: summary.errors.length,
              recoveredTurns: summary.recoveredTurns,
              scheduledDeletes: summary.scheduledDeletes,
              purgedTombstones: summary.purgedTombstones,
            });
          })
          .catch((error: unknown) => {
            logger.error?.('dev_reaper_failed', { code: errorCode(error) });
          });
      }, REAPER_INTERVAL_MS);
    }

    stdout('cloud-opencode control plane dev server\n');
    stdout(`  url: ${url}\n`);
    stdout(`  env files: ${loadedEnvFiles.length === 0 ? '(none)' : loadedEnvFiles.join(', ')}\n`);
    stdout('  providers: fake (Vercel Sandbox / Drive / Queue are not used)\n');
    stdout(
      `  reaper: ${reaperTimer === null ? 'off (set DEV_REAPER=1 to enable)' : 'every 60s'}\n`,
    );
    stdout('  api key: create one with scripts/manage-api-key.ts if needed\n');

    let closed = false;
    const close = async (): Promise<void> => {
      if (closed) return;
      closed = true;
      if (drainTimer !== null) clearInterval(drainTimer);
      if (reaperTimer !== null) clearInterval(reaperTimer);
      await closeHttpServer(server);
      await dbHandle?.close();
    };
    return { url, queue, close };
  } catch (error) {
    if (drainTimer !== null) clearInterval(drainTimer);
    if (reaperTimer !== null) clearInterval(reaperTimer);
    await closeHttpServer(server);
    await dbHandle?.close().catch(() => undefined);
    throw error;
  }
}

async function main(): Promise<void> {
  const handle = await startDevServer();
  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.stderr.write(`${signal} received; shutting down\n`);
    handle.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(resolve(entry)).href) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'unknown error';
    process.stderr.write(`dev server failed: ${errorCode(error)}: ${message}\n`);
    process.exitCode = 1;
  });
}
