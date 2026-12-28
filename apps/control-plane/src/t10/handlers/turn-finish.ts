import { MessageSchema, scopedSandboxName } from '@cloud-opencode/contracts';
import { eq, sql } from 'drizzle-orm';
import {
  acquireJournalLocks,
  finalizeScopedTurn,
  managedSessions,
  requestFinish,
  replaceMessageCache,
  runtimes,
  turns,
  volumes,
} from '@cloud-opencode/db';
import {
  classifyDriveAttachment,
  isProviderError,
  type ConfirmedRuntimeRef,
  type RuntimeProvider,
  type VolumeProvider,
} from '@cloud-opencode/runtime-provider';
import type { ControlPlaneConfig } from '../../config.js';
import { buildScopedRuntimeInput } from '../../services/runtime-bootstrap.js';
import type { ConversationHistoryReader } from '../../services/history-service.js';
import type { RealtimeWakeService } from '../../t09/realtime.js';
import type {
  OperationHandler,
  OperationHandlerContext,
  OperationHandlerOutcome,
} from '../../workers/handlers/types.js';
import { withOperationLease } from '../../workers/lease.js';
import { RuntimeAgentHttpClient } from '../runtime-agent-client.js';

export class TurnFinishHandler implements OperationHandler {
  readonly types = ['turn.finish'] as const;
  private readonly agent: RuntimeAgentHttpClient;

  constructor(
    private readonly options: {
      config: ControlPlaneConfig;
      runtimes: RuntimeProvider;
      volumes: VolumeProvider;
      realtime: RealtimeWakeService;
      historyReader?: ConversationHistoryReader;
      fetch?: typeof fetch;
    },
  ) {
    this.agent = new RuntimeAgentHttpClient({
      config: options.config,
      timeoutMs: 5_000,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
  }

  async execute({
    db,
    operation,
    workerId,
  }: OperationHandlerContext): Promise<OperationHandlerOutcome> {
    if (!operation.sessionId || !operation.turnId)
      return { status: 'failed', error: 'missing_turn_target' };
    const target = {
      ownerId: operation.ownerId,
      sessionId: operation.sessionId,
      turnId: operation.turnId,
    };
    const lease = { ownerId: target.ownerId, workerId, operationId: operation.id };
    const config = this.options.config;
    const wait = { status: 'wait', delayMs: config.workerRetryDelayMs } as const;
    const done = { status: 'succeeded' } as const;

    const loadSnapshot = () =>
      withOperationLease(db, lease, async (tx) => {
        const locks = await acquireJournalLocks(tx, target);
        const [volume] = await tx
          .select()
          .from(volumes)
          .where(eq(volumes.sessionId, target.sessionId));
        const [clock] = await tx
          .select({ now: sql`clock_timestamp()`.mapWith(turns.updatedAt) })
          .from(turns)
          .where(eq(turns.id, target.turnId));
        return { ...locks, volume, now: clock?.now ?? new Date() };
      });

    // Advance through immediately actionable cleanup steps in one invocation.
    // Each step still commits its own state transition, so a crash resumes from
    // the persisted cleanup_step; only genuinely external waits leave the worker.
    const maxSteps = 8;
    for (let iteration = 0; iteration < maxSteps; iteration += 1) {
      const snapshot = await loadSnapshot();
      const { session, turn, runtime, volume } = snapshot;
      const step = session.cleanupStep;
      if (
        turn.executionMode !== 'scoped' ||
        session.activeTurnId !== turn.id ||
        session.currentRuntimeId !== turn.runtimeId ||
        turn.endedAt ||
        !step ||
        step === 'blocked'
      )
        return done;
      if (
        operation.runtimeGeneration !== null &&
        operation.runtimeGeneration !== turn.runtimeGeneration
      )
        return done;

      const advance = (
        next: 'drain' | 'shutdown' | 'stop' | 'verify',
        changes?: Partial<typeof turns.$inferInsert>,
      ) =>
        withOperationLease(db, lease, async (tx) => {
          const current = await acquireJournalLocks(tx, target);
          if (
            current.session.version !== session.version ||
            current.session.cleanupStep !== step ||
            current.turn.lastAgentSeq !== turn.lastAgentSeq ||
            current.session.activeTurnId !== turn.id ||
            current.runtime?.id !== runtime?.id
          )
            return;
          if (changes) await tx.update(turns).set(changes).where(eq(turns.id, turn.id));
          await tx
            .update(managedSessions)
            .set({
              cleanupStep: next,
              version: session.version + 1,
              updatedAt: sql`clock_timestamp()`,
            })
            .where(eq(managedSessions.id, session.id));
        });

      const commit = async (
        release: Parameters<typeof finalizeScopedTurn>[1]['release'],
        observation: { runtimeLifetimeExceeded?: boolean; runtimeCrashed?: boolean } = {},
        sandboxNeedsRecreate = false,
      ) => {
        const result = await withOperationLease(db, lease, async (tx) => {
          const current = await acquireJournalLocks(tx, target);
          if (
            current.session.version !== session.version ||
            current.session.activeTurnId !== turn.id
          )
            return undefined;
          if (
            current.turn.resultStatus === null &&
            (turn.finishCause === 'abort' || turn.finishCause === 'delete') &&
            (turn.promptNotSentAt || turn.dispatchState === 'queued')
          ) {
            await requestFinish(tx, {
              ...target,
              cause: turn.finishCause,
              candidate: { status: 'aborted', failureReason: null },
            });
          }
          if (sandboxNeedsRecreate && current.runtime) {
            await tx
              .update(runtimes)
              .set({ sandboxNeedsRecreate: true })
              .where(eq(runtimes.id, current.runtime.id));
          }
          return finalizeScopedTurn(
            tx,
            {
              ...target,
              release,
              ...observation,
              flushConfirmed: current.turn.flushConfirmedAt !== null,
              promptNotSent:
                current.turn.dispatchState === 'queued' || current.turn.promptNotSentAt !== null,
            },
            { journalTtlHours: config.journalTtlHours },
          );
        });
        if (result)
          await this.options.realtime
            .publishWake({ turnId: turn.id, lastSeq: result.turn.lastSeq })
            .catch(() => undefined);
        return result === undefined ? wait : done;
      };

      if (!turn.createRequestedAt) {
        if (step !== 'verify') {
          await advance('verify');
          continue;
        }
        return commit({ kind: 'unused' });
      }
      if (!runtime || !volume)
        return { status: 'needs_attention', error: 'scoped_resource_missing' };

      const input = buildScopedRuntimeInput({ config, session, runtime, volume });
      const reusableName = input.ref.sandboxName === scopedSandboxName(session.id);
      const resumed = turn.resumeFromSandboxSessionId;
      const live =
        resumed && !runtime.sandboxSessionId
          ? await this.options.runtimes.observeScopedResume(input, resumed)
          : await this.options.runtimes.describe({
              ...input.ref,
              ...(runtime.sandboxSessionId
                ? {
                    ownership: {
                      sandboxSessionId: runtime.sandboxSessionId,
                      driveName: input.volume.name,
                    },
                  }
                : {}),
            });
      // Keep the reservation and reconcile on the next delivery. The old stopped
      // session is not evidence that a resume request had no side effect.
      if (!live) return wait;
      const mount = live.mounts['/vol'];
      if (
        live.exists &&
        ((!resumed &&
          (live.runtimeId !== runtime.id || live.runtimeGeneration !== runtime.generation)) ||
          (live.runtimeGeneration !== null && live.runtimeGeneration > runtime.generation) ||
          live.sessionId !== session.id ||
          live.managedBy !== 'cloud-opencode' ||
          live.region !== input.volume.region ||
          mount?.drive !== input.volume.name ||
          mount.mode !== 'read-write' ||
          (runtime.sandboxSessionId !== null && runtime.sandboxSessionId !== live.sandboxSessionId))
      ) {
        return { status: 'needs_attention', error: 'sandbox_ownership_unconfirmed' };
      }
      if (!runtime.sandboxSessionId) {
        if (!live.sandboxSessionId) {
          return turn.deadlineAt && snapshot.now >= turn.deadlineAt
            ? { status: 'needs_attention', error: 'sandbox_creation_unconfirmed' }
            : wait;
        }
        await withOperationLease(db, lease, async (tx) => {
          const current = await acquireJournalLocks(tx, target);
          if (
            current.session.version === session.version &&
            current.runtime?.id === runtime.id &&
            current.runtime.sandboxSessionId === null
          ) {
            await tx
              .update(runtimes)
              .set({ sandboxSessionId: live.sandboxSessionId })
              .where(eq(runtimes.id, runtime.id));
          }
        });
        continue;
      }
      const ref: ConfirmedRuntimeRef = {
        ...input.ref,
        ownership: { sandboxSessionId: runtime.sandboxSessionId, driveName: input.volume.name },
      };
      const attachment = classifyDriveAttachment(
        input.volume,
        await this.options.volumes.describe(input.volume),
        {
          sandboxName: ref.sandboxName,
          sandboxSessionId: runtime.sandboxSessionId,
        },
      );
      if (attachment === 'mismatch' || attachment === 'missing') {
        return { status: 'needs_attention', error: `drive_${attachment}` };
      }
      const providerStopped =
        !live.exists || ['stopped', 'aborted', 'failed'].includes(live.sessionStatus ?? '');
      const agentTarget =
        live.endpoint && live.sessionStatus === 'running' && attachment === 'attached'
          ? {
              id: runtime.id,
              sessionId: runtime.sessionId,
              generation: runtime.generation,
              agentEndpoint: live.endpoint,
            }
          : null;

      if (step === 'drain') {
        const needsInterrupt = ['timeout', 'abort', 'delete', 'journal'].includes(
          turn.finishCause ?? '',
        );
        let promptNotSent = turn.promptNotSentAt !== null || turn.dispatchState === 'queued';
        if (needsInterrupt && !promptNotSent && agentTarget && turn.interruptRequestedAt === null) {
          const response = await this.agent
            .interrupt(agentTarget, turn.id, operation.id)
            .catch(() => null);
          promptNotSent =
            response?.promptSent === false &&
            response.turnId === turn.id &&
            response.runtimeGeneration === runtime.generation;
          await advance('drain', {
            interruptRequestedAt: snapshot.now,
            ...(promptNotSent ? { promptNotSentAt: snapshot.now } : {}),
          });
          return wait;
        }
        if (
          needsInterrupt &&
          !promptNotSent &&
          agentTarget &&
          !turn.resultCursor &&
          turn.interruptRequestedAt &&
          snapshot.now.getTime() - turn.interruptRequestedAt.getTime() < 2_000
        )
          return wait;
        await advance('shutdown');
        continue;
      }

      if (step === 'shutdown') {
        let clean = false;
        if (agentTarget) {
          const reserveMs = config.sandboxTimeoutMs - (config.turnTimeoutMs ?? 1_500_000);
          const budgetMs = Math.min(
            10_000,
            Math.floor(
              (Math.min(
                (turn.deadlineAt?.getTime() ?? snapshot.now.getTime()) + reserveMs,
                (session.cleanupSince?.getTime() ?? snapshot.now.getTime()) + reserveMs,
              ) -
                snapshot.now.getTime()) /
                4,
            ),
          );
          if (
            budgetMs > 0 &&
            this.options.historyReader &&
            session.opencodeSessionId &&
            !session.deletingAt &&
            turn.resultCursor
          ) {
            try {
              const startedAt = new Date();
              const messages = (
                await this.options.historyReader.listMessages({
                  ownerId: target.ownerId,
                  sessionId: session.id,
                  opencodeSessionId: session.opencodeSessionId,
                  runtimeId: runtime.id,
                  runtimeGeneration: runtime.generation,
                  agentEndpoint: agentTarget.agentEndpoint,
                  strict: true,
                  timeoutMs: budgetMs,
                })
              ).map((item) => MessageSchema.parse(item));
              await withOperationLease(db, lease, (tx) =>
                replaceMessageCache(tx, {
                  ...target,
                  runtimeId: runtime.id,
                  generation: runtime.generation,
                  startedAt,
                  messages,
                }),
              );
            } catch {
              // History capture is independent of Sandbox shutdown.
            }
          }
          try {
            await this.agent.prepareShutdown(agentTarget, operation.id);
            const proof = await this.agent.finalizeScopedShutdown(
              agentTarget,
              turn.id,
              turn.lastAgentSeq,
              operation.id,
            );
            clean =
              proof.ok &&
              proof.processExited &&
              !proof.forced &&
              proof.dbChecked &&
              proof.spoolSynced;
          } catch {
            // The provider stop still proceeds. Recovery retains the previous committed cursor.
          }
        }
        await advance('stop', clean ? { flushConfirmedAt: snapshot.now } : undefined);
        continue;
      }

      if (step === 'stop') {
        if (providerStopped) {
          await advance('verify');
          continue;
        }
        if (!turn.stopRequestedAt) {
          await advance('stop', { stopRequestedAt: snapshot.now });
          continue;
        }
        try {
          if (reusableName) {
            await this.options.runtimes.stopScoped(ref);
            const stopped = await this.options.runtimes.describe(ref);
            if (
              stopped.exists &&
              !['stopped', 'failed', 'aborted'].includes(stopped.sessionStatus ?? '')
            )
              return wait;
          } else {
            await this.options.runtimes.stop(ref);
          }
        } catch (error) {
          if (isProviderError(error) && error.retryable) return wait;
          throw error;
        }
        await advance('verify', { stopAckAt: snapshot.now });
        continue;
      }

      if (step !== 'verify' || !providerStopped || attachment !== 'released') return wait;
      let sandboxNeedsRecreate = reusableName;
      if (reusableName && live.exists && live.sessionStatus === 'stopped') {
        const reserveMs = config.sandboxTimeoutMs - (config.turnTimeoutMs ?? 1_500_000);
        const stopRequestedAt = turn.stopRequestedAt ?? session.cleanupSince ?? snapshot.now;
        const snapshotDeadline = Math.min(
          stopRequestedAt.getTime() + 15_000,
          (session.cleanupSince ?? stopRequestedAt).getTime() + reserveMs,
          (turn.deadlineAt ?? stopRequestedAt).getTime() + reserveMs,
        );
        const saved = await this.options.runtimes.scopedSnapshot(ref).catch((error: unknown) => {
          if (isProviderError(error) && error.retryable) return null;
          throw error;
        });
        const belongsToTurn = saved?.sourceSessionId === runtime.sandboxSessionId;
        sandboxNeedsRecreate = !belongsToTurn || saved?.status !== 'created';
        if (
          sandboxNeedsRecreate &&
          !(belongsToTurn && saved?.status === 'failed') &&
          snapshot.now.getTime() < snapshotDeadline
        )
          return wait;
      }
      return commit(
        {
          kind: 'verified',
          runtimeId: runtime.id,
          generation: runtime.generation,
          sandboxSessionId: runtime.sandboxSessionId,
          sandboxStopped: true,
          driveReleased: true,
        },
        {
          runtimeLifetimeExceeded: live.stopReason === 'timeout',
          runtimeCrashed:
            !turn.stopAckAt &&
            (!live.exists || live.sessionStatus === 'failed' || live.stopReason === 'exited'),
        },
        sandboxNeedsRecreate,
      );
    }
    return wait;
  }
}
