import { and, desc, eq, isNotNull, isNull, lt, sql } from 'drizzle-orm';
import { deriveEventId, scopedSandboxName } from '@cloud-opencode/contracts';
import {
  acquireJournalLocks,
  appendJournalEventInTransaction,
  claimBootstrap,
  claimCreate,
  claimScopedSandboxDeletion,
  managedSessions,
  requestFinish,
  reserveTurnRuntime,
  runtimes,
  turns,
  volumes,
} from '@cloud-opencode/db';
import {
  classifyDriveAttachment,
  isProviderError,
  type RuntimeProvider,
  type VolumeProvider,
} from '@cloud-opencode/runtime-provider';
import { computeDeadline, deriveRuntimeToken, type ControlPlaneConfig } from '../config.js';
import { assertOwnerRuntimeQuotaInTransaction } from '../services/quota.js';
import {
  buildScopedRuntimeInput,
  buildScopedTurnBootstrapInput,
} from '../services/runtime-bootstrap.js';
import type {
  OperationHandlerContext,
  OperationHandlerOutcome,
} from '../workers/handlers/types.js';
import { withOperationLease } from '../workers/lease.js';

export async function dispatchScopedTurn(
  context: OperationHandlerContext,
  options: {
    config: ControlPlaneConfig;
    runtimes: RuntimeProvider;
    volumes: VolumeProvider;
    fetch: typeof fetch;
    commandTimeoutMs: number;
  },
  sessionId: string,
  turnId: string,
): Promise<OperationHandlerOutcome> {
  const { db, operation, workerId } = context;
  const { config } = options;
  const target = { ownerId: operation.ownerId, sessionId, turnId };
  const lease = { ownerId: target.ownerId, workerId, operationId: operation.id };
  const wait = { status: 'wait', delayMs: config.workerRetryDelayMs } as const;
  const cancelled = { status: 'cancelled' } as const;
  const finish = async (reason: 'turn_timeout' | 'runtime_start_failed' | 'internal_error') => {
    await withOperationLease(db, lease, (tx) =>
      requestFinish(tx, {
        ...target,
        cause: reason === 'turn_timeout' ? 'timeout' : 'startup',
        candidate: { status: 'failed', failureReason: reason },
      }),
    );
    return { status: 'succeeded' } as const;
  };

  const snapshot = await withOperationLease(db, lease, async (tx) => {
    const locks = await acquireJournalLocks(tx, target);
    const [volume] = await tx.select().from(volumes).where(eq(volumes.sessionId, sessionId));
    const [previous] = locks.runtime
      ? []
      : await tx
          .select()
          .from(runtimes)
          .where(eq(runtimes.sessionId, sessionId))
          .orderBy(desc(runtimes.generation))
          .limit(1);
    const [retained] =
      locks.runtime?.sandboxName === scopedSandboxName(sessionId)
        ? await tx
            .select()
            .from(runtimes)
            .where(
              and(
                eq(runtimes.sessionId, sessionId),
                eq(runtimes.sandboxName, scopedSandboxName(sessionId)),
                lt(runtimes.generation, locks.runtime.generation),
                isNotNull(runtimes.sandboxSessionId),
              ),
            )
            .orderBy(desc(runtimes.generation))
            .limit(1)
        : [];
    const [recoveryTurn] = locks.session.recoverTurnId
      ? await tx.select().from(turns).where(eq(turns.id, locks.session.recoverTurnId))
      : [];
    const [clock] = await tx
      .select({ now: sql`clock_timestamp()`.mapWith(turns.updatedAt) })
      .from(turns)
      .where(eq(turns.id, turnId));
    return { ...locks, volume, previous, retained, recoveryTurn, now: clock?.now ?? new Date() };
  });
  const { session, turn, runtime, volume, previous, retained, recoveryTurn } = snapshot;
  if (turn.dispatchState === 'accepted') return { status: 'succeeded' };
  if (
    session.activeTurnId !== turnId ||
    session.deletingAt ||
    session.cleanupStep ||
    turn.status !== 'pending'
  )
    return cancelled;
  if (!turn.deadlineAt || turn.deadlineAt <= snapshot.now) return finish('turn_timeout');
  if (!volume || volume.state !== 'ready') return finish('runtime_start_failed');

  try {
    if (!runtime) {
      if (!volume.providerRef) return finish('runtime_start_failed');
      const volumeRef = {
        sessionId: session.id as Parameters<VolumeProvider['describe']>[0]['sessionId'],
        name: volume.providerRef,
        region: volume.region,
      };
      if (
        classifyDriveAttachment(volumeRef, await options.volumes.describe(volumeRef)) !== 'released'
      )
        return wait;
      if (previous?.sandboxName && previous.sandboxName !== scopedSandboxName(sessionId)) {
        const live = await options.runtimes.describe({
          sandboxName: previous.sandboxName,
          agentPort: config.agentPort,
        });
        if (
          live.exists &&
          (!['stopped', 'failed', 'aborted'].includes(live.sessionStatus ?? '') ||
            live.runtimeId !== previous.id ||
            live.runtimeGeneration !== previous.generation ||
            live.sessionId !== session.id ||
            live.managedBy !== 'cloud-opencode')
        )
          return wait;
      }
      await withOperationLease(db, lease, (tx) =>
        reserveTurnRuntime(tx, target, (quotaTx, ownerId) =>
          assertOwnerRuntimeQuotaInTransaction(quotaTx, {
            ownerId,
            maxConcurrent: config.maxConcurrentRuntimesPerOwner,
            sandboxMode: 'scoped',
          }),
        ),
      );
      return wait;
    }

    const input = buildScopedRuntimeInput({ config, session, runtime, volume });
    const runtimeTarget = { ...target, runtimeId: runtime.id, generation: runtime.generation };
    if (!turn.createRequestedAt) {
      if (
        classifyDriveAttachment(input.volume, await options.volumes.describe(input.volume)) !==
        'released'
      )
        return wait;
      let resumeFrom: string | null = null;
      if (input.ref.sandboxName === scopedSandboxName(sessionId)) {
        const live = await options.runtimes.describe(input.ref);
        const sandboxSessionId = retained?.sandboxSessionId;
        const previousRef = sandboxSessionId
          ? {
              ...input.ref,
              ownership: { sandboxSessionId, driveName: input.volume.name },
            }
          : null;
        const retire = (ref: NonNullable<typeof previousRef>) =>
          options.runtimes.deleteScoped(ref, {
            claim: () =>
              retained
                ? withOperationLease(db, lease, (tx) =>
                    claimScopedSandboxDeletion(tx, {
                      ...target,
                      sessionVersion: session.version,
                      runtimeId: retained.id,
                      sandboxSessionId: ref.ownership.sandboxSessionId,
                    }),
                  )
                : Promise.resolve(false),
          });
        if (live.exists) {
          if (
            !previousRef ||
            !retained ||
            live.sandboxSessionId !== sandboxSessionId ||
            live.sessionId !== sessionId ||
            live.managedBy !== 'cloud-opencode'
          ) {
            return finish('runtime_start_failed');
          }
          if (!['stopped', 'failed', 'aborted'].includes(live.sessionStatus ?? '')) return wait;
          const reusable =
            live.sessionStatus === 'stopped' &&
            !retained.sandboxNeedsRecreate &&
            !retained.sandboxDeleteRequestedAt
              ? await options.runtimes.scopedSnapshot(previousRef)
              : null;
          if (
            reusable?.status === 'created' &&
            reusable.sourceSessionId === retained.sandboxSessionId &&
            (reusable.expiresAt == null || reusable.expiresAt > snapshot.now.getTime())
          ) {
            resumeFrom = retained.sandboxSessionId;
          } else {
            await retire(previousRef);
            return wait;
          }
        } else if (previousRef) {
          if (!(await options.runtimes.confirmDeleted(previousRef))) {
            await retire(previousRef);
            return wait;
          }
        }
      }
      const steps = ['volume_attach', 'sandbox_boot', 'agent_start', 'opencode_start'] as const;
      const claimed = await withOperationLease(db, lease, async (tx) => {
        if (!(await claimCreate(tx, runtimeTarget, resumeFrom))) return false;
        for (const step of steps) {
          await appendJournalEventInTransaction(tx, {
            ...target,
            runtimeId: runtime.id,
            type: 'runtime.starting',
            eventId: deriveEventId('runtime.starting', turnId, step, String(runtime.generation)),
            payload: { step, generation: runtime.generation },
          });
        }
        return true;
      });
      if (!claimed) return wait;
      if (!resumeFrom) {
        await options.runtimes.createOnce(input);
        return wait;
      }
      try {
        await options.runtimes.resumeScoped(input, resumeFrom);
      } catch (error) {
        if (
          !isProviderError(error) ||
          !['SANDBOX_SNAPSHOT_MISSING', 'SANDBOX_RESUME_NOT_REQUESTED'].includes(error.code)
        )
          throw error;
        const replace = error.code === 'SANDBOX_SNAPSHOT_MISSING';
        // The provider explicitly rejected the resume. A lost reply must keep its original claim.
        await withOperationLease(db, lease, async (tx) => {
          const current = await acquireJournalLocks(tx, target);
          if (
            current.session.activeTurnId !== turnId ||
            current.runtime?.id !== runtime.id ||
            current.runtime.sandboxSessionId ||
            current.turn.resumeFromSandboxSessionId !== resumeFrom ||
            !retained
          )
            return;
          if (replace)
            await tx
              .update(runtimes)
              .set({ sandboxNeedsRecreate: true })
              .where(eq(runtimes.id, retained.id));
          await tx
            .update(turns)
            .set({ createRequestedAt: null, resumeFromSandboxSessionId: null })
            .where(eq(turns.id, turnId));
        });
        if (!replace && !error.retryable) return finish('runtime_start_failed');
      }
      return wait;
    }

    const live =
      turn.resumeFromSandboxSessionId && !runtime.sandboxSessionId
        ? await options.runtimes.observeScopedResume(input, turn.resumeFromSandboxSessionId)
        : await options.runtimes.describe(input.ref);
    if (!live?.exists || !live.sandboxSessionId || live.sessionStatus === 'pending') return wait;
    const mount = live.mounts['/vol'];
    const tagsMatch =
      live.runtimeId === runtime.id && live.runtimeGeneration === runtime.generation;
    if (
      (!tagsMatch && !turn.resumeFromSandboxSessionId) ||
      live.sessionId !== session.id ||
      live.managedBy !== 'cloud-opencode' ||
      live.region !== input.volume.region ||
      mount?.drive !== input.volume.name ||
      mount.mode !== 'read-write' ||
      (runtime.sandboxSessionId !== null && runtime.sandboxSessionId !== live.sandboxSessionId)
    ) {
      return finish('runtime_start_failed');
    }
    if (live.sessionStatus !== 'running') return finish('runtime_start_failed');
    if (!live.expiresAt || !Number.isFinite(Date.parse(live.expiresAt)))
      return finish('runtime_start_failed');
    if (turn.resumeFromSandboxSessionId && live.startedAt) {
      const lifetime = Date.parse(live.expiresAt) - Date.parse(live.startedAt);
      if (!Number.isFinite(lifetime) || lifetime > input.timeoutMs + 1_000) {
        return finish('runtime_start_failed');
      }
    }
    const { deadlineAt } = computeDeadline(
      {
        turnTimeoutMs: config.turnTimeoutMs ?? 1_500_000,
        sandboxTimeoutMs: config.sandboxTimeoutMs,
      },
      turn.createdAt,
      new Date(live.expiresAt),
      turn.deadlineAt,
    );
    if (deadlineAt <= snapshot.now) return finish('turn_timeout');
    if (!runtime.sandboxSessionId || deadlineAt < turn.deadlineAt) {
      await withOperationLease(db, lease, async (tx) => {
        const current = await acquireJournalLocks(tx, target);
        if (
          current.session.activeTurnId !== turnId ||
          current.runtime?.id !== runtime.id ||
          current.session.cleanupStep
        )
          return;
        await tx
          .update(runtimes)
          .set({ sandboxSessionId: live.sandboxSessionId })
          .where(and(eq(runtimes.id, runtime.id), isNull(runtimes.sandboxSessionId)));
        await tx
          .update(turns)
          .set({ deadlineAt, updatedAt: sql`clock_timestamp()` })
          .where(eq(turns.id, turnId));
      });
      return wait;
    }

    if (!tagsMatch) {
      await options.runtimes.updateScopedTags({
        ...input.ref,
        ownership: { sandboxSessionId: runtime.sandboxSessionId, driveName: input.volume.name },
      });
      return wait;
    }

    const bootstrap = buildScopedTurnBootstrapInput({
      config,
      session,
      runtime,
      volume,
      turn,
      recoveryTurn,
    });
    if (!turn.bootstrapRequestedAt) {
      if (
        classifyDriveAttachment(input.volume, await options.volumes.describe(input.volume), {
          sandboxName: input.ref.sandboxName,
          sandboxSessionId: runtime.sandboxSessionId,
        }) !== 'attached'
      )
        return wait;
      const claimed = await withOperationLease(db, lease, (tx) =>
        claimBootstrap(tx, runtimeTarget),
      );
      if (!claimed) return wait;
      await options.runtimes.bootstrapExisting(bootstrap);
      return wait;
    }

    if (!live.endpoint || session.dbDirty) return wait;
    const token = deriveRuntimeToken(config.runtimeTokenSecret, sessionId, runtime.generation);
    const payloadHeaders = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    const endpoint = live.endpoint.replace(/\/+$/, '');
    if (!(await options.runtimes.probeExisting(bootstrap.ref, token))) return wait;
    const statusResponse = await options.fetch(`${endpoint}/internal/status`, {
      headers: payloadHeaders,
      signal: AbortSignal.timeout(5_000),
    });
    if (!statusResponse.ok) return wait;
    const status = (await statusResponse.json()) as {
      turnId?: string;
      runtimeGeneration?: number;
      ready?: boolean;
      recoveryRequired?: boolean;
      opencode?: { version?: string };
    };
    if (
      status.turnId !== turnId ||
      status.runtimeGeneration !== runtime.generation ||
      !status.ready ||
      status.recoveryRequired ||
      status.opencode?.version !== config.opencodeVersion
    )
      return wait;
    if (turn.dispatchState !== 'queued') {
      if (turn.reconcileDeadline && turn.reconcileDeadline <= snapshot.now)
        return finish('internal_error');
      if (turn.dispatchState === 'dispatching') {
        await withOperationLease(db, lease, async (tx) => {
          await acquireJournalLocks(tx, target);
          await tx
            .update(turns)
            .set({ dispatchState: 'reconciling' })
            .where(and(eq(turns.id, turnId), eq(turns.dispatchState, 'dispatching')));
        });
      }
      return wait;
    }
    const claimed = await withOperationLease(db, lease, async (tx) => {
      const current = await acquireJournalLocks(tx, target);
      if (
        current.session.activeTurnId !== turnId ||
        current.session.deletingAt ||
        current.session.cleanupStep ||
        current.session.dbDirty ||
        current.runtime?.id !== runtime.id ||
        current.runtime.sandboxSessionId !== runtime.sandboxSessionId ||
        current.turn.status !== 'pending'
      )
        return false;
      const [updated] = await tx
        .update(turns)
        .set({
          dispatchState: 'dispatching',
          opencodeStartCursor: current.session.opencodeDurableCursor,
          reconcileDeadline: sql`least(deadline_at, clock_timestamp() + ${config.promptReconcileTimeoutMs ?? 300_000} * interval '1 millisecond')`,
          updatedAt: sql`clock_timestamp()`,
        })
        .where(
          and(
            eq(turns.id, turnId),
            eq(turns.dispatchState, 'queued'),
            sql`deadline_at > clock_timestamp()`,
          ),
        )
        .returning({ id: turns.id });
      if (updated)
        await tx
          .update(managedSessions)
          .set({
            historyGeneration: null,
            historyExpiresAt: null,
          })
          .where(eq(managedSessions.id, sessionId));
      if (updated)
        await appendJournalEventInTransaction(tx, {
          ...target,
          runtimeId: runtime.id,
          type: 'runtime.ready',
          eventId: deriveEventId('runtime.ready', turnId),
          payload: { generation: runtime.generation },
        });
      return Boolean(updated);
    });
    if (!claimed) return wait;
    await options.fetch(`${endpoint}/internal/turns`, {
      method: 'POST',
      headers: payloadHeaders,
      signal: AbortSignal.timeout(options.commandTimeoutMs),
      body: JSON.stringify({
        sessionId,
        turnId,
        runtimeGeneration: runtime.generation,
        deadlineAt: deadlineAt.toISOString(),
        operationId: operation.id,
        opencodeSessionId: session.opencodeSessionId,
        opencodeUserMessageId: turn.opencodeUserMessageId,
        inputText: turn.inputText,
        startCursor: session.opencodeDurableCursor,
        ...(turn.agent ? { agent: turn.agent } : {}),
        ...(turn.modelProvider && turn.modelId
          ? { model: `${turn.modelProvider}/${turn.modelId}` }
          : {}),
      }),
    });
    return wait;
  } catch (error) {
    if (isProviderError(error) && !error.retryable && error.code !== 'SANDBOX_ALREADY_EXISTS')
      return finish('runtime_start_failed');
    throw error;
  }
}
