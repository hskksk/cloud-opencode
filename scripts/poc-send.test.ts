import { afterEach, expect, it, vi } from 'vitest';
import { TurnIdSchema } from '../packages/contracts/src/id-schemas.js';
import { serializeSseEvent } from '../packages/contracts/src/sse.js';
import { runPocCli } from './poc-cli.js';

const sessionId = 'ses_PocSendModel';
const turnId = TurnIdSchema.parse('trn_PocSendModel');
const eventsUrl = `/v1/sessions/${sessionId}/turns/${turnId}/events`;
const createdAt = '2026-12-26T07:20:24.736Z';
const text = '短く自己紹介してください';

async function send(...options: string[]) {
  const stdout = vi.fn<(text: string) => void>();
  const stderr = vi.fn<(text: string) => void>();
  const exitCode = await runPocCli({
    argv: ['send', '--session', sessionId, '--text', text, ...options],
    env: { CONTROL_PLANE_URL: 'http://localhost:3000', POC_API_KEY: 'test-key' },
    stdout,
    stderr,
  });
  return {
    exitCode,
    stdout: stdout.mock.calls.flat().join(''),
    stderr: stderr.mock.calls.flat().join(''),
  };
}

afterEach(() => vi.unstubAllGlobals());

it.each([
  {
    error: { type: 'provider.free-limit', status: 429, retryAfterMs: 3735000 },
    message: 'Provider free usage limit reached, HTTP 429, retry after 3735s',
  },
  {
    error: { type: 'provider.no-route' },
    message: 'Model unavailable (provider.no-route)',
  },
])('reports $error.type without raw details', async ({ error, message }) => {
  const frames = [
    serializeSseEvent({
      event: 'turn.accepted',
      seq: 0,
      data: { turnId, eventsUrl, acceptedAt: createdAt },
    }),
    serializeSseEvent({
      event: 'opencode.event',
      seq: 1,
      data: {
        id: 'event_1',
        created: Date.parse(createdAt),
        type: 'session.execution.failed',
        data: {
          error: {
            ...error,
            message: 'raw-provider-message',
            response: { body: 'raw-provider-response' },
          },
        },
      },
    }),
    serializeSseEvent({
      event: 'turn.failed',
      seq: 2,
      data: { status: 'failed', reason: 'llm_error', lastSeq: 2 },
    }),
  ];
  const fetchMock = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json(
        {
          id: turnId,
          sessionId,
          status: 'pending',
          inputText: text,
          failureReason: null,
          lastSeq: 0,
          opencodeUserMessageId: 'msg_user',
          opencodeAssistantMessageIds: [],
          eventsUrl,
          createdAt,
          startedAt: null,
          endedAt: null,
        },
        { status: 202 },
      ),
    )
    .mockResolvedValueOnce(
      new Response(frames.join(''), { headers: { 'content-type': 'text/event-stream' } }),
    );
  vi.stubGlobal('fetch', fetchMock);

  const model = 'opencode-go/test-model';
  const result = await send('--model', model, '--json');
  expect(fetchMock.mock.calls[0]?.[1]?.body).toBe(JSON.stringify({ text, model }));
  expect(result.exitCode).toBe(1);
  expect(JSON.parse(result.stdout)).toEqual({
    sessionId,
    turnId,
    status: 'failed',
    reason: 'llm_error',
    lastSeq: 2,
    text: '',
  });
  expect(result.stderr).toContain(message);
  expect(result.stderr).not.toContain('raw-provider-');
});

it('streams reasoning with tags and accepts waits longer than ten minutes', async () => {
  const frames = [
    serializeSseEvent({
      event: 'turn.accepted',
      seq: 0,
      data: { turnId, eventsUrl, acceptedAt: createdAt },
    }),
    serializeSseEvent({
      event: 'opencode.event',
      seq: 1,
      data: {
        id: 'event_reasoning_1',
        created: Date.parse(createdAt),
        type: 'session.reasoning.started',
        data: { assistantMessageID: 'msg_assistant', ordinal: 0 },
      },
    }),
    serializeSseEvent({
      event: 'opencode.event',
      seq: 2,
      data: {
        id: 'event_reasoning_2',
        created: Date.parse(createdAt),
        type: 'session.reasoning.delta',
        data: { assistantMessageID: 'msg_assistant', ordinal: 0, delta: '考え中' },
      },
    }),
    serializeSseEvent({
      event: 'opencode.event',
      seq: 3,
      data: {
        id: 'event_reasoning_3',
        created: Date.parse(createdAt),
        type: 'session.reasoning.ended',
        data: { assistantMessageID: 'msg_assistant', ordinal: 0, text: '考え中' },
      },
    }),
    serializeSseEvent({
      event: 'opencode.event',
      seq: 4,
      data: {
        id: 'event_text_1',
        created: Date.parse(createdAt),
        type: 'session.text.delta',
        data: { assistantMessageID: 'msg_assistant', ordinal: 0, delta: 'こんにちは' },
      },
    }),
    serializeSseEvent({
      event: 'turn.completed',
      seq: 5,
      data: { status: 'completed', reason: null, lastSeq: 5 },
    }),
  ];
  const fetchMock = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json(
        {
          id: turnId,
          sessionId,
          status: 'pending',
          inputText: text,
          failureReason: null,
          lastSeq: 0,
          opencodeUserMessageId: 'msg_user',
          opencodeAssistantMessageIds: [],
          eventsUrl,
          createdAt,
          startedAt: null,
          endedAt: null,
        },
        { status: 202 },
      ),
    )
    .mockResolvedValueOnce(
      new Response(frames.join(''), { headers: { 'content-type': 'text/event-stream' } }),
    );
  vi.stubGlobal('fetch', fetchMock);

  const result = await send('--wait-ms', '1800000');
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toContain('<thinking>\n考え中\n</thinking>\n');
  expect(result.stdout).toContain('こんにちは');
  expect(result.stderr).toContain('Turn ' + turnId + ': completed');
});

it('rejects an invalid model locally before submitting a Turn', async () => {
  const fetchMock = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', fetchMock);

  const result = await send('--model', 'missing-provider');
  expect(result.exitCode).toBe(2);
  expect(result.stderr).toContain('--model must be in provider/model format');
  expect(fetchMock).not.toHaveBeenCalled();
});
