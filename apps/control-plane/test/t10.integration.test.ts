import { describe, expect, it } from 'vitest';
import { SessionRepository, TurnRepository } from '@cloud-opencode/db';
import type { Hono } from 'hono';
import {
  generateRuntimeId,
  scopedSandboxName,
  SessionIdSchema,
  PromptAcceptedRequestSchema,
  ScopedSessionSchema,
  TurnSchema,
  type Turn,
} from '@cloud-opencode/contracts';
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

interface T10Context {
  readonly harness: TestHarness;
  readonly app: Hono<AppEnv>;
  readonly realtime: FakeRealtimeService;
  readonly fakeAgent: FakeRuntimeAgentServer;
  readonly services: ReturnType<typeof createT09Services>;
  readonly drainQueue: () => Promise<void>;
  readonly retryErrors: WorkerRetryError[];
  readonly createReadySession: () => Promise<string>;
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
    const session = ScopedSessionSchema.parse(created.body);
    await drainQueue();
    return session.id;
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
      acceptMessage,
      promptAccepted,
    });
  } finally {
    await fakeAgent.close();
    await harness.close();
  }
}

describeIntegration('T10 lifecycle / abort / stop / delete / Reaper / fault injection', () => {
  it('scoped Reaper schedules one timeout finish under concurrent scans', async () => {
    const harness = await createHarness({
      configOverrides: { sandboxTimeoutMs: 30_000, turnTimeoutMs: 25_000 },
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
      configOverrides: { sandboxTimeoutMs: 30_000, turnTimeoutMs: 25_000 },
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
  }, 15_000);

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
  }, 15_000);

  it('aborts a queued Turn without creating a Sandbox', async () => {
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
      expect(dispatchOp[0]?.state).toBe('queued');
      await ctx.drainQueue();
      expect(
        ctx.fakeAgent.requests.filter(
          (request) => request.path === '/internal/turns' && request.method === 'POST',
        ),
      ).toHaveLength(0);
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
      const sessionId = ScopedSessionSchema.parse(created.body).id;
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
        await expect(
          harness.container.worker.handleMessage(deletion.payload),
        ).rejects.toBeInstanceOf(WorkerRetryError);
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
});

// Ensure unused imports remain intentionally referenced for type-only helpers.
void waitFor;
