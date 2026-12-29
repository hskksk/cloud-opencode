import { describe, expect, it } from 'vitest';
import {
  MessageListSchema,
  ProblemSchema,
  SessionResponseSchema,
  type MessageList,
  type Session,
} from '@cloud-opencode/contracts';
import { createApp } from '../src/http/app.js';
import {
  QueueDrainer,
  createHarness,
  hasDatabase,
  makeReader,
  type TestHarness,
} from './helpers.js';

const describeIntegration = hasDatabase ? describe : describe.skip;

async function request<T>(
  app: ReturnType<typeof createApp>,
  method: string,
  path: string,
  options: { token?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: T; headers: Headers }> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  let body: string | undefined;
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  const response = await app.request(`https://api.test${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body }),
  });
  const text = await response.text();
  let parsed: unknown = undefined;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      parsed = undefined;
    }
  }
  return { status: response.status, body: parsed as T, headers: response.headers };
}

async function createProvisionedSession(
  harness: TestHarness,
  app: ReturnType<typeof createApp>,
  token: string,
  title: string,
): Promise<string> {
  const created = await request<Session>(app, 'POST', '/v1/sessions', {
    token,
    body: { title },
  });
  expect(created.status).toBe(201);
  const sessionId = SessionResponseSchema.parse(created.body).id;
  await new QueueDrainer(harness).drain();
  return sessionId;
}

async function withHarness<T>(
  options: Parameters<typeof createHarness>[0],
  fn: (harness: TestHarness, app: ReturnType<typeof createApp>) => Promise<T>,
): Promise<T> {
  const harness = await createHarness(options);
  try {
    const app = createApp(harness.container);
    return await fn(harness, app);
  } finally {
    await harness.close();
  }
}

describeIntegration('control-plane conversation history integration', () => {
  it('serves complete scoped cache generations and rejects expired history without Sandbox calls', async () => {
    await withHarness(
      {
        configOverrides: { sandboxTimeoutMs: 30_000, turnTimeoutMs: 25_000 },
      },
      async (harness, app) => {
        const token = harness.tokens.own_a;
        const sessionId = await createProvisionedSession(harness, app, token, 'Scoped history');
        const path = `/v1/sessions/${sessionId}/messages`;
        await harness.adminSql`update control.managed_sessions set opencode_session_id = 'session-open-code',
        opencode_session_state = 'ready' where id = ${sessionId}`;
        const callsBefore = harness.providers.state.calls.length;
        const unavailable = await request(app, 'GET', path, { token });
        expect(unavailable.status).toBe(503);
        expect(ProblemSchema.parse(unavailable.body).code).toBe('HISTORY_UNAVAILABLE');
        await harness.adminSql`update control.managed_sessions set
        history_generation = 1, history_expires_at = clock_timestamp() + interval '1 hour'
        where id = ${sessionId}`;
        const empty = await request(app, 'GET', path, { token });
        expect(empty.body).toEqual({ items: [], nextCursor: null });
        const foreign = await request(app, 'GET', path, { token: harness.tokens.own_b });
        expect(foreign.status).toBe(404);
        await harness.adminSql`update control.managed_sessions set history_expires_at = clock_timestamp() - interval '1 second'
        where id = ${sessionId}`;
        expect((await request(app, 'GET', path, { token })).status).toBe(503);
        expect(harness.providers.state.calls.slice(callsBefore)).toHaveLength(0);
      },
    );
  });

  it('returns an empty page without starting a runtime when opencodeSessionId is null', async () => {
    let readerCalled = false;
    await withHarness(
      {
        historyReader: makeReader([], () => {
          readerCalled = true;
        }),
      },
      async (harness, app) => {
        const sessionId = await createProvisionedSession(
          harness,
          app,
          harness.tokens.own_a,
          'No opencode session',
        );
        const result = await request<MessageList>(
          app,
          'GET',
          `/v1/sessions/${sessionId}/messages`,
          { token: harness.tokens.own_a },
        );
        expect(result.status).toBe(200);
        expect(MessageListSchema.parse(result.body)).toEqual({ items: [], nextCursor: null });
        expect(readerCalled).toBe(false);
        const runtimeCount = await harness.adminSql`
          select count(*)::int as count from control.runtimes where session_id = ${sessionId}
        `;
        expect(runtimeCount[0]?.count).toBe(0);
      },
    );
  });
});
