import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { deriveEventId } from '@cloud-opencode/contracts';
import {
  acquireJournalLocks,
  appendJournalEventInTransaction,
  claimBootstrap,
  claimCreate,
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
    const [recoveryTurn] = locks.session.recoverTurnId
      ? await tx.select().from(turns).where(eq(turns.id, locks.session.recoverTurnId))
      : [];
    const [clock] = await tx
      .select({ now: sql`clock_timestamp()`.mapWith(turns.updatedAt) })
      .from(turns)
      .where(eq(turns.id, turnId));
    return { ...locks, volume, previous, recoveryTurn, now: clock?.now ?? new Date() };
  });
  const { session, turn, runtime, volume, previous, recoveryTurn } = snapshot;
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
      if (previous?.sandboxName) {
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
      const claimed = await withOperationLease(db, lease, (tx) => claimCreate(tx, runtimeTarget));
      if (!claimed) return wait;
      const steps = ['volume_attach', 'sandbox_boot', 'agent_start', 'opencode_start'] as const;
      await withOperationLease(db, lease, async (tx) => {
        for (const step of steps) {
          await appendJournalEventInTransaction(tx, {
            ...target,
            runtimeId: runtime.id,
            type: 'runtime.starting',
            eventId: deriveEventId('runtime.starting', turnId, step, String(runtime.generation)),
            payload: {
              step,
              generation: runtime.generation,
            },
          });
        }
      });
      // An ambiguous response consumes the creation right. A later delivery observes the same name.
      await options.runtimes.createOnce(input);
      return wait;
    }

    const live = await options.runtimes.describe(input.ref);
    if (!live.exists || !live.sandboxSessionId || live.sessionStatus === 'pending') return wait;
    const mount = live.mounts['/vol'];
    if (
      live.runtimeId !== runtime.id ||
      live.runtimeGeneration !== runtime.generation ||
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
