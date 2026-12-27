import { isDeepStrictEqual } from 'node:util';
import { and, eq, ne, sql } from 'drizzle-orm';
import {
  deriveEventId,
  type DurableCursor,
  type FailureReason,
  type ScopedRecoveryRequest,
  type ScopedRecoveryResponse,
  type TurnStatus,
} from '@cloud-opencode/contracts';
import {
  evaluateReconciliationOutcome,
  isTurnTerminal,
  transitionOpencodeSessionState,
  transitionReconciliationState,
  type OpencodeSessionState,
  type RequestedTurnTerminal,
  type TurnReconciliationState,
} from '@cloud-opencode/domain';
import { withAppOwnerScope, type Db, type DbTransaction } from './client.js';
import { DbError } from './errors.js';
import {
  appendTerminalInTransaction,
  requestFinish,
  type FollowUpOperation,
  type JournalWriterOptions,
  type TerminalJournalResult,
} from './journal.js';
import {
  acquireJournalLocks,
  findTurnUnlocked,
  lockRuntimeForUpdate,
  lockSessionForUpdate,
  lockTurnForUpdate,
} from './locks.js';
import {
  managedSessions,
  turnReconciliations,
  turns,
  type ManagedSessionRow,
  type TurnReconciliationRow,
  type TurnRow,
} from './schema.js';

export interface BeginReconciliationInput {
  ownerId: string;
  turnId: string;
  sessionId?: string | null;
  reason: string;
  startCursor?: DurableCursor | null;
  details?: Record<string, unknown> | null;
  reconcileDeadline?: Date | null;
}

export async function beginReconciliationInTransaction(
  tx: DbTransaction,
  input: BeginReconciliationInput,
): Promise<TurnReconciliationRow> {
  const locks = await acquireJournalLocks(tx, {
    ownerId: input.ownerId,
    turnId: input.turnId,
    sessionId: input.sessionId,
  });
  const { turn } = locks;

  const existingRows = await tx
    .select()
    .from(turnReconciliations)
    .where(
      and(eq(turnReconciliations.turnId, turn.id), eq(turnReconciliations.ownerId, input.ownerId)),
    )
    .for('update');
  const existing = existingRows[0];
  if (existing) {
    return existing;
  }

  const now = new Date();
  const insertedRows = await tx
    .insert(turnReconciliations)
    .values({
      turnId: turn.id,
      sessionId: turn.sessionId,
      ownerId: input.ownerId,
      reason: input.reason,
      state: 'pending',
      startCursor: input.startCursor ?? turn.opencodeStartCursor ?? null,
      details: input.details ?? null,
      updatedAt: now,
    })
    .returning();
  const reconciliation = insertedRows[0];
  if (!reconciliation) {
    throw new DbError('INTERNAL_ERROR', 'Failed to insert turn reconciliation');
  }

  await tx
    .update(turns)
    .set({
      dispatchState: 'reconciling',
      ...(input.reconcileDeadline !== undefined
        ? { reconcileDeadline: input.reconcileDeadline }
        : {}),
      updatedAt: now,
    })
    .where(
      and(
        eq(turns.id, turn.id),
        eq(turns.ownerId, input.ownerId),
        sql`${turns.status} in ('pending', 'running', 'aborting')`,
      ),
    );

  return reconciliation;
}

export interface UpdateReconciliationDrainInput {
  ownerId: string;
  turnId: string;
  reconciledAgentSeq?: number | null;
  endCursor?: DurableCursor | null;
  details?: Record<string, unknown> | null;
}

export async function updateReconciliationDrainInTransaction(
  tx: DbTransaction,
  input: UpdateReconciliationDrainInput,
): Promise<TurnReconciliationRow> {
  await acquireJournalLocks(tx, {
    ownerId: input.ownerId,
    turnId: input.turnId,
  });
  const rows = await tx
    .select()
    .from(turnReconciliations)
    .where(
      and(
        eq(turnReconciliations.turnId, input.turnId),
        eq(turnReconciliations.ownerId, input.ownerId),
      ),
    )
    .for('update');
  const existing = rows[0];
  if (!existing) {
    throw new DbError('INTERNAL_ERROR', `Reconciliation for Turn ${input.turnId} not found`);
  }
  if (existing.state !== 'pending' && existing.state !== 'draining') {
    throw new DbError('ILLEGAL_TRANSITION', `Reconciliation state ${existing.state} cannot drain`);
  }
  let nextState: TurnReconciliationState = existing.state as TurnReconciliationState;
  if (existing.state === 'pending') {
    const transition = transitionReconciliationState(nextState, 'begin_drain');
    if (!transition.ok) {
      throw new DbError('ILLEGAL_TRANSITION', 'Invalid reconciliation drain transition');
    }
    nextState = transition.state;
  }
  const updatedRows = await tx
    .update(turnReconciliations)
    .set({
      state: nextState,
      ...(input.reconciledAgentSeq !== undefined
        ? { reconciledAgentSeq: input.reconciledAgentSeq }
        : {}),
      ...(input.endCursor !== undefined ? { endCursor: input.endCursor } : {}),
      ...(input.details !== undefined ? { details: input.details } : {}),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(turnReconciliations.turnId, input.turnId),
        eq(turnReconciliations.ownerId, input.ownerId),
      ),
    )
    .returning();
  const updated = updatedRows[0];
  if (!updated) {
    throw new DbError('INTERNAL_ERROR', 'Failed to update reconciliation');
  }
  return updated;
}

export interface CompleteReconciliationInput {
  ownerId: string;
  turnId: string;
  cursorConfirmed: boolean;
  endCursor?: DurableCursor | null;
  reconciledAgentSeq?: number | null;
  details?: Record<string, unknown> | null;
  terminalTurn?:
    | {
        status: 'failed';
        failureReason?: FailureReason;
        failureDetail?: Record<string, unknown> | null;
      }
    | { status: 'aborted' }
    | null;
  terminalEventId?: string;
  followUpOperations?: FollowUpOperation[];
}

export interface CompleteReconciliationResult {
  reconciliation: TurnReconciliationRow;
  session: ManagedSessionRow;
  turn: TurnRow;
  outcome: ReturnType<typeof evaluateReconciliationOutcome>;
  terminal: TerminalJournalResult | null;
}

export async function completeReconciliationInTransaction(
  tx: DbTransaction,
  input: CompleteReconciliationInput,
  journalOptions: JournalWriterOptions = {},
): Promise<CompleteReconciliationResult> {
  const locks = await acquireJournalLocks(tx, {
    ownerId: input.ownerId,
    turnId: input.turnId,
  });
  const { session, turn } = locks;
  const rows = await tx
    .select()
    .from(turnReconciliations)
    .where(
      and(
        eq(turnReconciliations.turnId, input.turnId),
        eq(turnReconciliations.ownerId, input.ownerId),
      ),
    )
    .for('update');
  const existing = rows[0];
  if (!existing) {
    throw new DbError('INTERNAL_ERROR', `Reconciliation for Turn ${input.turnId} not found`);
  }

  const desiredState: TurnReconciliationState = input.cursorConfirmed ? 'complete' : 'error';
  let nextState = existing.state as TurnReconciliationState;
  if (nextState !== desiredState) {
    if (nextState === 'complete' || nextState === 'error') {
      throw new DbError('ILLEGAL_TRANSITION', `Reconciliation is already ${nextState}`);
    }
    if (nextState === 'pending' && input.cursorConfirmed) {
      const draining = transitionReconciliationState(nextState, 'begin_drain');
      if (!draining.ok) {
        throw new DbError('ILLEGAL_TRANSITION', 'Invalid reconciliation transition');
      }
      nextState = draining.state;
    }
    const transition = transitionReconciliationState(
      nextState,
      input.cursorConfirmed ? 'cursor_confirmed' : 'cursor_unconfirmed',
    );
    if (!transition.ok) {
      throw new DbError('ILLEGAL_TRANSITION', 'Invalid reconciliation completion transition');
    }
    nextState = transition.state;
  }

  const requestedTerminal: RequestedTurnTerminal | null = input.terminalTurn
    ? input.terminalTurn.status === 'failed'
      ? {
          status: 'failed',
          failureReason: input.terminalTurn.failureReason ?? 'internal_error',
        }
      : { status: 'aborted' }
    : null;
  const outcome = evaluateReconciliationOutcome({
    cursorConfirmed: input.cursorConfirmed,
    terminalTurn: requestedTerminal,
  });

  const finalCursor = input.endCursor ?? existing.endCursor ?? null;
  const now = new Date();

  // Validate/apply the Session state transition before touching domain rows.
  let nextOpenCodeState = session.opencodeSessionState as OpencodeSessionState;
  if (input.cursorConfirmed) {
    if (nextOpenCodeState === 'recovery_required') {
      const recovered = transitionOpencodeSessionState(nextOpenCodeState, 'recovery_completed');
      if (recovered.ok) nextOpenCodeState = recovered.state;
    } else if (nextOpenCodeState === 'uninitialized') {
      const allocated = transitionOpencodeSessionState(nextOpenCodeState, 'allocate_id');
      if (allocated.ok) {
        nextOpenCodeState = allocated.state;
        const confirmed = transitionOpencodeSessionState(nextOpenCodeState, 'create_confirmed');
        if (confirmed.ok) nextOpenCodeState = confirmed.state;
      }
    } else if (nextOpenCodeState === 'creating') {
      const confirmed = transitionOpencodeSessionState(nextOpenCodeState, 'create_confirmed');
      if (confirmed.ok) nextOpenCodeState = confirmed.state;
    }
  } else {
    nextOpenCodeState = outcome.opencodeSessionState as OpencodeSessionState;
  }

  const reconciliationRows = await tx
    .update(turnReconciliations)
    .set({
      state: nextState,
      ...(input.endCursor !== undefined ? { endCursor: input.endCursor } : {}),
      ...(input.reconciledAgentSeq !== undefined
        ? { reconciledAgentSeq: input.reconciledAgentSeq }
        : {}),
      ...(input.details !== undefined ? { details: input.details } : {}),
      updatedAt: now,
    })
    .where(
      and(
        eq(turnReconciliations.turnId, input.turnId),
        eq(turnReconciliations.ownerId, input.ownerId),
      ),
    )
    .returning();
  const reconciliation = reconciliationRows[0];
  if (!reconciliation) {
    throw new DbError('INTERNAL_ERROR', 'Failed to complete reconciliation');
  }

  let updatedTurn = turn;
  let terminal: TerminalJournalResult | null = null;
  const requestedDetail =
    input.terminalTurn?.status === 'failed' ? (input.terminalTurn.failureDetail ?? null) : null;
  if (
    outcome.turnTerminal &&
    outcome.releaseActiveTurn &&
    (turn.status === 'pending' || turn.status === 'running' || turn.status === 'aborting')
  ) {
    terminal = await appendTerminalInTransaction(
      tx,
      {
        ownerId: input.ownerId,
        turnId: turn.id,
        sessionId: turn.sessionId,
        status: outcome.turnTerminal.status,
        failureReason: outcome.turnTerminal.failureReason,
        failureDetail: requestedDetail,
        endedAt: now,
        eventId:
          input.terminalEventId ?? deriveEventId(`turn.${outcome.turnTerminal.status}`, turn.id),
        opencodeEndCursor: input.cursorConfirmed ? finalCursor : null,
        followUpOperations: input.followUpOperations ?? [],
      },
      journalOptions,
    );
    updatedTurn = terminal.turn;
  } else if (
    outcome.turnTerminal &&
    (turn.status === 'pending' || turn.status === 'running' || turn.status === 'aborting')
  ) {
    // Defensive: evaluateReconciliationOutcome sets releaseActiveTurn whenever
    // turnTerminal is present, so this branch is currently unreachable.
    updatedTurn = turn;
  }

  const cursorSet = input.cursorConfirmed && finalCursor !== null;
  const sessionRows = await tx
    .update(managedSessions)
    .set({
      opencodeSessionState: nextOpenCodeState,
      ...(cursorSet ? { opencodeDurableCursor: finalCursor } : {}),
      version: sql`${managedSessions.version} + 1`,
      lastActivityAt: now,
      updatedAt: now,
    })
    .where(and(eq(managedSessions.id, session.id), eq(managedSessions.ownerId, input.ownerId)))
    .returning();
  const updatedSession = sessionRows[0];
  if (!updatedSession) {
    throw new DbError('SESSION_NOT_FOUND', `Session ${session.id} not found`);
  }

  return {
    reconciliation,
    session: updatedSession,
    turn: updatedTurn,
    outcome,
    terminal,
  };
}

export async function getReconciliation(
  db: Db,
  ownerId: string,
  turnId: string,
): Promise<TurnReconciliationRow | null> {
  return withAppOwnerScope(db, ownerId, async (tx) => {
    const rows = await tx
      .select()
      .from(turnReconciliations)
      .where(and(eq(turnReconciliations.turnId, turnId), eq(turnReconciliations.ownerId, ownerId)));
    return rows[0] ?? null;
  });
}

export class ReconciliationRepository {
  constructor(
    private readonly db: Db,
    private readonly journalOptions: JournalWriterOptions = {},
  ) {}

  begin(input: BeginReconciliationInput): Promise<TurnReconciliationRow> {
    return withAppOwnerScope(this.db, input.ownerId, (tx) =>
      beginReconciliationInTransaction(tx, input),
    );
  }

  drain(input: UpdateReconciliationDrainInput): Promise<TurnReconciliationRow> {
    return withAppOwnerScope(this.db, input.ownerId, (tx) =>
      updateReconciliationDrainInTransaction(tx, input),
    );
  }

  complete(input: CompleteReconciliationInput): Promise<CompleteReconciliationResult> {
    return withAppOwnerScope(this.db, input.ownerId, (tx) =>
      completeReconciliationInTransaction(tx, input, this.journalOptions),
    );
  }

  get(ownerId: string, turnId: string): Promise<TurnReconciliationRow | null> {
    return getReconciliation(this.db, ownerId, turnId);
  }
}

export async function completeScopedRecovery(
  tx: DbTransaction,
  ownerId: string,
  runtimeId: string,
  proof: ScopedRecoveryRequest,
): Promise<{
  response: ScopedRecoveryResponse;
  finish?: Awaited<ReturnType<typeof requestFinish>>;
}> {
  const session = await lockSessionForUpdate(tx, ownerId, proof.sessionId);
  if (session.activeTurnId !== proof.turnId || session.currentRuntimeId !== runtimeId) {
    throw new DbError('RUNTIME_NOT_CURRENT', 'Recovery Turn is no longer current');
  }
  const oldPreview =
    proof.recoverTurnId && proof.recoverTurnId !== proof.turnId
      ? await findTurnUnlocked(tx, ownerId, proof.recoverTurnId)
      : null;
  if (proof.recoverTurnId && (!oldPreview || oldPreview.sessionId !== session.id)) {
    throw new DbError('SESSION_RECOVERY_REQUIRED', 'Recovery target is not in this Session');
  }
  const runtimesToLock = [
    ...new Set([runtimeId, ...(oldPreview?.runtimeId ? [oldPreview.runtimeId] : [])]),
  ].sort();
  for (const id of runtimesToLock) {
    const runtime = await lockRuntimeForUpdate(tx, ownerId, id);
    if (id === runtimeId && runtime?.generation !== proof.runtimeGeneration) {
      throw new DbError('RUNTIME_GENERATION_MISMATCH');
    }
  }
  const lockedTurns = new Map<string, TurnRow>();
  for (const id of [proof.turnId, ...(oldPreview ? [oldPreview.id] : [])].sort()) {
    lockedTurns.set(id, await lockTurnForUpdate(tx, ownerId, id));
  }
  const turn = lockedTurns.get(proof.turnId);
  if (
    !turn ||
    turn.executionMode !== 'scoped' ||
    turn.sessionId !== session.id ||
    turn.runtimeId !== runtimeId ||
    turn.runtimeGeneration !== proof.runtimeGeneration
  ) {
    throw new DbError(
      'RUNTIME_NOT_CURRENT',
      'Recovery request does not match the current generation',
    );
  }
  const drainOnly: ScopedRecoveryResponse = {
    ok: true,
    action: 'drain_only',
    confirmedCursor: session.opencodeDurableCursor,
  };
  if (session.deletingAt !== null) return { response: drainOnly };
  if (turn.recoveryReceipt) {
    if (!isDeepStrictEqual(turn.recoveryReceipt, proof)) {
      throw new DbError('SESSION_RECOVERY_REQUIRED', 'Recovery replay proof does not match');
    }
    return {
      response: { ok: true, action: 'continue', confirmedCursor: turn.opencodeStartCursor },
    };
  }
  if (
    !session.dbDirty ||
    session.recoverTurnId !== proof.recoverTurnId ||
    turn.status !== 'pending' ||
    turn.dispatchState !== 'queued' ||
    session.cleanupStep !== null
  ) {
    throw new DbError('SESSION_RECOVERY_REQUIRED', 'Recovery state no longer matches bootstrap');
  }

  if ('errorCode' in proof) {
    await tx
      .update(managedSessions)
      .set({
        opencodeSessionState: 'recovery_required',
        updatedAt: sql`clock_timestamp()`,
        version: session.version + 1,
      })
      .where(eq(managedSessions.id, session.id));
    const finish = await requestFinish(tx, {
      ownerId,
      sessionId: session.id,
      turnId: turn.id,
      runtimeId,
      runtimeGeneration: proof.runtimeGeneration,
      cause: 'startup',
      candidate: { status: 'failed', failureReason: 'runtime_start_failed' },
    });
    return { response: drainOnly, finish };
  }

  const { expectedCursor, observedCursor, endCursor } = proof;
  if (
    !isDeepStrictEqual(expectedCursor, session.opencodeDurableCursor) ||
    observedCursor.aggregateID !== session.opencodeSessionId ||
    (expectedCursor &&
      (observedCursor.aggregateID !== expectedCursor.aggregateID ||
        observedCursor.seq < expectedCursor.seq))
  ) {
    throw new DbError(
      'SESSION_RECOVERY_REQUIRED',
      'Observed cursor did not reach the confirmed position',
    );
  }

  const pending = await tx
    .select()
    .from(turnReconciliations)
    .where(
      and(
        eq(turnReconciliations.ownerId, ownerId),
        eq(turnReconciliations.sessionId, session.id),
        ne(turnReconciliations.state, 'complete'),
      ),
    )
    .limit(2)
    .for('update');
  let confirmedCursor = expectedCursor;
  if (oldPreview) {
    const old = lockedTurns.get(oldPreview.id);
    if (
      !old ||
      !isTurnTerminal(old.status as TurnStatus) ||
      old.runtimeGeneration !== proof.oldGeneration ||
      proof.oldGeneration === null ||
      proof.reconciledAgentSeq === null ||
      proof.reconciledAgentSeq < old.lastAgentSeq ||
      !endCursor ||
      endCursor.aggregateID !== observedCursor.aggregateID ||
      endCursor.seq > observedCursor.seq ||
      (expectedCursor && endCursor.seq < expectedCursor.seq) ||
      pending.length !== 1 ||
      pending[0]?.turnId !== old.id ||
      pending[0].state !== 'pending'
    ) {
      throw new DbError('SESSION_RECOVERY_REQUIRED', 'Old Turn recovery evidence is incomplete');
    }
    await tx
      .update(turnReconciliations)
      .set({
        state: 'complete',
        endCursor,
        reconciledAgentSeq: proof.reconciledAgentSeq < 0 ? null : proof.reconciledAgentSeq,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(eq(turnReconciliations.turnId, old.id));
    confirmedCursor = endCursor;
  } else if (
    proof.oldGeneration !== null ||
    proof.reconciledAgentSeq !== null ||
    endCursor !== null ||
    pending.length !== 0
  ) {
    throw new DbError('SESSION_RECOVERY_REQUIRED', 'Unexpected old Turn evidence');
  }

  await tx
    .update(turns)
    .set({
      opencodeStartCursor: confirmedCursor,
      recoveryReceipt: proof,
      updatedAt: sql`clock_timestamp()`,
    })
    .where(eq(turns.id, turn.id));
  await tx
    .update(managedSessions)
    .set({
      opencodeDurableCursor: confirmedCursor,
      dbDirty: false,
      recoverTurnId: null,
      opencodeSessionState: 'ready',
      updatedAt: sql`clock_timestamp()`,
      version: session.version + 1,
    })
    .where(eq(managedSessions.id, session.id));
  return { response: { ok: true, action: 'continue', confirmedCursor } };
}
