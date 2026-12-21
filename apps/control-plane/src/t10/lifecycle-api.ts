import { and, eq, sql } from 'drizzle-orm';
import {
  AbortRequestSchema,
  SESSION_ID_PATTERN,
  type AbortRequest,
  type Runtime,
  type Turn,
} from '@cloud-opencode/contracts';
import {
  abortTurnInTransaction,
  beginIdempotency,
  completeIdempotency,
  enqueueOperationInTransaction,
  lockRuntimeForUpdate,
  lockSessionForUpdate,
  operations,
  runtimes,
  turns,
  withAppOwnerScope,
  type Db,
  type OutboxEventRow,
} from '@cloud-opencode/db';
import { transitionRuntime, type RuntimeStopReason } from '@cloud-opencode/domain';
import type { ControlPlaneConfig } from '../config.js';
import { ApiProblemError } from '../errors.js';
import { computeRequestHash } from '../http/request.js';
import { toRuntimeDto, toTurnDto } from '../services/session-dto.js';
import { silentLogger, type Logger } from '../util/errors.js';

export interface LifecycleApiServiceOptions {
  readonly db: Db;
  readonly config: ControlPlaneConfig;
  readonly publishOutbox?: (outbox: OutboxEventRow | null | undefined) => Promise<void>;
  readonly logger?: Logger;
}

export interface AbortTurnApiInput {
  readonly ownerId: string;
  readonly sessionId: string;
  readonly body: AbortRequest;
  readonly idempotencyKey?: string;
}

export interface AbortTurnApiResult {
  readonly turn: Turn;
  readonly replayed: boolean;
}

export interface StopRuntimeApiInput {
  readonly ownerId: string;
  readonly sessionId: string;
  readonly idempotencyKey?: string;
}

export interface StopRuntimeApiResult {
  readonly runtime: Runtime;
  readonly replayed: boolean;
}

function stopReasonForState(state: string): RuntimeStopReason | null {
  if (state === 'starting') return 'cancel';
  if (state === 'ready') return 'manual';
  if (state === 'error') return 'recovery';
  return null;
}

export class LifecycleApiService {
  private readonly db: Db;
  private readonly config: ControlPlaneConfig;
  private readonly publishOutbox: (outbox: OutboxEventRow | null | undefined) => Promise<void>;
  private readonly logger: Logger;

  constructor(options: LifecycleApiServiceOptions) {
    this.db = options.db;
    this.config = options.config;
    this.publishOutbox = options.publishOutbox ?? (async () => undefined);
    this.logger = options.logger ?? silentLogger;
  }

  private async publishAll(outboxes: readonly OutboxEventRow[]): Promise<void> {
    for (const outbox of outboxes) {
      try {
        await this.publishOutbox(outbox);
      } catch (error) {
        this.logger.warn?.('lifecycle_outbox_publish_failed', {
          outboxId: outbox.id,
          operationId: outbox.operationId,
          message: error instanceof Error ? error.message : 'unknown',
        });
      }
    }
  }

  async abortTurn(input: AbortTurnApiInput): Promise<AbortTurnApiResult> {
    const body = AbortRequestSchema.parse(input.body);
    if (!SESSION_ID_PATTERN.test(input.sessionId)) {
      throw new ApiProblemError('SESSION_NOT_FOUND');
    }
    const normalizedPath = `/v1/sessions/${input.sessionId}/abort`;
    const idempotencyParts = input.idempotencyKey
      ? {
          ownerId: input.ownerId,
          method: 'POST',
          path: normalizedPath,
          key: input.idempotencyKey,
        }
      : null;
    const requestHash = computeRequestHash({
      method: 'POST',
      path: normalizedPath,
      body,
    });
    const ttlMs = this.config.idempotencyTtlHours * 60 * 60 * 1000;
    const deadline = new Date(Date.now() + (this.config.promptReconcileTimeoutMs ?? 300_000));

    const outcome = await withAppOwnerScope(this.db, input.ownerId, async (tx) => {
      let acquired = false;
      if (idempotencyParts) {
        const result = await beginIdempotency(tx, {
          ...idempotencyParts,
          requestHash,
          ttlMs,
        });
        if (result.kind === 'replay') {
          const turnId = result.record.resourceId;
          if (!turnId) {
            throw new ApiProblemError('TURN_NOT_FOUND');
          }
          const turnRows = await tx
            .select()
            .from(turns)
            .where(
              and(
                eq(turns.id, turnId),
                eq(turns.ownerId, input.ownerId),
                eq(turns.sessionId, input.sessionId),
              ),
            );
          const turn = turnRows[0];
          if (!turn) throw new ApiProblemError('TURN_NOT_FOUND');
          return { turn, outboxes: [] as OutboxEventRow[], replayed: true };
        }
        if (result.kind === 'in_progress') {
          throw new ApiProblemError('RATE_LIMITED', {
            detail: 'Idempotent abort is still in progress',
            retryAfterSeconds: Math.max(1, Math.ceil(result.retryAfterMs / 1000)),
          });
        }
        acquired = true;
      }

      const aborted = await abortTurnInTransaction(tx, {
        ownerId: input.ownerId,
        sessionId: input.sessionId,
        requestedTurnId: body.turnId ?? null,
        origin: 'api',
        at: new Date(),
      });

      let turn = aborted.turn;
      if (aborted.status === 'aborting') {
        const updated = await tx
          .update(turns)
          .set({
            reconcileDeadline: sql`coalesce(${turns.reconcileDeadline}, ${deadline.toISOString()}::timestamptz)`,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(turns.id, turn.id),
              eq(turns.ownerId, input.ownerId),
              sql`${turns.status} in ('pending', 'running', 'aborting')`,
            ),
          )
          .returning();
        if (updated[0]) turn = updated[0];
      }

      const outboxes = aborted.operations.map((entry) => entry.outbox);
      if (acquired && idempotencyParts) {
        await completeIdempotency(tx, {
          ...idempotencyParts,
          resourceType: 'turn',
          resourceId: turn.id,
          responseStatus: 202,
          responseBody: {
            turnId: turn.id,
            sessionId: input.sessionId,
            status: aborted.status,
          },
        });
      }
      return { turn, outboxes, replayed: false };
    });

    await this.publishAll(outcome.outboxes);
    return { turn: toTurnDto(outcome.turn), replayed: outcome.replayed };
  }

  async stopRuntime(input: StopRuntimeApiInput): Promise<StopRuntimeApiResult> {
    if (!SESSION_ID_PATTERN.test(input.sessionId)) {
      throw new ApiProblemError('SESSION_NOT_FOUND');
    }
    const normalizedPath = `/v1/sessions/${input.sessionId}/runtime/stop`;
    const idempotencyParts = input.idempotencyKey
      ? {
          ownerId: input.ownerId,
          method: 'POST',
          path: normalizedPath,
          key: input.idempotencyKey,
        }
      : null;
    const requestHash = computeRequestHash({
      method: 'POST',
      path: normalizedPath,
      body: {},
    });
    const ttlMs = this.config.idempotencyTtlHours * 60 * 60 * 1000;

    const outcome = await withAppOwnerScope(this.db, input.ownerId, async (tx) => {
      let acquired = false;
      if (idempotencyParts) {
        const result = await beginIdempotency(tx, {
          ...idempotencyParts,
          requestHash,
          ttlMs,
        });
        if (result.kind === 'replay') {
          const runtimeId = result.record.resourceId;
          const runtimeRows = runtimeId
            ? await tx
                .select()
                .from(runtimes)
                .where(and(eq(runtimes.id, runtimeId), eq(runtimes.ownerId, input.ownerId)))
            : [];
          return {
            runtime: runtimeRows[0] ?? null,
            outbox: null as OutboxEventRow | null,
            replayed: true,
          };
        }
        if (result.kind === 'in_progress') {
          throw new ApiProblemError('RATE_LIMITED', {
            detail: 'Idempotent runtime stop is still in progress',
            retryAfterSeconds: Math.max(1, Math.ceil(result.retryAfterMs / 1000)),
          });
        }
        acquired = true;
      }

      const session = await lockSessionForUpdate(tx, input.ownerId, input.sessionId);
      if (session.deletingAt !== null) {
        throw new ApiProblemError('SESSION_DELETING');
      }
      const activeTurns = await tx
        .select({ id: turns.id })
        .from(turns)
        .where(
          and(
            eq(turns.sessionId, input.sessionId),
            eq(turns.ownerId, input.ownerId),
            sql`${turns.status} in ('pending', 'running', 'aborting')`,
          ),
        )
        .limit(1);
      if (activeTurns.length > 0 || session.activeTurnId !== null) {
        throw new ApiProblemError('SESSION_BUSY', {
          detail: 'Runtime cannot be stopped while a Turn is active',
        });
      }
      const runtime = session.currentRuntimeId
        ? await lockRuntimeForUpdate(tx, input.ownerId, session.currentRuntimeId)
        : null;
      if (!runtime || runtime.state === 'stopped') {
        if (acquired && idempotencyParts) {
          await completeIdempotency(tx, {
            ...idempotencyParts,
            resourceType: 'runtime',
            resourceId: runtime?.id ?? null,
            responseStatus: 202,
            responseBody: {
              runtimeId: runtime?.id ?? null,
              runtimeGeneration: runtime?.generation ?? null,
            },
          });
        }
        return { runtime: runtime ?? null, outbox: null as OutboxEventRow | null, replayed: false };
      }
      if (runtime.state === 'stopping') {
        if (acquired && idempotencyParts) {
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
        return { runtime, outbox: null, replayed: false };
      }
      if (runtime.state === 'busy') {
        throw new ApiProblemError('SESSION_BUSY', {
          detail: 'Runtime is busy and cannot be stopped',
        });
      }
      const reason = stopReasonForState(runtime.state);
      if (reason === null) {
        throw new ApiProblemError('RUNTIME_STOPPING');
      }
      const transition = transitionRuntime(runtime.state as never, {
        type: 'stop_requested',
        reason,
      });
      if (!transition.ok) {
        throw new ApiProblemError('RUNTIME_STOPPING');
      }
      const now = new Date();
      const updatedRows = await tx
        .update(runtimes)
        .set({ state: transition.state, updatedAt: now })
        .where(
          and(
            eq(runtimes.id, runtime.id),
            eq(runtimes.ownerId, input.ownerId),
            eq(runtimes.state, runtime.state),
          ),
        )
        .returning();
      const updatedRuntime = updatedRows[0] ?? runtime;

      const existingOps = await tx
        .select({ id: operations.id })
        .from(operations)
        .where(
          and(
            eq(operations.ownerId, input.ownerId),
            eq(operations.sessionId, input.sessionId),
            eq(operations.type, 'runtime.stop'),
            eq(operations.runtimeGeneration, runtime.generation),
            sql`${operations.state} in ('queued', 'running')`,
          ),
        )
        .limit(1);
      let outbox: OutboxEventRow | null = null;
      if (existingOps.length === 0) {
        const enqueued = await enqueueOperationInTransaction(tx, {
          ownerId: input.ownerId,
          type: 'runtime.stop',
          sessionId: input.sessionId,
          runtimeGeneration: runtime.generation,
          maxAttempts: this.config.workerMaxAttempts,
        });
        outbox = enqueued.outbox;
      }
      if (acquired && idempotencyParts) {
        await completeIdempotency(tx, {
          ...idempotencyParts,
          resourceType: 'runtime',
          resourceId: updatedRuntime.id,
          responseStatus: 202,
          responseBody: {
            runtimeId: updatedRuntime.id,
            runtimeGeneration: updatedRuntime.generation,
          },
        });
      }
      return { runtime: updatedRuntime, outbox, replayed: false };
    });

    await this.publishAll(outcome.outbox ? [outcome.outbox] : []);
    return { runtime: toRuntimeDto(outcome.runtime), replayed: outcome.replayed };
  }
}
