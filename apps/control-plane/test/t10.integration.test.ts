import { describe, expect, it } from 'vitest';
import { SessionRepository, TurnRepository } from '@cloud-opencode/db';
import type { Hono } from 'hono';
import {
  EventBatchRequestSchema,
  generateRuntimeId,
  scopedSandboxName,
  SessionIdSchema,
  ProblemSchema,
  PromptAcceptedRequestSchema,
  RuntimeSchema,
  RuntimeStateCheckSchema,
  SessionSchema,
  TurnSchema,
  type EventBatchRequest,
  type EventBatchResponse,
  type OpencodeEventEnvelope,
  type Runtime,
  type Session,
  type Turn,
} from '@cloud-opencode/contracts';
import { deriveRuntimeToken } from '../src/config.js';
import { driveNameForSession } from '../src/services/runtime-service.js';
import { createApp, type AppEnv } from '../src/http/app.js';
import { createT09RouteExtensions, createT09Services } from '../src/t09/routes.js';
import { WorkerRetryError } from '../src/workers/operation-worker.js';
import { FakeRealtimeService, FakeRuntimeAgentServer, waitFor } from './t09-support.js';
import { createHarness, hasDatabase, type TestSetupOptions, type TestHarness } from './helpers.js';

const describeIntegration = hasDatabase ? describe : describe.skip;

interface ApiResult<T = unknown> {
  status: number;
  body: T;
  text: string;
  headers: Headers;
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
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  let body: string | undefined;
  if (options.body !== undefined) {
    headers['content-type'] = headers['content-type'] ?? 'application/json';
    body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
  }
  const response = await app.request(`https://api.test${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body }),
  });
  const text = await response.text();
  let parsed: unknown = undefined;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      parsed = undefined;
    }
  }
  return { status: response.status, body: parsed as T, text, headers: response.headers };
}

function makeEvent(
  id: string,
  type: string,
  data: Record<string, unknown> = {},
): OpencodeEventEnvelope {
  return {
    id,
    created: 1_700_000_000_000,
    type,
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

interface T10Context {
  readonly harness: TestHarness;
  readonly app: Hono<AppEnv>;
  readonly realtime: FakeRealtimeService;
  readonly fakeAgent: FakeRuntimeAgentServer;
  readonly services: ReturnType<typeof createT09Services>;
  readonly drainQueue: () => Promise<void>;
  readonly retryErrors: WorkerRetryError[];
  readonly createReadySession: () => Promise<string>;
  readonly setupRuntime: (sessionId: string) => Promise<{
    runtimeId: string;
    generation: number;
    token: string;
  }>;
  readonly acceptMessage: (sessionId: string, text: string) => Promise<Turn>;
  readonly promptAccepted: (
    sessionId: string,
    runtimeId: string,
    turn: Turn,
    token: string,
    generation: number,
  ) => Promise<{ action: string }>;
}

async function withT10<T>(
  harnessOptions: TestSetupOptions,
  fn: (ctx: T10Context) => Promise<T>,
): Promise<T> {
  const realtime = new FakeRealtimeService();
  const fakeAgent = new FakeRuntimeAgentServer();
  await fakeAgent.start();
  const harness = await createHarness({
    ...harnessOptions,
    realtime,
    configOverrides: {
      maxConcurrentRuntimesPerOwner: 10,
      ...(harnessOptions.configOverrides ?? {}),
    },
  });
  const originalEnsureRunning = harness.providers.runtimes.ensureRunning.bind(
    harness.providers.runtimes,
  );
  harness.providers.runtimes.ensureRunning = async (input) => {
    const handle = await originalEnsureRunning(input);
    return { ...handle, endpoint: fakeAgent.baseUrl };
  };
  const logger = harness.container.logger;
  const services = createT09Services(harness.container, { realtime, logger });
  const app = createApp(
    harness.container,
    createT09RouteExtensions(harness.container, { realtime, logger }),
  );
  let queueIndex = 0;
  const retryErrors: WorkerRetryError[] = [];
  const drainQueue = async (): Promise<void> => {
    while (queueIndex < harness.queue.accepted.length) {
      const message = harness.queue.accepted[queueIndex];
      queueIndex += 1;
      if (!message) continue;
      try {
        await harness.container.worker.handleMessage(message.payload);
      } catch (error) {
        if (error instanceof WorkerRetryError) {
          retryErrors.push(error);
          continue;
        }
        throw error;
      }
    }
  };
  fakeAgent.onTurnCommand = async (body, request) => {
    const runtimeRows = await harness.adminSql`
      select id from control.runtimes
      where session_id = ${String(body.sessionId)}
        and generation = ${Number(body.runtimeGeneration)}
      limit 1
    `;
    const runtimeId = String(runtimeRows[0]?.id ?? '');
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
  const createReadySession = async (): Promise<string> => {
    const created = await api(app, 'POST', '/v1/sessions', {
      token: harness.tokens.own_a,
      body: { title: 'T10 Session' },
    });
    expect(created.status).toBe(201);
    const session = SessionSchema.parse(created.body);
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
  const acceptMessage = async (sessionId: string, text: string): Promise<Turn> => {
    const accepted = await api<Turn>(app, 'POST', `/v1/sessions/${sessionId}/messages`, {
      token: harness.tokens.own_a,
      body: { text },
    });
    expect(accepted.status).toBe(202);
    return TurnSchema.parse(accepted.body);
  };
  const promptAccepted = async (
    sessionId: string,
    runtimeId: string,
    turn: Turn,
    token: string,
    generation: number,
  ) => {
    const rows = await harness.adminSql`
      select opencode_session_id from control.managed_sessions where id = ${sessionId}
    `;
    const opencodeSessionId = String(rows[0]?.opencode_session_id);
    return services.internal.promptAccepted(
      runtimeId,
      turn.id,
      PromptAcceptedRequestSchema.parse({
        sessionId,
        runtimeGeneration: generation,
        opencodeSessionId,
        opencodeUserMessageId: turn.opencodeUserMessageId,
      }),
      token,
    );
  };
  try {
    return await fn({
      harness,
      app,
      realtime,
      fakeAgent,
      services,
      drainQueue,
      retryErrors,
      createReadySession,
      setupRuntime,
      acceptMessage,
      promptAccepted,
    });
  } finally {
    await fakeAgent.close();
    await harness.close();
  }
}

async function postBatch(
  ctx: T10Context,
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

async function sessionOpcodes(
  ctx: T10Context,
  sessionId: string,
): Promise<{ opencodeSessionId: string; state: string; cursor: unknown }> {
  const rows = await ctx.harness.adminSql`
    select opencode_session_id, opencode_session_state, opencode_durable_cursor
    from control.managed_sessions where id = ${sessionId}
  `;
  return {
    opencodeSessionId: String(rows[0]?.opencode_session_id),
    state: String(rows[0]?.opencode_session_state),
    cursor: rows[0]?.opencode_durable_cursor,
  };
}

describeIntegration('T10 lifecycle / abort / stop / delete / Reaper / fault injection', () => {
  it('scoped Reaper schedules one timeout finish under concurrent scans', async () => {
    const harness = await createHarness({
      configOverrides: { sandboxMode: 'scoped', sandboxTimeoutMs: 30_000, turnTimeoutMs: 25_000 },
    });
    try {
      const ownerId = 'own_a';
      const { session, volume } = await new SessionRepository(harness.db).create({ ownerId });
      await harness.adminSql`update control.volumes set state = 'ready' where id = ${volume.id}`;
      const { turn } = await new TurnRepository(harness.db).accept({
        ownerId,
        sessionId: session.id,
        text: 'expired',
        scoped: { deadlineAt: (now) => new Date(now.getTime() - 1_000) },
      });
      const summaries = await Promise.all([
        harness.container.reaper.runOnce(),
        harness.container.reaper.runOnce(),
      ]);
      expect(summaries.flatMap((summary) => summary.errors)).toEqual([]);
      const finishes = await harness.adminSql`select state from control.operations
        where turn_id = ${turn.id} and type = 'turn.finish'`;
      expect(finishes).toHaveLength(1);
      const [updated] =
        await harness.adminSql`select result_reason from control.turns where id = ${turn.id}`;
      expect(updated?.result_reason).toBe('turn_timeout');
    } finally {
      await harness.close();
    }
  });

  it('serializes retained Sandbox TTL deletion with Turn acceptance and waits for snapshot removal', async () => {
    const harness = await createHarness({
      configOverrides: { sandboxMode: 'scoped', sandboxTimeoutMs: 30_000, turnTimeoutMs: 25_000 },
    });
    try {
      const ownerId = 'own_a';
      const created = await new SessionRepository(harness.db).create({ ownerId });
      const sessionId = SessionIdSchema.parse(created.session.id);
      const { runtimes, volumes, state } = harness.providers;
      const volume = await volumes.create({
        sessionId,
        name: driveNameForSession(sessionId),
        region: 'hnd1',
      });
      const ref = {
        sessionId,
        runtimeId: generateRuntimeId(),
        generation: 1,
        sandboxName: scopedSandboxName(sessionId),
        region: volume.region,
        agentPort: 8080,
      };
      const live = await runtimes.createOnce({ ref, volume, timeoutMs: 30_000 });
      if (!live.sandboxSessionId) throw new Error('Missing sandbox session');
      await runtimes.stopScoped({
        ...ref,
        ownership: { sandboxSessionId: live.sandboxSessionId, driveName: volume.name },
      });
      await harness.adminSql`update control.volumes set state = 'ready', provider_ref = ${volume.name}
        where id = ${created.volume.id}`;
      await harness.adminSql`insert into control.runtimes (
        id, owner_id, session_id, generation, provider, sandbox_name, sandbox_session_id, ended_at
      ) values (${ref.runtimeId}, ${ownerId}, ${sessionId}, 1, 'vercel_sandbox', ${ref.sandboxName},
        ${live.sandboxSessionId}, clock_timestamp())`;
      const age = () => harness.adminSql`update control.managed_sessions
        set last_activity_at = clock_timestamp() - interval '9 days', next_generation = 2
        where id = ${sessionId}`;
      const turns = new TurnRepository(harness.db);
      const accept = () =>
        turns.accept({
          ownerId,
          sessionId,
          text: 'new turn',
          scoped: { deadlineAt: (now) => new Date(now.getTime() + 25_000) },
        });
      const accepted = await accept();
      await age();
      expect(await harness.container.reaper.runOnce()).toMatchObject({
        scheduledRuntimeStops: 0,
        errors: [],
      });
      await turns.abort({ ownerId, sessionId, requestedTurnId: accepted.turn.id });
      await age();

      expect(await harness.container.reaper.runOnce()).toMatchObject({
        scheduledRuntimeStops: 1,
        errors: [],
      });
      await expect(accept()).rejects.toMatchObject({ code: 'RUNTIME_STOPPING' });
      const [cleanup] = await harness.adminSql`select id from control.operations
        where session_id = ${sessionId} and type = 'sandbox.cleanup'`;
      if (!cleanup) throw new Error('Missing idle cleanup operation');
      state.autoCompleteSnapshotDeletion = false;
      const runCleanup = () =>
        harness.container.worker.handleMessage({ operationId: String(cleanup.id) });
      await expect(runCleanup()).rejects.toBeInstanceOf(WorkerRetryError);
      expect(state.sandboxes.has(ref.sandboxName)).toBe(false);
      await expect(runCleanup()).rejects.toBeInstanceOf(WorkerRetryError);
      await expect(accept()).rejects.toMatchObject({ code: 'RUNTIME_STOPPING' });
      state.completePendingSnapshotDeletions(ref.sandboxName);
      await expect(runCleanup()).resolves.toMatchObject({ outcome: 'succeeded' });
      await expect(accept()).resolves.toMatchObject({ turn: { status: 'pending' } });
      expect((await volumes.describe(volume)).exists).toBe(true);
      expect(
        state.calls.filter(({ provider, method }) => provider === 'runtime' && method === 'delete'),
      ).toHaveLength(1);
    } finally {
      await harness.close();
    }
  });

  it('deduplicates send/send with the same Idempotency-Key into one Turn', async () => {
    await withT10({}, async (ctx) => {
      const sessionId = await ctx.createReadySession();
      const first = await api<Turn>(ctx.app, 'POST', `/v1/sessions/${sessionId}/messages`, {
        token: ctx.harness.tokens.own_a,
        headers: { 'idempotency-key': 'idem-t10-send-0001' },
        body: { text: 'same prompt' },
      });
      expect(first.status).toBe(202);
      const replay = await api<Turn>(ctx.app, 'POST', `/v1/sessions/${sessionId}/messages`, {
        token: ctx.harness.tokens.own_a,
        headers: { 'idempotency-key': 'idem-t10-send-0001' },
        body: { text: 'same prompt' },
      });
      expect(replay.status).toBe(202);
      expect(TurnSchema.parse(replay.body).id).toBe(TurnSchema.parse(first.body).id);
      const counts = await ctx.harness.adminSql`
        select
          (select count(*)::int from control.turns where session_id = ${sessionId}) as turns,
          (select count(*)::int from control.operations where session_id = ${sessionId} and type = 'turn.dispatch') as ops,
          (select count(*)::int from control.turn_events where turn_id = ${TurnSchema.parse(first.body).id}) as events
      `;
      expect(counts[0]).toEqual({ turns: 1, ops: 1, events: 1 });
    });
  });

  it('aborts pending queued immediately, keeps dispatching aborting, and resolves abort/complete CAS once', async () => {
    await withT10({}, async (ctx) => {
      const sessionId = await ctx.createReadySession();
      const immediateTurn = await ctx.acceptMessage(sessionId, 'abort before dispatch');
      const aborted = await api<Turn>(ctx.app, 'POST', `/v1/sessions/${sessionId}/abort`, {
        token: ctx.harness.tokens.own_a,
        body: {},
      });
      expect(aborted.status).toBe(202);
      expect(TurnSchema.parse(aborted.body)).toMatchObject({
        id: immediateTurn.id,
        status: 'aborted',
        lastSeq: 1,
      });
      const journal = await ctx.harness.adminSql`
        select seq, type from control.turn_events where turn_id = ${immediateTurn.id} order by seq
      `;
      expect(journal.map((row) => row.type)).toEqual(['turn.accepted', 'turn.aborted']);
      const dispatchOp = await ctx.harness.adminSql`
        select state from control.operations
        where turn_id = ${immediateTurn.id} and type = 'turn.dispatch'
      `;
      expect(dispatchOp[0]?.state).toBe('cancelled');
      await ctx.drainQueue();
      expect(
        ctx.fakeAgent.requests.filter(
          (request) => request.path === '/internal/turns' && request.method === 'POST',
        ),
      ).toHaveLength(0);
      const again = await api(ctx.app, 'POST', `/v1/sessions/${sessionId}/abort`, {
        token: ctx.harness.tokens.own_a,
        body: {},
      });
      expect(again.status).toBe(409);
      expect(ProblemSchema.parse(again.body).code).toBe('NO_ACTIVE_TURN');

      // Pending dispatching abort stays aborting until dispatch result/terminal evidence.
      const secondSession = await ctx.createReadySession();
      const runtime = await ctx.setupRuntime(secondSession);
      const turn = await ctx.acceptMessage(secondSession, 'dispatching abort');
      await ctx.harness.adminSql`
        update control.turns set dispatch_state = 'dispatching' where id = ${turn.id}
      `;
      const aborting = await api<Turn>(ctx.app, 'POST', `/v1/sessions/${secondSession}/abort`, {
        token: ctx.harness.tokens.own_a,
        body: { turnId: turn.id },
      });
      expect(aborting.status).toBe(202);
      expect(TurnSchema.parse(aborting.body).status).toBe('aborting');
      const reconcileOps = await ctx.harness.adminSql`
        select state from control.operations
        where turn_id = ${turn.id} and type = 'turn.reconcile'
      `;
      expect(reconcileOps).toHaveLength(1);

      const promptResult = await ctx.promptAccepted(
        secondSession,
        runtime.runtimeId,
        turn,
        runtime.token,
        runtime.generation,
      );
      expect(promptResult.action).toBe('interrupt');
      const afterPrompt = await ctx.harness.adminSql`
        select status, dispatch_state from control.turns where id = ${turn.id}
      `;
      expect(afterPrompt[0]).toEqual({ status: 'aborting', dispatch_state: 'accepted' });
      const journalAfterPrompt = await ctx.harness.adminSql`
        select type from control.turn_events where turn_id = ${turn.id} order by seq
      `;
      expect(journalAfterPrompt.map((row) => row.type)).toEqual(['turn.accepted', 'turn.started']);
      const interruptOps = await ctx.harness.adminSql`
        select state from control.operations where turn_id = ${turn.id} and type = 'turn.interrupt'
      `;
      expect(interruptOps).toHaveLength(1);

      const { opencodeSessionId } = await sessionOpcodes(ctx, secondSession);
      const successBatch = batchRequest({
        sessionId: secondSession,
        runtimeGeneration: runtime.generation,
        turnId: turn.id,
        firstAgentSeq: 0,
        events: [
          {
            agentSeq: 0,
            eventId: 'evt_t10_success',
            rawEvent: makeEvent('evt_t10_success', 'session.execution.succeeded', {}),
          },
        ],
        terminalCursor: {
          opencodeEndCursor: { aggregateID: opencodeSessionId, seq: 3 },
        },
      });
      const completed = await postBatch(ctx, runtime.runtimeId, runtime.token, successBatch);
      expect(completed.status).toBe(200);
      const finalTurn = await ctx.harness.adminSql`
        select status, failure_reason from control.turns where id = ${turn.id}
      `;
      expect(finalTurn[0]).toEqual({ status: 'completed', failure_reason: null });
      // Duplicate delivery and a delayed abort event must not overwrite terminal.
      const duplicate = await postBatch(ctx, runtime.runtimeId, runtime.token, successBatch);
      expect(duplicate.status).toBe(200);
      await ctx.harness.adminSql`
        update control.runtimes set state = 'ready' where id = ${runtime.runtimeId}
      `;
      const terminalEvents = await ctx.harness.adminSql`
        select type from control.turn_events
        where turn_id = ${turn.id} and type in ('turn.completed','turn.failed','turn.aborted')
      `;
      expect(terminalEvents.map((row) => row.type)).toEqual(['turn.completed']);

      // Running abort via turn.interrupt stays aborting until the agent terminal event.
      const thirdSession = await ctx.createReadySession();
      const thirdRuntime = await ctx.setupRuntime(thirdSession);
      const runningTurn = await ctx.acceptMessage(thirdSession, 'running abort');
      await ctx.drainQueue();
      const running = await ctx.harness.adminSql`
        select status from control.turns where id = ${runningTurn.id}
      `;
      expect(running[0]?.status).toBe('running');
      ctx.fakeAgent.interruptMode = 'interrupted';
      const abortRunning = await api<Turn>(ctx.app, 'POST', `/v1/sessions/${thirdSession}/abort`, {
        token: ctx.harness.tokens.own_a,
        body: {},
      });
      expect(abortRunning.status).toBe(202);
      expect(TurnSchema.parse(abortRunning.body).status).toBe('aborting');
      await ctx.drainQueue();
      expect(
        ctx.fakeAgent.requests.some(
          (request) =>
            request.method === 'POST' &&
            request.path === `/internal/turns/${runningTurn.id}/interrupt`,
        ),
      ).toBe(true);
      const thirdOpencode = (await sessionOpcodes(ctx, thirdSession)).opencodeSessionId;
      const interrupted = await postBatch(
        ctx,
        thirdRuntime.runtimeId,
        thirdRuntime.token,
        batchRequest({
          sessionId: thirdSession,
          runtimeGeneration: thirdRuntime.generation,
          turnId: runningTurn.id,
          firstAgentSeq: 0,
          events: [
            {
              agentSeq: 0,
              eventId: 'evt_t10_interrupted',
              rawEvent: makeEvent('evt_t10_interrupted', 'session.execution.interrupted', {
                reason: 'user',
              }),
            },
          ],
          terminalCursor: {
            opencodeEndCursor: { aggregateID: thirdOpencode, seq: 4 },
          },
        }),
      );
      expect(interrupted.status).toBe(200);
      const abortedTurn = await ctx.harness.adminSql`
        select status from control.turns where id = ${runningTurn.id}
      `;
      expect(abortedTurn[0]?.status).toBe('aborted');
    });
  });

  it('linearizes send/stop, performs two-stage shutdown, and clears current_runtime_id only after stop confirmation', async () => {
    await withT10({}, async (ctx) => {
      const sessionId = await ctx.createReadySession();
      const runtime = await ctx.setupRuntime(sessionId);
      const turn = await ctx.acceptMessage(sessionId, 'busy turn');
      await ctx.drainQueue();
      const busyStop = await api(ctx.app, 'POST', `/v1/sessions/${sessionId}/runtime/stop`, {
        token: ctx.harness.tokens.own_a,
      });
      expect(busyStop.status).toBe(409);
      expect(ProblemSchema.parse(busyStop.body).code).toBe('SESSION_BUSY');

      // Abort the busy turn for a clean ready Runtime, then stop with provider failure first.
      const aborted = await api(ctx.app, 'POST', `/v1/sessions/${sessionId}/abort`, {
        token: ctx.harness.tokens.own_a,
        body: { turnId: turn.id },
      });
      expect(aborted.status).toBe(202);
      await ctx.drainQueue();
      const opencode = (await sessionOpcodes(ctx, sessionId)).opencodeSessionId;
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
              eventId: 'evt_t10_stop_abort',
              rawEvent: makeEvent('evt_t10_stop_abort', 'session.execution.interrupted', {}),
            },
          ],
          terminalCursor: { opencodeEndCursor: { aggregateID: opencode, seq: 6 } },
        }),
      );
      await ctx.harness.adminSql`
        update control.runtimes set state = 'ready' where id = ${runtime.runtimeId}
      `;

      ctx.harness.providers.state.stopBehavior = 'remain_running';
      const stop = await api<Runtime>(ctx.app, 'POST', `/v1/sessions/${sessionId}/runtime/stop`, {
        token: ctx.harness.tokens.own_a,
        headers: { 'idempotency-key': 'idem-t10-stop-0001' },
      });
      expect(stop.status).toBe(202);
      expect(RuntimeSchema.parse(stop.body).state).toBe('stopping');
      const replay = await api<Runtime>(ctx.app, 'POST', `/v1/sessions/${sessionId}/runtime/stop`, {
        token: ctx.harness.tokens.own_a,
        headers: { 'idempotency-key': 'idem-t10-stop-0001' },
      });
      expect(replay.status).toBe(202);
      expect(RuntimeSchema.parse(replay.body).state).toBe('stopping');
      const stopOps = await ctx.harness.adminSql`
        select id, state from control.operations
        where session_id = ${sessionId} and type = 'runtime.stop'
      `;
      expect(stopOps).toHaveLength(1);

      // While stopping: new message / start must be rejected.
      const sendWhileStopping = await api(ctx.app, 'POST', `/v1/sessions/${sessionId}/messages`, {
        token: ctx.harness.tokens.own_a,
        body: { text: 'should reject' },
      });
      expect(sendWhileStopping.status).toBe(409);
      expect(ProblemSchema.parse(sendWhileStopping.body).code).toBe('RUNTIME_STOPPING');
      const startWhileStopping = await api(
        ctx.app,
        'POST',
        `/v1/sessions/${sessionId}/runtime/start`,
        { token: ctx.harness.tokens.own_a },
      );
      expect(startWhileStopping.status).toBe(409);
      expect(ProblemSchema.parse(startWhileStopping.body).code).toBe('RUNTIME_STOPPING');

      await ctx.drainQueue();
      expect(ctx.retryErrors.length).toBeGreaterThanOrEqual(1);
      expect(ctx.fakeAgent.shutdownPrepared).toBe(true);
      expect(ctx.fakeAgent.shutdownFinalized).toBe(true);
      const prepareIndex = ctx.fakeAgent.requests.findIndex(
        (request) => request.path === '/internal/shutdown/prepare',
      );
      const finalizeIndex = ctx.fakeAgent.requests.findIndex(
        (request) => request.path === '/internal/shutdown/finalize',
      );
      expect(prepareIndex).toBeGreaterThanOrEqual(0);
      expect(finalizeIndex).toBeGreaterThan(prepareIndex);
      const stillRunning = await ctx.harness.adminSql`
        select
          (select state from control.runtimes where id = ${runtime.runtimeId}) as runtime_state,
          (select current_runtime_id from control.managed_sessions where id = ${sessionId}) as current_runtime_id
      `;
      expect(stillRunning[0]).toEqual({
        runtime_state: 'stopping',
        current_runtime_id: runtime.runtimeId,
      });

      ctx.harness.providers.state.stopBehavior = 'stop';
      const stopMessage = ctx.harness.queue.accepted.find(
        (message) => message.idempotencyKey === stopOps[0]?.id,
      );
      expect(stopMessage).toBeTruthy();
      await ctx.harness.adminSql`
        update control.operations set available_at = now() - interval '1 second'
        where id = ${stopOps[0]?.id}
      `;
      const retried = await ctx.harness.container.worker.handleMessage(stopMessage!.payload);
      expect(retried.outcome).toBe('succeeded');
      const duplicateStop = await ctx.harness.container.worker.handleMessage(stopMessage!.payload);
      expect(duplicateStop.outcome).toBe('skipped');
      const stopped = await ctx.harness.adminSql`
        select
          (select state from control.runtimes where id = ${runtime.runtimeId}) as runtime_state,
          (select current_runtime_id from control.managed_sessions where id = ${sessionId}) as current_runtime_id
      `;
      expect(stopped[0]).toEqual({ runtime_state: 'stopped', current_runtime_id: null });
      const session = await api<Session>(ctx.app, 'GET', `/v1/sessions/${sessionId}`, {
        token: ctx.harness.tokens.own_a,
      });
      expect(SessionSchema.parse(session.body).phase).toBe('stopped');
      const runtimeDto = await api<Runtime>(ctx.app, 'GET', `/v1/sessions/${sessionId}/runtime`, {
        token: ctx.harness.tokens.own_a,
      });
      expect(RuntimeSchema.parse(runtimeDto.body).state).toBe('stopped');
      expect(ctx.harness.providers.state.getSandbox(`co-sbx-${sessionId}`)?.status).toBe('stopped');
    });
  });

  it('deletes in order: abort active turn, shutdown agent, confirm Sandbox+snapshots absent, then Drive, keeping tombstone', async () => {
    await withT10({}, async (ctx) => {
      const sessionId = await ctx.createReadySession();
      const runtime = await ctx.setupRuntime(sessionId);
      const turn = await ctx.acceptMessage(sessionId, 'delete active turn');
      await ctx.drainQueue();
      const { opencodeSessionId } = await sessionOpcodes(ctx, sessionId);
      ctx.harness.providers.state.addSnapshot(`co-sbx-${sessionId}`);
      ctx.fakeAgent.reconcileResponse = {
        status: 'complete',
        reconciledAgentSeq: 0,
        execution: { outcome: 'interrupted', eventId: null },
        opencodeEndCursor: { aggregateID: opencodeSessionId, seq: 8 },
        watermark: '8',
        activeExecution: false,
        logSynced: true,
        recoveryRequired: false,
        reason: 'session_delete',
        error: null,
      };

      const deleted = await api<Session>(ctx.app, 'DELETE', `/v1/sessions/${sessionId}`, {
        token: ctx.harness.tokens.own_a,
      });
      expect(deleted.status).toBe(202);
      expect(SessionSchema.parse(deleted.body).phase).toBe('deleting');
      const beforeWorker = await ctx.harness.adminSql`
        select current_runtime_id, deleting_at from control.managed_sessions where id = ${sessionId}
      `;
      expect(beforeWorker[0]?.current_runtime_id).toBe(runtime.runtimeId);
      expect(beforeWorker[0]?.deleting_at).not.toBeNull();

      // Current generation agent callbacks remain allowed while deleting.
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

      // Guards while deleting.
      for (const [method, path, body] of [
        ['POST', `/v1/sessions/${sessionId}/messages`, { text: 'blocked' }],
        ['POST', `/v1/sessions/${sessionId}/runtime/start`, undefined],
        ['POST', `/v1/sessions/${sessionId}/runtime/stop`, undefined],
        ['POST', `/v1/sessions/${sessionId}/abort`, {}],
        ['PATCH', `/v1/sessions/${sessionId}`, { title: 'blocked' }],
      ] as const) {
        const rejected = await api(ctx.app, method, path, {
          token: ctx.harness.tokens.own_a,
          ...(body === undefined ? {} : { body }),
        });
        expect(rejected.status).toBe(409);
        expect(ProblemSchema.parse(rejected.body).code).toBe('SESSION_DELETING');
      }

      await ctx.drainQueue();
      const turnAfter = await ctx.harness.adminSql`
        select status from control.turns where id = ${turn.id}
      `;
      expect(turnAfter[0]?.status).toBe('aborted');
      expect(ctx.fakeAgent.shutdownPrepared).toBe(true);
      expect(ctx.fakeAgent.shutdownFinalized).toBe(true);
      const prepareIndex = ctx.fakeAgent.requests.findIndex(
        (request) => request.path === '/internal/shutdown/prepare',
      );
      const finalizeIndex = ctx.fakeAgent.requests.findIndex(
        (request) => request.path === '/internal/shutdown/finalize',
      );
      expect(finalizeIndex).toBeGreaterThan(prepareIndex);

      // Asynchronous snapshot deletion is not complete: Sandbox is gone but Drive must remain.
      const sandboxName = `co-sbx-${sessionId}`;
      expect(ctx.harness.providers.state.getSandbox(sandboxName)).toBeUndefined();
      const pendingSnapshots = ctx.harness.providers.state.snapshots.get(sandboxName) ?? [];
      expect(pendingSnapshots.some((snapshot) => snapshot.pendingDeletion)).toBe(true);
      const driveBeforeConfirm = ctx.harness.providers.state.getDrive(`co-vol-${sessionId}`);
      expect(driveBeforeConfirm).toBeDefined();
      expect(driveBeforeConfirm?.deleted).toBe(false);
      const volumeBeforeConfirm = await ctx.harness.adminSql`
        select state from control.volumes where session_id = ${sessionId}
      `;
      expect(volumeBeforeConfirm[0]?.state).not.toBe('deleted');
      const opBeforeConfirm = await ctx.harness.adminSql`
        select state from control.operations where session_id = ${sessionId} and type = 'session.delete'
      `;
      expect(opBeforeConfirm[0]?.state).toBe('queued');
      expect(ctx.retryErrors.length).toBeGreaterThanOrEqual(1);

      // Complete snapshot deletion asynchronously, then retry the operation.
      ctx.harness.providers.state.completePendingSnapshotDeletions(sandboxName);
      const deleteMessage = ctx.harness.queue.accepted.find(
        (message) =>
          message.payload.sessionId === sessionId &&
          message.payload.runtimeId === undefined &&
          message.idempotencyKey === opBeforeConfirm[0]?.id,
      );
      const deleteOpId = await ctx.harness.adminSql`
        select id from control.operations where session_id = ${sessionId} and type = 'session.delete'
      `;
      const payload = deleteMessage?.payload ?? {
        operationId: String(deleteOpId[0]?.id),
        sessionId,
      };
      await ctx.harness.adminSql`
        update control.operations set available_at = now() - interval '1 second'
        where session_id = ${sessionId} and type = 'session.delete'
      `;
      const retried = await ctx.harness.container.worker.handleMessage(payload);
      expect(retried.outcome).toBe('succeeded');

      expect(ctx.harness.providers.state.getDrive(`co-vol-${sessionId}`)?.deleted).toBe(true);
      const snapshots = ctx.harness.providers.state.snapshots.get(sandboxName) ?? [];
      expect(snapshots.every((snapshot) => snapshot.status === 'deleted')).toBe(true);
      const finalRows = await ctx.harness.adminSql`
        select
          (select state from control.runtimes where id = ${runtime.runtimeId}) as runtime_state,
          (select state from control.volumes where session_id = ${sessionId}) as volume_state,
          (select current_runtime_id from control.managed_sessions where id = ${sessionId}) as current_runtime_id,
          (select active_turn_id from control.managed_sessions where id = ${sessionId}) as active_turn_id,
          (select deleting_at from control.managed_sessions where id = ${sessionId}) as deleting_at,
          (select count(*)::int from control.operations where session_id = ${sessionId} and type = 'session.delete') as delete_ops
      `;
      expect(finalRows[0]).toMatchObject({
        runtime_state: 'stopped',
        volume_state: 'deleted',
        current_runtime_id: null,
        active_turn_id: null,
        delete_ops: 1,
      });
      expect(finalRows[0]?.deleting_at).not.toBeNull();

      const tombstone = await api<Session>(ctx.app, 'GET', `/v1/sessions/${sessionId}`, {
        token: ctx.harness.tokens.own_a,
      });
      expect(tombstone.status).toBe(200);
      expect(SessionSchema.parse(tombstone.body).phase).toBe('deleting');
      const deleteAgain = await api<Session>(ctx.app, 'DELETE', `/v1/sessions/${sessionId}`, {
        token: ctx.harness.tokens.own_a,
      });
      expect(deleteAgain.status).toBe(202);
      const opsAfterAgain = await ctx.harness.adminSql`
        select count(*)::int as count from control.operations
        where session_id = ${sessionId} and type = 'session.delete'
      `;
      expect(opsAfterAgain[0]?.count).toBe(1);
    });
  });

  it('reconciles a Sandbox that stopped outside the Control Plane and preserves its Drive', async () => {
    await withT10({}, async (ctx) => {
      const { app, harness } = ctx;
      const sessionId = await ctx.createReadySession();
      await ctx.setupRuntime(sessionId);
      const path = `/v1/sessions/${sessionId}/runtime/ensure-state`;
      const token = harness.tokens.own_a;
      const sandbox = harness.providers.state.getSandbox(`co-sbx-${sessionId}`)!;
      const drive = harness.providers.state.getDrive(`co-vol-${sessionId}`)!;

      expect((await api(app, 'POST', path, { token: harness.tokens.own_b })).status).toBe(404);
      const running = await api(app, 'POST', path, { token });
      expect(RuntimeStateCheckSchema.parse(running.body)).toMatchObject({
        outcome: 'aligned',
        runtime: { state: 'ready' },
        sandbox: { state: 'running' },
      });
      const sessionIdBefore = sandbox.sessionId;
      sandbox.sessionId = 'sbx_untracked';
      expect(
        RuntimeStateCheckSchema.parse((await api(app, 'POST', path, { token })).body),
      ).toMatchObject({
        outcome: 'blocked',
        reason: 'sandbox_mismatch',
        runtime: { state: 'ready' },
      });
      sandbox.sessionId = sessionIdBefore;
      sandbox.status = 'stopped';
      const stopped = await api(app, 'POST', path, { token });
      expect(stopped.status).toBe(200);
      expect(RuntimeStateCheckSchema.parse(stopped.body)).toMatchObject({
        outcome: 'reconciled',
        runtime: { state: 'stopped', generation: null },
        sandbox: { state: 'stopped', sessionId: sandbox.sessionId },
      });
      expect(
        RuntimeStateCheckSchema.parse((await api(app, 'POST', path, { token })).body),
      ).toMatchObject({
        outcome: 'aligned',
        runtime: { state: 'stopped' },
      });
      const restarted = await ctx.setupRuntime(sessionId);
      expect(restarted.generation).toBe(2);
      expect(drive.deleted).toBe(false);
      expect(drive.createCount).toBe(1);
      expect(sandbox.stopCount).toBe(0);
    });
  });

  it('reports a stopped Sandbox with an active Turn without modifying Runtime state', async () => {
    await withT10({}, async (ctx) => {
      const sessionId = await ctx.createReadySession();
      await ctx.setupRuntime(sessionId);
      await ctx.acceptMessage(sessionId, 'in flight');
      ctx.harness.providers.state.getSandbox(`co-sbx-${sessionId}`)!.status = 'stopped';
      const checked = await api(ctx.app, 'POST', `/v1/sessions/${sessionId}/runtime/ensure-state`, {
        token: ctx.harness.tokens.own_a,
      });
      expect(checked.status).toBe(200);
      expect(RuntimeStateCheckSchema.parse(checked.body)).toMatchObject({
        outcome: 'blocked',
        reason: 'active_turn',
        runtime: { generation: 1 },
        sandbox: { state: 'stopped' },
      });
    });
  });

  it('waits for in-flight Drive provisioning before deleting a Session', async () => {
    await withT10({}, async ({ app, harness }) => {
      const options = { token: harness.tokens.own_a };
      const provider = harness.providers.volumes;
      const createDrive = provider.create.bind(provider);
      const creationStarted = Promise.withResolvers<void>();
      const allowCreation = Promise.withResolvers<void>();
      provider.create = async (input) => {
        creationStarted.resolve();
        await allowCreation.promise;
        return createDrive(input);
      };

      const created = await api(app, 'POST', '/v1/sessions', options);
      expect(created.status).toBe(201);
      const sessionId = SessionSchema.parse(created.body).id;
      const provision = harness.queue.accepted[0]!;
      const provisioning = harness.container.worker.handleMessage(provision.payload);
      let deletion: (typeof harness.queue.accepted)[number] | undefined;
      try {
        await Promise.race([
          creationStarted.promise,
          provisioning.then(() => {
            throw new Error('Provisioning finished before reaching Drive creation');
          }),
        ]);
        const accepted = await api(app, 'DELETE', `/v1/sessions/${sessionId}`, options);
        expect(accepted.status).toBe(202);
        deletion = harness.queue.accepted.at(-1)!;
        expect(deletion.payload.operationId).not.toBe(provision.payload.operationId);
        await expect(harness.container.worker.handleMessage(deletion.payload)).rejects.toThrow(
          'resource_provisioning',
        );
      } finally {
        allowCreation.resolve();
        await provisioning;
      }

      expect(harness.providers.state.getDrive(`co-vol-${sessionId}`)?.deleted).toBe(false);
      await harness.adminSql`
        update control.operations set available_at = now() - interval '1 second'
        where id = ${String(deletion!.payload.operationId)}
      `;
      const result = await harness.container.worker.handleMessage(deletion!.payload);
      expect(result.outcome).toBe('succeeded');
      expect(harness.providers.state.getDrive(`co-vol-${sessionId}`)?.deleted).toBe(true);
    });
  });

  it('Reaper recovers stale outbox, expired leases, TTL rows, idle runtimes, and stalled deleting sessions', async () => {
    await withT10({}, async (ctx) => {
      const workerId = ctx.harness.container.worker.workerId;
      const staleAt = new Date(Date.now() - 10 * 60_000);
      const freshAt = new Date(Date.now() - 30_000);
      await ctx.harness.adminSql`
        insert into control.operations
          (id, type, owner_id, state, attempts, max_attempts, available_at)
        values
          ('op_t10_stale', 'turn.dispatch', 'own_a', 'queued', 0, 3, ${staleAt.toISOString()}::timestamptz),
          ('op_t10_fresh', 'turn.dispatch', 'own_a', 'queued', 0, 3, ${freshAt.toISOString()}::timestamptz),
          ('op_t10_lease', 'turn.dispatch', 'own_a', 'running', 1, 3, ${staleAt.toISOString()}::timestamptz)
      `;
      await ctx.harness.adminSql`
        update control.operations
        set lease_owner = 'old_worker', lease_expires_at = now() - interval '1 minute'
        where id = 'op_t10_lease'
      `;
      await ctx.harness.adminSql`
        insert into control.outbox_events
          (id, operation_id, topic, payload, published_at, publish_attempts)
        values
          ('out_t10_stale', 'op_t10_stale', 'control-operations', '{"operationId":"op_t10_stale"}', now(), 1),
          ('out_t10_fresh', 'op_t10_fresh', 'control-operations', '{"operationId":"op_t10_fresh"}', now(), 1)
      `;

      const sessionId = await ctx.createReadySession();
      const runtime = await ctx.setupRuntime(sessionId);
      const accepted = await ctx.acceptMessage(sessionId, 'ttl turn');
      await ctx.drainQueue();
      await ctx.harness.adminSql`
        update control.turn_events
        set expires_at = now() - interval '1 hour'
        where turn_id = ${accepted.id} and seq = 0
      `;
      await ctx.harness.adminSql`
        insert into control.idempotency_keys
          (owner_id, method, path, key, request_hash, state, expires_at)
        values ('own_a', 'POST', '/v1/sessions', 'expired-t10', 'hash', 'completed', now() - interval '1 hour')
      `;
      await ctx.harness.adminSql`
        update control.runtimes
        set state = 'ready', idle_deadline = now() - interval '1 minute'
        where id = ${runtime.runtimeId}
      `;
      // Remove active turn so idle stop applies.
      await ctx.harness.adminSql`
        update control.turns set status = 'completed', ended_at = now() where id = ${accepted.id}
      `;
      await ctx.harness.adminSql`
        update control.managed_sessions set active_turn_id = null where id = ${sessionId}
      `;

      const deleteSessionId = await ctx.createReadySession();
      await ctx.harness.adminSql`
        update control.managed_sessions
        set deleting_at = now() - interval '10 minutes'
        where id = ${deleteSessionId}
      `;

      const summary = await ctx.harness.container.reaper.runOnce({ limit: 20 });
      expect(summary.errors).toEqual([]);
      expect(summary.republishedStaleOutbox).toBeGreaterThanOrEqual(1);
      const staleOutbox = await ctx.harness.adminSql`
        select published_at, publish_attempts from control.outbox_events where id = 'out_t10_stale'
      `;
      expect(staleOutbox[0]?.published_at).not.toBeNull();
      expect(staleOutbox[0]?.publish_attempts).toBeGreaterThanOrEqual(2);
      const freshOutbox = await ctx.harness.adminSql`
        select publish_attempts from control.outbox_events where id = 'out_t10_fresh'
      `;
      expect(freshOutbox[0]?.publish_attempts).toBe(1);
      expect(
        ctx.harness.queue.accepted.some((message) => message.idempotencyKey === 'op_t10_stale'),
      ).toBe(true);
      expect(
        ctx.harness.queue.accepted.some((message) => message.idempotencyKey === 'op_t10_fresh'),
      ).toBe(false);

      const leaseRow = await ctx.harness.adminSql`
        select state, lease_owner, last_error, attempts
        from control.operations where id = 'op_t10_lease'
      `;
      expect(leaseRow[0]).toMatchObject({
        state: 'queued',
        lease_owner: workerId,
        last_error: 'lease_expired',
        attempts: 1,
      });
      const expiredEvents = await ctx.harness.adminSql`
        select count(*)::int as count from control.turn_events
        where turn_id = ${accepted.id} and seq = 0
      `;
      expect(expiredEvents[0]?.count).toBe(0);
      const expiredKey = await ctx.harness.adminSql`
        select count(*)::int as count from control.idempotency_keys where key = 'expired-t10'
      `;
      expect(expiredKey[0]?.count).toBe(0);
      expect(summary.scheduledRuntimeStops).toBeGreaterThanOrEqual(1);
      expect(summary.scheduledDeletes).toBeGreaterThanOrEqual(1);

      await ctx.drainQueue();
      const stoppedRuntime = await ctx.harness.adminSql`
        select
          (select state from control.runtimes where id = ${runtime.runtimeId}) as state,
          (select current_runtime_id from control.managed_sessions where id = ${sessionId}) as current_runtime_id
      `;
      expect(stoppedRuntime[0]).toEqual({ state: 'stopped', current_runtime_id: null });
      const deletedDrive = await ctx.harness.adminSql`
        select
          (select state from control.volumes where session_id = ${deleteSessionId}) as volume_state,
          (select current_runtime_id from control.managed_sessions where id = ${deleteSessionId}) as current_runtime_id
      `;
      expect(deletedDrive[0]).toEqual({ volume_state: 'deleted', current_runtime_id: null });
      expect(ctx.harness.providers.state.getDrive(`co-vol-${deleteSessionId}`)?.deleted).toBe(true);
    });
  });

  it('handles alive heartbeat gaps, agent/Sandbox crashes, recovery_required gating, and CP failure cursor handling', async () => {
    await withT10({}, async (ctx) => {
      // Alive runtime with missing heartbeat callback: observe instead of failing.
      const aliveSession = await ctx.createReadySession();
      const aliveRuntime = await ctx.setupRuntime(aliveSession);
      const aliveTurn = await ctx.acceptMessage(aliveSession, 'alive turn');
      await ctx.drainQueue();
      await ctx.harness.adminSql`
        update control.runtimes set heartbeat_at = now() - interval '1 hour'
        where id = ${aliveRuntime.runtimeId}
      `;
      const aliveSummary = await ctx.harness.container.reaper.runOnce();
      expect(aliveSummary.errors).toEqual([]);
      expect(aliveSummary.observedAliveRuntimes).toBeGreaterThanOrEqual(1);
      const aliveState = await ctx.harness.adminSql`
        select
          (select status from control.turns where id = ${aliveTurn.id}) as turn_status,
          (select heartbeat_at > now() - interval '1 minute' from control.runtimes where id = ${aliveRuntime.runtimeId}) as heartbeat_fresh
      `;
      expect(aliveState[0]).toEqual({ turn_status: 'running', heartbeat_fresh: true });

      // Sandbox crash with an active Turn: quarantine drain fails => recovery_required, old Runtime stopped.
      await ctx.harness.providers.state.sandboxes.delete(`co-sbx-${aliveSession}`);
      await ctx.harness.adminSql`
        update control.runtimes set heartbeat_at = now() - interval '1 hour'
        where id = ${aliveRuntime.runtimeId}
      `;
      const crashSummary = await ctx.harness.container.reaper.runOnce();
      expect(crashSummary.recoveredTurns).toBeGreaterThanOrEqual(1);
      expect(crashSummary.recoveryRequiredTurns).toBeGreaterThanOrEqual(1);
      const crashed = await ctx.harness.adminSql`
        select
          (select status from control.turns where id = ${aliveTurn.id}) as turn_status,
          (select failure_reason from control.turns where id = ${aliveTurn.id}) as failure_reason,
          (select opencode_session_state from control.managed_sessions where id = ${aliveSession}) as session_state,
          (select current_runtime_id from control.managed_sessions where id = ${aliveSession}) as current_runtime_id,
          (select state from control.runtimes where id = ${aliveRuntime.runtimeId}) as runtime_state,
          (select active_turn_id from control.managed_sessions where id = ${aliveSession}) as active_turn_id
      `;
      expect(crashed[0]).toEqual({
        turn_status: 'failed',
        failure_reason: 'runtime_crashed',
        session_state: 'recovery_required',
        current_runtime_id: null,
        runtime_state: 'stopped',
        active_turn_id: null,
      });
      const blocked = await api(ctx.app, 'POST', `/v1/sessions/${aliveSession}/messages`, {
        token: ctx.harness.tokens.own_a,
        body: { text: 'blocked by recovery' },
      });
      expect(blocked.status).toBe(409);
      expect(ProblemSchema.parse(blocked.body).code).toBe('SESSION_RECOVERY_REQUIRED');
      const blockedStart = await api(
        ctx.app,
        'POST',
        `/v1/sessions/${aliveSession}/runtime/start`,
        { token: ctx.harness.tokens.own_a },
      );
      expect(blockedStart.status).toBe(409);
      expect(ProblemSchema.parse(blockedStart.body).code).toBe('SESSION_RECOVERY_REQUIRED');

      // CP timeout with confirmed cursor: old Runtime stopped first, Turn fails turn_timeout, Session stays ready.
      const timeoutSession = await ctx.createReadySession();
      const timeoutRuntime = await ctx.setupRuntime(timeoutSession);
      const timeoutTurn = await ctx.acceptMessage(timeoutSession, 'timeout turn');
      await ctx.drainQueue();
      const { opencodeSessionId } = await sessionOpcodes(ctx, timeoutSession);
      ctx.fakeAgent.reconcileResponse = {
        status: 'complete',
        reconciledAgentSeq: 0,
        execution: { outcome: 'succeeded', eventId: null },
        opencodeEndCursor: { aggregateID: opencodeSessionId, seq: 12 },
        watermark: '12',
        activeExecution: false,
        logSynced: true,
        recoveryRequired: false,
        reason: 'turn_timeout',
        error: null,
      };
      await ctx.harness.adminSql`
        update control.turns set started_at = now() - interval '2 hours' where id = ${timeoutTurn.id}
      `;
      await ctx.harness.container.reaper.runOnce();
      const timedOut = await ctx.harness.adminSql`
        select
          (select status from control.turns where id = ${timeoutTurn.id}) as turn_status,
          (select failure_reason from control.turns where id = ${timeoutTurn.id}) as failure_reason,
          (select opencode_session_state from control.managed_sessions where id = ${timeoutSession}) as session_state,
          (select current_runtime_id from control.managed_sessions where id = ${timeoutSession}) as current_runtime_id,
          (select state from control.runtimes where id = ${timeoutRuntime.runtimeId}) as runtime_state
      `;
      expect(timedOut[0]).toEqual({
        turn_status: 'failed',
        failure_reason: 'turn_timeout',
        session_state: 'ready',
        current_runtime_id: null,
        runtime_state: 'stopped',
      });
    });
  });

  it('Does not resent an unknown prompt with a new message ID; Reaper quarantine drain sets recovery_required when cursor unconfirmed', async () => {
    await withT10({}, async (ctx) => {
      const sessionId = await ctx.createReadySession();
      const runtime = await ctx.setupRuntime(sessionId);
      ctx.fakeAgent.onTurnCommand = () => ({
        status: 503,
        body: { code: 'RUNTIME_NOT_READY', title: 'RUNTIME_NOT_READY', status: 503 },
      });
      const turn = await ctx.acceptMessage(sessionId, 'unknown prompt');
      await ctx.drainQueue();
      const state = await ctx.harness.adminSql`
        select
          (select status from control.turns where id = ${turn.id}) as status,
          (select dispatch_state from control.turns where id = ${turn.id}) as dispatch_state,
          (select state from control.operations where turn_id = ${turn.id} and type = 'turn.dispatch') as op_state
      `;
      expect(state[0]).toEqual({
        status: 'pending',
        dispatch_state: 'reconciling',
        op_state: 'needs_attention',
      });
      const sendsBefore = ctx.fakeAgent.requests.filter(
        (request) => request.path === '/internal/turns',
      ).length;
      // Re-delivering the Queue message must not resend or mutate the unknown prompt.
      const duplicateMessage = ctx.harness.queue.accepted.find(
        (message) => message.payload.turnId === turn.id && message.idempotencyKey === undefined,
      );
      expect(duplicateMessage).toBeUndefined();
      const dispatchQueueMessage = ctx.harness.queue.accepted.find(
        (message) =>
          message.payload.sessionId === sessionId &&
          message.payload.turnId === turn.id &&
          message.idempotencyKey !== undefined,
      );
      if (dispatchQueueMessage) {
        const dup = await ctx.harness.container.worker.handleMessage(dispatchQueueMessage.payload);
        expect(dup.outcome).toBe('skipped');
      }
      expect(
        ctx.fakeAgent.requests.filter((request) => request.path === '/internal/turns').length,
      ).toBe(sendsBefore);

      ctx.fakeAgent.reconcileResponse = {
        status: 'error',
        reconciledAgentSeq: null,
        execution: { outcome: 'none', eventId: null },
        opencodeEndCursor: null,
        watermark: null,
        activeExecution: true,
        logSynced: false,
        recoveryRequired: true,
        reason: 'prompt_dispatch_unknown',
        error: { code: 'ACTIVE_EXECUTION_REMAINS', message: 'active' },
      };
      await ctx.harness.adminSql`
        update control.turns
        set reconcile_deadline = now() - interval '1 minute', updated_at = now() - interval '10 minutes'
        where id = ${turn.id}
      `;
      const summary = await ctx.harness.container.reaper.runOnce();
      expect(summary.recoveryRequiredTurns).toBeGreaterThanOrEqual(1);
      const failed = await ctx.harness.adminSql`
        select
          (select status from control.turns where id = ${turn.id}) as status,
          (select failure_reason from control.turns where id = ${turn.id}) as failure_reason,
          (select failure_detail from control.turns where id = ${turn.id}) as failure_detail,
          (select opencode_session_state from control.managed_sessions where id = ${sessionId}) as session_state,
          (select current_runtime_id from control.managed_sessions where id = ${sessionId}) as current_runtime_id,
          (select state from control.runtimes where id = ${runtime.runtimeId}) as runtime_state
      `;
      expect(failed[0]).toMatchObject({
        status: 'failed',
        failure_reason: 'internal_error',
        session_state: 'recovery_required',
        current_runtime_id: null,
        runtime_state: 'stopped',
      });
      expect(failed[0]?.failure_detail).toMatchObject({
        code: 'prompt_dispatch_unknown',
        recoveryRequired: true,
      });
      const blocked = await api(ctx.app, 'POST', `/v1/sessions/${sessionId}/messages`, {
        token: ctx.harness.tokens.own_a,
        body: { text: 'must block' },
      });
      expect(blocked.status).toBe(409);
      expect(ProblemSchema.parse(blocked.body).code).toBe('SESSION_RECOVERY_REQUIRED');
    });
  });

  it('schedules Reaper via Queue, tolerates duplicate queue delivery, and aborts unconfirmed via deadline', async () => {
    await withT10({}, async (ctx) => {
      // Schedule -> Queue -> worker Reaper handoff (duplicate delivery is deduped by Job key).
      const { scheduleReaperRun } = await import('../src/functions/reaper-cron.js');
      const scheduledA = await scheduleReaperRun(
        ctx.harness.container,
        new Date('2026-12-19T00:00:00Z'),
      );
      const scheduledB = await scheduleReaperRun(
        ctx.harness.container,
        new Date('2026-12-19T00:00:10Z'),
      );
      expect(scheduledA.jobId).toBe(scheduledB.jobId);
      const reaperMessages = ctx.harness.queue.accepted.filter(
        (message) => message.payload.kind === 'reaper.run',
      );
      expect(reaperMessages).toHaveLength(1);
      const reaperOutcome = await ctx.harness.container.worker.handleMessage(
        reaperMessages[0]!.payload,
      );
      expect(reaperOutcome.outcome).toBe('succeeded');

      // Abort interrupt unconfirmed: stays aborting until deadline, then Reaper terminalizes.
      const sessionId = await ctx.createReadySession();
      const runtime = await ctx.setupRuntime(sessionId);
      const turn = await ctx.acceptMessage(sessionId, 'abort unconfirmed');
      await ctx.drainQueue();
      ctx.fakeAgent.interruptMode = 'unconfirmed';
      const abort = await api<Turn>(ctx.app, 'POST', `/v1/sessions/${sessionId}/abort`, {
        token: ctx.harness.tokens.own_a,
        body: {},
      });
      expect(abort.status).toBe(202);
      await ctx.drainQueue();
      const aborting = await ctx.harness.adminSql`
        select
          (select status from control.turns where id = ${turn.id}) as status,
          (select reconcile_deadline from control.turns where id = ${turn.id}) as deadline,
          (select state from control.operations where turn_id = ${turn.id} and type = 'turn.interrupt') as op_state
      `;
      expect(aborting[0]?.status).toBe('aborting');
      expect(aborting[0]?.deadline).not.toBeNull();
      expect(aborting[0]?.op_state).toBe('succeeded');

      ctx.fakeAgent.reconcileResponse = {
        status: 'error',
        reconciledAgentSeq: null,
        execution: { outcome: 'none', eventId: null },
        opencodeEndCursor: null,
        watermark: null,
        activeExecution: true,
        logSynced: false,
        recoveryRequired: true,
        reason: 'abort_confirmation_timeout',
        error: { code: 'ACTIVE_EXECUTION_REMAINS', message: 'active' },
      };
      await ctx.harness.adminSql`
        update control.turns
        set reconcile_deadline = now() - interval '1 minute'
        where id = ${turn.id}
      `;
      await ctx.harness.container.reaper.runOnce();
      const timedOut = await ctx.harness.adminSql`
        select
          (select status from control.turns where id = ${turn.id}) as status,
          (select failure_reason from control.turns where id = ${turn.id}) as failure_reason,
          (select failure_detail from control.turns where id = ${turn.id}) as failure_detail,
          (select opencode_session_state from control.managed_sessions where id = ${sessionId}) as session_state,
          (select current_runtime_id from control.managed_sessions where id = ${sessionId}) as current_runtime_id
      `;
      expect(timedOut[0]).toMatchObject({
        status: 'failed',
        failure_reason: 'internal_error',
        session_state: 'recovery_required',
        current_runtime_id: null,
      });
      expect(timedOut[0]?.failure_detail).toMatchObject({
        code: 'abort_confirmation_timeout',
        recoveryRequired: true,
      });
      expect(runtime.runtimeId).toBeTruthy();
    });
  });
});

// Ensure unused imports remain intentionally referenced for type-only helpers.
void waitFor;
