import { and, eq, ne, sql } from 'drizzle-orm';
import { runtimes, type DbTransaction } from '@cloud-opencode/db';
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
  },
): Promise<void> {
  if (input.maxConcurrent < 0) return;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${input.ownerId}, 0))`);
  const conditions = [eq(runtimes.ownerId, input.ownerId), ne(runtimes.state, 'stopped')];
  if (input.excludeRuntimeId) {
    conditions.push(sql`${runtimes.id} <> ${input.excludeRuntimeId}`);
  }
  const rows = await tx
    .select({ id: runtimes.id })
    .from(runtimes)
    .where(and(...conditions));
  if (rows.length >= input.maxConcurrent) {
    throw new ApiProblemError('RATE_LIMITED', {
      detail: 'Owner concurrent Runtime quota exceeded',
      retryAfterSeconds: 60,
    });
  }
}
