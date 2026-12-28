import { describe, expect, it } from 'vitest';
import type { Hono } from 'hono';
import {
  EventBatchRequestSchema,
  MessageListSchema,
  ProblemSchema,
  PromptAcceptedRequestSchema,
  PromptAcceptedResponseSchema,
  RuntimeStartingDataSchema,
  RuntimeStartingStepSchema,
  scopedSandboxName,
  SessionSchema,
  SessionResponseSchema,
  ScopedSessionSchema,
  TurnListSchema,
  TurnSchema,
  type EventBatchRequest,
  type EventBatchResponse,
  type OpencodeEventEnvelope,
  type RuntimeReadyRequest,
  type Turn,
} from '@cloud-opencode/contracts';
import {
  JournalWriter,
  getTurnById,
  SessionRepository,
  TurnRepository,
  reserveTurnRuntime,
  withAppOwnerScope,
} from '@cloud-opencode/db';
import { ProviderError } from '@cloud-opencode/runtime-provider';
import { createApp, type AppEnv } from '../src/http/app.js';
import { deriveRuntimeToken } from '../src/config.js';
import { createT09RouteExtensions, createT09Services, type T09Options } from '../src/t09/routes.js';
import { RuntimeAgentConversationHistoryReader } from '../src/t09/history-reader.js';
import { DEFAULT_RELAY_KEEP_ALIVE_MS } from '../src/t09/sse-relay.js';
import {
  FakeRealtimeService,
  FakeRuntimeAgentServer,
  createSseReader,
  parseSseText,
  waitFor,
} from './t09-support.js';
import { createHarness, hasDatabase, makeTestConfig, type TestHarness } from './helpers.js';
import type { ConversationHistoryReader } from '../src/services/history-service.js';
import { DefaultHistoryService } from '../src/services/history-service.js';
import { SessionService } from '../src/services/session-service.js';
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
  readonly setupRuntime: (sessionId: string) => Promise<{
    runtimeId: string;
    generation: number;
    token: string;
  }>;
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
    await drainQueue();
    return session.id;
  };
  const setupRuntime = async (sessionId: string) => {
    const started = await api(app, 'POST', `/v1/sessions/${sessionId}/runtime/start`, {
      token: harness.tokens.own_a,
    });
    expect(started.status).toBe(202);
    await drainQueue();
    const rows = await harness.adminSql`
      select id, generation from control.runtimes
      where session_id = ${sessionId}
      order by generation desc limit 1
    `;
    const runtimeId = String(rows[0]?.id);
    const generation = Number(rows[0]?.generation);
    const token = deriveRuntimeToken(harness.config.runtimeTokenSecret, sessionId, generation);
    fakeAgent.sessionId = sessionId;
    fakeAgent.runtimeId = runtimeId;
    fakeAgent.runtimeGeneration = generation;
    fakeAgent.expectedToken = token;
    return { runtimeId, generation, token };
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
      setupRuntime,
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

function makeEvent(
  id: string,
  type: string,
  data: Record<string, unknown> = {},
  durableSeq?: number,
): OpencodeEventEnvelope {
  return {
    id,
    created: 1_700_000_000_000,
    type,
    ...(durableSeq === undefined
      ? {}
      : { durable: { aggregateID: 'ses_opencode_test', seq: durableSeq } }),
    data,
  };
}

function batchRequest(input: {
  sessionId: string;
  runtimeGeneration: number;
  turnId: string;
  firstAgentSeq: number;
  events: Array<{ agentSeq: number; eventId: string; rawEvent: OpencodeEventEnvelope }>;
  terminalCursor?: { opencodeEndCursor: { aggregateID: string; seq: number }; watermark?: string };
}): EventBatchRequest {
  const last = input.events[input.events.length - 1]!;
  return EventBatchRequestSchema.parse({
    sessionId: input.sessionId,
    runtimeGeneration: input.runtimeGeneration,
    turnId: input.turnId,
    firstAgentSeq: input.firstAgentSeq,
    lastAgentSeq: last.agentSeq,
    events: input.events.map((event) => ({
      ...event,
      receivedAt: new Date().toISOString(),
    })),
    ...(input.terminalCursor ? { terminalCursor: input.terminalCursor } : {}),
  });
}

async function postBatch(
  ctx: T09Context,
  runtimeId: string,
  token: string,
  body: EventBatchRequest,
): Promise<ApiResult<EventBatchResponse>> {
  return api<EventBatchResponse>(
    ctx.app,
    'POST',
    `/internal/v1/runtimes/${runtimeId}/events:batch`,
    { token, body },
  );
}

async function promptAcceptedRequest(
  ctx: T09Context,
  runtimeId: string,
  turnId: string,
  token: string,
  sessionId: string,
  generation: number,
  opencodeSessionId: string,
  opencodeUserMessageId: string,
): Promise<ApiResult<{ action: string }>> {
  return api(
    ctx.app,
    'POST',
    `/internal/v1/runtimes/${runtimeId}/turns/${turnId}/prompt-accepted`,
    {
      token,
      body: {
        sessionId,
        runtimeGeneration: generation,
        opencodeSessionId,
        opencodeUserMessageId,
      },
    },
  );
}

async function getEvents(
  ctx: T09Context,
  sessionId: string,
  turnId: string,
  query = '',
  headers: Record<string, string> = {},
): Promise<Response> {
  return ctx.app.request(
    buildRequest('GET', `/v1/sessions/${sessionId}/turns/${turnId}/events${query}`, {
      token: ctx.harness.tokens.own_a,
      headers,
    }),
  );
}

describeIntegration('T09 Turn execution / Event Ingest / SSE Relay', () => {
  it('completes two scoped Turns on distinct Sandboxes and the same Drive', async () => {
    await withT09(
      {
        configOverrides: {
          sandboxMode: 'scoped',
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
              new TurnDispatchHandler({ ...providerOptions, db: harness.db }),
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
          expect(streamed.events.at(-1)?.event).toBe('turn.completed');
          await eventsReader.cancel();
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
  });

  it('accepts a scoped message only after Drive provisioning and omits legacy runtime state', async () => {
    await withT09(
      {
        configOverrides: { sandboxMode: 'scoped', sandboxTimeoutMs: 30_000, turnTimeoutMs: 25_000 },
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
        sandboxMode: 'scoped',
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
            db: harness.db,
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
                sandboxMode: 'scoped',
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
      const writer = new JournalWriter(ctx.harness.db);
      for (let index = 0; index < 3; index += 1) {
        const accepted = await acceptMessage(ctx, sessionId, `turn ${index}`);
        expect(accepted.status).toBe(202);
        const turn = TurnSchema.parse(accepted.body);
        turnIds.push(turn.id);
        const terminal = await writer.appendTerminal({
          ownerId: 'own_a',
          turnId: turn.id,
          sessionId,
          status: 'aborted',
        });
        expect(terminal.applied).toBe(true);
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

  it('routes internal ready/heartbeat/prompt-accepted callbacks with generation auth and idempotency', async () => {
    await withT09({}, {}, async (ctx) => {
      const sessionId = await ctx.createReadySession();
      const runtime = await ctx.setupRuntime(sessionId);

      const readyBody: RuntimeReadyRequest = {
        sessionId: sessionId as RuntimeReadyRequest['sessionId'],
        runtimeGeneration: runtime.generation,
        opencodeVersion: '2.6.7',
        startupMs: 25,
      };
      const badAuth = await api(
        ctx.app,
        'POST',
        `/internal/v1/runtimes/${runtime.runtimeId}/ready`,
        {
          token: 'wrong-token',
          body: readyBody,
        },
      );
      expect(badAuth.status).toBe(401);
      expect(ProblemSchema.safeParse(badAuth.body).success).toBe(false);
      expect((badAuth.body as Record<string, unknown>).code).toBe('RUNTIME_UNAUTHORIZED');

      const tokenGen2 = deriveRuntimeToken(
        ctx.harness.config.runtimeTokenSecret,
        sessionId,
        runtime.generation + 1,
      );
      await ctx.harness.adminSql`
        update control.runtimes set generation = ${runtime.generation + 1}
        where id = ${runtime.runtimeId}
      `;
      const stale = await api(ctx.app, 'POST', `/internal/v1/runtimes/${runtime.runtimeId}/ready`, {
        token: tokenGen2,
        body: { ...readyBody, runtimeGeneration: runtime.generation },
      });
      expect(stale.status).toBe(409);
      expect((stale.body as Record<string, unknown>).code).toBe('STALE_RUNTIME_GENERATION');

      const future = await api(
        ctx.app,
        'POST',
        `/internal/v1/runtimes/${runtime.runtimeId}/ready`,
        {
          token: tokenGen2,
          body: { ...readyBody, runtimeGeneration: runtime.generation + 2 },
        },
      );
      expect(future.status).toBe(409);
      expect((future.body as Record<string, unknown>).code).toBe('RUNTIME_GENERATION_MISMATCH');
      await ctx.harness.adminSql`
        update control.runtimes set generation = ${runtime.generation}
        where id = ${runtime.runtimeId}
      `;

      const accepted = await acceptMessage(ctx, sessionId, 'callback test');
      const turn = TurnSchema.parse(accepted.body);
      const sessionRow = await ctx.harness.adminSql`
        select opencode_session_id from control.managed_sessions where id = ${sessionId}
      `;
      const opencodeSessionId = String(sessionRow[0]?.opencode_session_id);
      const heartbeat = await api(
        ctx.app,
        'POST',
        `/internal/v1/runtimes/${runtime.runtimeId}/heartbeat`,
        {
          token: runtime.token,
          body: {
            sessionId,
            runtimeGeneration: runtime.generation,
            activeTurnId: turn.id,
            idle: false,
            spool: { lastAgentSeq: 0, pendingEvents: 0 },
            lastActivityAt: new Date().toISOString(),
          },
        },
      );
      expect(heartbeat.status).toBe(200);
      const runtimeAfterHeartbeat = await ctx.harness.adminSql`
        select heartbeat_at, idle_deadline from control.runtimes where id = ${runtime.runtimeId}
      `;
      expect(runtimeAfterHeartbeat[0]?.heartbeat_at).not.toBeNull();
      expect(runtimeAfterHeartbeat[0]?.idle_deadline).not.toBeNull();

      const ready = await api(ctx.app, 'POST', `/internal/v1/runtimes/${runtime.runtimeId}/ready`, {
        token: runtime.token,
        body: readyBody,
      });
      expect(ready.status).toBe(200);
      const readyAgain = await api(
        ctx.app,
        'POST',
        `/internal/v1/runtimes/${runtime.runtimeId}/ready`,
        {
          token: runtime.token,
          body: readyBody,
        },
      );
      expect(readyAgain.status).toBe(200);
      const readyEvents = await ctx.harness.adminSql`
        select seq, type, payload from control.turn_events
        where turn_id = ${turn.id} and type = 'runtime.ready'
      `;
      expect(readyEvents).toHaveLength(1);
      expect(readyEvents[0]?.payload).toMatchObject({
        generation: runtime.generation,
        startupMs: 25,
      });
      expect(ctx.realtime.published.some((wake) => wake.turnId === turn.id)).toBe(true);

      const prompt1 = await promptAcceptedRequest(
        ctx,
        runtime.runtimeId,
        turn.id,
        runtime.token,
        sessionId,
        runtime.generation,
        opencodeSessionId,
        turn.opencodeUserMessageId,
      );
      expect(prompt1.status).toBe(200);
      expect(PromptAcceptedResponseSchema.parse(prompt1.body)).toEqual({ action: 'continue' });
      const turnAfterPrompt = await ctx.harness.adminSql`
        select status, dispatch_state, started_at from control.turns where id = ${turn.id}
      `;
      expect(turnAfterPrompt[0]).toMatchObject({
        status: 'running',
        dispatch_state: 'accepted',
      });
      expect(turnAfterPrompt[0]?.started_at).not.toBeNull();
      const runtimeBusy = await ctx.harness.adminSql`
        select state from control.runtimes where id = ${runtime.runtimeId}
      `;
      expect(runtimeBusy[0]?.state).toBe('busy');
      const journalAfterPrompt = await ctx.harness.adminSql`
        select seq, type from control.turn_events where turn_id = ${turn.id} order by seq
      `;
      expect(journalAfterPrompt).toEqual([
        { seq: 0, type: 'turn.accepted' },
        { seq: 1, type: 'runtime.ready' },
        { seq: 2, type: 'turn.started' },
      ]);

      const promptDuplicate = await promptAcceptedRequest(
        ctx,
        runtime.runtimeId,
        turn.id,
        runtime.token,
        sessionId,
        runtime.generation,
        opencodeSessionId,
        turn.opencodeUserMessageId,
      );
      expect(promptDuplicate.status).toBe(200);
      expect(PromptAcceptedResponseSchema.parse(promptDuplicate.body)).toEqual({
        action: 'continue',
      });
      const journalAfterDuplicate = await ctx.harness.adminSql`
        select count(*)::int as count from control.turn_events where turn_id = ${turn.id}
      `;
      expect(journalAfterDuplicate[0]?.count).toBe(3);

      // pending + dispatching abort -> aborting; prompt-accepted must keep aborting,
      // append turn.started once and ensure an interrupt operation.
      const writer = new JournalWriter(ctx.harness.db);
      await writer.appendTerminal({
        ownerId: 'own_a',
        turnId: turn.id,
        sessionId,
        status: 'completed',
        opencodeEndCursor: { aggregateID: opencodeSessionId, seq: 4 },
      });
      const secondAccepted = await acceptMessage(ctx, sessionId, 'aborting turn');
      const secondTurn = TurnSchema.parse(secondAccepted.body);
      await ctx.harness.adminSql`
        update control.turns set dispatch_state = 'dispatching' where id = ${secondTurn.id}
      `;
      const turnsRepo = new TurnRepository(ctx.harness.db);
      const abortResult = await turnsRepo.abort({
        ownerId: 'own_a',
        sessionId,
        requestedTurnId: secondTurn.id,
      });
      expect(abortResult.immediate).toBe(false);
      expect(abortResult.status).toBe('aborting');

      const promptAborting = await promptAcceptedRequest(
        ctx,
        runtime.runtimeId,
        secondTurn.id,
        runtime.token,
        sessionId,
        runtime.generation,
        opencodeSessionId,
        secondTurn.opencodeUserMessageId,
      );
      expect(promptAborting.status).toBe(200);
      expect(PromptAcceptedResponseSchema.parse(promptAborting.body)).toEqual({
        action: 'interrupt',
      });
      const abortingRow = await ctx.harness.adminSql`
        select status, dispatch_state from control.turns where id = ${secondTurn.id}
      `;
      expect(abortingRow[0]).toEqual({ status: 'aborting', dispatch_state: 'accepted' });
      const startedRows = await ctx.harness.adminSql`
        select type from control.turn_events
        where turn_id = ${secondTurn.id} order by seq
      `;
      expect(startedRows.map((row) => row.type)).toEqual(['turn.accepted', 'turn.started']);
      const interruptOps = await ctx.harness.adminSql`
        select id, state from control.operations
        where turn_id = ${secondTurn.id} and type = 'turn.interrupt'
      `;
      expect(interruptOps).toHaveLength(1);
      expect(interruptOps[0]?.state).toBe('queued');
      const interruptOutbox = await ctx.harness.adminSql`
        select count(*)::int as count from control.outbox_events oe
        join control.operations op on op.id = oe.operation_id
        where op.turn_id = ${secondTurn.id} and op.type = 'turn.interrupt' and oe.published_at is not null
      `;
      expect(interruptOutbox[0]?.count).toBe(1);

      const promptAbortingAgain = await promptAcceptedRequest(
        ctx,
        runtime.runtimeId,
        secondTurn.id,
        runtime.token,
        sessionId,
        runtime.generation,
        opencodeSessionId,
        secondTurn.opencodeUserMessageId,
      );
      expect(PromptAcceptedResponseSchema.parse(promptAbortingAgain.body)).toEqual({
        action: 'interrupt',
      });
      const interruptOpsAgain = await ctx.harness.adminSql`
        select count(*)::int as count from control.operations
        where turn_id = ${secondTurn.id} and type = 'turn.interrupt'
      `;
      expect(interruptOpsAgain[0]?.count).toBe(1);
      const secondEventsCount = await ctx.harness.adminSql`
        select count(*)::int as count from control.turn_events where turn_id = ${secondTurn.id}
      `;
      expect(secondEventsCount[0]?.count).toBe(2);

      // Terminal Turn prompt-accepted returns drain_only without turn.started.
      await writer.appendTerminal({
        ownerId: 'own_a',
        turnId: secondTurn.id,
        sessionId,
        status: 'aborted',
      });
      const secondJournalBefore = await ctx.harness.adminSql`
        select count(*)::int as count from control.turn_events where turn_id = ${secondTurn.id}
      `;
      const promptTerminal = await promptAcceptedRequest(
        ctx,
        runtime.runtimeId,
        secondTurn.id,
        runtime.token,
        sessionId,
        runtime.generation,
        opencodeSessionId,
        secondTurn.opencodeUserMessageId,
      );
      expect(promptTerminal.status).toBe(200);
      expect(PromptAcceptedResponseSchema.parse(promptTerminal.body)).toEqual({
        action: 'drain_only',
      });
      const secondJournalAfter = await ctx.harness.adminSql`
        select count(*)::int as count from control.turn_events where turn_id = ${secondTurn.id}
      `;
      expect(secondJournalAfter[0]?.count).toBe(secondJournalBefore[0]?.count);
      const terminalTurn = await ctx.harness.adminSql`
        select status from control.turns where id = ${secondTurn.id}
      `;
      expect(terminalTurn[0]?.status).toBe('aborted');
      const reconciliation = await ctx.harness.adminSql`
        select reason, state from control.turn_reconciliations where turn_id = ${secondTurn.id}
      `;
      expect(reconciliation[0]).toEqual({
        reason: 'prompt_accepted_drain_only',
        state: 'pending',
      });

      // Idle callback schedules runtime.stop once when idle and ignores active turns.
      await ctx.harness.adminSql`
        update control.managed_sessions set active_turn_id = ${secondTurn.id} where id = ${sessionId}
      `;
      const idleWhileBusy = await api(
        ctx.app,
        'POST',
        `/internal/v1/runtimes/${runtime.runtimeId}/idle`,
        {
          token: runtime.token,
          body: {
            sessionId,
            runtimeGeneration: runtime.generation,
            lastActivityAt: new Date(Date.now() - 1_000_000).toISOString(),
          },
        },
      );
      expect(idleWhileBusy.status).toBe(200);
      expect(idleWhileBusy.body).toEqual({ ok: true, idleStopScheduled: false });

      await ctx.harness.adminSql`
        update control.turns set status = 'completed', ended_at = now()
        where id = ${secondTurn.id}
      `;
      await ctx.harness.adminSql`
        update control.managed_sessions
        set active_turn_id = null, opencode_session_state = 'ready'
        where id = ${sessionId}
      `;
      await ctx.harness.adminSql`
        update control.runtimes set state = 'ready' where id = ${runtime.runtimeId}
      `;
      const idleBody = {
        sessionId,
        runtimeGeneration: runtime.generation,
        lastActivityAt: new Date(Date.now() - 1_000_000).toISOString(),
      };
      const idle = await api(ctx.app, 'POST', `/internal/v1/runtimes/${runtime.runtimeId}/idle`, {
        token: runtime.token,
        body: idleBody,
      });
      expect(idle.status).toBe(200);
      expect(idle.body).toEqual({ ok: true, idleStopScheduled: true });
      const idleAgain = await api(
        ctx.app,
        'POST',
        `/internal/v1/runtimes/${runtime.runtimeId}/idle`,
        {
          token: runtime.token,
          body: idleBody,
        },
      );
      expect(idleAgain.body).toEqual({ ok: true, idleStopScheduled: true });
      const stopOps = await ctx.harness.adminSql`
        select count(*)::int as count from control.operations
        where session_id = ${sessionId} and type = 'runtime.stop'
      `;
      expect(stopOps[0]?.count).toBe(1);
    });
  });

  it('ingests agent batches with gap/duplicate/terminal checks and handles overflow via reconcile', async () => {
    await withT09({}, {}, async (ctx) => {
      const sessionId = await ctx.createReadySession();
      const runtime = await ctx.setupRuntime(sessionId);
      const accepted = await acceptMessage(ctx, sessionId, 'batches');
      const turn = TurnSchema.parse(accepted.body);
      const sessionRow = await ctx.harness.adminSql`
        select opencode_session_id from control.managed_sessions where id = ${sessionId}
      `;
      const opencodeSessionId = String(sessionRow[0]?.opencode_session_id);
      await promptAcceptedRequest(
        ctx,
        runtime.runtimeId,
        turn.id,
        runtime.token,
        sessionId,
        runtime.generation,
        opencodeSessionId,
        turn.opencodeUserMessageId,
      );

      const gapBatch = batchRequest({
        sessionId,
        runtimeGeneration: runtime.generation,
        turnId: turn.id,
        firstAgentSeq: 1,
        events: [
          {
            agentSeq: 1,
            eventId: 'evt_gap_1',
            rawEvent: makeEvent('evt_gap_1', 'session.step.started', {}, 1),
          },
        ],
      });
      const gap = await postBatch(ctx, runtime.runtimeId, runtime.token, gapBatch);
      expect(gap.status).toBe(409);
      expect((gap.body as unknown as Record<string, unknown>).code).toBe('AGENT_SEQ_GAP');

      const batch01 = batchRequest({
        sessionId,
        runtimeGeneration: runtime.generation,
        turnId: turn.id,
        firstAgentSeq: 0,
        events: [
          {
            agentSeq: 0,
            eventId: 'evt_a0',
            rawEvent: makeEvent('evt_a0', 'session.step.started', { step: 0 }, 1),
          },
          {
            agentSeq: 1,
            eventId: 'evt_a1',
            rawEvent: makeEvent('evt_a1', 'session.step.ended', { step: 0 }, 2),
          },
        ],
      });
      const applied = await postBatch(ctx, runtime.runtimeId, runtime.token, batch01);
      expect(applied.status).toBe(200);
      expect(applied.body).toEqual({ ackAgentSeq: 1, lastSeq: 3 });
      const duplicate = await postBatch(ctx, runtime.runtimeId, runtime.token, batch01);
      expect(duplicate.status).toBe(200);
      expect(duplicate.body).toEqual({ ackAgentSeq: 1, lastSeq: 3 });
      const eventRows = await ctx.harness.adminSql`
        select seq, agent_seq, event_id, type from control.turn_events
        where turn_id = ${turn.id} order by seq
      `;
      expect(eventRows.map((row) => row.seq)).toEqual([0, 1, 2, 3]);
      expect(eventRows.map((row) => row.type)).toEqual([
        'turn.accepted',
        'turn.started',
        'opencode.event',
        'opencode.event',
      ]);

      ctx.fakeAgent.reconcileResponse = {
        status: 'complete',
        reconciledAgentSeq: 1,
        execution: { outcome: 'succeeded', eventId: 'evt_done' },
        opencodeEndCursor: { aggregateID: opencodeSessionId, seq: 9 },
        watermark: '9',
        activeExecution: false,
        logSynced: true,
        recoveryRequired: false,
        reason: 'terminal_cursor_missing',
        error: null,
      };
      const terminalNoCursor = batchRequest({
        sessionId,
        runtimeGeneration: runtime.generation,
        turnId: turn.id,
        firstAgentSeq: 2,
        events: [
          {
            agentSeq: 2,
            eventId: 'evt_done',
            rawEvent: makeEvent('evt_done', 'session.execution.succeeded', {}, 3),
          },
        ],
      });
      const terminalRejected = await postBatch(
        ctx,
        runtime.runtimeId,
        runtime.token,
        terminalNoCursor,
      );
      // Missing terminal cursor is treated as suspected journal sync failure and reconciled.
      expect(terminalRejected.status).toBe(200);

      const turnAfterReconcile = await ctx.harness.adminSql`
        select status, failure_reason, failure_detail from control.turns where id = ${turn.id}
      `;
      expect(turnAfterReconcile[0]).toMatchObject({
        status: 'failed',
        failure_reason: 'journal_sync_failed',
      });
      const reconciliation = await ctx.harness.adminSql`
        select state, reason from control.turn_reconciliations where turn_id = ${turn.id}
      `;
      expect(reconciliation[0]).toMatchObject({
        state: 'complete',
        reason: 'terminal_cursor_missing',
      });
      const sessionAfterReconcile = await ctx.harness.adminSql`
        select opencode_session_state, opencode_durable_cursor from control.managed_sessions where id = ${sessionId}
      `;
      expect(sessionAfterReconcile[0]?.opencode_session_state).toBe('ready');
      expect(sessionAfterReconcile[0]?.opencode_durable_cursor).toEqual({
        aggregateID: opencodeSessionId,
        seq: 9,
      });

      // New Turn: terminal event not last must be rejected without applying anything.
      await ctx.harness.adminSql`
        update control.runtimes set state = 'ready' where id = ${runtime.runtimeId}
      `;
      const accepted2 = await acceptMessage(ctx, sessionId, 'placement');
      const turn2 = TurnSchema.parse(accepted2.body);
      await promptAcceptedRequest(
        ctx,
        runtime.runtimeId,
        turn2.id,
        runtime.token,
        sessionId,
        runtime.generation,
        opencodeSessionId,
        turn2.opencodeUserMessageId,
      );
      const badPlacement = batchRequest({
        sessionId,
        runtimeGeneration: runtime.generation,
        turnId: turn2.id,
        firstAgentSeq: 0,
        events: [
          {
            agentSeq: 0,
            eventId: 'evt_place_0',
            rawEvent: makeEvent('evt_place_0', 'session.execution.succeeded', {}, 1),
          },
          {
            agentSeq: 1,
            eventId: 'evt_place_1',
            rawEvent: makeEvent('evt_place_1', 'session.step.ended', {}, 2),
          },
        ],
        terminalCursor: {
          opencodeEndCursor: { aggregateID: opencodeSessionId, seq: 2 },
        },
      });
      const rejected = await postBatch(ctx, runtime.runtimeId, runtime.token, badPlacement);
      expect(rejected.status).toBe(409);
      expect((rejected.body as unknown as Record<string, unknown>).code).toBe(
        'AGENT_EVENT_AFTER_TERMINAL',
      );
      const untouched = await ctx.harness.adminSql`
        select count(*)::int as count from control.turn_events where turn_id = ${turn2.id}
      `;
      expect(untouched[0]?.count).toBe(2);

      // Proper terminal batch completes and saves durable cursor.
      const terminalBatch = batchRequest({
        sessionId,
        runtimeGeneration: runtime.generation,
        turnId: turn2.id,
        firstAgentSeq: 0,
        events: [
          {
            agentSeq: 0,
            eventId: 'evt_terminal_0',
            rawEvent: makeEvent('evt_terminal_0', 'session.execution.succeeded', {}, 3),
          },
        ],
        terminalCursor: {
          opencodeEndCursor: { aggregateID: opencodeSessionId, seq: 3 },
          watermark: '3',
        },
      });
      const terminal = await postBatch(ctx, runtime.runtimeId, runtime.token, terminalBatch);
      expect(terminal.status).toBe(200);
      expect(terminal.body).toEqual({ ackAgentSeq: 0, lastSeq: 3 });
      const completed = await ctx.harness.adminSql`
        select status, ended_at from control.turns where id = ${turn2.id}
      `;
      expect(completed[0]?.status).toBe('completed');
      expect(completed[0]?.ended_at).not.toBeNull();
      const completedSession = await ctx.harness.adminSql`
        select active_turn_id, opencode_durable_cursor from control.managed_sessions where id = ${sessionId}
      `;
      expect(completedSession[0]?.active_turn_id).toBeNull();
      expect(completedSession[0]?.opencode_durable_cursor).toEqual({
        aggregateID: opencodeSessionId,
        seq: 3,
      });
      const terminalJournal = await ctx.harness.adminSql`
        select seq, type from control.turn_events where turn_id = ${turn2.id} order by seq
      `;
      expect(terminalJournal.map((row) => row.type)).toEqual([
        'turn.accepted',
        'turn.started',
        'opencode.event',
        'turn.completed',
      ]);
      const duplicateTerminal = await postBatch(
        ctx,
        runtime.runtimeId,
        runtime.token,
        terminalBatch,
      );
      expect(duplicateTerminal.status).toBe(200);
      expect(duplicateTerminal.body).toEqual({ ackAgentSeq: 0, lastSeq: 3 });

      // Overflow signal with a successful agent reconcile fails the Turn with journal_sync_failed.
      await ctx.harness.adminSql`
        update control.runtimes set state = 'ready' where id = ${runtime.runtimeId}
      `;
      const accepted3 = await acceptMessage(ctx, sessionId, 'overflow');
      const turn3 = TurnSchema.parse(accepted3.body);
      await promptAcceptedRequest(
        ctx,
        runtime.runtimeId,
        turn3.id,
        runtime.token,
        sessionId,
        runtime.generation,
        opencodeSessionId,
        turn3.opencodeUserMessageId,
      );
      ctx.fakeAgent.reconcileResponse = {
        status: 'complete',
        reconciledAgentSeq: 0,
        execution: { outcome: 'succeeded', eventId: 'evt_overflow' },
        opencodeEndCursor: { aggregateID: opencodeSessionId, seq: 20 },
        watermark: '20',
        activeExecution: false,
        logSynced: true,
        recoveryRequired: false,
        reason: 'volatile_event_loss_suspected',
        error: null,
      };
      const overflowBatch = batchRequest({
        sessionId,
        runtimeGeneration: runtime.generation,
        turnId: turn3.id,
        firstAgentSeq: 0,
        events: [
          {
            agentSeq: 0,
            eventId: 'evt_overflow',
            rawEvent: makeEvent('evt_overflow', 'session.event.overflow', {}),
          },
        ],
      });
      const overflow = await postBatch(ctx, runtime.runtimeId, runtime.token, overflowBatch);
      expect(overflow.status).toBe(200);
      expect(overflow.body.ackAgentSeq).toBe(0);
      const failedTurn = await ctx.harness.adminSql`
        select status, failure_reason, failure_detail from control.turns where id = ${turn3.id}
      `;
      expect(failedTurn[0]).toMatchObject({
        status: 'failed',
        failure_reason: 'journal_sync_failed',
      });
      expect(failedTurn[0]?.failure_detail).toMatchObject({
        code: 'journal_sync_failed',
        reason: 'volatile_event_loss_suspected',
      });
      const reconcileRequests = ctx.fakeAgent.requests.filter((request) =>
        request.path.endsWith(`/internal/turns/${turn3.id}/reconcile`),
      );
      expect(reconcileRequests).toHaveLength(1);
      const cursorAfterOverflow = await ctx.harness.adminSql`
        select opencode_durable_cursor, opencode_session_state from control.managed_sessions where id = ${sessionId}
      `;
      expect(cursorAfterOverflow[0]).toMatchObject({
        opencode_durable_cursor: { aggregateID: opencodeSessionId, seq: 20 },
        opencode_session_state: 'ready',
      });

      // If agent reconcile cannot confirm the cursor, the Turn still fails but the
      // Session enters recovery_required.
      await ctx.harness.adminSql`
        update control.runtimes set state = 'ready' where id = ${runtime.runtimeId}
      `;
      const accepted4 = await acceptMessage(ctx, sessionId, 'overflow error');
      const turn4 = TurnSchema.parse(accepted4.body);
      await promptAcceptedRequest(
        ctx,
        runtime.runtimeId,
        turn4.id,
        runtime.token,
        sessionId,
        runtime.generation,
        opencodeSessionId,
        turn4.opencodeUserMessageId,
      );
      ctx.fakeAgent.reconcileResponse = {
        status: 'error',
        reconciledAgentSeq: null,
        execution: { outcome: 'none', eventId: null },
        opencodeEndCursor: null,
        watermark: null,
        activeExecution: true,
        logSynced: false,
        recoveryRequired: true,
        reason: 'volatile_event_loss_suspected',
        error: { code: 'ACTIVE_EXECUTION_REMAINS', message: 'active' },
      };
      const overflow2 = await postBatch(
        ctx,
        runtime.runtimeId,
        runtime.token,
        batchRequest({
          sessionId,
          runtimeGeneration: runtime.generation,
          turnId: turn4.id,
          firstAgentSeq: 0,
          events: [
            {
              agentSeq: 0,
              eventId: 'evt_overflow_2',
              rawEvent: makeEvent('evt_overflow_2', 'session.event.overflow', {}),
            },
          ],
        }),
      );
      expect(overflow2.status).toBe(200);
      const failedTurn4 = await ctx.harness.adminSql`
        select status, failure_reason from control.turns where id = ${turn4.id}
      `;
      expect(failedTurn4[0]).toMatchObject({
        status: 'failed',
        failure_reason: 'journal_sync_failed',
      });
      const recoverySession = await ctx.harness.adminSql`
        select opencode_session_state from control.managed_sessions where id = ${sessionId}
      `;
      expect(recoverySession[0]?.opencode_session_state).toBe('recovery_required');
    });
  });

  it('dispatches turn.dispatch through runtime start, agent callback and failure/unknown paths', async () => {
    await withT09({}, {}, async (ctx) => {
      const sessionId = await ctx.createReadySession({
        title: 'Dispatch',
        source: { type: 'git', url: 'https://github.com/example/repo.git', ref: 'main' },
      });
      const tokenGen1 = deriveRuntimeToken(ctx.harness.config.runtimeTokenSecret, sessionId, 1);
      ctx.fakeAgent.sessionId = sessionId;
      ctx.fakeAgent.runtimeGeneration = 1;
      ctx.fakeAgent.expectedToken = tokenGen1;

      const accepted = await acceptMessage(ctx, sessionId, 'do work');
      const turn = TurnSchema.parse(accepted.body);
      await ctx.drainQueue();

      const runtimeRows = await ctx.harness.adminSql`
        select id, generation, state, agent_endpoint from control.runtimes where session_id = ${sessionId}
      `;
      expect(runtimeRows).toHaveLength(1);
      const runtime = runtimeRows[0]!;
      expect(runtime).toMatchObject({
        generation: 1,
        state: 'busy',
        agent_endpoint: ctx.fakeAgent.baseUrl,
      });
      ctx.fakeAgent.runtimeId = String(runtime.id);

      const dispatchOps = await ctx.harness.adminSql`
        select state, last_error from control.operations where turn_id = ${turn.id} and type = 'turn.dispatch'
      `;
      expect(dispatchOps[0]).toMatchObject({ state: 'succeeded' });
      const commands = ctx.fakeAgent.requests.filter(
        (request) => request.method === 'POST' && request.path === '/internal/turns',
      );
      expect(commands).toHaveLength(1);
      expect(commands[0]?.headers.authorization).toBe(`Bearer ${tokenGen1}`);
      expect(commands[0]?.body).toMatchObject({
        sessionId,
        runtimeGeneration: 1,
        turnId: turn.id,
        opencodeSessionId: expect.any(String),
        opencodeUserMessageId: turn.opencodeUserMessageId,
        inputText: 'do work',
      });
      const commandBody = commands[0]?.body as Record<string, unknown>;
      expect(commandBody.opencodeSessionId).toBeTruthy();
      expect(commandBody).not.toHaveProperty('model');
      const turnAfter = await ctx.harness.adminSql`
        select status, dispatch_state from control.turns where id = ${turn.id}
      `;
      expect(turnAfter[0]).toEqual({ status: 'running', dispatch_state: 'accepted' });
      const journal = await ctx.harness.adminSql`
        select seq, type, payload from control.turn_events where turn_id = ${turn.id} order by seq
      `;
      const types = journal.map((row) => row.type);
      expect(types[0]).toBe('turn.accepted');
      expect(types.at(-1)).toBe('turn.started');
      const startingSteps = journal
        .filter((row) => row.type === 'runtime.starting')
        .map((row) => (row.payload as Record<string, unknown>).step);
      for (const step of startingSteps) {
        expect(RuntimeStartingStepSchema.safeParse(step).success).toBe(true);
      }
      expect(startingSteps).toEqual([
        'volume_attach',
        'sandbox_boot',
        'agent_start',
        'opencode_start',
        'repository_clone',
      ]);
      expect(types).toContain('runtime.ready');
    });

    // Volume provisioning backoff and successful retry.
    await withT09({}, {}, async (ctx) => {
      const created = await api(ctx.app, 'POST', '/v1/sessions', {
        token: ctx.harness.tokens.own_a,
        body: { title: 'Volume wait' },
      });
      const session = SessionSchema.parse(created.body);
      const accepted = await acceptMessage(ctx, session.id, 'wait for volume');
      const turn = TurnSchema.parse(accepted.body);
      ctx.fakeAgent.sessionId = session.id;
      ctx.fakeAgent.runtimeGeneration = 1;
      ctx.fakeAgent.expectedToken = deriveRuntimeToken(
        ctx.harness.config.runtimeTokenSecret,
        session.id,
        1,
      );
      const queueMessages = ctx.harness.queue.accepted;
      const dispatchMessage = queueMessages.find((message) => message.payload.turnId === turn.id);
      const volumeMessage = queueMessages.find(
        (message) =>
          message.payload.sessionId === session.id && message.payload.turnId === undefined,
      );
      expect(dispatchMessage).toBeTruthy();
      expect(volumeMessage).toBeTruthy();
      await expect(
        ctx.harness.container.worker.handleMessage(dispatchMessage!.payload),
      ).rejects.toThrow();
      const waiting = await ctx.harness.adminSql`
        select
          (select status from control.turns where id = ${turn.id}) as turn_status,
          (select state from control.operations where turn_id = ${turn.id} and type = 'turn.dispatch') as op_state,
          (select count(*)::int from control.runtimes where session_id = ${session.id}) as runtimes
      `;
      expect(waiting[0]).toEqual({ turn_status: 'pending', op_state: 'queued', runtimes: 0 });

      const volumeOutcome = await ctx.harness.container.worker.handleMessage(
        volumeMessage!.payload,
      );
      expect(volumeOutcome.outcome).toBe('succeeded');
      // turn.dispatch retry is now claimable after volume becomes ready.
      await ctx.harness.adminSql`
        update control.operations set available_at = now() - interval '1 second'
        where turn_id = ${turn.id} and type = 'turn.dispatch'
      `;
      const retryOutcome = await ctx.harness.container.worker.handleMessage(
        dispatchMessage!.payload,
      );
      expect(retryOutcome.outcome).toBe('succeeded');
      const retried = await ctx.harness.adminSql`
        select
          (select status from control.turns where id = ${turn.id}) as turn_status,
          (select state from control.operations where turn_id = ${turn.id} and type = 'turn.dispatch') as op_state,
          (select count(*)::int from control.runtimes where session_id = ${session.id}) as runtimes
      `;
      expect(retried[0]).toEqual({ turn_status: 'running', op_state: 'succeeded', runtimes: 1 });
    });

    // Provider start failure terminalizes the Turn with runtime_start_failed.
    await withT09({}, {}, async (ctx) => {
      const sessionId = await ctx.createReadySession();
      ctx.harness.providers.state.agentStartFailure = new ProviderError(
        'AGENT_START_FAILED',
        'injected failure',
        { retryable: false },
      );
      const accepted = await acceptMessage(ctx, sessionId, 'fail start');
      const turn = TurnSchema.parse(accepted.body);
      await ctx.drainQueue();
      const failed = await ctx.harness.adminSql`
        select status, failure_reason from control.turns where id = ${turn.id}
      `;
      expect(failed[0]).toMatchObject({
        status: 'failed',
        failure_reason: 'runtime_start_failed',
      });
      const runtime = await ctx.harness.adminSql`
        select state, last_error from control.runtimes where session_id = ${sessionId}
      `;
      expect(runtime[0]?.state).toBe('error');
      const terminalEvents = await ctx.harness.adminSql`
        select type from control.turn_events where turn_id = ${turn.id} and type = 'turn.failed'
      `;
      expect(terminalEvents).toHaveLength(1);
    });

    // Unknown prompt result leaves Turn pending/reconciling, op needs_attention, no duplicate send.
    await withT09({}, {}, async (ctx) => {
      const sessionId = await ctx.createReadySession();
      const runtime = await ctx.setupRuntime(sessionId);
      ctx.fakeAgent.onTurnCommand = () => ({
        status: 503,
        body: { code: 'RUNTIME_NOT_READY', title: 'RUNTIME_NOT_READY', status: 503 },
      });
      const accepted = await acceptMessage(ctx, sessionId, 'unknown');
      const turn = TurnSchema.parse(accepted.body);
      await ctx.drainQueue();
      const rows = await ctx.harness.adminSql`
        select
          (select status from control.turns where id = ${turn.id}) as status,
          (select dispatch_state from control.turns where id = ${turn.id}) as dispatch_state,
          (select reconcile_deadline from control.turns where id = ${turn.id}) as reconcile_deadline,
          (select state from control.operations where turn_id = ${turn.id} and type = 'turn.dispatch') as op_state
      `;
      expect(rows[0]).toMatchObject({
        status: 'pending',
        dispatch_state: 'reconciling',
        op_state: 'needs_attention',
      });
      expect(rows[0]?.reconcile_deadline).not.toBeNull();
      const reconciliation = await ctx.harness.adminSql`
        select reason, state from control.turn_reconciliations where turn_id = ${turn.id}
      `;
      expect(reconciliation[0]).toEqual({ reason: 'prompt_dispatch_unknown', state: 'pending' });
      const commandMessages = ctx.harness.queue.accepted.filter(
        (message) => message.payload.turnId === turn.id,
      );
      expect(commandMessages.length).toBeGreaterThan(0);
      for (const message of commandMessages) {
        const outcome = await ctx.harness.container.worker.handleMessage(message.payload);
        expect(outcome.outcome).toBe('skipped');
      }
      const commands = ctx.fakeAgent.requests.filter(
        (request) => request.path === '/internal/turns',
      );
      expect(commands).toHaveLength(1);
      expect(runtime.runtimeId).toBeTruthy();
    });
  });

  it('replays SSE from the Postgres journal with cursor/TTL/empty/terminal rules and runtime stopped', async () => {
    await withT09({}, {}, async (ctx) => {
      const sessionId = await ctx.createReadySession();
      const runtime = await ctx.setupRuntime(sessionId);
      const accepted = await acceptMessage(ctx, sessionId, 'relay rules');
      const turn = TurnSchema.parse(accepted.body);
      const sessionRow = await ctx.harness.adminSql`
        select opencode_session_id from control.managed_sessions where id = ${sessionId}
      `;
      const opencodeSessionId = String(sessionRow[0]?.opencode_session_id);
      await promptAcceptedRequest(
        ctx,
        runtime.runtimeId,
        turn.id,
        runtime.token,
        sessionId,
        runtime.generation,
        opencodeSessionId,
        turn.opencodeUserMessageId,
      );
      const allowed = await postBatch(
        ctx,
        runtime.runtimeId,
        runtime.token,
        batchRequest({
          sessionId,
          runtimeGeneration: runtime.generation,
          turnId: turn.id,
          firstAgentSeq: 0,
          events: [
            {
              agentSeq: 0,
              eventId: 'evt_relay_0',
              rawEvent: makeEvent('evt_relay_0', 'session.step.started', { a: 1 }, 1),
            },
            {
              agentSeq: 1,
              eventId: 'evt_relay_1',
              rawEvent: makeEvent('evt_relay_1', 'session.step.ended', { a: 2 }, 2),
            },
          ],
        }),
      );
      expect(allowed.body).toEqual({ ackAgentSeq: 1, lastSeq: 3 });
      await ctx.harness.adminSql`
        update control.runtimes set state = 'stopped' where id = ${runtime.runtimeId}
      `;

      const notAcceptable = await ctx.app.request(
        buildRequest('GET', `/v1/sessions/${sessionId}/turns/${turn.id}/events`, {
          token: ctx.harness.tokens.own_a,
          headers: { accept: 'application/json' },
        }),
      );
      expect(notAcceptable.status).toBe(406);

      const fullResponse = await getEvents(ctx, sessionId, turn.id);
      expect(fullResponse.status).toBe(200);
      const fullReader = createSseReader(fullResponse);
      const full = await fullReader.readUntil((events) => events.length >= 4);
      expect(full.events.map((event) => event.id)).toEqual(['0', '1', '2', '3']);
      expect(full.events.map((event) => event.event)).toEqual([
        'turn.accepted',
        'turn.started',
        'opencode.event',
        'opencode.event',
      ]);
      await fullReader.cancel();

      const after1Response = await getEvents(ctx, sessionId, turn.id, '?after=1');
      const after1Reader = createSseReader(after1Response);
      const after1 = await after1Reader.readUntil((events) => events.length >= 2);
      expect(after1.events.map((event) => event.id)).toEqual(['2', '3']);
      await after1Reader.cancel();

      const headerPriorityResponse = await getEvents(ctx, sessionId, turn.id, '?after=0', {
        'last-event-id': '2',
      });
      const headerPriorityReader = createSseReader(headerPriorityResponse);
      const headerPriority = await headerPriorityReader.readUntil((events) => events.length >= 1);
      expect(headerPriority.events.map((event) => event.id)).toEqual(['3']);
      await headerPriorityReader.cancel();

      const future = await getEvents(ctx, sessionId, turn.id, '?after=99');
      expect(future.status).toBe(400);
      expect(ProblemSchema.parse(await future.json()).code).toBe('INVALID_CURSOR');
      const futureHeader = await getEvents(ctx, sessionId, turn.id, '', {
        'last-event-id': '99',
      });
      expect(futureHeader.status).toBe(400);
      const invalid = await getEvents(ctx, sessionId, turn.id, '?after=abc');
      expect(invalid.status).toBe(400);
      expect(ProblemSchema.parse(await invalid.json()).code).toBe('INVALID_CURSOR');

      // Finish the Turn so terminal/TTL/empty-journal rules can be asserted.
      const finishTurn = await postBatch(
        ctx,
        runtime.runtimeId,
        runtime.token,
        batchRequest({
          sessionId,
          runtimeGeneration: runtime.generation,
          turnId: turn.id,
          firstAgentSeq: 2,
          events: [
            {
              agentSeq: 2,
              eventId: 'evt_relay_terminal',
              rawEvent: makeEvent('evt_relay_terminal', 'session.execution.succeeded', {}, 3),
            },
          ],
          terminalCursor: {
            opencodeEndCursor: { aggregateID: opencodeSessionId, seq: 3 },
          },
        }),
      );
      expect(finishTurn.status).toBe(200);
      expect(finishTurn.body).toEqual({ ackAgentSeq: 2, lastSeq: 5 });

      // Expire the journal via TTL stamps.
      await ctx.harness.adminSql`
        update control.turn_events set expires_at = now() - interval '1 hour' where turn_id = ${turn.id}
      `;
      const expired = await getEvents(ctx, sessionId, turn.id);
      expect(expired.status).toBe(410);
      expect(ProblemSchema.parse(await expired.json()).code).toBe('JOURNAL_EXPIRED');
      const expiredAfter = await getEvents(ctx, sessionId, turn.id, '?after=4');
      expect(expiredAfter.status).toBe(410);
      const receivedAllExpired = await getEvents(ctx, sessionId, turn.id, '?after=5');
      expect(receivedAllExpired.status).toBe(200);
      expect(await receivedAllExpired.text()).toBe('');

      // Empty journal (rows physically gone) follows the same rules.
      await ctx.harness.adminSql`
        delete from control.turn_events where turn_id = ${turn.id}
      `;
      const emptyBefore = await getEvents(ctx, sessionId, turn.id, '?after=4');
      expect(emptyBefore.status).toBe(410);
      const emptyExact = await getEvents(ctx, sessionId, turn.id, '?after=5');
      expect(emptyExact.status).toBe(200);
      expect(await emptyExact.text()).toBe('');

      // Terminal turn re-subscription after margin: new terminal turn.
      const accepted2 = await acceptMessage(ctx, sessionId, 'terminal connect');
      const turn2 = TurnSchema.parse(accepted2.body);
      await promptAcceptedRequest(
        ctx,
        runtime.runtimeId,
        turn2.id,
        runtime.token,
        sessionId,
        runtime.generation,
        opencodeSessionId,
        turn2.opencodeUserMessageId,
      );
      const liveResponse = await getEvents(ctx, sessionId, turn2.id, '?after=1');
      const liveReader = createSseReader(liveResponse);
      const terminal = await postBatch(
        ctx,
        runtime.runtimeId,
        runtime.token,
        batchRequest({
          sessionId,
          runtimeGeneration: runtime.generation,
          turnId: turn2.id,
          firstAgentSeq: 0,
          events: [
            {
              agentSeq: 0,
              eventId: 'evt_terminal_connect',
              rawEvent: makeEvent('evt_terminal_connect', 'session.execution.succeeded', {}, 5),
            },
          ],
          terminalCursor: {
            opencodeEndCursor: { aggregateID: opencodeSessionId, seq: 5 },
          },
        }),
      );
      expect(terminal.status).toBe(200);
      const live = await liveReader.readAll();
      expect(live.events.map((event) => event.event)).toEqual(['opencode.event', 'turn.completed']);
      expect(live.events.map((event) => event.id)).toEqual(['2', '3']);
      expect(live.events[0]?.data).toMatchObject({ id: 'evt_terminal_connect' });
      expect(live.events[1]?.data).toMatchObject({
        status: 'completed',
        reason: null,
        lastSeq: 3,
      });
      const afterTerminal = await getEvents(ctx, sessionId, turn2.id, '?after=3');
      expect(afterTerminal.status).toBe(200);
      expect(await afterTerminal.text()).toBe('');
    });
  });

  it('reconnects SSE at accepted/delta/pre-terminal/agent-restart boundaries without duplicates or gaps', async () => {
    await withT09({}, {}, async (ctx) => {
      const sessionId = await ctx.createReadySession();
      const runtime = await ctx.setupRuntime(sessionId);
      const accepted = await acceptMessage(ctx, sessionId, 'reconnect');
      const turn = TurnSchema.parse(accepted.body);
      const sessionRow = await ctx.harness.adminSql`
        select opencode_session_id from control.managed_sessions where id = ${sessionId}
      `;
      const opencodeSessionId = String(sessionRow[0]?.opencode_session_id);

      // 1. Disconnect immediately after accepted.
      const acceptedResponse = await getEvents(ctx, sessionId, turn.id);
      const acceptedReader = createSseReader(acceptedResponse);
      const acceptedChunk = await acceptedReader.readUntil((events) => events.length >= 1);
      expect(acceptedChunk.events[0]).toMatchObject({ id: '0', event: 'turn.accepted' });
      await acceptedReader.cancel();

      await promptAcceptedRequest(
        ctx,
        runtime.runtimeId,
        turn.id,
        runtime.token,
        sessionId,
        runtime.generation,
        opencodeSessionId,
        turn.opencodeUserMessageId,
      );
      const batch01 = batchRequest({
        sessionId,
        runtimeGeneration: runtime.generation,
        turnId: turn.id,
        firstAgentSeq: 0,
        events: [
          {
            agentSeq: 0,
            eventId: 'evt_re_0',
            rawEvent: makeEvent('evt_re_0', 'session.step.started', {}, 1),
          },
          {
            agentSeq: 1,
            eventId: 'evt_re_1',
            rawEvent: makeEvent('evt_re_1', 'session.step.ended', {}, 2),
          },
        ],
      });
      expect((await postBatch(ctx, runtime.runtimeId, runtime.token, batch01)).body).toEqual({
        ackAgentSeq: 1,
        lastSeq: 3,
      });

      // 2. Reconnect with Last-Event-ID from accepted and cut mid-delta.
      const deltaResponse = await getEvents(ctx, sessionId, turn.id, '', {
        'last-event-id': '0',
      });
      const deltaReader = createSseReader(deltaResponse);
      const delta = await deltaReader.readUntil((events) => events.length >= 3);
      expect(delta.events.map((event) => event.id)).toEqual(['1', '2', '3']);
      await deltaReader.cancel();

      // 3. Agent restart resends the same batch from Drive spool; CP dedupes ack.
      const duplicate = await postBatch(ctx, runtime.runtimeId, runtime.token, batch01);
      expect(duplicate.body).toEqual({ ackAgentSeq: 1, lastSeq: 3 });
      const batch23 = batchRequest({
        sessionId,
        runtimeGeneration: runtime.generation,
        turnId: turn.id,
        firstAgentSeq: 2,
        events: [
          {
            agentSeq: 2,
            eventId: 'evt_re_2',
            rawEvent: makeEvent('evt_re_2', 'session.step.started', { step: 2 }, 3),
          },
          {
            agentSeq: 3,
            eventId: 'evt_re_3',
            rawEvent: makeEvent('evt_re_3', 'session.step.ended', { step: 2 }, 4),
          },
        ],
      });
      expect((await postBatch(ctx, runtime.runtimeId, runtime.token, batch23)).body).toEqual({
        ackAgentSeq: 3,
        lastSeq: 5,
      });

      // 4. Connect just before terminal, then send terminal through Realtime wake.
      const preTerminalResponse = await getEvents(ctx, sessionId, turn.id, '?after=3');
      const preTerminalReader = createSseReader(preTerminalResponse);
      const preTerminal = await preTerminalReader.readUntil((events) => events.length >= 2);
      expect(preTerminal.events.map((event) => event.id)).toEqual(['4', '5']);

      const terminalBatch = batchRequest({
        sessionId,
        runtimeGeneration: runtime.generation,
        turnId: turn.id,
        firstAgentSeq: 4,
        events: [
          {
            agentSeq: 4,
            eventId: 'evt_re_4',
            rawEvent: makeEvent('evt_re_4', 'session.execution.succeeded', {}, 5),
          },
        ],
        terminalCursor: {
          opencodeEndCursor: { aggregateID: opencodeSessionId, seq: 5 },
          watermark: '5',
        },
      });
      expect((await postBatch(ctx, runtime.runtimeId, runtime.token, terminalBatch)).body).toEqual({
        ackAgentSeq: 4,
        lastSeq: 7,
      });
      const terminalChunk = await preTerminalReader.readAll();
      expect(terminalChunk.events.map((event) => event.id)).toEqual(['4', '5', '6', '7']);
      expect(terminalChunk.events[3]).toMatchObject({
        event: 'turn.completed',
        data: { status: 'completed', reason: null, lastSeq: 7 },
      });

      const allIds = [
        ...acceptedChunk.events.map((event) => Number(event.id)),
        ...delta.events.map((event) => Number(event.id)),
        ...preTerminal.events.map((event) => Number(event.id)),
        ...terminalChunk.events.slice(2).map((event) => Number(event.id)),
      ];
      expect(allIds).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);

      const resumeAfterTerminal = await getEvents(ctx, sessionId, turn.id, '?after=7');
      expect(resumeAfterTerminal.status).toBe(200);
      expect(await resumeAfterTerminal.text()).toBe('');
      const resumeBeforeTerminal = await getEvents(ctx, sessionId, turn.id, '?after=4');
      const resumeReader = createSseReader(resumeBeforeTerminal);
      const resumed = await resumeReader.readAll();
      expect(resumed.events.map((event) => event.id)).toEqual(['5', '6', '7']);
    });
  });

  it('keeps SSE alive with keep-alive, sends non-journaled stream.continue before deadline, and falls back when Realtime disconnects', async () => {
    await withT09({}, {}, async (ctx) => {
      const sessionId = await ctx.createReadySession();
      const runtime = await ctx.setupRuntime(sessionId);
      const accepted = await acceptMessage(ctx, sessionId, 'deadline');
      const turn = TurnSchema.parse(accepted.body);
      const sessionRow = await ctx.harness.adminSql`
        select opencode_session_id from control.managed_sessions where id = ${sessionId}
      `;
      const opencodeSessionId = String(sessionRow[0]?.opencode_session_id);
      await promptAcceptedRequest(
        ctx,
        runtime.runtimeId,
        turn.id,
        runtime.token,
        sessionId,
        runtime.generation,
        opencodeSessionId,
        turn.opencodeUserMessageId,
      );
      const lastSeqBefore = await ctx.harness.adminSql`
        select last_seq from control.turns where id = ${turn.id}
      `;
      expect(lastSeqBefore[0]?.last_seq).toBe(1);
    });

    // Deadline sends stream.continue without id and closes normally.
    await withT09(
      {},
      {
        relayTiming: {
          maxDurationMs: 140,
          closeMarginMs: 30,
          keepAliveMs: 10_000,
          fallbackPollMs: 10_000,
        },
      },
      async (ctx) => {
        const sessionId = await ctx.createReadySession();
        const runtime = await ctx.setupRuntime(sessionId);
        const accepted = await acceptMessage(ctx, sessionId, 'continue');
        const turn = TurnSchema.parse(accepted.body);
        const sessionRow = await ctx.harness.adminSql`
          select opencode_session_id from control.managed_sessions where id = ${sessionId}
        `;
        const opencodeSessionId = String(sessionRow[0]?.opencode_session_id);
        await promptAcceptedRequest(
          ctx,
          runtime.runtimeId,
          turn.id,
          runtime.token,
          sessionId,
          runtime.generation,
          opencodeSessionId,
          turn.opencodeUserMessageId,
        );
        const response = await getEvents(ctx, sessionId, turn.id, '?after=0');
        const reader = createSseReader(response);
        const { text } = await reader.readAll();
        const events = parseSseText(text);
        expect(events.map((event) => event.event)).toEqual(['turn.started', 'stream.continue']);
        const continueEvent = events[1]!;
        expect(continueEvent.id).toBeNull();
        expect(continueEvent.data).toEqual({ afterSeq: 1 });
        expect(continueEvent.raw).not.toContain('id:');
        const turnAfter = await ctx.harness.adminSql`
          select status, last_seq from control.turns where id = ${turn.id}
        `;
        expect(turnAfter[0]).toEqual({ status: 'running', last_seq: 1 });
        const journalEvents = await ctx.harness.adminSql`
          select type from control.turn_events where turn_id = ${turn.id} order by seq
        `;
        expect(journalEvents.map((row) => row.type)).toEqual(['turn.accepted', 'turn.started']);
      },
    );

    // Keep-alive every configured interval and client cancel does not abort Turn.
    await withT09(
      {},
      {
        relayTiming: {
          keepAliveMs: 30,
          fallbackPollMs: 10_000,
          maxDurationMs: 5_000,
          closeMarginMs: 0,
        },
      },
      async (ctx) => {
        const sessionId = await ctx.createReadySession();
        const runtime = await ctx.setupRuntime(sessionId);
        const accepted = await acceptMessage(ctx, sessionId, 'keepalive');
        const turn = TurnSchema.parse(accepted.body);
        const sessionRow = await ctx.harness.adminSql`
          select opencode_session_id from control.managed_sessions where id = ${sessionId}
        `;
        await promptAcceptedRequest(
          ctx,
          runtime.runtimeId,
          turn.id,
          runtime.token,
          sessionId,
          runtime.generation,
          String(sessionRow[0]?.opencode_session_id),
          turn.opencodeUserMessageId,
        );
        const before = ctx.fakeAgent.requests.length;
        const response = await getEvents(ctx, sessionId, turn.id, '?after=1');
        const reader = createSseReader(response);
        const seen = await reader.readUntil((_events, text) => text.includes(': keep-alive'));
        expect(seen.text).toContain(': keep-alive');
        expect(DEFAULT_RELAY_KEEP_ALIVE_MS).toBe(15_000);
        await reader.cancel();
        await new Promise<void>((resolve) => setTimeout(resolve, 40));
        const turnAfter = await ctx.harness.adminSql`
          select status from control.turns where id = ${turn.id}
        `;
        expect(turnAfter[0]?.status).toBe('running');
        expect(ctx.fakeAgent.requests.length).toBe(before);
      },
    );

    // Realtime disconnect: fallback poll delivers DB events, then subscription reconnects.
    await withT09(
      {},
      {
        relayTiming: {
          keepAliveMs: 10_000,
          fallbackPollMs: 30,
          reconnectBaseMs: 5_000,
          maxDurationMs: 5_000,
          closeMarginMs: 0,
        },
      },
      async (ctx) => {
        const sessionId = await ctx.createReadySession();
        const runtime = await ctx.setupRuntime(sessionId);
        const accepted = await acceptMessage(ctx, sessionId, 'fallback');
        const turn = TurnSchema.parse(accepted.body);
        const sessionRow = await ctx.harness.adminSql`
          select opencode_session_id from control.managed_sessions where id = ${sessionId}
        `;
        const opencodeSessionId = String(sessionRow[0]?.opencode_session_id);
        await promptAcceptedRequest(
          ctx,
          runtime.runtimeId,
          turn.id,
          runtime.token,
          sessionId,
          runtime.generation,
          opencodeSessionId,
          turn.opencodeUserMessageId,
        );
        const response = await getEvents(ctx, sessionId, turn.id, '?after=1');
        const reader = createSseReader(response);
        await waitFor(() => ctx.realtime.subscribeCalls.length === 1);
        ctx.realtime.dropAllSubscriptions();
        // Publish wake has no live subscriber; fallback poll must catch up from DB.
        await postBatch(
          ctx,
          runtime.runtimeId,
          runtime.token,
          batchRequest({
            sessionId,
            runtimeGeneration: runtime.generation,
            turnId: turn.id,
            firstAgentSeq: 0,
            events: [
              {
                agentSeq: 0,
                eventId: 'evt_fallback_0',
                rawEvent: makeEvent('evt_fallback_0', 'session.step.started', {}, 1),
              },
            ],
          }),
        );
        const caughtUp = await reader.readUntil(
          (events) => events.some((event) => event.id === '2'),
          1_000,
        );
        expect(caughtUp.events.some((event) => event.id === '2')).toBe(true);
        expect(ctx.realtime.subscribeCalls.length).toBe(1);
        await reader.cancel();
      },
    );

    await withT09(
      {},
      {
        relayTiming: {
          keepAliveMs: 10_000,
          fallbackPollMs: 10_000,
          reconnectBaseMs: 15,
          reconnectMaxMs: 40,
          maxDurationMs: 5_000,
          closeMarginMs: 0,
        },
      },
      async (ctx) => {
        const sessionId = await ctx.createReadySession();
        const runtime = await ctx.setupRuntime(sessionId);
        const accepted = await acceptMessage(ctx, sessionId, 'reconnect realtime');
        const turn = TurnSchema.parse(accepted.body);
        const sessionRow = await ctx.harness.adminSql`
          select opencode_session_id from control.managed_sessions where id = ${sessionId}
        `;
        const opencodeSessionId = String(sessionRow[0]?.opencode_session_id);
        await promptAcceptedRequest(
          ctx,
          runtime.runtimeId,
          turn.id,
          runtime.token,
          sessionId,
          runtime.generation,
          opencodeSessionId,
          turn.opencodeUserMessageId,
        );
        const response = await getEvents(ctx, sessionId, turn.id, '?after=1');
        const reader = createSseReader(response);
        await waitFor(() => ctx.realtime.subscribeCalls.length === 1);
        ctx.realtime.dropAllSubscriptions();
        await waitFor(
          () =>
            ctx.realtime.subscribeCalls.length >= 2 && ctx.realtime.subscriberCount(turn.id) === 1,
          { timeoutMs: 1_000 },
        );
        await postBatch(
          ctx,
          runtime.runtimeId,
          runtime.token,
          batchRequest({
            sessionId,
            runtimeGeneration: runtime.generation,
            turnId: turn.id,
            firstAgentSeq: 0,
            events: [
              {
                agentSeq: 0,
                eventId: 'evt_reconnect_rt',
                rawEvent: makeEvent('evt_reconnect_rt', 'session.step.started', {}, 1),
              },
            ],
          }),
        );
        const caughtUp = await reader.readUntil((events) =>
          events.some((event) => event.id === '2'),
        );
        expect(caughtUp.events.some((event) => event.id === '2')).toBe(true);
        await reader.cancel();
      },
    );
  });

  it('handles abort/complete races and disconnect from client without aborting the Turn', async () => {
    await withT09({}, {}, async (ctx) => {
      const sessionId = await ctx.createReadySession();
      const runtime = await ctx.setupRuntime(sessionId);
      const accepted = await acceptMessage(ctx, sessionId, 'abort race');
      const turn = TurnSchema.parse(accepted.body);
      const sessionRow = await ctx.harness.adminSql`
        select opencode_session_id from control.managed_sessions where id = ${sessionId}
      `;
      const opencodeSessionId = String(sessionRow[0]?.opencode_session_id);
      await promptAcceptedRequest(
        ctx,
        runtime.runtimeId,
        turn.id,
        runtime.token,
        sessionId,
        runtime.generation,
        opencodeSessionId,
        turn.opencodeUserMessageId,
      );
      const repo = new TurnRepository(ctx.harness.db);
      const abort = await repo.abort({
        ownerId: 'own_a',
        sessionId,
        requestedTurnId: turn.id,
      });
      expect(abort.immediate).toBe(false);
      expect(abort.status).toBe('aborting');
      const interruptOps = await ctx.harness.adminSql`
        select count(*)::int as count from control.operations
        where turn_id = ${turn.id} and type = 'turn.interrupt'
      `;
      expect(interruptOps[0]?.count).toBe(1);

      // Success wins terminal CAS even while aborting; only one terminal event.
      const terminal = await postBatch(
        ctx,
        runtime.runtimeId,
        runtime.token,
        batchRequest({
          sessionId,
          runtimeGeneration: runtime.generation,
          turnId: turn.id,
          firstAgentSeq: 0,
          events: [
            {
              agentSeq: 0,
              eventId: 'evt_abort_race_ok',
              rawEvent: makeEvent('evt_abort_race_ok', 'session.execution.succeeded', {}, 3),
            },
          ],
          terminalCursor: {
            opencodeEndCursor: { aggregateID: opencodeSessionId, seq: 3 },
          },
        }),
      );
      expect(terminal.status).toBe(200);
      const finalRows = await ctx.harness.adminSql`
        select status from control.turns where id = ${turn.id}
      `;
      expect(finalRows[0]?.status).toBe('completed');
      const terminalEvents = await ctx.harness.adminSql`
        select type from control.turn_events
        where turn_id = ${turn.id} and type in ('turn.completed','turn.failed','turn.aborted')
      `;
      expect(terminalEvents.map((row) => row.type)).toEqual(['turn.completed']);

      // Client disconnect during SSE must not call abort/interrupt or change state.
      await ctx.harness.adminSql`
        update control.runtimes set state = 'ready' where id = ${runtime.runtimeId}
      `;
      const accepted2 = await acceptMessage(ctx, sessionId, 'disconnect');
      const turn2 = TurnSchema.parse(accepted2.body);
      await promptAcceptedRequest(
        ctx,
        runtime.runtimeId,
        turn2.id,
        runtime.token,
        sessionId,
        runtime.generation,
        opencodeSessionId,
        turn2.opencodeUserMessageId,
      );
      const beforeRequests = ctx.fakeAgent.requests.length;
      const streamResponse = await getEvents(ctx, sessionId, turn2.id, '?after=1');
      const reader = createSseReader(streamResponse);
      await reader.cancel();
      const stateAfter = await ctx.harness.adminSql`
        select status from control.turns where id = ${turn2.id}
      `;
      expect(stateAfter[0]?.status).toBe('running');
      const abortOps = await ctx.harness.adminSql`
        select count(*)::int as count from control.operations where turn_id = ${turn2.id} and type = 'turn.interrupt'
      `;
      expect(abortOps[0]?.count).toBe(0);
      expect(ctx.fakeAgent.requests.length).toBe(beforeRequests);
    });
  });

  it('connects ConversationHistoryReader to the fake runtime-agent/OpenCode message source', async () => {
    await withT09({}, {}, async (ctx) => {
      const sessionId = await ctx.createReadySession();
      const runtime = await ctx.setupRuntime(sessionId);
      const opencodeSessionId = 'ses_oc_history';
      await ctx.harness.adminSql`
        update control.managed_sessions
        set opencode_session_id = ${opencodeSessionId}, opencode_session_state = 'ready'
        where id = ${sessionId}
      `;
      ctx.fakeAgent.messages = [
        {
          id: 'msg_user_1',
          type: 'user',
          content: [{ type: 'text', text: 'hello' }],
          time: { created: 1000 },
        },
        {
          id: 'msg_assistant_1',
          type: 'assistant',
          content: [{ type: 'text', text: 'hi' }],
          time: { created: 2000 },
        },
      ];
      const reader: ConversationHistoryReader = new RuntimeAgentConversationHistoryReader({
        config: ctx.harness.config,
      });
      const history = new DefaultHistoryService({
        db: ctx.harness.db,
        config: ctx.harness.config,
        sessions: new SessionService({ db: ctx.harness.db, config: ctx.harness.config }),
        runtimes: ctx.harness.providers.runtimes,
        reader,
      });
      const messages = await history.listMessages({
        ownerId: 'own_a',
        sessionId,
        limit: 50,
        order: 'asc',
      });
      expect(MessageListSchema.parse(messages).items.map((item) => item.id)).toEqual([
        'msg_user_1',
        'msg_assistant_1',
      ]);
      const request = ctx.fakeAgent.requests.find(
        (item) => item.method === 'GET' && item.path.includes('/messages'),
      );
      expect(request).toBeTruthy();
      expect(request?.path).toBe(
        `/internal/sessions/${encodeURIComponent(opencodeSessionId)}/messages`,
      );
      expect(request?.headers.authorization).toBe(`Bearer ${runtime.token}`);
    });
  });
});

describe('T09 unit constants', () => {
  it('uses 15 second default keep-alive and exposes config defaults', () => {
    expect(DEFAULT_RELAY_KEEP_ALIVE_MS).toBe(15_000);
    const config = makeTestConfig();
    expect(config.cursorSecret).toBeTruthy();
  });
});
