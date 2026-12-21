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

function turnRequest(turnId: string, userMessageId: string) {
  return {
    sessionId: TEST_SESSION_ID,
    runtimeGeneration: 1,
    turnId,
    opencodeSessionId: TEST_OPENCODE_SESSION_ID,
    opencodeUserMessageId: userMessageId,
    inputText: 'quarantine work',
  };
}

describe('quarantine drain', () => {
  it('handles prompt-accepted drain_only without sending normal event batches', async () => {
    const harness = await makeHarness();
    const turnId = 'trn_drainonly1';
    const userMessageId = 'msg_drain_only_user_1';
    const events = [
      makeOpencodeEvent({
        id: 'evt_drain_enqueued',
        type: 'session.inbox.enqueued',
        durableSeq: 8,
        data: {
          inboxID: userMessageId,
          item: { type: 'user', payload: { text: 'work' }, delivery: 'steer' },
        },
      }),
      makeOpencodeEvent({
        id: 'evt_drain_delivered',
        type: 'session.inbox.delivered',
        durableSeq: 9,
        data: { inboxID: userMessageId },
      }),
      makeOpencodeEvent({
        id: 'evt_drain_started',
        type: 'session.execution.started',
        durableSeq: 10,
      }),
      makeOpencodeEvent({
        id: 'evt_drain_succeeded',
        type: 'session.execution.succeeded',
        durableSeq: 11,
      }),
    ];
    harness.controlPlane.promptAcceptedActions.push('drain_only');
    harness.opencode.beforePromptResponse = async ({ server }) => {
      for (const event of events) server.publishEvent(event);
      await waitFor(() => harness.service.getStatus().activeTurn?.lastAgentSeq === 3, {
        description: 'drain_only events spooled',
      });
    };

    const response = await harness.api(
      'POST',
      '/internal/turns',
      turnRequest(turnId, userMessageId),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      ok: true,
      turnId,
      action: 'drain_only',
      reconciliation: {
        turnId,
        status: 'complete',
        reconciledAgentSeq: 3,
        execution: { outcome: 'succeeded', eventId: 'evt_drain_succeeded' },
        opencodeEndCursor: { aggregateID: TEST_OPENCODE_SESSION_ID, seq: 11 },
        watermark: '11',
        activeExecution: false,
        logSynced: true,
        recoveryRequired: false,
      },
    });

    // Normal JournalWriter batch must never be called for drain_only.
    expect(harness.controlPlane.eventBatchRequests).toHaveLength(0);
    expect(harness.controlPlane.acceptedEventBatches).toHaveLength(0);
    expect(harness.controlPlane.promptAcceptedRequests).toHaveLength(1);
    expect(harness.service.getStatus()).toMatchObject({
      activeTurnId: null,
      recoveryRequired: false,
    });

    const turnState = JSON.parse(
      await readFile(harness.paths.turnStatePath(turnId), 'utf8'),
    ) as Record<string, unknown>;
    expect(turnState).toMatchObject({
      status: 'quarantine_complete',
      promptAccepted: false,
      reconciliation: {
        status: 'complete',
        reconciledAgentSeq: 3,
        execution: { outcome: 'succeeded' },
      },
    });
    const sessionState = JSON.parse(
      await readFile(harness.paths.sessionStatePath, 'utf8'),
    ) as Record<string, unknown>;
    expect(sessionState).toMatchObject({
      durableCursor: { aggregateID: TEST_OPENCODE_SESSION_ID, seq: 11 },
      recoveryRequired: false,
    });

    // Repeated reconcile returns the stored result idempotently.
    const reconcile = await harness.api('POST', `/internal/turns/${turnId}/reconcile`, {
      sessionId: TEST_SESSION_ID,
      runtimeGeneration: 1,
    });
    expect(reconcile.status).toBe(200);
    expect(await reconcile.json()).toMatchObject({
      status: 'complete',
      reconciledAgentSeq: 3,
      execution: { outcome: 'succeeded' },
      opencodeEndCursor: { aggregateID: TEST_OPENCODE_SESSION_ID, seq: 11 },
    });
    expect(harness.controlPlane.eventBatchRequests).toHaveLength(0);
  });

  it('aborts an in-flight prompt locally on shutdown prepare without calling OpenCode interrupt and reconciles cursor', async () => {
    const harness = await makeHarness();
    const turnId = 'trn_preparequarantine1';
    const userMessageId = 'msg_prepare_quarantine_1';
    let hookStarted = false;
    harness.opencode.beforePromptResponse = ({ signal }) => {
      hookStarted = true;
      return new Promise<void>((resolve) => {
        if (signal.aborted) {
          resolve();
          return;
        }
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
    };

    const turnPromise = harness.api('POST', '/internal/turns', turnRequest(turnId, userMessageId));
    await waitFor(() => hookStarted && harness.service.getStatus().activeTurnId === turnId, {
      description: 'prompt request in flight',
    });

    const prepare = await harness.api('POST', '/internal/shutdown/prepare', {
      sessionId: TEST_SESSION_ID,
      runtimeGeneration: 1,
    });
    expect(prepare.status).toBe(200);
    const prepared = (await prepare.json()) as {
      ok: boolean;
      status: Record<string, unknown>;
    };
    expect(prepared.status).toMatchObject({
      phase: 'preparing',
      shutdown: { preparing: true },
    });

    const turnResponse = await turnPromise;
    expect(turnResponse.status).toBe(409);
    expect(((await turnResponse.json()) as Record<string, unknown>).code).toBe('RUNTIME_STOPPING');
    expect(
      harness.opencode.requests.some(
        (request) => request.method === 'POST' && request.path.endsWith('/interrupt'),
      ),
    ).toBe(false);
    expect(harness.service.getStatus().activeTurn?.status).toBe('quarantine_pending');

    const blocked = await harness.api(
      'POST',
      '/internal/turns',
      turnRequest('trn_prepareblocked1', 'msg_prepare_blocked_1'),
    );
    expect(blocked.status).toBe(409);
    expect(((await blocked.json()) as Record<string, unknown>).code).toBe('RUNTIME_STOPPING');

    const reconcile = await harness.api('POST', `/internal/turns/${turnId}/reconcile`, {
      sessionId: TEST_SESSION_ID,
      runtimeGeneration: 1,
    });
    expect(reconcile.status).toBe(200);
    expect(await reconcile.json()).toMatchObject({
      turnId,
      status: 'complete',
      reconciledAgentSeq: null,
      execution: { outcome: 'none', eventId: null },
      opencodeEndCursor: { aggregateID: TEST_OPENCODE_SESSION_ID, seq: 0 },
      watermark: '0',
      activeExecution: false,
      logSynced: true,
      recoveryRequired: false,
    });
    expect(
      harness.opencode.requests.some(
        (request) => request.method === 'POST' && request.path.endsWith('/interrupt'),
      ),
    ).toBe(false);
    expect(harness.opencode.inboxBySession.get(TEST_OPENCODE_SESSION_ID)).toEqual([]);
    expect(harness.service.getStatus()).toMatchObject({
      activeTurnId: null,
      recoveryRequired: false,
    });

    const finalize = await harness.api('POST', '/internal/shutdown/finalize', {});
    expect(finalize.status).toBe(200);
    expect(harness.order.lastIndexOf('opencode.stop')).toBeLessThan(
      harness.order.lastIndexOf('agent.finalize'),
    );
  });

  it('marks recovery_required and rejects new prompts when quarantine cannot confirm the cursor', async () => {
    const harness = await makeHarness();
    const turnId = 'trn_reconcileerror1';
    const userMessageId = 'msg_reconcile_error_1';
    const turnResponse = await harness.api(
      'POST',
      '/internal/turns',
      turnRequest(turnId, userMessageId),
    );
    expect(turnResponse.status).toBe(200);
    expect(await turnResponse.json()).toMatchObject({ action: 'continue' });

    // Remove the OpenCode session so durable log read fails.
    harness.opencode.removeSessionForTest(TEST_OPENCODE_SESSION_ID);

    const reconcile = await harness.api('POST', `/internal/turns/${turnId}/reconcile`, {
      sessionId: TEST_SESSION_ID,
      runtimeGeneration: 1,
    });
    expect(reconcile.status).toBe(200);
    expect(await reconcile.json()).toMatchObject({
      turnId,
      status: 'error',
      reconciledAgentSeq: null,
      execution: { outcome: 'none', eventId: null },
      opencodeEndCursor: null,
      watermark: null,
      logSynced: false,
      recoveryRequired: true,
    });
    expect(harness.controlPlane.acceptedEventBatches).toHaveLength(0);
    expect(harness.service.getStatus().recoveryRequired).toBe(true);
    const turnState = JSON.parse(
      await readFile(harness.paths.turnStatePath(turnId), 'utf8'),
    ) as Record<string, unknown>;
    expect(turnState).toMatchObject({
      status: 'quarantine_error',
      failureDetail: 'OPENCODE_NOT_FOUND',
    });
    const sessionState = JSON.parse(
      await readFile(harness.paths.sessionStatePath, 'utf8'),
    ) as Record<string, unknown>;
    expect(sessionState.recoveryRequired).toBe(true);

    const nextTurn = await harness.api(
      'POST',
      '/internal/turns',
      turnRequest('trn_reconcileerrornext', 'msg_reconcile_error_next'),
    );
    expect(nextTurn.status).toBe(409);
    expect(((await nextTurn.json()) as Record<string, unknown>).code).toBe(
      'SESSION_RECOVERY_REQUIRED',
    );
  });

  it('reports active execution error when interrupt does not end the old execution', async () => {
    const harness = await makeHarness();
    const turnId = 'trn_activereconcile1';
    const userMessageId = 'msg_active_reconcile_1';
    harness.opencode.beforePromptResponse = async ({ server }) => {
      server.publishEvent(
        makeOpencodeEvent({
          id: 'evt_active_enqueued',
          type: 'session.inbox.enqueued',
          durableSeq: 8,
          data: {
            inboxID: userMessageId,
            item: { type: 'user', payload: { text: 'work' }, delivery: 'steer' },
          },
        }),
      );
      server.publishEvent(
        makeOpencodeEvent({
          id: 'evt_active_delivered',
          type: 'session.inbox.delivered',
          durableSeq: 9,
          data: { inboxID: userMessageId },
        }),
      );
      server.publishEvent(
        makeOpencodeEvent({
          id: 'evt_active_started',
          type: 'session.execution.started',
          durableSeq: 10,
        }),
      );
      await waitFor(() => harness.service.getStatus().activeTurn?.lastAgentSeq === 2, {
        description: 'active execution spooled',
      });
    };
    harness.opencode.interruptHandler = () => ({ interrupted: true });

    const turnResponse = await harness.api(
      'POST',
      '/internal/turns',
      turnRequest(turnId, userMessageId),
    );
    expect(turnResponse.status).toBe(200);

    const reconcile = await harness.api('POST', `/internal/turns/${turnId}/reconcile`, {
      sessionId: TEST_SESSION_ID,
      runtimeGeneration: 1,
      reason: 'stop_drain',
    });
    expect(reconcile.status).toBe(200);
    expect(await reconcile.json()).toMatchObject({
      turnId,
      status: 'error',
      reconciledAgentSeq: 2,
      execution: { outcome: 'none', eventId: null },
      opencodeEndCursor: { aggregateID: TEST_OPENCODE_SESSION_ID, seq: 10 },
      watermark: '10',
      activeExecution: true,
      logSynced: true,
      recoveryRequired: true,
      reason: 'stop_drain',
      error: { code: 'ACTIVE_EXECUTION_REMAINS' },
    });
    expect(
      harness.opencode.requests.filter(
        (request) => request.method === 'POST' && request.path.endsWith('/interrupt'),
      ),
    ).toHaveLength(1);
    expect(harness.service.getStatus().recoveryRequired).toBe(true);
  });
});
