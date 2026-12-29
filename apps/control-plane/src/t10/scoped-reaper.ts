import { scopedSandboxName, type SessionId } from '@cloud-opencode/contracts';
import { and, eq, inArray, sql } from 'drizzle-orm';
import {
  acquireJournalLocks,
  enqueueOperationInTransaction,
  lockSessionForUpdate,
  lookupRuntimeForAuth,
  managedSessions,
  operations,
  runtimes,
  requestFinish,
  withWorkerOwnerScope,
  withWorkerScope,
  type Db,
  type OutboxEventRow,
} from '@cloud-opencode/db';
import {
  isProviderError,
  type RuntimeProvider,
  type RuntimeStatus,
} from '@cloud-opencode/runtime-provider';
import { driveNameForSession } from '../services/runtime-service.js';
import type { ControlPlaneConfig } from '../config.js';

export async function recoverScopedSessions(input: {
  db: Db;
  workerId: string;
  now: Date;
  limit: number;
  publish: (outbox: OutboxEventRow) => Promise<unknown>;
}) {
  const { db, workerId, now, limit } = input;
  const due = await withWorkerScope(db, workerId, async (tx) => {
    await tx.execute(
      sql`select set_config('control.scoped_reaper_at', ${now.toISOString()}, true)`,
    );
    return tx
      .select({ id: managedSessions.id, ownerId: managedSessions.ownerId })
      .from(managedSessions)
      .where(sql`next_probe_at <= ${now.toISOString()}::timestamptz`)
      .orderBy(managedSessions.nextProbeAt, managedSessions.id)
      .limit(limit);
  });
  let scheduled = 0;
  let blocked = 0;
  let dirty = 0;
  let overdue = 0;
  for (const candidate of due) {
    const result = await withWorkerOwnerScope(db, workerId, candidate.ownerId, async (tx) => {
      const session = await lockSessionForUpdate(tx, candidate.ownerId, candidate.id);
      if (!session.nextProbeAt || session.nextProbeAt > now) return null;
      await tx
        .update(managedSessions)
        .set({ nextProbeAt: new Date(now.getTime() + 60_000) })
        .where(eq(managedSessions.id, session.id));
      if (session.dbDirty) dirty += 1;
      if (session.cleanupStep === 'blocked') {
        blocked += 1;
        return null;
      }
      const target = { ownerId: candidate.ownerId, sessionId: candidate.id };
      if (session.deletingAt) {
        const [existing] = await tx
          .select({ id: operations.id })
          .from(operations)
          .where(
            and(
              eq(operations.sessionId, session.id),
              eq(operations.type, 'session.delete'),
              inArray(operations.state, ['queued', 'running', 'succeeded']),
            ),
          )
          .limit(1);
        if (existing) return null;
        return enqueueOperationInTransaction(tx, {
          ...target,
          type: 'session.delete',
          dedupeKey: `session.delete:${session.id}`,
        });
      }
      if (!session.activeTurnId) return null;
      const locks = await acquireJournalLocks(tx, { ...target, turnId: session.activeTurnId });
      if (locks.turn.executionMode !== 'scoped' || locks.turn.endedAt) return null;
      const turn = locks.turn;
      const finishTarget = { ...target, turnId: turn.id };
      if (session.cleanupStep)
        return (
          (
            await requestFinish(tx, {
              ...finishTarget,
              cause: 'execution',
            })
          )?.finish ?? null
        );
      if (turn.deadlineAt && turn.deadlineAt <= now) {
        overdue += 1;
        return (
          (
            await requestFinish(tx, {
              ...finishTarget,
              cause: 'timeout',
              candidate: { status: 'failed', failureReason: 'turn_timeout' },
            })
          )?.finish ?? null
        );
      }
      if (
        turn.reconcileDeadline &&
        turn.reconcileDeadline <= now &&
        turn.dispatchState !== 'accepted'
      ) {
        return (
          (
            await requestFinish(tx, {
              ...finishTarget,
              cause: 'journal',
              candidate: { status: 'failed', failureReason: 'internal_error' },
            })
          )?.finish ?? null
        );
      }
      if (turn.status !== 'pending') return null;
      const [existing] = await tx
        .select({ id: operations.id })
        .from(operations)
        .where(
          and(
            eq(operations.turnId, turn.id),
            eq(operations.type, 'turn.dispatch'),
            inArray(operations.state, ['queued', 'running']),
          ),
        )
        .limit(1);
      if (existing) return null;
      return enqueueOperationInTransaction(tx, {
        ...finishTarget,
        type: 'turn.dispatch',
        dedupeKey: `turn.dispatch:${turn.id}`,
      });
    });
    if (result) {
      scheduled += 1;
      await input.publish(result.outbox);
    }
  }
  return { scheduled, blocked, overdue, dirty };
}

export async function scanScopedOrphans(input: {
  db: Db;
  workerId: string;
  now: Date;
  limit: number;
  runtimeProvider: RuntimeProvider;
  config: ControlPlaneConfig;
  publish: (outbox: OutboxEventRow) => Promise<unknown>;
}) {
  const { db, workerId, runtimeProvider, config } = input;
  const cursor = await withWorkerScope(db, workerId, async (tx) => {
    const rows = await tx.execute(
      sql`select provider_cursor from control.reaper_scan where id = 1`,
    );
    return typeof rows[0]?.provider_cursor === 'string' ? rows[0].provider_cursor : null;
  });
  const page = await runtimeProvider.listManagedSandboxNames({ cursor, limit: input.limit });
  let scheduled = 0;
  for (const sandboxName of page.names) {
    const live = await runtimeProvider.describe({ sandboxName, agentPort: config.agentPort });
    if (
      !live.exists ||
      live.managedBy !== 'cloud-opencode' ||
      !live.runtimeId ||
      !live.sessionId ||
      !live.sandboxSessionId
    )
      continue;
    const sandboxSessionId = live.sandboxSessionId;
    const reusable = sandboxName === scopedSandboxName(live.sessionId);
    const stopped = ['stopped', 'failed', 'aborted'].includes(live.sessionStatus ?? '');
    if (stopped && !reusable) continue;
    if (
      !stopped &&
      !['pending', 'running', 'stopping', 'snapshotting'].includes(live.sessionStatus ?? '')
    )
      continue;

    const tagged = await lookupRuntimeForAuth(db, live.runtimeId);
    if (!tagged) {
      if (reusable && (await recoverUntrackedSandbox(input, live, stopped))) scheduled += 1;
      continue;
    }
    if (
      tagged.sandboxName !== sandboxName ||
      tagged.generation !== live.runtimeGeneration ||
      tagged.sessionId !== live.sessionId
    )
      continue;
    const operation = await withWorkerOwnerScope(db, workerId, tagged.ownerId, async (tx) => {
      const session = await lockSessionForUpdate(tx, tagged.ownerId, tagged.sessionId);
      if (
        session.activeTurnId ||
        session.currentRuntimeId ||
        session.cleanupStep ||
        session.deletingAt
      )
        return null;
      const [runtime] = reusable
        ? await tx
            .select()
            .from(runtimes)
            .where(
              and(
                eq(runtimes.sessionId, session.id),
                eq(runtimes.sandboxName, sandboxName),
                eq(runtimes.sandboxSessionId, sandboxSessionId),
              ),
            )
            .limit(1)
        : tagged.sandboxSessionId === sandboxSessionId
          ? [tagged]
          : [];
      if (!runtime) return null;
      if (stopped) {
        const idleDeleteMs = config.scopedSandboxIdleDeleteMs ?? 8 * 24 * 60 * 60 * 1000;
        if (
          !session.lastActivityAt ||
          session.lastActivityAt.getTime() + idleDeleteMs > input.now.getTime()
        )
          return null;
      }
      await tx
        .update(managedSessions)
        .set({
          currentRuntimeId: runtime.id,
          cleanupStep: stopped ? 'idle_delete' : 'stop',
          cleanupSince: input.now,
          nextProbeAt: input.now,
          version: session.version + 1,
        })
        .where(eq(managedSessions.id, session.id));
      return enqueueOperationInTransaction(tx, {
        ownerId: session.ownerId,
        sessionId: session.id,
        runtimeGeneration: runtime.generation,
        type: 'sandbox.cleanup',
        dedupeKey: `sandbox.cleanup:${runtime.id}`,
      });
    });
    if (operation) {
      scheduled += 1;
      await input.publish(operation.outbox);
    }
  }
  await withWorkerScope(db, workerId, (tx) =>
    tx.execute(sql`
    update control.reaper_scan set provider_cursor = ${page.nextCursor}, updated_at = clock_timestamp()
    where id = 1 and provider_cursor is not distinct from ${cursor}
  `),
  );
  return scheduled;
}

async function recoverUntrackedSandbox(
  { db, workerId, runtimeProvider, config }: Parameters<typeof scanScopedOrphans>[0],
  live: RuntimeStatus,
  stopped: boolean,
): Promise<boolean> {
  if (
    !live.sessionId ||
    !live.runtimeId ||
    !live.runtimeGeneration ||
    !live.sandboxSessionId ||
    !live.region
  )
    return false;
  const sessionId = live.sessionId as SessionId;
  const driveName = driveNameForSession(sessionId);
  if (live.mounts['/vol']?.drive !== driveName || live.mounts['/vol']?.mode !== 'read-write')
    return false;
  const tracked = await withWorkerScope(db, workerId, async (tx) => {
    await tx.execute(
      sql`select set_config('control.scoped_orphan_session_id', ${sessionId}, true)`,
    );
    const [session] = await tx
      .select({ id: managedSessions.id })
      .from(managedSessions)
      .where(eq(managedSessions.id, sessionId));
    return session !== undefined;
  });
  if (tracked) return false;
  const ref = {
    sessionId,
    runtimeId: live.runtimeId,
    generation: live.runtimeGeneration,
    sandboxName: live.sandboxName,
    region: live.region,
    agentPort: config.agentPort,
    ownership: { sandboxSessionId: live.sandboxSessionId, driveName },
  };
  try {
    if (stopped) await runtimeProvider.deleteScoped(ref, { allowMissingDrive: true });
    else await runtimeProvider.stopScoped(ref);
    return true;
  } catch (error) {
    if (isProviderError(error) && error.retryable) return false;
    throw error;
  }
}
