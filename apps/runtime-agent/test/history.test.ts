import { afterEach, describe, expect, it } from 'vitest';
import { MessageListSchema } from '@cloud-opencode/contracts';
import {
  TEST_OPENCODE_SESSION_ID,
  createHarness,
  startHarness,
  type AgentHarness,
} from './support/harness.js';

const harnesses: AgentHarness[] = [];

async function startHistoryHarness(): Promise<AgentHarness> {
  const harness = await startHarness({
    meta: { opencodeSessionId: TEST_OPENCODE_SESSION_ID },
  });
  harnesses.push(harness);
  return harness;
}

function seedOpenCodeSession(
  harness: AgentHarness,
  messages: readonly Record<string, unknown>[],
): void {
  harness.opencode.sessions.set(TEST_OPENCODE_SESSION_ID, {
    id: TEST_OPENCODE_SESSION_ID,
    projectID: 'prj_mock_project',
    location: { directory: harness.paths.workspacePath },
    time: { created: 1, updated: 1 },
    cost: 0,
    tokens: {},
  });
  harness.opencode.messagesBySession.set(TEST_OPENCODE_SESSION_ID, [...messages]);
}

function rawMessages(): Record<string, unknown>[] {
  return [
    {
      id: 'msg_user_1',
      type: 'user',
      text: 'hello',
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
      id: 'msg_user_2',
      type: 'user',
      text: 'again',
      time: { created: 3000 },
    },
    {
      id: 'msg_assistant_2',
      type: 'assistant',
      content: [{ type: 'text', text: 'done' }],
      time: { created: 4000 },
    },
    {
      id: 'msg_assistant_3',
      type: 'assistant',
      content: [{ type: 'text', text: 'later' }],
      time: { created: 4000 },
    },
  ];
}

function messageRequests(harness: AgentHarness) {
  return harness.opencode.requests.filter(
    (request) => request.method === 'GET' && request.path.endsWith('/message'),
  );
}

afterEach(async () => {
  while (harnesses.length > 0) {
    const harness = harnesses.pop();
    if (harness !== undefined) {
      await harness.dispose();
    }
  }
});

describe('runtime-agent internal history endpoint', () => {
  it('returns an empty canonical MessageList before OpenCode has started', async () => {
    const harness = await createHarness({
      meta: { opencodeSessionId: TEST_OPENCODE_SESSION_ID },
    });
    harnesses.push(harness);
    const response = await harness.api(
      'GET',
      `/internal/sessions/${encodeURIComponent(TEST_OPENCODE_SESSION_ID)}/messages`,
    );
    expect(response.status).toBe(200);
    expect(MessageListSchema.parse(await response.json())).toEqual({
      items: [],
      nextCursor: null,
    });
    expect(messageRequests(harness)).toHaveLength(0);

    const unauthorized = await harness.app.request(
      `/internal/sessions/${encodeURIComponent(TEST_OPENCODE_SESSION_ID)}/messages`,
      { method: 'GET' },
    );
    expect(unauthorized.status).toBe(401);
    expect(((await unauthorized.json()) as Record<string, unknown>).code).toBe(
      'RUNTIME_UNAUTHORIZED',
    );

    const mismatchBeforeStart = await harness.api(
      'GET',
      '/internal/sessions/ses_other_before_start/messages',
    );
    expect(mismatchBeforeStart.status).toBe(409);
    expect(((await mismatchBeforeStart.json()) as Record<string, unknown>).code).toBe(
      'OPENCODE_SESSION_MISMATCH',
    );
  });

  it('returns empty history when the requested OpenCode session does not exist yet', async () => {
    const harness = await startHistoryHarness();
    const response = await harness.api(
      'GET',
      `/internal/sessions/${encodeURIComponent(TEST_OPENCODE_SESSION_ID)}/messages`,
    );
    expect(response.status).toBe(200);
    expect(MessageListSchema.parse(await response.json())).toEqual({
      items: [],
      nextCursor: null,
    });
    expect(messageRequests(harness)).toHaveLength(1);
  });

  it('lists canonical messages with limit/order/cursor matching the history reader pagination', async () => {
    const harness = await startHistoryHarness();
    seedOpenCodeSession(harness, rawMessages());

    const page1Response = await harness.api(
      'GET',
      `/internal/sessions/${encodeURIComponent(TEST_OPENCODE_SESSION_ID)}/messages?limit=2&order=asc`,
    );
    expect(page1Response.status).toBe(200);
    const page1 = MessageListSchema.parse(await page1Response.json());
    expect(page1.items.map((item) => item.id)).toEqual(['msg_user_1', 'msg_assistant_1']);
    expect(page1.nextCursor).toBe('offset:2');
    expect(page1.items[0]).toEqual({
      id: 'msg_user_1',
      type: 'user',
      content: [{ type: 'text', text: 'hello' }],
      time: { created: 1000 },
    });
    expect(page1.items[1]).toMatchObject({
      id: 'msg_assistant_1',
      type: 'assistant',
      content: [
        { type: 'reasoning', text: 'thinking' },
        { type: 'text', text: 'hi' },
      ],
      time: { created: 2000, firstToken: 1500 },
      agent: 'build',
    });

    const firstQuery = new URLSearchParams(
      messageRequests(harness)[0]?.search.replace(/^\?/, '') ?? '',
    );
    expect(firstQuery.get('limit')).toBe('2');
    expect(firstQuery.get('order')).toBe('asc');

    const page2Response = await harness.api(
      'GET',
      `/internal/sessions/${encodeURIComponent(TEST_OPENCODE_SESSION_ID)}/messages?limit=2&order=asc&cursor=${encodeURIComponent(page1.nextCursor!)}`,
    );
    expect(page2Response.status).toBe(200);
    const page2 = MessageListSchema.parse(await page2Response.json());
    expect(page2.items.map((item) => item.id)).toEqual(['msg_user_2', 'msg_assistant_2']);
    expect(page2.nextCursor).toBe('offset:4');
    const secondQuery = new URLSearchParams(
      messageRequests(harness)[1]?.search.replace(/^\?/, '') ?? '',
    );
    expect(secondQuery.get('cursor')).toBe('offset:2');
    expect(secondQuery.get('limit')).toBe('2');
    expect(secondQuery.get('order')).toBe('asc');

    const page3Response = await harness.api(
      'GET',
      `/internal/sessions/${encodeURIComponent(TEST_OPENCODE_SESSION_ID)}/messages?limit=2&order=asc&cursor=${encodeURIComponent(page2.nextCursor!)}`,
    );
    expect(page3Response.status).toBe(200);
    const page3 = MessageListSchema.parse(await page3Response.json());
    expect(page3.items.map((item) => item.id)).toEqual(['msg_assistant_3']);
    expect(page3.nextCursor).toBeNull();

    const descResponse = await harness.api(
      'GET',
      `/internal/sessions/${encodeURIComponent(TEST_OPENCODE_SESSION_ID)}/messages?limit=2&order=desc`,
    );
    expect(descResponse.status).toBe(200);
    const desc = MessageListSchema.parse(await descResponse.json());
    expect(desc.items.map((item) => item.id)).toEqual(['msg_assistant_3', 'msg_assistant_2']);
    expect(desc.nextCursor).toBe('offset:2');
    const descQuery = new URLSearchParams(
      messageRequests(harness).at(-1)?.search.replace(/^\?/, '') ?? '',
    );
    expect(descQuery.get('order')).toBe('desc');

    // The Control Plane reader requests limit=200&order=asc and follows nextCursor.
    const readerResponse = await harness.api(
      'GET',
      `/internal/sessions/${encodeURIComponent(TEST_OPENCODE_SESSION_ID)}/messages?limit=200&order=asc`,
    );
    expect(readerResponse.status).toBe(200);
    const readerPage = MessageListSchema.parse(await readerResponse.json());
    expect(readerPage.items.map((item) => item.id)).toEqual([
      'msg_user_1',
      'msg_assistant_1',
      'msg_user_2',
      'msg_assistant_2',
      'msg_assistant_3',
    ]);
    expect(readerPage.nextCursor).toBeNull();
    const readerQuery = new URLSearchParams(
      messageRequests(harness).at(-1)?.search.replace(/^\?/, '') ?? '',
    );
    expect(readerQuery.get('limit')).toBe('200');
    expect(readerQuery.get('order')).toBe('asc');
  });

  it('defaults limit/order and forwards them to OpenCode', async () => {
    const harness = await startHistoryHarness();
    seedOpenCodeSession(harness, rawMessages());
    const response = await harness.api(
      'GET',
      `/internal/sessions/${encodeURIComponent(TEST_OPENCODE_SESSION_ID)}/messages`,
    );
    expect(response.status).toBe(200);
    const page = MessageListSchema.parse(await response.json());
    expect(page.items).toHaveLength(5);
    const query = new URLSearchParams(messageRequests(harness)[0]?.search.replace(/^\?/, '') ?? '');
    expect(query.get('limit')).toBe('50');
    expect(query.get('order')).toBe('asc');
  });

  it('validates opencodeSessionId and rejects a different session than meta.json', async () => {
    const harness = await startHistoryHarness();
    seedOpenCodeSession(harness, rawMessages());

    const invalidIds = ['ses bad', 'a'.repeat(257), 'ses..bad'];
    for (const invalidId of invalidIds) {
      const response = await harness.api(
        'GET',
        `/internal/sessions/${encodeURIComponent(invalidId)}/messages`,
      );
      expect(response.status, invalidId).toBe(400);
      const problem = (await response.json()) as Record<string, unknown>;
      expect(problem.code).toBe('INVALID_REQUEST');
    }
    expect(messageRequests(harness)).toHaveLength(0);

    const mismatch = await harness.api('GET', '/internal/sessions/ses_other_history/messages');
    expect(mismatch.status).toBe(409);
    const problem = (await mismatch.json()) as Record<string, unknown>;
    expect(problem.code).toBe('OPENCODE_SESSION_MISMATCH');
    expect(messageRequests(harness)).toHaveLength(0);
  });

  it('rejects invalid limit, order and cursors with INVALID_REQUEST', async () => {
    const harness = await startHistoryHarness();
    seedOpenCodeSession(harness, rawMessages());
    const base = `/internal/sessions/${encodeURIComponent(TEST_OPENCODE_SESSION_ID)}/messages`;

    const invalidQueries = [
      '?limit=0',
      '?limit=201',
      '?limit=abc',
      '?limit=1.5',
      '?limit=-1',
      '?order=sideways',
      '?order=',
      '?cursor=',
      '?cursor=bad%20cursor',
      `?cursor=${'a'.repeat(4_097)}`,
    ];
    for (const query of invalidQueries) {
      const response = await harness.api('GET', `${base}${query}`);
      expect(response.status, query).toBe(400);
      const problem = (await response.json()) as Record<string, unknown>;
      expect(problem.code).toBe('INVALID_REQUEST');
    }
    expect(messageRequests(harness)).toHaveLength(0);

    // An opaque cursor that OpenCode rejects is mapped to INVALID_REQUEST as well.
    const badCursor = await harness.api('GET', `${base}?cursor=not-a-valid-cursor`);
    expect(badCursor.status).toBe(400);
    const problem = (await badCursor.json()) as Record<string, unknown>;
    expect(problem.code).toBe('INVALID_REQUEST');
    expect(problem.detail).toBe('invalid_history_cursor');
    expect(messageRequests(harness)).toHaveLength(1);
  });
});
