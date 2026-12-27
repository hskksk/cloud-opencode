import { and, desc, eq, sql } from 'drizzle-orm';
import { SESSION_ID_PATTERN } from '@cloud-opencode/contracts';
import {
  enqueueOperationInTransaction,
  lockSessionForUpdate,
  managedSessions,
  messageCache,
  operations,
  outboxEvents,
  withAppOwnerScope,
  type Db,
  type ManagedSessionRow,
  type OutboxEventRow,
} from '@cloud-opencode/db';
import { ApiProblemError } from '../errors.js';
import { SessionService } from './session-service.js';
import type { SessionResponse } from '@cloud-opencode/contracts';

export interface RequestDeleteResult {
  readonly session: SessionResponse;
  readonly outbox: OutboxEventRow | null;
  readonly replayed: boolean;
}

/**
 * T08 owns the DELETE linearization point (marking deleting_at + durable
 * session.delete operation). Detailed runtime shutdown / Drive cleanup is the
 * T10 operation handler for `session.delete`; this service exposes that as an
 * explicit extension point and never pretends cleanup completed synchronously.
 */
export interface SessionDeletionService {
  requestDelete(input: { ownerId: string; sessionId: string }): Promise<RequestDeleteResult>;
}

export class DefaultSessionDeletionService implements SessionDeletionService {
  private readonly db: Db;
  private readonly sessions: SessionService;

  constructor(options: { db: Db; sessions: SessionService }) {
    this.db = options.db;
    this.sessions = options.sessions;
  }

  async requestDelete(input: { ownerId: string; sessionId: string }): Promise<RequestDeleteResult> {
    if (!SESSION_ID_PATTERN.test(input.sessionId)) {
      throw new ApiProblemError('SESSION_NOT_FOUND');
    }
    const outcome = await withAppOwnerScope(this.db, input.ownerId, async (tx) => {
      const session = await lockSessionForUpdate(tx, input.ownerId, input.sessionId);
      let updated: ManagedSessionRow = session;
      let outbox: OutboxEventRow | null;
      let replayed = session.deletingAt !== null;
      if (session.deletingAt === null) {
        const now = new Date();
        const rows = await tx
          .update(managedSessions)
          .set({
            deletingAt: now,
            historyGeneration: null,
            historyExpiresAt: null,
            nextProbeAt: now,
            version: sql`${managedSessions.version} + 1`,
            updatedAt: now,
          })
          .where(
            and(
              eq(managedSessions.id, session.id),
              eq(managedSessions.ownerId, input.ownerId),
              sql`${managedSessions.deletingAt} is null`,
            ),
          )
          .returning();
        const row = rows[0];
        if (!row) {
          throw new ApiProblemError('SESSION_NOT_FOUND');
        }
        await tx.delete(messageCache).where(eq(messageCache.sessionId, session.id));
        updated = row;
        replayed = false;
      }

      const existingOperations = await tx
        .select()
        .from(operations)
        .where(
          and(
            eq(operations.ownerId, input.ownerId),
            eq(operations.sessionId, session.id),
            eq(operations.type, 'session.delete'),
          ),
        )
        .orderBy(desc(operations.createdAt))
        .limit(1);
      const operation = existingOperations[0] ?? null;
      if (!operation || operation.state === 'failed' || operation.state === 'cancelled') {
        const enqueued = await enqueueOperationInTransaction(tx, {
          ownerId: input.ownerId,
          type: 'session.delete',
          sessionId: session.id,
          runtimeGeneration: null,
          maxAttempts: 5,
        });
        outbox = enqueued.outbox;
      } else if (!replayed) {
        const outboxRows = await tx
          .select()
          .from(outboxEvents)
          .where(eq(outboxEvents.operationId, operation.id));
        outbox = outboxRows[0] ?? null;
      } else {
        const outboxRows = await tx
          .select()
          .from(outboxEvents)
          .where(
            and(
              eq(outboxEvents.operationId, operation.id),
              sql`${outboxEvents.publishedAt} is null`,
            ),
          );
        outbox = outboxRows[0] ?? null;
      }
      return { session: updated, outbox, replayed };
    });

    const session = await this.sessions.get(input.ownerId, input.sessionId);
    return {
      session,
      outbox: outcome.outbox,
      replayed: outcome.replayed,
    };
  }
}
