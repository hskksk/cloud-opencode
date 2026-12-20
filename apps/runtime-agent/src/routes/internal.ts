import { randomUUID } from 'node:crypto';
import { Hono, type Context } from 'hono';
import {
  RuntimeClaimsSchema,
  ReconcileRequestBodySchema,
  TurnCommandRequestSchema,
} from '../api-schemas.js';
import type { RuntimeClaims } from '../api-schemas.js';
import { verifyRuntimeBearerToken } from '../auth.js';
import { RuntimeAgentError, isRuntimeAgentError, type RuntimeAgentErrorCode } from '../errors.js';
import { ControlPlaneHttpError, isControlPlaneHttpError } from '../cp/client.js';
import type { RuntimeAgentService } from '../services/runtime-agent.js';
import { isRecord } from '../util/async.js';

const PROBLEM_STATUS: Readonly<Record<RuntimeAgentErrorCode, number>> = {
  UNAUTHORIZED: 401,
  RUNTIME_UNAUTHORIZED: 401,
  INVALID_REQUEST: 400,
  TURN_NOT_FOUND: 404,
  SESSION_BUSY: 409,
  RUNTIME_STOPPING: 409,
  SESSION_RECOVERY_REQUIRED: 409,
  RUNTIME_GENERATION_MISMATCH: 409,
  OPENCODE_SESSION_MISMATCH: 409,
  RUNTIME_NOT_READY: 503,
  INTERNAL_ERROR: 500,
};

function problemBody(input: {
  code: string;
  status: number;
  title: string;
  detail?: string;
  instance?: string;
}): string {
  return JSON.stringify({
    type: 'about:blank',
    title: input.title,
    status: input.status,
    ...(input.detail === undefined ? {} : { detail: input.detail }),
    ...(input.instance === undefined ? {} : { instance: input.instance }),
    code: input.code,
    requestId: `req_${randomUUID().replace(/-/g, '')}`,
  });
}

function problemResponse(
  c: Context,
  code: string,
  status: number,
  title: string,
  detail?: string,
  instance?: string,
): Response {
  return c.body(
    problemBody({
      code,
      status,
      title,
      ...(detail === undefined ? {} : { detail }),
      ...(instance === undefined ? {} : { instance }),
    }),
    status as 400,
    { 'content-type': 'application/problem+json; charset=utf-8' },
  );
}

export async function readOptionalJson(c: Context): Promise<unknown> {
  const raw = await c.req.text();
  if (raw.trim().length === 0) {
    return undefined;
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new RuntimeAgentError('INVALID_REQUEST', 'Request body is not valid JSON');
  }
}

function parseWithSchema<T>(
  schema: {
    safeParse(value: unknown):
      | { success: true; data: T }
      | {
          success: false;
          error: { issues: readonly { path: readonly PropertyKey[]; message: string }[] };
        };
  },
  value: unknown,
): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const path = first?.path.map((segment) => String(segment)).join('.') ?? '';
    throw new RuntimeAgentError('INVALID_REQUEST', 'Request validation failed', {
      detail:
        first === undefined
          ? 'Invalid request body'
          : `Invalid request${path.length > 0 ? ` (${path})` : ''}: ${first.message}`,
    });
  }
  return parsed.data;
}

function parseOptionalClaims(value: unknown): RuntimeClaims {
  if (value === undefined || value === null) {
    return {};
  }
  return parseWithSchema<RuntimeClaims>(RuntimeClaimsSchema, value);
}

export function createInternalApp(service: RuntimeAgentService, runtimeToken: string): Hono {
  const app = new Hono();

  app.use('*', async (c, next) => {
    if (!verifyRuntimeBearerToken(c.req.header('authorization'), runtimeToken)) {
      return problemResponse(c, 'RUNTIME_UNAUTHORIZED', 401, 'RUNTIME_UNAUTHORIZED');
    }
    await next();
  });

  app.get('/internal/health', (c) => c.json({ status: 'ok' }));

  app.get('/internal/status', (c) => c.json(service.getStatus()));

  app.post('/internal/turns', async (c) => {
    const body = parseWithSchema(TurnCommandRequestSchema, await readOptionalJson(c));
    const result = await service.startTurn(body);
    return c.json(result);
  });

  app.post('/internal/turns/:turnId/interrupt', async (c) => {
    const claims = parseOptionalClaims(await readOptionalJson(c));
    const result = await service.interruptTurn(c.req.param('turnId'), claims);
    return c.json(result);
  });

  app.get('/internal/sessions/:opencodeSessionId/messages', async (c) => {
    const query: { limit?: string; order?: string; cursor?: string } = {};
    const limit = c.req.query('limit');
    const order = c.req.query('order');
    const cursor = c.req.query('cursor');
    if (limit !== undefined) query.limit = limit;
    if (order !== undefined) query.order = order;
    if (cursor !== undefined) query.cursor = cursor;
    const messages = await service.listSessionMessages(c.req.param('opencodeSessionId'), query);
    return c.json(messages);
  });

  app.get('/internal/turns/:turnId/events', async (c) => {
    const rawAfter = c.req.query('afterAgentSeq');
    let afterAgentSeq = -1;
    if (rawAfter !== undefined && rawAfter.length > 0) {
      if (!/^-?\d+$/.test(rawAfter)) {
        throw new RuntimeAgentError('INVALID_REQUEST', 'afterAgentSeq must be an integer');
      }
      const parsed = Number(rawAfter);
      if (!Number.isSafeInteger(parsed) || parsed < -1) {
        throw new RuntimeAgentError('INVALID_REQUEST', 'afterAgentSeq must be an integer >= -1');
      }
      afterAgentSeq = parsed;
    }
    const events = await service.drainSpoolEvents(c.req.param('turnId'), afterAgentSeq);
    const body = events.map((event) => JSON.stringify(event)).join('\n');
    return c.body(body.length === 0 ? '' : `${body}\n`, 200, {
      'content-type': 'application/x-ndjson; charset=utf-8',
      'cache-control': 'no-store',
    });
  });

  app.post('/internal/turns/:turnId/reconcile', async (c) => {
    const raw = await readOptionalJson(c);
    const bodyIndex = isRecord(raw) ? raw : {};
    const body = parseWithSchema(ReconcileRequestBodySchema, bodyIndex);
    const result = await service.reconcileTurn(c.req.param('turnId'), body);
    return c.json(result);
  });

  app.post('/internal/shutdown/prepare', async (c) => {
    const claims = parseOptionalClaims(await readOptionalJson(c));
    service.assertRuntimeClaims(claims);
    const status = await service.prepareShutdown();
    return c.json({ ok: true, status });
  });

  app.post('/internal/shutdown/finalize', async (c) => {
    const claims = parseOptionalClaims(await readOptionalJson(c));
    service.assertRuntimeClaims(claims);
    await service.finalizeShutdown();
    return c.json({ ok: true });
  });

  app.notFound((c) =>
    problemResponse(c, 'INVALID_REQUEST', 404, 'NOT_FOUND', 'Route not found', c.req.path),
  );

  app.onError((error, c) => {
    if (isRuntimeAgentError(error)) {
      return problemResponse(
        c,
        error.code,
        error.status ?? PROBLEM_STATUS[error.code],
        error.code,
        error.detail ?? error.message,
        c.req.path,
      );
    }
    if (isControlPlaneHttpError(error)) {
      return problemResponse(
        c,
        'INTERNAL_ERROR',
        502,
        'INTERNAL_ERROR',
        `Control plane callback failed (${(error as ControlPlaneHttpError).code})`,
        c.req.path,
      );
    }
    return problemResponse(c, 'INTERNAL_ERROR', 500, 'INTERNAL_ERROR', undefined, c.req.path);
  });

  return app;
}
