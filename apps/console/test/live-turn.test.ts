import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { TurnSchema, type Message } from '@cloud-opencode/contracts/public-api';
import { ConsoleApiError } from '../src/features/api';
import { assistantMessages } from '../src/features/chat/history';
import { emptyProjection, project, streamedText } from '../src/features/chat/projection';
import { journalEvent, sseFrames } from '../src/features/chat/sse';
import { subscribeTurn } from '../src/features/chat/subscribe';
import type { Connection } from '../src/features/chat/subscribe';

const at = '2026-01-01T00:00:00.000Z';
const turn = TurnSchema.parse({
  id: 'trn_TEST',
  sessionId: 'ses_TEST',
  status: 'running',
  inputText: '指示',
  failureReason: null,
  lastSeq: 4,
  opencodeUserMessageId: 'msg_user',
  opencodeAssistantMessageIds: ['msg_a', 'msg_b'],
  eventsUrl: '/unused',
  createdAt: at,
  startedAt: at,
  endedAt: null,
});
const accepted = frame(0, 'turn.accepted', {
  turnId: turn.id,
  eventsUrl: turn.eventsUrl,
  acceptedAt: at,
});
const terminal = frame(4, 'turn.completed', { status: 'completed', reason: null, lastSeq: 4 });

function frame(seq: number | null, event: string, data: unknown) {
  return `${seq === null ? '' : `id: ${seq}\n`}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function delta(seq: number, id: string, ordinal: number, text: string) {
  return frame(seq, 'opencode.event', {
    id: `event_${seq}`,
    created: 1,
    type: 'session.text.delta',
    data: { assistantMessageID: id, ordinal, delta: text },
  });
}

function wire(raw: string, size = Number.POSITIVE_INFINITY) {
  const bytes = new TextEncoder().encode(raw);
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.length) controller.close();
      else {
        controller.enqueue(bytes.slice(offset, offset + size));
        offset += size;
      }
    },
  });
}

function response(raw: string) {
  return new Response(wire(raw), { headers: { 'Content-Type': 'text/event-stream' } });
}

function harness() {
  const initial = emptyProjection();
  let snapshot = initial;
  const connection: Connection[] = [];
  const abort = new AbortController();
  const open = vi
    .fn<(after: number | null, signal: AbortSignal) => Promise<Response>>()
    .mockRejectedValue(new ConsoleApiError(404, 'TURN_NOT_FOUND'));
  const completed = TurnSchema.parse({ ...turn, status: 'completed', endedAt: at });
  const inspect = vi.fn().mockResolvedValue(completed);
  const pause = vi.fn().mockResolvedValue(undefined);
  const onTurn = vi.fn();
  function run() {
    return subscribeTurn({
      initial,
      signal: abort.signal,
      open,
      inspect,
      onTurn,
      pause,
      onProjection: (value) => {
        snapshot = value;
      },
      onConnection: (value) => {
        connection.push(value);
      },
    });
  }
  return { open, inspect, onTurn, abort, connection, run, pause, result: () => snapshot };
}

describe('public journal client', () => {
  it('handles split UTF-8, CRLF, multiline data, comments, seq 0 and a cursorless continuation', async () => {
    const raw =
      ': keep-alive\r\nid: 0\r\nevent: next.type\r\ndata: 文字\r\ndata: 続き\r\n\r\n' +
      'event: stream.continue\r\ndata: {"afterSeq":0}\r\n\r\n' +
      'id: 1\r\ndata: incomplete';
    const received = [];
    for await (const record of sseFrames(wire(raw, 1))) received.push(record);
    expect(received).toEqual([
      { id: '0', event: 'next.type', data: '文字\n続き' },
      { id: undefined, event: 'stream.continue', data: '{"afterSeq":0}' },
    ]);
    expect(journalEvent(received[0]!)).toEqual({ seq: 0, event: null });
    expect(journalEvent(received[1]!)?.seq).toBeNull();
  });

  it('handles continuation, duplicates and a gap by resuming from the last applied seq', async () => {
    const h = harness();
    h.open
      .mockResolvedValueOnce(
        response(
          accepted + delta(1, 'msg_a', 0, '日本') + frame(null, 'stream.continue', { afterSeq: 1 }),
        ),
      )
      .mockResolvedValueOnce(
        response(delta(1, 'msg_a', 0, '日本') + delta(3, 'msg_b', 0, '二つ目')),
      )
      .mockResolvedValueOnce(
        response(delta(2, 'msg_a', 0, '語') + delta(3, 'msg_b', 0, '二つ目') + terminal),
      );
    await h.run();
    expect(h.open.mock.calls.map(([after]) => after)).toEqual([null, 1, 1]);
    expect(h.connection).toContain('reconnecting');
    expect(h.connection.at(-1)).toBe('complete');
    expect(streamedText(h.result().text.get('msg_a')!)).toBe('日本語');
    expect(streamedText(h.result().text.get('msg_b')!)).toBe('二つ目');
    expect(h.inspect).toHaveBeenCalled();
  });

  it('shows cleanup progress after the execution terminal event until turn terminal', () => {
    const record = (seq: number, event: string, data: unknown) =>
      journalEvent({ id: String(seq), event, data: JSON.stringify(data) })!;
    let projection = emptyProjection();
    projection = project(
      projection,
      0,
      record(0, 'turn.accepted', {
        turnId: turn.id,
        eventsUrl: turn.eventsUrl,
        acceptedAt: at,
      }).event,
    );
    projection = project(
      projection,
      1,
      record(1, 'turn.started', {
        opencodeSessionId: 'oc_1',
        opencodeUserMessageId: 'msg_user',
      }).event,
    );
    projection = project(
      projection,
      2,
      record(2, 'opencode.event', {
        id: 'execution',
        created: 1,
        type: 'session.execution.succeeded',
        data: {},
      }).event,
    );
    expect(projection.status).toBe('running');
    expect(projection.progress).toBe('後片付け中です（Sandbox を停止しています）');
    projection = project(
      projection,
      3,
      record(3, 'turn.completed', {
        status: 'completed',
        reason: null,
        lastSeq: 3,
      }).event,
    );
    expect(projection.status).toBe('completed');
    expect(projection.progress).toBeUndefined();
  });

  it('projects reasoning deltas separately from assistant text', () => {
    const record = (seq: number, event: string, data: unknown) =>
      journalEvent({ id: String(seq), event, data: JSON.stringify(data) })!;
    let projection = emptyProjection();
    projection = project(
      projection,
      1,
      record(1, 'opencode.event', {
        id: 'reasoning_1',
        created: 1,
        type: 'session.reasoning.started',
        data: { assistantMessageID: 'msg_a', ordinal: 0 },
      }).event,
    );
    projection = project(
      projection,
      2,
      record(2, 'opencode.event', {
        id: 'reasoning_2',
        created: 1,
        type: 'session.reasoning.delta',
        data: { assistantMessageID: 'msg_a', ordinal: 0, delta: '考え' },
      }).event,
    );
    projection = project(
      projection,
      3,
      record(3, 'opencode.event', {
        id: 'reasoning_3',
        created: 1,
        type: 'session.reasoning.delta',
        data: { assistantMessageID: 'msg_a', ordinal: 0, delta: '中' },
      }).event,
    );
    expect(streamedText(projection.reasoning.get('msg_a')!)).toBe('考え中');
    expect(projection.text.size).toBe(0);
    projection = project(
      projection,
      4,
      record(4, 'opencode.event', {
        id: 'reasoning_4',
        created: 1,
        type: 'session.reasoning.ended',
        data: { assistantMessageID: 'msg_a', ordinal: 0, text: '考え中' },
      }).event,
    );
    expect(streamedText(projection.reasoning.get('msg_a')!)).toBe('考え中');
  });

  it('keeps filling a terminal Turn after unexpected EOF until its final seq arrives', async () => {
    const h = harness();
    h.open
      .mockResolvedValueOnce(response(accepted))
      .mockResolvedValueOnce(
        response(
          delta(1, 'msg_a', 0, '1') +
            delta(2, 'msg_a', 0, '2') +
            delta(3, 'msg_b', 0, '3') +
            terminal,
        ),
      );
    await h.run();
    expect(h.open.mock.calls.map(([after]) => after)).toEqual([null, 0]);
    expect(h.result().seq).toBe(4);
    expect(h.onTurn).toHaveBeenCalledWith(expect.objectContaining({ status: 'completed' }));
  });

  it('drops the projection after INVALID_CURSOR and replays from the beginning only once', async () => {
    const h = harness();
    h.open
      .mockResolvedValueOnce(response(accepted + delta(1, 'msg_a', 0, 'old')))
      .mockRejectedValueOnce(new ConsoleApiError(400, 'INVALID_CURSOR'))
      .mockRejectedValueOnce(new ConsoleApiError(400, 'INVALID_CURSOR'));
    await h.run();
    expect(h.open.mock.calls.map(([after]) => after)).toEqual([null, 1, null]);
    expect(h.result().text.size).toBe(0);
    expect(h.connection.at(-1)).toBe('error');
  });

  it('retains text on journal expiry and distinguishes app auth from upstream auth', async () => {
    for (const [status, code, outcome] of [
      [410, 'JOURNAL_EXPIRED', 'expired'],
      [401, 'CONSOLE_SIGN_IN_REQUIRED', 'error'],
      [502, 'CONTROL_PLANE_UNAUTHORIZED', 'error'],
    ] as const) {
      const h = harness();
      h.open
        .mockResolvedValueOnce(response(accepted + delta(1, 'msg_a', 0, '途中')))
        .mockRejectedValueOnce(new ConsoleApiError(status, code));
      await h.run();
      expect(streamedText(h.result().text.get('msg_a')!)).toBe('途中');
      expect(h.connection.at(-1)).toBe(outcome);
      expect(h.open).toHaveBeenCalledTimes(2);
    }
  });

  it('pauses for Retry-After and stops polling when the view unmounts', async () => {
    const h = harness();
    h.open.mockRejectedValueOnce(
      new ConsoleApiError(429, 'RATE_LIMITED', undefined, Date.now() + 5000),
    );
    h.pause.mockImplementationOnce(async () => {
      h.abort.abort();
    });
    await h.run();
    expect(h.pause.mock.calls[0]?.[0]).toBeGreaterThan(4000);
    expect(h.open).toHaveBeenCalledTimes(1);
    expect(h.inspect).not.toHaveBeenCalled();
  });

  it('reads the existing OpenCode fixture, projects tools and replaces only matching canonical messages', () => {
    const fixture = JSON.parse(
      readFileSync(
        new URL('../../../packages/opencode-adapter/fixtures/v2-events.json', import.meta.url),
        'utf8',
      ),
    ) as {
      turnEvents: {
        id: string;
        created: number;
        type: string;
        durable?: unknown;
        location?: unknown;
        data: unknown;
      }[];
    };
    let projection = emptyProjection();
    fixture.turnEvents.forEach(({ id, created, type, durable, location, data }, seq) => {
      const record = journalEvent({
        id: String(seq),
        event: 'opencode.event',
        data: JSON.stringify({ id, created, type, durable, location, data }),
      });
      projection = project(projection, seq, record!.event);
    });
    const first = 'msg_fixture_assistant_turn2_1';
    expect(streamedText(projection.text.get(first)!)).toBe('Working');
    expect([...projection.tools.values()]).toEqual([
      { name: 'ツール', status: '失敗', error: 'command failed' },
    ]);
    const next = journalEvent({
      id: '40',
      event: 'opencode.event',
      data: JSON.stringify({
        id: 'ended',
        type: 'session.text.ended',
        created: 1,
        data: { assistantMessageID: first, ordinal: 0, text: 'Finished' },
      }),
    })!;
    projection = project(projection, 40, next.event);
    expect(streamedText(projection.text.get(first)!)).toBe('Finished');
    projection = project(
      projection,
      41,
      journalEvent({
        id: '41',
        event: 'opencode.event',
        data: JSON.stringify({
          id: 'followup',
          type: 'session.text.delta',
          created: 1,
          data: { assistantMessageID: 'msg_b', ordinal: 0, delta: 'second' },
        }),
      })!.event,
    );
    const history = new Map<string, Message>([
      [
        first,
        {
          id: first,
          type: 'assistant',
          content: [{ type: 'text', text: 'canonical' }],
          time: { created: 1 },
        },
      ],
    ]);
    const activeTurn = { ...turn, opencodeAssistantMessageIds: [first, 'msg_b'] };
    expect(assistantMessages(activeTurn, history, projection)).toEqual([
      { id: first, text: 'Finished' },
      { id: 'msg_b', text: 'second' },
    ]);
    expect(
      assistantMessages({ ...activeTurn, status: 'completed', endedAt: at }, history, projection),
    ).toEqual([
      { id: first, text: 'canonical' },
      { id: 'msg_b', text: 'second' },
    ]);
  });
});
