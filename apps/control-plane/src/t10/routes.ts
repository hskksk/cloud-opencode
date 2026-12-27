import type { Context, Hono } from 'hono';
import { AbortRequestSchema, type AbortRequest } from '@cloud-opencode/contracts';
import type { OutboxEventRow } from '@cloud-opencode/db';
import type { ControlPlaneContainer } from '../container.js';
import type { AppEnv, ControlPlaneRouteExtensions } from '../http/app.js';
import { parseIdempotencyKey, jsonResponse, readJsonObject } from '../http/request.js';
import { ApiProblemError } from '../errors.js';
import { silentLogger, type Logger } from '../util/errors.js';
import { LifecycleApiService } from './lifecycle-api.js';

export interface T10RouteOptions {
  readonly publishOutbox?: (outbox: OutboxEventRow | null | undefined) => Promise<void>;
  readonly logger?: Logger;
}

function defaultPublishOutbox(
  container: ControlPlaneContainer,
  logger: Logger,
): (outbox: OutboxEventRow | null | undefined) => Promise<void> {
  return async (outbox) => {
    if (!outbox || outbox.publishedAt !== null) return;
    const task = async (): Promise<unknown> => {
      try {
        return await container.outboxPublisher.publish(outbox);
      } catch (error) {
        logger.warn?.('t10_outbox_publish_failed', {
          outboxId: outbox.id,
          operationId: outbox.operationId,
          message: error instanceof Error ? error.message : 'unknown',
        });
        return undefined;
      }
    };
    if (container.afterCommit) {
      try {
        container.afterCommit(task);
        return;
      } catch (error) {
        logger.warn?.('t10_after_commit_schedule_failed', {
          message: error instanceof Error ? error.message : 'unknown',
        });
        return;
      }
    }
    await task();
  };
}

export function registerT10Routes(
  app: Hono<AppEnv>,
  container: ControlPlaneContainer,
  options: T10RouteOptions = {},
): void {
  const logger = options.logger ?? container.logger ?? silentLogger;
  const publishOutbox = options.publishOutbox ?? defaultPublishOutbox(container, logger);
  const service = new LifecycleApiService({
    db: container.db,
    config: container.config,
    publishOutbox,
    logger,
  });

  app.post('/v1/sessions/:sessionId/abort', async (c: Context<AppEnv>) => {
    const auth = c.get('auth');
    const raw = await readJsonObject(c, { required: false });
    const parsed = AbortRequestSchema.safeParse(raw);
    if (!parsed.success) {
      throw new ApiProblemError('INVALID_REQUEST', { detail: 'Request validation failed' });
    }
    const body: AbortRequest = parsed.data;
    const idempotencyKey = parseIdempotencyKey(c);
    const result = await service.abortTurn({
      ownerId: auth.ownerId,
      sessionId: c.req.param('sessionId') ?? '',
      body,
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
    });
    return jsonResponse(result.turn, { status: 202 });
  });

  app.post('/v1/sessions/:sessionId/runtime/stop', async (c: Context<AppEnv>) => {
    if (container.config.sandboxMode === 'scoped') throw new ApiProblemError('RUNTIME_API_GONE');
    const auth = c.get('auth');
    await readJsonObject(c, { required: false });
    const idempotencyKey = parseIdempotencyKey(c);
    const result = await service.stopRuntime({
      ownerId: auth.ownerId,
      sessionId: c.req.param('sessionId') ?? '',
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
    });
    return jsonResponse(result.runtime, { status: 202 });
  });

  app.post('/v1/sessions/:sessionId/runtime/ensure-state', async (c: Context<AppEnv>) => {
    if (container.config.sandboxMode === 'scoped') throw new ApiProblemError('RUNTIME_API_GONE');
    const { ownerId } = c.get('auth');
    const detail = await container.sessions.getDetail(ownerId, c.req.param('sessionId') ?? '');
    return jsonResponse(await container.runtimeShutdown.ensureState(ownerId, detail), {
      status: 200,
    });
  });
}

export function createT10RouteExtensions(
  container: ControlPlaneContainer,
  options: T10RouteOptions = {},
): ControlPlaneRouteExtensions {
  return {
    registerRoutes(app: Hono<AppEnv>) {
      registerT10Routes(app, container, options);
    },
  };
}
