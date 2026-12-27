import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  TEST_OPENCODE_SESSION_ID,
  TEST_RUNTIME_ID,
  TEST_RUNTIME_TOKEN,
  TEST_SESSION_ID,
  TestClock,
  createHarness,
  makeOpencodeEvent,
  startHarness,
  waitFor,
  type AgentHarness,
} from './support/harness.js';
import { FakeControlPlaneServer } from './support/fake-control-plane.js';
import { MockOpenCodeServer } from '@cloud-opencode/opencode-adapter';

const harnesses: AgentHarness[] = [];
const cleanups: Array<() => Promise<void>> = [];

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
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup !== undefined) {
      await cleanup();
    }
  }
});

function turnRequest(turnId: string, userMessageId: string) {
  return {
    sessionId: TEST_SESSION_ID,
    runtimeGeneration: 1,
    turnId,
    opencodeSessionId: TEST_OPENCODE_SESSION_ID,
    opencodeUserMessageId: userMessageId,
    inputText: 'do work',
  };
}

function basicTurnEvents(userMessageId: string, startSeq: number) {
  return [
    makeOpencodeEvent({
      id: `evt_${userMessageId}_enqueued`,
      type: 'session.inbox.enqueued',
      durableSeq: startSeq,
      data: {
        inboxID: userMessageId,
        item: { type: 'user', payload: { text: 'do work' }, delivery: 'steer' },
      },
    }),
    makeOpencodeEvent({
      id: `evt_${userMessageId}_delivered`,
      type: 'session.inbox.delivered',
      durableSeq: startSeq + 1,
      data: { inboxID: userMessageId },
    }),
    makeOpencodeEvent({
      id: `evt_${userMessageId}_started`,
      type: 'session.execution.started',
      durableSeq: startSeq + 2,
    }),
    makeOpencodeEvent({
      id: `evt_${userMessageId}_step_started`,
      type: 'session.step.started',
      durableSeq: startSeq + 3,
      data: { assistantMessageID: 'msg_assistant_1', agent: 'build' },
    }),
    makeOpencodeEvent({
      id: `evt_${userMessageId}_step_ended`,
      type: 'session.step.ended',
      durableSeq: startSeq + 4,
      data: { assistantMessageID: 'msg_assistant_1', finish: 'stop' },
    }),
    makeOpencodeEvent({
      id: `evt_${userMessageId}_succeeded`,
      type: 'session.execution.succeeded',
      durableSeq: startSeq + 5,
    }),
  ];
}

describe('spool ack, retry, duplicate and gap resend', () => {
  it.each([false, true])('resends lost journal acknowledgements (scoped %s)', async (scoped) => {
    const turnId = 'trn_retry1';
    const harness = await makeHarness({
      config: {
        eventBatchMaxEvents: 2,
        callbackRetryDelayMs: 5,
        ...(scoped
          ? { scopedTurn: { turnId, deadlineAt: '2026-12-19T00:00:30.000Z', dbDirty: false } }
          : {}),
      },
    });
    const userMessageId = 'msg_retry_user_1';
    const events = basicTurnEvents(userMessageId, 8);
    harness.opencode.beforePromptResponse = async ({ server }) => {
      for (const event of events) server.publishEvent(event);
      await waitFor(() => harness.service.getStatus().activeTurn?.lastAgentSeq === 5, {
        description: 'retry events spooled',
      });
    };
    let failedWithGap = false;
    let droppedTerminalAck = false;
    harness.controlPlane.eventBatchHandler = (request, attempt) => {
      if (!failedWithGap && attempt === 1) {
        failedWithGap = true;
        return {
          kind: 'response',
          status: 409,
          body: { code: 'AGENT_SEQ_GAP', title: 'AGENT_SEQ_GAP', status: 409 },
        };
      }
      if (scoped && request.terminalCursor && !droppedTerminalAck) {
        droppedTerminalAck = true;
        harness.controlPlane.applyThenDropNextEventBatches = 1;
      }
      return undefined;
    };
    // First applied batch response is lost; retry must receive the same ack (dedupe).
    if (!scoped) harness.controlPlane.applyThenDropNextEventBatches = 1;

    const response = await harness.api(
      'POST',
      '/internal/turns',
      turnRequest(turnId, userMessageId),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ action: 'continue' });

    await waitFor(() => harness.service.getStatus().activeTurnId === null, {
      description: 'all batches acked after retries',
    });

    expect(harness.controlPlane.eventBatchRequests.length).toBeGreaterThanOrEqual(5);
    const accepted = harness.controlPlane.acceptedEventBatches;
    expect(accepted.map((batch) => [batch.firstAgentSeq, batch.lastAgentSeq])).toEqual([
      [0, 1],
      [2, 3],
      [4, 5],
    ]);
    const allSeqs = accepted.flatMap((batch) => batch.events.map((event) => event.agentSeq));
    expect(allSeqs).toEqual([0, 1, 2, 3, 4, 5]);
    const terminalBatch = accepted.at(-1)!;
    expect(terminalBatch.events.at(-1)?.rawEvent.type).toBe('session.execution.succeeded');
    expect(terminalBatch.terminalCursor).toEqual({
      opencodeEndCursor: { aggregateID: TEST_OPENCODE_SESSION_ID, seq: 13 },
      watermark: '13',
    });

    const ack = JSON.parse(await readFile(harness.paths.ackPath(turnId), 'utf8')) as Record<
      string,
      unknown
    >;
    expect(ack).toMatchObject({ ackAgentSeq: 5 });
    const state = JSON.parse(await readFile(harness.paths.turnStatePath(turnId), 'utf8')) as Record<
      string,
      unknown
    >;
    expect(state).toMatchObject({ status: 'terminal_acked' });
    const session = JSON.parse(await readFile(harness.paths.sessionStatePath, 'utf8')) as Record<
      string,
      unknown
    >;
    expect(session.durableCursor).toEqual(
      scoped
        ? null
        : {
            aggregateID: TEST_OPENCODE_SESSION_ID,
            seq: 13,
          },
    );
  });

  it('repairs AGENT_EVENT_AFTER_TERMINAL by draining quarantine without publishing normal batches', async () => {
    const harness = await makeHarness();
    const turnId = 'trn_afterterminal1';
    const userMessageId = 'msg_after_terminal_user_1';
    const events = basicTurnEvents(userMessageId, 8);
    harness.opencode.beforePromptResponse = async ({ server }) => {
      for (const event of events) server.publishEvent(event);
      await waitFor(() => harness.service.getStatus().activeTurn?.lastAgentSeq === 5, {
        description: 'after-terminal events spooled',
      });
    };
    let rejected = false;
    harness.controlPlane.eventBatchHandler = () => {
      if (!rejected) {
        rejected = true;
        return {
          kind: 'response',
          status: 409,
          body: {
            code: 'AGENT_EVENT_AFTER_TERMINAL',
            title: 'AGENT_EVENT_AFTER_TERMINAL',
            status: 409,
          },
        };
      }
      return undefined;
    };

    const response = await harness.api(
      'POST',
      '/internal/turns',
      turnRequest(turnId, userMessageId),
    );
    expect(response.status).toBe(200);
    await waitFor(
      () => {
        const status = harness.service.getStatus();
        return status.activeTurnId === null && status.recoveryRequired === false;
      },
      { description: 'quarantine repair completed' },
    );
    expect(harness.controlPlane.acceptedEventBatches).toHaveLength(0);
    const turnState = JSON.parse(
      await readFile(harness.paths.turnStatePath(turnId), 'utf8'),
    ) as Record<string, unknown>;
    expect(turnState).toMatchObject({
      status: 'quarantine_complete',
      reconciliation: {
        status: 'complete',
        reconciledAgentSeq: 5,
        execution: { outcome: 'succeeded', eventId: 'evt_msg_after_terminal_user_1_succeeded' },
        opencodeEndCursor: { aggregateID: TEST_OPENCODE_SESSION_ID, seq: 13 },
        watermark: '13',
      },
    });
    const reconcile = await harness.api('POST', `/internal/turns/${turnId}/reconcile`, {
      sessionId: TEST_SESSION_ID,
      runtimeGeneration: 1,
    });
    expect(reconcile.status).toBe(200);
    expect(await reconcile.json()).toMatchObject({
      turnId,
      status: 'complete',
      reconciledAgentSeq: 5,
      execution: { outcome: 'succeeded' },
      opencodeEndCursor: { aggregateID: TEST_OPENCODE_SESSION_ID, seq: 13 },
      watermark: '13',
      activeExecution: false,
      logSynced: true,
      recoveryRequired: false,
    });
  });

  it('resumes unacked spool from Drive after agent restart without duplicating events', async () => {
    const clock = new TestClock();
    const opencode = new MockOpenCodeServer({ password: 'restart-password' });
    const controlPlane = new FakeControlPlaneServer({
      runtimeId: TEST_RUNTIME_ID,
      runtimeToken: TEST_RUNTIME_TOKEN,
    });
    await opencode.start();
    await controlPlane.start();
    const driveRoot = await mkdtemp(join(tmpdir(), 'runtime-agent-restart-'));
    cleanups.push(async () => {
      await opencode.close();
      await controlPlane.close();
      await rm(driveRoot, { recursive: true, force: true });
    });

    const first = await createHarness({
      driveRoot,
      mockOpencode: opencode,
      fakeControlPlane: controlPlane,
      clock,
      config: { callbackRetryDelayMs: 1_000, eventBatchDelayMs: 100 },
    });
    harnesses.push(first);
    await first.service.start();

    const turnId = 'trn_restart1';
    const userMessageId = 'msg_restart_user_1';
    const events = basicTurnEvents(userMessageId, 8);
    opencode.beforePromptResponse = async ({ server }) => {
      for (const event of events) server.publishEvent(event);
      await waitFor(() => first.service.getStatus().activeTurn?.lastAgentSeq === 5, {
        description: 'pre-crash events spooled',
      });
    };
    // Drop the first event batch response so no ack is recorded before the crash.
    controlPlane.dropNextEventBatches = 1;

    const firstTurn = await first.api(
      'POST',
      '/internal/turns',
      turnRequest(turnId, userMessageId),
    );
    expect(firstTurn.status).toBe(200);
    await waitFor(() => controlPlane.eventBatchRequests.length >= 1, {
      description: 'first batch attempted before crash',
    });
    expect(controlPlane.acceptedEventBatches).toHaveLength(0);
    expect(await first.store.exists(first.paths.ackPath(turnId))).toBe(false);
    const preCrashState = JSON.parse(
      await readFile(first.paths.turnStatePath(turnId), 'utf8'),
    ) as Record<string, unknown>;
    expect(preCrashState).toMatchObject({
      status: 'terminal_synced',
      promptAccepted: true,
      terminalCursor: {
        opencodeEndCursor: { aggregateID: TEST_OPENCODE_SESSION_ID, seq: 13 },
        watermark: '13',
      },
    });

    // Simulate the agent crash/stop without touching the Drive or OpenCode.
    await first.service.finalizeShutdown();
    await waitFor(() => opencode.setEventStreamsCount() === 0, {
      description: 'first subscription closed',
    });

    // Restart a fresh agent instance against the same Drive and OpenCode server.
    opencode.beforePromptResponse = null;
    const second = await createHarness({
      driveRoot,
      mockOpencode: opencode,
      fakeControlPlane: controlPlane,
      clock,
      config: { callbackRetryDelayMs: 5, eventBatchDelayMs: 5 },
    });
    harnesses.push(second);
    await second.service.start();

    await waitFor(() => second.service.getStatus().activeTurnId === null, {
      description: 'restarted agent drained spool',
    });
    expect(controlPlane.promptAcceptedRequests).toHaveLength(1);
    expect(controlPlane.acceptedEventBatches).toHaveLength(1);
    const batch = controlPlane.acceptedEventBatches[0]!;
    expect(batch).toMatchObject({
      turnId,
      firstAgentSeq: 0,
      lastAgentSeq: 5,
      terminalCursor: {
        opencodeEndCursor: { aggregateID: TEST_OPENCODE_SESSION_ID, seq: 13 },
        watermark: '13',
      },
    });
    expect(batch.events.map((event) => event.eventId)).toEqual([
      `evt_${userMessageId}_enqueued`,
      `evt_${userMessageId}_delivered`,
      `evt_${userMessageId}_started`,
      `evt_${userMessageId}_step_started`,
      `evt_${userMessageId}_step_ended`,
      `evt_${userMessageId}_succeeded`,
    ]);
    expect(batch.events.map((event) => event.agentSeq)).toEqual([0, 1, 2, 3, 4, 5]);

    const ack = JSON.parse(await readFile(second.paths.ackPath(turnId), 'utf8')) as Record<
      string,
      unknown
    >;
    expect(ack).toMatchObject({ ackAgentSeq: 5 });
    const session = JSON.parse(await readFile(second.paths.sessionStatePath, 'utf8')) as Record<
      string,
      unknown
    >;
    expect(session.durableCursor).toEqual({
      aggregateID: TEST_OPENCODE_SESSION_ID,
      seq: 13,
    });
    expect(second.service.getStatus().recoveryRequired).toBe(false);
  });
});
