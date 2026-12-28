import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { OpencodeEventEnvelope } from '@cloud-opencode/contracts';
import { deriveEventId, ScopedRecoveryRequestSchema } from '@cloud-opencode/contracts';
import {
  DbError,
  JournalWriter,
  OperationRepository,
  ReconciliationRepository,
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
    let reconciliations: ReconciliationRepository;
    let operationsRepo: OperationRepository;

    beforeAll(() => {
      const created = createTestDb();
      db = created.db;
      handle = created.handle;
      adminSql = created.adminSql;
      sessions = new SessionRepository(db);
      turns = new TurnRepository(db);
      journal = new JournalWriter(db);
      reconciliations = new ReconciliationRepository(db);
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
      const a = await createReadySession();
      const acceptInput = {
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
          ownerId: 'own_a',
          sessionId: a.sessionId,
          text: 'busy',
        }),
        'SESSION_BUSY',
      );

      const b = await createReadySession();
      const outcome = await Promise.allSettled([
        turns.accept({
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

    it('terminalizes once under a race and atomically stamps expiry/cursor/activeTurn', async () => {
      const a = await createReadySession();
      const accepted = await turns.accept({
        ownerId: 'own_a',
        sessionId: a.sessionId,
        text: 'terminal race',
      });
      const prompt = await turns.markPromptAccepted({
        ownerId: 'own_a',
        sessionId: a.sessionId,
        turnId: accepted.turn.id,
        runtimeId: a.runtimeId,
        runtimeGeneration: a.generation,
        opencodeSessionId: accepted.session.opencodeSessionId!,
        opencodeUserMessageId: accepted.turn.opencodeUserMessageId,
      });
      expect(prompt.action).toBe('continue');
      expect(prompt.turn.status).toBe('running');
      expect(prompt.event?.type).toBe('turn.started');
      expect(prompt.event?.seq).toBe(1);

      const terminalRace = await Promise.all([
        journal.appendTerminal({
          ownerId: 'own_a',
          turnId: accepted.turn.id,
          sessionId: a.sessionId,
          status: 'completed',
          opencodeEndCursor: { aggregateID: 'oc_terminal', seq: 5 },
        }),
        journal.appendTerminal({
          ownerId: 'own_a',
          turnId: accepted.turn.id,
          sessionId: a.sessionId,
          status: 'failed',
          failureReason: 'internal_error',
        }),
      ]);
      const applied = terminalRace.filter((result) => result.applied);
      const ignored = terminalRace.filter((result) => result.ignored);
      expect(applied).toHaveLength(1);
      expect(ignored).toHaveLength(1);
      expect(ignored[0]?.reason).toBe('TURN_ALREADY_TERMINAL');

      const terminalRows = await adminSql`
        select type, seq from control.turn_events
        where turn_id = ${accepted.turn.id}
          and type in ('turn.completed', 'turn.failed', 'turn.aborted')
        order by seq
      `;
      expect(terminalRows).toHaveLength(1);
      const winningStatus = terminalRows[0]?.type as string;
      const turnAfterRace = await turns.get('own_a', accepted.turn.id);
      expect(turnAfterRace?.endedAt).not.toBeNull();
      expect(winningStatus === 'turn.completed' ? 'completed' : 'failed').toBe(
        turnAfterRace?.status,
      );
      const sessionAfterRace = await sessions.get('own_a', a.sessionId);
      expect(sessionAfterRace?.activeTurnId).toBeNull();
      const expiry = await adminSql`
        select
          count(*) filter (where expires_at is null)::int as null_count,
          min(expires_at) as min_expiry,
          max(expires_at) as max_expiry
        from control.turn_events
        where turn_id = ${accepted.turn.id}
      `;
      expect(expiry[0]?.null_count).toBe(0);
      const endedAt = turnAfterRace!.endedAt!.getTime();
      expect(expiry[0]?.min_expiry.getTime()).toBeGreaterThanOrEqual(endedAt + 23 * 60 * 60 * 1000);
      expect(expiry[0]?.max_expiry.getTime()).toBeLessThanOrEqual(endedAt + 25 * 60 * 60 * 1000);

      const delayed = await journal.append({
        ownerId: 'own_a',
        turnId: accepted.turn.id,
        sessionId: a.sessionId,
        type: 'runtime.ready',
        runtimeGeneration: a.generation,
        payload: { generation: a.generation },
      });
      expect(delayed.ignored).toBe(true);
      expect(delayed.applied).toBe(false);

      // Deterministic cursor save on a fresh completed Turn.
      const b = await createReadySession();
      const accepted2 = await turns.accept({
        ownerId: 'own_a',
        sessionId: b.sessionId,
        text: 'cursor turn',
      });
      await turns.markPromptAccepted({
        ownerId: 'own_a',
        sessionId: b.sessionId,
        turnId: accepted2.turn.id,
        runtimeId: b.runtimeId,
        runtimeGeneration: b.generation,
        opencodeSessionId: accepted2.session.opencodeSessionId!,
        opencodeUserMessageId: accepted2.turn.opencodeUserMessageId,
      });
      const cursor = { aggregateID: 'oc_cursor', seq: 42 };
      const terminal = await journal.appendTerminal({
        ownerId: 'own_a',
        turnId: accepted2.turn.id,
        sessionId: b.sessionId,
        status: 'completed',
        opencodeEndCursor: cursor,
      });
      expect(terminal.applied).toBe(true);
      expect(terminal.turn.status).toBe('completed');
      expect(terminal.turn.opencodeEndCursor).toEqual(cursor);
      expect(terminal.session?.activeTurnId).toBeNull();
      expect(terminal.session?.opencodeDurableCursor).toEqual(cursor);
      expect(terminal.session?.opencodeSessionState).toBe('ready');
      expect(terminal.terminal?.runtime?.state).toBe('ready');
      const journalData = await getTurnJournal(db, 'own_a', accepted2.turn.id);
      expect(journalData?.events.map((event) => event.type)).toEqual([
        'turn.accepted',
        'turn.started',
        'turn.completed',
      ]);
    });

    it('handles agent batch dedupe, gap, terminal placement and terminal batch atomically', async () => {
      const a = await createReadySession();
      const accepted = await turns.accept({
        ownerId: 'own_a',
        sessionId: a.sessionId,
        text: 'agent batch',
      });
      await turns.markPromptAccepted({
        ownerId: 'own_a',
        sessionId: a.sessionId,
        turnId: accepted.turn.id,
        runtimeId: a.runtimeId,
        runtimeGeneration: a.generation,
        opencodeSessionId: accepted.session.opencodeSessionId!,
        opencodeUserMessageId: accepted.turn.opencodeUserMessageId,
      });

      const batch1 = {
        ownerId: 'own_a',
        sessionId: a.sessionId,
        turnId: accepted.turn.id,
        runtimeId: a.runtimeId,
        runtimeGeneration: a.generation,
        firstAgentSeq: 0,
        lastAgentSeq: 1,
        events: [
          {
            agentSeq: 0,
            eventId: deriveEventId('agent', accepted.turn.id, '0'),
            rawEvent: rawEvent('oc_ev_0', 'session.message.delta', { delta: 'a' }),
          },
          {
            agentSeq: 1,
            eventId: deriveEventId('agent', accepted.turn.id, '1'),
            rawEvent: rawEvent('oc_ev_1', 'session.message.delta', { delta: 'b' }),
          },
        ],
      };
      const firstBatch = await journal.appendAgentBatch(batch1);
      expect(firstBatch.applied).toBe(true);
      expect(firstBatch.ackAgentSeq).toBe(1);
      expect(firstBatch.lastSeq).toBe(3);

      const duplicate = await journal.appendAgentBatch(batch1);
      expect(duplicate.applied).toBe(false);
      expect(duplicate.duplicate).toBe(true);
      expect(duplicate.ackAgentSeq).toBe(1);
      expect(duplicate.lastSeq).toBe(3);

      await expectDbError(
        journal.appendAgentBatch({
          ...batch1,
          firstAgentSeq: 3,
          lastAgentSeq: 3,
          events: [
            {
              agentSeq: 3,
              eventId: deriveEventId('agent', accepted.turn.id, 'gap'),
              rawEvent: rawEvent('oc_gap', 'session.message.delta', {}),
            },
          ],
        }),
        'AGENT_SEQ_GAP',
      );

      await expectDbError(
        journal.appendAgentBatch({
          ...batch1,
          firstAgentSeq: 2,
          lastAgentSeq: 3,
          events: [
            {
              agentSeq: 2,
              eventId: deriveEventId('agent', accepted.turn.id, 'terminal-bad'),
              rawEvent: rawEvent('oc_terminal_bad', 'session.execution.succeeded', {}),
            },
            {
              agentSeq: 3,
              eventId: deriveEventId('agent', accepted.turn.id, 'after-terminal'),
              rawEvent: rawEvent('oc_after_terminal', 'session.message.delta', {}),
            },
          ],
        }),
        'AGENT_EVENT_AFTER_TERMINAL',
      );

      const terminalBatch = {
        ...batch1,
        firstAgentSeq: 2,
        lastAgentSeq: 2,
        events: [
          {
            agentSeq: 2,
            eventId: deriveEventId('agent', accepted.turn.id, 'terminal'),
            rawEvent: rawEvent('oc_terminal', 'session.execution.succeeded', {}),
          },
        ],
        terminalCursor: {
          opencodeEndCursor: { aggregateID: 'oc_terminal_batch', seq: 9 },
          watermark: 'wm-1',
        },
      };
      const finalBatch = await journal.appendAgentBatch(terminalBatch);
      expect(finalBatch.applied).toBe(true);
      expect(finalBatch.ackAgentSeq).toBe(2);
      expect(finalBatch.lastSeq).toBe(5);
      expect(finalBatch.turn.status).toBe('completed');
      expect(finalBatch.turn.endedAt).not.toBeNull();
      expect(finalBatch.terminal?.event.type).toBe('turn.completed');
      expect(finalBatch.terminal?.event.seq).toBe(5);
      expect(finalBatch.terminal?.session.activeTurnId).toBeNull();
      expect(finalBatch.terminal?.session.opencodeDurableCursor).toEqual({
        aggregateID: 'oc_terminal_batch',
        seq: 9,
      });
      expect(finalBatch.terminal?.runtime?.state).toBe('ready');

      const terminalResend = await journal.appendAgentBatch(terminalBatch);
      expect(terminalResend.duplicate).toBe(true);
      expect(terminalResend.applied).toBe(false);
      expect(terminalResend.lastSeq).toBe(5);
      const eventCount = await adminSql`
        select count(*)::int as count from control.turn_events
        where turn_id = ${accepted.turn.id}
      `;
      expect(eventCount[0]?.count).toBe(6);

      const lateBatch = await journal.appendAgentBatch({
        ...batch1,
        firstAgentSeq: 3,
        lastAgentSeq: 3,
        events: [
          {
            agentSeq: 3,
            eventId: deriveEventId('agent', accepted.turn.id, 'late'),
            rawEvent: rawEvent('oc_late', 'session.message.delta', {}),
          },
        ],
      });
      expect(lateBatch.ignored).toBe(true);
      expect(lateBatch.reason).toBe('TURN_ALREADY_TERMINAL');
      const eventCountAfterLate = await adminSql`
        select count(*)::int as count from control.turn_events
        where turn_id = ${accepted.turn.id}
      `;
      expect(eventCountAfterLate[0]?.count).toBe(6);
    });

    it('reconciles quarantine with confirmed and unconfirmed cursors', async () => {
      const a = await createReadySession();
      const accepted = await turns.accept({
        ownerId: 'own_a',
        sessionId: a.sessionId,
        text: 'quarantine',
      });
      await turns.markPromptAccepted({
        ownerId: 'own_a',
        sessionId: a.sessionId,
        turnId: accepted.turn.id,
        runtimeId: a.runtimeId,
        runtimeGeneration: a.generation,
        opencodeSessionId: accepted.session.opencodeSessionId!,
        opencodeUserMessageId: accepted.turn.opencodeUserMessageId,
      });
      const begun = await reconciliations.begin({
        ownerId: 'own_a',
        turnId: accepted.turn.id,
        reason: 'prompt_timeout',
      });
      expect(begun.state).toBe('pending');
      const reconTurn = await turns.get('own_a', accepted.turn.id);
      expect(reconTurn?.dispatchState).toBe('reconciling');

      const draining = await reconciliations.drain({
        ownerId: 'own_a',
        turnId: accepted.turn.id,
        reconciledAgentSeq: 0,
        endCursor: { aggregateID: 'oc_quarantine', seq: 3 },
        details: { inboxId: 'msg' },
      });
      expect(draining.state).toBe('draining');
      expect(draining.reconciledAgentSeq).toBe(0);

      const completed = await reconciliations.complete({
        ownerId: 'own_a',
        turnId: accepted.turn.id,
        cursorConfirmed: true,
        endCursor: { aggregateID: 'oc_quarantine', seq: 3 },
        reconciledAgentSeq: 1,
        details: { resolved: true },
        terminalTurn: { status: 'failed', failureReason: 'internal_error' },
      });
      expect(completed.outcome.reconciliationState).toBe('complete');
      expect(completed.outcome.newPromptAllowed).toBe(true);
      expect(completed.reconciliation.state).toBe('complete');
      expect(completed.session.opencodeSessionState).toBe('ready');
      expect(completed.session.opencodeDurableCursor).toEqual({
        aggregateID: 'oc_quarantine',
        seq: 3,
      });
      expect(completed.session.activeTurnId).toBeNull();
      expect(completed.turn.status).toBe('failed');
      expect(completed.turn.failureReason).toBe('internal_error');
      expect(completed.terminal?.event?.type).toBe('turn.failed');

      // New Turn is allowed after a confirmed reconciliation.
      const next = await turns.accept({
        ownerId: 'own_a',
        sessionId: a.sessionId,
        text: 'after recovery',
      });
      expect(next.turn.id).not.toBe(accepted.turn.id);

      // Unconfirmed cursor: Turn still fails and releases active, but Session
      // remains recovery_required and rejects new prompts.
      const b = await createReadySession();
      const acceptedB = await turns.accept({
        ownerId: 'own_a',
        sessionId: b.sessionId,
        text: 'unconfirmed',
      });
      await turns.markPromptAccepted({
        ownerId: 'own_a',
        sessionId: b.sessionId,
        turnId: acceptedB.turn.id,
        runtimeId: b.runtimeId,
        runtimeGeneration: b.generation,
        opencodeSessionId: acceptedB.session.opencodeSessionId!,
        opencodeUserMessageId: acceptedB.turn.opencodeUserMessageId,
      });
      await reconciliations.begin({
        ownerId: 'own_a',
        turnId: acceptedB.turn.id,
        reason: 'runtime_crashed',
      });
      const failedRecon = await reconciliations.complete({
        ownerId: 'own_a',
        turnId: acceptedB.turn.id,
        cursorConfirmed: false,
        terminalTurn: { status: 'failed', failureReason: 'runtime_crashed' },
      });
      expect(failedRecon.reconciliation.state).toBe('error');
      expect(failedRecon.session.opencodeSessionState).toBe('recovery_required');
      expect(failedRecon.session.opencodeDurableCursor).toBeNull();
      expect(failedRecon.session.activeTurnId).toBeNull();
      expect(failedRecon.turn.status).toBe('failed');
      await expectDbError(
        turns.accept({
          ownerId: 'own_a',
          sessionId: b.sessionId,
          text: 'blocked',
        }),
        'SESSION_RECOVERY_REQUIRED',
      );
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
      const ready = await createReadySession();
      const accepted = await turns.accept({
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

    it('aborts queued/running Turns and rejects acceptance while deleting', async () => {
      const a = await createReadySession();
      const acceptedQueued = await turns.accept({
        ownerId: 'own_a',
        sessionId: a.sessionId,
        text: 'queued abort',
      });
      const immediate = await turns.abort({
        ownerId: 'own_a',
        sessionId: a.sessionId,
      });
      expect(immediate.immediate).toBe(true);
      expect(immediate.status).toBe('aborted');
      expect(immediate.turn.status).toBe('aborted');
      expect(immediate.cancelledOperations.map((op) => op.id)).toContain(
        acceptedQueued.operation.id,
      );
      expect(immediate.event?.type).toBe('turn.aborted');
      const sessionAfterAbort = await sessions.get('own_a', a.sessionId);
      expect(sessionAfterAbort?.activeTurnId).toBeNull();

      const b = await createReadySession();
      const acceptedRunning = await turns.accept({
        ownerId: 'own_a',
        sessionId: b.sessionId,
        text: 'running abort',
      });
      await turns.markPromptAccepted({
        ownerId: 'own_a',
        sessionId: b.sessionId,
        turnId: acceptedRunning.turn.id,
        runtimeId: b.runtimeId,
        runtimeGeneration: b.generation,
        opencodeSessionId: acceptedRunning.session.opencodeSessionId!,
        opencodeUserMessageId: acceptedRunning.turn.opencodeUserMessageId,
      });
      const aborting = await turns.abort({
        ownerId: 'own_a',
        sessionId: b.sessionId,
      });
      expect(aborting.immediate).toBe(false);
      expect(aborting.status).toBe('aborting');
      expect(aborting.turn.status).toBe('aborting');
      expect(aborting.operations.map((op) => op.operation.type)).toEqual(['turn.interrupt']);
      const abortingAgain = await turns.abort({
        ownerId: 'own_a',
        sessionId: b.sessionId,
      });
      expect(abortingAgain.operations).toHaveLength(0);
      const interruptCount = await adminSql`
        select count(*)::int as count from control.operations
        where turn_id = ${acceptedRunning.turn.id}
          and type = 'turn.interrupt'
      `;
      expect(interruptCount[0]?.count).toBe(1);

      await beginSessionDelete(db, 'own_a', b.sessionId);
      await expectDbError(
        turns.accept({
          ownerId: 'own_a',
          sessionId: b.sessionId,
          text: 'after delete',
        }),
        'SESSION_DELETING',
      );
    });

    it('rejects cross-owner writes under app RLS and supports runtime callback ownership setup', async () => {
      const a = await createReadySession('own_a');
      const b = await createReadySession('own_b');
      await expectDbError(
        turns.accept({
          ownerId: 'own_a',
          sessionId: b.sessionId,
          text: 'cross owner',
        }),
        'SESSION_NOT_FOUND',
      );
      const ownerATurn = await turns.accept({
        ownerId: 'own_a',
        sessionId: a.sessionId,
        text: 'own',
      });
      expect(await getTurnJournal(db, 'own_b', ownerATurn.turn.id)).toBeNull();
      const failedCrossOwner = await expectDbError(
        journal.appendTerminal({
          ownerId: 'own_b',
          turnId: ownerATurn.turn.id,
          status: 'failed',
          failureReason: 'internal_error',
        }),
        'TURN_NOT_FOUND',
      );
      expect(failedCrossOwner.code).toBe('TURN_NOT_FOUND');
      // Keep markPromptAcceptedInTransaction exported helper typed/covered.
      expect(typeof markPromptAcceptedInTransaction).toBe('function');
    });
  },
);
