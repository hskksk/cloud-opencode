import { and, desc, eq, isNull, lt, or, sql } from 'drizzle-orm';
import {
  deriveEventId,
  generateMessageId,
  generateOpencodeSessionId,
  generateTurnId,
  type FailureReason,
  type PromptAcceptedAction,
  type RuntimeState,
  type TurnStatus,
} from '@cloud-opencode/contracts';
import {
  evaluateScopedSend,
  transitionOpencodeSessionState,
  transitionRuntime,
  transitionTurn,
  type OpencodeSessionState,
  type ScopedCleanupStep,
  type VolumeState,
  type TurnDispatchState,
  type TurnMachineState,
} from '@cloud-opencode/domain';
import { withAppOwnerScope, type Db, type DbTransaction } from './client.js';
import { DbError } from './errors.js';
import { beginIdempotency, completeIdempotency } from './idempotency.js';
import {
  appendAgentBatchInTransaction,
  appendJournalEventInTransaction,
  appendTerminalInTransaction,
  finalizeScopedTurn,
  requestFinish,
  type AgentBatchInput,
  type AgentBatchResult,
  type JournalWriterOptions,
  type TerminalJournalResult,
} from './journal.js';
import {
  acquireJournalLocks,
  findTurnUnlocked,
  isActiveTurnStatus,
  lockRuntimeForUpdate,
  lockSessionForUpdate,
} from './locks.js';
import {
  cancelQueuedOperationsForTurnInTransaction,
  enqueueOperationInTransaction,
  type EnqueuedOperation,
} from './operations.js';
import {
  managedSessions,
  operations,
  outboxEvents,
  runtimes,
  turnEvents,
  turnReconciliations,
  turns,
  volumes,
  type IdempotencyKeyRow,
  type ManagedSessionRow,
  type OperationRow,
  type OutboxEventRow,
  type RuntimeRow,
  type TurnEventRow,
  type TurnRow,
} from './schema.js';

export interface TurnIdempotencyInput {
  key: string;
  method?: string;
  path: string;
  requestHash: string;
  leaseMs?: number;
  ttlMs?: number;
}

export interface AcceptTurnInput {
  ownerId: string;
  sessionId: string;
  scoped?: { deadlineAt: (createdAt: Date) => Date };
  text: string;
  agent?: string | null;
  model?: string | null;
  modelProvider?: string | null;
  modelId?: string | null;
  modelVariant?: string | null;
  eventsUrl?: string;
  traceId?: string | null;
  idempotency?: TurnIdempotencyInput | null;
  acceptedResponse?: (result: {
    turnId: string;
    sessionId: string;
    operationId: string;
    eventsUrl: string;
    acceptedAt: string;
  }) => Record<string, unknown>;
}

export interface AcceptTurnResult {
  turn: TurnRow;
  session: ManagedSessionRow;
  acceptedEvent: TurnEventRow;
  operation: OperationRow;
  outbox: OutboxEventRow;
  idempotencyRecord: IdempotencyKeyRow | null;
  replayed: boolean;
  eventsUrl: string;
}

function parseModelRef(model: string | null | undefined): {
  provider: string | null;
  id: string | null;
} {
  if (!model) return { provider: null, id: null };
  const slash = model.indexOf('/');
  if (slash <= 0 || slash === model.length - 1) {
    return { provider: null, id: model };
  }
  return { provider: model.slice(0, slash), id: model.slice(slash + 1) };
}

function turnMachineState(turn: TurnRow): TurnMachineState {
  return {
    status: turn.status as TurnStatus,
    dispatchState: turn.dispatchState as TurnDispatchState,
    failureReason: turn.failureReason as FailureReason | null,
    endedAt: turn.endedAt ? turn.endedAt.toISOString() : null,
  };
}

async function hasIncompleteReconciliation(
  tx: DbTransaction,
  ownerId: string,
  sessionId: string,
): Promise<boolean> {
  const rows = await tx
    .select({ turnId: turnReconciliations.turnId })
    .from(turnReconciliations)
    .where(
      and(
        eq(turnReconciliations.sessionId, sessionId),
        eq(turnReconciliations.ownerId, ownerId),
        sql`${turnReconciliations.state} <> 'complete'`,
      ),
    )
    .limit(1);
  return rows.length > 0;
}

export async function getScopedReconciliation(
  tx: DbTransaction,
  session: ManagedSessionRow,
): Promise<'none' | 'recoverable_dirty' | 'blocked'> {
  const rows = await tx
    .select({
      turnId: turnReconciliations.turnId,
      reconciliationState: turnReconciliations.state,
      turnStatus: turns.status,
    })
    .from(turnReconciliations)
    .innerJoin(turns, eq(turns.id, turnReconciliations.turnId))
    .where(
      and(
        eq(turnReconciliations.sessionId, session.id),
        eq(turnReconciliations.ownerId, session.ownerId),
        sql`${turnReconciliations.state} <> 'complete'`,
      ),
    )
    .limit(2);
  const [row] = rows;
  if (!row && session.recoverTurnId === null) {
    return session.dbDirty ? 'recoverable_dirty' : 'none';
  }
  if (
    session.dbDirty &&
    rows.length === 1 &&
    row?.turnId === session.recoverTurnId &&
    row.reconciliationState === 'pending' &&
    !isActiveTurnStatus(row.turnStatus)
  ) {
    return 'recoverable_dirty';
  }
  return 'blocked';
}

export async function acceptTurnInTransaction(
  tx: DbTransaction,
  input: AcceptTurnInput,
  journalOptions: JournalWriterOptions = {},
): Promise<AcceptTurnResult> {
  const idempotencyParts = input.idempotency
    ? {
        ownerId: input.ownerId,
        method: input.idempotency.method ?? 'POST',
        path: input.idempotency.path,
        key: input.idempotency.key,
      }
    : null;

  if (input.idempotency && idempotencyParts) {
    const acquired = await beginIdempotency(tx, {
      ...idempotencyParts,
      requestHash: input.idempotency.requestHash,
      leaseMs: input.idempotency.leaseMs,
      ttlMs: input.idempotency.ttlMs,
    });
    if (acquired.kind === 'replay') {
      const turnId = acquired.record.resourceId;
      if (!turnId) {
        throw new DbError('INTERNAL_ERROR', 'Stored idempotency response has no turnId');
      }
      const turnRows = await tx
        .select()
        .from(turns)
        .where(and(eq(turns.id, turnId), eq(turns.ownerId, input.ownerId)));
      const turn = turnRows[0];
      if (!turn) {
        throw new DbError('INTERNAL_ERROR', 'Idempotent Turn no longer exists');
      }
      const sessionRows = await tx
        .select()
        .from(managedSessions)
        .where(
          and(eq(managedSessions.id, turn.sessionId), eq(managedSessions.ownerId, input.ownerId)),
        );
      const session = sessionRows[0];
      if (!session) {
        throw new DbError('INTERNAL_ERROR', 'Idempotent Session no longer exists');
      }
      const acceptedRows = await tx
        .select()
        .from(turnEvents)
        .where(
          and(
            eq(turnEvents.turnId, turn.id),
            eq(turnEvents.ownerId, input.ownerId),
            eq(turnEvents.seq, 0),
          ),
        );
      const acceptedEvent = acceptedRows[0];
      if (!acceptedEvent) {
        throw new DbError('INTERNAL_ERROR', 'Idempotent Turn has no accepted event');
      }
      const operationRows = await tx
        .select()
        .from(operations)
        .where(
          and(
            eq(operations.turnId, turn.id),
            eq(operations.ownerId, input.ownerId),
            eq(operations.type, 'turn.dispatch'),
          ),
        )
        .orderBy(desc(operations.createdAt))
        .limit(1);
      const operation = operationRows[0];
      if (!operation) {
        throw new DbError('INTERNAL_ERROR', 'Idempotent Turn has no dispatch operation');
      }
      const outboxRows = await tx
        .select()
        .from(outboxEvents)
        .where(eq(outboxEvents.operationId, operation.id));
      const outbox = outboxRows[0];
      if (!outbox) {
        throw new DbError('INTERNAL_ERROR', 'Idempotent outbox row no longer exists');
      }
      const storedEventsUrl =
        typeof acquired.record.responseBody?.eventsUrl === 'string'
          ? acquired.record.responseBody.eventsUrl
          : `/v1/sessions/${turn.sessionId}/turns/${turn.id}/events`;
      return {
        turn,
        session,
        acceptedEvent,
        operation,
        outbox,
        idempotencyRecord: acquired.record,
        replayed: true,
        eventsUrl: storedEventsUrl,
      };
    }
    if (acquired.kind === 'in_progress') {
      throw new DbError('IDEMPOTENCY_IN_PROGRESS', 'Idempotent Turn acceptance is in progress', {
        retryAfterMs: acquired.retryAfterMs,
      });
    }
  }

  const session = await lockSessionForUpdate(tx, input.ownerId, input.sessionId);

  const runtime =
    !input.scoped && session.currentRuntimeId
      ? await lockRuntimeForUpdate(tx, input.ownerId, session.currentRuntimeId)
      : null;
  if (runtime && runtime.state === 'stopping') {
    throw new DbError('RUNTIME_STOPPING', 'Runtime is stopping');
  }

  const volumeRows = await tx
    .select()
    .from(volumes)
    .where(and(eq(volumes.sessionId, input.sessionId), eq(volumes.ownerId, input.ownerId)));
  const volume = volumeRows[0] ?? null;
  if (input.scoped) {
    const activeRows = await tx
      .select({ status: turns.status })
      .from(turns)
      .where(
        and(
          eq(turns.sessionId, session.id),
          eq(turns.ownerId, session.ownerId),
          session.activeTurnId !== null
            ? eq(turns.id, session.activeTurnId)
            : sql`${turns.status} in ('pending', 'running', 'aborting')`,
        ),
      )
      .limit(1);
    const status = activeRows[0]?.status as TurnStatus | undefined;
    const decision = evaluateScopedSend({
      deletingAt: session.deletingAt?.toISOString() ?? null,
      volumeState: (volume?.state as VolumeState | undefined) ?? null,
      opencodeSessionState: session.opencodeSessionState as OpencodeSessionState,
      activeTurnStatus: status ?? (session.activeTurnId ? 'failed' : null),
      hasRuntimeReservation: session.currentRuntimeId !== null,
      cleanupStep: session.cleanupStep as ScopedCleanupStep | null,
      reconciliation: await getScopedReconciliation(tx, session),
    });
    if (!decision.ok) throw new DbError(decision.code);
  } else {
    if (volume && (volume.state === 'error' || volume.state === 'deleted')) {
      throw new DbError('VOLUME_EXPIRED', 'Volume is unavailable');
    }
    if (session.deletingAt !== null) {
      throw new DbError('SESSION_DELETING', 'Session is being deleted');
    }
    if (session.activeTurnId !== null) {
      throw new DbError('SESSION_BUSY', 'Session already has an active Turn');
    }
    const activeTurnRows = await tx
      .select({ id: turns.id })
      .from(turns)
      .where(
        and(
          eq(turns.sessionId, input.sessionId),
          eq(turns.ownerId, input.ownerId),
          sql`${turns.status} in ('pending', 'running', 'aborting')`,
        ),
      )
      .limit(1);
    if (activeTurnRows.length > 0) {
      throw new DbError('SESSION_BUSY', 'Session already has an active Turn');
    }
    if (session.opencodeSessionState === 'recovery_required') {
      throw new DbError(
        'SESSION_RECOVERY_REQUIRED',
        'OpenCode session requires quarantine reconciliation',
      );
    }
    if (await hasIncompleteReconciliation(tx, input.ownerId, input.sessionId)) {
      throw new DbError('SESSION_RECOVERY_REQUIRED', 'Previous Turn reconciliation is incomplete');
    }
  }

  const [clock] = input.scoped
    ? await tx
        .select({ now: sql`clock_timestamp()`.mapWith(managedSessions.createdAt) })
        .from(managedSessions)
        .where(eq(managedSessions.id, session.id))
    : [];
  if (input.scoped && !clock) throw new DbError('SESSION_NOT_FOUND');
  const now = clock?.now ?? new Date();
  const deadlineAt = input.scoped?.deadlineAt(now);
  const turnId = generateTurnId(now);
  const userMessageId = generateMessageId(now);
  let opencodeSessionId = session.opencodeSessionId;
  let opencodeSessionState = session.opencodeSessionState as OpencodeSessionState;
  if (opencodeSessionId === null) {
    opencodeSessionId = generateOpencodeSessionId(now);
    if (opencodeSessionState === 'uninitialized') {
      const allocated = transitionOpencodeSessionState(opencodeSessionState, 'allocate_id');
      if (allocated.ok) {
        opencodeSessionState = allocated.state;
      }
    } else if (opencodeSessionState !== 'creating') {
      throw new DbError(
        'OPENCODE_SESSION_MISMATCH',
        `Cannot allocate OpenCode session ID in state ${opencodeSessionState}`,
      );
    }
  } else if (opencodeSessionState === 'uninitialized') {
    opencodeSessionState = 'creating';
  }

  const parsedModel = parseModelRef(input.model);
  const modelProvider = input.modelProvider ?? parsedModel.provider ?? session.modelProvider;
  const modelId = input.modelId ?? parsedModel.id ?? session.modelId;
  const modelVariant = input.modelVariant ?? session.modelVariant;
  const agent = input.agent ?? session.agent;

  const turnRows = await tx
    .insert(turns)
    .values({
      id: turnId,
      sessionId: input.sessionId,
      ownerId: input.ownerId,
      runtimeId: runtime?.id ?? null,
      runtimeGeneration: runtime?.generation ?? null,
      executionMode: input.scoped ? 'scoped' : 'legacy',
      deadlineAt,
      status: 'pending',
      dispatchState: 'queued',
      inputText: input.text,
      agent,
      modelProvider,
      modelId,
      modelVariant,
      opencodeUserMessageId: userMessageId,
      opencodeAssistantMessageIds: [],
      lastAgentSeq: -1,
      lastSeq: -1,
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  const insertedTurn = turnRows[0];
  if (!insertedTurn) {
    throw new DbError('INTERNAL_ERROR', 'Failed to insert Turn');
  }

  const sessionRows = await tx
    .update(managedSessions)
    .set({
      activeTurnId: turnId,
      nextProbeAt: deadlineAt && new Date(Math.min(deadlineAt.getTime(), now.getTime() + 60_000)),
      opencodeSessionId,
      opencodeSessionState,
      version: sql`${managedSessions.version} + 1`,
      lastActivityAt: now,
      updatedAt: now,
    })
    .where(
      and(
        eq(managedSessions.id, input.sessionId),
        eq(managedSessions.ownerId, input.ownerId),
        isNull(managedSessions.deletingAt),
        isNull(managedSessions.activeTurnId),
        input.scoped
          ? isNull(managedSessions.currentRuntimeId)
          : sql`not exists (
          select 1
          from control.runtimes as r
          where r.id = ${managedSessions.currentRuntimeId}
            and r.state = 'stopping'
        )`,
      ),
    )
    .returning();
  let updatedSession = sessionRows[0];
  if (!updatedSession) {
    throw new DbError('SESSION_BUSY', 'Session CAS failed while accepting Turn');
  }

  const eventsUrl = input.eventsUrl ?? `/v1/sessions/${input.sessionId}/turns/${turnId}/events`;
  const acceptedAt = insertedTurn.createdAt.toISOString();
  const appendResult = await appendJournalEventInTransaction(
    tx,
    {
      ownerId: input.ownerId,
      turnId,
      sessionId: input.sessionId,
      runtimeId: runtime?.id ?? null,
      type: 'turn.accepted',
      eventId: deriveEventId('turn.accepted', turnId),
      payload: { turnId, eventsUrl, acceptedAt },
    },
    journalOptions,
  );
  if (!appendResult.applied || !appendResult.event) {
    throw new DbError('INTERNAL_ERROR', 'Failed to append turn.accepted');
  }
  const acceptedEvent = appendResult.event;
  let updatedTurn = appendResult.turn;

  const enqueued = await enqueueOperationInTransaction(tx, {
    ownerId: input.ownerId,
    type: 'turn.dispatch',
    ...(input.scoped ? { dedupeKey: `turn.dispatch:${turnId}` } : {}),
    sessionId: input.sessionId,
    turnId,
    runtimeGeneration: runtime?.generation ?? null,
    traceId: input.traceId ?? null,
  });

  let idempotencyRecord: IdempotencyKeyRow | null = null;
  if (input.idempotency && idempotencyParts) {
    const responseBody = input.acceptedResponse
      ? input.acceptedResponse({
          turnId,
          sessionId: input.sessionId,
          operationId: enqueued.operation.id,
          eventsUrl,
          acceptedAt,
        })
      : {
          turnId,
          sessionId: input.sessionId,
          operationId: enqueued.operation.id,
          eventsUrl,
          status: 'accepted',
        };
    idempotencyRecord = await completeIdempotency(tx, {
      ...idempotencyParts,
      resourceType: 'turn',
      resourceId: turnId,
      responseStatus: 202,
      responseBody,
    });
    // Refresh turn/session snapshots after completion so callers see latest.
    const refreshedTurn = await findTurnUnlocked(tx, input.ownerId, turnId);
    if (refreshedTurn) updatedTurn = refreshedTurn;
    const refreshedSessionRows = await tx
      .select()
      .from(managedSessions)
      .where(
        and(eq(managedSessions.id, input.sessionId), eq(managedSessions.ownerId, input.ownerId)),
      );
    if (refreshedSessionRows[0]) updatedSession = refreshedSessionRows[0];
  }

  return {
    turn: updatedTurn,
    session: updatedSession,
    acceptedEvent,
    operation: enqueued.operation,
    outbox: enqueued.outbox,
    idempotencyRecord,
    replayed: false,
    eventsUrl,
  };
}

export async function getTurnById(
  db: Db,
  ownerId: string,
  turnId: string,
): Promise<TurnRow | null> {
  return withAppOwnerScope(db, ownerId, async (tx) => {
    const rows = await tx
      .select()
      .from(turns)
      .where(and(eq(turns.id, turnId), eq(turns.ownerId, ownerId)));
    return rows[0] ?? null;
  });
}

export interface ListTurnsOptions {
  limit?: number;
  beforeCreatedAt?: Date | null;
  beforeId?: string | null;
}

export async function listTurns(
  db: Db,
  ownerId: string,
  sessionId: string,
  options: ListTurnsOptions = {},
): Promise<TurnRow[]> {
  const limit = Math.min(Math.max(1, options.limit ?? 50), 200);
  return withAppOwnerScope(db, ownerId, async (tx) => {
    const conditions = [eq(turns.sessionId, sessionId), eq(turns.ownerId, ownerId)];
    if (options.beforeCreatedAt && options.beforeId) {
      const cursorCondition = or(
        lt(turns.createdAt, options.beforeCreatedAt),
        and(eq(turns.createdAt, options.beforeCreatedAt), lt(turns.id, options.beforeId)),
      );
      if (cursorCondition) conditions.push(cursorCondition);
    }
    return tx
      .select()
      .from(turns)
      .where(and(...conditions))
      .orderBy(desc(turns.createdAt), desc(turns.id))
      .limit(limit);
  });
}

export interface TurnJournal {
  turn: TurnRow;
  events: TurnEventRow[];
  earliestSeq: number | null;
  lastSeq: number;
}

export async function getTurnJournal(
  db: Db,
  ownerId: string,
  turnId: string,
  options: { afterSeq?: number; limit?: number } = {},
): Promise<TurnJournal | null> {
  const afterSeq = options.afterSeq ?? -1;
  const limit = Math.min(Math.max(1, options.limit ?? 500), 1000);
  return withAppOwnerScope(db, ownerId, async (tx) => {
    const turnRows = await tx
      .select()
      .from(turns)
      .where(and(eq(turns.id, turnId), eq(turns.ownerId, ownerId)));
    const turn = turnRows[0];
    if (!turn) return null;
    const events = await tx
      .select()
      .from(turnEvents)
      .where(
        and(
          eq(turnEvents.turnId, turnId),
          eq(turnEvents.ownerId, ownerId),
          sql`${turnEvents.seq} > ${afterSeq}`,
        ),
      )
      .orderBy(turnEvents.seq)
      .limit(limit);
    const earliestRows = await tx
      .select({ earliest: sql<number | null>`min(${turnEvents.seq})` })
      .from(turnEvents)
      .where(and(eq(turnEvents.turnId, turnId), eq(turnEvents.ownerId, ownerId)));
    const earliestRaw = earliestRows[0]?.earliest;
    const earliestSeq =
      earliestRaw === null || earliestRaw === undefined ? null : Number(earliestRaw);
    return {
      turn,
      events,
      earliestSeq,
      lastSeq: turn.lastSeq,
    };
  });
}

export interface MarkPromptAcceptedInput {
  ownerId: string;
  sessionId: string;
  turnId: string;
  runtimeId?: string | null;
  runtimeGeneration: number;
  opencodeSessionId: string;
  opencodeUserMessageId: string;
}

export interface MarkPromptAcceptedResult {
  action: PromptAcceptedAction;
  turn: TurnRow;
  session: ManagedSessionRow;
  runtime: RuntimeRow | null;
  event: TurnEventRow | null;
}

export async function markPromptAcceptedInTransaction(
  tx: DbTransaction,
  input: MarkPromptAcceptedInput,
  journalOptions: JournalWriterOptions = {},
): Promise<MarkPromptAcceptedResult> {
  const locks = await acquireJournalLocks(tx, {
    ownerId: input.ownerId,
    turnId: input.turnId,
    sessionId: input.sessionId,
    runtimeId: input.runtimeId,
  });
  const { session, runtime, turn } = locks;
  if (!runtime) {
    throw new DbError('RUNTIME_NOT_CURRENT', 'Session has no current Runtime');
  }
  if (input.runtimeId && runtime.id !== input.runtimeId) {
    throw new DbError('RUNTIME_NOT_CURRENT', 'Runtime is not the current Runtime');
  }
  if (input.runtimeGeneration < runtime.generation) {
    throw new DbError('STALE_RUNTIME_GENERATION', 'Stale Runtime generation');
  }
  if (input.runtimeGeneration > runtime.generation) {
    throw new DbError('RUNTIME_GENERATION_MISMATCH', 'Runtime generation mismatch');
  }
  if (turn.runtimeGeneration !== null && turn.runtimeGeneration !== input.runtimeGeneration) {
    throw new DbError('RUNTIME_GENERATION_MISMATCH', 'Turn Runtime generation mismatch');
  }
  if (input.opencodeUserMessageId !== turn.opencodeUserMessageId) {
    throw new DbError('OPENCODE_SESSION_MISMATCH', 'OpenCode user message ID mismatch');
  }
  if (session.opencodeSessionId !== null && session.opencodeSessionId !== input.opencodeSessionId) {
    throw new DbError('OPENCODE_SESSION_MISMATCH', 'OpenCode session ID mismatch');
  }

  const transition = transitionTurn(turnMachineState(turn), {
    type: 'prompt_accepted',
  });
  if (!transition.ok) {
    throw new DbError(
      'ILLEGAL_TRANSITION',
      `Prompt accepted transition failed: ${transition.code}`,
    );
  }
  const responseEffect = transition.effects.find(
    (effect) => effect.type === 'respond_prompt_accepted',
  );
  const action: PromptAcceptedAction =
    responseEffect && responseEffect.type === 'respond_prompt_accepted'
      ? responseEffect.action
      : 'continue';

  if (action === 'drain_only') {
    return { action, turn, session, runtime, event: null };
  }

  const now = new Date();
  let updatedTurn = turn;
  let updatedSession = session;
  let updatedRuntime: RuntimeRow | null = runtime;
  let event: TurnEventRow | null = null;

  if (transition.changed) {
    const turnRows = await tx
      .update(turns)
      .set({
        status: transition.state.status,
        dispatchState: transition.state.dispatchState,
        ...(transition.state.status === 'running' && turn.startedAt === null
          ? { startedAt: now }
          : {}),
        updatedAt: now,
      })
      .where(and(eq(turns.id, turn.id), eq(turns.ownerId, input.ownerId)))
      .returning();
    if (turnRows[0]) {
      updatedTurn = turnRows[0];
    }
  }

  const appendEffect = transition.effects.find(
    (effect) => effect.type === 'append_event' && effect.event === 'turn.started',
  );
  if (appendEffect) {
    const appendResult = await appendJournalEventInTransaction(
      tx,
      {
        ownerId: input.ownerId,
        turnId: turn.id,
        sessionId: input.sessionId,
        runtimeId: runtime.id,
        type: 'turn.started',
        eventId: deriveEventId('turn.started', turn.id),
        payload: {
          opencodeSessionId: input.opencodeSessionId,
          opencodeUserMessageId: input.opencodeUserMessageId,
        },
      },
      journalOptions,
    );
    if (appendResult.applied && appendResult.event) {
      event = appendResult.event;
    }
    updatedTurn = appendResult.turn;
  }

  // OpenCode session state: creating -> ready on confirmed session ID.
  let nextOpenCodeState = session.opencodeSessionState as OpencodeSessionState;
  if (nextOpenCodeState === 'uninitialized') {
    const allocated = transitionOpencodeSessionState(nextOpenCodeState, 'allocate_id');
    if (allocated.ok) nextOpenCodeState = allocated.state;
  }
  if (nextOpenCodeState === 'creating') {
    const confirmed = transitionOpencodeSessionState(nextOpenCodeState, 'create_confirmed');
    if (confirmed.ok) nextOpenCodeState = confirmed.state;
  }
  const sessionRows = await tx
    .update(managedSessions)
    .set({
      opencodeSessionId: input.opencodeSessionId,
      opencodeSessionState: nextOpenCodeState,
      version: sql`${managedSessions.version} + 1`,
      lastActivityAt: now,
      updatedAt: now,
    })
    .where(and(eq(managedSessions.id, input.sessionId), eq(managedSessions.ownerId, input.ownerId)))
    .returning();
  if (sessionRows[0]) {
    updatedSession = sessionRows[0];
  }

  if (turn.executionMode === 'legacy' && runtime.state === 'ready') {
    const runtimeTransition = transitionRuntime(runtime.state as RuntimeState, {
      type: 'prompt_accepted',
    });
    if (runtimeTransition.ok) {
      const runtimeRows = await tx
        .update(runtimes)
        .set({ state: runtimeTransition.state, updatedAt: now })
        .where(
          and(
            eq(runtimes.id, runtime.id),
            eq(runtimes.ownerId, input.ownerId),
            eq(runtimes.state, 'ready'),
          ),
        )
        .returning();
      if (runtimeRows[0]) {
        updatedRuntime = runtimeRows[0];
      }
    }
  }

  return {
    action,
    turn: updatedTurn,
    session: updatedSession,
    runtime: updatedRuntime,
    event,
  };
}

export interface AbortTurnInput {
  ownerId: string;
  sessionId: string;
  requestedTurnId?: string | null;
  origin?: 'api' | 'delete';
  at?: Date;
  traceId?: string | null;
}

export type AbortTurnResult =
  | {
      immediate: true;
      status: 'aborted';
      turn: TurnRow;
      event: TurnEventRow | null;
      cancelledOperations: OperationRow[];
      operations: EnqueuedOperation[];
    }
  | {
      immediate: false;
      status: 'aborting';
      turn: TurnRow;
      event: null;
      cancelledOperations: OperationRow[];
      operations: EnqueuedOperation[];
    };

export async function abortTurnInTransaction(
  tx: DbTransaction,
  input: AbortTurnInput,
  journalOptions: JournalWriterOptions = {},
): Promise<AbortTurnResult> {
  const session = await lockSessionForUpdate(tx, input.ownerId, input.sessionId);
  if ((input.origin ?? 'api') === 'api' && session.deletingAt !== null) {
    throw new DbError('SESSION_DELETING', 'Session is being deleted');
  }
  const activeTurnId = session.activeTurnId;
  if (activeTurnId === null || (input.requestedTurnId && input.requestedTurnId !== activeTurnId)) {
    throw new DbError('NO_ACTIVE_TURN', 'No active Turn to abort');
  }
  const locks = await acquireJournalLocks(tx, {
    ownerId: input.ownerId,
    turnId: activeTurnId,
    sessionId: input.sessionId,
  });
  const turn = locks.turn;
  if (!isActiveTurnStatus(turn.status)) {
    throw new DbError('NO_ACTIVE_TURN', 'No active Turn to abort');
  }
  if (turn.executionMode === 'scoped') {
    const cause = input.origin === 'delete' ? 'delete' : 'abort';
    const immediate =
      turn.status === 'pending' && turn.dispatchState === 'queued' && turn.runtimeId === null;
    const result = await requestFinish(tx, {
      ownerId: input.ownerId,
      sessionId: input.sessionId,
      turnId: turn.id,
      cause,
      ...(immediate ? { candidate: { status: 'aborted', failureReason: null } } : {}),
    });
    if (!result) throw new DbError('NO_ACTIVE_TURN');
    if (immediate) {
      await tx
        .update(managedSessions)
        .set({ cleanupStep: 'verify' })
        .where(eq(managedSessions.id, input.sessionId));
      const terminal = await finalizeScopedTurn(
        tx,
        {
          ownerId: input.ownerId,
          sessionId: input.sessionId,
          turnId: turn.id,
          release: { kind: 'unused' },
          flushConfirmed: false,
        },
        journalOptions,
      );
      if (!terminal) throw new DbError('NO_ACTIVE_TURN');
      return {
        immediate: true,
        status: 'aborted',
        turn: terminal.turn,
        event: terminal.event,
        operations: [result.finish],
        cancelledOperations: [],
      };
    }
    return {
      immediate: false,
      status: 'aborting',
      turn: result.turn,
      event: null,
      operations: [result.finish],
      cancelledOperations: [],
    };
  }
  const at = input.at ?? new Date();
  const transition = transitionTurn(turnMachineState(turn), {
    type: 'abort_requested',
    at: at.toISOString(),
  });
  if (!transition.ok) {
    if (transition.code === 'TURN_ALREADY_TERMINAL') {
      throw new DbError('NO_ACTIVE_TURN', 'No active Turn to abort');
    }
    throw new DbError('ILLEGAL_TRANSITION', `Abort transition failed: ${transition.code}`);
  }

  const effects = transition.effects;
  if (transition.state.status === 'aborted' && transition.state.endedAt !== null) {
    const cancelledOperations = await cancelQueuedOperationsForTurnInTransaction(tx, {
      ownerId: input.ownerId,
      turnId: turn.id,
      types: ['turn.dispatch'],
    });
    const terminal = await appendTerminalInTransaction(
      tx,
      {
        ownerId: input.ownerId,
        turnId: turn.id,
        sessionId: input.sessionId,
        status: 'aborted',
        endedAt: at,
        eventId: deriveEventId('turn.aborted', turn.id),
      },
      journalOptions,
    );
    return {
      immediate: true,
      status: 'aborted',
      turn: terminal.turn,
      event: terminal.event,
      cancelledOperations,
      operations: [],
    };
  }

  const turnRows = await tx
    .update(turns)
    .set({
      status: transition.state.status,
      updatedAt: at,
    })
    .where(and(eq(turns.id, turn.id), eq(turns.ownerId, input.ownerId)))
    .returning();
  const updatedTurn = turnRows[0];
  if (!updatedTurn) {
    throw new DbError('TURN_NOT_FOUND', `Turn ${turn.id} not found`);
  }

  const operationsCreated: EnqueuedOperation[] = [];
  const runtimeGeneration = locks.runtime?.generation ?? turn.runtimeGeneration ?? null;
  const ensureOperation = async (type: string) => {
    const existing = await tx
      .select({ id: operations.id })
      .from(operations)
      .where(
        and(
          eq(operations.turnId, turn.id),
          eq(operations.ownerId, input.ownerId),
          eq(operations.type, type),
          sql`${operations.state} in ('queued', 'running')`,
        ),
      )
      .limit(1);
    if (existing.length > 0) return;
    operationsCreated.push(
      await enqueueOperationInTransaction(tx, {
        ownerId: input.ownerId,
        type,
        sessionId: input.sessionId,
        turnId: turn.id,
        runtimeGeneration,
        traceId: input.traceId ?? null,
      }),
    );
  };
  for (const effect of effects) {
    if (
      effect.type === 'ensure_interrupt_operation' ||
      effect.type === 'register_interrupt_operation'
    ) {
      await ensureOperation('turn.interrupt');
    } else if (effect.type === 'register_dispatch_reconcile_operation') {
      await ensureOperation('turn.reconcile');
    }
  }

  return {
    immediate: false,
    status: 'aborting',
    turn: updatedTurn,
    event: null,
    cancelledOperations: [],
    operations: operationsCreated,
  };
}

export class TurnRepository {
  constructor(
    private readonly db: Db,
    private readonly journalOptions: JournalWriterOptions = {},
  ) {}

  accept(input: AcceptTurnInput): Promise<AcceptTurnResult> {
    return withAppOwnerScope(this.db, input.ownerId, (tx) =>
      acceptTurnInTransaction(tx, input, this.journalOptions),
    );
  }

  get(ownerId: string, turnId: string): Promise<TurnRow | null> {
    return getTurnById(this.db, ownerId, turnId);
  }

  list(ownerId: string, sessionId: string, options: ListTurnsOptions = {}): Promise<TurnRow[]> {
    return listTurns(this.db, ownerId, sessionId, options);
  }

  journal(
    ownerId: string,
    turnId: string,
    options: { afterSeq?: number; limit?: number } = {},
  ): Promise<TurnJournal | null> {
    return getTurnJournal(this.db, ownerId, turnId, options);
  }

  markPromptAccepted(input: MarkPromptAcceptedInput): Promise<MarkPromptAcceptedResult> {
    return withAppOwnerScope(this.db, input.ownerId, (tx) =>
      markPromptAcceptedInTransaction(tx, input, this.journalOptions),
    );
  }

  abort(input: AbortTurnInput): Promise<AbortTurnResult> {
    return withAppOwnerScope(this.db, input.ownerId, (tx) =>
      abortTurnInTransaction(tx, input, this.journalOptions),
    );
  }

  appendAgentBatch(input: AgentBatchInput): Promise<AgentBatchResult> {
    return withAppOwnerScope(this.db, input.ownerId, (tx) =>
      appendAgentBatchInTransaction(tx, input, this.journalOptions),
    );
  }

  appendTerminal(
    input: Parameters<typeof appendTerminalInTransaction>[1],
  ): Promise<TerminalJournalResult> {
    return withAppOwnerScope(this.db, input.ownerId, (tx) =>
      appendTerminalInTransaction(tx, input, this.journalOptions),
    );
  }
}
