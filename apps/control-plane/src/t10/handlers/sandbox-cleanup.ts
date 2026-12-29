import { scopedSandboxName } from '@cloud-opencode/contracts';
import { and, eq, sql } from 'drizzle-orm';
import {
  lockSessionForUpdate,
  claimScopedSandboxDeletion,
  lockRuntimeForUpdate,
  managedSessions,
  runtimes,
  volumes,
} from '@cloud-opencode/db';
import {
  classifyDriveAttachment,
  isProviderError,
  type RuntimeProvider,
  type VolumeProvider,
} from '@cloud-opencode/runtime-provider';
import type { ControlPlaneConfig } from '../../config.js';
import { buildScopedRuntimeInput } from '../../services/runtime-bootstrap.js';
import type {
  OperationHandler,
  OperationHandlerContext,
  OperationHandlerOutcome,
} from '../../workers/handlers/types.js';
import { withOperationLease } from '../../workers/lease.js';

export class SandboxCleanupHandler implements OperationHandler {
  readonly types = ['sandbox.cleanup'] as const;

  constructor(
    private readonly options: {
      config: ControlPlaneConfig;
      runtimes: RuntimeProvider;
      volumes: VolumeProvider;
    },
  ) {}

  async execute({
    db,
    operation,
    workerId,
  }: OperationHandlerContext): Promise<OperationHandlerOutcome> {
    const { ownerId, sessionId, runtimeGeneration } = operation;
    if (!sessionId || runtimeGeneration === null)
      return { status: 'failed', error: 'missing_orphan_target' };
    const lease = { ownerId, workerId, operationId: operation.id };
    const snapshot = await withOperationLease(db, lease, async (tx) => {
      const session = await lockSessionForUpdate(tx, ownerId, sessionId);
      if (
        session.activeTurnId !== null ||
        !session.currentRuntimeId ||
        !session.cleanupStep ||
        session.cleanupStep === 'blocked'
      )
        return null;
      const runtime = await lockRuntimeForUpdate(tx, ownerId, session.currentRuntimeId);
      if (runtime?.generation !== runtimeGeneration) return null;
      const [volume] = await tx
        .select()
        .from(volumes)
        .where(and(eq(volumes.sessionId, sessionId), eq(volumes.ownerId, ownerId)));
      return volume ? { session, runtime, volume } : null;
    });
    if (!snapshot) return { status: 'succeeded' };
    const { runtime, session } = snapshot;
    if (!runtime.sandboxSessionId)
      return { status: 'needs_attention', error: 'orphan_identity_unconfirmed' };
    const { ref: reserved, volume: drive } = buildScopedRuntimeInput({
      ...snapshot,
      config: this.options.config,
    });
    const ref = {
      ...reserved,
      ownership: { sandboxSessionId: runtime.sandboxSessionId, driveName: drive.name },
    };
    const wait = { status: 'wait', delayMs: this.options.config.workerRetryDelayMs } as const;
    const reusable = ref.sandboxName === scopedSandboxName(session.id);
    const deleteShared = () =>
      this.options.runtimes.deleteScoped(ref, {
        claim: () =>
          withOperationLease(db, lease, (tx) =>
            claimScopedSandboxDeletion(tx, {
              ownerId,
              sessionId,
              sessionVersion: session.version,
              runtimeId: runtime.id,
              sandboxSessionId: ref.ownership.sandboxSessionId,
            }),
          ),
      });
    const live = await this.options.runtimes.describe(ref);
    try {
      if (live.exists && !['stopped', 'failed', 'aborted'].includes(live.sessionStatus ?? '')) {
        if (session.cleanupStep === 'idle_delete')
          return { status: 'needs_attention', error: 'idle_sandbox_running' };
        if (reusable) await this.options.runtimes.stopScoped(ref);
        else await this.options.runtimes.stop(ref);
        return wait;
      }
      const attachment = classifyDriveAttachment(
        drive,
        await this.options.volumes.describe(drive),
        {
          sandboxName: ref.sandboxName,
          sandboxSessionId: runtime.sandboxSessionId,
        },
      );
      if (attachment === 'mismatch' || attachment === 'missing') {
        return { status: 'needs_attention', error: `drive_${attachment}` };
      }
      if (attachment !== 'released') return wait;
      if (live.exists) {
        if (reusable) await deleteShared();
        else await this.options.runtimes.delete(ref);
        return wait;
      }
      if (!(await this.options.runtimes.confirmDeleted(ref))) {
        if (reusable) await deleteShared();
        else await this.options.runtimes.delete(reserved);
        return wait;
      }
    } catch (error) {
      if (isProviderError(error) && error.retryable) return wait;
      throw error;
    }
    const released = await withOperationLease(db, lease, async (tx) => {
      const current = await lockSessionForUpdate(tx, ownerId, sessionId);
      if (
        current.version !== session.version ||
        current.activeTurnId !== null ||
        current.currentRuntimeId !== runtime.id
      )
        return false;
      await tx
        .update(runtimes)
        .set({ endedAt: sql`coalesce(${runtimes.endedAt}, clock_timestamp())` })
        .where(eq(runtimes.id, runtime.id));
      await tx
        .update(managedSessions)
        .set({
          currentRuntimeId: null,
          cleanupStep: null,
          cleanupSince: null,
          cleanupError: null,
          nextProbeAt: null,
          version: sql`version + 1`,
          updatedAt: sql`clock_timestamp()`,
        })
        .where(eq(managedSessions.id, sessionId));
      return true;
    });
    return released ? { status: 'succeeded' } : wait;
  }
}
