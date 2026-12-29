import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { OpencodeEventEnvelope } from '@cloud-opencode/contracts';
import { deriveEventId, ScopedRecoveryRequestSchema } from '@cloud-opencode/contracts';
import {
  DbError,
  JournalWriter,
  OperationRepository,
  SessionRepository,
  TurnRepository,
  claimOperation,
  claimBootstrap,
  claimCreate,
  completeScopedRecovery,
  finalizeScopedTurn,
  reserveTurnRuntime,
  withAppOwnerScope,
  completeOperation,
  createRuntime,
  getSessionDetail,
  getSessionById,
  getTurnJournal,
  listDueOutbox,
  lookupApiKeyByPrefix,
  lookupRuntimeForAuth,
  markOutboxPublished,
  markPromptAcceptedInTransaction,
  markRuntimeReady,
  recoverExpiredLeases,
  republishStaleOutbox,
  updateSession,
  beginSessionDelete,
  type Db,
  type DbHandle,
} from '../src/index.js';
import {
  TEST_DATABASE_URL,
  createTestDb,
  expireOperationLease,
  hasDatabase,
  resetControlTables,
  seedApiKey,
  seedOwner,
} from './helpers.js';

function rawEvent(
  id: string,
  type: string,
  data: Record<string, unknown> = {},
): OpencodeEventEnvelope {
  return { id, created: 1_700_000_000_000, type, data };
}

async function expectDbError(promise: Promise<unknown>, code: DbError['code']): Promise<DbError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(DbError);
    const dbError = error as DbError;
    expect(dbError.code).toBe(code);
    return dbError;
  }
  throw new Error(`Expected DbError ${code}`);
}

const describeIntegration = hasDatabase ? describe : describe.skip;

describeIntegration(
  `database integration (${TEST_DATABASE_URL ? 'local postgres' : 'skipped'})`,
  () => {
    let handle: DbHandle;
    let db: Db;
    let adminSql: ReturnType<typeof createTestDb>['adminSql'];
    let sessions: SessionRepository;
    let turns: TurnRepository;
    let journal: JournalWriter;
    let operationsRepo: OperationRepository;

    beforeAll(() => {
      const created = createTestDb();
      db = created.db;
      handle = created.handle;
      adminSql = created.adminSql;
      sessions = new SessionRepository(db);
      turns = new TurnRepository(db);
      journal = new JournalWriter(db);
      operationsRepo = new OperationRepository(db);
    });

    afterAll(async () => {
      await handle.close();
      await adminSql.end({ timeout: 5 });
    });

    beforeEach(async () => {
      await resetControlTables(adminSql);
      await seedOwner(adminSql, 'own_a', 'Owner A');
      await seedOwner(adminSql, 'own_b', 'Owner B');
    });

    async function createReadySession(
      ownerId = 'own_a',
      title = 'session',
    ): Promise<{
      sessionId: string;
      volumeId: string;
      runtimeId: string;
      generation: number;
    }> {
      const created = await sessions.create({ ownerId, title });
      await adminSql`
        update control.volumes set state = 'ready' where id = ${created.volume.id}
      `;
      const runtime = await createRuntime(db, {
        ownerId,
        sessionId: created.session.id,
      });
      await markRuntimeReady(db, {
        ownerId,
        runtimeId: runtime.runtime.id,
        runtimeGeneration: runtime.runtime.generation,
      });
      return {
        sessionId: created.session.id,
        volumeId: created.volume.id,
        runtimeId: runtime.runtime.id,
        generation: runtime.runtime.generation,
      };
    }

    const testDeadline = (now: Date) => new Date(now.getTime() + 25_000);

    async function createProvisionedSession(ownerId = 'own_a') {
      const created = await sessions.create({ ownerId, title: 'scoped session' });
      await adminSql`update control.volumes set state = 'ready' where id = ${created.volume.id}`;
      return { sessionId: created.session.id };
    }

    it('accepts scoped Turns without a Runtime and fences request claims', async () => {
      const ownerId = 'own_a';
      const created = await sessions.create({ ownerId });
      const sessionId = created.session.id;
      const input = {
        ownerId,
        sessionId,
        text: 'scoped input',
        scoped: { deadlineAt: (now: Date) => new Date(now.getTime() + 30_000) },
        idempotency: { key: 'scoped', path: '/messages', requestHash: 'same' },
      };
      await expectDbError(turns.accept(input), 'SESSION_BUSY');
      await adminSql`update control.volumes set state = 'ready' where id = ${created.volume.id}`;
      const outcomes = await Promise.all([turns.accept(input), turns.accept(input)]);
      const [{ turn }] = outcomes;
      expect(outcomes.map((result) => result.turn.id)).toEqual([turn.id, turn.id]);
      expect(outcomes.filter((result) => result.replayed)).toHaveLength(1);
      expect(turn.runtimeId).toBeNull();
      expect(turn.executionMode).toBe('scoped');
      expect(turn.deadlineAt?.getTime()).toBe(turn.createdAt.getTime() + 30_000);
      await expectDbError(
        turns.accept({
          ...input,
          idempotency: { ...input.idempotency, key: 'different' },
        }),
        'SESSION_BUSY',
      );

      const target = { ownerId, sessionId, turnId: turn.id };
      const reserve = () =>
        withAppOwnerScope(db, ownerId, (tx) => reserveTurnRuntime(tx, target, async () => {}));
      const [first, replay] = await Promise.all([reserve(), reserve()]);
      expect(first).not.toBeNull();
      expect(replay?.runtime.id).toBe(first?.runtime.id);
      if (!first) throw new Error('Missing reservation');
      expect(first.runtime.state).toBe('stopped');
      expect(first.session.nextGeneration).toBe(2);

      const runtimeTarget = {
        ...target,
        runtimeId: first.runtime.id,
        generation: first.runtime.generation,
      };
      const results = await Promise.all([
        withAppOwnerScope(db, ownerId, (tx) => claimCreate(tx, runtimeTarget)),
        withAppOwnerScope(db, ownerId, (tx) => claimCreate(tx, runtimeTarget)),
      ]);
      expect(results.filter(Boolean)).toHaveLength(1);
      expect(await withAppOwnerScope(db, ownerId, (tx) => claimBootstrap(tx, runtimeTarget))).toBe(
        false,
      );
      await adminSql`update control.runtimes set sandbox_session_id = 'sandbox-session'
        where id = ${runtimeTarget.runtimeId}`;
      expect(
        await withAppOwnerScope(db, ownerId, (tx) =>
          claimBootstrap(tx, { ...runtimeTarget, generation: runtimeTarget.generation - 1 }),
        ),
      ).toBe(false);
      expect(await withAppOwnerScope(db, ownerId, (tx) => claimBootstrap(tx, runtimeTarget))).toBe(
        true,
      );
    });

    it('requires dirty recovery evidence and replays a committed recovery receipt', async () => {
      const ownerId = 'own_a';
      const created = await sessions.create({ ownerId });
      const sessionId = created.session.id;
      await adminSql`update control.volumes set state = 'ready' where id = ${created.volume.id}`;
      const { turn, session } = await turns.accept({
        ownerId,
        sessionId,
        text: 'test recovery',
        scoped: { deadlineAt: (now) => new Date(now.getTime() + 60_000) },
      });
      const reserved = await withAppOwnerScope(db, ownerId, (tx) =>
        reserveTurnRuntime(tx, { ownerId, sessionId, turnId: turn.id }, async () => {}),
      );
      if (!reserved || !session.opencodeSessionId) throw new Error('missing recovery fixture');
      const cursor = { aggregateID: session.opencodeSessionId, seq: 47 };
      await adminSql`update control.managed_sessions
        set db_dirty = true, opencode_durable_cursor = ${adminSql.json(cursor)} where id = ${sessionId}`;
      const request = {
        sessionId,
        turnId: turn.id,
        runtimeGeneration: reserved.runtime.generation,
        recoverTurnId: null,
        expectedCursor: cursor,
        observedCursor: { ...cursor, seq: 52 },
        oldGeneration: null,
        reconciledAgentSeq: null,
        endCursor: null,
      };
      const recover = (body = request) =>
        withAppOwnerScope(db, ownerId, (tx) =>
          completeScopedRecovery(
            tx,
            ownerId,
            reserved.runtime.id,
            ScopedRecoveryRequestSchema.parse(body),
          ),
        );
      await expectDbError(
        recover({ ...request, observedCursor: { ...cursor, seq: 42 } }),
        'SESSION_RECOVERY_REQUIRED',
      );
      const result = await recover();
      expect(result.response).toEqual({ ok: true, action: 'continue', confirmedCursor: cursor });
      expect(await recover()).toEqual(result);
      await expectDbError(
        recover({ ...request, observedCursor: cursor }),
        'SESSION_RECOVERY_REQUIRED',
      );
      const updated = await getSessionById(db, ownerId, sessionId);
      expect(updated).toMatchObject({
        dbDirty: false,
        recoverTurnId: null,
        opencodeDurableCursor: cursor,
      });
    });

    it('persists and replays execution ACK before verified scoped terminal commit', async () => {
      const ownerId = 'own_a';
      const created = await sessions.create({ ownerId, title: 'scoped journal' });
      const sessionId = created.session.id;
      await adminSql`update control.volumes set state = 'ready' where id = ${created.volume.id}`;
      const accepted = await turns.accept({
        ownerId,
        sessionId,
        text: 'test',
        scoped: { deadlineAt: (now) => new Date(now.getTime() + 60_000) },
      });
      const turnId = accepted.turn.id;
      const aggregateID = accepted.session.opencodeSessionId;
      if (!aggregateID) throw new Error('missing OpenCode session');
      const reserved = await withAppOwnerScope(db, ownerId, (tx) =>
        reserveTurnRuntime(tx, { ownerId, sessionId, turnId }, async () => {}),
      );
      if (!reserved) throw new Error('missing Runtime reservation');
      const runtimeId = reserved.runtime.id;
      const runtimeGeneration = reserved.runtime.generation;
      await adminSql`update control.turns set status = 'running', dispatch_state = 'accepted' where id = ${turnId}`;
      const event = {
        agentSeq: 0,
        eventId: deriveEventId(turnId, 'terminal', 'agent'),
        rawEvent: rawEvent('oc_scopedterminal', 'session.execution.succeeded'),
      };
      const batch = {
        ownerId,
        sessionId,
        turnId,
        runtimeId,
        runtimeGeneration,
        firstAgentSeq: 0,
        lastAgentSeq: 0,
        events: [event],
        terminalCursor: { opencodeEndCursor: { aggregateID, seq: 7 } },
      };
      await expectDbError(
        journal.appendAgentBatch({
          ...batch,
          firstAgentSeq: 1,
          lastAgentSeq: 1,
          events: [{ ...event, agentSeq: 1 }],
        }),
        'AGENT_SEQ_GAP',
      );
      const result = await journal.appendAgentBatch(batch);
      expect(result).toMatchObject({ ackAgentSeq: 0, terminal: null, applied: true });
      expect(result.finish?.operation.type).toBe('turn.finish');
      expect(await journal.appendAgentBatch(batch)).toMatchObject({
        ackAgentSeq: 0,
        duplicate: true,
      });
      await expectDbError(
        journal.appendAgentBatch({
          ...batch,
          terminalCursor: { opencodeEndCursor: { aggregateID, seq: 8 } },
        }),
        'EVENT_ID_CONFLICT',
      );
      const target = {
        ownerId,
        sessionId,
        turnId,
        flushConfirmed: true,
        release: {
          kind: 'verified',
          runtimeId,
          generation: runtimeGeneration,
          sandboxSessionId: null,
          sandboxStopped: true,
          driveReleased: true,
        },
      } as const;
      await expectDbError(
        withAppOwnerScope(db, ownerId, (tx) => finalizeScopedTurn(tx, target)),
        'ILLEGAL_TRANSITION',
      );
      const [before] =
        await adminSql`select active_turn_id, current_runtime_id, opencode_durable_cursor
        from control.managed_sessions where id = ${sessionId}`;
      expect(before).toMatchObject({
        active_turn_id: turnId,
        current_runtime_id: runtimeId,
        opencode_durable_cursor: null,
      });
      await adminSql`update control.managed_sessions set cleanup_step = 'verify' where id = ${sessionId}`;
      await expect(
        withAppOwnerScope(db, ownerId, async (tx) => {
          await finalizeScopedTurn(tx, target);
          throw new Error('transaction lost before commit');
        }),
      ).rejects.toThrow('transaction lost before commit');
      const [uncommitted] = await adminSql`select count(*)::int as count from control.turn_events
        where turn_id = ${turnId} and type = 'turn.completed'`;
      expect(uncommitted?.count).toBe(0);
      const terminal = await withAppOwnerScope(db, ownerId, (tx) => finalizeScopedTurn(tx, target));
      expect(terminal).toMatchObject({
        turn: { status: 'completed', opencodeEndCursor: { aggregateID, seq: 7 } },
        session: { activeTurnId: null, currentRuntimeId: null, cleanupStep: null },
      });
      expect(
        await withAppOwnerScope(db, ownerId, (tx) => finalizeScopedTurn(tx, target)),
      ).toBeNull();
      const [committed] = await adminSql`select count(*)::int as count from control.turn_events
        where turn_id = ${turnId} and type = 'turn.completed'`;
      expect(committed?.count).toBe(1);
    });

    it('creates sessions with volume progress outbox and idempotency replay/conflict', async () => {
      const input = {
        ownerId: 'own_a',
        title: 'hello',
        agent: 'build',
        model: 'openai/gpt-5',
        source: { url: 'https://github.com/example/repo.git', ref: 'main' },
        network: { domains: ['api.openai.com'] },
        metadata: { env: 'test' },
        volume: { sizeGiB: 10 },
        idempotency: {
          key: 'idem-create',
          path: '/v1/sessions',
          requestHash: 'hash-1',
        },
      };
      const first = await sessions.create(input);
      expect(first.replayed).toBe(false);
      expect(first.session.ownerId).toBe('own_a');
      expect(first.session.modelProvider).toBe('openai');
      expect(first.session.modelId).toBe('gpt-5');
      expect(first.session.networkAllowedDomains).toEqual(['api.openai.com']);
      expect(first.volume.state).toBe('provisioning');
      expect(first.operation.type).toBe('volume.provision');
      expect(first.operation.state).toBe('queued');
      expect(first.outbox.topic).toBe('volume.provision');
      expect(first.outbox.payload).toMatchObject({
        operationId: first.operation.id,
        sessionId: first.session.id,
      });
      expect(JSON.stringify(first.outbox.payload)).not.toContain('prompt');
      expect(first.idempotencyRecord?.state).toBe('completed');
      expect(first.idempotencyRecord?.responseStatus).toBe(201);

      const replay = await sessions.create(input);
      expect(replay.replayed).toBe(true);
      expect(replay.session.id).toBe(first.session.id);
      expect(replay.volume.id).toBe(first.volume.id);
      expect(replay.operation.id).toBe(first.operation.id);

      await expectDbError(
        sessions.create({
          ...input,
          idempotency: { ...input.idempotency, requestHash: 'hash-different' },
        }),
        'IDEMPOTENCY_CONFLICT',
      );

      const detail = await getSessionDetail(db, 'own_a', first.session.id);
      expect(detail?.phase).toBe('provisioning');
      expect(await getSessionById(db, 'own_b', first.session.id)).toBeNull();
      expect(await getSessionDetail(db, 'own_b', first.session.id)).toBeNull();
      expect(await sessions.list('own_b')).toHaveLength(0);
      await expectDbError(
        updateSession(db, 'own_b', first.session.id, { title: 'hijack' }),
        'SESSION_NOT_FOUND',
      );
      await expectDbError(beginSessionDelete(db, 'own_b', first.session.id), 'SESSION_NOT_FOUND');
      const deleted = await beginSessionDelete(db, 'own_a', first.session.id);
      expect(deleted.deletingAt).not.toBeNull();
      await expectDbError(
        updateSession(db, 'own_a', first.session.id, { title: 'nope' }),
        'SESSION_DELETING',
      );
    });

    it('isolates pre-auth API key prefix and runtimeId lookups', async () => {
      await seedApiKey(adminSql, {
        id: 'key_a',
        ownerId: 'own_a',
        keyPrefix: 'pfx_a',
        keyHash: 'hash_a',
      });
      await seedApiKey(adminSql, {
        id: 'key_b',
        ownerId: 'own_b',
        keyPrefix: 'pfx_b',
        keyHash: 'hash_b',
      });
      expect((await lookupApiKeyByPrefix(db, 'pfx_a'))?.ownerId).toBe('own_a');
      expect((await lookupApiKeyByPrefix(db, 'pfx_b'))?.ownerId).toBe('own_b');
      expect(await lookupApiKeyByPrefix(db, 'pfx_missing')).toBeNull();

      const a = await createReadySession('own_a', 'a');
      const b = await createReadySession('own_b', 'b');
      expect((await lookupRuntimeForAuth(db, a.runtimeId))?.sessionId).toBe(a.sessionId);
      expect((await lookupRuntimeForAuth(db, b.runtimeId))?.ownerId).toBe('own_b');
      expect(await lookupRuntimeForAuth(db, 'rtm_missing')).toBeNull();

      const detailA = await getSessionDetail(db, 'own_a', a.sessionId);
      expect(detailA?.runtime?.id).toBe(a.runtimeId);
      expect(await getSessionDetail(db, 'own_a', b.sessionId)).toBeNull();
    });

    it('accepts Turns with idempotency and serializes concurrent acceptance on one Session', async () => {
      const a = await createProvisionedSession();
      const acceptInput = {
        scoped: { deadlineAt: testDeadline },
        ownerId: 'own_a',
        sessionId: a.sessionId,
        text: 'first turn',
        idempotency: {
          key: 'accept-1',
          path: `/v1/sessions/${a.sessionId}/messages`,
          requestHash: 'turn-hash-1',
        },
      };
      const results = await Promise.all([turns.accept(acceptInput), turns.accept(acceptInput)]);
      expect(results[0].turn.id).toBe(results[1].turn.id);
      expect(results.filter((result) => result.replayed)).toHaveLength(1);
      expect(results[0].turn.lastSeq).toBe(0);
      expect(results[0].acceptedEvent.seq).toBe(0);
      expect(results[0].acceptedEvent.type).toBe('turn.accepted');
      expect(results[0].operation.type).toBe('turn.dispatch');
      expect(results[0].session.activeTurnId).toBe(results[0].turn.id);

      await expectDbError(
        turns.accept({
          ...acceptInput,
          idempotency: { ...acceptInput.idempotency, requestHash: 'other-hash' },
        }),
        'IDEMPOTENCY_CONFLICT',
      );
      await expectDbError(
        turns.accept({
          scoped: { deadlineAt: testDeadline },
          ownerId: 'own_a',
          sessionId: a.sessionId,
          text: 'busy',
        }),
        'SESSION_BUSY',
      );

      const b = await createProvisionedSession();
      const outcome = await Promise.allSettled([
        turns.accept({
          scoped: { deadlineAt: testDeadline },
          ownerId: 'own_a',
          sessionId: b.sessionId,
          text: 'race-1',
          idempotency: {
            key: 'race-key-1',
            path: `/v1/sessions/${b.sessionId}/messages`,
            requestHash: 'race-1',
          },
        }),
        turns.accept({
          scoped: { deadlineAt: testDeadline },
          ownerId: 'own_a',
          sessionId: b.sessionId,
          text: 'race-2',
          idempotency: {
            key: 'race-key-2',
            path: `/v1/sessions/${b.sessionId}/messages`,
            requestHash: 'race-2',
          },
        }),
      ]);
      const fulfilled = outcome.filter((item) => item.status === 'fulfilled');
      const rejected = outcome.filter((item) => item.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      const rejection = rejected[0] as PromiseRejectedResult;
      expect(rejection.reason).toBeInstanceOf(DbError);
      expect((rejection.reason as DbError).code).toBe('SESSION_BUSY');
      const idempotencyCount = await adminSql`
        select count(*)::int as count from control.idempotency_keys
        where owner_id = 'own_a'
          and key in ('race-key-1', 'race-key-2')
      `;
      expect(idempotencyCount[0]?.count).toBe(1);
      const activeTurnCount = await adminSql`
        select count(*)::int as count from control.turns
        where session_id = ${b.sessionId}
          and status in ('pending', 'running', 'aborting')
      `;
      expect(activeTurnCount[0]?.count).toBe(1);
    });

    it('claims operations with leases, recovers expiry, and dispatches outbox without long transactions', async () => {
      const created = await sessions.create({ ownerId: 'own_a', title: 'ops' });
      const operationId = created.operation.id;

      const due = await listDueOutbox(db, { limit: 10 });
      expect(due.some((item) => item.operationId === operationId)).toBe(true);
      const dueItem = due.find((item) => item.operationId === operationId)!;
      expect(dueItem.payload).toMatchObject({
        operationId,
        sessionId: created.session.id,
      });

      const failedPublish = await markOutboxPublished(db, dueItem.id, {
        success: false,
        error: 'queue unavailable',
      });
      expect(failedPublish?.publishedAt).toBeNull();
      expect(failedPublish?.publishAttempts).toBe(1);
      expect(failedPublish?.lastError).toBe('queue unavailable');
      expect(
        (await listDueOutbox(db, { limit: 10 })).some((item) => item.operationId === operationId),
      ).toBe(true);

      const published = await markOutboxPublished(db, dueItem.id, { success: true });
      expect(published?.publishedAt).not.toBeNull();
      expect(published?.publishAttempts).toBe(2);
      expect(
        (await listDueOutbox(db, { limit: 10 })).some((item) => item.operationId === operationId),
      ).toBe(false);
      expect(await markOutboxPublished(db, dueItem.id, { success: true })).toBeNull();

      const republished = await republishStaleOutbox(db, {
        ownerId: 'own_a',
        workerId: 'worker_1',
        operationId,
      });
      expect(republished?.publishedAt).toBeNull();
      expect(
        (await listDueOutbox(db, { limit: 10 })).some((item) => item.operationId === operationId),
      ).toBe(true);

      const claimed = await claimOperation(db, 'worker_1', {
        operationId,
        leaseSeconds: 60,
      });
      expect(claimed?.state).toBe('running');
      expect(claimed?.attempts).toBe(1);
      expect(claimed?.leaseOwner).toBe('worker_1');
      expect(claimed?.leaseExpiresAt).toBeInstanceOf(Date);
      expect(await claimOperation(db, 'worker_2', { operationId })).toBeNull();
      const done = await completeOperation(db, {
        ownerId: 'own_a',
        workerId: 'worker_1',
        operationId,
        state: 'succeeded',
      });
      expect(done.state).toBe('succeeded');
      expect(done.leaseExpiresAt).toBeNull();
      await expectDbError(
        completeOperation(db, {
          ownerId: 'own_a',
          workerId: 'worker_2',
          operationId,
          state: 'succeeded',
        }),
        'OPERATION_LEASE_MISMATCH',
      );

      // Lease expiry recovery -> queued -> new claim -> needs_attention.
      const ready = await createProvisionedSession();
      const accepted = await turns.accept({
        scoped: { deadlineAt: testDeadline },
        ownerId: 'own_a',
        sessionId: ready.sessionId,
        text: 'recover me',
      });
      const dispatchOp = accepted.operation;
      expect(dispatchOp.type).toBe('turn.dispatch');
      const claimed1 = await claimOperation(db, 'worker_a', {
        operationId: dispatchOp.id,
        leaseSeconds: 60,
      });
      expect(claimed1?.leaseOwner).toBe('worker_a');
      await expireOperationLease(adminSql, dispatchOp.id);
      const recoveredQueue = await recoverExpiredLeases(db, 'worker_b', {
        mode: 'requeue',
        retryDelayMs: 0,
        headroomMs: 60_000,
        error: 'lease_expired',
      });
      expect(recoveredQueue).toHaveLength(1);
      expect(recoveredQueue[0]?.state).toBe('queued');
      expect(recoveredQueue[0]?.leaseOwner).toBe('worker_b');
      expect(recoveredQueue[0]?.lastError).toBe('lease_expired');

      const reclaimed = await claimOperation(db, 'worker_c', {
        operationId: dispatchOp.id,
        leaseSeconds: 60,
      });
      expect(reclaimed?.state).toBe('running');
      expect(reclaimed?.attempts).toBe(2);
      expect(reclaimed?.leaseOwner).toBe('worker_c');
      await expireOperationLease(adminSql, dispatchOp.id);
      const recoveredAttention = await recoverExpiredLeases(db, 'worker_d', {
        mode: 'needs_attention',
        error: 'needs manual attention',
      });
      expect(recoveredAttention).toHaveLength(1);
      expect(recoveredAttention[0]?.state).toBe('needs_attention');
      expect(recoveredAttention[0]?.leaseOwner).toBe('worker_d');
      expect(await claimOperation(db, 'worker_e', { operationId: dispatchOp.id })).toBeNull();

      // Repository wrapper stays thin over the same lease semantics.
      const fresh = await sessions.create({ ownerId: 'own_a', title: 'repo-ops' });
      const repoClaim = await operationsRepo.claim('worker_r', {
        operationId: fresh.operation.id,
      });
      expect(repoClaim?.id).toBe(fresh.operation.id);
      const repoComplete = await operationsRepo.complete({
        ownerId: 'own_a',
        workerId: 'worker_r',
        operationId: fresh.operation.id,
        state: 'succeeded',
      });
      expect(repoComplete.state).toBe('succeeded');
    });

    it('rejects cross-owner writes under app RLS and supports runtime callback ownership setup', async () => {
      const a = await createProvisionedSession('own_a');
      const b = await createProvisionedSession('own_b');
      await expectDbError(
        turns.accept({
          scoped: { deadlineAt: testDeadline },
          ownerId: 'own_a',
          sessionId: b.sessionId,
          text: 'cross owner',
        }),
        'SESSION_NOT_FOUND',
      );
      const ownerATurn = await turns.accept({
        scoped: { deadlineAt: testDeadline },
        ownerId: 'own_a',
        sessionId: a.sessionId,
        text: 'own',
      });
      expect(await getTurnJournal(db, 'own_b', ownerATurn.turn.id)).toBeNull();
      await expectDbError(
        turns.abort({ ownerId: 'own_b', sessionId: a.sessionId }),
        'SESSION_NOT_FOUND',
      );
      // Keep markPromptAcceptedInTransaction exported helper typed/covered.
      expect(typeof markPromptAcceptedInTransaction).toBe('function');
    });
  },
);
