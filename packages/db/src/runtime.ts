import { and, eq, isNull, sql } from 'drizzle-orm';
import { generateRuntimeId, scopedSandboxName, type RuntimeState } from '@cloud-opencode/contracts';
import { transitionRuntime } from '@cloud-opencode/domain';
import {
  withAppOwnerScope,
  withAppPreAuthApiKey,
  withAppRuntimeAuth,
  type Db,
  type DbTransaction,
} from './client.js';
import { DbError } from './errors.js';
import { lockRuntimeForUpdate, lockSessionForUpdate, lockTurnForUpdate } from './locks.js';
import {
  apiKeys,
  managedSessions,
  runtimes,
  turns,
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
      nextGeneration: Math.max(session.nextGeneration, generation + 1),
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

interface ScopedTurnTarget {
  ownerId: string;
  sessionId: string;
  turnId: string;
}

interface ScopedRuntimeTarget extends ScopedTurnTarget {
  runtimeId: string;
  generation: number;
}

export async function reserveTurnRuntime(
  tx: DbTransaction,
  target: ScopedTurnTarget,
  assertQuota: (tx: DbTransaction, ownerId: string) => Promise<void>,
): Promise<CreateRuntimeResult | null> {
  const session = await lockSessionForUpdate(tx, target.ownerId, target.sessionId);
  if (
    session.deletingAt !== null ||
    session.activeTurnId !== target.turnId ||
    session.cleanupStep !== null
  )
    return null;

  const runtime = session.currentRuntimeId
    ? await lockRuntimeForUpdate(tx, target.ownerId, session.currentRuntimeId)
    : null;
  const turn = await lockTurnForUpdate(tx, target.ownerId, target.turnId);
  if (
    turn.sessionId !== session.id ||
    turn.executionMode !== 'scoped' ||
    turn.status !== 'pending' ||
    turn.dispatchState !== 'queued'
  )
    return null;
  if (runtime || session.currentRuntimeId !== null) {
    return runtime && turn.runtimeId === runtime.id && turn.runtimeGeneration === runtime.generation
      ? { runtime, session }
      : null;
  }
  if (turn.runtimeId !== null || turn.runtimeGeneration !== null || turn.deadlineAt === null) {
    return null;
  }

  await assertQuota(tx, target.ownerId);
  const [eligible] = await tx
    .select({ id: turns.id })
    .from(turns)
    .where(and(eq(turns.id, turn.id), sql`${turns.deadlineAt} > clock_timestamp()`));
  if (!eligible) return null;

  const generation = session.nextGeneration;
  const runtimeId = generateRuntimeId();
  const [reserved] = await tx
    .insert(runtimes)
    .values({
      id: runtimeId,
      ownerId: target.ownerId,
      sessionId: session.id,
      generation,
      provider: 'vercel_sandbox',
      sandboxName: scopedSandboxName(session.id),
      state: 'stopped',
    })
    .returning();

  await tx
    .update(turns)
    .set({ runtimeId, runtimeGeneration: generation, updatedAt: sql`clock_timestamp()` })
    .where(eq(turns.id, turn.id));
  const [updatedSession] = await tx
    .update(managedSessions)
    .set({
      currentRuntimeId: runtimeId,
      nextGeneration: generation + 1,
      version: session.version + 1,
      updatedAt: sql`clock_timestamp()`,
    })
    .where(eq(managedSessions.id, session.id))
    .returning();
  if (!reserved || !updatedSession)
    throw new DbError('INTERNAL_ERROR', 'Failed to reserve Runtime');
  return { runtime: reserved, session: updatedSession };
}

async function claimScopedRuntimeRequest(
  tx: DbTransaction,
  target: ScopedRuntimeTarget,
  step: 'create' | 'bootstrap',
  resumeFromSandboxSessionId: string | null = null,
): Promise<boolean> {
  const session = await lockSessionForUpdate(tx, target.ownerId, target.sessionId);
  if (
    session.deletingAt !== null ||
    session.activeTurnId !== target.turnId ||
    session.currentRuntimeId !== target.runtimeId ||
    session.cleanupStep !== null
  )
    return false;
  const runtime = await lockRuntimeForUpdate(tx, target.ownerId, target.runtimeId);
  if (
    runtime?.generation !== target.generation ||
    (step === 'create') !== (runtime.sandboxSessionId === null)
  )
    return false;
  const requestedAt = step === 'create' ? turns.createRequestedAt : turns.bootstrapRequestedAt;
  const [claimed] = await tx
    .update(turns)
    .set({
      ...(step === 'create'
        ? { createRequestedAt: sql`clock_timestamp()`, resumeFromSandboxSessionId }
        : { bootstrapRequestedAt: sql`clock_timestamp()` }),
      updatedAt: sql`clock_timestamp()`,
    })
    .where(
      and(
        eq(turns.id, target.turnId),
        eq(turns.ownerId, target.ownerId),
        eq(turns.sessionId, target.sessionId),
        eq(turns.runtimeId, target.runtimeId),
        eq(turns.runtimeGeneration, target.generation),
        eq(turns.executionMode, 'scoped'),
        eq(turns.status, 'pending'),
        eq(turns.dispatchState, 'queued'),
        isNull(requestedAt),
        step === 'bootstrap' ? sql`${turns.createRequestedAt} is not null` : undefined,
        sql`${turns.deadlineAt} > clock_timestamp()`,
      ),
    )
    .returning({ id: turns.id });
  return claimed !== undefined;
}

export function claimCreate(
  tx: DbTransaction,
  target: ScopedRuntimeTarget,
  resumeFromSandboxSessionId: string | null = null,
): Promise<boolean> {
  return claimScopedRuntimeRequest(tx, target, 'create', resumeFromSandboxSessionId);
}

export function claimBootstrap(tx: DbTransaction, target: ScopedRuntimeTarget): Promise<boolean> {
  return claimScopedRuntimeRequest(tx, target, 'bootstrap');
}

/** A named DELETE must never be resent after an ambiguous result. */
export async function claimScopedSandboxDeletion(
  tx: DbTransaction,
  target: {
    ownerId: string;
    sessionId: string;
    sessionVersion: number;
    runtimeId: string;
    sandboxSessionId: string;
  },
): Promise<boolean> {
  const session = await lockSessionForUpdate(tx, target.ownerId, target.sessionId);
  if (session.version !== target.sessionVersion) return false;
  const [claimed] = await tx
    .update(runtimes)
    .set({ sandboxDeleteRequestedAt: sql`clock_timestamp()` })
    .where(
      and(
        eq(runtimes.id, target.runtimeId),
        eq(runtimes.sessionId, target.sessionId),
        eq(runtimes.sandboxSessionId, target.sandboxSessionId),
        isNull(runtimes.sandboxDeleteRequestedAt),
      ),
    )
    .returning({ id: runtimes.id });
  return claimed !== undefined;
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
