import { ZodError, type ZodType } from 'zod';
import type { Context, Hono } from 'hono';
import {
  EventBatchRequestSchema,
  ScopedRecoveryRequestSchema,
  ScopedRecoveryResponseSchema,
  EventBatchResponseSchema,
  HeartbeatRequestSchema,
  IdleRequestSchema,
  IdleResponseSchema,
  PromptAcceptedRequestSchema,
  PromptAcceptedResponseSchema,
  RuntimeReadyRequestSchema,
  TurnTimeoutRequestSchema,
  SendMessageRequestSchema,
  type SendMessageRequest,
} from '@cloud-opencode/contracts';
import { negotiateEventAccept, negotiateMessageAccept } from '../http/accept.js';
import {
  readJsonObject,
  parseIdempotencyKey,
  parseLimitQuery,
  jsonResponse,
} from '../http/request.js';
import { ApiProblemError } from '../errors.js';
import type { ControlPlaneContainer } from '../container.js';
import type { AppEnv, ControlPlaneRouteExtensions } from '../http/app.js';
import { silentLogger, type Logger } from '../util/errors.js';
import { InternalApiError, internalProblemResponse, isInternalApiError } from './errors.js';
import { RuntimeAgentConversationHistoryReader } from './history-reader.js';
import type { RealtimeWakeService } from './realtime.js';
import { NoopRealtimeWakeService } from './realtime.js';
import { TurnReconciliationCoordinator } from './reconcile.js';
import {
  TurnEventsRelayServiceImpl,
  sseResponseHeaders,
  type RelayTimingOptions,
} from './sse-relay.js';
import { InternalIngestServiceImpl } from './internal-ingest.js';
import { TurnApiServiceImpl } from './turn-api.js';
import { registerT10Routes } from '../t10/routes.js';
import type {
  InternalIngestService,
  TurnApiService,
  TurnEventsRelayService as TurnEventsRelayServicePort,
} from '../services/extensions.js';
import type { ConversationHistoryReader } from '../services/history-service.js';
import type { OutboxEventRow } from '@cloud-opencode/db';

export interface T09Options {
  readonly realtime?: RealtimeWakeService;
  readonly logger?: Logger;
  readonly fetch?: typeof globalThis.fetch;
  readonly relayTiming?: RelayTimingOptions;
  readonly reconcileTimeoutMs?: number;
  readonly publishOutbox?: (outbox: OutboxEventRow | null | undefined) => Promise<void>;
}

export interface T09Services {
  readonly turnApi: TurnApiServiceImpl;
  readonly relay: TurnEventsRelayServiceImpl;
  readonly internal: InternalIngestServiceImpl;
  readonly coordinator: TurnReconciliationCoordinator;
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
        logger.warn?.('t09_outbox_publish_failed', {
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
        logger.warn?.('t09_after_commit_schedule_failed', {
          message: error instanceof Error ? error.message : 'unknown',
        });
        return;
      }
    }
    await task();
  };
}

export function createT09Services(
  container: ControlPlaneContainer,
  options: T09Options = {},
): T09Services {
  const logger = options.logger ?? container.logger ?? silentLogger;
  const realtime = options.realtime ?? container.realtime ?? new NoopRealtimeWakeService();
  const publishOutbox = options.publishOutbox ?? defaultPublishOutbox(container, logger);
  const relay = new TurnEventsRelayServiceImpl({
    db: container.db,
    config: container.config,
    realtime,
    logger,
    ...(options.relayTiming ? { timing: options.relayTiming } : {}),
  });
  const coordinator = new TurnReconciliationCoordinator({
    db: container.db,
    config: container.config,
    realtime,
    logger,
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.reconcileTimeoutMs !== undefined ? { timeoutMs: options.reconcileTimeoutMs } : {}),
  });
  const turnApi = new TurnApiServiceImpl({
    db: container.db,
    config: container.config,
    relay,
    publishOutbox,
    logger,
  });
  const internal = new InternalIngestServiceImpl({
    db: container.db,
    config: container.config,
    realtime,
    coordinator,
    publishOutbox,
    logger,
  });
  return { turnApi, relay, internal, coordinator };
}

export function createRuntimeAgentHistoryReader(
  container: ControlPlaneContainer,
  options: { fetch?: typeof globalThis.fetch; timeoutMs?: number } = {},
): ConversationHistoryReader {
  return new RuntimeAgentConversationHistoryReader({
    config: container.config,
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });
}

function bearerTokenFromHeader(header: string | undefined): string {
  if (!header) return '';
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match?.[1] ?? '';
}

const INTERNAL_BODY_LIMIT_BYTES = 4 * 1024 * 1024;

async function readInternalJson<T>(c: Context<AppEnv>, schema: ZodType<T>): Promise<T> {
  const raw = await c.req.text();
  if (Buffer.byteLength(raw, 'utf8') > INTERNAL_BODY_LIMIT_BYTES) {
    throw new InternalApiError('INVALID_REQUEST', { detail: 'Request body is too large' });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new InternalApiError('INVALID_REQUEST', { detail: 'Request body must be valid JSON' });
  }
  const result = schema.safeParse(parsed);
  if (!result.success) {
    throw new InternalApiError('INVALID_REQUEST', { detail: 'Request validation failed' });
  }
  return result.data;
}

async function handleInternal(
  c: Context<AppEnv>,
  logger: Logger,
  fn: () => Promise<Response>,
): Promise<Response> {
  try {
    return await fn();
  } catch (error) {
    if (isInternalApiError(error)) {
      return internalProblemResponse(c.get('requestId') ?? 'req_internal', error);
    }
    if (error instanceof ZodError) {
      return internalProblemResponse(
        c.get('requestId') ?? 'req_internal',
        new InternalApiError('INVALID_REQUEST', { detail: 'Request validation failed' }),
      );
    }
    if (error instanceof ApiProblemError) {
      const mapped = new InternalApiError(error.code, {
        ...(error.detail === undefined ? {} : { detail: error.detail }),
      });
      return internalProblemResponse(c.get('requestId') ?? 'req_internal', mapped);
    }
    logger.error?.('internal_callback_failed', {
      requestId: c.get('requestId'),
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return internalProblemResponse(
      c.get('requestId') ?? 'req_internal',
      new InternalApiError('INTERNAL_ERROR'),
    );
  }
}

export function createT09RouteExtensions(
  container: ControlPlaneContainer,
  options: T09Options = {},
): ControlPlaneRouteExtensions {
  return {
    registerRoutes(app: Hono<AppEnv>) {
      const logger = options.logger ?? container.logger ?? silentLogger;
      const services = createT09Services(container, { ...options, logger });
      const { turnApi, relay, internal } = services;

      app.post('/v1/sessions/:sessionId/messages', async (c) => {
        const auth = c.get('auth');
        const accept = negotiateMessageAccept(c.req.header('accept'));
        if (!accept.ok) {
          throw new ApiProblemError('NOT_ACCEPTABLE');
        }
        const raw = await readJsonObject(c, { required: true });
        const parsedBody = SendMessageRequestSchema.safeParse(raw);
        if (!parsedBody.success) {
          throw new ApiProblemError('INVALID_REQUEST', { detail: 'Request validation failed' });
        }
        const body: SendMessageRequest = parsedBody.data;
        const idempotencyKey = parseIdempotencyKey(c);
        const result = await turnApi.sendMessage({
          ownerId: auth.ownerId,
          sessionId: c.req.param('sessionId'),
          body,
          ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
          accept: accept.mediaType,
        });
        if (result.status === 200) {
          return new Response(result.stream, { status: 200, headers: sseResponseHeaders() });
        }
        return jsonResponse(result.turn, { status: 202 });
      });

      app.get('/v1/sessions/:sessionId/turns', async (c) => {
        const auth = c.get('auth');
        const limit = parseLimitQuery(c, 50, 200);
        const cursor = c.req.query('cursor');
        const result = await turnApi.listTurns({
          ownerId: auth.ownerId,
          sessionId: c.req.param('sessionId'),
          limit,
          ...(cursor === undefined ? {} : { cursor }),
        });
        return jsonResponse(result, { status: 200 });
      });

      app.get('/v1/sessions/:sessionId/turns/:turnId', async (c) => {
        const auth = c.get('auth');
        const turn = await turnApi.getTurn(
          auth.ownerId,
          c.req.param('sessionId'),
          c.req.param('turnId'),
        );
        return jsonResponse(turn, { status: 200 });
      });

      app.get('/v1/sessions/:sessionId/turns/:turnId/events', async (c) => {
        const auth = c.get('auth');
        const accept = negotiateEventAccept(c.req.header('accept'));
        if (!accept.ok) {
          throw new ApiProblemError('NOT_ACCEPTABLE');
        }
        return relay.streamTurnEvents({
          ownerId: auth.ownerId,
          sessionId: c.req.param('sessionId'),
          turnId: c.req.param('turnId'),
          lastEventId: c.req.header('last-event-id') ?? null,
          after: c.req.query('after') ?? null,
          accept: c.req.header('accept') ?? null,
        });
      });

      app.post('/internal/v1/runtimes/:runtimeId/ready', async (c) =>
        handleInternal(c, logger, async () => {
          const body = await readInternalJson(c, RuntimeReadyRequestSchema);
          await internal.ready(
            c.req.param('runtimeId'),
            body,
            bearerTokenFromHeader(c.req.header('authorization')),
          );
          return jsonResponse({ ok: true }, { status: 200 });
        }),
      );

      app.post('/internal/v1/runtimes/:runtimeId/heartbeat', async (c) =>
        handleInternal(c, logger, async () => {
          const body = await readInternalJson(c, HeartbeatRequestSchema);
          await internal.heartbeat(
            c.req.param('runtimeId'),
            body,
            bearerTokenFromHeader(c.req.header('authorization')),
          );
          return jsonResponse({ ok: true }, { status: 200 });
        }),
      );

      app.post('/internal/v1/runtimes/:runtimeId/turns/:turnId/prompt-accepted', async (c) =>
        handleInternal(c, logger, async () => {
          const body = await readInternalJson(c, PromptAcceptedRequestSchema);
          const result = await internal.promptAccepted(
            c.req.param('runtimeId'),
            c.req.param('turnId'),
            body,
            bearerTokenFromHeader(c.req.header('authorization')),
          );
          return jsonResponse(PromptAcceptedResponseSchema.parse(result), { status: 200 });
        }),
      );

      app.post('/internal/v1/runtimes/:runtimeId/turns/:turnId/timeout', async (c) =>
        handleInternal(c, logger, async () => {
          const body = await readInternalJson(c, TurnTimeoutRequestSchema);
          await internal.timeout(
            c.req.param('runtimeId'),
            c.req.param('turnId'),
            body,
            bearerTokenFromHeader(c.req.header('authorization')),
          );
          return jsonResponse({ ok: true }, { status: 200 });
        }),
      );

      app.post('/internal/v1/runtimes/:runtimeId/recovery-complete', async (c) =>
        handleInternal(c, logger, async () => {
          const body = await readInternalJson(c, ScopedRecoveryRequestSchema);
          const result = await internal.recoveryComplete(
            c.req.param('runtimeId'),
            body,
            bearerTokenFromHeader(c.req.header('authorization')),
          );
          return jsonResponse(ScopedRecoveryResponseSchema.parse(result), { status: 200 });
        }),
      );

      app.post('/internal/v1/runtimes/:runtimeId/events:batch', async (c) =>
        handleInternal(c, logger, async () => {
          const body = await readInternalJson(c, EventBatchRequestSchema);
          const result = await internal.eventsBatch(
            c.req.param('runtimeId'),
            body,
            bearerTokenFromHeader(c.req.header('authorization')),
          );
          return jsonResponse(EventBatchResponseSchema.parse(result), { status: 200 });
        }),
      );

      app.post('/internal/v1/runtimes/:runtimeId/idle', async (c) =>
        handleInternal(c, logger, async () => {
          const body = await readInternalJson(c, IdleRequestSchema);
          const result = await internal.idle(
            c.req.param('runtimeId'),
            body,
            bearerTokenFromHeader(c.req.header('authorization')),
          );
          return jsonResponse(IdleResponseSchema.parse(result), { status: 200 });
        }),
      );

      registerT10Routes(app, container, {
        ...(options.publishOutbox ? { publishOutbox: options.publishOutbox } : {}),
        logger,
      });
    },
  };
}

export type { InternalIngestService, TurnApiService, TurnEventsRelayServicePort };
