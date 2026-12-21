import { and, eq } from 'drizzle-orm';
import {
  operations,
  withWorkerOwnerScope,
  type Db,
  type DbTransaction,
  type OperationRow,
} from '@cloud-opencode/db';
import { OperationLeaseLostError } from './handlers/types.js';

/**
 * Run a short DB-only owner-scoped transaction while fencing on the worker
 * lease. Never hold this transaction across external Provider/agent calls.
 */
export async function withOperationLease<T>(
  db: Db,
  input: { ownerId: string; workerId: string; operationId: string },
  fn: (tx: DbTransaction, operation: OperationRow) => Promise<T>,
): Promise<T> {
  return withWorkerOwnerScope(db, input.workerId, input.ownerId, async (tx) => {
    const rows = await tx
      .select()
      .from(operations)
      .where(and(eq(operations.id, input.operationId), eq(operations.ownerId, input.ownerId)))
      .for('update');
    const operation = rows[0];
    if (
      !operation ||
      operation.state !== 'running' ||
      operation.leaseOwner !== input.workerId ||
      (operation.leaseExpiresAt !== null && operation.leaseExpiresAt.getTime() <= Date.now())
    ) {
      throw new OperationLeaseLostError();
    }
    return fn(tx, operation);
  });
}
