import { and, desc, eq, getTableColumns, isNull, lt, or, sql } from 'drizzle-orm';
import {
  generateSessionId,
  generateVolumeId,
  type FailureReason,
  type RuntimeId,
  type RuntimeState,
  type TurnId,
  type TurnStatus,
} from '@cloud-opencode/contracts';
import {
  deriveSessionPhase,
  type OpencodeSessionState,
  type TurnDispatchState,
  type VolumeState,
} from '@cloud-opencode/domain';
import { withAppOwnerScope, type Db, type DbTransaction } from './client.js';
import { DbError } from './errors.js';
import { beginIdempotency, completeIdempotency } from './idempotency.js';
import { findEnvironment, findRegisteredRepository } from './session-presets.js';
import { lockSessionForUpdate } from './locks.js';
import { enqueueOperationInTransaction, type EnqueuedOperation } from './operations.js';
import {
  managedSessions,
  operations,
  outboxEvents,
  turnReconciliations,
  turns,
  volumes,
  runtimes,
  type IdempotencyKeyRow,
  type ManagedSessionRow,
  type RuntimeRow,
  type TurnRow,
  type VolumeRow,
} from './schema.js';

export interface SessionIdempotencyInput {
  key: string;
  method?: string;
  path: string;
  requestHash: string;
  leaseMs?: number;
  ttlMs?: number;
}

export interface CreateSessionInput {
  ownerId: string;
  title?: string | null;
  agent?: string | null;
  model?: string | null;
  environmentId?: string;
  repositoryId?: string;
  assertRepositoryAllowed?: (url: string) => void;
  source?: { url: string; ref?: string | null } | null;
  network?: { domains?: string[] | null } | null;
  volume?: {
    sizeGiB?: number | null;
    region?: string;
    provider?: string;
  } | null;
  metadata?: Record<string, string> | null;
  idempotency?: SessionIdempotencyInput | null;
  acceptedResponse?: (result: {
    sessionId: string;
    volumeId: string;
    operationId: string;
  }) => Record<string, unknown>;
}

export interface CreateSessionResult {
  session: ManagedSessionRow;
  volume: VolumeRow;
  operation: EnqueuedOperation['operation'];
  outbox: EnqueuedOperation['outbox'];
  idempotencyRecord: IdempotencyKeyRow | null;
  replayed: boolean;
}

export interface SessionDetail {
  session: ManagedSessionRow;
  volume: VolumeRow | null;
  runtime: RuntimeRow | null;
  activeTurn: TurnRow | null;
  hasIncompleteReconciliation: boolean;
  phase: ReturnType<typeof deriveSessionPhase>;
}

export interface UpdateSessionInput {
  title?: string | null;
  metadata?: Record<string, string>;
}

function parseModel(model: string | null | undefined): {
  provider: string | null;
  id: string | null;
} {
  if (!model) return { provider: null, id: null };
  const slash = model.indexOf('/');
  if (slash <= 0 || slash === model.length - 1) {
    return { provider: null, id: model };
  }
  return { provider: model.slice(0, slash), id: model.slice(slash + 1) };
}

export async function createSessionInTransaction(
  tx: DbTransaction,
  input: CreateSessionInput,
): Promise<CreateSessionResult> {
  const idempotencyParts = input.idempotency
    ? {
        ownerId: input.ownerId,
        method: input.idempotency.method ?? 'POST',
        path: input.idempotency.path,
        key: input.idempotency.key,
      }
    : null;
  let acquiredIdempotency = false;
  if (input.idempotency && idempotencyParts) {
    const acquired = await beginIdempotency(tx, {
      ...idempotencyParts,
      requestHash: input.idempotency.requestHash,
      leaseMs: input.idempotency.leaseMs,
      ttlMs: input.idempotency.ttlMs,
    });
    if (acquired.kind === 'replay') {
      const sessionId = acquired.record.resourceId;
      if (!sessionId) {
        throw new DbError('INTERNAL_ERROR', 'Stored idempotency response has no sessionId');
      }
      const sessionRows = await tx
        .select()
        .from(managedSessions)
        .where(and(eq(managedSessions.id, sessionId), eq(managedSessions.ownerId, input.ownerId)));
      const session = sessionRows[0];
      const volumeRows = session
        ? await tx
            .select()
            .from(volumes)
            .where(and(eq(volumes.sessionId, sessionId), eq(volumes.ownerId, input.ownerId)))
        : [];
      const volume = volumeRows[0];
      if (!session || !volume) {
        throw new DbError('INTERNAL_ERROR', 'Idempotent Session resource no longer exists');
      }
      const operationRows = await tx
        .select()
        .from(operations)
        .where(
          and(
            eq(operations.ownerId, input.ownerId),
            eq(operations.sessionId, sessionId),
            eq(operations.type, 'volume.provision'),
          ),
        )
        .orderBy(desc(operations.createdAt))
        .limit(1);
      const operation = operationRows[0];
      if (!operation) {
        throw new DbError('INTERNAL_ERROR', 'Idempotent Session operation no longer exists');
      }
      const outboxRows = await tx
        .select()
        .from(outboxEvents)
        .where(eq(outboxEvents.operationId, operation.id));
      const outbox = outboxRows[0];
      if (!outbox) {
        throw new DbError('INTERNAL_ERROR', 'Idempotent outbox row no longer exists');
      }
      return {
        session,
        volume,
        operation,
        outbox,
        idempotencyRecord: acquired.record,
        replayed: true,
      };
    }
    if (acquired.kind === 'in_progress') {
      throw new DbError('IDEMPOTENCY_IN_PROGRESS', 'Idempotent request is in progress', {
        retryAfterMs: acquired.retryAfterMs,
      });
    }
    acquiredIdempotency = acquired.kind === 'acquired';
  }

  const environment = input.environmentId
    ? await findEnvironment(tx, input.ownerId, input.environmentId)
    : undefined;
  if (input.environmentId && !environment) {
    throw new DbError('PRESET_NOT_FOUND', 'Environment not found');
  }
  const repository = input.repositoryId
    ? await findRegisteredRepository(tx, input.ownerId, input.repositoryId)
    : undefined;
  if (input.repositoryId && !repository) {
    throw new DbError('PRESET_NOT_FOUND', 'Registered repository not found');
  }
  if (repository) input.assertRepositoryAllowed?.(repository.url);
  const source = repository ?? input.source;

  const now = new Date();
  const sessionId = generateSessionId(now);
  const volumeId = generateVolumeId(now);
  const model = parseModel(input.model);
  const networkDomains = environment?.network.domains ?? input.network?.domains ?? [];
  const metadata = input.metadata ?? {};
  const volumeProvider = input.volume?.provider ?? 'vercel_drive';
  const region = input.volume?.region ?? 'hnd1';

  const sessionRows = await tx
    .insert(managedSessions)
    .values({
      id: sessionId,
      ownerId: input.ownerId,
      title: input.title ?? null,
      repositoryUrl: source?.url ?? null,
      repositoryRef: source?.ref ?? null,
      environmentSnapshot: environment ?? null,
      repositoryPreset: repository ? { id: repository.id, name: repository.name } : null,
      networkAllowedDomains: [...networkDomains],
      agent: input.agent ?? null,
      modelProvider: model.provider,
      modelId: model.id,
      modelVariant: null,
      metadata,
    })
    .returning();
  const session = sessionRows[0];
  if (!session) {
    throw new DbError('INTERNAL_ERROR', 'Failed to insert managed_session');
  }

  const volumeRows = await tx
    .insert(volumes)
    .values({
      id: volumeId,
      sessionId,
      ownerId: input.ownerId,
      provider: volumeProvider,
      region,
      maxSizeGib: input.volume?.sizeGiB ?? null,
      state: 'provisioning',
    })
    .returning();
  const volume = volumeRows[0];
  if (!volume) {
    throw new DbError('INTERNAL_ERROR', 'Failed to insert volume');
  }

  const enqueued = await enqueueOperationInTransaction(tx, {
    ownerId: input.ownerId,
    type: 'volume.provision',
    sessionId,
    maxAttempts: 5,
  });

  let idempotencyRecord: IdempotencyKeyRow | null = null;
  if (acquiredIdempotency && input.idempotency && idempotencyParts) {
    const responseBody = input.acceptedResponse
      ? input.acceptedResponse({
          sessionId,
          volumeId,
          operationId: enqueued.operation.id,
        })
      : { sessionId, volumeId, operationId: enqueued.operation.id };
    idempotencyRecord = await completeIdempotency(tx, {
      ...idempotencyParts,
      resourceType: 'session',
      resourceId: sessionId,
      responseStatus: 201,
      responseBody,
    });
  }

  return {
    session,
    volume,
    operation: enqueued.operation,
    outbox: enqueued.outbox,
    idempotencyRecord,
    replayed: false,
  };
}

export async function getSessionById(
  db: Db,
  ownerId: string,
  sessionId: string,
): Promise<ManagedSessionRow | null> {
  return withAppOwnerScope(db, ownerId, async (tx) => {
    const rows = await tx
      .select()
      .from(managedSessions)
      .where(and(eq(managedSessions.id, sessionId), eq(managedSessions.ownerId, ownerId)));
    return rows[0] ?? null;
  });
}

export async function requireSession(
  db: Db,
  ownerId: string,
  sessionId: string,
): Promise<ManagedSessionRow> {
  const session = await getSessionById(db, ownerId, sessionId);
  if (!session) {
    throw new DbError('SESSION_NOT_FOUND', `Session ${sessionId} not found`);
  }
  return session;
}

export async function getSessionDetail(
  db: Db,
  ownerId: string,
  sessionId: string,
): Promise<SessionDetail | null> {
  return withAppOwnerScope(db, ownerId, async (tx) => {
    const sessionRows = await tx
      .select()
      .from(managedSessions)
      .where(and(eq(managedSessions.id, sessionId), eq(managedSessions.ownerId, ownerId)));
    const session = sessionRows[0];
    if (!session) return null;

    const volumeRows = await tx
      .select()
      .from(volumes)
      .where(and(eq(volumes.sessionId, sessionId), eq(volumes.ownerId, ownerId)));
    const volume = volumeRows[0] ?? null;

    const runtimeRows = session.currentRuntimeId
      ? await tx
          .select()
          .from(runtimes)
          .where(and(eq(runtimes.id, session.currentRuntimeId), eq(runtimes.ownerId, ownerId)))
      : [];
    const runtime = runtimeRows[0] ?? null;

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

    const phase = deriveSessionPhase({
      deletingAt: session.deletingAt ? session.deletingAt.toISOString() : null,
      volumeState: volume ? (volume.state as VolumeState) : null,
      opencodeSessionState: session.opencodeSessionState as OpencodeSessionState,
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

    return {
      session,
      volume,
      runtime,
      activeTurn,
      hasIncompleteReconciliation,
      phase,
    };
  });
}

export interface ListSessionsOptions {
  limit?: number;
  beforeCreatedAt?: Date | string | null;
  beforeId?: string | null;
  q?: string;
}

export async function listSessions(db: Db, ownerId: string, options: ListSessionsOptions = {}) {
  const limit = Math.min(Math.max(1, options.limit ?? 50), 200);
  return withAppOwnerScope(db, ownerId, async (tx) => {
    const conditions = [eq(managedSessions.ownerId, ownerId)];
    if (options.beforeCreatedAt && options.beforeId) {
      const before =
        typeof options.beforeCreatedAt === 'string'
          ? options.beforeCreatedAt
          : options.beforeCreatedAt.toISOString();
      const cursorCondition = or(
        sql`${managedSessions.createdAt} < ${before}::timestamptz`,
        and(
          sql`${managedSessions.createdAt} = ${before}::timestamptz`,
          lt(managedSessions.id, options.beforeId),
        ),
      );
      if (cursorCondition) conditions.push(cursorCondition);
    }
    if (options.q) {
      const fields = sql`lower(normalize(concat_ws(' ',
        coalesce(nullif(btrim(${managedSessions.title}), ''), left(${managedSessions.id}, 12)),
        ${managedSessions.repositoryUrl}, ${managedSessions.repositoryRef}), NFKC))`;
      for (const term of options.q.split(' ')) conditions.push(sql`strpos(${fields}, ${term}) > 0`);
    }
    return tx
      .select({
        ...getTableColumns(managedSessions),
        cursorCreatedAt: sql<string>`to_char(${managedSessions.createdAt} at time zone 'UTC',
          'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
      })
      .from(managedSessions)
      .where(and(...conditions))
      .orderBy(desc(managedSessions.createdAt), desc(managedSessions.id))
      .limit(limit);
  });
}

export async function updateSession(
  db: Db,
  ownerId: string,
  sessionId: string,
  patch: UpdateSessionInput,
): Promise<ManagedSessionRow> {
  return withAppOwnerScope(db, ownerId, async (tx) => {
    const session = await lockSessionForUpdate(tx, ownerId, sessionId);
    if (session.deletingAt !== null) {
      throw new DbError('SESSION_DELETING', 'Session is being deleted');
    }
    const rows = await tx
      .update(managedSessions)
      .set({
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.metadata !== undefined ? { metadata: patch.metadata } : {}),
        version: sql`${managedSessions.version} + 1`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(managedSessions.id, sessionId),
          eq(managedSessions.ownerId, ownerId),
          isNull(managedSessions.deletingAt),
        ),
      )
      .returning();
    const updated = rows[0];
    if (!updated) {
      throw new DbError('SESSION_DELETING', 'Session is being deleted');
    }
    return updated;
  });
}

/**
 * Linearization point for DELETE: lock the Session row and mark deleting_at.
 * Keeps current_runtime_id / generation intact so the current agent can still
 * receive abort / drain / shutdown callbacks.
 */
export async function beginSessionDelete(
  db: Db,
  ownerId: string,
  sessionId: string,
): Promise<ManagedSessionRow> {
  return withAppOwnerScope(db, ownerId, async (tx) => {
    const session = await lockSessionForUpdate(tx, ownerId, sessionId);
    if (session.deletingAt !== null) {
      return session;
    }
    const rows = await tx
      .update(managedSessions)
      .set({
        deletingAt: new Date(),
        version: sql`${managedSessions.version} + 1`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(managedSessions.id, sessionId),
          eq(managedSessions.ownerId, ownerId),
          isNull(managedSessions.deletingAt),
        ),
      )
      .returning();
    const updated = rows[0];
    if (!updated) {
      throw new DbError('SESSION_NOT_FOUND', `Session ${sessionId} not found`);
    }
    return updated;
  });
}

export class SessionRepository {
  constructor(private readonly db: Db) {}

  create(input: CreateSessionInput): Promise<CreateSessionResult> {
    return withAppOwnerScope(this.db, input.ownerId, (tx) => createSessionInTransaction(tx, input));
  }

  get(ownerId: string, sessionId: string): Promise<ManagedSessionRow | null> {
    return getSessionById(this.db, ownerId, sessionId);
  }

  require(ownerId: string, sessionId: string): Promise<ManagedSessionRow> {
    return requireSession(this.db, ownerId, sessionId);
  }

  detail(ownerId: string, sessionId: string): Promise<SessionDetail | null> {
    return getSessionDetail(this.db, ownerId, sessionId);
  }

  list(ownerId: string, options: ListSessionsOptions = {}) {
    return listSessions(this.db, ownerId, options);
  }

  update(
    ownerId: string,
    sessionId: string,
    patch: UpdateSessionInput,
  ): Promise<ManagedSessionRow> {
    return updateSession(this.db, ownerId, sessionId, patch);
  }

  beginDelete(ownerId: string, sessionId: string): Promise<ManagedSessionRow> {
    return beginSessionDelete(this.db, ownerId, sessionId);
  }
}
