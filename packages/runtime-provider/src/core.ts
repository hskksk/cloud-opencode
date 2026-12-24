import {
  RuntimeGenerationSchema,
  RuntimeIdSchema,
  type RuntimeGeneration,
  type RuntimeId,
} from '@cloud-opencode/contracts';
import {
  assertValidBootstrapConfig,
  type BootstrapExecutionOptions,
  type BootstrapOutcome,
} from './bootstrap.js';
import { systemClock, type RuntimeClock } from './clock.js';
import { isProviderError, ProviderError, readHttpStatus, wrapProviderError } from './errors.js';
import type {
  EnsureRuntimeInput,
  RuntimeHandle,
  RuntimeProvider,
  RuntimeProviderState,
  RuntimeRef,
  RuntimeStatus,
  SandboxMountInfo,
  SandboxSessionStatus,
  VolumeProvider,
  VolumeRef,
  VolumeStatus,
} from './types.js';
import { DEFAULT_RUNTIME_SNAPSHOT_EXPIRATION_MS, RUNTIME_DRIVE_MOUNT_PATH } from './types.js';

export interface BackendMount {
  drive: string;
  mode: 'read-write' | 'snapshot';
  snapshot?: string;
}

export interface BackendSnapshotSummary {
  id: string;
  status: 'created' | 'deleted' | 'failed';
}

export interface BackendCreateSandboxParams {
  name: string;
  region: string;
  mounts: Record<string, BackendMount>;
  tags: Record<string, string>;
  timeoutMs: number;
  vcpus?: number;
  allowedDomains?: readonly string[];
  ports: number[];
  persistent: boolean;
  snapshotExpirationMs: number;
  keepLastSnapshotsCount: number;
  image?: string;
  runtimeSnapshotId?: string;
}

export interface BackendSandboxHandle {
  readonly name: string;
  readonly region: string;
  readonly status: SandboxSessionStatus;
  readonly tags: Readonly<Record<string, string>> | undefined;
  readonly mounts: Readonly<Record<string, BackendMount>>;
  readonly sessionId: string | null;
  readonly startedAt: string | null;
  readonly expiresAt: string | null;
  endpoint(port: number): string | null;
  updateTags(tags: Record<string, string>): Promise<void>;
  stop(): Promise<void>;
  delete(opts: { deleteOrphanSnapshots: boolean }): Promise<void>;
  extendTimeout(ms: number): Promise<void>;
  bootstrap(options: BootstrapExecutionOptions): Promise<BootstrapOutcome>;
}

export interface RuntimeBackend {
  readonly clock?: RuntimeClock;
  /** Retrieve an existing Sandbox without resuming it. Missing returns null. */
  get(name: string): Promise<BackendSandboxHandle | null>;
  create(params: BackendCreateSandboxParams): Promise<BackendSandboxHandle>;
  /** Resume and return a handle with a newly resolved session. Lost snapshots throw SNAPSHOT_NOT_FOUND. */
  resume(name: string): Promise<BackendSandboxHandle>;
  /** List snapshots filtered by sandbox name. List errors must throw, never return []. */
  listSnapshotsBySandboxName(name: string): Promise<readonly BackendSnapshotSummary[]>;
  /** Request deletion of remaining snapshots by name (used when the Sandbox is already gone). */
  deleteSnapshotsBySandboxName(name: string): Promise<void>;
}

const TAG_MANAGED_BY = 'managedBy';
const TAG_SESSION_ID = 'sessionId';
const TAG_RUNTIME_ID = 'runtimeId';
const TAG_GENERATION = 'generation';
const MANAGED_BY_VALUE = 'cloud-opencode';

export function buildSandboxTags(ref: RuntimeRef): Record<string, string> {
  return {
    [TAG_MANAGED_BY]: MANAGED_BY_VALUE,
    [TAG_SESSION_ID]: ref.sessionId,
    [TAG_RUNTIME_ID]: ref.runtimeId,
    [TAG_GENERATION]: String(ref.generation),
  };
}

export interface ParsedSandboxTags {
  managedBy: string | null;
  sessionId: string | null;
  runtimeId: RuntimeId | null;
  generation: RuntimeGeneration | null;
}

export function parseSandboxTags(
  tags: Readonly<Record<string, string>> | undefined,
): ParsedSandboxTags {
  if (!tags) {
    return { managedBy: null, sessionId: null, runtimeId: null, generation: null };
  }
  const runtimeIdResult = tags[TAG_RUNTIME_ID]
    ? RuntimeIdSchema.safeParse(tags[TAG_RUNTIME_ID])
    : null;
  const generationValue = tags[TAG_GENERATION];
  const parsedGeneration =
    generationValue !== undefined && /^\d+$/.test(generationValue) ? Number(generationValue) : null;
  const generationResult =
    parsedGeneration === null ? null : RuntimeGenerationSchema.safeParse(parsedGeneration);
  return {
    managedBy: tags[TAG_MANAGED_BY] ?? null,
    sessionId: tags[TAG_SESSION_ID] ?? null,
    runtimeId: runtimeIdResult?.success ? runtimeIdResult.data : null,
    generation: generationResult?.success ? generationResult.data : null,
  };
}

export function normalizeProviderState(status: SandboxSessionStatus | null): RuntimeProviderState {
  switch (status) {
    case 'pending':
      return 'starting';
    case 'running':
      return 'running';
    case 'stopping':
    case 'snapshotting':
      return 'stopping';
    case 'stopped':
    case 'aborted':
      return 'stopped';
    case 'failed':
      return 'error';
    default:
      return 'missing';
  }
}

function isTerminalSessionStatus(status: SandboxSessionStatus): boolean {
  return status === 'stopped' || status === 'aborted' || status === 'failed';
}

function isActiveSessionStatus(status: SandboxSessionStatus): boolean {
  return status === 'pending' || status === 'running';
}

function assertSandboxOwnership(handle: BackendSandboxHandle, ref: RuntimeRef): ParsedSandboxTags {
  const parsed = parseSandboxTags(handle.tags);
  if (parsed.managedBy !== null && parsed.managedBy !== MANAGED_BY_VALUE) {
    throw new ProviderError('SANDBOX_UNMANAGED', 'Sandbox is managed by another provider');
  }
  if (parsed.sessionId !== null && parsed.sessionId !== ref.sessionId) {
    throw new ProviderError(
      'SANDBOX_OWNERSHIP_MISMATCH',
      'Sandbox is assigned to a different session',
    );
  }
  return parsed;
}

function assertSandboxRegion(handle: BackendSandboxHandle, ref: RuntimeRef): void {
  if (handle.region !== ref.region) {
    throw new ProviderError(
      'SANDBOX_REGION_MISMATCH',
      `Sandbox region ${handle.region} does not match expected region ${ref.region}`,
    );
  }
}

function assertReadWriteDriveMount(handle: BackendSandboxHandle, volumeName: string): void {
  const mount = handle.mounts[RUNTIME_DRIVE_MOUNT_PATH];
  if (!mount || mount.drive !== volumeName || mount.mode !== 'read-write') {
    throw new ProviderError(
      'SANDBOX_MOUNT_MISMATCH',
      `Sandbox must mount Drive ${volumeName} read-write at ${RUNTIME_DRIVE_MOUNT_PATH}`,
    );
  }
}

function mapMounts(
  mounts: Readonly<Record<string, BackendMount>>,
): Record<string, SandboxMountInfo> {
  const result: Record<string, SandboxMountInfo> = {};
  for (const [path, mount] of Object.entries(mounts)) {
    result[path] = {
      drive: mount.drive,
      mode: mount.mode,
      ...(mount.snapshot === undefined ? {} : { snapshot: mount.snapshot }),
    };
  }
  return result;
}

function isActiveForMounts(status: SandboxSessionStatus): boolean {
  return (
    status === 'pending' ||
    status === 'running' ||
    status === 'stopping' ||
    status === 'snapshotting'
  );
}

export interface RuntimeProviderCoreOptions {
  clock?: RuntimeClock;
}

/**
 * Provider-neutral lifecycle implementation shared by the Vercel adapter and the fake.
 * It never writes Control Plane DB state; it only reflects Provider observations.
 */
export class RuntimeProviderCore implements RuntimeProvider {
  protected readonly clock: RuntimeClock;

  constructor(
    protected readonly backend: RuntimeBackend,
    protected readonly volumes: VolumeProvider,
    options: RuntimeProviderCoreOptions = {},
  ) {
    this.clock = options.clock ?? backend.clock ?? systemClock;
  }

  async ensureRunning(input: EnsureRuntimeInput): Promise<RuntimeHandle> {
    const { ref, volume, bootstrap } = input;
    assertValidBootstrapConfig(ref, bootstrap);
    if (ref.sessionId !== volume.sessionId) {
      throw new ProviderError(
        'INVALID_ARGUMENT',
        'Runtime and Volume belong to different sessions',
      );
    }
    if (ref.region !== volume.region) {
      throw new ProviderError(
        'VOLUME_REGION_MISMATCH',
        'Runtime region must match the Drive region',
      );
    }
    if (!Number.isFinite(input.timeoutMs) || input.timeoutMs <= 0) {
      throw new ProviderError('INVALID_ARGUMENT', 'timeoutMs must be positive');
    }
    if (
      input.snapshotExpirationMs !== undefined &&
      (!Number.isFinite(input.snapshotExpirationMs) || input.snapshotExpirationMs < 0)
    ) {
      throw new ProviderError('INVALID_ARGUMENT', 'snapshotExpirationMs must be non-negative');
    }

    const volumeStatus = await this.verifyVolumeForEnsure(input);
    const existing = await this.backend.get(ref.sandboxName);
    if (existing === null) {
      if (volumeStatus.attachedReadWrite || volumeStatus.currentSandboxName !== null) {
        throw new ProviderError(
          'VOLUME_IN_USE',
          'Drive still has a read-write attachment while recreating the Sandbox',
        );
      }
      const created = await this.createSandboxFor(input);
      try {
        const outcome = await this.bootstrapHandle(created, input);
        return this.toHandle(input, created, {
          disposition: 'created',
          volumeKind: outcome.volumeKind,
          snapshotLossRecovered: false,
        });
      } catch (error) {
        await this.stopQuietly(created);
        throw error;
      }
    }

    assertSandboxRegion(existing, ref);
    const parsed = assertSandboxOwnership(existing, ref);

    if (parsed.generation !== null && parsed.generation > ref.generation) {
      throw new ProviderError(
        'STALE_RUNTIME_GENERATION',
        `Runtime generation ${ref.generation} is older than the Sandbox generation ${parsed.generation}`,
      );
    }
    if (
      parsed.generation === ref.generation &&
      parsed.runtimeId !== null &&
      parsed.runtimeId !== ref.runtimeId
    ) {
      throw new ProviderError(
        'RUNTIME_GENERATION_CONFLICT',
        'Sandbox already tracks a different Runtime for this generation',
      );
    }

    const status = existing.status;
    if (status === 'stopping' || status === 'snapshotting') {
      throw new ProviderError(
        'RUNTIME_STOP_NOT_CONFIRMED',
        'Sandbox is still stopping or snapshotting; wait for stop confirmation',
        { retryable: true },
      );
    }

    if (isActiveSessionStatus(status)) {
      const sameRuntime =
        parsed.generation === ref.generation && parsed.runtimeId === ref.runtimeId;
      if (!sameRuntime) {
        throw new ProviderError(
          'RUNTIME_STOP_NOT_CONFIRMED',
          'Existing Runtime generation has not been stopped and confirmed before resuming',
          { retryable: true },
        );
      }
      assertReadWriteDriveMount(existing, volume.name);
      const endpoint = existing.endpoint(ref.agentPort);
      const sessionId = existing.sessionId;
      if (endpoint === null || sessionId === null) {
        throw new ProviderError(
          'AGENT_ENDPOINT_UNAVAILABLE',
          'Running Sandbox has no agent endpoint',
        );
      }
      return this.toHandle(input, existing, {
        disposition: 'already_running',
        volumeKind: null,
        snapshotLossRecovered: false,
        endpoint,
        sessionId,
      });
    }

    if (!isTerminalSessionStatus(status)) {
      throw new ProviderError('SANDBOX_NOT_FOUND', `Unsupported Sandbox status ${status}`);
    }

    if (volumeStatus.attachedReadWrite) {
      throw new ProviderError(
        'RUNTIME_STOP_NOT_CONFIRMED',
        'Drive read-write mount is still attached; release it before resuming',
        { retryable: true },
      );
    }
    assertReadWriteDriveMount(existing, volume.name);

    let resumed: BackendSandboxHandle;
    try {
      resumed = await this.backend.resume(ref.sandboxName);
    } catch (error) {
      if (isProviderError(error) && error.code === 'SNAPSHOT_NOT_FOUND') {
        return this.recreateAfterSnapshotLoss(input, existing);
      }
      throw wrapProviderError(error, 'Failed to resume Sandbox');
    }

    if (!isActiveSessionStatus(resumed.status)) {
      throw new ProviderError(
        'RUNTIME_STOP_NOT_CONFIRMED',
        `Sandbox did not enter an active session after resume (${resumed.status})`,
        { retryable: true },
      );
    }
    try {
      await resumed.updateTags(buildSandboxTags(ref));
      const outcome = await this.bootstrapHandle(resumed, input);
      return this.toHandle(input, resumed, {
        disposition: 'resumed',
        volumeKind: outcome.volumeKind,
        snapshotLossRecovered: false,
      });
    } catch (error) {
      await this.stopQuietly(resumed);
      throw error;
    }
  }

  async describe(ref: RuntimeRef): Promise<RuntimeStatus> {
    const handle = await this.backend.get(ref.sandboxName);
    if (handle === null) {
      return {
        exists: false,
        sandboxName: ref.sandboxName,
        sandboxSessionId: null,
        sessionStatus: null,
        state: 'missing',
        endpoint: null,
        region: null,
        runtimeGeneration: null,
        runtimeId: null,
        mounts: {},
        activeReadWriteMounts: [],
        expiresAt: null,
      };
    }
    const parsed = parseSandboxTags(handle.tags);
    const mounts = mapMounts(handle.mounts);
    const activeMounts = isActiveForMounts(handle.status)
      ? Object.entries(mounts)
          .filter(([, mount]) => mount.mode === 'read-write')
          .map(([path]) => path)
      : [];
    return {
      exists: true,
      sandboxName: handle.name,
      sandboxSessionId: handle.sessionId,
      sessionStatus: handle.status,
      state: normalizeProviderState(handle.status),
      endpoint: handle.status === 'running' ? handle.endpoint(ref.agentPort) : null,
      region: handle.region,
      runtimeGeneration: parsed.generation,
      runtimeId: parsed.runtimeId,
      mounts,
      activeReadWriteMounts: activeMounts,
      expiresAt: handle.expiresAt,
    };
  }

  async extendTimeout(ref: RuntimeRef, ms: number): Promise<void> {
    if (!Number.isFinite(ms) || ms <= 0) {
      throw new ProviderError(
        'INVALID_ARGUMENT',
        'Timeout extension must be positive milliseconds',
      );
    }
    const handle = await this.backend.get(ref.sandboxName);
    if (handle === null) {
      throw new ProviderError('RUNTIME_NOT_FOUND', 'Sandbox does not exist');
    }
    assertSandboxOwnership(handle, ref);
    const parsed = parseSandboxTags(handle.tags);
    if (parsed.generation !== null && parsed.generation > ref.generation) {
      throw new ProviderError(
        'STALE_RUNTIME_GENERATION',
        `Runtime generation ${ref.generation} is older than the Sandbox generation ${parsed.generation}`,
      );
    }
    if (parsed.generation !== ref.generation) {
      throw new ProviderError(
        'RUNTIME_GENERATION_CONFLICT',
        'Timeout extension does not match the active Runtime generation',
      );
    }
    if (parsed.runtimeId !== null && parsed.runtimeId !== ref.runtimeId) {
      throw new ProviderError('RUNTIME_ID_MISMATCH', 'Runtime ID does not match the Sandbox');
    }
    const status = handle.status;
    if (status === 'stopping' || status === 'snapshotting') {
      throw new ProviderError('RUNTIME_STOPPING', 'Sandbox is stopping');
    }
    if (!isActiveSessionStatus(status)) {
      throw new ProviderError('RUNTIME_NOT_RUNNING', 'Sandbox session is not running');
    }
    await handle.extendTimeout(ms);
  }

  async stop(ref: RuntimeRef): Promise<void> {
    const handle = await this.backend.get(ref.sandboxName);
    if (handle === null) return;
    assertSandboxOwnership(handle, ref);
    const parsed = parseSandboxTags(handle.tags);
    if (parsed.generation !== null && parsed.generation > ref.generation) {
      throw new ProviderError(
        'STALE_RUNTIME_GENERATION',
        `Runtime generation ${ref.generation} is older than the Sandbox generation ${parsed.generation}`,
      );
    }
    if (
      parsed.generation === ref.generation &&
      parsed.runtimeId !== null &&
      parsed.runtimeId !== ref.runtimeId
    ) {
      throw new ProviderError('RUNTIME_ID_MISMATCH', 'Runtime ID does not match the Sandbox');
    }
    if (isTerminalSessionStatus(handle.status)) {
      return;
    }
    try {
      await handle.stop();
    } catch (error) {
      throw wrapProviderError(error, 'Failed to stop Sandbox');
    }
    const fresh = await this.backend.get(ref.sandboxName);
    if (fresh === null || isTerminalSessionStatus(fresh.status)) {
      return;
    }
    throw new ProviderError(
      'RUNTIME_STOP_NOT_CONFIRMED',
      `Sandbox ${ref.sandboxName} is still ${fresh.status} after stop`,
      { retryable: true },
    );
  }

  async delete(ref: RuntimeRef): Promise<void> {
    const handle = await this.backend.get(ref.sandboxName);
    if (handle === null) {
      try {
        await this.backend.deleteSnapshotsBySandboxName(ref.sandboxName);
      } catch (error) {
        if (isProviderError(error)) throw error;
        throw new ProviderError(
          'SNAPSHOT_LIST_FAILED',
          'Failed to request orphan snapshot deletion',
          { cause: error, retryable: true },
        );
      }
      return;
    }
    assertSandboxOwnership(handle, ref);
    const parsed = parseSandboxTags(handle.tags);
    if (parsed.generation !== null && parsed.generation > ref.generation) {
      throw new ProviderError(
        'STALE_RUNTIME_GENERATION',
        `Runtime generation ${ref.generation} is older than the Sandbox generation ${parsed.generation}`,
      );
    }
    if (
      parsed.generation === ref.generation &&
      parsed.runtimeId !== null &&
      parsed.runtimeId !== ref.runtimeId
    ) {
      throw new ProviderError('RUNTIME_ID_MISMATCH', 'Runtime ID does not match the Sandbox');
    }
    try {
      await handle.delete({ deleteOrphanSnapshots: true });
    } catch (error) {
      if (readHttpStatus(error) === 404) return;
      throw wrapProviderError(error, 'Failed to delete Sandbox');
    }
  }

  async confirmDeleted(ref: RuntimeRef): Promise<boolean> {
    const handle = await this.backend.get(ref.sandboxName);
    if (handle !== null) return false;
    let snapshots: readonly BackendSnapshotSummary[];
    try {
      snapshots = await this.backend.listSnapshotsBySandboxName(ref.sandboxName);
    } catch (error) {
      if (isProviderError(error)) throw error;
      throw new ProviderError('SNAPSHOT_LIST_FAILED', 'Failed to list Sandbox snapshots', {
        cause: error,
        retryable: true,
      });
    }
    return snapshots.every((snapshot) => snapshot.status === 'deleted');
  }

  private async verifyVolumeForEnsure(input: EnsureRuntimeInput): Promise<VolumeStatus> {
    const { ref, volume } = input;
    const status = await this.volumes.describe(volume);
    if (!status.exists) {
      throw new ProviderError('VOLUME_NOT_FOUND', `Drive ${volume.name} does not exist`);
    }
    if (status.region !== null && status.region !== volume.region) {
      throw new ProviderError(
        'VOLUME_REGION_MISMATCH',
        `Drive region ${status.region} does not match expected region ${volume.region}`,
      );
    }
    const attachedElsewhere =
      (status.attachedReadWrite || status.currentSandboxName !== null) &&
      status.currentSandboxName !== ref.sandboxName;
    if (attachedElsewhere) {
      throw new ProviderError('VOLUME_IN_USE', 'Drive has a read-write mount on another Sandbox');
    }
    return status;
  }

  private async createSandboxFor(input: EnsureRuntimeInput): Promise<BackendSandboxHandle> {
    const { ref, volume } = input;
    try {
      return await this.backend.create({
        name: ref.sandboxName,
        region: ref.region,
        mounts: {
          [RUNTIME_DRIVE_MOUNT_PATH]: { drive: volume.name, mode: 'read-write' },
        },
        tags: buildSandboxTags(ref),
        timeoutMs: input.timeoutMs,
        ...(input.vcpus === undefined ? {} : { vcpus: input.vcpus }),
        ...(input.allowedDomains === undefined ? {} : { allowedDomains: input.allowedDomains }),
        ports: [ref.agentPort],
        persistent: true,
        snapshotExpirationMs: input.snapshotExpirationMs ?? DEFAULT_RUNTIME_SNAPSHOT_EXPIRATION_MS,
        keepLastSnapshotsCount: 1,
        ...(input.image === undefined ? {} : { image: input.image }),
        ...(input.runtimeSnapshotId === undefined
          ? {}
          : { runtimeSnapshotId: input.runtimeSnapshotId }),
      });
    } catch (error) {
      throw wrapProviderError(error, 'Failed to create Sandbox');
    }
  }

  private async recreateAfterSnapshotLoss(
    input: EnsureRuntimeInput,
    staleHandle: BackendSandboxHandle,
  ): Promise<RuntimeHandle> {
    try {
      await staleHandle.delete({ deleteOrphanSnapshots: true });
    } catch (error) {
      if (readHttpStatus(error) !== 404) {
        throw wrapProviderError(error, 'Failed to remove Sandbox with a lost snapshot');
      }
    }
    const volumeStatus = await this.verifyVolumeForEnsure(input);
    if (volumeStatus.attachedReadWrite || volumeStatus.currentSandboxName !== null) {
      throw new ProviderError(
        'RUNTIME_STOP_NOT_CONFIRMED',
        'Drive is still mounted read-write after deleting the stale Sandbox',
        { retryable: true },
      );
    }
    const recreated = await this.createSandboxFor(input);
    try {
      const outcome = await this.bootstrapHandle(recreated, input);
      return this.toHandle(input, recreated, {
        disposition: 'recreated',
        volumeKind: outcome.volumeKind,
        snapshotLossRecovered: true,
      });
    } catch (error) {
      await this.stopQuietly(recreated);
      throw error;
    }
  }

  private bootstrapHandle(
    handle: BackendSandboxHandle,
    input: EnsureRuntimeInput,
  ): Promise<BootstrapOutcome> {
    const { ref, bootstrap } = input;
    return handle.bootstrap({
      ref,
      bootstrap,
      ...(input.source === undefined ? {} : { source: input.source }),
      ...(input.expectedOpencodeSessionId === undefined
        ? {}
        : { expectedOpencodeSessionId: input.expectedOpencodeSessionId }),
      clock: this.clock,
      resolveEndpoint: () => handle.endpoint(ref.agentPort),
    });
  }

  private async stopQuietly(handle: BackendSandboxHandle): Promise<void> {
    try {
      await handle.stop();
    } catch {
      // Preserve the original bootstrap error. A retry will require stop confirmation.
    }
  }

  private toHandle(
    input: EnsureRuntimeInput,
    handle: BackendSandboxHandle,
    details: {
      disposition: RuntimeHandle['disposition'];
      volumeKind: RuntimeHandle['volumeKind'];
      snapshotLossRecovered: boolean;
      endpoint?: string;
      sessionId?: string;
    },
  ): RuntimeHandle {
    const endpoint = details.endpoint ?? handle.endpoint(input.ref.agentPort);
    const sessionId = details.sessionId ?? handle.sessionId;
    if (endpoint === null || sessionId === null) {
      throw new ProviderError(
        'AGENT_ENDPOINT_UNAVAILABLE',
        'Sandbox has no active session endpoint',
      );
    }
    return {
      sessionId: input.ref.sessionId,
      runtimeId: input.ref.runtimeId,
      generation: input.ref.generation,
      sandboxName: input.ref.sandboxName,
      sandboxSessionId: sessionId,
      endpoint,
      region: handle.region,
      startedAt: handle.startedAt ?? this.clock.now().toISOString(),
      disposition: details.disposition,
      volumeKind: details.volumeKind,
      snapshotLossRecovered: details.snapshotLossRecovered,
    };
  }
}

export function volumeRefMatchesRuntime(volume: VolumeRef, ref: RuntimeRef): boolean {
  return volume.sessionId === ref.sessionId && volume.region === ref.region;
}
