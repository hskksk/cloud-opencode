import {
  RuntimeGenerationSchema,
  RuntimeIdSchema,
  scopedSandboxName,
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
  BootstrapExistingInput,
  ConfirmedRuntimeRef,
  CreateSandboxInput,
  EnsureRuntimeInput,
  RuntimeHandle,
  RuntimeProvider,
  RuntimeProviderState,
  RuntimeRef,
  RuntimeStatus,
  SandboxMountInfo,
  SandboxSnapshot,
  SandboxSessionStatus,
  VolumeProvider,
  VolumeRef,
  VolumeStatus,
} from './types.js';
import { RUNTIME_DRIVE_MOUNT_PATH } from './types.js';

export interface BackendMount {
  drive: string;
  mode: 'read-write' | 'snapshot';
  snapshot?: string;
}

export type BackendSnapshotSummary = Pick<SandboxSnapshot, 'id' | 'status'>;

export interface BackendCreateSandboxParams {
  name: string;
  region: string;
  mounts: Record<string, BackendMount>;
  tags: Record<string, string>;
  timeoutMs: number;
  ports: number[];
  persistent?: boolean;
  allowedDomains?: readonly string[];
  githubAllowedRepositories?: readonly string[];
  image?: string;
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
  readonly stopReason?: string | null;
  readonly currentSnapshotId?: string | null;
  readonly previousSessionId?: string | null;
  stopPreservingSnapshot(): Promise<SandboxSnapshot | null>;
  updateTags(tags: Record<string, string>): Promise<void>;
  endpoint(port: number): string | null;
  stop(): Promise<void>;
  delete(opts: { deleteOrphanSnapshots: boolean; signal?: AbortSignal }): Promise<void>;
  extendTimeout(ms: number): Promise<void>;
  bootstrap(options: BootstrapExecutionOptions): Promise<BootstrapOutcome>;
  probeReady(port: number, runtimeToken: string): Promise<boolean>;
}

export interface RuntimeBackend {
  listManagedSandboxNames(input: { cursor: string | null; limit: number }): Promise<{
    names: readonly string[];
    nextCursor: string | null;
  }>;
  readonly clock?: RuntimeClock;
  /** Retrieve an existing Sandbox without resuming it. Missing returns null. */
  get(
    name: string,
    expectedSessionId?: string,
    includeHistory?: boolean,
  ): Promise<BackendSandboxHandle | null>;
  create(params: BackendCreateSandboxParams): Promise<BackendSandboxHandle>;
  resume(params: BackendCreateSandboxParams, handle: BackendSandboxHandle): Promise<void>;
  getSnapshot(id: string): Promise<SandboxSnapshot | null>;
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

function assertMutationOwnership(handle: BackendSandboxHandle, ref: RuntimeRef): void {
  const parsed = assertSandboxOwnership(handle, ref);
  if (
    parsed.managedBy !== MANAGED_BY_VALUE ||
    parsed.sessionId !== ref.sessionId ||
    handle.name !== ref.sandboxName
  ) {
    throw new ProviderError('SANDBOX_OWNERSHIP_MISMATCH', 'Sandbox ownership tags do not match');
  }
  if (parsed.generation !== null && parsed.generation > ref.generation) {
    throw new ProviderError('STALE_RUNTIME_GENERATION', 'Sandbox belongs to a newer generation');
  }
  if (parsed.generation !== ref.generation) {
    throw new ProviderError('RUNTIME_GENERATION_CONFLICT', 'Sandbox generation does not match');
  }
  if (parsed.runtimeId !== ref.runtimeId) {
    throw new ProviderError('RUNTIME_ID_MISMATCH', 'Runtime ID does not match the Sandbox');
  }
  assertSandboxRegion(handle, ref);
  if (ref.ownership) {
    if (handle.sessionId !== ref.ownership.sandboxSessionId) {
      throw new ProviderError('SANDBOX_OWNERSHIP_MISMATCH', 'Sandbox session ID does not match');
    }
    assertReadWriteDriveMount(handle, ref.ownership.driveName);
  }
}

function assertScopedSandbox(handle: BackendSandboxHandle, ref: RuntimeRef, driveName: string) {
  const parsed = assertSandboxOwnership(handle, ref);
  if (
    parsed.managedBy !== MANAGED_BY_VALUE ||
    parsed.sessionId !== ref.sessionId ||
    handle.name !== scopedSandboxName(ref.sessionId) ||
    handle.name !== ref.sandboxName ||
    (parsed.generation !== null && parsed.generation > ref.generation)
  ) {
    throw new ProviderError(
      'SANDBOX_OWNERSHIP_MISMATCH',
      'Scoped Sandbox ownership is unconfirmed',
    );
  }
  assertSandboxRegion(handle, ref);
  assertReadWriteDriveMount(handle, driveName);
  if (ref.ownership && handle.sessionId !== ref.ownership.sandboxSessionId) {
    throw new ProviderError('SANDBOX_OWNERSHIP_MISMATCH', 'Scoped Sandbox session ID changed');
  }
  return parsed;
}

export type DriveAttachment = 'missing' | 'released' | 'attached' | 'unconfirmed' | 'mismatch';

export function classifyDriveAttachment(
  volume: VolumeRef,
  live: VolumeStatus,
  expected?: { sandboxName: string; sandboxSessionId: string },
): DriveAttachment {
  if (!live.exists) return 'missing';
  if (live.name !== volume.name || live.region !== volume.region) return 'mismatch';
  const { currentSessionId, currentSandboxName } = live;
  if (currentSessionId === null && currentSandboxName === null) {
    return live.attachedReadWrite ? 'unconfirmed' : 'released';
  }
  if (currentSessionId === null || currentSandboxName === null || !live.attachedReadWrite) {
    return 'unconfirmed';
  }
  return expected?.sandboxName === currentSandboxName &&
    expected.sandboxSessionId === currentSessionId
    ? 'attached'
    : 'mismatch';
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

  listManagedSandboxNames(input: { cursor: string | null; limit: number }) {
    return this.backend.listManagedSandboxNames(input);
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
    const volumeStatus = await this.verifyVolumeForEnsure(input);
    const existing = await this.backend.get(ref.sandboxName);
    if (existing === null) {
      if (volumeStatus.attachedReadWrite || volumeStatus.currentSandboxName !== null) {
        throw new ProviderError(
          'VOLUME_IN_USE',
          'Drive still has a read-write attachment while creating the Sandbox',
          { retryable: true },
        );
      }
      return this.createAndBootstrap(input, 'created');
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
          'Existing Runtime generation has not been stopped and confirmed before starting the next Runtime',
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
        endpoint,
        sessionId,
      });
    }

    if (!isTerminalSessionStatus(status)) {
      throw new ProviderError('SANDBOX_NOT_FOUND', `Unsupported Sandbox status ${status}`);
    }

    if (volumeStatus.attachedReadWrite || volumeStatus.currentSandboxName !== null) {
      throw new ProviderError(
        'RUNTIME_STOP_NOT_CONFIRMED',
        'Drive read-write mount is still attached',
        { retryable: true },
      );
    }
    assertReadWriteDriveMount(existing, volume.name);

    // A stopped named Sandbox must be removed before the name can be reused.
    // The Drive is the source of truth, including when migrating a legacy Sandbox.
    try {
      await existing.delete({ deleteOrphanSnapshots: true });
    } catch (error) {
      if (readHttpStatus(error) !== 404) {
        throw wrapProviderError(error, 'Failed to remove the stopped Sandbox');
      }
    }
    return this.createAndBootstrap(input, 'recreated');
  }

  async createOnce(input: CreateSandboxInput): Promise<RuntimeStatus> {
    const { ref, volume } = input;
    if (
      !volumeRefMatchesRuntime(volume, ref) ||
      !Number.isSafeInteger(input.timeoutMs) ||
      input.timeoutMs <= 0 ||
      (ref.sandboxName !== scopedSandboxName(ref.sessionId) &&
        ref.sandboxName !== `co-sbx-${ref.runtimeId.slice(4).toLowerCase()}`)
    ) {
      throw new ProviderError('INVALID_ARGUMENT', 'Invalid scoped Sandbox creation input');
    }
    if (await this.backend.get(ref.sandboxName)) {
      throw new ProviderError('SANDBOX_ALREADY_EXISTS', 'Scoped Sandbox name already exists');
    }
    const attachment = classifyDriveAttachment(volume, await this.volumes.describe(volume));
    if (attachment === 'missing') throw new ProviderError('VOLUME_NOT_FOUND', 'Drive is missing');
    if (attachment !== 'released') {
      throw new ProviderError('VOLUME_IN_USE', 'Drive release is not confirmed', {
        retryable: true,
      });
    }
    const created = await this.createSandboxFor(input);
    assertMutationOwnership(created, ref);
    assertReadWriteDriveMount(created, volume.name);
    return this.statusFor(created, ref.agentPort);
  }

  async resumeScoped(input: CreateSandboxInput, previousSessionId: string): Promise<void> {
    const { ref, volume } = input;
    let handle: BackendSandboxHandle | null;
    try {
      handle = await this.backend.get(ref.sandboxName, previousSessionId);
      if (!handle)
        throw new ProviderError('SANDBOX_NOT_FOUND', 'Scoped Sandbox disappeared', {
          retryable: true,
        });
      assertScopedSandbox(handle, ref, volume.name);
      if (handle.sessionId !== previousSessionId || handle.status !== 'stopped') {
        throw new ProviderError(
          'RUNTIME_STOP_NOT_CONFIRMED',
          'Previous Sandbox session is not stopped',
          { retryable: true },
        );
      }
      if (classifyDriveAttachment(volume, await this.volumes.describe(volume)) !== 'released') {
        throw new ProviderError('VOLUME_IN_USE', 'Drive release is not confirmed', {
          retryable: true,
        });
      }
    } catch (cause) {
      const providerError = wrapProviderError(
        cause,
        'Failed to verify scoped Sandbox before resume',
      );
      throw new ProviderError('SANDBOX_RESUME_NOT_REQUESTED', providerError.message, {
        cause,
        retryable: providerError.retryable,
      });
    }
    await this.backend.resume(this.sandboxParameters(input), handle);
  }

  async observeScopedResume(
    input: CreateSandboxInput,
    previousSessionId: string,
  ): Promise<RuntimeStatus | null> {
    const { ref, volume } = input;
    const handle = await this.backend.get(ref.sandboxName, undefined, true);
    if (!handle || !handle.sessionId || handle.sessionId === previousSessionId) return null;
    assertScopedSandbox(handle, ref, volume.name);
    if (!handle.previousSessionId) return null;
    if (handle.previousSessionId !== previousSessionId) {
      throw new ProviderError(
        'SANDBOX_OWNERSHIP_MISMATCH',
        'Resume does not follow the reserved Sandbox session',
      );
    }
    const attachment = classifyDriveAttachment(volume, await this.volumes.describe(volume), {
      sandboxName: ref.sandboxName,
      sandboxSessionId: handle.sessionId,
    });
    if (
      attachment !== 'attached' &&
      !(isTerminalSessionStatus(handle.status) && attachment === 'released')
    )
      return null;
    return this.statusFor(handle, ref.agentPort);
  }

  async updateScopedTags(ref: ConfirmedRuntimeRef): Promise<void> {
    const handle = await this.backend.get(ref.sandboxName, ref.ownership.sandboxSessionId);
    if (!handle || handle.status !== 'running') {
      throw new ProviderError('RUNTIME_NOT_RUNNING', 'Scoped Sandbox is not running');
    }
    assertScopedSandbox(handle, ref, ref.ownership.driveName);
    await this.assertScopedDriveAttachment(ref, 'attached');
    await handle.updateTags(buildSandboxTags(ref));
  }

  async scopedSnapshot(ref: ConfirmedRuntimeRef): Promise<SandboxSnapshot | null> {
    const handle = await this.backend.get(ref.sandboxName, ref.ownership.sandboxSessionId);
    if (!handle?.currentSnapshotId) return null;
    assertScopedSandbox(handle, ref, ref.ownership.driveName);
    return this.backend.getSnapshot(handle.currentSnapshotId);
  }

  async stopScoped(ref: ConfirmedRuntimeRef): Promise<SandboxSnapshot | null> {
    const handle = await this.backend.get(ref.sandboxName, ref.ownership.sandboxSessionId);
    if (!handle) return null;
    assertScopedSandbox(handle, ref, ref.ownership.driveName);
    if (isTerminalSessionStatus(handle.status) || handle.status === 'snapshotting') return null;
    await this.assertScopedDriveAttachment(ref, 'attached');
    return handle.stopPreservingSnapshot();
  }

  async deleteScoped(
    ref: ConfirmedRuntimeRef,
    options: { allowMissingDrive?: boolean; claim?: () => Promise<boolean> } = {},
  ): Promise<void> {
    const handle = await this.backend.get(ref.sandboxName, ref.ownership.sandboxSessionId);
    if (!handle) {
      await this.backend.deleteSnapshotsBySandboxName(ref.sandboxName);
      return;
    }
    assertScopedSandbox(handle, ref, ref.ownership.driveName);
    if (!isTerminalSessionStatus(handle.status)) {
      throw new ProviderError('RUNTIME_STOP_NOT_CONFIRMED', 'Scoped Sandbox is still running', {
        retryable: true,
      });
    }
    const volume = { sessionId: ref.sessionId, name: ref.ownership.driveName, region: ref.region };
    const attachment = classifyDriveAttachment(volume, await this.volumes.describe(volume));
    if (attachment !== 'released' && !(options.allowMissingDrive && attachment === 'missing')) {
      throw new ProviderError('VOLUME_IN_USE', 'Drive release is not confirmed', {
        retryable: true,
      });
    }
    if (options.claim && !(await options.claim())) return;
    try {
      await handle.delete({ deleteOrphanSnapshots: true, signal: AbortSignal.timeout(10_000) });
    } catch (error) {
      const status = readHttpStatus(error);
      if (status !== 404)
        throw wrapProviderError(error, 'Failed to delete scoped Sandbox', {
          retryable: status === null || status === 429 || status >= 500,
        });
    }
  }

  async bootstrapExisting(input: BootstrapExistingInput): Promise<RuntimeHandle> {
    const { ref, volume, bootstrap } = input;
    assertValidBootstrapConfig(ref, bootstrap);
    if (!volumeRefMatchesRuntime(volume, ref) || volume.name !== ref.ownership.driveName) {
      throw new ProviderError('INVALID_ARGUMENT', 'Scoped bootstrap Drive does not match');
    }
    const handle = await this.getScopedRunningSandbox(ref);
    const outcome = await this.bootstrapHandle(handle, input);
    return this.toHandle(input, handle, {
      disposition: 'already_running',
      volumeKind: outcome.volumeKind,
    });
  }

  async probeExisting(ref: ConfirmedRuntimeRef, runtimeToken: string): Promise<boolean> {
    const handle = await this.getScopedRunningSandbox(ref);
    return handle.probeReady(ref.agentPort, runtimeToken);
  }

  private async getScopedRunningSandbox(ref: ConfirmedRuntimeRef): Promise<BackendSandboxHandle> {
    const handle = await this.backend.get(ref.sandboxName, ref.ownership.sandboxSessionId);
    if (!handle) throw new ProviderError('RUNTIME_NOT_FOUND', 'Scoped Sandbox is missing');
    assertMutationOwnership(handle, ref);
    if (handle.status !== 'running') {
      throw new ProviderError('RUNTIME_NOT_RUNNING', 'Scoped Sandbox is not running', {
        retryable: handle.status === 'pending',
      });
    }
    await this.assertScopedDriveAttachment(ref, 'attached');
    return handle;
  }

  async describe(
    ref: Pick<RuntimeRef, 'sandboxName' | 'agentPort' | 'ownership'>,
  ): Promise<RuntimeStatus> {
    const handle = await this.backend.get(ref.sandboxName, ref.ownership?.sandboxSessionId);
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
        managedBy: null,
        sessionId: null,
        stopReason: null,
        mounts: {},
        activeReadWriteMounts: [],
        expiresAt: null,
      };
    }
    return this.statusFor(handle, ref.agentPort);
  }

  private statusFor(handle: BackendSandboxHandle, agentPort: number): RuntimeStatus {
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
      endpoint: handle.status === 'running' ? handle.endpoint(agentPort) : null,
      region: handle.region,
      runtimeGeneration: parsed.generation,
      runtimeId: parsed.runtimeId,
      managedBy: parsed.managedBy,
      sessionId: parsed.sessionId,
      stopReason: handle.stopReason ?? null,
      mounts,
      activeReadWriteMounts: activeMounts,
      expiresAt: handle.expiresAt,
      startedAt: handle.startedAt,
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
    const handle = await this.backend.get(ref.sandboxName, ref.ownership?.sandboxSessionId);
    if (handle === null) return;
    assertMutationOwnership(handle, ref);
    if (isTerminalSessionStatus(handle.status)) return;
    await this.assertScopedDriveAttachment(ref, 'attached');
    try {
      await handle.stop();
    } catch (error) {
      throw wrapProviderError(error, 'Failed to stop Sandbox');
    }
    const fresh = await this.backend.get(ref.sandboxName, ref.ownership?.sandboxSessionId);
    if (fresh === null) return;
    assertMutationOwnership(fresh, ref);
    if (isTerminalSessionStatus(fresh.status)) return;
    throw new ProviderError(
      'RUNTIME_STOP_NOT_CONFIRMED',
      `Sandbox ${ref.sandboxName} is still ${fresh.status} after stop`,
      { retryable: true },
    );
  }

  async delete(ref: RuntimeRef): Promise<void> {
    const handle = await this.backend.get(ref.sandboxName, ref.ownership?.sandboxSessionId);
    if (handle === null) {
      if (ref.ownership) return;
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
    assertMutationOwnership(handle, ref);
    if (ref.ownership && !isTerminalSessionStatus(handle.status)) {
      throw new ProviderError('RUNTIME_STOP_NOT_CONFIRMED', 'Sandbox is still running', {
        retryable: true,
      });
    }
    await this.assertScopedDriveAttachment(ref, 'released');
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

  private async assertScopedDriveAttachment(
    ref: RuntimeRef,
    expectedState: 'attached' | 'released',
  ): Promise<void> {
    if (!ref.ownership) return;
    const volume = { sessionId: ref.sessionId, name: ref.ownership.driveName, region: ref.region };
    const state = classifyDriveAttachment(volume, await this.volumes.describe(volume), {
      sandboxName: ref.sandboxName,
      sandboxSessionId: ref.ownership.sandboxSessionId,
    });
    if (state === expectedState) return;
    if (state === 'mismatch') {
      throw new ProviderError(
        'SANDBOX_OWNERSHIP_MISMATCH',
        'Drive attachment does not match the Sandbox',
      );
    }
    if (state === 'missing') throw new ProviderError('VOLUME_NOT_FOUND', 'Drive is missing');
    throw new ProviderError('VOLUME_IN_USE', 'Drive attachment is not confirmed', {
      retryable: true,
    });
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

  private async createSandboxFor(input: CreateSandboxInput): Promise<BackendSandboxHandle> {
    try {
      return await this.backend.create(this.sandboxParameters(input));
    } catch (error) {
      throw wrapProviderError(error, 'Failed to create Sandbox');
    }
  }

  private sandboxParameters(input: CreateSandboxInput): BackendCreateSandboxParams {
    const { ref, volume } = input;
    return {
      name: ref.sandboxName,
      region: ref.region,
      mounts: { [RUNTIME_DRIVE_MOUNT_PATH]: { drive: volume.name, mode: 'read-write' } },
      tags: buildSandboxTags(ref),
      timeoutMs: input.timeoutMs,
      ports: [ref.agentPort],
      ...(ref.sandboxName === scopedSandboxName(ref.sessionId) ? { persistent: true } : {}),
      ...(input.allowedDomains?.length ? { allowedDomains: input.allowedDomains } : {}),
      ...(input.githubAllowedRepositories?.length
        ? { githubAllowedRepositories: input.githubAllowedRepositories }
        : {}),
      ...(input.image === undefined ? {} : { image: input.image }),
    };
  }

  private async createAndBootstrap(
    input: EnsureRuntimeInput,
    disposition: 'created' | 'recreated',
  ): Promise<RuntimeHandle> {
    const created = await this.createSandboxFor(input);
    try {
      const outcome = await this.bootstrapHandle(created, input);
      return this.toHandle(input, created, {
        disposition,
        volumeKind: outcome.volumeKind,
      });
    } catch (error) {
      await this.stopQuietly(created);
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
    };
  }
}

export function volumeRefMatchesRuntime(volume: VolumeRef, ref: RuntimeRef): boolean {
  return volume.sessionId === ref.sessionId && volume.region === ref.region;
}
