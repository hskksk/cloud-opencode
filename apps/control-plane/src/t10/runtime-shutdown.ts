import { and, desc, eq, sql } from 'drizzle-orm';
import type { RuntimeStateCheck, SessionId } from '@cloud-opencode/contracts';
import {
  lockRuntimeForUpdate,
  lockSessionForUpdate,
  managedSessions,
  operations,
  runtimes,
  turns,
  volumes,
  withAppOwnerScope,
  type Db,
  type DbTransaction,
  type ManagedSessionRow,
  type RuntimeRow,
  type SessionDetail,
  type VolumeRow,
} from '@cloud-opencode/db';
import {
  isProviderError,
  type RuntimeProvider,
  type RuntimeRef,
  type VolumeProvider,
  type VolumeRef,
} from '@cloud-opencode/runtime-provider';
import type { ControlPlaneConfig } from '../config.js';
import { ApiProblemError } from '../errors.js';
import { buildRuntimeRef, buildVolumeRef } from '../services/runtime-bootstrap.js';
import { toRuntimeDto } from '../services/session-dto.js';
import { sandboxNameForSession } from '../services/runtime-service.js';
import { errorCode, type Logger } from '../util/errors.js';
import { withOperationLease } from '../workers/lease.js';
import { RuntimeAgentHttpClient } from './runtime-agent-client.js';

export interface LeaseScope {
  readonly ownerId: string;
  readonly workerId: string;
  readonly operationId: string;
}

export interface RuntimeShutdownOptions {
  readonly db: Db;
  readonly config: ControlPlaneConfig;
  readonly runtimes: RuntimeProvider;
  readonly volumes: VolumeProvider;
  readonly fetch?: typeof globalThis.fetch;
  readonly logger?: Logger;
}

export type RuntimeResourceDeleteResult =
  { readonly status: 'deleted' } | { readonly status: 'pending'; readonly code: string };

export type RuntimeStopResult =
  | { readonly status: 'stopped'; readonly runtime: RuntimeRow }
  | { readonly status: 'already_stopped'; readonly runtime: RuntimeRow };

export class RuntimeShutdownService {
  private readonly db: Db;
  private readonly config: ControlPlaneConfig;
  private readonly runtimes: RuntimeProvider;
  private readonly volumes: VolumeProvider;
  private readonly logger: Logger;
  readonly client: RuntimeAgentHttpClient;

  constructor(options: RuntimeShutdownOptions) {
    this.db = options.db;
    this.config = options.config;
    this.runtimes = options.runtimes;
    this.volumes = options.volumes;
    this.logger = options.logger ?? {};
    this.client = new RuntimeAgentHttpClient({
      config: options.config,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
  }

  refFor(sessionId: string, runtime: RuntimeRow, volume: VolumeRow): RuntimeRef {
    return buildRuntimeRef(sessionId, runtime, volume, this.config);
  }

  volumeRefFor(sessionId: string, volume: VolumeRow): VolumeRef {
    return buildVolumeRef(sessionId, volume);
  }

  async prepareShutdown(
    runtime: RuntimeRow,
    operationId?: string | null,
  ): Promise<{ ok: boolean; code?: string }> {
    if (!runtime.agentEndpoint) {
      return { ok: false, code: 'AGENT_ENDPOINT_UNAVAILABLE' };
    }
    try {
      await this.client.prepareShutdown(runtime, operationId);
      return { ok: true };
    } catch (error) {
      const code =
        typeof error === 'object' &&
        error !== null &&
        typeof (error as { code?: unknown }).code === 'string'
          ? (error as { code: string }).code
          : errorCode(error);
      this.logger.warn?.('runtime_shutdown_prepare_failed', {
        runtimeId: runtime.id,
        sessionId: runtime.sessionId,
        operationId: operationId ?? null,
        code,
      });
      return { ok: false, code };
    }
  }

  async finalizeShutdown(
    runtime: RuntimeRow,
    operationId?: string | null,
  ): Promise<{ ok: boolean; code?: string }> {
    if (!runtime.agentEndpoint) {
      return { ok: false, code: 'AGENT_ENDPOINT_UNAVAILABLE' };
    }
    try {
      await this.client.finalizeShutdown(runtime, operationId);
      return { ok: true };
    } catch (error) {
      const code =
        typeof error === 'object' &&
        error !== null &&
        typeof (error as { code?: unknown }).code === 'string'
          ? (error as { code: string }).code
          : errorCode(error);
      this.logger.warn?.('runtime_shutdown_finalize_failed', {
        runtimeId: runtime.id,
        sessionId: runtime.sessionId,
        operationId: operationId ?? null,
        code,
      });
      return { ok: false, code };
    }
  }

  private async runScoped<T>(
    lease: LeaseScope | undefined,
    ownerId: string,
    fn: (tx: DbTransaction) => Promise<T>,
  ): Promise<T> {
    if (lease) {
      return withOperationLease(this.db, lease, async (tx) => fn(tx));
    }
    return withAppOwnerScope(this.db, ownerId, fn);
  }

  async markRuntimeStopping(input: {
    ownerId: string;
    sessionId: string;
    runtimeId: string;
    lease?: LeaseScope;
  }): Promise<RuntimeRow | null> {
    return this.runScoped(input.lease, input.ownerId, async (tx) => {
      const sessionRows = await tx
        .select()
        .from(managedSessions)
        .where(
          and(eq(managedSessions.id, input.sessionId), eq(managedSessions.ownerId, input.ownerId)),
        )
        .for('update');
      if (!sessionRows[0]) return null;
      const runtimeRows = await tx
        .select()
        .from(runtimes)
        .where(and(eq(runtimes.id, input.runtimeId), eq(runtimes.ownerId, input.ownerId)))
        .for('update');
      const runtime = runtimeRows[0];
      if (!runtime) return null;
      if (runtime.state === 'stopped' || runtime.state === 'stopping') return runtime;
      const updated = await tx
        .update(runtimes)
        .set({ state: 'stopping', updatedAt: new Date() })
        .where(
          and(
            eq(runtimes.id, runtime.id),
            eq(runtimes.ownerId, input.ownerId),
            sql`${runtimes.state} <> 'stopped'`,
          ),
        )
        .returning();
      return updated[0] ?? runtime;
    });
  }

  async stopProviderAndFinalize(input: {
    ownerId: string;
    sessionId: string;
    runtime: RuntimeRow;
    volume: VolumeRow;
    operationId?: string | null;
    lease?: LeaseScope;
  }): Promise<RuntimeStopResult> {
    const ref = this.refFor(input.sessionId, input.runtime, input.volume);
    if (input.runtime.state !== 'stopped') {
      await this.runtimes.stop(ref);
    }
    const runtime = await this.runScoped(input.lease, input.ownerId, async (tx) => {
      const sessionRows = await tx
        .select()
        .from(managedSessions)
        .where(
          and(eq(managedSessions.id, input.sessionId), eq(managedSessions.ownerId, input.ownerId)),
        )
        .for('update');
      const session = sessionRows[0];
      if (!session) {
        return input.runtime;
      }
      const runtimeRows = await tx
        .select()
        .from(runtimes)
        .where(and(eq(runtimes.id, input.runtime.id), eq(runtimes.ownerId, input.ownerId)))
        .for('update');
      return this.recordStopped(tx, session, runtimeRows[0] ?? input.runtime);
    });
    return input.runtime.state === 'stopped'
      ? { status: 'already_stopped', runtime }
      : { status: 'stopped', runtime };
  }

  private async recordStopped(tx: DbTransaction, session: ManagedSessionRow, runtime: RuntimeRow) {
    const now = new Date();
    const stoppedRows =
      runtime.state === 'stopped'
        ? [runtime]
        : await tx
            .update(runtimes)
            .set({
              state: 'stopped',
              endedAt: now,
              idleDeadline: null,
              leaseOwner: null,
              leaseExpiresAt: null,
              updatedAt: now,
            })
            .where(and(eq(runtimes.id, runtime.id), eq(runtimes.ownerId, runtime.ownerId)))
            .returning();
    if (session.currentRuntimeId === runtime.id) {
      await tx
        .update(managedSessions)
        .set({
          currentRuntimeId: null,
          version: sql`${managedSessions.version} + 1`,
          updatedAt: now,
        })
        .where(
          and(
            eq(managedSessions.id, session.id),
            eq(managedSessions.ownerId, session.ownerId),
            eq(managedSessions.currentRuntimeId, runtime.id),
          ),
        );
    }
    return stoppedRows[0] ?? runtime;
  }

  async ensureState(ownerId: string, detail: SessionDetail): Promise<RuntimeStateCheck> {
    const { session, runtime } = detail;
    if (session.deletingAt !== null) throw new ApiProblemError('SESSION_DELETING');
    const observed = await this.runtimes.describe({
      sandboxName: runtime?.sandboxName ?? sandboxNameForSession(session.id),
      agentPort: this.config.agentPort,
    });
    const sandbox = { state: observed.state, sessionId: observed.sandboxSessionId };
    const result = (
      outcome: RuntimeStateCheck['outcome'],
      reason: RuntimeStateCheck['reason'] = null,
      row: RuntimeRow | null = runtime,
    ): RuntimeStateCheck => ({ outcome, reason, runtime: toRuntimeDto(row), sandbox });
    const inactive = !observed.exists || sandbox.state === 'stopped' || sandbox.state === 'error';
    if (!runtime) return inactive ? result('aligned') : result('blocked', 'sandbox_mismatch');
    if (runtime.state === 'starting') return result('pending', 'transition_in_progress');
    if (
      observed.exists &&
      ((observed.runtimeId !== null && observed.runtimeId !== runtime.id) ||
        (observed.runtimeGeneration !== null &&
          observed.runtimeGeneration !== runtime.generation) ||
        (sandbox.sessionId !== null &&
          runtime.sandboxSessionId !== null &&
          sandbox.sessionId !== runtime.sandboxSessionId))
    )
      return result('blocked', 'sandbox_mismatch');
    if (!inactive) {
      if (
        runtime.state === 'stopping' ||
        sandbox.state === 'stopping' ||
        sandbox.state === 'starting'
      ) {
        return result('pending', 'transition_in_progress');
      }
      return sandbox.state === 'running' &&
        sandbox.sessionId !== null &&
        sandbox.sessionId === runtime.sandboxSessionId &&
        (runtime.state === 'ready' || runtime.state === 'busy')
        ? result('aligned')
        : result('blocked', 'sandbox_mismatch');
    }

    return withAppOwnerScope(this.db, ownerId, async (tx) => {
      // Vercel was queried outside the transaction. Recheck the current Runtime
      // before recording its stop, since a new generation may have started.
      const currentSession = await lockSessionForUpdate(tx, ownerId, session.id);
      if (currentSession.deletingAt !== null) throw new ApiProblemError('SESSION_DELETING');
      if (currentSession.currentRuntimeId !== runtime.id)
        return result('pending', 'runtime_changed');
      const current = await lockRuntimeForUpdate(tx, ownerId, runtime.id);
      if (
        current === null ||
        current.state !== runtime.state ||
        current.sandboxSessionId !== runtime.sandboxSessionId
      ) {
        return result('pending', 'runtime_changed', current);
      }
      const active = await tx
        .select({ id: turns.id })
        .from(turns)
        .where(
          and(
            eq(turns.sessionId, session.id),
            eq(turns.ownerId, ownerId),
            sql`${turns.status} in ('pending', 'running', 'aborting')`,
          ),
        )
        .limit(1);
      if (currentSession.activeTurnId !== null || active.length > 0)
        return result('blocked', 'active_turn', current);
      if (current.state === 'stopping') {
        const stop = await tx
          .select({ id: operations.id })
          .from(operations)
          .where(
            and(
              eq(operations.sessionId, session.id),
              eq(operations.ownerId, ownerId),
              eq(operations.runtimeGeneration, current.generation),
              eq(operations.type, 'runtime.stop'),
              sql`${operations.state} in ('queued', 'running')`,
            ),
          )
          .limit(1);
        if (stop.length > 0) return result('pending', 'transition_in_progress', current);
      }
      const stopped = await this.recordStopped(tx, currentSession, current);
      return result('reconciled', null, stopped);
    });
  }

  async deleteRuntimeResources(input: {
    ownerId: string;
    sessionId: string;
    runtime: RuntimeRow;
    volume: VolumeRow;
    lease?: LeaseScope;
  }): Promise<RuntimeResourceDeleteResult> {
    const ref = this.refFor(input.sessionId, input.runtime, input.volume);
    try {
      await this.runtimes.delete(ref);
    } catch (error) {
      if (isProviderError(error)) throw error;
      throw error;
    }
    let confirmed: boolean;
    try {
      confirmed = await this.runtimes.confirmDeleted(ref);
    } catch (error) {
      if (isProviderError(error)) throw error;
      throw error;
    }
    if (!confirmed) {
      return { status: 'pending', code: 'RUNTIME_DELETE_PENDING' };
    }

    const volumeRef = this.volumeRefFor(input.sessionId, input.volume);
    const status = await this.volumes.describe(volumeRef);
    if (
      status.exists &&
      (status.attachedReadWrite ||
        status.currentSandboxName !== null ||
        status.currentSessionId !== null)
    ) {
      return { status: 'pending', code: 'VOLUME_IN_USE' };
    }
    if (status.exists) {
      await this.volumes.delete(volumeRef);
      const after = await this.volumes.describe(volumeRef);
      if (after.exists) {
        return { status: 'pending', code: 'VOLUME_DELETE_PENDING' };
      }
    }

    const now = new Date();
    await this.runScoped(input.lease, input.ownerId, async (tx) => {
      const sessionRows = await tx
        .select()
        .from(managedSessions)
        .where(
          and(eq(managedSessions.id, input.sessionId), eq(managedSessions.ownerId, input.ownerId)),
        )
        .for('update');
      const session = sessionRows[0];
      if (!session) return;
      await tx
        .update(runtimes)
        .set({
          state: 'stopped',
          endedAt: now,
          idleDeadline: null,
          leaseOwner: null,
          leaseExpiresAt: null,
          updatedAt: now,
        })
        .where(
          and(
            eq(runtimes.id, input.runtime.id),
            eq(runtimes.ownerId, input.ownerId),
            sql`${runtimes.state} <> 'stopped'`,
          ),
        );
      const patch: Record<string, unknown> = {
        version: sql`${managedSessions.version} + 1`,
        updatedAt: now,
      };
      if (session.currentRuntimeId === input.runtime.id) {
        patch.currentRuntimeId = null;
      }
      if (session.activeTurnId !== null) {
        const turnRows = await tx.execute(sql`
          select id
          from control.turns
          where id = ${session.activeTurnId}
            and owner_id = ${input.ownerId}
            and status in ('completed', 'failed', 'aborted')
          limit 1
        `);
        if (Array.from(turnRows).length > 0) {
          patch.activeTurnId = null;
        }
      }
      await tx
        .update(managedSessions)
        .set(patch)
        .where(
          and(eq(managedSessions.id, input.sessionId), eq(managedSessions.ownerId, input.ownerId)),
        );
      await tx
        .update(volumes)
        .set({ state: 'deleted', lastError: null, updatedAt: now })
        .where(and(eq(volumes.id, input.volume.id), eq(volumes.ownerId, input.ownerId)));
    });
    return { status: 'deleted' };
  }

  async deleteVolumeOnly(input: {
    ownerId: string;
    sessionId: string;
    volume: VolumeRow;
    lease?: LeaseScope;
  }): Promise<RuntimeResourceDeleteResult> {
    const volumeRef = this.volumeRefFor(input.sessionId, input.volume);
    const status = await this.volumes.describe(volumeRef);
    if (
      status.exists &&
      (status.attachedReadWrite ||
        status.currentSandboxName !== null ||
        status.currentSessionId !== null)
    ) {
      return { status: 'pending', code: 'VOLUME_IN_USE' };
    }
    if (status.exists) {
      await this.volumes.delete(volumeRef);
      const after = await this.volumes.describe(volumeRef);
      if (after.exists) {
        return { status: 'pending', code: 'VOLUME_DELETE_PENDING' };
      }
    }
    const now = new Date();
    await this.runScoped(input.lease, input.ownerId, async (tx) => {
      const sessionRows = await tx
        .select()
        .from(managedSessions)
        .where(
          and(eq(managedSessions.id, input.sessionId), eq(managedSessions.ownerId, input.ownerId)),
        )
        .for('update');
      const session = sessionRows[0];
      if (!session) return;
      await tx
        .update(volumes)
        .set({ state: 'deleted', lastError: null, updatedAt: now })
        .where(and(eq(volumes.id, input.volume.id), eq(volumes.ownerId, input.ownerId)));
      if (session.currentRuntimeId !== null || session.activeTurnId !== null) {
        await tx
          .update(managedSessions)
          .set({
            ...(session.currentRuntimeId !== null ? { currentRuntimeId: null } : {}),
            ...(session.activeTurnId !== null ? { activeTurnId: null } : {}),
            version: sql`${managedSessions.version} + 1`,
            updatedAt: now,
          })
          .where(
            and(
              eq(managedSessions.id, input.sessionId),
              eq(managedSessions.ownerId, input.ownerId),
            ),
          );
      }
    });
    return { status: 'deleted' };
  }

  async latestRuntimeForSession(
    ownerId: string,
    sessionId: string,
  ): Promise<{
    session: ManagedSessionRow;
    runtime: RuntimeRow | null;
    volume: VolumeRow | null;
  } | null> {
    return withAppOwnerScope(this.db, ownerId, async (tx) => {
      const sessionRows = await tx
        .select()
        .from(managedSessions)
        .where(and(eq(managedSessions.id, sessionId), eq(managedSessions.ownerId, ownerId)));
      const session = sessionRows[0];
      if (!session) return null;
      const runtimeRows = await tx
        .select()
        .from(runtimes)
        .where(and(eq(runtimes.sessionId, sessionId), eq(runtimes.ownerId, ownerId)))
        .orderBy(desc(runtimes.generation))
        .limit(1);
      const volumeRows = await tx
        .select()
        .from(volumes)
        .where(and(eq(volumes.sessionId, sessionId), eq(volumes.ownerId, ownerId)));
      return {
        session,
        runtime: runtimeRows[0] ?? null,
        volume: volumeRows[0] ?? null,
      };
    });
  }

  /**
   * Force-stop the old Runtime for CP initiated failures (timeouts, crashed
   * Sandbox/agent). Quarantine drain must already have been attempted by the
   * caller; this only stops execution and clears current_runtime_id.
   */
  async forceStopRuntime(input: {
    ownerId: string;
    sessionId: string;
    runtimeId?: string | null;
    operationId?: string | null;
  }): Promise<void> {
    const loaded = await withAppOwnerScope(this.db, input.ownerId, async (tx) => {
      const sessionRows = await tx
        .select()
        .from(managedSessions)
        .where(
          and(eq(managedSessions.id, input.sessionId), eq(managedSessions.ownerId, input.ownerId)),
        )
        .for('update');
      const session = sessionRows[0];
      if (!session) return null;
      const runtimeId = input.runtimeId ?? session.currentRuntimeId;
      const runtimeRows = runtimeId
        ? await tx
            .select()
            .from(runtimes)
            .where(and(eq(runtimes.id, runtimeId), eq(runtimes.ownerId, input.ownerId)))
            .for('update')
        : [];
      const volumeRows = await tx
        .select()
        .from(volumes)
        .where(and(eq(volumes.sessionId, input.sessionId), eq(volumes.ownerId, input.ownerId)));
      return {
        session,
        runtime: runtimeRows[0] ?? null,
        volume: volumeRows[0] ?? null,
      };
    });
    if (!loaded || !loaded.runtime || !loaded.volume) return;
    const runtime = loaded.runtime;
    if (runtime.state === 'stopped') {
      if (loaded.session.currentRuntimeId === runtime.id) {
        await withAppOwnerScope(this.db, input.ownerId, async (tx) => {
          await tx
            .update(managedSessions)
            .set({
              currentRuntimeId: null,
              version: sql`${managedSessions.version} + 1`,
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(managedSessions.id, input.sessionId),
                eq(managedSessions.ownerId, input.ownerId),
                eq(managedSessions.currentRuntimeId, runtime.id),
              ),
            );
        });
      }
      return;
    }
    await this.markRuntimeStopping({
      ownerId: input.ownerId,
      sessionId: input.sessionId,
      runtimeId: runtime.id,
    });
    await this.prepareShutdown(runtime, input.operationId ?? null);
    await this.finalizeShutdown(runtime, input.operationId ?? null);
    await this.stopProviderAndFinalize({
      ownerId: input.ownerId,
      sessionId: input.sessionId,
      runtime: { ...runtime, state: 'stopping' },
      volume: loaded.volume,
    });
  }
}

export function sessionIdAs(value: string): SessionId {
  return value as SessionId;
}
