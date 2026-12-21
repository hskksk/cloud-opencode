import { and, eq, sql } from 'drizzle-orm';
import { generateRuntimeId, type RuntimeState } from '@cloud-opencode/contracts';
import { transitionRuntime } from '@cloud-opencode/domain';
import {
  withAppOwnerScope,
  withAppPreAuthApiKey,
  withAppRuntimeAuth,
  type Db,
  type DbTransaction,
} from './client.js';
import { DbError } from './errors.js';
import { lockSessionForUpdate } from './locks.js';
import {
  apiKeys,
  managedSessions,
  runtimes,
  type ApiKeyRow,
  type ManagedSessionRow,
  type RuntimeRow,
} from './schema.js';

export async function lookupApiKeyByPrefix(db: Db, keyPrefix: string): Promise<ApiKeyRow | null> {
  return withAppPreAuthApiKey(db, keyPrefix, async (tx) => {
    const rows = await tx.select().from(apiKeys).where(eq(apiKeys.keyPrefix, keyPrefix)).limit(1);
    return rows[0] ?? null;
  });
}

export async function lookupRuntimeForAuth(db: Db, runtimeId: string): Promise<RuntimeRow | null> {
  return withAppRuntimeAuth(db, runtimeId, async (tx) => {
    const rows = await tx.select().from(runtimes).where(eq(runtimes.id, runtimeId)).limit(1);
    return rows[0] ?? null;
  });
}

export async function getRuntimeById(
  db: Db,
  ownerId: string,
  runtimeId: string,
): Promise<RuntimeRow | null> {
  return withAppOwnerScope(db, ownerId, async (tx) => {
    const rows = await tx
      .select()
      .from(runtimes)
      .where(and(eq(runtimes.id, runtimeId), eq(runtimes.ownerId, ownerId)));
    return rows[0] ?? null;
  });
}

export interface CreateRuntimeInput {
  ownerId: string;
  sessionId: string;
  provider?: string;
  generation?: number;
  sandboxName?: string | null;
  sandboxSessionId?: string | null;
  agentEndpoint?: string | null;
  opencodeVersion?: string | null;
}

export interface CreateRuntimeResult {
  runtime: RuntimeRow;
  session: ManagedSessionRow;
}

export async function createRuntimeInTransaction(
  tx: DbTransaction,
  input: CreateRuntimeInput,
): Promise<CreateRuntimeResult> {
  const session = await lockSessionForUpdate(tx, input.ownerId, input.sessionId);
  if (session.deletingAt !== null) {
    throw new DbError('SESSION_DELETING', 'Session is being deleted');
  }
  const liveRows = await tx
    .select({ id: runtimes.id })
    .from(runtimes)
    .where(
      and(
        eq(runtimes.sessionId, input.sessionId),
        eq(runtimes.ownerId, input.ownerId),
        sql`${runtimes.state} <> 'stopped'`,
      ),
    )
    .limit(1);
  if (liveRows.length > 0) {
    throw new DbError('ILLEGAL_TRANSITION', 'Session already has a live Runtime');
  }

  let generation = input.generation;
  if (generation === undefined) {
    const maxRows = await tx
      .select({ maxGeneration: sql<number>`coalesce(max(${runtimes.generation}), 0)` })
      .from(runtimes)
      .where(and(eq(runtimes.sessionId, input.sessionId), eq(runtimes.ownerId, input.ownerId)));
    generation = Number(maxRows[0]?.maxGeneration ?? 0) + 1;
  }

  const now = new Date();
  const runtimeId = generateRuntimeId(now);
  const insertedRows = await tx
    .insert(runtimes)
    .values({
      id: runtimeId,
      sessionId: input.sessionId,
      ownerId: input.ownerId,
      generation,
      provider: input.provider ?? 'vercel_sandbox',
      sandboxName: input.sandboxName ?? null,
      sandboxSessionId: input.sandboxSessionId ?? null,
      state: 'starting',
      agentEndpoint: input.agentEndpoint ?? null,
      opencodeVersion: input.opencodeVersion ?? null,
    })
    .returning();
  const runtime = insertedRows[0];
  if (!runtime) {
    throw new DbError('INTERNAL_ERROR', 'Failed to insert Runtime');
  }

  const sessionRows = await tx
    .update(managedSessions)
    .set({
      currentRuntimeId: runtimeId,
      version: sql`${managedSessions.version} + 1`,
      updatedAt: now,
    })
    .where(and(eq(managedSessions.id, input.sessionId), eq(managedSessions.ownerId, input.ownerId)))
    .returning();
  const updatedSession = sessionRows[0];
  if (!updatedSession) {
    throw new DbError('SESSION_NOT_FOUND', `Session ${input.sessionId} not found`);
  }
  return { runtime, session: updatedSession };
}

export async function createRuntime(
  db: Db,
  input: CreateRuntimeInput,
): Promise<CreateRuntimeResult> {
  return withAppOwnerScope(db, input.ownerId, (tx) => createRuntimeInTransaction(tx, input));
}

export interface MarkRuntimeReadyInput {
  ownerId: string;
  runtimeId: string;
  runtimeGeneration: number;
  opencodeVersion?: string | null;
}

export async function markRuntimeReady(db: Db, input: MarkRuntimeReadyInput): Promise<RuntimeRow> {
  return withAppOwnerScope(db, input.ownerId, async (tx) => {
    const initialRows = await tx
      .select()
      .from(runtimes)
      .where(and(eq(runtimes.id, input.runtimeId), eq(runtimes.ownerId, input.ownerId)));
    const initial = initialRows[0];
    if (!initial) {
      throw new DbError('RUNTIME_NOT_FOUND', `Runtime ${input.runtimeId} not found`);
    }
    await lockSessionForUpdate(tx, input.ownerId, initial.sessionId);
    const runtimeRows = await tx
      .select()
      .from(runtimes)
      .where(and(eq(runtimes.id, input.runtimeId), eq(runtimes.ownerId, input.ownerId)))
      .for('update');
    const runtime = runtimeRows[0];
    if (!runtime) {
      throw new DbError('RUNTIME_NOT_FOUND', `Runtime ${input.runtimeId} not found`);
    }
    if (runtime.generation !== input.runtimeGeneration) {
      throw new DbError('RUNTIME_GENERATION_MISMATCH', 'Runtime generation mismatch');
    }
    if (runtime.state === 'ready') {
      return runtime;
    }
    const transition = transitionRuntime(runtime.state as RuntimeState, { type: 'ready' });
    if (!transition.ok) {
      throw new DbError('ILLEGAL_TRANSITION', `Runtime state ${runtime.state} cannot become ready`);
    }
    const updated = await tx
      .update(runtimes)
      .set({
        state: transition.state,
        updatedAt: new Date(),
        ...(input.opencodeVersion !== undefined ? { opencodeVersion: input.opencodeVersion } : {}),
      })
      .where(and(eq(runtimes.id, input.runtimeId), eq(runtimes.ownerId, input.ownerId)))
      .returning();
    const row = updated[0];
    if (!row) {
      throw new DbError('RUNTIME_NOT_FOUND', `Runtime ${input.runtimeId} not found`);
    }
    return row;
  });
}
