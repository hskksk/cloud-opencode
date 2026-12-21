import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OpenCodeAdapterError, OpenCodeV2Adapter, type OpenCodeV2Event } from '../src/index.js';
import { MockOpenCodeServer } from './mock-opencode-server.js';
import { loadJsonFixture } from './helpers.js';

interface EventFixture {
  readonly sessionId: string;
  readonly turnId: string;
  readonly opencodeUserMessageId: string;
  readonly startCursor: { readonly aggregateID: string; readonly seq: number };
  readonly turnEvents: readonly OpenCodeV2Event[];
  readonly durableLog: readonly unknown[];
}

const fixture = loadJsonFixture<EventFixture>(
  new URL('../fixtures/v2-events.json', import.meta.url),
);

function isOpenCodeError(value: unknown, code: string): boolean {
  return value instanceof OpenCodeAdapterError && value.code === code;
}

describe('OpenCode event stream and durable log', () => {
  let server: MockOpenCodeServer;
  let adapter: OpenCodeV2Adapter;

  beforeEach(async () => {
    server = new MockOpenCodeServer({ password: 'stream-secret' });
    await server.start();
    adapter = new OpenCodeV2Adapter({ baseUrl: server.baseUrl, password: server.password });
  });

  afterEach(async () => {
    await server.close();
  });

  it('subscribes to /api/event with Basic auth and starts with server.connected', async () => {
    const controller = new AbortController();
    const iterator = adapter.subscribeEvents({ signal: controller.signal })[Symbol.asyncIterator]();

    const connected = await iterator.next();
    expect(connected.done).toBe(false);
    expect(connected.value).toMatchObject({
      type: 'server.connected',
      data: { stream: 'mock-stream' },
    });

    const eventRequest = server.requests.find((item) => item.path === '/api/event');
    expect(eventRequest?.headers.authorization).toContain('Basic ');

    const events = fixture.turnEvents.slice(2, 4);
    server.publishEvent(events[0]);
    server.publishEvent(events[1]);

    const first = await iterator.next();
    const second = await iterator.next();
    expect(first.value).toMatchObject({ id: events[0]?.id, type: 'session.execution.started' });
    expect(second.value).toMatchObject({
      id: events[1]?.id,
      type: 'session.step.started',
    });

    controller.abort();
    await iterator.return?.();
  });

  it('re-reads the durable log after a cursor and resolves the log.synced watermark', async () => {
    server.durableLogBySession.set(fixture.sessionId, [...fixture.durableLog]);
    const result = await adapter.readDurableLog({
      sessionId: fixture.sessionId,
      after: fixture.startCursor,
    });

    const request = server.requests.find(
      (item) => item.path === `/api/experimental/session/${fixture.sessionId}/log`,
    );
    expect(request?.search).toBe('?after=7&follow=false');

    expect(result.events.map((event) => event.id)).toEqual([
      'evt_log_turn2_delivered',
      'evt_log_turn2_execution_started',
      'evt_log_turn2_step_started_1',
      'evt_log_turn2_execution_succeeded',
      'evt_log_turn2_after_terminal_renamed',
    ]);
    expect(result.items).toHaveLength(6);
    expect(result.items.at(-1)).toEqual({
      type: 'log.synced',
      aggregateID: fixture.sessionId,
      seq: 18,
    });
    expect(result.synced).toEqual({ aggregateID: fixture.sessionId, seq: 18 });
    expect(result.cursor).toEqual(result.synced);
  });

  it('replays durable log events into a correlator with live-event deduplication', async () => {
    server.durableLogBySession.set(fixture.sessionId, [...fixture.durableLog]);
    const result = await adapter.readDurableLog({
      sessionId: fixture.sessionId,
      after: fixture.startCursor,
    });

    const correlator = adapter.createTurnCorrelator({
      sessionId: fixture.sessionId,
      turnId: fixture.turnId,
      opencodeUserMessageId: fixture.opencodeUserMessageId,
      startCursor: fixture.startCursor,
    });

    const liveEvents = result.events.slice(0, 3);
    for (const event of liveEvents) {
      expect(correlator.ingest(event).accepted).toBe(true);
    }
    expect(correlator.getPhase()).toBe('executing');
    expect(correlator.getAssistantMessageIds()).toEqual(['msg_fixture_assistant_turn2_1']);

    const outcomes = result.events.map((event) => correlator.ingest(event));
    expect(outcomes.slice(0, 3)).toEqual([
      expect.objectContaining({ accepted: false, reason: 'duplicate' }),
      expect.objectContaining({ accepted: false, reason: 'duplicate' }),
      expect.objectContaining({ accepted: false, reason: 'duplicate' }),
    ]);
    expect(outcomes[3]).toMatchObject({
      accepted: true,
      phase: 'terminal',
      terminal: { outcome: 'succeeded' },
    });
    expect(outcomes[4]).toMatchObject({ accepted: false, reason: 'after_terminal' });
    expect(correlator.getTerminal()?.outcome).toBe('succeeded');
    expect(correlator.getAcceptedEvents().map((event) => event.id)).toEqual([
      'evt_log_turn2_delivered',
      'evt_log_turn2_execution_started',
      'evt_log_turn2_step_started_1',
      'evt_log_turn2_execution_succeeded',
    ]);
  });

  it('fails closed when the durable log ends without log.synced', async () => {
    server.durableLogBySession.set(fixture.sessionId, fixture.durableLog.slice(0, 2));
    await expect(adapter.readDurableLog({ sessionId: fixture.sessionId })).rejects.toSatisfy(
      (error: unknown) => isOpenCodeError(error, 'OPENCODE_DURABLE_LOG_INCOMPLETE'),
    );
  });

  it('rejects a watermark that is behind the last durable event', async () => {
    server.durableLogBySession.set(fixture.sessionId, [
      {
        id: 'evt_ahead_of_watermark',
        created: 1,
        type: 'session.execution.succeeded',
        durable: { aggregateID: fixture.sessionId, seq: 20, version: 1 },
        data: { sessionID: fixture.sessionId },
      },
      { type: 'log.synced', aggregateID: fixture.sessionId, seq: 10 },
    ]);
    await expect(adapter.readDurableLog({ sessionId: fixture.sessionId })).rejects.toSatisfy(
      (error: unknown) => isOpenCodeError(error, 'OPENCODE_DURABLE_LOG_MALFORMED'),
    );
  });
});
