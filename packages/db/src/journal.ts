import { isDeepStrictEqual } from 'node:util';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import {
  checkTerminalEventPlacement,
  classifyOpencodeExecutionTerminal,
  deriveEventId,
  type AgentEvent,
  type DurableCursor,
  type FailureReason,
  type TurnStatus,
} from '@cloud-opencode/contracts';
import {
  isTurnTerminal,
  transitionTurn,
  type ScopedTerminal,
  type TurnDispatchState,
  type TurnMachineState,
} from '@cloud-opencode/domain';
import { withAppOwnerScope, type Db, type DbTransaction } from './client.js';
import { DbError } from './errors.js';
import { acquireJournalLocks, type JournalLocks } from './locks.js';
import { enqueueOperationInTransaction, type EnqueueOperationInput } from './operations.js';
import {
  managedSessions,
  runtimes,
  turnEvents,
  turnReconciliations,
  turns,
  type ManagedSessionRow,
  type RuntimeRow,
  type TurnEventRow,
  type TurnRow,
} from './schema.js';

export type CpJournalEventType =
  'turn.accepted' | 'runtime.starting' | 'runtime.ready' | 'turn.started';

export type TerminalEventStatus = 'completed' | 'failed' | 'aborted';

export interface JournalAuditEntry {
  kind: 'ignored_delayed_event' | 'duplicate_event' | 'ignored_terminal_conflict';
  ownerId: string;
  turnId: string;
  eventId?: string;
  type?: string;
  turnStatus?: string;
  message: string;
}

export interface JournalWriterOptions {
  /** TTL applied to all events in the terminal transaction; default 24 hours. */
  journalTtlHours?: number;
  /** Audit sink for delayed events / conflicts. Defaults to console.warn. */
  audit?: (entry: JournalAuditEntry) => void;
}

export interface AppendJournalEventInput {
  ownerId: string;
  turnId: string;
  sessionId?: string | null;
  runtimeId?: string | null;
  type: CpJournalEventType;
  payload: Record<string, unknown>;
  eventId?: string;
  runtimeGeneration?: number | null;
  operationId?: string | null;
}

export interface AppendJournalEventResult {
  applied: boolean;
  duplicate: boolean;
  ignored: boolean;
  reason?: 'TURN_ALREADY_TERMINAL';
  event: TurnEventRow | null;
  turn: TurnRow;
  lastSeq: number;
}

export interface AgentBatchInput {
  ownerId: string;
  sessionId: string;
  turnId: string;
  runtimeId?: string | null;
  runtimeGeneration: number;
  firstAgentSeq: number;
  lastAgentSeq: number;
  events: AgentEvent[];
  terminalCursor?: {
    opencodeEndCursor: DurableCursor;
    watermark?: string;
  } | null;
  failureReason?: FailureReason | null;
  failureDetail?: Record<string, unknown> | null;
  followUpOperations?: FollowUpOperation[];
}

export interface TerminalJournalPayload {
  status: TerminalEventStatus;
  reason: FailureReason | null;
  lastSeq: number;
}

export interface TerminalOutcome {
  event: TurnEventRow;
  turn: TurnRow;
  session: ManagedSessionRow;
  runtime: RuntimeRow | null;
  operations: Awaited<ReturnType<typeof enqueueOperationInTransaction>>[];
}

export interface AgentBatchResult {
  applied: boolean;
  duplicate: boolean;
  ignored: boolean;
  reason?: 'TURN_ALREADY_TERMINAL';
  ackAgentSeq: number;
  lastSeq: number;
  turn: TurnRow;
  insertedEvents: TurnEventRow[];
  finish?: Awaited<ReturnType<typeof enqueueOperationInTransaction>>;
  terminal: TerminalOutcome | null;
}

export interface TerminalJournalInput {
  ownerId: string;
  turnId: string;
  sessionId?: string | null;
  runtimeId?: string | null;
  status: TerminalEventStatus;
  failureReason?: FailureReason | null;
  failureDetail?: Record<string, unknown> | null;
  endedAt?: Date;
  eventId?: string;
  opencodeEndCursor?: DurableCursor | null;
  followUpOperations?: FollowUpOperation[];
}

export interface TerminalJournalResult {
  applied: boolean;
  duplicate: boolean;
  ignored: boolean;
  reason?: 'TURN_ALREADY_TERMINAL';
  event: TurnEventRow | null;
  turn: TurnRow;
  session: ManagedSessionRow | null;
  lastSeq: number;
  terminal: TerminalOutcome | null;
}

export type FollowUpOperation = Omit<EnqueueOperationInput, 'ownerId'>;

const DEFAULT_JOURNAL_TTL_HOURS = 24;

function defaultCpEventId(input: AppendJournalEventInput, turn: TurnRow): string {
  if (input.eventId) return input.eventId;
  switch (input.type) {
    case 'turn.accepted':
      return deriveEventId('turn.accepted', input.turnId);
    case 'turn.started':
      return deriveEventId('turn.started', input.turnId);
    case 'runtime.starting':
      return deriveEventId(
        'runtime.starting',
        input.turnId,
        String(input.payload.step ?? ''),
        String(input.runtimeGeneration ?? turn.runtimeGeneration ?? ''),
      );
    case 'runtime.ready':
      return deriveEventId(
        'runtime.ready',
        input.turnId,
        String(input.runtimeGeneration ?? turn.runtimeGeneration ?? ''),
      );
  }
}

function defaultTerminalEventId(turnId: string, status: TerminalEventStatus): string {
  return deriveEventId(`turn.${status}`, turnId);
}

function terminalEventType(status: TerminalEventStatus): string {
  return `turn.${status}`;
}

function terminalEventPayload(
  status: TerminalEventStatus,
  failureReason: FailureReason | null,
  lastSeq: number,
): TerminalJournalPayload {
  return {
    status,
    reason: status === 'failed' ? failureReason : null,
    lastSeq,
  };
}

async function findEventByEventId(
  tx: DbTransaction,
  ownerId: string,
  eventId: string,
): Promise<TurnEventRow | null> {
  const rows = await tx
    .select()
    .from(turnEvents)
    .where(and(eq(turnEvents.ownerId, ownerId), eq(turnEvents.eventId, eventId)));
  return rows[0] ?? null;
}

async function auditRejectedEvent(
  options: JournalWriterOptions,
  entry: JournalAuditEntry,
): Promise<void> {
  if (options.audit) {
    options.audit(entry);
  } else {
    console.warn('[control-journal-audit]', JSON.stringify(entry));
  }
}

async function finalizeTerminalInTransaction(
  tx: DbTransaction,
  ownerId: string,
  locks: JournalLocks,
  input: {
    status: TerminalEventStatus;
    failureReason: FailureReason | null;
    failureDetail: Record<string, unknown> | null;
    endedAt: Date;
    terminalSeq: number;
    lastAgentSeq: number;
    eventId: string;
    opencodeEndCursor: DurableCursor | null;
    followUpOperations: FollowUpOperation[];
    options: JournalWriterOptions;
    scopedRelease?: { dirty: boolean; recoverTurnId: string | null };
  },
): Promise<TerminalOutcome> {
  const { status, failureReason, failureDetail, endedAt, terminalSeq, lastAgentSeq } = input;
  const turnId = locks.turn.id;
  const sessionId = locks.turn.sessionId;

  const insertedEvents = await tx
    .insert(turnEvents)
    .values({
      turnId,
      sessionId,
      ownerId,
      seq: terminalSeq,
      eventId: input.eventId,
      agentSeq: null,
      type: terminalEventType(status),
      payload: terminalEventPayload(status, failureReason, terminalSeq) as unknown as Record<
        string,
        unknown
      >,
    })
    .returning();
  const terminalEvent = insertedEvents[0];
  if (!terminalEvent) {
    throw new DbError('INTERNAL_ERROR', 'Failed to insert terminal event');
  }

  const updatedTurnRows = await tx
    .update(turns)
    .set({
      status,
      failureReason: status === 'failed' ? failureReason : null,
      failureDetail: status === 'failed' ? failureDetail : null,
      endedAt,
      lastSeq: terminalSeq,
      lastAgentSeq,
      ...(input.opencodeEndCursor ? { opencodeEndCursor: input.opencodeEndCursor } : {}),
      updatedAt: endedAt,
    })
    .where(
      and(
        eq(turns.id, turnId),
        eq(turns.ownerId, ownerId),
        inArray(turns.status, ['pending', 'running', 'aborting']),
      ),
    )
    .returning();
  const updatedTurn = updatedTurnRows[0];
  if (!updatedTurn) {
    throw new DbError('TURN_ALREADY_TERMINAL', `Turn ${turnId} is already terminal`);
  }

  const ttlHours = input.options.journalTtlHours ?? DEFAULT_JOURNAL_TTL_HOURS;
  const expiresAt = new Date(endedAt.getTime() + ttlHours * 60 * 60 * 1000);
  await tx
    .update(turnEvents)
    .set({ expiresAt })
    .where(
      and(
        eq(turnEvents.turnId, turnId),
        eq(turnEvents.ownerId, ownerId),
        isNull(turnEvents.expiresAt),
      ),
    );

  // Release active_turn_id only if it still points at this Turn. Never touch
  // deleting_at or other Session state.
  const clearedSessionRows = await tx
    .update(managedSessions)
    .set({
      activeTurnId: null,
      ...(input.scopedRelease
        ? {
            currentRuntimeId: null,
            cleanupStep: null,
            cleanupSince: null,
            cleanupError: null,
            nextProbeAt: null,
            dbDirty: input.scopedRelease.dirty,
            recoverTurnId: input.scopedRelease.recoverTurnId,
          }
        : {}),
      version: sql`${managedSessions.version} + 1`,
      lastActivityAt: endedAt,
      updatedAt: endedAt,
    })
    .where(
      and(
        eq(managedSessions.id, sessionId),
        eq(managedSessions.ownerId, ownerId),
        eq(managedSessions.activeTurnId, turnId),
      ),
    )
    .returning();
  let updatedSession = clearedSessionRows[0] ?? locks.session;

  if (input.opencodeEndCursor) {
    const cursorRows = await tx
      .update(managedSessions)
      .set({
        opencodeDurableCursor: input.opencodeEndCursor,
        opencodeSessionState: sql`case
          when ${managedSessions.opencodeSessionState} = 'recovery_required'
            then ${managedSessions.opencodeSessionState}
          else 'ready'
        end`,
        updatedAt: endedAt,
      })
      .where(and(eq(managedSessions.id, sessionId), eq(managedSessions.ownerId, ownerId)))
      .returning();
    if (cursorRows[0]) {
      updatedSession = cursorRows[0];
    }
  }

  let updatedRuntime: RuntimeRow | null = locks.runtime;
  if (locks.runtime) {
    const runtimeRows = await tx
      .update(runtimes)
      .set(
        input.scopedRelease
          ? { endedAt, updatedAt: endedAt }
          : { state: 'ready', updatedAt: endedAt },
      )
      .where(
        and(
          eq(runtimes.id, locks.runtime.id),
          eq(runtimes.ownerId, ownerId),
          input.scopedRelease ? undefined : eq(runtimes.state, 'busy'),
        ),
      )
      .returning();
    if (runtimeRows[0]) {
      updatedRuntime = runtimeRows[0];
    }
  }

  const operations: TerminalOutcome['operations'] = [];
  for (const followUp of input.followUpOperations) {
    const enqueued = await enqueueOperationInTransaction(tx, {
      ...followUp,
      ownerId,
      sessionId: followUp.sessionId ?? sessionId,
    });
    operations.push(enqueued);
  }

  return {
    event: terminalEvent,
    turn: updatedTurn,
    session: updatedSession,
    runtime: updatedRuntime,
    operations,
  };
}

type ScopedFinishCause =
  'execution' | 'abort' | 'delete' | 'timeout' | 'lost' | 'startup' | 'journal';

interface ScopedFinishInput {
  ownerId: string;
  turnId: string;
  sessionId?: string;
  runtimeId?: string;
  runtimeGeneration?: number;
  cause: ScopedFinishCause;
  candidate?: ScopedTerminal;
}

function assertScopedActive(locks: JournalLocks): void {
  const { turn, session, runtime } = locks;
  if (
    turn.executionMode !== 'scoped' ||
    session.activeTurnId !== turn.id ||
    session.currentRuntimeId !== turn.runtimeId ||
    (runtime && runtime.generation !== turn.runtimeGeneration)
  ) {
    throw new DbError('RUNTIME_NOT_CURRENT', 'Scoped Turn reservation is no longer current');
  }
}

async function requestFinishLocked(
  tx: DbTransaction,
  locks: JournalLocks,
  input: ScopedFinishInput,
  observation?: { lastSeq: number; lastAgentSeq: number; cursor: DurableCursor },
) {
  assertScopedActive(locks);
  const { turn, session } = locks;
  if (session.cleanupStep === 'blocked') {
    throw new DbError('SESSION_RECOVERY_REQUIRED', 'Scoped cleanup is blocked');
  }
  const candidate = turn.resultStatus === null ? input.candidate : undefined;
  const [updatedTurn] = await tx
    .update(turns)
    .set({
      finishCause: candidate ? input.cause : (turn.finishCause ?? input.cause),
      status:
        turn.resultStatus === null &&
        !observation &&
        (input.cause === 'timeout' || input.cause === 'abort' || input.cause === 'delete')
          ? 'aborting'
          : undefined,
      resultStatus: candidate?.status,
      resultReason: candidate?.failureReason,
      ...(observation && {
        resultCursor: observation.cursor,
        lastSeq: observation.lastSeq,
        lastAgentSeq: observation.lastAgentSeq,
      }),
      updatedAt: sql`clock_timestamp()`,
    })
    .where(eq(turns.id, turn.id))
    .returning();
  if (!updatedTurn) throw new DbError('TURN_NOT_FOUND');

  if (session.cleanupStep === null) {
    await tx
      .update(managedSessions)
      .set({
        cleanupStep: 'drain',
        cleanupSince: sql`clock_timestamp()`,
        nextProbeAt: sql`clock_timestamp()`,
        version: session.version + 1,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(eq(managedSessions.id, session.id));
  }
  const finish = await enqueueOperationInTransaction(tx, {
    ownerId: turn.ownerId,
    type: 'turn.finish',
    sessionId: session.id,
    turnId: turn.id,
    runtimeGeneration: turn.runtimeGeneration,
    dedupeKey: `turn.finish:${turn.id}`,
  });
  return { turn: updatedTurn, finish };
}

export async function requestFinish(tx: DbTransaction, input: ScopedFinishInput) {
  const locks = await acquireJournalLocks(tx, input);
  if (locks.turn.executionMode !== 'scoped' || isTurnTerminal(locks.turn.status as TurnStatus))
    return null;
  if (
    (input.runtimeId !== undefined && input.runtimeId !== locks.turn.runtimeId) ||
    (input.runtimeGeneration !== undefined &&
      input.runtimeGeneration !== locks.turn.runtimeGeneration)
  ) {
    throw new DbError('RUNTIME_NOT_CURRENT', 'Scoped finish target no longer matches');
  }
  return requestFinishLocked(tx, locks, input);
}

type ScopedReleaseEvidence =
  | { kind: 'unused' }
  | {
      kind: 'verified';
      runtimeId: string;
      generation: number;
      sandboxSessionId: string | null;
      sandboxStopped: true;
      driveReleased: true;
      creationRuledOut?: true;
    };

export interface FinalizeScopedTurnInput {
  ownerId: string;
  sessionId: string;
  turnId: string;
  release: ScopedReleaseEvidence;
  flushConfirmed: boolean;
  runtimeLifetimeExceeded?: boolean;
  runtimeCrashed?: boolean;
  promptNotSent?: boolean;
}

export async function finalizeScopedTurn(
  tx: DbTransaction,
  input: FinalizeScopedTurnInput,
  options: JournalWriterOptions = {},
): Promise<TerminalOutcome | null> {
  const locks = await acquireJournalLocks(tx, input);
  const { turn, session, runtime } = locks;
  if (turn.executionMode !== 'scoped') throw new DbError('ILLEGAL_TRANSITION');
  if (isTurnTerminal(turn.status as TurnStatus)) return null;
  assertScopedActive(locks);
  const release = input.release;
  const unused = release.kind === 'unused';
  if (
    session.cleanupStep !== 'verify' ||
    (unused
      ? turn.createRequestedAt !== null || runtime?.sandboxSessionId != null
      : !runtime ||
        release.runtimeId !== runtime.id ||
        release.generation !== runtime.generation ||
        release.sandboxSessionId !== runtime.sandboxSessionId ||
        !release.sandboxStopped ||
        !release.driveReleased)
  ) {
    throw new DbError('ILLEGAL_TRANSITION', 'Scoped Sandbox release has not been verified');
  }
  const promptNotSent = unused || input.promptNotSent === true;
  const cursor = input.flushConfirmed ? turn.resultCursor : null;
  const needsTurnRecovery = !promptNotSent && cursor === null;
  const dbDirty = session.dbDirty || (!promptNotSent && (!input.flushConfirmed || cursor === null));
  const needsAnotherRecovery =
    needsTurnRecovery && session.recoverTurnId !== null && session.recoverTurnId !== turn.id;

  let status = (turn.resultStatus ?? 'failed') as TerminalEventStatus;
  let failureReason = (turn.resultReason ?? 'internal_error') as FailureReason | null;
  if (input.runtimeLifetimeExceeded || input.runtimeCrashed) {
    status = 'failed';
    failureReason = input.runtimeLifetimeExceeded ? 'runtime_lifetime_exceeded' : 'runtime_crashed';
  } else if (status === 'completed' && cursor === null) {
    status = 'failed';
    failureReason = 'journal_sync_failed';
  }
  if (status !== 'failed') failureReason = null;
  if (needsTurnRecovery) {
    await tx
      .insert(turnReconciliations)
      .values({
        turnId: turn.id,
        sessionId: session.id,
        ownerId: input.ownerId,
        reason: failureReason ?? 'scoped_cursor_unconfirmed',
        state: 'pending',
        startCursor: turn.opencodeStartCursor,
      })
      .onConflictDoNothing({ target: turnReconciliations.turnId });
  }
  if (needsAnotherRecovery) {
    await tx
      .update(managedSessions)
      .set({ opencodeSessionState: 'recovery_required' })
      .where(eq(managedSessions.id, session.id));
  }
  const [clock] = await tx
    .select({ now: sql`clock_timestamp()`.mapWith(turns.updatedAt) })
    .from(turns)
    .where(eq(turns.id, turn.id));
  if (!clock) throw new DbError('TURN_NOT_FOUND');
  return finalizeTerminalInTransaction(tx, input.ownerId, locks, {
    status,
    failureReason,
    failureDetail: failureReason ? { code: failureReason } : null,
    endedAt: clock.now,
    terminalSeq: turn.lastSeq + 1,
    lastAgentSeq: turn.lastAgentSeq,
    eventId: defaultTerminalEventId(turn.id, status),
    opencodeEndCursor: cursor,
    followUpOperations: [],
    options,
    scopedRelease: {
      dirty: dbDirty,
      recoverTurnId: session.recoverTurnId ?? (needsTurnRecovery ? turn.id : null),
    },
  });
}

export async function appendJournalEventInTransaction(
  tx: DbTransaction,
  input: AppendJournalEventInput,
  options: JournalWriterOptions = {},
): Promise<AppendJournalEventResult> {
  const locks = await acquireJournalLocks(tx, {
    ownerId: input.ownerId,
    turnId: input.turnId,
    sessionId: input.sessionId,
    runtimeId: input.runtimeId,
  });
  const turn = locks.turn;
  const eventId = defaultCpEventId(input, turn);
  const existing = await findEventByEventId(tx, input.ownerId, eventId);
  if (existing) {
    if (existing.turnId !== turn.id || existing.type !== input.type) {
      throw new DbError('EVENT_ID_CONFLICT', `Event ID ${eventId} already exists`, {
        eventId,
        existingTurnId: existing.turnId,
        existingType: existing.type,
      });
    }
    await auditRejectedEvent(options, {
      kind: 'duplicate_event',
      ownerId: input.ownerId,
      turnId: turn.id,
      eventId,
      type: input.type,
      turnStatus: turn.status,
      message: 'Duplicate event ID re-read idempotently',
    });
    return {
      applied: false,
      duplicate: true,
      ignored: false,
      event: existing,
      turn,
      lastSeq: turn.lastSeq,
    };
  }

  if (turn.status !== 'pending' && turn.status !== 'running' && turn.status !== 'aborting') {
    await auditRejectedEvent(options, {
      kind: 'ignored_delayed_event',
      ownerId: input.ownerId,
      turnId: turn.id,
      eventId,
      type: input.type,
      turnStatus: turn.status,
      message: 'Delayed event ignored because Turn is already terminal',
    });
    return {
      applied: false,
      duplicate: false,
      ignored: true,
      reason: 'TURN_ALREADY_TERMINAL',
      event: null,
      turn,
      lastSeq: turn.lastSeq,
    };
  }

  if (input.type === 'turn.accepted') {
    if (turn.lastSeq !== -1) {
      throw new DbError('ILLEGAL_TRANSITION', 'turn.accepted must be the only seq 0 event');
    }
  } else if (turn.lastSeq < 0) {
    throw new DbError('ILLEGAL_TRANSITION', 'turn.accepted must be written before other events');
  }

  const seq = turn.lastSeq + 1;
  const now = new Date();
  const insertedRows = await tx
    .insert(turnEvents)
    .values({
      turnId: turn.id,
      sessionId: turn.sessionId,
      ownerId: input.ownerId,
      seq,
      eventId,
      agentSeq: null,
      type: input.type,
      payload: input.payload,
    })
    .returning();
  const event = insertedRows[0];
  if (!event) {
    throw new DbError('INTERNAL_ERROR', 'Failed to insert journal event');
  }

  const updatedTurnRows = await tx
    .update(turns)
    .set({
      lastSeq: seq,
      updatedAt: now,
      ...(input.type === 'turn.started' && turn.startedAt === null ? { startedAt: now } : {}),
    })
    .where(and(eq(turns.id, turn.id), eq(turns.ownerId, input.ownerId)))
    .returning();
  const updatedTurn = updatedTurnRows[0];
  if (!updatedTurn) {
    throw new DbError('TURN_NOT_FOUND', `Turn ${turn.id} not found`);
  }

  return {
    applied: true,
    duplicate: false,
    ignored: false,
    event,
    turn: updatedTurn,
    lastSeq: seq,
  };
}

function validateAgentBatchShape(input: AgentBatchInput): void {
  if (input.events.length === 0) {
    throw new DbError('AGENT_SEQ_GAP', 'Agent batch must contain at least one event');
  }
  const first = input.events[0];
  const last = input.events[input.events.length - 1];
  if (!first || !last) {
    throw new DbError('AGENT_SEQ_GAP', 'Agent batch is malformed');
  }
  if (first.agentSeq !== input.firstAgentSeq || last.agentSeq !== input.lastAgentSeq) {
    throw new DbError('AGENT_SEQ_GAP', 'Batch bounds do not match event agentSeq range');
  }
  if (input.firstAgentSeq > input.lastAgentSeq) {
    throw new DbError('AGENT_SEQ_GAP', 'Batch firstAgentSeq exceeds lastAgentSeq');
  }
  const seenEventIds = new Set<string>();
  for (let index = 0; index < input.events.length; index += 1) {
    const event = input.events[index];
    if (!event) {
      throw new DbError('AGENT_SEQ_GAP', 'Agent batch event is missing');
    }
    if (index > 0) {
      const previous = input.events[index - 1];
      if (previous && event.agentSeq !== previous.agentSeq + 1) {
        throw new DbError('AGENT_SEQ_GAP', 'Agent batch agentSeq is not contiguous', {
          index,
          expected: previous.agentSeq + 1,
          received: event.agentSeq,
        });
      }
    }
    if (seenEventIds.has(event.eventId)) {
      throw new DbError('EVENT_ID_CONFLICT', 'Duplicate eventId inside agent batch', {
        eventId: event.eventId,
      });
    }
    seenEventIds.add(event.eventId);
  }
}

async function batchAlreadyStored(
  tx: DbTransaction,
  ownerId: string,
  turnId: string,
  events: AgentEvent[],
): Promise<boolean> {
  const rows = await tx
    .select()
    .from(turnEvents)
    .where(
      and(
        eq(turnEvents.ownerId, ownerId),
        eq(turnEvents.turnId, turnId),
        sql`${turnEvents.agentSeq} is not null`,
      ),
    );
  const byAgentSeq = new Map<number, TurnEventRow>();
  for (const row of rows) {
    if (row.agentSeq !== null) {
      byAgentSeq.set(row.agentSeq, row);
    }
  }
  return events.every((event) => {
    const stored = byAgentSeq.get(event.agentSeq);
    return (
      stored !== undefined &&
      stored.eventId === event.eventId &&
      isDeepStrictEqual(stored.payload, event.rawEvent)
    );
  });
}

function mapExecutionFailureReason(failureReason: FailureReason | null | undefined): FailureReason {
  return failureReason ?? 'llm_error';
}

export async function appendAgentBatchInTransaction(
  tx: DbTransaction,
  input: AgentBatchInput,
  options: JournalWriterOptions = {},
): Promise<AgentBatchResult> {
  validateAgentBatchShape(input);
  const locks = await acquireJournalLocks(tx, {
    ownerId: input.ownerId,
    turnId: input.turnId,
    sessionId: input.sessionId,
    runtimeId: input.runtimeId,
  });
  const { runtime, turn } = locks;
  const scoped = turn.executionMode === 'scoped';
  if (
    scoped &&
    (turn.runtimeId !== input.runtimeId || turn.runtimeGeneration !== input.runtimeGeneration)
  ) {
    throw new DbError('RUNTIME_NOT_CURRENT', 'Batch does not match the scoped Turn reservation');
  }

  if (scoped) {
    if (
      classifyOpencodeExecutionTerminal(input.events.at(-1)!.rawEvent) &&
      input.firstAgentSeq <= turn.lastAgentSeq &&
      !isDeepStrictEqual(input.terminalCursor?.opencodeEndCursor, turn.resultCursor)
    ) {
      throw new DbError('EVENT_ID_CONFLICT', 'Scoped result cursor differs from stored cursor');
    }
  }

  if (turn.status !== 'pending' && turn.status !== 'running' && turn.status !== 'aborting') {
    const alreadyStored = await batchAlreadyStored(tx, input.ownerId, turn.id, input.events);
    if (alreadyStored) {
      return {
        applied: false,
        duplicate: true,
        ignored: false,
        ackAgentSeq: turn.lastAgentSeq,
        lastSeq: turn.lastSeq,
        turn,
        insertedEvents: [],
        terminal: null,
      };
    }
    if (scoped) throw new DbError('AGENT_EVENT_AFTER_TERMINAL', 'Scoped Turn is already terminal');
    await auditRejectedEvent(options, {
      kind: 'ignored_delayed_event',
      ownerId: input.ownerId,
      turnId: turn.id,
      type: 'agent.batch',
      turnStatus: turn.status,
      message: 'Agent batch ignored because Turn is already terminal',
    });
    return {
      applied: false,
      duplicate: false,
      ignored: true,
      reason: 'TURN_ALREADY_TERMINAL',
      ackAgentSeq: turn.lastAgentSeq,
      lastSeq: turn.lastSeq,
      turn,
      insertedEvents: [],
      terminal: null,
    };
  }

  if (runtime === null) {
    throw new DbError('RUNTIME_NOT_CURRENT', 'Session has no current Runtime');
  }
  if (input.runtimeId && runtime.id !== input.runtimeId) {
    throw new DbError('RUNTIME_NOT_CURRENT', 'Runtime is not the current Runtime');
  }
  if (input.runtimeGeneration < runtime.generation) {
    throw new DbError('STALE_RUNTIME_GENERATION', 'Stale Runtime generation', {
      expected: runtime.generation,
      received: input.runtimeGeneration,
    });
  }
  if (input.runtimeGeneration > runtime.generation) {
    throw new DbError('RUNTIME_GENERATION_MISMATCH', 'Runtime generation mismatch', {
      expected: runtime.generation,
      received: input.runtimeGeneration,
    });
  }
  if (turn.runtimeGeneration !== null && turn.runtimeGeneration !== input.runtimeGeneration) {
    throw new DbError('RUNTIME_GENERATION_MISMATCH', 'Turn Runtime generation mismatch', {
      expected: turn.runtimeGeneration,
      received: input.runtimeGeneration,
    });
  }

  if (scoped) {
    assertScopedActive(locks);
    if (turn.resultCursor !== null && input.firstAgentSeq > turn.lastAgentSeq) {
      throw new DbError(
        'AGENT_EVENT_AFTER_TERMINAL',
        'Scoped execution terminal is already stored',
      );
    }
    const cursor = input.terminalCursor?.opencodeEndCursor;
    const previous = locks.session.opencodeDurableCursor;
    if (
      cursor &&
      (cursor.aggregateID !== locks.session.opencodeSessionId ||
        (previous && (cursor.aggregateID !== previous.aggregateID || cursor.seq < previous.seq)))
    ) {
      throw new DbError('OPENCODE_SESSION_MISMATCH', 'Scoped result cursor does not match');
    }
  }

  if (input.firstAgentSeq <= turn.lastAgentSeq) {
    const alreadyStored = await batchAlreadyStored(tx, input.ownerId, turn.id, input.events);
    if (alreadyStored && input.lastAgentSeq <= turn.lastAgentSeq) {
      return {
        applied: false,
        duplicate: true,
        ignored: false,
        ackAgentSeq: turn.lastAgentSeq,
        lastSeq: turn.lastSeq,
        turn,
        insertedEvents: [],
        terminal: null,
      };
    }
    throw new DbError('AGENT_SEQ_GAP', 'Agent batch overlaps already stored agentSeq', {
      expectedAgentSeq: turn.lastAgentSeq + 1,
      receivedAgentSeq: input.firstAgentSeq,
      lastAgentSeq: turn.lastAgentSeq,
    });
  }
  if (input.firstAgentSeq !== turn.lastAgentSeq + 1) {
    throw new DbError('AGENT_SEQ_GAP', 'Agent batch does not start at lastAgentSeq + 1', {
      expectedAgentSeq: turn.lastAgentSeq + 1,
      receivedAgentSeq: input.firstAgentSeq,
      lastAgentSeq: turn.lastAgentSeq,
    });
  }

  const placement = checkTerminalEventPlacement(input.events);
  if (!placement.ok) {
    throw new DbError('AGENT_EVENT_AFTER_TERMINAL', 'Event found after execution terminal event', {
      index: placement.index,
    });
  }

  const eventIds = input.events.map((event) => event.eventId);
  const existingById = await tx
    .select()
    .from(turnEvents)
    .where(and(eq(turnEvents.ownerId, input.ownerId), inArray(turnEvents.eventId, eventIds)));
  if (existingById.length > 0) {
    throw new DbError('EVENT_ID_CONFLICT', 'Agent eventId already exists', {
      eventId: existingById[0]?.eventId ?? null,
    });
  }

  const startSeq = turn.lastSeq + 1;
  const eventValues = input.events.map((event, index) => ({
    turnId: turn.id,
    sessionId: turn.sessionId,
    ownerId: input.ownerId,
    seq: startSeq + index,
    eventId: event.eventId,
    agentSeq: event.agentSeq,
    type: 'opencode.event',
    payload: event.rawEvent as unknown as Record<string, unknown>,
  }));
  const inserted = await tx.insert(turnEvents).values(eventValues).returning();
  inserted.sort((a, b) => a.seq - b.seq);

  const lastBatchSeq = startSeq + input.events.length - 1;
  const lastEvent = input.events[input.events.length - 1]!;
  const outcome = classifyOpencodeExecutionTerminal(lastEvent.rawEvent);
  const now = new Date();

  if (!outcome) {
    if (input.terminalCursor) {
      throw new DbError(
        'ILLEGAL_TRANSITION',
        'terminalCursor is only valid with an execution terminal event',
      );
    }
    const updatedTurnRows = await tx
      .update(turns)
      .set({
        lastSeq: lastBatchSeq,
        lastAgentSeq: input.lastAgentSeq,
        updatedAt: now,
      })
      .where(and(eq(turns.id, turn.id), eq(turns.ownerId, input.ownerId)))
      .returning();
    const updatedTurn = updatedTurnRows[0];
    if (!updatedTurn) {
      throw new DbError('TURN_NOT_FOUND', `Turn ${turn.id} not found`);
    }
    return {
      applied: true,
      duplicate: false,
      ignored: false,
      ackAgentSeq: input.lastAgentSeq,
      lastSeq: lastBatchSeq,
      turn: updatedTurn,
      insertedEvents: inserted,
      terminal: null,
    };
  }

  const machine: TurnMachineState = {
    status: turn.status as TurnStatus,
    dispatchState: turn.dispatchState as TurnDispatchState,
    failureReason: turn.failureReason as FailureReason | null,
    endedAt: turn.endedAt ? turn.endedAt.toISOString() : null,
  };
  const at = now.toISOString();
  let transition;
  if (outcome === 'completed') {
    transition = transitionTurn(machine, { type: 'execution_succeeded', at });
  } else if (outcome === 'failed') {
    transition = transitionTurn(machine, {
      type: 'execution_failed',
      at,
      failureReason: mapExecutionFailureReason(input.failureReason),
    });
  } else if (turn.status === 'aborting') {
    transition = transitionTurn(machine, {
      type: 'execution_interrupted',
      at,
      abortOperationMatches: true,
    });
  } else {
    transition = transitionTurn(machine, {
      type: 'fail',
      at,
      failureReason: mapExecutionFailureReason(input.failureReason ?? 'internal_error'),
    });
  }
  if (!transition.ok) {
    throw new DbError('ILLEGAL_TRANSITION', `Invalid Turn transition for ${outcome}`, {
      code: transition.code,
      turnStatus: turn.status,
    });
  }
  const terminalStatus = transition.state.status as TerminalEventStatus;
  if (scoped) {
    const cursor = input.terminalCursor?.opencodeEndCursor;
    if (!cursor)
      throw new DbError('ILLEGAL_TRANSITION', 'Scoped execution terminal requires a cursor');
    const deadline = turn.deadlineAt;
    const [clock] = await tx
      .select({ now: sql`clock_timestamp()`.mapWith(turns.updatedAt) })
      .from(turns)
      .where(eq(turns.id, turn.id));
    if (!clock) throw new DbError('TURN_NOT_FOUND');
    const expired = deadline !== null && clock.now >= deadline && turn.resultStatus === null;
    const candidate: ScopedTerminal = expired
      ? { status: 'failed', failureReason: 'turn_timeout' }
      : terminalStatus === 'failed'
        ? { status: 'failed', failureReason: transition.state.failureReason ?? 'internal_error' }
        : { status: terminalStatus, failureReason: null };
    const result = await requestFinishLocked(
      tx,
      locks,
      {
        ownerId: input.ownerId,
        turnId: turn.id,
        cause: expired ? 'timeout' : 'execution',
        candidate,
      },
      { lastSeq: lastBatchSeq, lastAgentSeq: input.lastAgentSeq, cursor },
    );
    return {
      applied: true,
      duplicate: false,
      ignored: false,
      ackAgentSeq: input.lastAgentSeq,
      lastSeq: lastBatchSeq,
      turn: result.turn,
      insertedEvents: inserted,
      terminal: null,
      finish: result.finish,
    };
  }
  const terminalSeq = lastBatchSeq + 1;
  const terminalEventId = defaultTerminalEventId(turn.id, terminalStatus);
  const terminalOutcome = await finalizeTerminalInTransaction(tx, input.ownerId, locks, {
    status: terminalStatus,
    failureReason: transition.state.failureReason,
    failureDetail:
      terminalStatus === 'failed'
        ? (input.failureDetail ?? {
            code: transition.state.failureReason,
            opencodeEventId: lastEvent.rawEvent.id,
          })
        : null,
    endedAt: now,
    terminalSeq,
    lastAgentSeq: input.lastAgentSeq,
    eventId: terminalEventId,
    opencodeEndCursor: input.terminalCursor?.opencodeEndCursor ?? null,
    followUpOperations: input.followUpOperations ?? [],
    options,
  });

  return {
    applied: true,
    duplicate: false,
    ignored: false,
    ackAgentSeq: input.lastAgentSeq,
    lastSeq: terminalOutcome.turn.lastSeq,
    turn: terminalOutcome.turn,
    insertedEvents: inserted,
    terminal: terminalOutcome,
  };
}

export async function appendTerminalInTransaction(
  tx: DbTransaction,
  input: TerminalJournalInput,
  options: JournalWriterOptions = {},
): Promise<TerminalJournalResult> {
  const locks = await acquireJournalLocks(tx, {
    ownerId: input.ownerId,
    turnId: input.turnId,
    sessionId: input.sessionId,
    runtimeId: input.runtimeId,
  });
  const { turn } = locks;
  if (locks.turn.executionMode === 'scoped') {
    throw new DbError(
      'ILLEGAL_TRANSITION',
      'Scoped Turn requires verified cleanup before terminal commit',
    );
  }
  const eventId = input.eventId ?? defaultTerminalEventId(turn.id, input.status);
  const existing = await findEventByEventId(tx, input.ownerId, eventId);
  if (existing) {
    if (existing.turnId !== turn.id || existing.type !== terminalEventType(input.status)) {
      throw new DbError('EVENT_ID_CONFLICT', `Event ID ${eventId} already exists`, {
        eventId,
        existingTurnId: existing.turnId,
        existingType: existing.type,
      });
    }
    return {
      applied: false,
      duplicate: true,
      ignored: false,
      event: existing,
      turn,
      session: locks.session,
      lastSeq: turn.lastSeq,
      terminal: null,
    };
  }

  if (turn.status !== 'pending' && turn.status !== 'running' && turn.status !== 'aborting') {
    await auditRejectedEvent(options, {
      kind: 'ignored_terminal_conflict',
      ownerId: input.ownerId,
      turnId: turn.id,
      eventId,
      type: terminalEventType(input.status),
      turnStatus: turn.status,
      message: 'Terminal event ignored because another terminal status already won',
    });
    return {
      applied: false,
      duplicate: false,
      ignored: true,
      reason: 'TURN_ALREADY_TERMINAL',
      event: null,
      turn,
      session: locks.session,
      lastSeq: turn.lastSeq,
      terminal: null,
    };
  }

  if (turn.lastSeq < 0) {
    throw new DbError('ILLEGAL_TRANSITION', 'turn.accepted must exist before terminal event');
  }
  const failureReason = input.status === 'failed' ? (input.failureReason ?? null) : null;
  if (input.status === 'failed' && failureReason === null) {
    throw new DbError('ILLEGAL_TRANSITION', 'failed Turn requires failureReason');
  }
  if (input.status !== 'failed' && input.failureReason) {
    throw new DbError('ILLEGAL_TRANSITION', 'failureReason is only valid for failed Turns');
  }

  const endedAt = input.endedAt ?? new Date();
  const terminalSeq = turn.lastSeq + 1;
  const terminalOutcome = await finalizeTerminalInTransaction(tx, input.ownerId, locks, {
    status: input.status,
    failureReason,
    failureDetail:
      input.status === 'failed' ? (input.failureDetail ?? { code: failureReason }) : null,
    endedAt,
    terminalSeq,
    lastAgentSeq: turn.lastAgentSeq,
    eventId,
    opencodeEndCursor: input.opencodeEndCursor ?? null,
    followUpOperations: input.followUpOperations ?? [],
    options,
  });

  return {
    applied: true,
    duplicate: false,
    ignored: false,
    event: terminalOutcome.event,
    turn: terminalOutcome.turn,
    session: terminalOutcome.session,
    lastSeq: terminalOutcome.turn.lastSeq,
    terminal: terminalOutcome,
  };
}

/**
 * Shared JournalWriter used by acceptance, workers, Event Ingest and
 * quarantine reconciliation. Every method that opens its own transaction does
 * only DB work; external API calls must be made outside these calls.
 */
export class JournalWriter {
  private readonly db: Db;
  private readonly options: JournalWriterOptions;

  constructor(db: Db, options: JournalWriterOptions = {}) {
    this.db = db;
    this.options = options;
  }

  append(input: AppendJournalEventInput): Promise<AppendJournalEventResult> {
    return withAppOwnerScope(this.db, input.ownerId, (tx) =>
      appendJournalEventInTransaction(tx, input, this.options),
    );
  }

  appendInTransaction(
    tx: DbTransaction,
    input: AppendJournalEventInput,
  ): Promise<AppendJournalEventResult> {
    return appendJournalEventInTransaction(tx, input, this.options);
  }

  appendAgentBatch(input: AgentBatchInput): Promise<AgentBatchResult> {
    return withAppOwnerScope(this.db, input.ownerId, (tx) =>
      appendAgentBatchInTransaction(tx, input, this.options),
    );
  }

  appendAgentBatchInTransaction(
    tx: DbTransaction,
    input: AgentBatchInput,
  ): Promise<AgentBatchResult> {
    return appendAgentBatchInTransaction(tx, input, this.options);
  }

  appendTerminal(input: TerminalJournalInput): Promise<TerminalJournalResult> {
    return withAppOwnerScope(this.db, input.ownerId, (tx) =>
      appendTerminalInTransaction(tx, input, this.options),
    );
  }

  appendTerminalInTransaction(
    tx: DbTransaction,
    input: TerminalJournalInput,
  ): Promise<TerminalJournalResult> {
    return appendTerminalInTransaction(tx, input, this.options);
  }
}
