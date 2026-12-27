import { and, eq } from 'drizzle-orm';
import type { FailureReason, RuntimeStartingStep, RuntimeState } from '@cloud-opencode/contracts';
import {
  JournalWriter,
  acquireJournalLocks,
  beginReconciliationInTransaction,
  createRuntimeInTransaction,
  lockSessionForUpdate,
  managedSessions,
  runtimes,
  turnReconciliations,
  turns,
  volumes,
  type Db,
} from '@cloud-opencode/db';
import { transitionRuntime } from '@cloud-opencode/domain';
import {
  isProviderError,
  type RuntimeProvider,
  type VolumeProvider,
} from '@cloud-opencode/runtime-provider';
import type { ControlPlaneConfig } from '../config.js';
import { deriveRuntimeToken } from '../config.js';
import { assertOwnerRuntimeQuotaInTransaction } from '../services/quota.js';
import { buildEnsureRuntimeInput } from '../services/runtime-bootstrap.js';
import { errorCode, safeErrorSummary, type Logger } from '../util/errors.js';
import { withOperationLease } from '../workers/lease.js';
import type {
  OperationHandler,
  OperationHandlerContext,
  OperationHandlerOutcome,
} from '../workers/handlers/types.js';
import type { RealtimeWakeService } from './realtime.js';
import { dispatchScopedTurn } from './scoped-dispatch.js';
import { NoopRealtimeWakeService } from './realtime.js';

export interface TurnDispatchHandlerOptions {
  readonly db: Db;
  readonly config: ControlPlaneConfig;
  readonly runtimes: RuntimeProvider;
  readonly volumes?: VolumeProvider;
  readonly realtime?: RealtimeWakeService;
  readonly logger?: Logger;
  readonly fetch?: typeof globalThis.fetch;
  readonly commandTimeoutMs?: number;
  readonly publishOutbox?: (outbox: unknown) => Promise<void>;
}

function isTerminal(status: string): boolean {
  return status === 'completed' || status === 'failed' || status === 'aborted';
}

function failureReasonForRuntimeError(code: string): FailureReason {
  if (
    code === 'REPOSITORY_CLONE_FAILED' ||
    code === 'VOLUME_NEEDS_ATTENTION' ||
    code === 'VOLUME_META_INVALID' ||
    code === 'VOLUME_META_SESSION_MISMATCH' ||
    code.includes('CLONE')
  ) {
    return 'repository_clone_failed';
  }
  if (code === 'VOLUME_EXPIRED' || code === 'VOLUME_NOT_FOUND' || code === 'VOLUME_NOT_MOUNTED') {
    return 'runtime_start_failed';
  }
  return 'runtime_start_failed';
}

function startupSteps(hasRepositorySource: boolean): RuntimeStartingStep[] {
  const steps: RuntimeStartingStep[] = [
    'volume_attach',
    'sandbox_boot',
    'agent_start',
    'opencode_start',
  ];
  if (hasRepositorySource) {
    steps.push('repository_clone');
  }
  return steps;
}

interface AgentErrorBody {
  readonly code?: string;
  readonly detail?: string;
}

export class TurnDispatchHandler implements OperationHandler {
  readonly types = ['turn.dispatch'] as const;
  private readonly db: Db;
  private readonly config: ControlPlaneConfig;
  private readonly runtimes: RuntimeProvider;
  private readonly volumeProvider?: VolumeProvider;
  private readonly realtime: RealtimeWakeService;
  private readonly logger: Logger;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly commandTimeoutMs: number;
  private readonly journalWriter: JournalWriter;

  constructor(options: TurnDispatchHandlerOptions) {
    this.db = options.db;
    this.config = options.config;
    this.runtimes = options.runtimes;
    this.volumeProvider = options.volumes;
    this.realtime = options.realtime ?? new NoopRealtimeWakeService();
    this.logger = options.logger ?? {};
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.commandTimeoutMs =
      options.commandTimeoutMs ?? options.config.agentCallbackTimeoutMs ?? 15_000;
    this.journalWriter = new JournalWriter(options.db, {
      journalTtlHours: options.config.journalTtlHours,
    });
  }

  private async wake(turnId: string, lastSeq: number): Promise<void> {
    try {
      await this.realtime.publishWake({ turnId, lastSeq });
    } catch (error) {
      this.logger.warn?.('turn_dispatch_realtime_failed', {
        turnId,
        message: error instanceof Error ? error.message : 'unknown',
      });
    }
  }

  private async failTurn(input: {
    ownerId: string;
    workerId: string;
    operationId: string;
    sessionId: string;
    turnId: string;
    runtimeId: string | null;
    runtimeGeneration: number | null;
    failureReason: FailureReason;
    detail: Record<string, unknown>;
    markRuntimeError: boolean;
    markSessionRecoveryRequired?: boolean;
  }): Promise<{ lastSeq: number }> {
    const outcome = await withOperationLease(
      this.db,
      {
        ownerId: input.ownerId,
        workerId: input.workerId,
        operationId: input.operationId,
      },
      async (tx) => {
        const locks = await acquireJournalLocks(tx, {
          ownerId: input.ownerId,
          turnId: input.turnId,
          sessionId: input.sessionId,
          runtimeId: input.runtimeId,
        });
        if (
          locks.turn.status !== 'pending' &&
          locks.turn.status !== 'running' &&
          locks.turn.status !== 'aborting'
        ) {
          return { lastSeq: Math.max(0, locks.turn.lastSeq), changed: false };
        }
        const now = new Date();
        if (input.markSessionRecoveryRequired) {
          await tx
            .update(managedSessions)
            .set({
              opencodeSessionState: 'recovery_required',
              updatedAt: now,
            })
            .where(
              and(
                eq(managedSessions.id, input.sessionId),
                eq(managedSessions.ownerId, input.ownerId),
              ),
            );
        }
        if (input.markRuntimeError && input.runtimeId !== null) {
          const runtimeRows = await tx
            .select()
            .from(runtimes)
            .where(and(eq(runtimes.id, input.runtimeId), eq(runtimes.ownerId, input.ownerId)))
            .for('update');
          const runtime = runtimeRows[0];
          if (runtime && (runtime.state === 'starting' || runtime.state === 'ready')) {
            const transition = transitionRuntime(runtime.state as RuntimeState, { type: 'fail' });
            await tx
              .update(runtimes)
              .set({
                state: transition.ok ? transition.state : 'error',
                lastError: String(input.detail.code ?? input.failureReason),
                updatedAt: now,
              })
              .where(and(eq(runtimes.id, runtime.id), eq(runtimes.ownerId, input.ownerId)));
          }
        }
        const terminal = await this.journalWriter.appendTerminalInTransaction(tx, {
          ownerId: input.ownerId,
          turnId: input.turnId,
          sessionId: input.sessionId,
          runtimeId: input.runtimeId,
          status: 'failed',
          failureReason: input.failureReason,
          failureDetail: input.detail,
          endedAt: now,
        });
        return { lastSeq: Math.max(0, terminal.lastSeq), changed: terminal.applied };
      },
    );
    if (outcome.changed) {
      await this.wake(input.turnId, outcome.lastSeq);
    }
    return { lastSeq: outcome.lastSeq };
  }

  async execute(context: OperationHandlerContext): Promise<OperationHandlerOutcome> {
    const { operation, workerId } = context;
    const logger = context.logger ?? this.logger;
    const ownerId = operation.ownerId;
    if (!operation.sessionId || !operation.turnId) {
      return { status: 'failed', error: 'missing_turn_target' };
    }
    const sessionId = operation.sessionId;
    const turnId = operation.turnId;

    const snapshot = await withOperationLease(
      this.db,
      { ownerId, workerId, operationId: operation.id },
      async (tx) => {
        const sessionRows = await tx
          .select()
          .from(managedSessions)
          .where(and(eq(managedSessions.id, sessionId), eq(managedSessions.ownerId, ownerId)));
        const turnRows = await tx
          .select()
          .from(turns)
          .where(
            and(eq(turns.id, turnId), eq(turns.ownerId, ownerId), eq(turns.sessionId, sessionId)),
          );
        const runtimeRows = sessionRows[0]?.currentRuntimeId
          ? await tx
              .select()
              .from(runtimes)
              .where(
                and(
                  eq(runtimes.id, sessionRows[0].currentRuntimeId),
                  eq(runtimes.ownerId, ownerId),
                ),
              )
          : [];
        const volumeRows = await tx
          .select()
          .from(volumes)
          .where(and(eq(volumes.sessionId, sessionId), eq(volumes.ownerId, ownerId)));
        return {
          session: sessionRows[0] ?? null,
          turn: turnRows[0] ?? null,
          runtime: runtimeRows[0] ?? null,
          volume: volumeRows[0] ?? null,
        };
      },
    );

    const { session, turn, volume } = snapshot;
    if (!session || !turn) {
      return { status: 'failed', error: 'turn_or_session_not_found' };
    }
    if (turn.executionMode === 'scoped') {
      if (!this.volumeProvider)
        return { status: 'needs_attention', error: 'volume_provider_missing' };
      return dispatchScopedTurn(
        context,
        {
          config: this.config,
          runtimes: this.runtimes,
          volumes: this.volumeProvider,
          fetch: this.fetchImpl,
          commandTimeoutMs: this.commandTimeoutMs,
        },
        sessionId,
        turnId,
      );
    }
    if (isTerminal(turn.status)) {
      return { status: 'cancelled', error: 'turn_terminal' };
    }
    if (turn.dispatchState === 'accepted') {
      return { status: 'succeeded' };
    }
    if (session.deletingAt !== null) {
      return { status: 'cancelled', error: 'session_deleting' };
    }
    if (!volume || volume.state === 'error' || volume.state === 'deleted') {
      await this.failTurn({
        ownerId,
        workerId,
        operationId: operation.id,
        sessionId,
        turnId,
        runtimeId: snapshot.runtime?.id ?? null,
        runtimeGeneration: snapshot.runtime?.generation ?? null,
        failureReason: 'runtime_start_failed',
        detail: { code: 'volume_unavailable' },
        markRuntimeError: false,
      });
      return { status: 'failed', error: 'volume_unavailable' };
    }
    if (volume.state === 'deleting') {
      return { status: 'cancelled', error: 'volume_deleting' };
    }
    if (volume.state !== 'ready') {
      return {
        status: 'retry',
        delayMs: this.config.workerRetryDelayMs,
        error: 'volume_not_ready',
      };
    }

    let runtime = snapshot.runtime;
    let runtimeSession = session;
    let createdOrStarting: boolean;
    if (
      runtime !== null &&
      runtime.state !== 'stopped' &&
      runtime.state !== 'error' &&
      runtime.state !== 'stopping'
    ) {
      createdOrStarting = runtime.state === 'starting';
    } else if (runtime !== null && runtime.state === 'stopping') {
      return {
        status: 'retry',
        delayMs: this.config.workerRetryDelayMs,
        error: 'runtime_stopping',
      };
    } else if (runtime !== null && runtime.state === 'error') {
      await this.failTurn({
        ownerId,
        workerId,
        operationId: operation.id,
        sessionId,
        turnId,
        runtimeId: runtime.id,
        runtimeGeneration: runtime.generation,
        failureReason: 'runtime_start_failed',
        detail: { code: runtime.lastError ?? 'runtime_error' },
        markRuntimeError: false,
      });
      return { status: 'failed', error: runtime.lastError ?? 'runtime_error' };
    } else {
      let created:
        | { kind: 'cancelled' }
        | { kind: 'failed'; error: string }
        | { kind: 'existing'; runtime: typeof runtime & object; session: typeof runtimeSession }
        | { kind: 'created'; runtime: NonNullable<typeof runtime>; session: typeof runtimeSession };
      try {
        created = await withOperationLease(
          this.db,
          { ownerId, workerId, operationId: operation.id },
          async (tx) => {
            const lockedSession = await lockSessionForUpdate(tx, ownerId, sessionId);
            if (lockedSession.deletingAt !== null) {
              return { kind: 'cancelled' as const };
            }
            if (lockedSession.currentRuntimeId !== null) {
              const liveRows = await tx
                .select()
                .from(runtimes)
                .where(
                  and(
                    eq(runtimes.id, lockedSession.currentRuntimeId),
                    eq(runtimes.ownerId, ownerId),
                  ),
                );
              const live = liveRows[0];
              if (live && live.state !== 'stopped') {
                if (live.state === 'error') {
                  return { kind: 'failed' as const, error: live.lastError ?? 'runtime_error' };
                }
                return {
                  kind: 'existing' as const,
                  runtime: live,
                  session: lockedSession,
                };
              }
            }
            await assertOwnerRuntimeQuotaInTransaction(tx, {
              ownerId,
              maxConcurrent: this.config.maxConcurrentRuntimesPerOwner,
            });
            const result = await createRuntimeInTransaction(tx, {
              ownerId,
              sessionId,
              provider: 'vercel_sandbox',
            });
            return {
              kind: 'created' as const,
              runtime: result.runtime,
              session: result.session,
            };
          },
        );
      } catch (error) {
        const isLeaseLost = error instanceof Error && error.name === 'OperationLeaseLostError';
        if (isLeaseLost) throw error;
        const code = error instanceof Error ? error.name : 'runtime_create_failed';
        const isQuota =
          typeof error === 'object' &&
          error !== null &&
          'code' in error &&
          (error as { code?: unknown }).code === 'RATE_LIMITED';
        if (!isQuota) throw error;
        await this.failTurn({
          ownerId,
          workerId,
          operationId: operation.id,
          sessionId,
          turnId,
          runtimeId: null,
          runtimeGeneration: null,
          failureReason: 'runtime_start_failed',
          detail: { code: 'owner_quota_exceeded', cause: code },
          markRuntimeError: false,
        });
        return { status: 'failed', error: 'owner_quota_exceeded' };
      }
      if (created.kind === 'cancelled') {
        return { status: 'cancelled', error: 'session_deleting' };
      }
      if (created.kind === 'failed') {
        await this.failTurn({
          ownerId,
          workerId,
          operationId: operation.id,
          sessionId,
          turnId,
          runtimeId: runtime?.id ?? null,
          runtimeGeneration: runtime?.generation ?? null,
          failureReason: 'runtime_start_failed',
          detail: { code: created.error },
          markRuntimeError: false,
        });
        return { status: 'failed', error: created.error };
      }
      runtime = created.runtime;
      runtimeSession = created.session;
      createdOrStarting = true;
    }
    if (runtime === null) {
      return { status: 'failed', error: 'runtime_missing' };
    }

    const needsStart = createdOrStarting || runtime.state === 'starting';
    let runtimeEndpoint = runtime.agentEndpoint;
    if (needsStart) {
      const startSeq = await withOperationLease(
        this.db,
        { ownerId, workerId, operationId: operation.id },
        async (tx) => {
          const locks = await acquireJournalLocks(tx, {
            ownerId,
            turnId,
            sessionId,
            runtimeId: runtime!.id,
          });
          if (
            locks.turn.status !== 'pending' &&
            locks.turn.status !== 'running' &&
            locks.turn.status !== 'aborting'
          ) {
            return { kind: 'terminal' as const };
          }
          let lastSeq: number | null = null;
          const steps = startupSteps(runtimeSession.repositoryUrl !== null);
          for (const step of steps) {
            const appended = await this.journalWriter.appendInTransaction(tx, {
              ownerId,
              turnId,
              sessionId,
              runtimeId: runtime!.id,
              runtimeGeneration: runtime!.generation,
              type: 'runtime.starting',
              payload: { step, generation: runtime!.generation },
            });
            if (appended.applied) lastSeq = appended.lastSeq;
          }
          return { kind: 'ok' as const, lastSeq };
        },
      );
      if (startSeq.kind === 'terminal') {
        return { status: 'cancelled', error: 'turn_terminal' };
      }
      if (startSeq.lastSeq !== null) {
        await this.wake(turnId, startSeq.lastSeq);
      }

      try {
        const handle = await this.runtimes.ensureRunning(
          buildEnsureRuntimeInput({
            config: this.config,
            session: runtimeSession,
            runtime,
            volume,
          }),
        );
        runtimeEndpoint = handle.endpoint;
        const now = new Date();
        const finalized = await withOperationLease(
          this.db,
          { ownerId, workerId, operationId: operation.id },
          async (tx) => {
            const lockedSession = await lockSessionForUpdate(tx, ownerId, sessionId);
            if (lockedSession.deletingAt !== null) {
              return { kind: 'cancelled' as const };
            }
            const runtimeRows = await tx
              .select()
              .from(runtimes)
              .where(and(eq(runtimes.id, runtime!.id), eq(runtimes.ownerId, ownerId)))
              .for('update');
            const current = runtimeRows[0];
            if (!current) return { kind: 'missing' as const };
            if (current.state === 'stopped' || current.state === 'stopping') {
              return { kind: 'cancelled' as const };
            }
            let nextState = current.state as RuntimeState;
            if (current.state === 'starting') {
              const transition = transitionRuntime('starting', { type: 'ready' });
              if (transition.ok) nextState = transition.state;
            }
            await tx
              .update(runtimes)
              .set({
                state: nextState,
                sandboxName: handle.sandboxName,
                sandboxSessionId: handle.sandboxSessionId,
                agentEndpoint: handle.endpoint,
                agentStartedAt: new Date(handle.startedAt),
                heartbeatAt: now,
                idleDeadline: new Date(now.getTime() + this.config.idleTimeoutMs),
                opencodeVersion: this.config.opencodeVersion,
                lastError: null,
                endedAt: null,
                updatedAt: now,
              })
              .where(and(eq(runtimes.id, current.id), eq(runtimes.ownerId, ownerId)));
            await tx
              .update(managedSessions)
              .set({ lastActivityAt: now, updatedAt: now })
              .where(and(eq(managedSessions.id, sessionId), eq(managedSessions.ownerId, ownerId)));
            let wakeSeq: number | null = null;
            const appended = await this.journalWriter.appendInTransaction(tx, {
              ownerId,
              turnId,
              sessionId,
              runtimeId: current.id,
              runtimeGeneration: current.generation,
              type: 'runtime.ready',
              payload: {
                generation: current.generation,
                startupMs: Math.max(0, now.getTime() - new Date(handle.startedAt).getTime()),
              },
            });
            if (appended.applied) wakeSeq = appended.lastSeq;
            return { kind: 'ready' as const, wakeSeq };
          },
        );
        if (finalized.kind === 'cancelled') {
          return { status: 'cancelled', error: 'runtime_cancelled' };
        }
        if (finalized.kind === 'missing') {
          return { status: 'failed', error: 'runtime_missing' };
        }
        if (finalized.wakeSeq !== null) {
          await this.wake(turnId, finalized.wakeSeq);
        }
      } catch (error) {
        if (error instanceof Error && error.name === 'OperationLeaseLostError') throw error;
        const code = isProviderError(error) ? error.code : errorCode(error);
        const retryable = isProviderError(error) ? error.retryable : true;
        const attemptsLeft = operation.attempts < operation.maxAttempts;
        if (retryable && attemptsLeft) {
          await withOperationLease(
            this.db,
            { ownerId, workerId, operationId: operation.id },
            async (tx) => {
              await tx
                .update(runtimes)
                .set({ lastError: code, updatedAt: new Date() })
                .where(and(eq(runtimes.id, runtime!.id), eq(runtimes.ownerId, ownerId)));
            },
          );
          return {
            status: 'retry',
            delayMs: this.config.workerRetryDelayMs,
            error: code,
          };
        }
        const reason = failureReasonForRuntimeError(code);
        await this.failTurn({
          ownerId,
          workerId,
          operationId: operation.id,
          sessionId,
          turnId,
          runtimeId: runtime.id,
          runtimeGeneration: runtime.generation,
          failureReason: reason,
          detail: {
            code,
            message: safeErrorSummary(error),
          },
          markRuntimeError: true,
        });
        return { status: 'failed', error: code };
      }
    }

    // Mark the dispatch as in-flight before making the external HTTP call.
    const dispatchGate = await withOperationLease(
      this.db,
      { ownerId, workerId, operationId: operation.id },
      async (tx) => {
        const locks = await acquireJournalLocks(tx, {
          ownerId,
          turnId,
          sessionId,
          runtimeId: runtime!.id,
        });
        if (isTerminal(locks.turn.status)) {
          return { kind: 'cancelled' as const, error: 'turn_terminal' };
        }
        if (locks.turn.dispatchState === 'accepted') {
          return { kind: 'already_accepted' as const };
        }
        if (locks.turn.status !== 'pending') {
          return { kind: 'cancelled' as const, error: `turn_${locks.turn.status}` };
        }
        if (locks.session.deletingAt !== null) {
          return { kind: 'cancelled' as const, error: 'session_deleting' };
        }
        if (locks.runtime === null || locks.runtime.id !== runtime!.id) {
          return { kind: 'retry' as const, error: 'runtime_not_current' };
        }
        if (locks.runtime.state !== 'ready' && locks.runtime.state !== 'busy') {
          return { kind: 'retry' as const, error: `runtime_${locks.runtime.state}` };
        }
        const now = new Date();
        const updatedRows = await tx
          .update(turns)
          .set({
            dispatchState: 'dispatching',
            runtimeId: locks.runtime.id,
            runtimeGeneration: locks.runtime.generation,
            ...(locks.turn.opencodeStartCursor === null &&
            locks.session.opencodeDurableCursor !== null
              ? { opencodeStartCursor: locks.session.opencodeDurableCursor }
              : {}),
            updatedAt: now,
          })
          .where(and(eq(turns.id, turnId), eq(turns.ownerId, ownerId)))
          .returning();
        const updatedTurn = updatedRows[0] ?? locks.turn;
        return {
          kind: 'send' as const,
          session: locks.session,
          turn: updatedTurn,
          runtime: locks.runtime,
        };
      },
    );
    if (dispatchGate.kind === 'already_accepted') {
      return { status: 'succeeded' };
    }
    if (dispatchGate.kind === 'cancelled') {
      return { status: 'cancelled', error: dispatchGate.error };
    }
    if (dispatchGate.kind === 'retry') {
      return {
        status: 'retry',
        delayMs: this.config.workerRetryDelayMs,
        error: dispatchGate.error,
      };
    }

    const dispatchSession = dispatchGate.session;
    const dispatchTurn = dispatchGate.turn;
    const dispatchRuntime = dispatchGate.runtime;
    const endpoint = dispatchRuntime.agentEndpoint ?? runtimeEndpoint;
    if (!endpoint) {
      const error = 'runtime_agent_endpoint_missing';
      await this.failTurn({
        ownerId,
        workerId,
        operationId: operation.id,
        sessionId,
        turnId,
        runtimeId: dispatchRuntime.id,
        runtimeGeneration: dispatchRuntime.generation,
        failureReason: 'runtime_start_failed',
        detail: { code: error },
        markRuntimeError: true,
      });
      return { status: 'failed', error };
    }
    if (dispatchSession.opencodeSessionId === null) {
      const error = 'opencode_session_missing';
      await this.failTurn({
        ownerId,
        workerId,
        operationId: operation.id,
        sessionId,
        turnId,
        runtimeId: dispatchRuntime.id,
        runtimeGeneration: dispatchRuntime.generation,
        failureReason: 'internal_error',
        detail: { code: error },
        markRuntimeError: false,
      });
      return { status: 'failed', error };
    }

    const token = deriveRuntimeToken(
      this.config.runtimeTokenSecret,
      sessionId,
      dispatchRuntime.generation,
    );
    const model =
      dispatchTurn.modelProvider !== null && dispatchTurn.modelId !== null
        ? `${dispatchTurn.modelProvider}/${dispatchTurn.modelId}`
        : null;
    const commandBody = {
      sessionId,
      runtimeGeneration: dispatchRuntime.generation,
      operationId: operation.id,
      turnId,
      opencodeSessionId: dispatchSession.opencodeSessionId,
      opencodeUserMessageId: dispatchTurn.opencodeUserMessageId,
      inputText: dispatchTurn.inputText,
      ...(dispatchTurn.agent === null ? {} : { agent: dispatchTurn.agent }),
      ...(model === null ? {} : { model }),
      ...(dispatchTurn.opencodeStartCursor === null
        ? {}
        : { startCursor: dispatchTurn.opencodeStartCursor }),
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.commandTimeoutMs);
    let response: Response | null = null;
    let responseText = '';
    let transportError: unknown = null;
    try {
      response = await this.fetchImpl(`${endpoint.replace(/\/+$/, '')}/internal/turns`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify(commandBody),
        signal: controller.signal,
      });
      responseText = await response.text();
    } catch (error) {
      transportError = error;
    } finally {
      clearTimeout(timer);
    }

    let parsedBody: Record<string, unknown> | null = null;
    if (responseText.length > 0) {
      try {
        const parsed = JSON.parse(responseText) as unknown;
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          parsedBody = parsed as Record<string, unknown>;
        }
      } catch {
        parsedBody = null;
      }
    }

    if (transportError !== null || response === null) {
      logger.warn?.('turn_dispatch_result_unknown', {
        turnId,
        code: controller.signal.aborted ? 'TIMEOUT' : 'NETWORK_ERROR',
      });
      return this.markDispatchUnknown({
        ownerId,
        workerId,
        operationId: operation.id,
        sessionId,
        turnId,
        runtimeId: dispatchRuntime.id,
        reason: controller.signal.aborted ? 'AGENT_TIMEOUT' : 'AGENT_NETWORK_ERROR',
      });
    }

    if (!response.ok) {
      const agentError: AgentErrorBody = parsedBody ?? {};
      const code =
        typeof agentError.code === 'string' ? agentError.code : `HTTP_${response.status}`;
      const unknownResult =
        response.status >= 500 ||
        response.status === 408 ||
        response.status === 429 ||
        code === 'RUNTIME_STOPPING' ||
        code === 'SESSION_BUSY';
      if (unknownResult) {
        return this.markDispatchUnknown({
          ownerId,
          workerId,
          operationId: operation.id,
          sessionId,
          turnId,
          runtimeId: dispatchRuntime.id,
          reason: code,
        });
      }
      const failureReason: FailureReason = 'internal_error';
      await this.failTurn({
        ownerId,
        workerId,
        operationId: operation.id,
        sessionId,
        turnId,
        runtimeId: dispatchRuntime.id,
        runtimeGeneration: dispatchRuntime.generation,
        failureReason,
        detail: { code, status: response.status },
        markRuntimeError: false,
        markSessionRecoveryRequired: code === 'SESSION_RECOVERY_REQUIRED',
      });
      return { status: 'failed', error: code };
    }

    if (parsedBody === null) {
      return this.markDispatchUnknown({
        ownerId,
        workerId,
        operationId: operation.id,
        sessionId,
        turnId,
        runtimeId: dispatchRuntime.id,
        reason: 'AGENT_INVALID_RESPONSE',
      });
    }

    logger.info?.('turn_dispatched', {
      sessionId,
      turnId,
      runtimeId: dispatchRuntime.id,
      generation: dispatchRuntime.generation,
      action: parsedBody.action ?? null,
    });
    return { status: 'succeeded' };
  }

  private async markDispatchUnknown(input: {
    ownerId: string;
    workerId: string;
    operationId: string;
    sessionId: string;
    turnId: string;
    runtimeId: string;
    reason: string;
  }): Promise<OperationHandlerOutcome> {
    await withOperationLease(
      this.db,
      {
        ownerId: input.ownerId,
        workerId: input.workerId,
        operationId: input.operationId,
      },
      async (tx) => {
        const locks = await acquireJournalLocks(tx, {
          ownerId: input.ownerId,
          turnId: input.turnId,
          sessionId: input.sessionId,
          runtimeId: input.runtimeId,
        });
        if (
          locks.turn.status !== 'pending' &&
          locks.turn.status !== 'running' &&
          locks.turn.status !== 'aborting'
        ) {
          return;
        }
        const existing = await tx
          .select({ turnId: turnReconciliations.turnId })
          .from(turnReconciliations)
          .where(
            and(
              eq(turnReconciliations.turnId, input.turnId),
              eq(turnReconciliations.ownerId, input.ownerId),
            ),
          )
          .limit(1);
        if (existing.length === 0) {
          await beginReconciliationInTransaction(tx, {
            ownerId: input.ownerId,
            turnId: input.turnId,
            sessionId: input.sessionId,
            reason: 'prompt_dispatch_unknown',
            details: { code: input.reason, operationId: input.operationId },
            reconcileDeadline: new Date(
              Date.now() + (this.config.promptReconcileTimeoutMs ?? 300_000),
            ),
          });
        } else {
          await tx
            .update(turns)
            .set({
              dispatchState: 'reconciling',
              reconcileDeadline: new Date(
                Date.now() + (this.config.promptReconcileTimeoutMs ?? 300_000),
              ),
              updatedAt: new Date(),
            })
            .where(and(eq(turns.id, input.turnId), eq(turns.ownerId, input.ownerId)));
        }
      },
    );
    return { status: 'needs_attention', error: 'prompt_dispatch_unknown' };
  }
}
