import { describe, expect, it } from 'vitest';
import {
  MessageListSchema,
  ProblemSchema,
  SessionResponseSchema,
  type MessageList,
  type Session,
} from '@cloud-opencode/contracts';
import { ProviderError } from '@cloud-opencode/runtime-provider';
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
        configOverrides: { sandboxMode: 'scoped', sandboxTimeoutMs: 30_000, turnTimeoutMs: 25_000 },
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

  it('paginates canonical history with signed cursors and enforces owner/order/cursor checks', async () => {
    const canonicalMessages = [
      {
        id: 'msg_user_1',
        type: 'user',
        content: [{ type: 'text', text: 'hello' }],
        time: { created: 1000 },
      },
      {
        id: 'msg_assistant_1',
        type: 'assistant',
        content: [
          { type: 'reasoning', text: 'thinking' },
          { type: 'text', text: 'hi' },
        ],
        time: { created: 2000, firstToken: 1500 },
        agent: 'build',
      },
      {
        id: 'msg_assistant_2',
        type: 'assistant',
        content: [{ type: 'text', text: 'done' }],
        time: { created: 2000 },
      },
    ];
    const readerInputs: unknown[] = [];
    await withHarness(
      {
        historyReader: makeReader(canonicalMessages, (input) => readerInputs.push(input)),
      },
      async (harness, app) => {
        const sessionId = await createProvisionedSession(
          harness,
          app,
          harness.tokens.own_a,
          'History',
        );
        await harness.adminSql`
          update control.managed_sessions
          set opencode_session_id = 'ses_oc_history', opencode_session_state = 'ready'
          where id = ${sessionId}
        `;
        const started = await request(app, 'POST', `/v1/sessions/${sessionId}/runtime/start`, {
          token: harness.tokens.own_a,
        });
        expect(started.status).toBe(202);
        await new QueueDrainer(harness).drain();

        const first = await request<MessageList>(
          app,
          'GET',
          `/v1/sessions/${sessionId}/messages?limit=2&order=asc`,
          { token: harness.tokens.own_a },
        );
        expect(first.status).toBe(200);
        const page1 = MessageListSchema.parse(first.body);
        expect(page1.items.map((item) => item.id)).toEqual(['msg_user_1', 'msg_assistant_1']);
        expect(page1.nextCursor).toBeTruthy();
        expect(readerInputs).toHaveLength(1);
        expect(readerInputs[0]).toMatchObject({
          ownerId: 'own_a',
          sessionId,
          opencodeSessionId: 'ses_oc_history',
          runtimeGeneration: 1,
        });
        expect((readerInputs[0] as { agentEndpoint: string }).agentEndpoint).toContain(
          'sandbox.fake.test',
        );

        const second = await request<MessageList>(
          app,
          'GET',
          `/v1/sessions/${sessionId}/messages?limit=2&order=asc&cursor=${encodeURIComponent(page1.nextCursor!)}`,
          { token: harness.tokens.own_a },
        );
        expect(second.status).toBe(200);
        const page2 = MessageListSchema.parse(second.body);
        expect(page2.items.map((item) => item.id)).toEqual(['msg_assistant_2']);
        expect(page2.nextCursor).toBeNull();

        const desc = await request<MessageList>(
          app,
          'GET',
          `/v1/sessions/${sessionId}/messages?limit=1&order=desc`,
          { token: harness.tokens.own_a },
        );
        const descPage = MessageListSchema.parse(desc.body);
        expect(descPage.items[0]?.id).toBe('msg_assistant_2');
        const descNext = await request<MessageList>(
          app,
          'GET',
          `/v1/sessions/${sessionId}/messages?limit=1&order=desc&cursor=${encodeURIComponent(descPage.nextCursor!)}`,
          { token: harness.tokens.own_a },
        );
        expect(MessageListSchema.parse(descNext.body).items[0]?.id).toBe('msg_assistant_1');

        const wrongOrder = await request(
          app,
          'GET',
          `/v1/sessions/${sessionId}/messages?limit=2&order=desc&cursor=${encodeURIComponent(page1.nextCursor!)}`,
          { token: harness.tokens.own_a },
        );
        expect(wrongOrder.status).toBe(400);
        expect(ProblemSchema.parse(wrongOrder.body).code).toBe('INVALID_CURSOR');
        const tampered = await request(
          app,
          'GET',
          `/v1/sessions/${sessionId}/messages?cursor=${encodeURIComponent(`${page1.nextCursor!}x`)}`,
          { token: harness.tokens.own_a },
        );
        expect(tampered.status).toBe(400);
        expect(ProblemSchema.parse(tampered.body).code).toBe('INVALID_CURSOR');
        const wrongOrderQuery = await request(
          app,
          'GET',
          `/v1/sessions/${sessionId}/messages?order=sideways`,
          { token: harness.tokens.own_a },
        );
        expect(wrongOrderQuery.status).toBe(400);
        expect(ProblemSchema.parse(wrongOrderQuery.body).code).toBe('INVALID_REQUEST');
        const otherOwner = await request(app, 'GET', `/v1/sessions/${sessionId}/messages`, {
          token: harness.tokens.own_b,
        });
        expect(otherOwner.status).toBe(404);
        expect(ProblemSchema.parse(otherOwner.body).code).toBe('SESSION_NOT_FOUND');
      },
    );
  });

  it('synchronously starts a stopped runtime for history read and maps start failures to 503', async () => {
    const messages = [
      {
        id: 'msg_1',
        type: 'user',
        content: [{ type: 'text', text: 'hello' }],
        time: { created: 1234 },
      },
    ];
    await withHarness({ historyReader: makeReader(messages) }, async (harness, app) => {
      const sessionId = await createProvisionedSession(
        harness,
        app,
        harness.tokens.own_a,
        'Sync history',
      );
      await harness.adminSql`
        update control.managed_sessions
        set opencode_session_id = 'ses_oc_sync', opencode_session_state = 'ready'
        where id = ${sessionId}
      `;
      const result = await request<MessageList>(app, 'GET', `/v1/sessions/${sessionId}/messages`, {
        token: harness.tokens.own_a,
      });
      expect(result.status).toBe(200);
      expect(MessageListSchema.parse(result.body).items.map((item) => item.id)).toEqual(['msg_1']);
      const runtimeRows = await harness.adminSql`
        select state, generation, sandbox_session_id, agent_endpoint
        from control.runtimes where session_id = ${sessionId}
      `;
      expect(runtimeRows[0]).toMatchObject({
        state: 'ready',
        generation: 1,
      });
      expect(runtimeRows[0]?.sandbox_session_id).toBeTruthy();
      expect(runtimeRows[0]?.agent_endpoint).toContain('sandbox.fake.test');
      expect(harness.providers.state.getSandbox(`co-sbx-${sessionId}`)?.status).toBe('running');
    });

    await withHarness({ historyReader: makeReader(messages) }, async (harness, app) => {
      const sessionId = await createProvisionedSession(
        harness,
        app,
        harness.tokens.own_a,
        'Sync history failure',
      );
      await harness.adminSql`
        update control.managed_sessions
        set opencode_session_id = 'ses_oc_sync_fail', opencode_session_state = 'ready'
        where id = ${sessionId}
      `;
      harness.providers.state.agentStartFailure = new ProviderError(
        'AGENT_START_FAILED',
        'injected start failure',
      );
      const result = await request(app, 'GET', `/v1/sessions/${sessionId}/messages`, {
        token: harness.tokens.own_a,
      });
      expect(result.status).toBe(503);
      expect(ProblemSchema.parse(result.body).code).toBe('RUNTIME_START_FAILED');
      const runtimeRows = await harness.adminSql`
        select state from control.runtimes where session_id = ${sessionId}
      `;
      expect(runtimeRows[0]?.state).toBe('error');
    });
  });

  it('fails history honestly when the reader is not configured and returns 410 for lost volume', async () => {
    await withHarness({}, async (harness, app) => {
      const sessionId = await createProvisionedSession(
        harness,
        app,
        harness.tokens.own_a,
        'No reader',
      );
      await harness.adminSql`
        update control.managed_sessions
        set opencode_session_id = 'ses_oc_no_reader', opencode_session_state = 'ready'
        where id = ${sessionId}
      `;
      const started = await request(app, 'POST', `/v1/sessions/${sessionId}/runtime/start`, {
        token: harness.tokens.own_a,
      });
      expect(started.status).toBe(202);
      await new QueueDrainer(harness).drain();
      const result = await request(app, 'GET', `/v1/sessions/${sessionId}/messages`, {
        token: harness.tokens.own_a,
      });
      expect(result.status).toBe(503);
      const problem = ProblemSchema.parse(result.body);
      expect(problem.code).toBe('RUNTIME_START_FAILED');
      expect(problem.detail).toMatch(/reader/i);

      await harness.adminSql`
        update control.volumes set state = 'error' where session_id = ${sessionId}
      `;
      const expired = await request(app, 'GET', `/v1/sessions/${sessionId}/messages`, {
        token: harness.tokens.own_a,
      });
      expect(expired.status).toBe(410);
      expect(ProblemSchema.parse(expired.body).code).toBe('VOLUME_EXPIRED');
    });
  });
});
