import { readFile } from 'node:fs/promises';
import { afterEach, describe, expect, it } from 'vitest';
import {
  TEST_OPENCODE_SESSION_ID,
  TEST_SESSION_ID,
  makeOpencodeEvent,
  startHarness,
  waitFor,
  type AgentHarness,
} from './support/harness.js';

const harnesses: AgentHarness[] = [];

async function makeHarness(
  options: Parameters<typeof startHarness>[0] = {},
): Promise<AgentHarness> {
  const harness = await startHarness(options);
  harnesses.push(harness);
  return harness;
}

afterEach(async () => {
  while (harnesses.length > 0) {
    const harness = harnesses.pop();
    if (harness !== undefined) {
      await harness.dispose();
    }
  }
});

function turnRequest(overrides: Record<string, unknown> = {}) {
  return {
    sessionId: TEST_SESSION_ID,
    runtimeGeneration: 1,
    turnId: 'trn_turn_test_1',
    opencodeSessionId: TEST_OPENCODE_SESSION_ID,
    opencodeUserMessageId: 'msg_turn_test_user_1',
    inputText: 'Please fix the failing test',
    agent: 'build',
    model: 'opencode-go/glm-5',
    ...overrides,
  };
}

describe('Turn event ingestion and prompt-accepted gating', () => {
  it('spools pre-response events without sending batches, then sends after prompt-accepted with terminal log.synced cursor', async () => {
    const harness = await makeHarness();
    const turnId = 'trn_pretest1';
    const userMessageId = 'msg_pretest_user_1';
    harness.opencode.messagesBySession.set(TEST_OPENCODE_SESSION_ID, [
      { id: 'msg_unrelated', type: 'user', text: 'Earlier turn', time: { created: 1 } },
      { id: userMessageId, type: 'user', text: 'Fix the test', time: { created: 2 } },
      {
        id: 'msg_assistant_1',
        type: 'assistant',
        content: [{ type: 'text', text: 'Fixed' }],
        time: { created: 3 },
      },
    ]);
    harness.opencode.diffBySession.set(TEST_OPENCODE_SESSION_ID, [
      {
        file: 'test.ts',
        status: 'modified',
        additions: 1,
        deletions: 1,
        patch: '@@ -1 +1 @@\n-old\n+new',
      },
      {
        file: 'asset.png',
        status: 'added',
        additions: 0,
        deletions: 0,
        patch: 'GIT binary patch\nlarge payload',
      },
    ]);
    const events = [
      makeOpencodeEvent({
        id: 'evt_pre_enqueued',
        type: 'session.inbox.enqueued',
        durableSeq: 8,
        data: {
          inboxID: userMessageId,
          item: {
            type: 'user',
            payload: { text: 'Please fix the failing test' },
            delivery: 'steer',
          },
        },
      }),
      makeOpencodeEvent({
        id: 'evt_pre_delivered',
        type: 'session.inbox.delivered',
        durableSeq: 9,
        data: { inboxID: userMessageId },
      }),
      makeOpencodeEvent({
        id: 'evt_pre_started',
        type: 'session.execution.started',
        durableSeq: 10,
      }),
      makeOpencodeEvent({
        id: 'evt_pre_step',
        type: 'session.step.started',
        durableSeq: 11,
        data: { assistantMessageID: 'msg_assistant_1', agent: 'build' },
      }),
      makeOpencodeEvent({
        id: 'evt_pre_delta',
        type: 'session.text.delta',
        data: { assistantMessageID: 'msg_assistant_1', ordinal: 0, delta: 'Working' },
      }),
      makeOpencodeEvent({
        id: 'evt_pre_done',
        type: 'session.execution.succeeded',
        durableSeq: 12,
      }),
    ];

    harness.opencode.beforePromptResponse = async ({ server }) => {
      for (const event of events) {
        server.publishEvent(event);
      }
      await waitFor(() => harness.service.getStatus().activeTurn?.lastAgentSeq === 5, {
        description: 'pre-response events spooled',
      });
      // Nothing may be sent to CP events:batch before prompt-accepted commits turn.started.
      expect(harness.controlPlane.promptAcceptedRequests).toHaveLength(0);
      expect(harness.controlPlane.eventBatchRequests).toHaveLength(0);
      expect(harness.controlPlane.acceptedEventBatches).toHaveLength(0);
      await harness.service.tickHeartbeat();
      expect(harness.controlPlane.heartbeats.at(-1)).toMatchObject({
        activeTurnId: turnId,
        idle: false,
        spool: { lastAgentSeq: 5, pendingEvents: 6 },
      });
    };

    const response = await harness.api(
      'POST',
      '/internal/turns',
      turnRequest({ turnId, opencodeUserMessageId: userMessageId }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      turnId,
      action: 'continue',
    });

    await waitFor(
      () =>
        harness.controlPlane.acceptedEventBatches.length === 1 &&
        harness.service.getStatus().activeTurnId === null,
      { description: 'terminal batch acked' },
    );

    // Prompt accepted callback precedes any event batch.
    expect(harness.controlPlane.promptAcceptedRequests).toHaveLength(1);
    expect(harness.controlPlane.promptAcceptedRequests[0]?.body).toMatchObject({
      sessionId: TEST_SESSION_ID,
      runtimeGeneration: 1,
      opencodeSessionId: TEST_OPENCODE_SESSION_ID,
      opencodeUserMessageId: userMessageId,
    });
    const promptAcceptedIndex = harness.controlPlane.timeline.indexOf(`prompt-accepted:${turnId}`);
    const firstBatchIndex = harness.controlPlane.timeline.findIndex((item) =>
      item.startsWith('events:batch:'),
    );
    expect(promptAcceptedIndex).toBeGreaterThanOrEqual(0);
    expect(firstBatchIndex).toBeGreaterThan(promptAcceptedIndex);

    const batch = harness.controlPlane.acceptedEventBatches[0]!;
    expect(batch).toMatchObject({
      turnId,
      firstAgentSeq: 0,
      lastAgentSeq: 5,
      terminalCursor: {
        opencodeEndCursor: { aggregateID: TEST_OPENCODE_SESSION_ID, seq: 12 },
        watermark: '12',
      },
    });
    expect(batch.events.map((event) => event.agentSeq)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(batch.events.map((event) => event.rawEvent.id)).toEqual([
      'evt_pre_enqueued',
      'evt_pre_delivered',
      'evt_pre_started',
      'evt_pre_step',
      'evt_pre_delta',
      'evt_pre_done',
    ]);
    expect(batch.events.at(-1)?.rawEvent.type).toBe('session.execution.succeeded');
    expect(batch.archive?.history).toMatchObject({
      complete: true,
      items: [
        { id: 'msg_assistant_1', type: 'assistant' },
        { id: userMessageId, type: 'user' },
      ],
    });
    expect(batch.archive?.diff).toMatchObject({
      status: 'ready',
      files: [
        { path: 'test.ts', kind: 'text' },
        { path: 'asset.png', kind: 'binary', patch: null },
      ],
    });
    const diffRequest = harness.opencode.requests.find((request) => request.path.endsWith('/diff'));
    expect(new URLSearchParams(diffRequest?.search).get('from')).toBe(userMessageId);

    // Prompt request uses CP-issued message ID and managedTurnId metadata.
    const promptCall = harness.opencode.requests.find(
      (request) => request.method === 'POST' && request.path.endsWith('/prompt'),
    );
    expect(promptCall?.body).toMatchObject({
      id: userMessageId,
      text: 'Please fix the failing test',
      metadata: { managedTurnId: turnId },
    });
    const createSessionCall = harness.opencode.requests.find(
      (request) => request.method === 'POST' && request.path === '/api/session',
    );
    expect(createSessionCall?.body).toMatchObject({
      id: TEST_OPENCODE_SESSION_ID,
      agent: 'build',
      location: { directory: harness.paths.workspacePath },
    });
    expect(createSessionCall?.body).not.toHaveProperty('model');
    const switchModelCall = harness.opencode.requests.find(
      (request) =>
        request.method === 'POST' &&
        request.path === `/api/session/${TEST_OPENCODE_SESSION_ID}/model`,
    );
    expect(switchModelCall?.body).toMatchObject({
      model: { providerID: 'opencode-go', id: 'glm-5' },
    });
    expect(createSessionCall?.body).toMatchObject({
      permissions: expect.arrayContaining([
        expect.objectContaining({ action: 'question', effect: 'deny' }),
      ]),
    });

    // Durable read after terminal event for log.synced cursor confirmation.
    const terminalSyncCalls = harness.opencode.requests.filter(
      (request) =>
        request.method === 'GET' &&
        request.path === `/api/experimental/session/${TEST_OPENCODE_SESSION_ID}/log` &&
        request.search.includes('after=12'),
    );
    expect(terminalSyncCalls.length).toBeGreaterThanOrEqual(1);

    // Spool lines contain the documented fields, with raw OpenCode envelope preserved (no metadata leak).
    const spoolRaw = await readFile(harness.paths.eventsPath(turnId), 'utf8');
    const lines = spoolRaw
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines).toHaveLength(6);
    expect(lines[0]).toMatchObject({
      turnId,
      agentSeq: 0,
      eventId: 'evt_pre_enqueued',
    });
    expect(typeof lines[0]?.receivedAt).toBe('string');
    expect(lines[0]?.rawEvent).toMatchObject({
      id: 'evt_pre_enqueued',
      type: 'session.inbox.enqueued',
      durable: { aggregateID: TEST_OPENCODE_SESSION_ID, seq: 8 },
    });
    expect((lines[0]?.rawEvent as Record<string, unknown>).metadata).toBeUndefined();

    const ack = JSON.parse(await readFile(harness.paths.ackPath(turnId), 'utf8')) as Record<
      string,
      unknown
    >;
    expect(ack).toMatchObject({ turnId, ackAgentSeq: 5 });
    const turnState = JSON.parse(
      await readFile(harness.paths.turnStatePath(turnId), 'utf8'),
    ) as Record<string, unknown>;
    expect(turnState).toMatchObject({
      status: 'terminal_acked',
      promptAccepted: false,
      promptAcceptedAction: 'continue',
      terminalCursor: {
        opencodeEndCursor: { aggregateID: TEST_OPENCODE_SESSION_ID, seq: 12 },
        watermark: '12',
      },
    });
    const sessionState = JSON.parse(
      await readFile(harness.paths.sessionStatePath, 'utf8'),
    ) as Record<string, unknown>;
    expect(sessionState).toMatchObject({
      durableCursor: { aggregateID: TEST_OPENCODE_SESSION_ID, seq: 12 },
      recoveryRequired: false,
      opencodeSessionId: TEST_OPENCODE_SESSION_ID,
    });

    // NDJSON drain supports afterAgentSeq exclusive filtering.
    const drain = await harness.api('GET', `/internal/turns/${turnId}/events?afterAgentSeq=3`);
    expect(drain.status).toBe(200);
    expect(drain.headers.get('content-type')).toContain('application/x-ndjson');
    const drained = (await drain.text())
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(drained.map((item) => item.agentSeq)).toEqual([4, 5]);
    expect(drained[0]).toMatchObject({ turnId, eventId: 'evt_pre_delta' });
  });

  it('preserves execution completion when prompt-accepted returns interrupt during abort race', async () => {
    const harness = await makeHarness();
    const turnId = 'trn_race1';
    const userMessageId = 'msg_race_user_1';
    const events = [
      makeOpencodeEvent({
        id: 'evt_race_enqueued',
        type: 'session.inbox.enqueued',
        durableSeq: 8,
        data: {
          inboxID: userMessageId,
          item: { type: 'user', payload: { text: 'run' }, delivery: 'steer' },
        },
      }),
      makeOpencodeEvent({
        id: 'evt_race_delivered',
        type: 'session.inbox.delivered',
        durableSeq: 9,
        data: { inboxID: userMessageId },
      }),
      makeOpencodeEvent({
        id: 'evt_race_started',
        type: 'session.execution.started',
        durableSeq: 10,
      }),
      makeOpencodeEvent({
        id: 'evt_race_succeeded',
        type: 'session.execution.succeeded',
        durableSeq: 11,
      }),
    ];
    harness.controlPlane.promptAcceptedActions.push('interrupt');
    harness.opencode.beforePromptResponse = async ({ server }) => {
      for (const event of events) {
        server.publishEvent(event);
      }
      await waitFor(() => harness.service.getStatus().activeTurn?.lastAgentSeq === 3, {
        description: 'race events spooled',
      });
    };
    harness.opencode.interruptHandler = () => {
      harness.order.push('opencode.interrupt');
      return { interrupted: false };
    };

    const response = await harness.api(
      'POST',
      '/internal/turns',
      turnRequest({ turnId, opencodeUserMessageId: userMessageId }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      turnId,
      action: 'interrupt',
      interrupted: false,
    });
    await waitFor(() => harness.controlPlane.acceptedEventBatches.length === 1, {
      description: 'race terminal batch',
    });
    const batch = harness.controlPlane.acceptedEventBatches[0]!;
    expect(batch.events.map((event) => event.rawEvent.type).at(-1)).toBe(
      'session.execution.succeeded',
    );
    expect(batch.terminalCursor?.opencodeEndCursor).toEqual({
      aggregateID: TEST_OPENCODE_SESSION_ID,
      seq: 11,
    });
    // No synthetic interrupt terminal is created when OpenCode already succeeded.
    const spool = await readFile(harness.paths.eventsPath(turnId), 'utf8');
    expect(spool).not.toContain('session.execution.interrupted');
    expect(
      harness.opencode.requests.some(
        (request) => request.method === 'POST' && request.path.endsWith('/interrupt'),
      ),
    ).toBe(false);
  });

  it('calls OpenCode interrupt before sending spooled events for prompt-accepted interrupt', async () => {
    const harness = await makeHarness();
    const turnId = 'trn_interrupt1';
    const userMessageId = 'msg_interrupt_user_1';
    let interruptCalled = false;
    harness.controlPlane.promptAcceptedActions.push('interrupt');
    harness.opencode.beforePromptResponse = async ({ server }) => {
      server.publishEvent(
        makeOpencodeEvent({
          id: 'evt_int_enqueued',
          type: 'session.inbox.enqueued',
          durableSeq: 8,
          data: {
            inboxID: userMessageId,
            item: { type: 'user', payload: { text: 'run' }, delivery: 'steer' },
          },
        }),
      );
      server.publishEvent(
        makeOpencodeEvent({
          id: 'evt_int_delivered',
          type: 'session.inbox.delivered',
          durableSeq: 9,
          data: { inboxID: userMessageId },
        }),
      );
      server.publishEvent(
        makeOpencodeEvent({
          id: 'evt_int_started',
          type: 'session.execution.started',
          durableSeq: 10,
        }),
      );
      await waitFor(() => harness.service.getStatus().activeTurn?.lastAgentSeq === 2, {
        description: 'interrupt pre-events spooled',
      });
    };
    harness.opencode.interruptHandler = async ({ server }) => {
      interruptCalled = true;
      // Ensure batch was not already sent before interrupt.
      expect(harness.controlPlane.eventBatchRequests).toHaveLength(0);
      server.publishEvent(
        makeOpencodeEvent({
          id: 'evt_int_interrupted',
          type: 'session.execution.interrupted',
          durableSeq: 11,
          data: { reason: 'user' },
        }),
      );
      await waitFor(() => harness.service.getStatus().activeTurn?.lastAgentSeq === 3, {
        description: 'interrupted terminal spooled',
      });
      return { interrupted: true };
    };

    const response = await harness.api(
      'POST',
      '/internal/turns',
      turnRequest({ turnId, opencodeUserMessageId: userMessageId }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      turnId,
      action: 'interrupt',
      interrupted: true,
    });
    expect(interruptCalled).toBe(true);
    await waitFor(() => harness.controlPlane.acceptedEventBatches.length === 1, {
      description: 'interrupted batch accepted',
    });
    const batch = harness.controlPlane.acceptedEventBatches[0]!;
    expect(batch.events.map((event) => event.rawEvent.type)).toEqual([
      'session.inbox.enqueued',
      'session.inbox.delivered',
      'session.execution.started',
      'session.execution.interrupted',
    ]);
    expect(batch.terminalCursor).toEqual({
      opencodeEndCursor: { aggregateID: TEST_OPENCODE_SESSION_ID, seq: 11 },
      watermark: '11',
    });
    expect(
      harness.opencode.requests.some(
        (request) => request.method === 'POST' && request.path.endsWith('/interrupt'),
      ),
    ).toBe(true);
  });

  it('aborts when interrupt returns false and cancels a queued inbox item without later execution', async () => {
    const harness = await makeHarness();
    const turnId = 'trn_interruptfalse1';
    const userMessageId = 'msg_interrupt_false_user_1';
    harness.opencode.interruptHandler = () => ({ interrupted: false });

    const turnResponse = await harness.api(
      'POST',
      '/internal/turns',
      turnRequest({ turnId, opencodeUserMessageId: userMessageId }),
    );
    expect(turnResponse.status).toBe(200);
    expect(await turnResponse.json()).toMatchObject({ action: 'continue' });
    expect(harness.opencode.inboxBySession.get(TEST_OPENCODE_SESSION_ID)).toHaveLength(1);

    const interruptResponse = await harness.api('POST', `/internal/turns/${turnId}/interrupt`, {
      sessionId: TEST_SESSION_ID,
      runtimeGeneration: 1,
    });
    expect(interruptResponse.status).toBe(200);
    expect(await interruptResponse.json()).toMatchObject({
      ok: true,
      turnId,
      interrupted: false,
      confirmedAborted: true,
      syntheticTerminal: true,
    });

    await waitFor(
      () =>
        harness.controlPlane.acceptedEventBatches.length === 1 &&
        harness.service.getStatus().activeTurnId === null,
      { description: 'synthetic interrupted batch accepted' },
    );
    const batch = harness.controlPlane.acceptedEventBatches[0]!;
    expect(batch.events).toHaveLength(1);
    expect(batch.events[0]).toMatchObject({
      agentSeq: 0,
      eventId: `agent_${turnId}_interrupted`,
      rawEvent: {
        type: 'session.execution.interrupted',
        data: {
          sessionID: TEST_OPENCODE_SESSION_ID,
          inboxID: userMessageId,
          reason: 'user',
          synthetic: true,
        },
      },
    });
    expect(batch.terminalCursor?.opencodeEndCursor).toEqual({
      aggregateID: TEST_OPENCODE_SESSION_ID,
      seq: 0,
    });
    expect(harness.opencode.inboxBySession.get(TEST_OPENCODE_SESSION_ID)).toEqual([]);
    expect(
      harness.opencode.requests.some(
        (request) => request.method === 'DELETE' && request.path.includes('/inbox/'),
      ),
    ).toBe(true);
    expect(harness.opencode.requests.some((request) => request.path.includes('/prompt'))).toBe(
      true,
    );
    expect(
      harness.opencode.requests.some(
        (request) =>
          request.method === 'GET' && request.path.includes('/inbox') && request.method === 'GET',
      ),
    ).toBe(true);
    const ack = JSON.parse(await readFile(harness.paths.ackPath(turnId), 'utf8')) as Record<
      string,
      unknown
    >;
    expect(ack).toMatchObject({ ackAgentSeq: 0 });
    const sessionState = JSON.parse(
      await readFile(harness.paths.sessionStatePath, 'utf8'),
    ) as Record<string, unknown>;
    expect(sessionState.durableCursor).toEqual({
      aggregateID: TEST_OPENCODE_SESSION_ID,
      seq: 0,
    });
  });
});
