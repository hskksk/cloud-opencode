import { describe, expect, it, vi } from 'vitest';
import {
  ProblemSchema,
  RuntimeSchema,
  SessionSchema,
  SessionResponseSchema,
  type Runtime,
  type Session,
} from '@cloud-opencode/contracts';
import {
  claimOperation,
  completeOperation,
  DbError,
  enqueueOperationInTransaction,
  withAppOwnerScope,
  recoverExpiredLeases,
} from '@cloud-opencode/db';
import { ProviderError } from '@cloud-opencode/runtime-provider';
import { deriveRuntimeToken } from '../src/config.js';
import { createApp } from '../src/http/app.js';
import { OperationWorker, WorkerRetryError } from '../src/workers/operation-worker.js';
import { OperationLeaseLostError, type OperationHandler } from '../src/workers/handlers/types.js';
import { withOperationLease } from '../src/workers/lease.js';
import { QueueDrainer, createHarness, hasDatabase, type TestHarness } from './helpers.js';

const describeIntegration = hasDatabase ? describe : describe.skip;

async function request<T>(
  app: ReturnType<typeof createApp>,
  method: string,
  path: string,
  options: { token?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: T; headers: Headers }> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  let body: string | undefined;
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(options.body);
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
  return { status: response.status, body: parsed as T, headers: response.headers };
}

async function withHarness<T>(
  options: Parameters<typeof createHarness>[0],
  fn: (harness: TestHarness, app: ReturnType<typeof createApp>) => Promise<T>,
): Promise<T> {
  const harness = await createHarness(options);
  try {
    const app = createApp(harness.container);
    return await fn(harness, app);
  } finally {
    await harness.close();
  }
}

describeIntegration('control-plane outbox and operation worker integration', () => {
  it('deletes a scoped Drive created after the provisioning lease was lost', async () => {
    await withHarness(
      {
        configOverrides: {
          sandboxMode: 'scoped',
          sandboxTimeoutMs: 30_000,
          turnTimeoutMs: 25_000,
          workerRetryDelayMs: 0,
        },
      },
      async (harness, app) => {
        const token = harness.tokens.own_a;
        const created = await request<Session>(app, 'POST', '/v1/sessions', {
          token,
          body: { title: 'Late Drive' },
        });
        const session = SessionResponseSchema.parse(created.body);
        const [provision] = await harness.adminSql`select id from control.operations
        where session_id = ${session.id} and type = 'volume.provision'`;
        if (typeof provision?.id !== 'string') throw new Error('missing provision operation');
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const volumes = harness.providers.volumes;
        const create = volumes.create.bind(volumes);
        const injected = vi.spyOn(volumes, 'create').mockImplementation(async (input) => {
          entered.resolve();
          await release.promise;
          return create(input);
        });
        const worker = harness.container.worker;
        const first = worker.handleMessage({ operationId: provision.id });
        await entered.promise;
        try {
          await harness.adminSql`update control.operations set lease_expires_at = clock_timestamp() - interval '1 second'
          where id = ${provision.id}`;
          await recoverExpiredLeases(harness.db, 'reaper', { mode: 'requeue' });
          await request(app, 'DELETE', `/v1/sessions/${session.id}`, { token });
          const [deletion] = await harness.adminSql`select id from control.operations
          where session_id = ${session.id} and type = 'session.delete'`;
          if (typeof deletion?.id !== 'string') throw new Error('missing delete operation');
          await expect(worker.handleMessage({ operationId: deletion.id })).rejects.toBeInstanceOf(
            WorkerRetryError,
          );
          release.resolve();
          await expect(first).resolves.toMatchObject({ outcome: 'lease_lost' });
          await expect(worker.handleMessage({ operationId: deletion.id })).resolves.toMatchObject({
            outcome: 'succeeded',
          });
          const [volume] =
            await harness.adminSql`select state, provision_result from control.volumes where session_id = ${session.id}`;
          expect(volume).toEqual({ state: 'deleted', provision_result: 'created' });
          expect(injected).toHaveBeenCalledTimes(1);
        } finally {
          release.resolve();
          await first;
        }
      },
    );
  });

  it('deduplicates concurrent enqueue and permits more waits than the failure limit', async () => {
    await withHarness({}, async (harness) => {
      const ownerId = 'own_a';
      const input = { ownerId, type: 'test.wait', dedupeKey: 'same-work', maxAttempts: 1 };
      const enqueue = () =>
        withAppOwnerScope(harness.db, ownerId, (tx) => enqueueOperationInTransaction(tx, input));
      const [first, second] = await Promise.all([enqueue(), enqueue()]);
      expect(first.operation.id).toBe(second.operation.id);
      expect(first.outbox.id).toBe(second.outbox.id);
      expect([first, second].filter((result) => result.deduplicated)).toHaveLength(1);

      let waitsRemaining = 6;
      const worker = new OperationWorker({
        db: harness.db,
        workerId: 'waiting-worker',
        handlers: [
          {
            types: [input.type],
            async execute() {
              return waitsRemaining-- > 0
                ? { status: 'wait', delayMs: 0 }
                : { status: 'succeeded' };
            },
          },
        ],
      });
      const message = { operationId: first.operation.id };
      for (let wait = 0; wait < 6; wait += 1) {
        await expect(worker.handleMessage(message)).rejects.toBeInstanceOf(WorkerRetryError);
      }
      await expect(worker.handleMessage(message)).resolves.toMatchObject({ outcome: 'succeeded' });
      const [finished] = await harness.adminSql`
        select attempts, failure_count from control.operations where id = ${first.operation.id}
      `;
      expect(finished).toEqual({ attempts: 7, failure_count: 0 });
    });
  });

  it('fences a same-worker redelivery after lease expiry', async () => {
    await withHarness({}, async (harness) => {
      const { operation } = await withAppOwnerScope(harness.db, 'own_a', (tx) =>
        enqueueOperationInTransaction(tx, { ownerId: 'own_a', type: 'test.lease' }),
      );
      const entered = Promise.withResolvers<string>();
      const release = Promise.withResolvers<void>();
      let delivered = false;
      const worker = new OperationWorker({
        db: harness.db,
        workerId: 'same-worker',
        handlers: [
          {
            types: ['test.lease'],
            async execute({ workerId }) {
              if (!delivered) {
                delivered = true;
                entered.resolve(workerId);
                await release.promise;
              }
              return { status: 'succeeded' };
            },
          },
        ],
      });
      const message = { operationId: operation.id };
      const first = worker.handleMessage(message);
      try {
        const originalLease = await entered.promise;
        await harness.adminSql`update control.operations
          set lease_expires_at = clock_timestamp() - interval '1 second'
          where id = ${operation.id}`;
        const recovered = await recoverExpiredLeases(harness.db, 'reaper', { mode: 'requeue' });
        expect(recovered[0]?.failureCount).toBe(1);
        await expect(worker.handleMessage(message)).resolves.toMatchObject({
          outcome: 'succeeded',
        });
        const [row] = await harness.adminSql`select lease_owner, attempts
          from control.operations where id = ${operation.id}`;
        expect(row?.lease_owner).not.toBe(originalLease);
        expect(row?.attempts).toBe(2);
      } finally {
        release.resolve();
        await expect(first).resolves.toMatchObject({ outcome: 'lease_lost' });
      }
    });
  });

  it('recovers an interrupted immediate publish via dispatcher and dedupes duplicate delivery', async () => {
    await withHarness({ afterCommit: () => {} }, async (harness, app) => {
      const created = await request<Session>(app, 'POST', '/v1/sessions', {
        token: harness.tokens.own_a,
        body: { title: 'Interrupted' },
      });
      expect(created.status).toBe(201);
      const session = SessionSchema.parse(created.body);
      expect(harness.queue.accepted).toHaveLength(0);
      const before = await harness.adminSql`
        select id, operation_id, published_at, publish_attempts
        from control.outbox_events
      `;
      expect(before).toHaveLength(1);
      expect(before[0]?.published_at).toBeNull();
      expect(before[0]?.publish_attempts).toBe(0);
      const operationId = before[0]?.operation_id as string;

      const firstDispatch = await harness.container.dispatcher.dispatchDue();
      expect(firstDispatch).toMatchObject({ attempted: 1, published: 1, failed: 0 });
      expect(harness.queue.accepted).toHaveLength(1);
      const queued = harness.queue.accepted[0]!;
      expect(queued.idempotencyKey).toBe(operationId);
      expect(queued.payload.operationId).toBe(operationId);
      expect(queued.payload.sessionId).toBe(session.id);
      const afterPublish = await harness.adminSql`
        select published_at, publish_attempts from control.outbox_events
      `;
      expect(afterPublish[0]?.published_at).not.toBeNull();
      expect(afterPublish[0]?.publish_attempts).toBe(1);

      // Simulate a Function crash after Queue accept but before markOutboxPublished.
      await harness.adminSql`
        update control.outbox_events set published_at = null where operation_id = ${operationId}
      `;
      const secondDispatch = await harness.container.dispatcher.dispatchDue();
      expect(secondDispatch).toMatchObject({ attempted: 1, published: 1 });
      expect(harness.queue.attempts).toHaveLength(2);
      expect(harness.queue.attempts.map((item) => item.idempotencyKey)).toEqual([
        operationId,
        operationId,
      ]);
      expect(harness.queue.accepted).toHaveLength(1);

      const worker = harness.container.worker;
      const first = await worker.handleMessage(queued.payload);
      expect(first.outcome).toBe('succeeded');
      const duplicate = await worker.handleMessage(queued.payload);
      expect(duplicate.outcome).toBe('skipped');
      const rows = await harness.adminSql`
        select
          (select state from control.volumes where session_id = ${session.id}) as volume_state,
          (select state from control.operations where id = ${operationId}) as op_state,
          (select attempts from control.operations where id = ${operationId}) as attempts
      `;
      expect(rows[0]).toEqual({ volume_state: 'ready', op_state: 'succeeded', attempts: 1 });
      const drive = harness.providers.state.getDrive(`co-vol-${session.id}`);
      expect(drive?.createCount).toBe(1);
    });
  });

  it('keeps outbox unpublished when immediate publish fails and dispatcher retries', async () => {
    await withHarness({}, async (harness, app) => {
      harness.queue.failNext(new Error('queue unavailable'));
      const created = await request<Session>(app, 'POST', '/v1/sessions', {
        token: harness.tokens.own_a,
        body: { title: 'Publish failure' },
      });
      expect(created.status).toBe(201);
      expect(harness.queue.attempts).toHaveLength(1);
      expect(harness.queue.accepted).toHaveLength(0);
      const unpublished = await harness.adminSql`
        select published_at, publish_attempts, last_error from control.outbox_events
      `;
      expect(unpublished[0]?.published_at).toBeNull();
      expect(unpublished[0]?.publish_attempts).toBe(1);
      expect(typeof unpublished[0]?.last_error).toBe('string');

      const dispatch = await harness.container.dispatcher.dispatchDue();
      expect(dispatch).toMatchObject({ attempted: 1, published: 1, failed: 0 });
      expect(harness.queue.accepted).toHaveLength(1);
      const published = await harness.adminSql`
        select published_at, publish_attempts, last_error from control.outbox_events
      `;
      expect(published[0]?.published_at).not.toBeNull();
      expect(published[0]?.publish_attempts).toBe(2);
      expect(published[0]?.last_error).toBeNull();
    });
  });

  it('pre-warms runtime via worker, reuses ready runtime, and enforces owner quota', async () => {
    await withHarness(
      { configOverrides: { maxConcurrentRuntimesPerOwner: 1 } },
      async (harness, app) => {
        const sessionA = SessionSchema.parse(
          (
            await request<Session>(app, 'POST', '/v1/sessions', {
              token: harness.tokens.own_a,
              body: { title: 'A' },
            })
          ).body,
        );
        const sessionB = SessionSchema.parse(
          (
            await request<Session>(app, 'POST', '/v1/sessions', {
              token: harness.tokens.own_a,
              body: { title: 'B' },
            })
          ).body,
        );
        const sessionC = SessionSchema.parse(
          (
            await request<Session>(app, 'POST', '/v1/sessions', {
              token: harness.tokens.own_b,
              body: { title: 'C' },
            })
          ).body,
        );
        const drainer = new QueueDrainer(harness);
        await drainer.drain();
        const states = await harness.adminSql`
          select session_id, state from control.volumes order by session_id
        `;
        expect(
          (states as unknown as { state: string }[]).every((row) => row.state === 'ready'),
        ).toBe(true);

        const initialRuntime = await request<Runtime>(
          app,
          'GET',
          `/v1/sessions/${sessionA.id}/runtime`,
          { token: harness.tokens.own_a },
        );
        expect(initialRuntime.status).toBe(200);
        expect(RuntimeSchema.parse(initialRuntime.body)).toEqual({
          state: 'stopped',
          generation: null,
          sandboxSessionId: null,
          startedAt: null,
          lastActivityAt: null,
          idleDeadline: null,
          opencodeVersion: null,
        });

        const started = await request<Runtime>(
          app,
          'POST',
          `/v1/sessions/${sessionA.id}/runtime/start`,
          {
            token: harness.tokens.own_a,
            headers: { 'idempotency-key': 'idem-prewarm-0001' },
          },
        );
        expect(started.status).toBe(202);
        const startingRuntime = RuntimeSchema.parse(started.body);
        expect(startingRuntime).toMatchObject({
          state: 'starting',
          generation: 1,
          sandboxSessionId: null,
        });
        const replay = await request<Runtime>(
          app,
          'POST',
          `/v1/sessions/${sessionA.id}/runtime/start`,
          {
            token: harness.tokens.own_a,
            headers: { 'idempotency-key': 'idem-prewarm-0001' },
          },
        );
        expect(replay.status).toBe(202);
        expect(RuntimeSchema.parse(replay.body).generation).toBe(1);
        const runtimeOps = await harness.adminSql`
          select count(*)::int as count from control.operations where type = 'runtime.start'
        `;
        expect(runtimeOps[0]?.count).toBe(1);

        await drainer.drain();
        const ready = await request<Runtime>(app, 'GET', `/v1/sessions/${sessionA.id}/runtime`, {
          token: harness.tokens.own_a,
        });
        const readyRuntime = RuntimeSchema.parse(ready.body);
        expect(readyRuntime.state).toBe('ready');
        expect(readyRuntime.generation).toBe(1);
        expect(readyRuntime.sandboxSessionId).toBeTruthy();
        expect(readyRuntime.startedAt).toBeTruthy();
        expect(readyRuntime.opencodeVersion).toBe(harness.config.opencodeVersion);

        const driveName = `co-vol-${sessionA.id}`;
        const sandboxName = `co-sbx-${sessionA.id}`;
        const sandbox = harness.providers.state.getSandbox(sandboxName);
        expect(sandbox?.status).toBe('running');
        expect(sandbox?.driveName).toBe(driveName);
        expect(sandbox?.agentStarts).toHaveLength(1);
        const startEnv = sandbox?.agentStarts[0]?.env;
        expect(startEnv?.RUNTIME_TOKEN).toBe(
          deriveRuntimeToken(harness.config.runtimeTokenSecret, sessionA.id, 1),
        );
        expect(startEnv?.CONTROL_PLANE_URL).toBe(harness.config.controlPlaneUrl);
        expect(harness.providers.state.getDrive(driveName)?.currentSandboxName).toBe(sandboxName);

        const again = await request<Runtime>(
          app,
          'POST',
          `/v1/sessions/${sessionA.id}/runtime/start`,
          { token: harness.tokens.own_a },
        );
        expect(again.status).toBe(202);
        expect(RuntimeSchema.parse(again.body).state).toBe('ready');
        const runtimeOpsAfter = await harness.adminSql`
          select count(*)::int as count from control.operations where type = 'runtime.start'
        `;
        expect(runtimeOpsAfter[0]?.count).toBe(1);
        const runtimesA = await harness.adminSql`
          select count(*)::int as count from control.runtimes where session_id = ${sessionA.id}
        `;
        expect(runtimesA[0]?.count).toBe(1);

        const quota = await request(app, 'POST', `/v1/sessions/${sessionB.id}/runtime/start`, {
          token: harness.tokens.own_a,
        });
        expect(quota.status).toBe(429);
        expect(quota.headers.get('retry-after')).toBeTruthy();
        const quotaProblem = ProblemSchema.parse(quota.body);
        expect(quotaProblem.code).toBe('RATE_LIMITED');
        const runtimesB = await harness.adminSql`
          select count(*)::int as count from control.runtimes where session_id = ${sessionB.id}
        `;
        expect(runtimesB[0]?.count).toBe(0);

        const otherOwner = await request<Runtime>(
          app,
          'POST',
          `/v1/sessions/${sessionC.id}/runtime/start`,
          { token: harness.tokens.own_b },
        );
        expect(otherOwner.status).toBe(202);
        expect(RuntimeSchema.parse(otherOwner.body)).toMatchObject({
          state: 'starting',
          generation: 1,
        });
      },
    );
  });

  it('retries transient runtime start failures and fences expired worker leases', async () => {
    await withHarness({}, async (harness, app) => {
      const session = SessionSchema.parse(
        (
          await request<Session>(app, 'POST', '/v1/sessions', {
            token: harness.tokens.own_a,
            body: { title: 'Retry' },
          })
        ).body,
      );
      const drainer = new QueueDrainer(harness);
      await drainer.drain();
      harness.providers.state.agentStartFailure = new ProviderError(
        'PROVIDER_API_ERROR',
        'injected transient failure',
        { retryable: true },
      );
      const started = await request<Runtime>(
        app,
        'POST',
        `/v1/sessions/${session.id}/runtime/start`,
        { token: harness.tokens.own_a },
      );
      expect(started.status).toBe(202);
      const runtimeMessage = harness.queue.accepted[harness.queue.accepted.length - 1]!;
      await expect(
        harness.container.worker.handleMessage(runtimeMessage.payload),
      ).rejects.toBeInstanceOf(WorkerRetryError);
      const failedState = await harness.adminSql`
        select
          (select state from control.runtimes where session_id = ${session.id}) as runtime_state,
          (select state from control.operations where id = ${runtimeMessage.idempotencyKey}) as op_state,
          (select attempts from control.operations where id = ${runtimeMessage.idempotencyKey}) as attempts
      `;
      expect(failedState[0]).toEqual({
        runtime_state: 'starting',
        op_state: 'queued',
        attempts: 1,
      });

      harness.providers.state.agentStartFailure = null;
      await harness.adminSql`
        update control.operations set available_at = now() - interval '1 second'
        where id = ${runtimeMessage.idempotencyKey}
      `;
      // Re-queue the same operationId; the worker claims it and completes idempotently.
      const retried = await harness.container.worker.handleMessage(runtimeMessage.payload);
      expect(retried.outcome).toBe('succeeded');
      const finalState = await harness.adminSql`
        select
          (select state from control.runtimes where session_id = ${session.id}) as runtime_state,
          (select state from control.operations where id = ${runtimeMessage.idempotencyKey}) as op_state,
          (select attempts from control.operations where id = ${runtimeMessage.idempotencyKey}) as attempts
      `;
      expect(finalState[0]).toEqual({
        runtime_state: 'ready',
        op_state: 'succeeded',
        attempts: 2,
      });
    });

    await withHarness({ configOverrides: { workerMaxAttempts: 1 } }, async (harness, app) => {
      const session = SessionSchema.parse(
        (
          await request<Session>(app, 'POST', '/v1/sessions', {
            token: harness.tokens.own_a,
            body: { title: 'Exhausted' },
          })
        ).body,
      );
      await new QueueDrainer(harness).drain();
      harness.providers.state.agentStartFailure = new ProviderError(
        'PROVIDER_API_ERROR',
        'permanent failure',
        { retryable: true },
      );
      await request(app, 'POST', `/v1/sessions/${session.id}/runtime/start`, {
        token: harness.tokens.own_a,
      });
      const message = harness.queue.accepted[harness.queue.accepted.length - 1]!;
      const outcome = await harness.container.worker.handleMessage(message.payload);
      expect(outcome.outcome).toBe('needs_attention');
      const rows = await harness.adminSql`
          select
            (select state from control.runtimes where session_id = ${session.id}) as runtime_state,
            (select state from control.operations where id = ${message.idempotencyKey}) as op_state
        `;
      expect(rows[0]).toEqual({ runtime_state: 'error', op_state: 'needs_attention' });
    });
  });

  it('serializes duplicate queue delivery with worker leases and fences stale workers', async () => {
    let release!: () => void;
    const blocker = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let calls = 0;
    const blockingHandler: OperationHandler = {
      types: ['volume.provision'],
      async execute() {
        calls += 1;
        entered();
        await blocker;
        return { status: 'succeeded' };
      },
    };
    await withHarness({ extraHandlers: [blockingHandler] }, async (harness, app) => {
      const created = await request<Session>(app, 'POST', '/v1/sessions', {
        token: harness.tokens.own_a,
        body: { title: 'Lease' },
      });
      expect(created.status).toBe(201);
      const outbox = await harness.adminSql`
        select operation_id from control.outbox_events
      `;
      const operationId = outbox[0]?.operation_id as string;
      const payload = { operationId };

      const worker1 = harness.container.worker;
      const worker2 = new OperationWorker({
        db: harness.db,
        workerId: 'wrk_test_b',
        handlers: [blockingHandler],
        leaseSeconds: 60,
        retryDelayMs: 0,
      });
      const run1 = worker1.handleMessage(payload);
      await enteredPromise;
      const duplicate = await worker2.handleMessage(payload);
      expect(duplicate.outcome).toBe('skipped');
      release();
      const result1 = await run1;
      expect(result1.outcome).toBe('succeeded');
      expect(calls).toBe(1);

      // Lease fencing on a second operation: an expired lease is recovered and
      // re-claimed, then the old worker cannot complete or mutate under lease.
      const second = await request<Session>(app, 'POST', '/v1/sessions', {
        token: harness.tokens.own_a,
        body: { title: 'Fencing' },
      });
      expect(second.status).toBe(201);
      const secondOps = await harness.adminSql`
        select id, owner_id from control.operations
        where session_id = ${SessionSchema.parse(second.body).id}
      `;
      const opId = secondOps[0]?.id as string;
      const ownerId = secondOps[0]?.owner_id as string;
      const claimedByA = await claimOperation(harness.db, 'wrk_a', {
        operationId: opId,
        leaseSeconds: 60,
      });
      expect(claimedByA?.state).toBe('running');
      expect(claimedByA?.attempts).toBe(1);
      expect(await claimOperation(harness.db, 'wrk_b', { operationId: opId })).toBeNull();

      await harness.adminSql`
        update control.operations set lease_expires_at = now() - interval '1 minute'
        where id = ${opId}
      `;
      const recovered = await recoverExpiredLeases(harness.db, 'wrk_b', {
        mode: 'requeue',
        retryDelayMs: 0,
        headroomMs: 0,
        limit: 5,
      });
      expect(recovered.map((row) => row.id)).toContain(opId);
      await harness.adminSql`
        update control.operations set available_at = now() - interval '1 second'
        where id = ${opId}
      `;
      const claimedByB = await claimOperation(harness.db, 'wrk_b', {
        operationId: opId,
        leaseSeconds: 60,
      });
      expect(claimedByB?.state).toBe('running');
      expect(claimedByB?.leaseOwner).toBe('wrk_b');
      expect(claimedByB?.attempts).toBe(2);

      await expect(
        completeOperation(harness.db, {
          ownerId,
          workerId: 'wrk_a',
          operationId: opId,
          state: 'succeeded',
        }),
      ).rejects.toMatchObject({ code: 'OPERATION_LEASE_MISMATCH' } satisfies Partial<DbError>);
      await expect(
        withOperationLease(
          harness.db,
          { ownerId, workerId: 'wrk_a', operationId: opId },
          async () => undefined,
        ),
      ).rejects.toBeInstanceOf(OperationLeaseLostError);
      const done = await completeOperation(harness.db, {
        ownerId,
        workerId: 'wrk_b',
        operationId: opId,
        state: 'succeeded',
      });
      expect(done.state).toBe('succeeded');
    });
  });

  it('runs the T10 session.delete handler and removes Drive while keeping a deleting tombstone', async () => {
    await withHarness({}, async (harness, app) => {
      const created = await request<Session>(app, 'POST', '/v1/sessions', {
        token: harness.tokens.own_a,
        body: { title: 'Delete with handler' },
      });
      const sessionId = SessionSchema.parse(created.body).id;
      const deleted = await request<Session>(app, 'DELETE', `/v1/sessions/${sessionId}`, {
        token: harness.tokens.own_a,
      });
      expect(deleted.status).toBe(202);
      await new QueueDrainer(harness).drain();
      const drive = harness.providers.state.getDrive(`co-vol-${sessionId}`);
      expect(drive === undefined || drive.deleted).toBe(true);
      const rows = await harness.adminSql`
        select state, last_error from control.operations where type = 'session.delete'
      `;
      expect(rows[0]?.state).toBe('succeeded');
      expect(rows[0]?.last_error).toBeNull();
      const session = await request<Session>(app, 'GET', `/v1/sessions/${sessionId}`, {
        token: harness.tokens.own_a,
      });
      expect(SessionSchema.parse(session.body).phase).toBe('deleting');
    });
  });
});
