import { and, eq, sql } from 'drizzle-orm';
import {
  SESSION_ID_PATTERN,
  type FailureReason,
  type Runtime,
  type RuntimeId,
  type RuntimeState,
  type SessionId,
  type TurnId,
  type TurnStatus,
} from '@cloud-opencode/contracts';
import {
  beginIdempotency,
  completeIdempotency,
  createRuntimeInTransaction,
  DbError,
  enqueueOperationInTransaction,
  lockRuntimeForUpdate,
  lockSessionForUpdate,
  outboxEvents,
  turnReconciliations,
  turns,
  volumes,
  withAppOwnerScope,
  type Db,
  type OutboxEventRow,
  type RuntimeRow,
  type VolumeRow,
} from '@cloud-opencode/db';
import {
  evaluateStartRuntime,
  type OpencodeSessionState,
  type TurnDispatchState,
  type VolumeState,
} from '@cloud-opencode/domain';
import { ApiProblemError } from '../errors.js';
import { computeRequestHash } from '../http/request.js';
import type { ControlPlaneConfig } from '../config.js';
import { assertOwnerRuntimeQuotaInTransaction } from './quota.js';
import type { SessionService } from './session-service.js';
import { toRuntimeDto } from './session-dto.js';

export interface StartRuntimeResult {
  readonly runtime: Runtime;
  readonly outbox: OutboxEventRow | null;
  readonly operationId: string | null;
  readonly replayed: boolean;
}

export class RuntimeService {
  private readonly db: Db;
  private readonly config: ControlPlaneConfig;
  private readonly sessions: SessionService;

  constructor(options: { db: Db; config: ControlPlaneConfig; sessions: SessionService }) {
    this.db = options.db;
    this.config = options.config;
    this.sessions = options.sessions;
  }

  async getRuntime(ownerId: string, sessionId: string): Promise<Runtime> {
    const detail = await this.sessions.getDetail(ownerId, sessionId);
    return toRuntimeDto(detail.runtime);
  }

  async startRuntime(input: {
    ownerId: string;
    sessionId: string;
    idempotencyKey?: string;
  }): Promise<StartRuntimeResult> {
    const { ownerId, sessionId } = input;
    if (!SESSION_ID_PATTERN.test(sessionId)) {
      throw new ApiProblemError('SESSION_NOT_FOUND');
    }
    const normalizedPath = `/v1/sessions/${sessionId}/runtime/start`;
    const requestHash = computeRequestHash({
      method: 'POST',
      path: normalizedPath,
      body: {},
    });
    const idempotencyParts = input.idempotencyKey
      ? {
          ownerId,
          method: 'POST',
          path: normalizedPath,
          key: input.idempotencyKey,
        }
      : null;
    const ttlMs = this.config.idempotencyTtlHours * 60 * 60 * 1000;

    const outcome = await withAppOwnerScope(this.db, ownerId, async (tx) => {
      let acquiredIdempotency = false;
      if (idempotencyParts) {
        const acquired = await beginIdempotency(tx, {
          ...idempotencyParts,
          requestHash,
          ttlMs,
        });
        if (acquired.kind === 'replay') {
          const storedOperationId =
            typeof acquired.record.responseBody?.operationId === 'string'
              ? acquired.record.responseBody.operationId
              : null;
          let outbox: OutboxEventRow | null = null;
          if (storedOperationId) {
            const outboxRows = await tx
              .select()
              .from(outboxEvents)
              .where(eq(outboxEvents.operationId, storedOperationId));
            outbox = outboxRows[0] ?? null;
          }
          return {
            runtimeId: acquired.record.resourceId,
            outbox,
            operationId: storedOperationId,
            replayed: true,
          };
        }
        if (acquired.kind === 'in_progress') {
          throw new DbError('IDEMPOTENCY_IN_PROGRESS', 'Idempotent runtime start is in progress', {
            retryAfterMs: acquired.retryAfterMs,
          });
        }
        acquiredIdempotency = acquired.kind === 'acquired';
      }

      const session = await lockSessionForUpdate(tx, ownerId, sessionId);
      const volumeRows = await tx
        .select()
        .from(volumes)
        .where(and(eq(volumes.sessionId, sessionId), eq(volumes.ownerId, ownerId)));
      const volume: VolumeRow | null = volumeRows[0] ?? null;
      const runtime: RuntimeRow | null = session.currentRuntimeId
        ? await lockRuntimeForUpdate(tx, ownerId, session.currentRuntimeId)
        : null;
      const activeTurnRows = session.activeTurnId
        ? await tx
            .select()
            .from(turns)
            .where(and(eq(turns.id, session.activeTurnId), eq(turns.ownerId, ownerId)))
        : [];
      const activeTurn = activeTurnRows[0] ?? null;
      const reconciliationRows = await tx
        .select({ turnId: turnReconciliations.turnId })
        .from(turnReconciliations)
        .where(
          and(
            eq(turnReconciliations.sessionId, sessionId),
            eq(turnReconciliations.ownerId, ownerId),
            sql`${turnReconciliations.state} <> 'complete'`,
          ),
        )
        .limit(1);
      const hasIncompleteReconciliation = reconciliationRows.length > 0;

      const decision = evaluateStartRuntime({
        deletingAt: session.deletingAt ? session.deletingAt.toISOString() : null,
        volumeState: volume ? (volume.state as VolumeState) : null,
        opencodeSessionState: session.opencodeSessionState as OpencodeSessionState,
        hasIncompleteReconciliation,
        currentRuntime: runtime
          ? {
              id: runtime.id as RuntimeId,
              generation: runtime.generation,
              state: runtime.state as RuntimeState,
            }
          : null,
        activeTurn: activeTurn
          ? {
              id: activeTurn.id as TurnId,
              status: activeTurn.status as TurnStatus,
              dispatchState: activeTurn.dispatchState as TurnDispatchState,
              failureReason: activeTurn.failureReason as FailureReason | null,
              endedAt: activeTurn.endedAt ? activeTurn.endedAt.toISOString() : null,
            }
          : null,
      });

      if (!decision.ok) {
        throw new DbError(decision.code, `Runtime start rejected: ${decision.code}`);
      }

      if (decision.action === 'noop') {
        if (!runtime) {
          throw new DbError('INTERNAL_ERROR', 'Runtime start noop without a current Runtime');
        }
        if (acquiredIdempotency && idempotencyParts) {
          await completeIdempotency(tx, {
            ...idempotencyParts,
            resourceType: 'runtime',
            resourceId: runtime.id,
            responseStatus: 202,
            responseBody: {
              runtimeId: runtime.id,
              runtimeGeneration: runtime.generation,
            },
          });
        }
        return {
          runtimeId: runtime.id,
          outbox: null,
          operationId: null,
          replayed: false,
        };
      }

      if (decision.action === 'recover') {
        throw new ApiProblemError('RUNTIME_STOPPING', {
          detail: 'Runtime recovery requires lifecycle stop/recovery (T10 extension)',
        });
      }

      await assertOwnerRuntimeQuotaInTransaction(tx, {
        ownerId,
        maxConcurrent: this.config.maxConcurrentRuntimesPerOwner,
      });
      const created = await createRuntimeInTransaction(tx, {
        ownerId,
        sessionId,
        provider: 'vercel_sandbox',
      });
      const enqueued = await enqueueOperationInTransaction(tx, {
        ownerId,
        type: 'runtime.start',
        sessionId,
        runtimeGeneration: created.runtime.generation,
        maxAttempts: this.config.workerMaxAttempts,
      });
      if (acquiredIdempotency && idempotencyParts) {
        await completeIdempotency(tx, {
          ...idempotencyParts,
          resourceType: 'runtime',
          resourceId: created.runtime.id,
          responseStatus: 202,
          responseBody: {
            operationId: enqueued.operation.id,
            runtimeId: created.runtime.id,
            runtimeGeneration: created.runtime.generation,
          },
        });
      }
      return {
        runtimeId: created.runtime.id,
        outbox: enqueued.outbox,
        operationId: enqueued.operation.id,
        replayed: false,
      };
    });

    const detail = await this.sessions.getDetail(ownerId, sessionId);
    let runtimeDto: Runtime;
    if (outcome.runtimeId) {
      const runtimeRow =
        detail.runtime && detail.runtime.id === outcome.runtimeId ? detail.runtime : null;
      runtimeDto = runtimeRow ? toRuntimeDto(runtimeRow) : toRuntimeDto(null);
    } else {
      runtimeDto = toRuntimeDto(detail.runtime);
    }
    return {
      runtime: runtimeDto,
      outbox: outcome.outbox,
      operationId: outcome.operationId,
      replayed: outcome.replayed,
    };
  }
}

export function driveNameForSession(sessionId: string): string {
  return `co-vol-${sessionId}`;
}

export function sandboxNameForSession(sessionId: string): string {
  return `co-sbx-${sessionId}`;
}

export function asSessionId(value: string): SessionId {
  return value as SessionId;
}
