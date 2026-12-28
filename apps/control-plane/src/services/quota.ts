import { and, eq, isNotNull, ne, sql } from 'drizzle-orm';
import { managedSessions, runtimes, type DbTransaction } from '@cloud-opencode/db';
import { ApiProblemError } from '../errors.js';

/**
 * Enforce the owner-level concurrent Runtime quota inside an owner-scoped DB
 * transaction. A transaction-scoped advisory lock on the owner id serializes
 * starts across sessions of the same owner. Callers pass ownerId derived from
 * authentication, never from a request body.
 */
export async function assertOwnerRuntimeQuotaInTransaction(
  tx: DbTransaction,
  input: {
    ownerId: string;
    maxConcurrent: number;
    excludeRuntimeId?: string | null;
    sandboxMode?: 'legacy' | 'scoped';
  },
): Promise<void> {
  if (input.maxConcurrent < 0) return;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${input.ownerId}, 0))`);
  const reserved =
    input.sandboxMode === 'scoped'
      ? await tx
          .select({ id: managedSessions.id })
          .from(managedSessions)
          .where(
            and(
              eq(managedSessions.ownerId, input.ownerId),
              isNotNull(managedSessions.currentRuntimeId),
              sql`${managedSessions.cleanupStep} is distinct from 'idle_delete'`,
              sql`${managedSessions.cleanupError} is distinct from 'scoped_idle_delete_unconfirmed'`,
            ),
          )
          .limit(input.maxConcurrent)
      : await tx
          .select({ id: runtimes.id })
          .from(runtimes)
          .where(
            and(
              eq(runtimes.ownerId, input.ownerId),
              ne(runtimes.state, 'stopped'),
              input.excludeRuntimeId ? ne(runtimes.id, input.excludeRuntimeId) : undefined,
            ),
          )
          .limit(input.maxConcurrent);
  if (reserved.length >= input.maxConcurrent) {
    throw new ApiProblemError('RATE_LIMITED', {
      detail: 'Owner concurrent Runtime quota exceeded',
      retryAfterSeconds: 60,
    });
  }
}
