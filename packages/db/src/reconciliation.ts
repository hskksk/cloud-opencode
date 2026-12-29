import { isDeepStrictEqual } from 'node:util';
import { and, eq, ne, sql } from 'drizzle-orm';
import {
  type ScopedRecoveryRequest,
  type ScopedRecoveryResponse,
  type TurnStatus,
} from '@cloud-opencode/contracts';
import { isTurnTerminal } from '@cloud-opencode/domain';
import { type DbTransaction } from './client.js';
import { DbError } from './errors.js';
import { requestFinish } from './journal.js';
import {
  findTurnUnlocked,
  lockRuntimeForUpdate,
  lockSessionForUpdate,
  lockTurnForUpdate,
} from './locks.js';
import { managedSessions, turnReconciliations, turns, type TurnRow } from './schema.js';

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
