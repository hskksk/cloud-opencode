import { describe, expect, it, vi } from 'vitest';
import type { Hono } from 'hono';
import {
  MAX_SESSION_PRESETS_PER_KIND,
  ProblemSchema,
  SessionListSchema,
  SessionSchema,
  type Session,
} from '@cloud-opencode/contracts';
import { createPublicApiHandler, type VercelHandler } from '../src/functions/public-api.js';
import { createApp, type AppEnv, type ControlPlaneRouteExtensions } from '../src/http/app.js';
import { createT10RouteExtensions } from '../src/t10/routes.js';
import { generateApiKey } from '../src/services/api-keys.js';
import {
  createHarness,
  hasDatabase,
  QueueDrainer,
  seedApiKey,
  seedOwner,
  type TestHarness,
} from './helpers.js';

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
  it('dispatches public presets and authenticated Runtime callbacks from the Vercel entry path', async () => {
    await withHarness({}, async (harness) => {
      const handler = createPublicApiHandler(harness.container);
      const token = harness.tokens.own_a;
      const id = 'e4ad2dd8-db42-4f65-a188-fa87fba78e9e';
      const preset = { name: 'Vercel', network: { domains: [] }, variables: {}, sandbox: {} };
      expect((await api(handler, 'GET', '/v1/health')).body).toEqual({ status: 'ok' });
      expect((await api(handler, 'GET', '/api/v1/health')).body).toEqual({ status: 'ok' });
      expect((await api(handler, 'GET', '/api/v1/repositories')).status).toBe(401);
      expect(
        (await api(handler, 'PUT', `/api/v1/environments/${id}`, { token, body: preset })).body,
      ).toEqual({ id, ...preset });
      expect((await api(handler, 'GET', '/v1/environments', { token })).body).toEqual({
        items: [{ id, ...preset }],
      });
      const callback = await api(handler, 'POST', '/api/internal/v1/runtimes/rtm_TEST/ready', {
        body: { sessionId: 'ses_TEST', runtimeGeneration: 1 },
      });
      expect(callback.status).toBe(401);
      expect(callback.body).toMatchObject({ code: 'RUNTIME_UNAUTHORIZED' });
    });
  });

  it('returns the configured selection catalog and searches before paging in owner scope', async () => {
    await withHarness(
      {
        configOverrides: {
          allowedModels: ['opencode-go/fast'],
          defaultModel: 'opencode-go/fast',
          allowedAgents: ['plan'],
        },
      },
      async (harness, app) => {
        const token = harness.tokens.own_a;
        expect((await api(app, 'GET', '/v1/catalog')).status).toBe(401);
        for (const invalid of ['%00', 'archive%7Fnotes']) {
          expect(
            (await api(app, 'GET', `/v1/sessions?q=${invalid}`, { token })).body,
          ).toMatchObject({ status: 400, code: 'INVALID_REQUEST' });
        }
        expect((await api(app, 'GET', '/v1/catalog', { token })).body).toMatchObject({
          models: [{ id: 'opencode-go/fast' }],
          agents: [{ id: 'plan' }],
          defaults: { model: 'opencode-go/fast', agent: 'plan' },
        });
        expect(
          (
            await api(app, 'POST', '/v1/sessions', {
              token,
              body: { agent: 'build' },
            })
          ).status,
        ).toBe(400);
        const matching = [];
        for (const [title, index] of [
          ['Ａｒｃｈｉｖｅ notes', '001'],
          ['archive notes 2', '002'],
        ] as const) {
          const response = await api<Session>(app, 'POST', '/v1/sessions', {
            token,
            body: { title },
          });
          expect(response.status).toBe(201);
          matching.push(response.body.id);
          await harness.adminSql`
          update control.managed_sessions
          set created_at = ${'2026-01-01T00:00:00.000' + index + 'Z'}::timestamptz
          where id = ${response.body.id}
        `;
        }
        await api(app, 'POST', '/v1/sessions', { token, body: { title: 'Other' } });
        await api(app, 'POST', '/v1/sessions', {
          token: harness.tokens.own_b,
          body: { title: 'Archive notes' },
        });
        const first = await api(app, 'GET', '/v1/sessions?limit=1&q=archive%20notes', { token });
        expect(first.status).toBe(200);
        const page = SessionListSchema.parse(first.body);
        expect(page.items.map((item) => item.id)).toEqual([matching[1]]);
        const after = encodeURIComponent(page.nextCursor!);
        const next = await api(
          app,
          'GET',
          `/v1/sessions?limit=1&q=ARCHIVE%20notes&cursor=${after}`,
          { token },
        );
        expect(SessionListSchema.parse(next.body).items.map((item) => item.id)).toEqual([
          matching[0],
        ]);
        expect(
          (await api(app, 'GET', `/v1/sessions?q=other&cursor=${after}`, { token })).body,
        ).toMatchObject({ code: 'INVALID_CURSOR' });
      },
    );
  });

  it('enforces the preset limit across concurrent creates and still permits edits', async () => {
    await withHarness({}, async (harness, app) => {
      const token = harness.tokens.own_a;
      const body = { name: 'Build', network: { domains: [] }, variables: {}, sandbox: {} };
      const a = 'e4ad2dd8-db42-4f65-a188-fa87fba78e9e';
      const b = '9e56e9b5-c929-4113-b48b-d6aada39fb6f';
      await harness.adminSql`
        insert into control.environments (owner_id, id, name, settings)
        select 'own_a', gen_random_uuid(), 'Fixture', '{"network":{"domains":[]},"sandbox":{},"variables":{}}'::jsonb
        from generate_series(1, ${MAX_SESSION_PRESETS_PER_KIND - 1})
      `;
      const responses = await Promise.all(
        [a, b].map((id) =>
          api<{ id?: string; code?: string }>(app, 'PUT', `/v1/environments/${id}`, {
            token,
            body,
          }),
        ),
      );
      expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
      expect(responses.find((response) => response.status === 409)?.body.code).toBe(
        'PRESET_LIMIT_REACHED',
      );
      const saved = responses.find((response) => response.status === 200)!.body.id!;
      const other = saved === a ? b : a;
      expect(
        (
          await api(app, 'PUT', `/v1/environments/${saved}`, {
            token,
            body: { ...body, name: 'Edited' },
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await api(app, 'PUT', `/v1/environments/${other}`, {
            token: harness.tokens.own_b,
            body,
          })
        ).status,
      ).toBe(200);
      expect((await api(app, 'DELETE', `/v1/environments/${saved}`, { token })).status).toBe(200);
      expect((await api(app, 'PUT', `/v1/environments/${other}`, { token, body })).status).toBe(
        200,
      );
    });
  });

  it('starts and resumes sessions using the saved settings after the registrations change', async () => {
    await withHarness({}, async (harness, app) => {
      const { own_a: token, own_b: otherToken } = harness.tokens;
      const environmentId = 'e4ad2dd8-db42-4f65-a188-fa87fba78e9e';
      const repositoryId = '9e56e9b5-c929-4113-b48b-d6aada39fb6f';
      const environmentPath = `/v1/environments/${environmentId}`;
      const repositoryPath = `/v1/repositories/${repositoryId}`;
      const environment = {
        name: 'Build',
        network: { domains: ['registry.npmjs.org'] },
        variables: { APP_ENV: 'test' },
        sandbox: { vcpus: 2, timeoutMs: 240_000 },
      };
      const repository = { name: 'Example', url: 'https://github.com/example/repo', ref: 'main' };

      expect((await api(app, 'PUT', environmentPath, { token, body: environment })).body).toEqual({
        ...environment,
        id: environmentId,
      });
      expect((await api(app, 'PUT', repositoryPath, { token, body: repository })).status).toBe(200);
      expect(
        (await api(app, 'PUT', repositoryPath, { token: otherToken, body: repository })).status,
      ).toBe(403);
      expect(
        (
          await api(app, 'PUT', environmentPath, {
            token,
            body: { ...environment, variables: { NODE_OPTIONS: '--inspect' } },
          })
        ).status,
      ).toBe(400);
      expect((await api(app, 'GET', '/v1/environments', { token: otherToken })).body).toEqual({
        items: [],
      });
      expect((await api(app, 'GET', '/v1/repositories', { token: otherToken })).body).toEqual({
        items: [],
      });
      expect((await api(app, 'DELETE', environmentPath, { token: otherToken })).status).toBe(200);
      const body = { environmentId, repositoryId };
      expect(
        (await api(app, 'POST', '/v1/sessions', { token: otherToken, body })).body,
      ).toMatchObject({ code: 'PRESET_NOT_FOUND' });
      expect(
        (
          await api(app, 'POST', '/v1/sessions', {
            token,
            body: { ...body, network: { domains: [] } },
          })
        ).status,
      ).toBe(400);

      const headers = { 'idempotency-key': 'presets-create-session' };
      const created = await api<Session>(app, 'POST', '/v1/sessions', { token, body, headers });
      expect(created.status).toBe(201);
      expect(created.body).toMatchObject({
        environment: { id: environmentId, name: 'Build' },
        repository: { id: repositoryId, name: 'Example' },
        source: { type: 'git', url: repository.url, ref: 'main' },
        network: environment.network,
      });
      expect(created.text).not.toContain('APP_ENV');
      await api(app, 'PUT', environmentPath, {
        token,
        body: {
          ...environment,
          name: 'Changed',
          variables: { APP_ENV: 'changed' },
        },
      });
      expect((await api(app, 'DELETE', repositoryPath, { token })).status).toBe(200);
      expect((await api(app, 'POST', '/v1/sessions', { token, body })).body).toMatchObject({
        code: 'PRESET_NOT_FOUND',
      });
      expect(
        (await api<Session>(app, 'POST', '/v1/sessions', { token, body, headers })).body.id,
      ).toBe(created.body.id);

      const drainer = new QueueDrainer(harness);
      await drainer.drain();
      const ensure = vi.spyOn(harness.providers.runtimes, 'ensureRunning');
      vi.spyOn(harness.container.runtimeShutdown, 'prepareShutdown').mockResolvedValue({
        ok: true,
      });
      vi.spyOn(harness.container.runtimeShutdown, 'finalizeShutdown').mockResolvedValue({
        ok: true,
      });
      const runtimePath = `/v1/sessions/${created.body.id}/runtime`;
      const runtimeApp = createApp(harness.container, createT10RouteExtensions(harness.container));
      expect((await api(app, 'POST', `${runtimePath}/start`, { token })).status).toBe(202);
      await drainer.drain();
      expect((await api(app, 'GET', runtimePath, { token })).body).toMatchObject({
        state: 'ready',
      });
      expect((await api(runtimeApp, 'POST', `${runtimePath}/stop`, { token })).status).toBe(202);
      await drainer.drain();
      expect((await api(app, 'GET', runtimePath, { token })).body).toMatchObject({
        state: 'stopped',
      });
      expect((await api(app, 'POST', `${runtimePath}/start`, { token })).status).toBe(202);
      await drainer.drain();
      expect(ensure).toHaveBeenCalledTimes(2);
      for (const [spec] of ensure.mock.calls) {
        expect(spec).toMatchObject({
          timeoutMs: 240_000,
          vcpus: 2,
          allowedDomains: ['control-plane.test', 'opencode.ai', 'github.com', 'registry.npmjs.org'],
          source: { url: repository.url, ref: 'main' },
          bootstrap: { workspaceVariables: { APP_ENV: 'test' } },
        });
      }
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
      const session = SessionSchema.parse(created.body);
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
        runtime: {
          state: 'stopped',
          generation: null,
          sandboxSessionId: null,
        },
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
      expect(SessionSchema.parse(replay.body).id).toBe(session.id);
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
      expect(SessionSchema.parse(ownerBSession.body).ownerId).toBe('own_b');
    });
  });

  it('supports get/list/patch/delete with owner isolation and deleting guards', async () => {
    await withHarness({}, async (harness, app) => {
      const created = await api<Session>(app, 'POST', '/v1/sessions', {
        token: harness.tokens.own_a,
        body: { title: 'Editable', metadata: { a: '1' } },
      });
      expect(created.status).toBe(201);
      const sessionId = SessionSchema.parse(created.body).id;

      const getA = await api<Session>(app, 'GET', `/v1/sessions/${sessionId}`, {
        token: harness.tokens.own_a,
      });
      expect(getA.status).toBe(200);
      expect(SessionSchema.parse(getA.body).title).toBe('Editable');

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
      expect(SessionListSchema.parse(listB.body)).toEqual({ items: [], nextCursor: null });

      const patched = await api<Session>(app, 'PATCH', `/v1/sessions/${sessionId}`, {
        token: harness.tokens.own_a,
        body: { title: null, metadata: { replaced: 'yes' } },
      });
      expect(patched.status).toBe(200);
      expect(SessionSchema.parse(patched.body)).toMatchObject({
        title: null,
        metadata: { replaced: 'yes' },
      });
      const cleared = await api<Session>(app, 'PATCH', `/v1/sessions/${sessionId}`, {
        token: harness.tokens.own_a,
        body: { metadata: {} },
      });
      expect(SessionSchema.parse(cleared.body).metadata).toEqual({});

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
      expect(SessionSchema.parse(deleted.body).phase).toBe('deleting');

      const deleteAgain = await api<Session>(app, 'DELETE', `/v1/sessions/${sessionId}`, {
        token: harness.tokens.own_a,
      });
      expect(deleteAgain.status).toBe(202);
      expect(SessionSchema.parse(deleteAgain.body).phase).toBe('deleting');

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
      expect(SessionSchema.parse(getDeleting.body).phase).toBe('deleting');
      const patchDeleting = await api(app, 'PATCH', `/v1/sessions/${sessionId}`, {
        token: harness.tokens.own_a,
        body: { title: 'nope' },
      });
      expect(patchDeleting.status).toBe(409);
      expect(ProblemSchema.parse(patchDeleting.body).code).toBe('SESSION_DELETING');
      const startDeleting = await api(app, 'POST', `/v1/sessions/${sessionId}/runtime/start`, {
        token: harness.tokens.own_a,
      });
      expect(startDeleting.status).toBe(409);
      expect(ProblemSchema.parse(startDeleting.body).code).toBe('SESSION_DELETING');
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
        ids.push(SessionSchema.parse(created.body).id);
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
      const page1 = SessionListSchema.parse(listAll.body);
      expect(page1.items).toHaveLength(2);
      expect(page1.nextCursor).toBeTruthy();

      const listPage2 = await api(
        app,
        'GET',
        `/v1/sessions?limit=2&cursor=${encodeURIComponent(page1.nextCursor!)}`,
        { token: harness.tokens.own_a },
      );
      expect(listPage2.status).toBe(200);
      const page2 = SessionListSchema.parse(listPage2.body);
      expect(page2.items).toHaveLength(2);
      expect(page2.nextCursor).toBeTruthy();
      const listPage3 = await api(
        app,
        'GET',
        `/v1/sessions?limit=2&cursor=${encodeURIComponent(page2.nextCursor!)}`,
        { token: harness.tokens.own_a },
      );
      const page3 = SessionListSchema.parse(listPage3.body);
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
      const filteredPage1 = SessionListSchema.parse(filtered.body);
      expect(filteredPage1.items).toHaveLength(1);
      expect(filteredPage1.items[0]?.phase).toBe('stopped');
      expect(filteredPage1.nextCursor).toBeTruthy();
      const filteredPage2 = await api(
        app,
        'GET',
        `/v1/sessions?phase=stopped&limit=1&cursor=${encodeURIComponent(filteredPage1.nextCursor!)}`,
        { token: harness.tokens.own_a },
      );
      const filteredPage2Body = SessionListSchema.parse(filteredPage2.body);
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
