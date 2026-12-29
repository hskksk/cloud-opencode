import { and, eq, sql } from 'drizzle-orm';
import {
  AbortRequestSchema,
  SESSION_ID_PATTERN,
  type AbortRequest,
  type Turn,
} from '@cloud-opencode/contracts';
import {
  abortTurnInTransaction,
  beginIdempotency,
  completeIdempotency,
  turns,
  withAppOwnerScope,
  type Db,
  type OutboxEventRow,
} from '@cloud-opencode/db';
import type { ControlPlaneConfig } from '../config.js';
import { ApiProblemError } from '../errors.js';
import { computeRequestHash } from '../http/request.js';
import { toTurnDto } from '../services/session-dto.js';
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
}
