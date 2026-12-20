import { and, eq, sql } from 'drizzle-orm';
import { deriveEventId, type DurableCursor, type FailureReason } from '@cloud-opencode/contracts';
import {
  evaluateReconciliationOutcome,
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
  type FollowUpOperation,
  type JournalWriterOptions,
  type TerminalJournalResult,
} from './journal.js';
import { acquireJournalLocks } from './locks.js';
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
