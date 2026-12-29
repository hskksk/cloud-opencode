import { describe, expect, it } from 'vitest';
import type { Hono } from 'hono';
import {
  ProblemSchema,
  SessionListResponseSchema,
  ScopedSessionSchema,
  type Session,
} from '@cloud-opencode/contracts';
import { createPublicApiHandler, type VercelHandler } from '../src/functions/public-api.js';
import { createApp, type AppEnv, type ControlPlaneRouteExtensions } from '../src/http/app.js';
import { generateApiKey } from '../src/services/api-keys.js';
import { createHarness, hasDatabase, seedApiKey, seedOwner, type TestHarness } from './helpers.js';

const describeIntegration = hasDatabase ? describe : describe.skip;

interface ApiResult<T = unknown> {
  status: number;
  headers: Headers;
  body: T;
  text: string;
}

async function api<T = unknown>(
  app: Hono<AppEnv> | VercelHandler,
  method: string,
  path: string,
  options: {
    token?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
): Promise<ApiResult<T>> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  let body: string | undefined;
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  const request = new Request(`https://api.test${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body }),
  });
  const response = await (typeof app === 'function' ? app(request) : app.request(request));
  const text = await response.text();
  let parsed: unknown = undefined;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      parsed = undefined;
    }
  }
  return { status: response.status, headers: response.headers, body: parsed as T, text };
}

async function withHarness<T>(
  options: Parameters<typeof createHarness>[0],
  fn: (harness: TestHarness, app: Hono<AppEnv>) => Promise<T>,
): Promise<T> {
  const harness = await createHarness(options);
  try {
    const app = createApp(harness.container);
    return await fn(harness, app);
  } finally {
    await harness.close();
  }
}

describeIntegration('control-plane public API integration', () => {
  it('serves the public API through the Vercel rewrite handler', async () => {
    await withHarness({}, async (harness) => {
      const handler = createPublicApiHandler(harness.container);
      expect((await api(handler, 'GET', '/v1/health')).body).toEqual({ status: 'ok' });
      expect((await api(handler, 'GET', '/api/v1/health')).body).toEqual({ status: 'ok' });
      expect((await api(handler, 'GET', '/api/handler?__path=/v1/health')).body).toEqual({
        status: 'ok',
      });
      expect((await api(handler, 'GET', '/api/handler?__path=/v1/sessions')).status).toBe(401);
      const list = await api(handler, 'GET', '/api/handler?__path=/v1/sessions&limit=1', {
        token: harness.tokens.own_a,
      });
      expect(list.status).toBe(200);
      expect(SessionListResponseSchema.parse(list.body).items).toEqual([]);

      const relative = new Request('https://api.test/v1/health', {
        headers: { host: 'cloud-opencode-test.vercel.app' },
      });
      Object.defineProperty(relative, 'url', {
        value: '/v1/health?__path=%2Fv1%2Fhealth&path=health',
        configurable: true,
      });
      const relativeResponse = await handler(relative);
      expect(relativeResponse.status).toBe(200);
      expect(await relativeResponse.json()).toEqual({ status: 'ok' });
    });
  });

  it('serves unauthenticated health and returns RFC 9457 problems for auth failures', async () => {
    await withHarness({}, async (harness, app) => {
      const health = await api(app, 'GET', '/v1/health');
      expect(health.status).toBe(200);
      expect(health.body).toEqual({ status: 'ok' });
      expect(health.headers.get('x-request-id')).toBeTruthy();

      const missing = await api(app, 'GET', '/v1/sessions', {
        headers: { 'x-request-id': 'req_custom_123' },
      });
      expect(missing.status).toBe(401);
      expect(missing.headers.get('content-type')).toContain('application/problem+json');
      const problem = ProblemSchema.parse(missing.body);
      expect(problem).toMatchObject({
        code: 'UNAUTHORIZED',
        status: 401,
        requestId: 'req_custom_123',
      });

      const invalid = await api(app, 'GET', '/v1/sessions', { token: 'co_bad_key' });
      expect(invalid.status).toBe(401);
      expect(ProblemSchema.parse(invalid.body).code).toBe('UNAUTHORIZED');

      const disabledKey = generateApiKey(harness.config.apiKeyPepper);
      await seedOwner(harness.adminSql, 'own_disabled', 'disabled');
      await seedApiKey(harness.adminSql, {
        id: disabledKey.id,
        ownerId: 'own_disabled',
        keyPrefix: disabledKey.keyPrefix,
        keyHash: disabledKey.keyHash,
      });
      const disabled = await api(app, 'GET', '/v1/sessions', { token: disabledKey.apiKey });
      expect(disabled.status).toBe(401);

      const revokedKey = generateApiKey(harness.config.apiKeyPepper);
      await seedApiKey(harness.adminSql, {
        id: revokedKey.id,
        ownerId: 'own_a',
        keyPrefix: revokedKey.keyPrefix,
        keyHash: revokedKey.keyHash,
        revokedAt: new Date(),
      });
      expect((await api(app, 'GET', '/v1/sessions', { token: revokedKey.apiKey })).status).toBe(
        401,
      );

      const expiredKey = generateApiKey(harness.config.apiKeyPepper);
      await seedApiKey(harness.adminSql, {
        id: expiredKey.id,
        ownerId: 'own_a',
        keyPrefix: expiredKey.keyPrefix,
        keyHash: expiredKey.keyHash,
        expiresAt: new Date(Date.now() - 60_000),
      });
      expect((await api(app, 'GET', '/v1/sessions', { token: expiredKey.apiKey })).status).toBe(
        401,
      );
    });
  });

  it('creates sessions with idempotency, validates source allowlist and publishes outbox once', async () => {
    await withHarness({}, async (harness, app) => {
      const createBody = {
        title: 'My Session',
        agent: 'build',
        model: 'openai/gpt-5',
        source: {
          type: 'git',
          url: 'https://github.com/example/repo.git',
          ref: 'main',
        },
        network: { domains: ['api.example.com'] },
        volume: { sizeGiB: 5 },
        metadata: { env: 'test' },
      };
      const created = await api<Session>(app, 'POST', '/v1/sessions', {
        token: harness.tokens.own_a,
        headers: { 'idempotency-key': 'idem-create-0001' },
        body: createBody,
      });
      expect(created.status).toBe(201);
      const session = ScopedSessionSchema.parse(created.body);
      expect(created.headers.get('location')).toBe(`/v1/sessions/${session.id}`);
      expect(session).toMatchObject({
        ownerId: 'own_a',
        title: 'My Session',
        phase: 'provisioning',
        opencodeSessionId: null,
        activeTurnId: null,
        agent: 'build',
        model: 'openai/gpt-5',
        source: { type: 'git', url: 'https://github.com/example/repo.git', ref: 'main' },
        network: { domains: ['api.example.com'] },
        metadata: { env: 'test' },
      });
      expect(session.volume).toMatchObject({ provider: 'vercel_drive', sizeGiB: 5 });

      expect(harness.queue.accepted).toHaveLength(1);
      const queued = harness.queue.accepted[0]!;
      expect(queued.topic).toBe('control-operations');
      expect(queued.idempotencyKey).toMatch(/^op_/);
      expect(queued.payload.operationId).toBe(queued.idempotencyKey);
      expect(JSON.stringify(queued.payload)).not.toContain('My Session');
      expect(JSON.stringify(queued.payload)).not.toContain('example/repo');
      const outboxRows = await harness.adminSql`
        select published_at, publish_attempts from control.outbox_events
      `;
      expect(outboxRows).toHaveLength(1);
      expect(outboxRows[0]?.published_at).not.toBeNull();
      expect(outboxRows[0]?.publish_attempts).toBe(1);

      const replay = await api<Session>(app, 'POST', '/v1/sessions', {
        token: harness.tokens.own_a,
        headers: { 'idempotency-key': 'idem-create-0001' },
        body: createBody,
      });
      expect(replay.status).toBe(201);
      expect(ScopedSessionSchema.parse(replay.body).id).toBe(session.id);
      expect(harness.queue.accepted).toHaveLength(1);
      const counts = await harness.adminSql`
        select
          (select count(*)::int from control.managed_sessions) as sessions,
          (select count(*)::int from control.operations) as operations,
          (select count(*)::int from control.outbox_events) as outbox
      `;
      expect(counts[0]).toEqual({ sessions: 1, operations: 1, outbox: 1 });

      const conflict = await api(app, 'POST', '/v1/sessions', {
        token: harness.tokens.own_a,
        headers: { 'idempotency-key': 'idem-create-0001' },
        body: { ...createBody, title: 'Different' },
      });
      expect(conflict.status).toBe(422);
      expect(ProblemSchema.parse(conflict.body).code).toBe('IDEMPOTENCY_CONFLICT');

      const invalidKey = await api(app, 'POST', '/v1/sessions', {
        token: harness.tokens.own_a,
        headers: { 'idempotency-key': 'short' },
        body: {},
      });
      expect(invalidKey.status).toBe(400);
      expect(ProblemSchema.parse(invalidKey.body).code).toBe('INVALID_REQUEST');

      const invalidBody = await api(app, 'POST', '/v1/sessions', {
        token: harness.tokens.own_a,
        body: { unknownField: true },
      });
      expect(invalidBody.status).toBe(400);
      expect(ProblemSchema.parse(invalidBody.body).code).toBe('INVALID_REQUEST');

      const disallowed = await api(app, 'POST', '/v1/sessions', {
        token: harness.tokens.own_b,
        body: {
          source: { type: 'git', url: 'https://github.com/example/repo.git' },
        },
      });
      expect(disallowed.status).toBe(403);
      expect(ProblemSchema.parse(disallowed.body).code).toBe('REPOSITORY_NOT_ALLOWED');

      // Owner scope also isolates idempotency keys: owner B may reuse the same key.
      const ownerBSession = await api<Session>(app, 'POST', '/v1/sessions', {
        token: harness.tokens.own_b,
        headers: { 'idempotency-key': 'idem-create-0001' },
        body: { title: 'Owner B' },
      });
      expect(ownerBSession.status).toBe(201);
      expect(ScopedSessionSchema.parse(ownerBSession.body).ownerId).toBe('own_b');
    });
  });

  it('supports get/list/patch/delete with owner isolation and deleting guards', async () => {
    await withHarness({}, async (harness, app) => {
      const created = await api<Session>(app, 'POST', '/v1/sessions', {
        token: harness.tokens.own_a,
        body: { title: 'Editable', metadata: { a: '1' } },
      });
      expect(created.status).toBe(201);
      const sessionId = ScopedSessionSchema.parse(created.body).id;

      const getA = await api<Session>(app, 'GET', `/v1/sessions/${sessionId}`, {
        token: harness.tokens.own_a,
      });
      expect(getA.status).toBe(200);
      expect(ScopedSessionSchema.parse(getA.body).title).toBe('Editable');

      expect(
        (await api(app, 'GET', `/v1/sessions/${sessionId}`, { token: harness.tokens.own_b }))
          .status,
      ).toBe(404);
      expect(
        (
          await api(app, 'PATCH', `/v1/sessions/${sessionId}`, {
            token: harness.tokens.own_b,
            body: { title: 'hijack' },
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await api(app, 'DELETE', `/v1/sessions/${sessionId}`, {
            token: harness.tokens.own_b,
          })
        ).status,
      ).toBe(404);
      const listB = await api(app, 'GET', '/v1/sessions', { token: harness.tokens.own_b });
      expect(listB.status).toBe(200);
      expect(SessionListResponseSchema.parse(listB.body)).toEqual({ items: [], nextCursor: null });

      const patched = await api<Session>(app, 'PATCH', `/v1/sessions/${sessionId}`, {
        token: harness.tokens.own_a,
        body: { title: null, metadata: { replaced: 'yes' } },
      });
      expect(patched.status).toBe(200);
      expect(ScopedSessionSchema.parse(patched.body)).toMatchObject({
        title: null,
        metadata: { replaced: 'yes' },
      });
      const cleared = await api<Session>(app, 'PATCH', `/v1/sessions/${sessionId}`, {
        token: harness.tokens.own_a,
        body: { metadata: {} },
      });
      expect(ScopedSessionSchema.parse(cleared.body).metadata).toEqual({});

      const emptyPatch = await api(app, 'PATCH', `/v1/sessions/${sessionId}`, {
        token: harness.tokens.own_a,
        body: {},
      });
      expect(emptyPatch.status).toBe(400);
      expect(ProblemSchema.parse(emptyPatch.body).code).toBe('INVALID_REQUEST');
      const nullMetadata = await api(app, 'PATCH', `/v1/sessions/${sessionId}`, {
        token: harness.tokens.own_a,
        body: { metadata: null },
      });
      expect(nullMetadata.status).toBe(400);

      const deleted = await api<Session>(app, 'DELETE', `/v1/sessions/${sessionId}`, {
        token: harness.tokens.own_a,
      });
      expect(deleted.status).toBe(202);
      expect(ScopedSessionSchema.parse(deleted.body).phase).toBe('deleting');

      const deleteAgain = await api<Session>(app, 'DELETE', `/v1/sessions/${sessionId}`, {
        token: harness.tokens.own_a,
      });
      expect(deleteAgain.status).toBe(202);
      expect(ScopedSessionSchema.parse(deleteAgain.body).phase).toBe('deleting');

      const deleteOps = await harness.adminSql`
        select count(*)::int as count from control.operations where type = 'session.delete'
      `;
      expect(deleteOps[0]?.count).toBe(1);
      const deleteOutbox = await harness.adminSql`
        select count(*)::int as count from control.outbox_events oe
        join control.operations op on op.id = oe.operation_id
        where op.type = 'session.delete'
      `;
      expect(deleteOutbox[0]?.count).toBe(1);

      const getDeleting = await api<Session>(app, 'GET', `/v1/sessions/${sessionId}`, {
        token: harness.tokens.own_a,
      });
      expect(getDeleting.status).toBe(200);
      expect(ScopedSessionSchema.parse(getDeleting.body).phase).toBe('deleting');
      const patchDeleting = await api(app, 'PATCH', `/v1/sessions/${sessionId}`, {
        token: harness.tokens.own_a,
        body: { title: 'nope' },
      });
      expect(patchDeleting.status).toBe(409);
      expect(ProblemSchema.parse(patchDeleting.body).code).toBe('SESSION_DELETING');
      const startDeleting = await api(app, 'POST', `/v1/sessions/${sessionId}/runtime/start`, {
        token: harness.tokens.own_a,
      });
      expect(startDeleting.status).toBe(410);
      expect(ProblemSchema.parse(startDeleting.body).code).toBe('RUNTIME_API_GONE');
    });
  });

  it('paginates sessions with signed keyset cursors and phase filter scope', async () => {
    await withHarness({}, async (harness, app) => {
      const ids: string[] = [];
      for (let index = 0; index < 5; index += 1) {
        const created = await api<Session>(app, 'POST', '/v1/sessions', {
          token: harness.tokens.own_a,
          body: { title: `Session ${index}` },
        });
        expect(created.status).toBe(201);
        ids.push(ScopedSessionSchema.parse(created.body).id);
      }
      // Session 0/1 remain provisioning; session 2/4 become stopped (volume ready); session 3 deleted.
      await harness.adminSql`
        update control.volumes set state = 'ready' where session_id in (${ids[2]!}, ${ids[4]!})
      `;
      expect(
        (await api(app, 'DELETE', `/v1/sessions/${ids[3]}`, { token: harness.tokens.own_a }))
          .status,
      ).toBe(202);

      const listAll = await api(app, 'GET', '/v1/sessions?limit=2', {
        token: harness.tokens.own_a,
      });
      expect(listAll.status).toBe(200);
      const page1 = SessionListResponseSchema.parse(listAll.body);
      expect(page1.items).toHaveLength(2);
      expect(page1.nextCursor).toBeTruthy();

      const listPage2 = await api(
        app,
        'GET',
        `/v1/sessions?limit=2&cursor=${encodeURIComponent(page1.nextCursor!)}`,
        { token: harness.tokens.own_a },
      );
      expect(listPage2.status).toBe(200);
      const page2 = SessionListResponseSchema.parse(listPage2.body);
      expect(page2.items).toHaveLength(2);
      expect(page2.nextCursor).toBeTruthy();
      const listPage3 = await api(
        app,
        'GET',
        `/v1/sessions?limit=2&cursor=${encodeURIComponent(page2.nextCursor!)}`,
        { token: harness.tokens.own_a },
      );
      const page3 = SessionListResponseSchema.parse(listPage3.body);
      expect(page3.items).toHaveLength(1);
      expect(page3.nextCursor).toBeNull();
      const seenIds = [...page1.items, ...page2.items, ...page3.items].map((item) => item.id);
      expect(new Set(seenIds).size).toBe(5);
      expect(new Set(seenIds)).toEqual(new Set(ids));

      const tampered = await api(
        app,
        'GET',
        `/v1/sessions?cursor=${encodeURIComponent(`${page1.nextCursor!}x`)}`,
        { token: harness.tokens.own_a },
      );
      expect(tampered.status).toBe(400);
      expect(ProblemSchema.parse(tampered.body).code).toBe('INVALID_CURSOR');

      const filtered = await api(app, 'GET', '/v1/sessions?phase=stopped&limit=1', {
        token: harness.tokens.own_a,
      });
      expect(filtered.status).toBe(200);
      const filteredPage1 = SessionListResponseSchema.parse(filtered.body);
      expect(filteredPage1.items).toHaveLength(1);
      expect(filteredPage1.items[0]?.phase).toBe('stopped');
      expect(filteredPage1.nextCursor).toBeTruthy();
      const filteredPage2 = await api(
        app,
        'GET',
        `/v1/sessions?phase=stopped&limit=1&cursor=${encodeURIComponent(filteredPage1.nextCursor!)}`,
        { token: harness.tokens.own_a },
      );
      const filteredPage2Body = SessionListResponseSchema.parse(filteredPage2.body);
      expect(filteredPage2Body.items).toHaveLength(1);
      expect(filteredPage2Body.items[0]?.id).not.toBe(filteredPage1.items[0]?.id);
      expect(filteredPage2Body.nextCursor).toBeNull();

      const wrongFilter = await api(
        app,
        'GET',
        `/v1/sessions?cursor=${encodeURIComponent(filteredPage1.nextCursor!)}`,
        { token: harness.tokens.own_a },
      );
      expect(wrongFilter.status).toBe(400);
      expect(ProblemSchema.parse(wrongFilter.body).code).toBe('INVALID_CURSOR');

      for (const query of ['limit=0', 'limit=201', 'limit=abc', 'phase=bogus']) {
        const invalid = await api(app, 'GET', `/v1/sessions?${query}`, {
          token: harness.tokens.own_a,
        });
        expect(invalid.status).toBe(400);
        expect(ProblemSchema.parse(invalid.body).code).toBe('INVALID_REQUEST');
      }
      const badId = await api(app, 'GET', '/v1/sessions/not-a-session', {
        token: harness.tokens.own_a,
      });
      expect(badId.status).toBe(404);
      expect(ProblemSchema.parse(badId.body).code).toBe('SESSION_NOT_FOUND');
    });
  });

  it('exposes route extension points for T09/T10 without fabricating responses', async () => {
    await withHarness({}, async (harness) => {
      const extensions: ControlPlaneRouteExtensions = {
        registerRoutes(app) {
          app.get('/v1/extension-probe', (c) => {
            return c.json({ ownerId: c.get('auth').ownerId, requestId: c.get('requestId') });
          });
        },
      };
      const app = createApp(harness.container, extensions);
      const probe = await api<{ ownerId: string; requestId: string }>(
        app,
        'GET',
        '/v1/extension-probe',
        { token: harness.tokens.own_a },
      );
      expect(probe.status).toBe(200);
      expect(probe.body.ownerId).toBe('own_a');
      expect(probe.body.requestId).toBe(probe.headers.get('x-request-id'));
    });
  });
});
