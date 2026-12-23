import { describe, expect, it } from 'vitest';
import { TurnEventCorrelator, type DurableCursor, type OpenCodeV2Event } from '../src/index.js';
import { loadJsonFixture, makeEvent } from './helpers.js';

interface EventFixture {
  readonly sessionId: string;
  readonly turnId: string;
  readonly opencodeUserMessageId: string;
  readonly startCursor: DurableCursor;
  readonly oldEvents: readonly OpenCodeV2Event[];
  readonly turnEvents: readonly OpenCodeV2Event[];
  readonly assistantMessageIds: readonly string[];
}

const fixture = loadJsonFixture<EventFixture>(
  new URL('../fixtures/v2-events.json', import.meta.url),
);

function makeCorrelator(): TurnEventCorrelator {
  return new TurnEventCorrelator({
    sessionId: fixture.sessionId,
    turnId: fixture.turnId,
    opencodeUserMessageId: fixture.opencodeUserMessageId,
    startCursor: fixture.startCursor,
  });
}

describe('TurnEventCorrelator', () => {
  it('rejects old Turn events by session and saved start cursor', () => {
    const correlator = makeCorrelator();

    for (const oldEvent of fixture.oldEvents) {
      const result = correlator.ingest(oldEvent);
      expect(result).toMatchObject({ accepted: false, reason: 'before_start_cursor' });
    }

    expect(
      correlator.ingest(
        makeEvent({
          id: 'evt_other_session',
          type: 'session.execution.started',
          sessionId: 'ses_other',
          durableSeq: 10,
        }),
      ),
    ).toMatchObject({ accepted: false, reason: 'other_session' });

    expect(
      correlator.ingest({
        id: 'evt_connected',
        type: 'server.connected',
        data: { stream: 'mock' },
      } as unknown as OpenCodeV2Event),
    ).toMatchObject({ accepted: false, reason: 'not_turn_event' });

    expect(
      correlator.ingest(
        makeEvent({
          id: 'evt_wrong_aggregate',
          type: 'session.inbox.enqueued',
          sessionId: fixture.sessionId,
          durableSeq: 8,
          aggregateID: 'aggregate_other',
          data: {
            inboxID: fixture.opencodeUserMessageId,
            item: { type: 'user', payload: { text: 'x' }, delivery: 'steer' },
          },
        }),
      ),
    ).toMatchObject({ accepted: false, reason: 'cursor_mismatch' });

    expect(correlator.getAcceptedEvents()).toEqual([]);
    expect(correlator.getPhase()).toBe('awaiting-input');
  });

  it('correlates by inboxID and accepts execution.started before inbox.delivered', () => {
    const correlator = makeCorrelator();

    // OpenCode 2.6.7 emits execution.started before inbox.delivered.
    expect(
      correlator.ingest(
        makeEvent({
          id: 'evt_early_start',
          type: 'session.execution.started',
          sessionId: fixture.sessionId,
          durableSeq: 10,
        }),
      ),
    ).toMatchObject({ accepted: true, phase: 'executing' });

    expect(
      correlator.ingest(
        makeEvent({
          id: 'evt_other_inbox_delivered',
          type: 'session.inbox.delivered',
          sessionId: fixture.sessionId,
          durableSeq: 11,
          metadata: { managedTurnId: fixture.turnId },
          data: { inboxID: 'msg_some_other_user' },
        }),
      ),
    ).toMatchObject({ accepted: false, reason: 'other_inbox' });

    const matchingDelivered = makeEvent({
      id: 'evt_matching_delivered',
      type: 'session.inbox.delivered',
      sessionId: fixture.sessionId,
      durableSeq: 12,
      metadata: { managedTurnId: 'trn_diagnostic_only' },
      data: { inboxID: fixture.opencodeUserMessageId },
    });
    expect(correlator.ingest(matchingDelivered)).toMatchObject({
      accepted: true,
      phase: 'executing',
    });
    expect(correlator.getPhase()).toBe('executing');
    expect(correlator.getInputCorrelation()).toEqual({ enqueued: false, delivered: true });

    const correlatorDeliveredFirst = makeCorrelator();
    expect(
      correlatorDeliveredFirst.ingest(
        makeEvent({
          id: 'evt_delivered',
          type: 'session.inbox.delivered',
          sessionId: fixture.sessionId,
          durableSeq: 10,
          data: { inboxID: fixture.opencodeUserMessageId },
        }),
      ),
    ).toMatchObject({ accepted: true });
    expect(correlatorDeliveredFirst.getPhase()).toBe('awaiting-execution');
    expect(
      correlatorDeliveredFirst.ingest(
        makeEvent({
          id: 'evt_started_after_delivery',
          type: 'session.execution.started',
          sessionId: fixture.sessionId,
          durableSeq: 11,
        }),
      ),
    ).toMatchObject({ accepted: true, phase: 'executing' });
  });

  it('holds execution events that arrive before the prompt response is accepted', () => {
    const correlator = makeCorrelator();
    const prePromptEvents = fixture.turnEvents.slice(0, 6);

    for (const event of prePromptEvents) {
      expect(correlator.ingest(event).accepted).toBe(true);
    }
    expect(correlator.getPhase()).toBe('executing');
    expect(correlator.isPromptAccepted()).toBe(false);
    expect(correlator.getAcceptedEvents()).toHaveLength(prePromptEvents.length);
    expect(correlator.getHeldEventCount()).toBe(prePromptEvents.length);
    expect(correlator.drainReleasableEvents()).toEqual([]);

    correlator.markPromptAccepted();
    expect(correlator.drainReleasableEvents()).toEqual([...prePromptEvents]);
    expect(correlator.drainReleasableEvents()).toEqual([]);

    const nextEvent = fixture.turnEvents[6]!;
    expect(correlator.ingest(nextEvent).accepted).toBe(true);
    expect(correlator.drainReleasableEvents()).toEqual([nextEvent]);
  });

  it('collects multiple assistant message IDs and treats non-terminal failures as continuations', () => {
    const correlator = makeCorrelator();
    correlator.markPromptAccepted();

    const results = fixture.turnEvents.map((event) => correlator.ingest(event));
    expect(results.slice(0, 11).every((result) => result.accepted)).toBe(true);
    expect(results[11]).toMatchObject({ accepted: false, reason: 'after_terminal' });

    expect(correlator.getAssistantMessageIds()).toEqual(fixture.assistantMessageIds);
    expect(correlator.getTerminal()).toMatchObject({
      outcome: 'succeeded',
      durableCursor: { aggregateID: fixture.sessionId, seq: 17 },
    });
    expect(correlator.getLastDurableCursor()).toEqual({
      aggregateID: fixture.sessionId,
      seq: 17,
    });
    expect(correlator.getAcceptedEvents().at(-1)?.type).toBe('session.execution.succeeded');
    expect(correlator.drainReleasableEvents()).toHaveLength(11);
  });

  it('deduplicates replayed event IDs and ignores events after any terminal outcome', () => {
    const correlator = makeCorrelator();
    correlator.markPromptAccepted();

    for (const event of fixture.turnEvents.slice(0, 3)) {
      expect(correlator.ingest(event).accepted).toBe(true);
    }
    expect(correlator.ingest(fixture.turnEvents[2]!)).toMatchObject({
      accepted: false,
      reason: 'duplicate',
    });

    const failedEvent = makeEvent({
      id: 'evt_failed',
      type: 'session.execution.failed',
      sessionId: fixture.sessionId,
      durableSeq: 20,
      data: { error: { type: 'ProviderError', message: 'upstream failed' } },
    });
    const failed = correlator.ingest(failedEvent);
    expect(failed).toMatchObject({
      accepted: true,
      phase: 'terminal',
      terminal: {
        outcome: 'failed',
        error: { type: 'ProviderError', message: 'upstream failed' },
      },
    });
    expect(
      correlator.ingest(
        makeEvent({
          id: 'evt_after_failed',
          type: 'session.text.delta',
          sessionId: fixture.sessionId,
          data: {
            assistantMessageID: 'msg_late',
            ordinal: 0,
            delta: 'late',
          },
        }),
      ),
    ).toMatchObject({ accepted: false, reason: 'after_terminal' });

    const interruptedCorrelator = makeCorrelator();
    interruptedCorrelator.markPromptAccepted();
    for (const event of fixture.turnEvents.slice(0, 4)) {
      interruptedCorrelator.ingest(event);
    }
    const stepFailed = interruptedCorrelator.ingest(
      makeEvent({
        id: 'evt_step_failed',
        type: 'session.step.failed',
        sessionId: fixture.sessionId,
        durableSeq: 15,
        data: {
          assistantMessageID: 'msg_partial_assistant',
          error: { type: 'ProviderError', message: 'step failed' },
        },
      }),
    );
    expect(stepFailed).toMatchObject({ accepted: true, terminal: null });
    expect(interruptedCorrelator.getPhase()).toBe('executing');

    const idle = interruptedCorrelator.ingest(
      makeEvent({
        id: 'evt_idle',
        type: 'session.idle',
        sessionId: fixture.sessionId,
        data: {},
      }),
    );
    expect(idle).toMatchObject({ accepted: true, terminal: null });
    expect(interruptedCorrelator.getPhase()).toBe('executing');

    const interrupted = interruptedCorrelator.ingest(
      makeEvent({
        id: 'evt_interrupted',
        type: 'session.execution.interrupted',
        sessionId: fixture.sessionId,
        durableSeq: 16,
        data: { reason: 'user' },
      }),
    );
    expect(interrupted).toMatchObject({
      accepted: true,
      phase: 'terminal',
      terminal: { outcome: 'interrupted', reason: 'user' },
    });
    expect(interruptedCorrelator.getAssistantMessageIds()).toEqual([
      fixture.assistantMessageIds[0]!,
      'msg_partial_assistant',
    ]);
  });

  it('does not treat shutdown interruption as a user abort', () => {
    const correlator = makeCorrelator();
    correlator.markPromptAccepted();
    for (const event of fixture.turnEvents.slice(0, 3)) {
      correlator.ingest(event);
    }
    const result = correlator.ingest(
      makeEvent({
        id: 'evt_interrupted_shutdown',
        type: 'session.execution.interrupted',
        sessionId: fixture.sessionId,
        durableSeq: 18,
        data: { reason: 'shutdown' },
      }),
    );
    expect(result).toMatchObject({
      accepted: true,
      terminal: { outcome: 'interrupted', reason: 'shutdown' },
    });
  });
});
