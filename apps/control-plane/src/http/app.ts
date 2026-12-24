import { randomUUID } from 'node:crypto';
import { Hono, type Context } from 'hono';
import {
  CreateSessionRequestSchema,
  PresetIdSchema,
  SaveEnvironmentSchema,
  SaveRepositorySchema,
  HealthSchema,
  UpdateSessionRequestSchema,
  type CreateSessionRequest,
  type UpdateSessionRequest,
} from '@cloud-opencode/contracts';
import { SessionPresetRepository, type OutboxEventRow } from '@cloud-opencode/db';
import type { ControlPlaneContainer } from '../container.js';
import { ApiProblemError } from '../errors.js';
import { problemResponse, toApiProblemError } from './problem.js';
import { jsonResponse, parseIdempotencyKey, parseLimitQuery, readJsonObject } from './request.js';
import { assertRepositoryAllowed, parseSessionPhaseFilter } from '../services/session-service.js';
import { toRuntimeDto } from '../services/session-dto.js';
import type { AuthenticatedApiKey } from '../services/api-keys.js';
import type { HistoryOrder } from '../services/history-service.js';
import { rateLimitHeaders } from '../services/rate-limit.js';
import { selectionCatalog } from '../services/catalog.js';

export interface AppEnv {
  Variables: {
    requestId: string;
    auth: AuthenticatedApiKey;
  };
}

export interface ControlPlaneRouteExtensions {
  registerRoutes?(app: Hono<AppEnv>, container: ControlPlaneContainer): void;
}

function requestIdOf(c: Context<AppEnv>): string {
  const existing = c.get('requestId');
  if (typeof existing === 'string' && existing.length > 0) return existing;
  const generated = `req_${randomUUID()}`;
  c.set('requestId', generated);
  return generated;
}

function parseBody<T>(
  schema: {
    safeParse(value: unknown): { success: true; data: T } | { success: false; error: unknown };
  },
  raw: Record<string, unknown>,
): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new ApiProblemError('INVALID_REQUEST', { detail: 'Request validation failed' });
  }
  return parsed.data;
}

/**
 * Schedule the immediate publish right after commit. On Vercel this is wired
 * through waitUntil so the response does not wait on Queue I/O; if the
 * Function is interrupted, the outbox row stays unpublished and the
 * dispatcher/Reaper republishes it with the same operationId idempotencyKey.
 */
export async function publishOutboxAfterCommit(
  container: ControlPlaneContainer,
  outbox: OutboxEventRow | null | undefined,
): Promise<void> {
  if (!outbox || outbox.publishedAt !== null) return;
  const task = async (): Promise<unknown> => container.outboxPublisher.publish(outbox);
  if (container.afterCommit) {
    try {
      container.afterCommit(task);
      return;
    } catch (error) {
      container.logger.warn?.('after_commit_schedule_failed', {
        operationId: outbox.operationId,
        message: error instanceof Error ? error.message : String(error),
      });
      return;
    }
  }
  await task();
}

function applyResponseHeaders(c: Context<AppEnv>, headers: Readonly<Record<string, string>>): void {
  const response = c.res;
  if (!(response instanceof Response)) return;
  let replacement: Headers | null = null;
  for (const [key, value] of Object.entries(headers)) {
    if (replacement !== null) {
      replacement.set(key, value);
      continue;
    }
    try {
      response.headers.set(key, value);
    } catch {
      replacement = new Headers(response.headers);
      replacement.set(key, value);
    }
  }
  if (replacement !== null) {
    c.res = new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: replacement,
    });
  }
}

export function createApp(
  container: ControlPlaneContainer,
  extensions: ControlPlaneRouteExtensions = {},
): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const presets = new SessionPresetRepository(container.db);

  app.use('*', async (c, next) => {
    const incoming = c.req.header('x-request-id');
    const requestId =
      incoming !== undefined && incoming.trim().length > 0
        ? incoming.trim()
        : `req_${randomUUID()}`;
    c.set('requestId', requestId);
    const startedAt = Date.now();
    await next();
    const response = c.res;
    if (response instanceof Response) {
      try {
        response.headers.set('x-request-id', requestId);
      } catch {
        const headers = new Headers(response.headers);
        headers.set('x-request-id', requestId);
        c.res = new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      }
    }
    // Completion log: never include headers, request bodies or tokens.
    const auth = c.get('auth') as AuthenticatedApiKey | undefined;
    const ownerId = auth !== undefined && typeof auth.ownerId === 'string' ? auth.ownerId : null;
    container.logger.info?.('request_completed', {
      requestId,
      method: c.req.method,
      path: c.req.path,
      status: c.res instanceof Response ? c.res.status : 0,
      durationMs: Date.now() - startedAt,
      ...(ownerId === null ? {} : { ownerId }),
    });
  });

  app.use('/v1/*', async (c, next) => {
    if (c.req.method === 'GET' && c.req.path === '/v1/health') {
      await next();
      return;
    }
    const header = c.req.header('authorization');
    const match = header ? /^Bearer\s+(\S+)$/i.exec(header.trim()) : null;
    const token = match?.[1];
    if (!token) {
      throw new ApiProblemError('UNAUTHORIZED');
    }
    const auth = await container.apiKeys.authenticate(token);
    if (!auth) {
      throw new ApiProblemError('UNAUTHORIZED');
    }
    c.set('auth', auth);
    const limiter = container.rateLimiter;
    let limitHeaders: Record<string, string> | null = null;
    if (limiter) {
      const decision = limiter.check({
        ownerId: auth.ownerId,
        method: c.req.method,
        path: c.req.path,
      });
      limitHeaders = rateLimitHeaders(decision);
      if (!decision.allowed) {
        throw new ApiProblemError('RATE_LIMITED', {
          ...(decision.retryAfterSeconds === undefined
            ? {}
            : { retryAfterSeconds: decision.retryAfterSeconds }),
          headers: limitHeaders,
        });
      }
    }
    await next();
    if (limitHeaders !== null) {
      applyResponseHeaders(c, limitHeaders);
    }
  });

  app.get('/v1/health', () => {
    return jsonResponse(HealthSchema.parse({ status: 'ok' }), { status: 200 });
  });

  app.get('/v1/environments', async (c) =>
    jsonResponse({ items: await presets.listEnvironments(c.get('auth').ownerId) }),
  );
  app.put('/v1/environments/:id', async (c) => {
    const id = PresetIdSchema.parse(c.req.param('id'));
    const body = parseBody(SaveEnvironmentSchema, await readJsonObject(c, { required: true }));
    return jsonResponse(await presets.saveEnvironment(c.get('auth').ownerId, id, body));
  });
  app.delete('/v1/environments/:id', async (c) => {
    const id = PresetIdSchema.parse(c.req.param('id'));
    await presets.deleteEnvironment(c.get('auth').ownerId, id);
    return jsonResponse({ id });
  });

  app.get('/v1/repositories', async (c) =>
    jsonResponse({ items: await presets.listRepositories(c.get('auth').ownerId) }),
  );
  app.put('/v1/repositories/:id', async (c) => {
    const id = PresetIdSchema.parse(c.req.param('id'));
    const body = parseBody(SaveRepositorySchema, await readJsonObject(c, { required: true }));
    const { ownerId } = c.get('auth');
    assertRepositoryAllowed(container.config, ownerId, body.url);
    return jsonResponse(await presets.saveRepository(ownerId, id, body));
  });
  app.delete('/v1/repositories/:id', async (c) => {
    const id = PresetIdSchema.parse(c.req.param('id'));
    await presets.deleteRepository(c.get('auth').ownerId, id);
    return jsonResponse({ id });
  });

  app.post('/v1/sessions', async (c) => {
    const auth = c.get('auth');
    const raw = await readJsonObject(c, { required: false });
    const body: CreateSessionRequest = parseBody(CreateSessionRequestSchema, raw);
    const idempotencyKey = parseIdempotencyKey(c);
    const result = await container.sessions.create(auth.ownerId, {
      body,
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
    });
    await publishOutboxAfterCommit(container, result.outbox);
    return jsonResponse(result.session, {
      status: 201,
      headers: { location: `/v1/sessions/${result.session.id}` },
    });
  });

  app.get('/v1/catalog', () => jsonResponse(selectionCatalog(container.config), { status: 200 }));

  app.get('/v1/sessions', async (c) => {
    const auth = c.get('auth');
    const limit = parseLimitQuery(c, 50, 200);
    const phase = parseSessionPhaseFilter(c.req.query('phase'));
    const cursor = c.req.query('cursor');
    const q = c.req.query('q');
    const result = await container.sessions.list({
      ownerId: auth.ownerId,
      limit,
      ...(phase === undefined ? {} : { phase }),
      ...(cursor === undefined ? {} : { cursor }),
      ...(q === undefined ? {} : { q }),
    });
    return jsonResponse(result, { status: 200 });
  });

  app.get('/v1/sessions/:sessionId', async (c) => {
    const auth = c.get('auth');
    const session = await container.sessions.get(auth.ownerId, c.req.param('sessionId'));
    return jsonResponse(session, { status: 200 });
  });

  app.patch('/v1/sessions/:sessionId', async (c) => {
    const auth = c.get('auth');
    const raw = await readJsonObject(c, { required: true });
    const patch: UpdateSessionRequest = parseBody(UpdateSessionRequestSchema, raw);
    const session = await container.sessions.update({
      ownerId: auth.ownerId,
      sessionId: c.req.param('sessionId'),
      patch,
    });
    return jsonResponse(session, { status: 200 });
  });

  app.delete('/v1/sessions/:sessionId', async (c) => {
    const auth = c.get('auth');
    const result = await container.deletion.requestDelete({
      ownerId: auth.ownerId,
      sessionId: c.req.param('sessionId'),
    });
    await publishOutboxAfterCommit(container, result.outbox);
    return jsonResponse(result.session, { status: 202 });
  });

  app.get('/v1/sessions/:sessionId/runtime', async (c) => {
    const auth = c.get('auth');
    const runtime = await container.runtime.getRuntime(auth.ownerId, c.req.param('sessionId'));
    return jsonResponse(runtime, { status: 200 });
  });

  app.post('/v1/sessions/:sessionId/runtime/start', async (c) => {
    const auth = c.get('auth');
    await readJsonObject(c, { required: false });
    const idempotencyKey = parseIdempotencyKey(c);
    const result = await container.runtime.startRuntime({
      ownerId: auth.ownerId,
      sessionId: c.req.param('sessionId'),
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
    });
    await publishOutboxAfterCommit(container, result.outbox);
    return jsonResponse(result.runtime, { status: 202 });
  });

  app.get('/v1/sessions/:sessionId/messages', async (c) => {
    const auth = c.get('auth');
    const limit = parseLimitQuery(c, 50, 200);
    const rawOrder = c.req.query('order');
    let order: HistoryOrder = 'asc';
    if (rawOrder !== undefined) {
      if (rawOrder !== 'asc' && rawOrder !== 'desc') {
        throw new ApiProblemError('INVALID_REQUEST', {
          detail: 'order must be asc or desc',
        });
      }
      order = rawOrder;
    }
    const cursor = c.req.query('cursor');
    const runtime = c.req.query('runtime');
    if (runtime !== undefined && runtime !== 'never') {
      throw new ApiProblemError('INVALID_REQUEST', { detail: 'runtime must be never' });
    }
    const result = await container.history.listMessages({
      ownerId: auth.ownerId,
      sessionId: c.req.param('sessionId'),
      limit,
      order,
      ...(cursor === undefined ? {} : { cursor }),
      ...(runtime === undefined ? {} : { runtime }),
    });
    return jsonResponse(result, { status: 200 });
  });

  if (extensions.registerRoutes) {
    extensions.registerRoutes(app, container);
  }

  app.onError((error, c) => {
    const requestId = requestIdOf(c);
    const apiError = toApiProblemError(error);
    if (apiError.code === 'INTERNAL_ERROR' || apiError.status >= 500) {
      container.logger.error?.('request_failed', {
        requestId,
        method: c.req.method,
        path: c.req.path,
        status: apiError.status,
        code: apiError.code,
        errorName: error instanceof Error ? error.name : typeof error,
      });
    }
    return problemResponse(requestId, apiError);
  });

  app.notFound((c) => {
    const requestId = requestIdOf(c);
    return problemResponse(
      requestId,
      new ApiProblemError('INVALID_REQUEST', {
        detail: 'Route not found',
      }),
    );
  });

  return app;
}

export type { Context };
export { toRuntimeDto };
