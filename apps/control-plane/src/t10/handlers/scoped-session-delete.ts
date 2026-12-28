import { and, eq, inArray, sql } from 'drizzle-orm';
import { scopedSandboxName, type RuntimeId, type SessionId } from '@cloud-opencode/contracts';
import {
  abortTurnInTransaction,
  claimScopedSandboxDeletion,
  enqueueOperationInTransaction,
  lockRuntimeForUpdate,
  lockSessionForUpdate,
  managedSessions,
  operations,
  runtimes,
  volumes,
  type OutboxEventRow,
} from '@cloud-opencode/db';
import {
  classifyDriveAttachment,
  isProviderError,
  type RuntimeRef,
  type RuntimeProvider,
  type VolumeProvider,
} from '@cloud-opencode/runtime-provider';
import type { ControlPlaneConfig } from '../../config.js';
import { driveNameForSession, sandboxNameForSession } from '../../services/runtime-service.js';
import { withOperationLease } from '../../workers/lease.js';
import type {
  OperationHandlerContext,
  OperationHandlerOutcome,
} from '../../workers/handlers/types.js';

export async function deleteScopedSession(
  { db, operation, workerId }: OperationHandlerContext,
  sessionId: string,
  options: {
    config: ControlPlaneConfig;
    runtimes: RuntimeProvider;
    volumes: VolumeProvider;
    publishOutbox: (outbox: OutboxEventRow) => Promise<void>;
  },
): Promise<OperationHandlerOutcome> {
  const ownerId = operation.ownerId;
  const lease = { ownerId, workerId, operationId: operation.id };
  const wait = { status: 'wait', delayMs: options.config.workerRetryDelayMs } as const;
  const snapshot = await withOperationLease(db, lease, async (tx) => {
    const session = await lockSessionForUpdate(tx, ownerId, sessionId);
    if (!session.deletingAt) return null;
    const [volume] = await tx
      .select()
      .from(volumes)
      .where(eq(volumes.sessionId, sessionId))
      .for('update');
    if (!volume) return null;
    if (volume.state === 'deleted') return null;
    if (volume.state !== 'deleting') {
      await tx
        .update(volumes)
        .set({ state: 'deleting', updatedAt: sql`clock_timestamp()` })
        .where(eq(volumes.id, volume.id));
    }
    if (session.activeTurnId) {
      if (session.cleanupStep === 'blocked') return { kind: 'awaiting' as const, outboxes: [] };
      const result = await abortTurnInTransaction(tx, {
        ownerId,
        sessionId,
        requestedTurnId: session.activeTurnId,
        origin: 'delete',
      });
      return { kind: 'awaiting' as const, outboxes: result.operations.map(({ outbox }) => outbox) };
    }
    const [startup] = await tx
      .select({ id: operations.id })
      .from(operations)
      .where(
        and(
          eq(operations.sessionId, sessionId),
          eq(operations.state, 'running'),
          inArray(operations.type, ['volume.provision', 'runtime.start', 'turn.dispatch']),
        ),
      )
      .limit(1);
    if (startup) return { kind: 'awaiting' as const, outboxes: [] };
    if (session.currentRuntimeId !== null) {
      if (session.cleanupStep === 'blocked') return { kind: 'awaiting' as const, outboxes: [] };
      const runtime = await lockRuntimeForUpdate(tx, ownerId, session.currentRuntimeId);
      if (!runtime) return { kind: 'awaiting' as const, outboxes: [] };
      if (!session.cleanupStep)
        await tx
          .update(managedSessions)
          .set({
            cleanupStep: 'stop',
            cleanupSince: sql`clock_timestamp()`,
            version: sql`version + 1`,
          })
          .where(eq(managedSessions.id, sessionId));
      const cleanup = await enqueueOperationInTransaction(tx, {
        ownerId,
        sessionId,
        runtimeGeneration: runtime.generation,
        type: 'sandbox.cleanup',
        dedupeKey: `sandbox.cleanup:${runtime.id}`,
      });
      return { kind: 'awaiting' as const, outboxes: [cleanup.outbox] };
    }
    const history = await tx.select().from(runtimes).where(eq(runtimes.sessionId, sessionId));
    return { kind: 'delete' as const, session, volume, history };
  });
  if (!snapshot) return { status: 'succeeded' };
  if (snapshot.kind === 'awaiting') {
    for (const outbox of snapshot.outboxes)
      await options.publishOutbox(outbox).catch(() => undefined);
    return wait;
  }

  const { session, volume, history } = snapshot;
  const legacyName = sandboxNameForSession(sessionId);
  const sharedName = scopedSandboxName(sessionId);
  const sandboxNames = new Set([
    legacyName,
    ...history.map((runtime) => runtime.sandboxName ?? legacyName),
  ]);
  const drive = {
    sessionId: sessionId as SessionId,
    name: volume.providerRef ?? driveNameForSession(sessionId),
    region: volume.region,
  };
  try {
    for (const sandboxName of sandboxNames) {
      const observed = await options.runtimes.describe({
        sandboxName,
        agentPort: options.config.agentPort,
      });
      const candidates = history.filter(
        (runtime) => (runtime.sandboxName ?? legacyName) === sandboxName,
      );
      if (sandboxName === sharedName) {
        const known =
          candidates.find((runtime) => runtime.sandboxSessionId === observed.sandboxSessionId) ??
          (!observed.exists
            ? candidates.find((runtime) => runtime.sandboxSessionId !== null)
            : undefined);
        const sandboxSessionId = known?.sandboxSessionId;
        if (!known || !sandboxSessionId) {
          if (!observed.exists) continue;
          return { status: 'needs_attention', error: 'sandbox_session_unconfirmed' };
        }
        const newest = candidates.reduce(
          (latest, runtime) => (runtime.generation > latest.generation ? runtime : latest),
          known,
        );
        const ref = {
          sessionId: drive.sessionId,
          sandboxName,
          region: drive.region,
          agentPort: options.config.agentPort,
          runtimeId: newest.id as RuntimeId,
          generation: newest.generation,
          ownership: { sandboxSessionId, driveName: drive.name },
        };
        if (
          observed.exists &&
          !['stopped', 'aborted', 'failed'].includes(observed.sessionStatus ?? '')
        ) {
          await options.runtimes.stopScoped(ref);
          return wait;
        }
        if (observed.exists || !(await options.runtimes.confirmDeleted(ref))) {
          await options.runtimes.deleteScoped(ref, {
            claim: () =>
              withOperationLease(db, lease, (tx) =>
                claimScopedSandboxDeletion(tx, {
                  ownerId,
                  sessionId,
                  sessionVersion: session.version,
                  runtimeId: known.id,
                  sandboxSessionId,
                }),
              ),
          });
          if (!(await options.runtimes.confirmDeleted(ref))) return wait;
        }
        continue;
      }
      const match = observed.exists
        ? candidates.find(
            (runtime) =>
              runtime.id === observed.runtimeId &&
              runtime.generation === observed.runtimeGeneration,
          )
        : candidates.sort((left, right) => right.generation - left.generation)[0];
      const ref: RuntimeRef = {
        sessionId: drive.sessionId,
        sandboxName,
        region: drive.region,
        agentPort: options.config.agentPort,
        runtimeId: (match?.id ?? 'rtm_unassigned') as RuntimeId,
        generation: match?.generation ?? 1,
      };
      if (observed.exists) {
        if (
          !match ||
          observed.sessionId !== sessionId ||
          observed.managedBy !== 'cloud-opencode' ||
          observed.region !== drive.region
        ) {
          return { status: 'needs_attention', error: 'sandbox_ownership_unconfirmed' };
        }
        const matching =
          !observed.sandboxSessionId && match.sandboxSessionId
            ? await options.runtimes.describe({
                ...ref,
                ownership: {
                  sandboxSessionId: match.sandboxSessionId,
                  driveName: drive.name,
                },
              })
            : observed;
        if (
          !matching.sandboxSessionId ||
          (match.sandboxSessionId !== null && match.sandboxSessionId !== matching.sandboxSessionId)
        ) {
          return { status: 'needs_attention', error: 'sandbox_session_unconfirmed' };
        }
        ref.ownership = { sandboxSessionId: matching.sandboxSessionId, driveName: drive.name };
        if (!['stopped', 'aborted', 'failed'].includes(matching.sessionStatus ?? '')) {
          await options.runtimes.stop(ref);
          return wait;
        }
        await options.runtimes.delete(ref);
      }
      if (!(await options.runtimes.confirmDeleted(ref))) {
        if (!observed.exists && match?.sandboxSessionId) await options.runtimes.delete(ref);
        return wait;
      }
    }

    const attachment = classifyDriveAttachment(drive, await options.volumes.describe(drive));
    if (attachment === 'mismatch')
      return { status: 'needs_attention', error: 'drive_identity_unconfirmed' };
    if (attachment !== 'released' && attachment !== 'missing') return wait;
    if (attachment === 'missing' && volume.provisionRequestedAt && volume.provisionResult === null)
      return wait;
    if (attachment === 'released') {
      // Record found-before-delete so a lost delete response cannot turn a
      // known-created Drive back into an uncertain creation.
      if (volume.provisionRequestedAt && volume.provisionResult === null) {
        await withOperationLease(db, lease, async (tx) => {
          await lockSessionForUpdate(tx, ownerId, sessionId);
          await tx
            .update(volumes)
            .set({ provisionResult: 'created' })
            .where(eq(volumes.id, volume.id));
        });
      }
      await options.volumes.delete(drive);
      if ((await options.volumes.describe(drive)).exists) return wait;
    }
    const updated = await withOperationLease(db, lease, async (tx) => {
      const current = await lockSessionForUpdate(tx, ownerId, sessionId);
      if (
        !current.deletingAt ||
        current.version !== session.version ||
        current.activeTurnId ||
        current.currentRuntimeId
      )
        return false;
      await tx
        .update(volumes)
        .set({ state: 'deleted', lastError: null, updatedAt: sql`clock_timestamp()` })
        .where(eq(volumes.id, volume.id));
      await tx
        .update(managedSessions)
        .set({
          cleanupStep: null,
          cleanupError: null,
          cleanupSince: null,
          nextProbeAt: null,
          version: sql`version + 1`,
          updatedAt: sql`clock_timestamp()`,
        })
        .where(eq(managedSessions.id, sessionId));
      return true;
    });
    return updated ? { status: 'succeeded' } : wait;
  } catch (error) {
    if (isProviderError(error) && error.retryable) return wait;
    throw error;
  }
}
