import { and, eq, isNull, sql } from 'drizzle-orm';
import type { SessionId } from '@cloud-opencode/contracts';
import { lockSessionForUpdate, managedSessions, volumes, type Db } from '@cloud-opencode/db';
import { transitionVolume, type VolumeState } from '@cloud-opencode/domain';
import { isProviderError, type VolumeProvider } from '@cloud-opencode/runtime-provider';
import type { ControlPlaneConfig } from '../../config.js';
import { driveNameForSession } from '../../services/runtime-service.js';
import { withOperationLease } from '../lease.js';
import { errorCode } from '../../util/errors.js';
import type {
  OperationHandler,
  OperationHandlerContext,
  OperationHandlerOutcome,
} from './types.js';

function provisionFailedState(state: string): VolumeState | null {
  if (state === 'provisioning') return 'error';
  if (state === 'error') return 'error';
  return null;
}

function provisionedState(state: string): VolumeState | null {
  if (state === 'provisioning') {
    const transition = transitionVolume('provisioning', { type: 'provisioned' });
    return transition.ok ? transition.state : null;
  }
  if (state === 'error') {
    const retry = transitionVolume('error', { type: 'retry_provision' });
    if (!retry.ok) return null;
    const done = transitionVolume(retry.state, { type: 'provisioned' });
    return done.ok ? done.state : null;
  }
  return null;
}

export class VolumeProvisionHandler implements OperationHandler {
  readonly types = ['volume.provision'] as const;
  private readonly config: ControlPlaneConfig;
  private readonly volumes: VolumeProvider;

  constructor(options: { db: Db; config: ControlPlaneConfig; volumes: VolumeProvider }) {
    this.config = options.config;
    this.volumes = options.volumes;
  }

  private async provisionScoped(
    context: OperationHandlerContext,
    sessionId: string,
  ): Promise<OperationHandlerOutcome> {
    const { db, workerId, operation } = context;
    const lease = { ownerId: operation.ownerId, workerId, operationId: operation.id };
    const snapshot = await withOperationLease(db, lease, async (tx) => {
      const session = await lockSessionForUpdate(tx, operation.ownerId, sessionId);
      const [volume] = await tx
        .select()
        .from(volumes)
        .where(eq(volumes.sessionId, sessionId))
        .for('update');
      if (!volume || volume.state === 'ready' || volume.state === 'deleted') return null;
      if (volume.provisionRequestedAt !== null) return { volume, create: false };
      if (session.deletingAt || volume.state === 'deleting') return null;
      const [claimed] = await tx
        .update(volumes)
        .set({
          providerRef: volume.providerRef ?? driveNameForSession(sessionId),
          provisionOperationId: operation.id,
          provisionRequestedAt: sql`clock_timestamp()`,
          updatedAt: sql`clock_timestamp()`,
        })
        .where(and(eq(volumes.id, volume.id), isNull(volumes.provisionRequestedAt)))
        .returning();
      return claimed ? { volume: claimed, create: true } : null;
    });
    if (!snapshot?.volume.providerRef) return { status: 'succeeded' };
    const { volume } = snapshot;
    const name = snapshot.volume.providerRef;
    const ref = {
      sessionId: sessionId as SessionId,
      name,
      region: volume.region,
    };
    if (snapshot.create) {
      await this.volumes.create({
        ...ref,
        ...(volume.maxSizeGib === null ? {} : { maxSizeGiB: volume.maxSizeGib }),
      });
    }
    const live = await this.volumes.describe(ref);
    if (!live.exists) return { status: 'wait', delayMs: this.config.workerRetryDelayMs };
    if (
      live.name !== ref.name ||
      live.region !== ref.region ||
      (volume.maxSizeGib !== null && live.maxSizeBytes !== volume.maxSizeGib * 1024 ** 3)
    ) {
      return { status: 'needs_attention', error: 'volume_identity_unconfirmed' };
    }
    await withOperationLease(db, lease, async (tx) => {
      const session = await lockSessionForUpdate(tx, operation.ownerId, sessionId);
      const [current] = await tx
        .select()
        .from(volumes)
        .where(eq(volumes.id, volume.id))
        .for('update');
      if (
        !current ||
        current.provisionOperationId !== volume.provisionOperationId ||
        current.providerRef !== ref.name ||
        current.state === 'deleted'
      )
        return;
      await tx
        .update(volumes)
        .set({
          provisionResult: 'created',
          state: session.deletingAt || current.state === 'deleting' ? 'deleting' : 'ready',
          lastError: null,
          updatedAt: sql`clock_timestamp()`,
        })
        .where(eq(volumes.id, volume.id));
    });
    return { status: 'succeeded' };
  }

  async execute(context: OperationHandlerContext): Promise<OperationHandlerOutcome> {
    const { operation, workerId, db } = context;
    const ownerId = operation.ownerId;
    if (!operation.sessionId) {
      return { status: 'failed', error: 'missing_session_id' };
    }
    if (this.config.sandboxMode === 'scoped')
      return this.provisionScoped(context, operation.sessionId);
    const snapshot = await withOperationLease(
      db,
      { ownerId, workerId, operationId: operation.id },
      async (tx) => {
        const sessionRows = await tx
          .select()
          .from(managedSessions)
          .where(
            and(eq(managedSessions.id, operation.sessionId!), eq(managedSessions.ownerId, ownerId)),
          );
        const volumeRows = await tx
          .select()
          .from(volumes)
          .where(and(eq(volumes.sessionId, operation.sessionId!), eq(volumes.ownerId, ownerId)));
        return { session: sessionRows[0] ?? null, volume: volumeRows[0] ?? null };
      },
    );

    if (!snapshot.session || !snapshot.volume) {
      return { status: 'failed', error: 'session_or_volume_not_found' };
    }
    if (snapshot.volume.state === 'ready') {
      return { status: 'succeeded' };
    }
    if (snapshot.volume.state === 'deleting' || snapshot.volume.state === 'deleted') {
      return { status: 'cancelled', error: 'volume_deleting' };
    }
    if (snapshot.session.deletingAt !== null) {
      return { status: 'cancelled', error: 'session_deleting' };
    }

    const driveName = snapshot.volume.providerRef ?? driveNameForSession(snapshot.session.id);
    let driveRefName = driveName;
    try {
      const created = await this.volumes.create({
        sessionId: snapshot.session.id as SessionId,
        name: driveName,
        region: snapshot.volume.region,
        ...(snapshot.volume.maxSizeGib !== null ? { maxSizeGiB: snapshot.volume.maxSizeGib } : {}),
      });
      driveRefName = created.name;
    } catch (error) {
      const errorName = isProviderError(error) ? error.code : errorCode(error);
      await withOperationLease(db, { ownerId, workerId, operationId: operation.id }, async (tx) => {
        const rows = await tx
          .select()
          .from(volumes)
          .where(and(eq(volumes.id, snapshot.volume!.id), eq(volumes.ownerId, ownerId)))
          .for('update');
        const current = rows[0];
        if (!current) return;
        const nextState = provisionFailedState(current.state);
        if (!nextState) return;
        await tx
          .update(volumes)
          .set({ state: nextState, lastError: errorName, updatedAt: new Date() })
          .where(and(eq(volumes.id, current.id), eq(volumes.ownerId, ownerId)));
      });
      if (isProviderError(error) && !error.retryable) {
        return { status: 'failed', error: errorName };
      }
      return {
        status: 'retry',
        delayMs: this.config.workerRetryDelayMs,
        error: errorName,
      };
    }

    const finalized = await withOperationLease(
      db,
      { ownerId, workerId, operationId: operation.id },
      async (tx) => {
        const rows = await tx
          .select()
          .from(volumes)
          .where(and(eq(volumes.id, snapshot.volume!.id), eq(volumes.ownerId, ownerId)))
          .for('update');
        const current = rows[0];
        if (!current) return 'missing' as const;
        if (current.state === 'deleting' || current.state === 'deleted') {
          return 'cancelled' as const;
        }
        const nextState = provisionedState(current.state) ?? 'ready';
        await tx
          .update(volumes)
          .set({
            state: nextState,
            providerRef: driveRefName,
            lastError: null,
            updatedAt: new Date(),
          })
          .where(and(eq(volumes.id, current.id), eq(volumes.ownerId, ownerId)));
        return 'ready' as const;
      },
    );
    if (finalized === 'missing') return { status: 'failed', error: 'volume_not_found' };
    if (finalized === 'cancelled') return { status: 'cancelled', error: 'volume_deleting' };
    context.logger?.info?.('volume_provisioned', {
      sessionId: snapshot.session.id,
      volumeId: snapshot.volume.id,
      operationId: operation.id,
    });
    return { status: 'succeeded' };
  }
}
