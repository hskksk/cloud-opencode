import { and, eq, isNull, sql } from 'drizzle-orm';
import type { SessionId } from '@cloud-opencode/contracts';
import { lockSessionForUpdate, volumes, type Db } from '@cloud-opencode/db';
import { type VolumeProvider } from '@cloud-opencode/runtime-provider';
import type { ControlPlaneConfig } from '../../config.js';
import { driveNameForSession } from '../../services/runtime-service.js';
import { withOperationLease } from '../lease.js';
import type {
  OperationHandler,
  OperationHandlerContext,
  OperationHandlerOutcome,
} from './types.js';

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
    const { sessionId } = context.operation;
    if (!sessionId) return { status: 'failed', error: 'missing_session_id' };
    return this.provisionScoped(context, sessionId);
  }
}
