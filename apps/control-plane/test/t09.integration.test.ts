import { describe, expect, it } from 'vitest';
import type { Hono } from 'hono';
import {
  ProblemSchema,
  PromptAcceptedRequestSchema,
  RuntimeStartingDataSchema,
  scopedSandboxName,
  ScopedSessionSchema,
  SessionResponseSchema,
  TurnListSchema,
  TurnSchema,
  type Turn,
} from '@cloud-opencode/contracts';
import {
  getTurnById,
  SessionRepository,
  TurnRepository,
  reserveTurnRuntime,
  withAppOwnerScope,
} from '@cloud-opencode/db';
import { createApp, type AppEnv } from '../src/http/app.js';
import { deriveRuntimeToken } from '../src/config.js';
import { createT09RouteExtensions, createT09Services, type T09Options } from '../src/t09/routes.js';
import { DEFAULT_RELAY_KEEP_ALIVE_MS } from '../src/t09/sse-relay.js';
import { FakeRealtimeService, FakeRuntimeAgentServer, createSseReader } from './t09-support.js';
import { createHarness, hasDatabase, makeTestConfig, type TestHarness } from './helpers.js';
import { TurnFinishHandler } from '../src/t10/handlers/turn-finish.js';
import { TurnDispatchHandler } from '../src/t09/turn-dispatch.js';
import { OperationWorker, WorkerRetryError } from '../src/workers/operation-worker.js';
import { assertOwnerRuntimeQuotaInTransaction } from '../src/services/quota.js';

const describeIntegration = hasDatabase ? describe : describe.skip;

interface ApiResult<T = unknown> {
  status: number;
  headers: Headers;
  body: T;
  text: string;
}

function buildRequest(
  method: string,
  path: string,
  options: {
    token?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
): Request {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  let body: string | undefined;
  if (options.body !== undefined) {
    headers['content-type'] = headers['content-type'] ?? 'application/json';
    body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
  }
  return new Request(`https://api.test${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body }),
  });
}

async function api<T = unknown>(
  app: Hono<AppEnv>,
  method: string,
  path: string,
  options: {
    token?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
): Promise<ApiResult<T>> {
  const response = await app.request(buildRequest(method, path, options));
  const text = await response.text();
  let parsed: unknown = undefined;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      parsed = undefined;
    }
  }
  return { status: response.status, headers: response.headers, body: parsed as T, text };
}

interface T09Context {
  readonly harness: TestHarness;
  readonly app: Hono<AppEnv>;
  readonly realtime: FakeRealtimeService;
  readonly fakeAgent: FakeRuntimeAgentServer;
  readonly services: ReturnType<typeof createT09Services>;
  readonly drainQueue: () => Promise<void>;
  readonly createReadySession: (options?: {
    title?: string;
    source?: { type: 'git'; url: string; ref?: string };
  }) => Promise<string>;
}

async function withT09<T>(
  harnessOptions: Parameters<typeof createHarness>[0],
  t09Options: T09Options,
  fn: (ctx: T09Context) => Promise<T>,
): Promise<T> {
  const realtime = new FakeRealtimeService();
  const fakeAgent = new FakeRuntimeAgentServer();
  await fakeAgent.start();
  const harness = await createHarness({ ...harnessOptions, realtime });
  const originalEnsureRunning = harness.providers.runtimes.ensureRunning.bind(
    harness.providers.runtimes,
  );
  harness.providers.runtimes.ensureRunning = async (input) => {
    const handle = await originalEnsureRunning(input);
    return { ...handle, endpoint: fakeAgent.baseUrl };
  };
  const services = createT09Services(harness.container, {
    realtime,
    logger: harness.container.logger,
    ...(t09Options.fetch ? { fetch: t09Options.fetch } : {}),
    ...(t09Options.relayTiming ? { relayTiming: t09Options.relayTiming } : {}),
    ...(t09Options.reconcileTimeoutMs !== undefined
      ? { reconcileTimeoutMs: t09Options.reconcileTimeoutMs }
      : {}),
  });
  const app = createApp(
    harness.container,
    createT09RouteExtensions(harness.container, {
      ...t09Options,
      realtime,
    }),
  );
  let queueIndex = 0;
  const drainQueue = async (): Promise<void> => {
    while (queueIndex < harness.queue.accepted.length) {
      const message = harness.queue.accepted[queueIndex];
      queueIndex += 1;
      if (!message) continue;
      await harness.container.worker.handleMessage(message.payload);
    }
  };
  fakeAgent.onTurnCommand = async (body, request) => {
    const runtimeRows = await harness.adminSql`
      select id from control.runtimes
      where session_id = ${String(body.sessionId)}
        and generation = ${Number(body.runtimeGeneration)}
      limit 1
    `;
    const runtimeId = fakeAgent.runtimeId || String(runtimeRows[0]?.id ?? '');
    const token = /^Bearer\s+(\S+)$/i.exec(request.headers.authorization ?? '')?.[1] ?? '';
    const result = await services.internal.promptAccepted(
      runtimeId,
      String(body.turnId),
      PromptAcceptedRequestSchema.parse({
        sessionId: body.sessionId as never,
        runtimeGeneration: body.runtimeGeneration,
        ...(typeof body.operationId === 'string' ? { operationId: body.operationId } : {}),
        opencodeSessionId: body.opencodeSessionId,
        opencodeUserMessageId: body.opencodeUserMessageId,
      }),
      token,
    );
    return {
      status: 200,
      body: { ok: true, turnId: body.turnId, action: result.action },
    };
  };
  const createReadySession = async (
    options: {
      title?: string;
      source?: { type: 'git'; url: string; ref?: string };
    } = {},
  ): Promise<string> => {
    const created = await api(app, 'POST', '/v1/sessions', {
      token: harness.tokens.own_a,
      body: {
        title: options.title ?? 'T09 Session',
        ...(options.source ? { source: options.source } : {}),
      },
    });
    expect(created.status).toBe(201);
    const session = SessionResponseSchema.parse(created.body);
    const provision = harness.queue.accepted.find(
      (message) => message.payload.sessionId === session.id,
    );
    if (!provision) throw new Error('Missing Drive provision operation');
    await harness.container.worker.handleMessage(provision.payload);
    return session.id;
  };

  try {
    return await fn({
      harness,
      app,
      realtime,
      fakeAgent,
      services,
      drainQueue,
      createReadySession,
    });
  } finally {
    await fakeAgent.close();
    await harness.close();
  }
}

async function acceptMessage(
  ctx: T09Context,
  sessionId: string,
  text: string,
  options: { idempotencyKey?: string; headers?: Record<string, string>; token?: string } = {},
): Promise<ApiResult<Turn>> {
  return api<Turn>(ctx.app, 'POST', `/v1/sessions/${sessionId}/messages`, {
    token: options.token ?? ctx.harness.tokens.own_a,
    body: { text },
    headers: {
      ...(options.idempotencyKey ? { 'idempotency-key': options.idempotencyKey } : {}),
      ...(options.headers ?? {}),
    },
  });
}

describeIntegration('T09 Turn execution / Event Ingest / SSE Relay', () => {
  it('completes two scoped Turns on distinct Sandboxes and the same Drive', async () => {
    await withT09(
      {
        configOverrides: {
          sandboxTimeoutMs: 30_000,
          turnTimeoutMs: 25_000,
          workerRetryDelayMs: 0,
        },
      },
      {},
      async ({ app, harness, createReadySession, realtime }) => {
        const token = harness.tokens.own_a;
        const sessionId = await createReadySession({ title: 'Turn-scoped rehearsal' });
        const url = `/v1/sessions/${sessionId}`;
        const sandboxSessions: string[] = [];
        for (const generation of [1, 2]) {
          const sent = await api(app, 'POST', `${url}/messages`, {
            token,
            body: { text: `Turn ${generation}` },
          });
          expect(sent.status).toBe(202);
          const turn = TurnSchema.parse(sent.body);
          const [registered] = await harness.adminSql`select id from control.operations
          where turn_id = ${turn.id} and type = 'turn.dispatch'`;
          if (typeof registered?.id !== 'string') throw new Error('Missing dispatch operation');
          const fetchAgent: typeof fetch = async (address, init) => {
            const path = String(address);
            if (path.endsWith('/status'))
              return Response.json({
                ready: true,
                opencodeReady: true,
                turnId: turn.id,
                runtimeGeneration: generation,
                recoveryRequired: false,
                opencode: { version: harness.config.opencodeVersion },
              });
            if (path.endsWith('/prepare')) return Response.json({ ok: true });
            if (path.endsWith('/finalize'))
              return Response.json({
                ok: true,
                turnId: turn.id,
                runtimeGeneration: generation,
                processExited: true,
                forced: false,
                dbChecked: true,
                spoolSynced: true,
                lastAgentSeq: 0,
              });
            if (!path.endsWith('/internal/turns') || typeof init?.body !== 'string') {
              throw new Error('Unexpected agent route');
            }
            const command = JSON.parse(init.body) as {
              opencodeSessionId: string;
              opencodeUserMessageId: string;
              startCursor: { seq: number } | null;
            };
            expect(command.startCursor?.seq ?? null).toBe(generation === 1 ? null : 1);
            const [runtime] =
              await harness.adminSql`select id, sandbox_session_id from control.runtimes
            where session_id = ${sessionId} and generation = ${generation}`;
            if (
              !runtime ||
              typeof runtime.id !== 'string' ||
              typeof runtime.sandbox_session_id !== 'string'
            ) {
              throw new Error('Missing observed Sandbox');
            }
            sandboxSessions.push(runtime.sandbox_session_id);
            const runtimeToken = deriveRuntimeToken(
              harness.config.runtimeTokenSecret,
              sessionId,
              generation,
            );
            const base = `/internal/v1/runtimes/${runtime.id}`;
            const accepted = await api(app, 'POST', `${base}/turns/${turn.id}/prompt-accepted`, {
              token: runtimeToken,
              body: {
                sessionId,
                runtimeGeneration: generation,
                opencodeSessionId: command.opencodeSessionId,
                opencodeUserMessageId: command.opencodeUserMessageId,
              },
            });
            expect(accepted.status).toBe(200);
            const batch = await api(app, 'POST', `${base}/events:batch`, {
              token: runtimeToken,
              body: {
                sessionId,
                runtimeGeneration: generation,
                turnId: turn.id,
                firstAgentSeq: 0,
                lastAgentSeq: 0,
                events: [
                  {
                    agentSeq: 0,
                    eventId: `evt_scopedrehearsal${generation}`,
                    rawEvent: {
                      id: `oc_rehearsal${generation}`,
                      type: 'session.execution.succeeded',
                      created: Date.now(),
                      data: {},
                    },
                  },
                ],
                terminalCursor: {
                  opencodeEndCursor: { aggregateID: command.opencodeSessionId, seq: generation },
                },
              },
            });
            expect(batch.status).toBe(200);
            return Response.json({ ok: true, turnId: turn.id });
          };
          const providerOptions = {
            config: harness.config,
            runtimes: harness.providers.runtimes,
            volumes: harness.providers.volumes,
            fetch: fetchAgent,
          };
          const worker = new OperationWorker({
            db: harness.db,
            workerId: 'scoped-rehearsal',
            retryDelayMs: 0,
            handlers: [
              new TurnDispatchHandler(providerOptions),
              new TurnFinishHandler({ ...providerOptions, realtime }),
            ],
          });
          async function execute(operationId: string) {
            for (let delivery = 0; delivery < 12; delivery += 1) {
              try {
                const result = await worker.handleMessage({ operationId });
                expect(result.outcome).toBe('succeeded');
                return;
              } catch (error) {
                if (!(error instanceof WorkerRetryError)) throw error;
              }
            }
            throw new Error('Operation did not settle in rehearsal');
          }
          await execute(registered.id);
          expect(await getTurnById(harness.db, 'own_a', turn.id)).toMatchObject({
            status: 'running',
            resultStatus: 'completed',
          });
          const tooSoon = await api(app, 'POST', `${url}/messages`, {
            token,
            body: { text: 'Too soon' },
          });
          expect(ProblemSchema.parse(tooSoon.body).code).toBe('RUNTIME_STOPPING');
          const [finish] = await harness.adminSql`select id from control.operations
          where turn_id = ${turn.id} and type = 'turn.finish'`;
          if (typeof finish?.id !== 'string') throw new Error('Missing finish operation');
          await execute(finish.id);
          const complete = await getTurnById(harness.db, 'own_a', turn.id);
          expect(complete).toMatchObject({
            status: 'completed',
            opencodeEndCursor: { seq: generation },
          });
          const journal = await harness.adminSql`
            select type, payload from control.turn_events
            where turn_id = ${turn.id} and type = 'runtime.starting'
            order by seq
          `;
          expect(journal.map((row) => RuntimeStartingDataSchema.parse(row.payload))).toEqual([
            { step: 'volume_attach', generation },
            { step: 'sandbox_boot', generation },
            { step: 'agent_start', generation },
            { step: 'opencode_start', generation },
          ]);
          const eventsResponse = await app.request(
            buildRequest('GET', `${url}/turns/${turn.id}/events`, { token }),
          );
          expect(eventsResponse.status).toBe(200);
          const eventsReader = createSseReader(eventsResponse);
          const streamed = await eventsReader.readAll();
          expect(streamed.events.map(({ id }) => Number(id))).toEqual(
            streamed.events.map((_, seq) => seq),
          );
          expect(streamed.events.filter(({ event }) => event === 'turn.completed')).toHaveLength(1);
          expect(streamed.events.at(-1)?.event).toBe('turn.completed');
          await eventsReader.cancel();
          const replay = await app.request(
            buildRequest('GET', `${url}/turns/${turn.id}/events`, {
              token,
              headers: { 'Last-Event-ID': String(streamed.events.length - 2) },
            }),
          );
          const replayReader = createSseReader(replay);
          expect((await replayReader.readAll()).events).toEqual(streamed.events.slice(-1));
          await replayReader.cancel();
        }
        expect(new Set(sandboxSessions).size).toBe(2);
        expect(
          harness.providers.state.calls.filter(
            (call) => call.provider === 'volume' && call.method === 'create',
          ),
        ).toHaveLength(1);
        expect(
          ScopedSessionSchema.parse((await api(app, 'GET', url, { token })).body),
        ).toMatchObject({
          phase: 'stopped',
          activeTurnId: null,
        });
      },
    );
  }, 15_000);

  it('accepts a scoped message only after Drive provisioning and omits legacy runtime state', async () => {
    await withT09(
      {
        configOverrides: { sandboxTimeoutMs: 30_000, turnTimeoutMs: 25_000 },
      },
      {},
      async ({ app, harness, drainQueue }) => {
        const token = harness.tokens.own_a;
        const created = await api(app, 'POST', '/v1/sessions', {
          token,
          body: { title: 'Scoped API' },
        });
        expect(created.status).toBe(201);
        const session = ScopedSessionSchema.parse(created.body);
        expect(session.phase).toBe('provisioning');
        const url = `/v1/sessions/${session.id}`;
        const early = await api(app, 'POST', `${url}/messages`, { token, body: { text: 'one' } });
        expect(early.status).toBe(409);
        await drainQueue();
        const gone = await api(app, 'POST', `${url}/runtime/start`, { token, body: {} });
        expect(gone.status).toBe(410);
        expect(ProblemSchema.parse(gone.body).code).toBe('RUNTIME_API_GONE');
        const first = await api(app, 'POST', `${url}/messages`, {
          token,
          body: { text: 'one' },
          headers: { 'idempotency-key': 'scoped-1' },
        });
        expect(first.status).toBe(202);
        const second = await api(app, 'POST', `${url}/messages`, { token, body: { text: 'two' } });
        expect(second.status).toBe(409);
        const current = await api(app, 'GET', url, { token });
        expect(ScopedSessionSchema.parse(current.body)).toMatchObject({ phase: 'starting' });
        const [turn] =
          await harness.adminSql`select execution_mode, runtime_id from control.turns where session_id = ${session.id}`;
        expect(turn).toEqual({ execution_mode: 'scoped', runtime_id: null });
      },
    );
  });

  it('reuses a scoped Sandbox through lost create, bootstrap, resume and stop responses', async () => {
    const harness = await createHarness({
      configOverrides: {
        sandboxTimeoutMs: 30_000,
        turnTimeoutMs: 25_000,
        workerRetryDelayMs: 0,
      },
    });
    try {
      const ownerId = 'own_a';
      const created = await new SessionRepository(harness.db).create({ ownerId });
      await harness.adminSql`update control.volumes set state = 'ready', provider_ref = 'scoped-drive'
        where id = ${created.volume.id}`;
      const volumeProvider = harness.providers.volumes;
      await volumeProvider.create({
        sessionId: created.session.id as never,
        name: 'scoped-drive',
        region: 'hnd1',
      });
      const accepted = await new TurnRepository(harness.db).accept({
        ownerId,
        sessionId: created.session.id,
        text: 'scoped dispatch',
        scoped: { deadlineAt: (now) => new Date(now.getTime() + 25_000) },
      });
      let prompts = 0;
      let agentTurnId = accepted.turn.id;
      let agentGeneration = 1;
      const fakeFetch: typeof fetch = async (url) => {
        if (String(url).endsWith('/interrupt'))
          return Response.json({
            ok: true,
            turnId: agentTurnId,
            runtimeGeneration: agentGeneration,
            promptSent: false,
          });
        if (String(url).endsWith('/prepare')) return Response.json({ ok: true });
        if (String(url).endsWith('/finalize'))
          return Response.json({
            ok: true,
            turnId: agentTurnId,
            runtimeGeneration: agentGeneration,
            processExited: true,
            forced: false,
            dbChecked: true,
            spoolSynced: true,
            lastAgentSeq: -1,
          });
        if (String(url).endsWith('/status'))
          return Response.json({
            turnId: agentTurnId,
            runtimeGeneration: agentGeneration,
            ready: true,
            recoveryRequired: false,
            opencode: { version: harness.config.opencodeVersion },
          });
        prompts += 1;
        throw new Error('Prompt response lost');
      };
      harness.providers.state.failNextCreateResponse = true;
      harness.providers.state.failNextBootstrapResponse = true;
      const worker = new OperationWorker({
        db: harness.db,
        workerId: 'scoped-test',
        retryDelayMs: 0,
        handlers: [
          new TurnDispatchHandler({
            config: harness.config,
            runtimes: harness.providers.runtimes,
            volumes: volumeProvider,
            fetch: fakeFetch,
          }),
        ],
      });
      for (let attempt = 0; attempt < 8; attempt += 1) {
        await expect(
          worker.handleMessage({ operationId: accepted.operation.id }),
        ).rejects.toBeInstanceOf(WorkerRetryError);
      }
      expect(prompts).toBe(1);
      expect(
        harness.providers.state.calls.filter(
          (call) => call.provider === 'runtime' && call.method === 'create',
        ),
      ).toHaveLength(1);
      expect(
        harness.providers.state.calls.filter(
          (call) => call.provider === 'runtime' && call.method === 'bootstrap',
        ),
      ).toHaveLength(1);
      const abort = await new TurnRepository(harness.db).abort({
        ownerId,
        sessionId: created.session.id,
        requestedTurnId: accepted.turn.id,
      });
      expect(abort.status).toBe('aborting');
      const operationId = abort.operations[0]?.operation.id;
      if (!operationId) throw new Error('Missing finish operation');
      const finish = new OperationWorker({
        db: harness.db,
        workerId: 'scoped-finish-test',
        retryDelayMs: 0,
        handlers: [
          new TurnFinishHandler({
            config: harness.config,
            runtimes: harness.providers.runtimes,
            volumes: volumeProvider,
            realtime: new FakeRealtimeService(),
            fetch: fakeFetch,
          }),
        ],
      });
      harness.providers.state.stopBehavior = 'remain_stopping';
      for (let attempt = 0; attempt < 6; attempt += 1) {
        await expect(finish.handleMessage({ operationId })).rejects.toBeInstanceOf(
          WorkerRetryError,
        );
      }
      expect(await getTurnById(harness.db, ownerId, accepted.turn.id)).toMatchObject({
        status: 'aborting',
      });
      expect(harness.providers.state.getDrive('scoped-drive')?.currentSessionId).not.toBeNull();
      harness.providers.state.stopBehavior = 'stop';
      await expect(finish.handleMessage({ operationId })).resolves.toMatchObject({
        outcome: 'succeeded',
      });
      expect(await getTurnById(harness.db, ownerId, accepted.turn.id)).toMatchObject({
        status: 'aborted',
      });
      expect(harness.providers.state.getDrive('scoped-drive')?.currentSessionId).toBeNull();

      const state = harness.providers.state;
      const sandboxName = scopedSandboxName(created.session.id);
      const sandbox = state.sandboxes.get(sandboxName);
      if (!sandbox) throw new Error('Missing retained Sandbox');
      const firstSessionId = sandbox.sessionId;
      const firstTags = { ...sandbox.tags };
      const firstSnapshot = sandbox.currentSnapshotId;
      expect(state.snapshots.get(sandboxName)).toContainEqual(
        expect.objectContaining({
          id: firstSnapshot,
          sourceSessionId: firstSessionId,
          status: 'created',
        }),
      );
      const acceptNext = (text: string) =>
        new TurnRepository(harness.db).accept({
          ownerId,
          sessionId: created.session.id,
          text,
          scoped: { deadlineAt: (now) => new Date(now.getTime() + 25_000) },
        });
      const abortCurrent = async (turnId: string) => {
        const result = await new TurnRepository(harness.db).abort({
          ownerId,
          sessionId: created.session.id,
          requestedTurnId: turnId,
        });
        const operationId = result.operations[0]?.operation.id;
        if (!operationId) throw new Error('Missing finish operation');
        return { operationId };
      };
      const next = await acceptNext('resume the same Sandbox');
      agentTurnId = next.turn.id;
      agentGeneration = 2;
      state.failNextResumeResponse = true;
      const dispatchNext = () => worker.handleMessage({ operationId: next.operation.id });
      await expect(dispatchNext()).rejects.toBeInstanceOf(WorkerRetryError);
      await expect(dispatchNext()).rejects.toBeInstanceOf(WorkerRetryError);
      expect(sandbox.sessionId).not.toBe(firstSessionId);
      sandbox.tags = firstTags;
      const secondSessionId = sandbox.sessionId;
      for (let attempt = 0; attempt < 7; attempt += 1) {
        await expect(dispatchNext()).rejects.toBeInstanceOf(WorkerRetryError);
      }
      expect(prompts).toBe(2);
      expect(sandbox.tags.generation).toBe('2');
      expect(sandbox.agentStarts.map(({ generation }) => generation)).toEqual([1, 2]);
      expect(state.calls.filter(({ method }) => method === 'resume')).toHaveLength(1);
      expect(
        state.calls.filter(({ provider, method }) => provider === 'runtime' && method === 'create'),
      ).toHaveLength(1);
      const nextFinish = await abortCurrent(next.turn.id);
      state.failNextStopResponse = true;
      await expect(finish.handleMessage(nextFinish)).rejects.toBeInstanceOf(WorkerRetryError);
      await expect(finish.handleMessage(nextFinish)).rejects.toBeInstanceOf(WorkerRetryError);
      expect(sandbox.status).toBe('stopped');
      await expect(finish.handleMessage(nextFinish)).resolves.toMatchObject({
        outcome: 'succeeded',
      });
      expect(state.snapshots.get(sandboxName)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: firstSnapshot, status: 'deleted' }),
          expect.objectContaining({
            id: sandbox.currentSnapshotId,
            sourceSessionId: secondSessionId,
            status: 'created',
          }),
        ]),
      );

      const currentSnapshot = state.snapshots
        .get(sandboxName)
        ?.find(({ id }) => id === sandbox.currentSnapshotId);
      if (!currentSnapshot) throw new Error('Missing current snapshot');
      state.expireSnapshotOnResume = true;
      const replacement = await acceptNext('recreate after snapshot expiry');
      agentTurnId = replacement.turn.id;
      agentGeneration = 3;
      const dispatchReplacement = () =>
        worker.handleMessage({ operationId: replacement.operation.id });
      for (let attempt = 0; attempt < 8; attempt += 1) {
        await expect(dispatchReplacement()).rejects.toBeInstanceOf(WorkerRetryError);
      }
      expect(prompts).toBe(3);
      const recreated = state.sandboxes.get(sandboxName);
      expect(recreated?.sessionId).not.toBe(secondSessionId);
      expect(recreated?.agentStarts[0]?.generation).toBe(3);
      expect(sandbox.deleteCount).toBe(1);
      state.failNextSnapshot = true;
      const replacementFinish = await abortCurrent(replacement.turn.id);
      await expect(finish.handleMessage(replacementFinish)).rejects.toBeInstanceOf(
        WorkerRetryError,
      );
      await expect(finish.handleMessage(replacementFinish)).resolves.toMatchObject({
        outcome: 'succeeded',
      });
      const [replacementRuntime] = await harness.adminSql`select sandbox_needs_recreate
        from control.runtimes where session_id = ${created.session.id} and generation = 3`;
      expect(replacementRuntime?.sandbox_needs_recreate).toBe(true);

      state.autoCompleteSnapshotDeletion = true;
      const deletion = await harness.container.deletion.requestDelete({
        ownerId,
        sessionId: created.session.id,
      });
      const deletionOperationId = deletion.outbox?.operationId;
      if (!deletionOperationId) throw new Error('Missing Session DELETE operation');
      await expect(
        harness.container.worker.handleMessage({ operationId: deletionOperationId }),
      ).resolves.toMatchObject({
        outcome: 'succeeded',
      });
      expect(state.sandboxes.has(sandboxName)).toBe(false);
      expect(state.getDrive('scoped-drive')).toMatchObject({ deleted: true });
      expect(recreated?.deleteCount).toBe(1);
    } finally {
      await harness.close();
    }
  }, 15_000);

  it('enforces a single reservation when two scoped Sessions compete for owner quota', async () => {
    const harness = await createHarness();
    try {
      const ownerId = 'own_a';
      const sessions = new SessionRepository(harness.db);
      const turns = new TurnRepository(harness.db);
      const requests = await Promise.all(
        ['first', 'second'].map(async (title) => {
          const created = await sessions.create({ ownerId, title });
          await harness.adminSql`update control.volumes set state = 'ready' where id = ${created.volume.id}`;
          const sessionId = created.session.id;
          const { turn } = await turns.accept({
            ownerId,
            sessionId,
            text: title,
            scoped: { deadlineAt: (now) => new Date(now.getTime() + 30_000) },
          });
          return { ownerId, sessionId, turnId: turn.id };
        }),
      );

      const results = await Promise.allSettled(
        requests.map((target) =>
          withAppOwnerScope(harness.db, ownerId, (tx) =>
            reserveTurnRuntime(tx, target, (quotaTx, scopedOwnerId) =>
              assertOwnerRuntimeQuotaInTransaction(quotaTx, {
                ownerId: scopedOwnerId,
                maxConcurrent: 1,
              }),
            ),
          ),
        ),
      );
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      expect(results).toContainEqual(
        expect.objectContaining({
          status: 'rejected',
          reason: expect.objectContaining({ code: 'RATE_LIMITED' }),
        }),
      );
      const reservations = await harness.adminSql`select current_runtime_id
        from control.managed_sessions where current_runtime_id is not null`;
      expect(reservations).toHaveLength(1);
    } finally {
      await harness.close();
    }
  });

  it('POST messages negotiates 202/SSE, stores idempotency without Accept, and enforces owner isolation', async () => {
    await withT09({}, {}, async (ctx) => {
      const sessionId = await ctx.createReadySession();

      const notAcceptable = await acceptMessage(ctx, sessionId, 'hello', {
        headers: { accept: 'image/png' },
      });
      expect(notAcceptable.status).toBe(406);
      expect(ProblemSchema.parse(notAcceptable.body).code).toBe('NOT_ACCEPTABLE');
      const turnsAfter406 = await ctx.harness.adminSql`
        select count(*)::int as count from control.turns where session_id = ${sessionId}
      `;
      expect(turnsAfter406[0]?.count).toBe(0);

      const accepted = await acceptMessage(ctx, sessionId, 'hello', {
        idempotencyKey: 'idem-msg-0001',
      });
      expect(accepted.status).toBe(202);
      const turn = TurnSchema.parse(accepted.body);
      expect(turn).toMatchObject({
        sessionId,
        status: 'pending',
        inputText: 'hello',
        lastSeq: 0,
        failureReason: null,
        opencodeAssistantMessageIds: [],
      });
      expect(turn.eventsUrl).toBe(`/v1/sessions/${sessionId}/turns/${turn.id}/events`);
      expect(ctx.harness.queue.accepted.some((message) => message.payload.turnId === turn.id)).toBe(
        true,
      );
      const eventRows = await ctx.harness.adminSql`
        select seq, type from control.turn_events where turn_id = ${turn.id} order by seq
      `;
      expect(eventRows).toEqual([{ seq: 0, type: 'turn.accepted' }]);

      const replaySseResponse = await ctx.app.request(
        buildRequest('POST', `/v1/sessions/${sessionId}/messages`, {
          token: ctx.harness.tokens.own_a,
          headers: {
            accept: 'text/event-stream',
            'idempotency-key': 'idem-msg-0001',
          },
          body: { text: 'hello' },
        }),
      );
      expect(replaySseResponse.status).toBe(200);
      expect(replaySseResponse.headers.get('content-type')).toContain('text/event-stream');
      const replayReader = createSseReader(replaySseResponse);
      const replay = await replayReader.readUntil((events) => events.length >= 1);
      expect(replay.events[0]).toMatchObject({
        id: '0',
        event: 'turn.accepted',
        data: {
          turnId: turn.id,
          eventsUrl: turn.eventsUrl,
        },
      });
      await replayReader.cancel();
      const counts = await ctx.harness.adminSql`
        select
          (select count(*)::int from control.turns where session_id = ${sessionId}) as turns,
          (select count(*)::int from control.operations where session_id = ${sessionId} and type = 'turn.dispatch') as ops
      `;
      expect(counts[0]).toEqual({ turns: 1, ops: 1 });

      const conflict = await acceptMessage(ctx, sessionId, 'different', {
        idempotencyKey: 'idem-msg-0001',
      });
      expect(conflict.status).toBe(422);
      expect(ProblemSchema.parse(conflict.body).code).toBe('IDEMPOTENCY_CONFLICT');

      const busy = await acceptMessage(ctx, sessionId, 'second turn');
      expect(busy.status).toBe(409);
      expect(ProblemSchema.parse(busy.body).code).toBe('SESSION_BUSY');

      const otherOwner = await acceptMessage(ctx, sessionId, 'hijack', {
        token: ctx.harness.tokens.own_b,
      });
      expect(otherOwner.status).toBe(404);
      expect(ProblemSchema.parse(otherOwner.body).code).toBe('SESSION_NOT_FOUND');

      // A new session with Accept: text/event-stream returns 200 SSE starting at seq 0.
      const sseSession = await ctx.createReadySession({ title: 'SSE session' });
      const sseResponse = await ctx.app.request(
        buildRequest('POST', `/v1/sessions/${sseSession}/messages`, {
          token: ctx.harness.tokens.own_a,
          headers: { accept: 'text/event-stream' },
          body: { text: 'stream me' },
        }),
      );
      expect(sseResponse.status).toBe(200);
      const reader = createSseReader(sseResponse);
      const first = await reader.readUntil((events) => events.length >= 1);
      expect(first.events[0]).toMatchObject({ id: '0', event: 'turn.accepted' });
      await reader.cancel();
      const cache = await ctx.harness.adminSql`
        select count(*)::int as count from control.turns where session_id = ${sseSession}
      `;
      expect(cache[0]?.count).toBe(1);
    });
  });

  it('lists and gets Turns with signed keyset cursors and owner/error handling', async () => {
    await withT09({}, {}, async (ctx) => {
      const sessionId = await ctx.createReadySession();
      const turnIds: string[] = [];
      for (let index = 0; index < 3; index += 1) {
        const accepted = await acceptMessage(ctx, sessionId, `turn ${index}`);
        expect(accepted.status).toBe(202);
        const turn = TurnSchema.parse(accepted.body);
        turnIds.push(turn.id);
        const terminal = await api(ctx.app, 'POST', `/v1/sessions/${sessionId}/abort`, {
          token: ctx.harness.tokens.own_a,
          body: { turnId: turn.id },
        });
        expect(terminal.status).toBe(202);
      }

      const get = await api<Turn>(ctx.app, 'GET', `/v1/sessions/${sessionId}/turns/${turnIds[0]}`, {
        token: ctx.harness.tokens.own_a,
      });
      expect(get.status).toBe(200);
      expect(TurnSchema.parse(get.body).id).toBe(turnIds[0]);
      expect(get.body).toMatchObject({ status: 'aborted', failureReason: null });

      const otherOwner = await api(
        ctx.app,
        'GET',
        `/v1/sessions/${sessionId}/turns/${turnIds[0]}`,
        {
          token: ctx.harness.tokens.own_b,
        },
      );
      expect(otherOwner.status).toBe(404);

      const list = await api(ctx.app, 'GET', `/v1/sessions/${sessionId}/turns?limit=2`, {
        token: ctx.harness.tokens.own_a,
      });
      expect(list.status).toBe(200);
      const page1 = TurnListSchema.parse(list.body);
      expect(page1.items).toHaveLength(2);
      expect(page1.nextCursor).toBeTruthy();
      expect(page1.items.map((item) => item.id)).toEqual([turnIds[2], turnIds[1]]);

      const page2Result = await api(
        ctx.app,
        'GET',
        `/v1/sessions/${sessionId}/turns?limit=2&cursor=${encodeURIComponent(page1.nextCursor!)}`,
        { token: ctx.harness.tokens.own_a },
      );
      const page2 = TurnListSchema.parse(page2Result.body);
      expect(page2.items.map((item) => item.id)).toEqual([turnIds[0]]);
      expect(page2.nextCursor).toBeNull();

      const tampered = await api(
        ctx.app,
        'GET',
        `/v1/sessions/${sessionId}/turns?cursor=${encodeURIComponent(`${page1.nextCursor!}x`)}`,
        { token: ctx.harness.tokens.own_a },
      );
      expect(tampered.status).toBe(400);
      expect(ProblemSchema.parse(tampered.body).code).toBe('INVALID_CURSOR');

      const missingTurn = await api(ctx.app, 'GET', `/v1/sessions/${sessionId}/turns/trn_missing`, {
        token: ctx.harness.tokens.own_a,
      });
      expect(missingTurn.status).toBe(404);
      expect(ProblemSchema.parse(missingTurn.body).code).toBe('TURN_NOT_FOUND');

      const otherOwnerList = await api(ctx.app, 'GET', `/v1/sessions/${sessionId}/turns`, {
        token: ctx.harness.tokens.own_b,
      });
      expect(otherOwnerList.status).toBe(404);

      const badSession = await api(ctx.app, 'GET', `/v1/sessions/ses_missing/turns`, {
        token: ctx.harness.tokens.own_a,
      });
      expect(badSession.status).toBe(404);
    });
  });

  it('uses 15 second default keep-alive and exposes config defaults', () => {
    expect(DEFAULT_RELAY_KEEP_ALIVE_MS).toBe(15_000);
    const config = makeTestConfig();
    expect(config.cursorSecret).toBeTruthy();
  });
});
