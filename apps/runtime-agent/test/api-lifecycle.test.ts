import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { serve } from '@hono/node-server';
import { httpAgentReadinessProbe } from '@cloud-opencode/runtime-provider';
import {
  TEST_OPENCODE_SESSION_ID,
  TEST_RUNTIME_ID,
  TEST_RUNTIME_TOKEN,
  TEST_SESSION_ID,
  createHarness,
  startHarness,
  waitFor,
  type AgentHarness,
} from './support/harness.js';

const harnesses: AgentHarness[] = [];

async function makeHarness(
  options: Parameters<typeof startHarness>[0] = {},
  start = true,
): Promise<AgentHarness> {
  const harness = await createHarness(options);
  harnesses.push(harness);
  if (start) {
    await harness.service.start();
  }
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

const turnBody = {
  sessionId: TEST_SESSION_ID,
  runtimeGeneration: 1,
  turnId: 'trn_lifecycle1',
  opencodeSessionId: TEST_OPENCODE_SESSION_ID,
  opencodeUserMessageId: 'msg_lifecycle_user_1',
  inputText: 'hello',
};

describe('scoped Runtime commands', () => {
  function scopedConfig() {
    return {
      scopedTurn: {
        turnId: turnBody.turnId,
        deadlineAt: '2026-12-19T00:00:30.000Z',
        dbDirty: false,
      },
    };
  }

  it('accepts only the reserved Turn and does not emit heartbeat or idle callbacks', async () => {
    const harness = await makeHarness({ config: scopedConfig() });
    expect(await harness.service.getStatus().turnId).toBe(turnBody.turnId);
    const wrong = await harness.api('POST', '/internal/turns', {
      ...turnBody,
      turnId: 'trn_other',
    });
    expect(wrong.status).toBe(404);
    const accepted = await harness.api('POST', '/internal/turns', turnBody);
    expect(accepted.status).toBe(200);
    const duplicate = await harness.api('POST', '/internal/turns', turnBody);
    expect(await duplicate.json()).toMatchObject({ duplicate: true });
    expect(harness.controlPlane.promptAcceptedRequests).toHaveLength(1);
    await harness.service.tickHeartbeat();
    expect(harness.controlPlane.heartbeats).toHaveLength(0);
    expect(harness.controlPlane.idleRequests).toHaveLength(0);
  });

  it.each(['interrupt', 'prepare', 'deadline'] as const)(
    'prevents prompt send when %s wins during model preparation',
    async (first) => {
      const harness = await makeHarness({
        config: {
          ...scopedConfig(),
          modelCatalogWaitMs: 1,
          opencodeDefaultModel: 'opencode-go/glm-5',
        },
      });
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      vi.spyOn(harness.adapter, 'listModels').mockImplementation(async () => {
        entered.resolve();
        await release.promise;
        return [];
      });
      const prompt = vi.spyOn(harness.adapter, 'prompt');
      const request = harness.api('POST', '/internal/turns', turnBody);
      try {
        await Promise.race([
          entered.promise,
          request.then(async (response) => {
            throw new Error(
              `Model preparation was skipped: ${response.status} ${await response.text()}`,
            );
          }),
        ]);
        if (first === 'interrupt') {
          const response = await harness.api(
            'POST',
            `/internal/turns/${turnBody.turnId}/interrupt`,
            {},
          );
          expect(await response.json()).toMatchObject({ runtimeGeneration: 1, promptSent: false });
        } else if (first === 'prepare') {
          await harness.service.prepareShutdown();
        } else {
          harness.clock.advance(30_000);
        }
      } finally {
        release.resolve();
      }
      expect((await request).status).toBe(409);
      expect(prompt).not.toHaveBeenCalled();
      expect(harness.controlPlane.promptAcceptedRequests).toHaveLength(0);
    },
  );

  it('interrupts a timed-out Turn once and retries the timeout callback after a connection failure', async () => {
    const harness = await makeHarness({ config: scopedConfig() });
    const accepted = await harness.api('POST', '/internal/turns', turnBody);
    expect(accepted.status).toBe(200);
    const interrupt = vi
      .spyOn(harness.adapter, 'interrupt')
      .mockResolvedValue({ interrupted: true });
    const cp = harness.service.deps.controlPlane;
    const timeout = cp.timeout.bind(cp);
    vi.spyOn(cp, 'timeout')
      .mockRejectedValueOnce(new Error('Connection lost'))
      .mockImplementation(timeout);
    const duplicate = await harness.api('POST', '/internal/turns', {
      ...turnBody,
      deadlineAt: harness.clock.now().toISOString(),
    });
    expect(await duplicate.json()).toMatchObject({ duplicate: true });
    await waitFor(() => harness.controlPlane.timeoutRequests.length === 1, {
      description: 'timeout callback retried',
      timeoutMs: 3_000,
    });
    expect(interrupt).toHaveBeenCalledTimes(1);
    expect(cp.timeout).toHaveBeenCalledTimes(2);
    expect(harness.controlPlane.timeoutRequests[0]).toEqual({
      turnId: turnBody.turnId,
      body: { sessionId: TEST_SESSION_ID, runtimeGeneration: 1 },
    });
  });

  it('lets interrupt proceed while a sent prompt awaits its response', async () => {
    const harness = await makeHarness({ config: scopedConfig() });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const originalPrompt = harness.adapter.prompt.bind(harness.adapter);
    const prompt = vi.spyOn(harness.adapter, 'prompt').mockImplementation(async (...args) => {
      const result = await originalPrompt(...args);
      entered.resolve();
      await release.promise;
      return result;
    });
    const interrupt = vi
      .spyOn(harness.adapter, 'interrupt')
      .mockResolvedValue({ interrupted: true });
    const request = harness.api('POST', '/internal/turns', turnBody);
    try {
      await entered.promise;
      const results = await Promise.all([
        harness.api('POST', `/internal/turns/${turnBody.turnId}/interrupt`, {}),
        harness.api('POST', `/internal/turns/${turnBody.turnId}/interrupt`, {}),
      ]);
      for (const result of results) {
        expect(await result.json()).toMatchObject({ interrupted: true });
      }
      expect(interrupt).toHaveBeenCalledTimes(1);
    } finally {
      release.resolve();
      await request;
    }
    expect(prompt).toHaveBeenCalledTimes(1);
  });
});

describe('runtime token auth and status', () => {
  it('requires the runtime bearer token on every internal endpoint and hides secrets', async () => {
    const harness = await makeHarness();
    const endpoints: Array<{ method: string; path: string; body?: unknown }> = [
      { method: 'GET', path: '/internal/health' },
      { method: 'GET', path: '/internal/status' },
      { method: 'POST', path: '/internal/turns', body: turnBody },
      { method: 'POST', path: '/internal/turns/trn_x/interrupt', body: {} },
      { method: 'GET', path: '/internal/turns/trn_x/events' },
      { method: 'POST', path: '/internal/turns/trn_x/reconcile', body: {} },
      { method: 'POST', path: '/internal/shutdown/prepare', body: {} },
      { method: 'POST', path: '/internal/shutdown/finalize', body: {} },
    ];

    for (const endpoint of endpoints) {
      for (const authorization of [
        undefined,
        'Bearer wrong-token',
        `Bearer ${'runtime-token-test-secreX'}`,
      ] as const) {
        const response = await harness.app.request(endpoint.path, {
          method: endpoint.method,
          headers: {
            ...(endpoint.body === undefined ? {} : { 'content-type': 'application/json' }),
            ...(authorization === undefined ? {} : { authorization }),
          },
          ...(endpoint.body === undefined ? {} : { body: JSON.stringify(endpoint.body) }),
        });
        expect(response.status, `${endpoint.method} ${endpoint.path}`).toBe(401);
        expect(response.headers.get('content-type')).toContain('application/problem+json');
        const problem = (await response.json()) as Record<string, unknown>;
        expect(problem.code).toBe('RUNTIME_UNAUTHORIZED');
        expect(problem.status).toBe(401);
        expect(typeof problem.requestId).toBe('string');
        expect(JSON.stringify(problem)).not.toContain(TEST_RUNTIME_TOKEN);
      }
    }

    const health = await harness.api('GET', '/internal/health');
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ status: 'ok' });

    const statusResponse = await harness.api('GET', '/internal/status');
    expect(statusResponse.status).toBe(200);
    const status = (await statusResponse.json()) as Record<string, unknown>;
    expect(status).toMatchObject({
      status: 'ready',
      phase: 'running',
      ready: true,
      opencodeReady: true,
      sessionId: TEST_SESSION_ID,
      runtimeId: TEST_RUNTIME_ID,
      runtimeGeneration: 1,
      activeTurnId: null,
      recoveryRequired: false,
      cloneState: 'ready',
    });
    expect(status.opencode).toMatchObject({ ready: true, version: '2.6.7' });
    const rawStatus = JSON.stringify(status);
    expect(rawStatus).not.toContain(TEST_RUNTIME_TOKEN);
    expect(rawStatus).not.toContain(harness.opencode.password);
    expect(rawStatus).not.toContain('RUNTIME_TOKEN');
  });
});

describe('heartbeat and idle callback', () => {
  it('sends heartbeat with spool state and fires idle only after idle timeout', async () => {
    const harness = await makeHarness({ config: { idleTimeoutMs: 1_000 } });
    expect(harness.controlPlane.readyRequests).toHaveLength(1);
    expect(harness.controlPlane.readyRequests[0]).toMatchObject({
      sessionId: TEST_SESSION_ID,
      runtimeGeneration: 1,
      opencodeVersion: '2.6.7',
    });

    await harness.service.tickHeartbeat();
    expect(harness.controlPlane.heartbeats.at(-1)).toMatchObject({
      sessionId: TEST_SESSION_ID,
      runtimeGeneration: 1,
      activeTurnId: null,
      idle: false,
      spool: { lastAgentSeq: 0, pendingEvents: 0 },
    });
    expect(harness.controlPlane.idleRequests).toHaveLength(0);

    harness.clock.advance(1_001);
    await harness.service.tickHeartbeat();
    expect(harness.controlPlane.heartbeats.at(-1)).toMatchObject({ idle: true });
    expect(harness.controlPlane.idleRequests).toHaveLength(1);
    expect(harness.controlPlane.idleRequests[0]).toMatchObject({
      sessionId: TEST_SESSION_ID,
      runtimeGeneration: 1,
    });

    // Edge-triggered: repeated heartbeats while still idle do not spam /idle.
    await harness.service.tickHeartbeat();
    expect(harness.controlPlane.heartbeats.at(-1)).toMatchObject({ idle: true });
    expect(harness.controlPlane.idleRequests).toHaveLength(1);
  });
});

describe('HTTP server and provider readiness probe', () => {
  it('serves the Hono internal API over Node HTTP and passes the provider readiness probe', async () => {
    const harness = await makeHarness();
    const server = serve({
      fetch: harness.app.fetch,
      hostname: '127.0.0.1',
      port: 0,
    });
    await new Promise<void>((resolve) => {
      if (server.listening) {
        resolve();
      } else {
        server.once('listening', () => resolve());
      }
    });
    try {
      const address = server.address() as AddressInfo;
      const endpoint = `http://127.0.0.1:${address.port}`;
      await expect(httpAgentReadinessProbe.isReady(endpoint, TEST_RUNTIME_TOKEN)).resolves.toBe(
        true,
      );
      await expect(httpAgentReadinessProbe.isReady(endpoint, 'wrong-runtime-token')).resolves.toBe(
        false,
      );
      const response = await fetch(`${endpoint}/internal/health`, {
        headers: { authorization: `Bearer ${TEST_RUNTIME_TOKEN}` },
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: 'ok' });
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  });
});

describe('OpenCode process monitoring', () => {
  it('reports OpenCode readiness false and stores safe failure reason on unexpected exit', async () => {
    const harness = await makeHarness();
    expect(harness.service.getStatus().opencodeReady).toBe(true);
    harness.process.exitListener?.({ reason: 'opencode_process_exited:1:null' });
    expect(harness.service.getStatus()).toMatchObject({
      opencodeReady: false,
      ready: false,
      opencodeFailure: 'opencode_process_exited:1:null',
    });
    const statusResponse = await harness.api('GET', '/internal/status');
    expect(statusResponse.status).toBe(200);
    const status = (await statusResponse.json()) as Record<string, unknown>;
    expect(status).toMatchObject({ opencodeReady: false });
    expect(JSON.stringify(status)).not.toContain(TEST_RUNTIME_TOKEN);
  });
});

describe('two-phase shutdown', () => {
  it('prepare rejects new turns while keeping subscriptions, finalize stops subscription then opencode then agent', async () => {
    const harness = await makeHarness();
    await waitFor(() => harness.opencode.setEventStreamsCount() === 1, {
      description: 'event subscription connected',
    });

    const prepare = await harness.api('POST', '/internal/shutdown/prepare', {});
    expect(prepare.status).toBe(200);
    const prepared = (await prepare.json()) as {
      ok: boolean;
      status: Record<string, unknown>;
    };
    expect(prepared.ok).toBe(true);
    expect(prepared.status).toMatchObject({
      phase: 'preparing',
      shutdown: { state: 'preparing', preparing: true, finalizing: false },
    });
    expect(harness.process.isRunning()).toBe(true);
    expect(harness.opencode.setEventStreamsCount()).toBe(1);
    expect(harness.service.getStatus().opencodeReady).toBe(true);

    const rejected = await harness.api('POST', '/internal/turns', turnBody);
    expect(rejected.status).toBe(409);
    const problem = (await rejected.json()) as Record<string, unknown>;
    expect(problem.code).toBe('RUNTIME_STOPPING');

    const prepareAgain = await harness.api('POST', '/internal/shutdown/prepare', {});
    expect(prepareAgain.status).toBe(200);

    harness.process.onStop = () => {
      harness.order.push('opencode.stop');
    };
    const finalize = await harness.api('POST', '/internal/shutdown/finalize', {});
    expect(finalize.status).toBe(200);
    expect(await finalize.json()).toEqual({ ok: true });
    expect(harness.process.stoppedCount).toBe(1);
    const stopIndex = harness.order.lastIndexOf('opencode.stop');
    const finalizeIndex = harness.order.lastIndexOf('agent.finalize');
    expect(stopIndex).toBeGreaterThan(-1);
    expect(finalizeIndex).toBeGreaterThan(stopIndex);
    expect(harness.service.getStatus()).toMatchObject({
      phase: 'stopped',
      opencodeReady: false,
      shutdown: { state: 'stopped', finalizing: false },
    });
    await waitFor(() => harness.opencode.setEventStreamsCount() === 0, {
      description: 'event subscription closed',
    });

    const finalizeAgain = await harness.api('POST', '/internal/shutdown/finalize', {});
    expect(finalizeAgain.status).toBe(200);
    expect(harness.process.stoppedCount).toBe(1);
  });
});
