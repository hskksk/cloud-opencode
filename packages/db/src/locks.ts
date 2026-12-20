import type { TurnStatus } from '@cloud-opencode/contracts';
import { and, eq } from 'drizzle-orm';
import { TURN_ACTIVE_STATUSES } from '@cloud-opencode/contracts';
import type { DbTransaction } from './client.js';
import { DbError } from './errors.js';
import {
  managedSessions,
  runtimes,
  turns,
  type ManagedSessionRow,
  type RuntimeRow,
  type TurnRow,
} from './schema.js';

export function isActiveTurnStatus(status: string): boolean {
  return TURN_ACTIVE_STATUSES.has(status as TurnStatus);
}

export async function lockSessionForUpdate(
  tx: DbTransaction,
  ownerId: string,
  sessionId: string,
): Promise<ManagedSessionRow> {
  const rows = await tx
    .select()
    .from(managedSessions)
    .where(and(eq(managedSessions.id, sessionId), eq(managedSessions.ownerId, ownerId)))
    .for('update');
  const session = rows[0];
  if (!session) {
    throw new DbError('SESSION_NOT_FOUND', `Session ${sessionId} not found`);
  }
  return session;
}

export async function lockRuntimeForUpdate(
  tx: DbTransaction,
  ownerId: string,
  runtimeId: string,
): Promise<RuntimeRow | null> {
  const rows = await tx
    .select()
    .from(runtimes)
    .where(and(eq(runtimes.id, runtimeId), eq(runtimes.ownerId, ownerId)))
    .for('update');
  return rows[0] ?? null;
}

export async function lockTurnForUpdate(
  tx: DbTransaction,
  ownerId: string,
  turnId: string,
): Promise<TurnRow> {
  const rows = await tx
    .select()
    .from(turns)
    .where(and(eq(turns.id, turnId), eq(turns.ownerId, ownerId)))
    .for('update');
  const turn = rows[0];
  if (!turn) {
    throw new DbError('TURN_NOT_FOUND', `Turn ${turnId} not found`);
  }
  return turn;
}

export async function findTurnUnlocked(
  tx: DbTransaction,
  ownerId: string,
  turnId: string,
): Promise<TurnRow | null> {
  const rows = await tx
    .select()
    .from(turns)
    .where(and(eq(turns.id, turnId), eq(turns.ownerId, ownerId)));
  return rows[0] ?? null;
}

export interface JournalLocks {
  session: ManagedSessionRow;
  runtime: RuntimeRow | null;
  runtimeByTurn: RuntimeRow | null;
  lockedRuntimeIds: string[];
  turn: TurnRow;
}

export interface AcquireJournalLocksInput {
  ownerId: string;
  turnId: string;
  sessionId?: string | null;
  runtimeId?: string | null;
}

/**
 * Canonical lock order for journal/turn mutations:
 *   Session -> Runtime (sorted by id) -> Turn -> events.
 * Every transactional path (acceptance, ingest, terminal, abort, reconcile)
 * must use this helper so concurrent transactions cannot deadlock.
 */
export async function acquireJournalLocks(
  tx: DbTransaction,
  input: AcquireJournalLocksInput,
): Promise<JournalLocks> {
  const { ownerId, turnId } = input;
  let sessionId = input.sessionId ?? null;

  if (!sessionId) {
    const initialTurn = await findTurnUnlocked(tx, ownerId, turnId);
    if (!initialTurn) {
      throw new DbError('TURN_NOT_FOUND', `Turn ${turnId} not found`);
    }
    sessionId = initialTurn.sessionId;
  }

  const session = await lockSessionForUpdate(tx, ownerId, sessionId ?? '');

  // Re-read without lock after the Session lock is held; turn runtime changes
  // happen under the same Session lock.
  const previewTurn = await findTurnUnlocked(tx, ownerId, turnId);
  if (!previewTurn) {
    throw new DbError('TURN_NOT_FOUND', `Turn ${turnId} not found`);
  }

  const runtimeIds = new Set<string>();
  if (session.currentRuntimeId) runtimeIds.add(session.currentRuntimeId);
  if (previewTurn.runtimeId) runtimeIds.add(previewTurn.runtimeId);
  if (input.runtimeId) runtimeIds.add(input.runtimeId);

  const sortedRuntimeIds = [...runtimeIds].sort();
  const runtimeMap = new Map<string, RuntimeRow>();
  for (const runtimeId of sortedRuntimeIds) {
    const runtime = await lockRuntimeForUpdate(tx, ownerId, runtimeId);
    if (runtime) runtimeMap.set(runtimeId, runtime);
  }

  const turn = await lockTurnForUpdate(tx, ownerId, turnId);
  if (turn.sessionId !== session.id) {
    throw new DbError('TURN_NOT_FOUND', `Turn ${turnId} does not belong to session ${session.id}`);
  }

  return {
    session,
    runtime: session.currentRuntimeId ? (runtimeMap.get(session.currentRuntimeId) ?? null) : null,
    runtimeByTurn: turn.runtimeId ? (runtimeMap.get(turn.runtimeId) ?? null) : null,
    lockedRuntimeIds: sortedRuntimeIds,
    turn,
  };
}
