import type {
  GitSource,
  RuntimeGeneration,
  RuntimeId,
  ScopedTurnBootstrap,
  SessionId,
} from '@cloud-opencode/contracts';

export const RUNTIME_DRIVE_MOUNT_PATH = '/vol';

export type SandboxSessionStatus =
  'pending' | 'running' | 'stopping' | 'stopped' | 'failed' | 'aborted' | 'snapshotting';

export type RuntimeProviderState =
  'missing' | 'starting' | 'running' | 'stopping' | 'stopped' | 'error';

export interface VolumeRef {
  sessionId: SessionId;
  name: string;
  region: string;
}

export interface CreateVolumeInput {
  sessionId: SessionId;
  /** Drive name, unique within the Vercel project. */
  name: string;
  region: string;
  maxSizeGiB?: number;
}

export interface VolumeStatus {
  exists: boolean;
  name: string;
  region: string | null;
  maxSizeBytes: number | null;
  currentSessionId: string | null;
  currentSandboxName: string | null;
  attachedReadWrite: boolean;
}

export interface VolumeProvider {
  /** Idempotent create: an existing Drive with the same name and config is returned unchanged. */
  create(input: CreateVolumeInput): Promise<VolumeRef>;
  describe(ref: VolumeRef): Promise<VolumeStatus>;
  /** Idempotent delete. Not-found is success. */
  delete(ref: VolumeRef): Promise<void>;
}

export interface RuntimeRef {
  sessionId: SessionId;
  runtimeId: RuntimeId;
  generation: RuntimeGeneration;
  sandboxName: string;
  region: string;
  /** Public agent port exposed by the Sandbox and used to re-resolve `domain(port)`. */
  agentPort: number;
  /** Confirmed Vercel session and Drive for a turn-scoped Sandbox. */
  ownership?: { sandboxSessionId: string; driveName: string };
}

export interface RuntimeBootstrapConfig {
  opencodeVersion: string;
  runtimeToken: string;
  scopedTurn?: ScopedTurnBootstrap;
  controlPlaneUrl: string;
  /** Default model in the public `provider/model` form, when configured. */
  model?: string;
  allowedModels?: readonly string[];
  opencodePort?: number;
  agentCommand?: {
    cmd: string;
    args?: readonly string[];
  };
  agentCwd?: string;
  readinessTimeoutMs?: number;
  readinessPollIntervalMs?: number;
  extraEnv?: Record<string, string>;
}

export interface EnsureRuntimeInput {
  ref: RuntimeRef;
  volume: VolumeRef;
  /** Session timeout in milliseconds for the Sandbox runtime. Clamped by Vercel plan limits. */
  timeoutMs: number;
  /** Exact egress hosts allowed for the Sandbox, when configured. */
  allowedDomains?: readonly string[];
  /** Repositories eligible for brokered read-only GitHub credentials at egress. */
  githubAllowedRepositories?: readonly string[];
  bootstrap: RuntimeBootstrapConfig;
  /** Git source used only when initializing metadata on a fresh Drive. */
  source?: GitSource | null;
  /** DB-allocated OpenCode session ID, used to validate existing meta.json. */
  expectedOpencodeSessionId?: string | null;
  /** Custom Vercel Sandbox image, required by the Vercel backend. */
  image?: string;
}

export type CreateSandboxInput = Pick<
  EnsureRuntimeInput,
  'ref' | 'volume' | 'timeoutMs' | 'allowedDomains' | 'githubAllowedRepositories' | 'image'
>;

export type ConfirmedRuntimeRef = RuntimeRef & Required<Pick<RuntimeRef, 'ownership'>>;

export type BootstrapExistingInput = Omit<EnsureRuntimeInput, 'ref'> & { ref: ConfirmedRuntimeRef };

export type RuntimeDisposition = 'created' | 'already_running' | 'recreated';

export type VolumeKind = 'fresh' | 'recovery';

export interface RuntimeHandle {
  sessionId: SessionId;
  runtimeId: RuntimeId;
  generation: RuntimeGeneration;
  sandboxName: string;
  sandboxSessionId: string;
  /** Freshly resolved on creation. Never cache an endpoint across sessions. */
  endpoint: string;
  region: string;
  startedAt: string;
  disposition: RuntimeDisposition;
  volumeKind: VolumeKind | null;
}

export interface SandboxMountInfo {
  drive: string;
  mode: 'read-write' | 'snapshot';
  snapshot?: string;
}

export interface SandboxSnapshot {
  id: string;
  sourceSessionId: string | null;
  status: 'created' | 'deleted' | 'failed';
  expiresAt?: number | null;
}

export interface RuntimeStatus {
  exists: boolean;
  sandboxName: string;
  sandboxSessionId: string | null;
  sessionStatus: SandboxSessionStatus | null;
  state: RuntimeProviderState;
  endpoint: string | null;
  region: string | null;
  runtimeGeneration: RuntimeGeneration | null;
  runtimeId: RuntimeId | null;
  managedBy: string | null;
  sessionId: string | null;
  stopReason: string | null;
  /** Configured mounts from the Sandbox resource metadata. */
  mounts: Readonly<Record<string, SandboxMountInfo>>;
  /** Read-write mounts currently attached to an active session. */
  activeReadWriteMounts: readonly string[];
  expiresAt: string | null;
  startedAt?: string | null;
}

export type RuntimeObservationRef = Pick<RuntimeRef, 'sandboxName' | 'agentPort' | 'ownership'>;

export interface RuntimeProvider {
  listManagedSandboxNames(input: { cursor: string | null; limit: number }): Promise<{
    names: readonly string[];
    nextCursor: string | null;
  }>;
  ensureRunning(input: EnsureRuntimeInput): Promise<RuntimeHandle>;
  createOnce(input: CreateSandboxInput): Promise<RuntimeStatus>;
  resumeScoped(input: CreateSandboxInput, previousSessionId: string): Promise<void>;
  observeScopedResume(
    input: CreateSandboxInput,
    previousSessionId: string,
  ): Promise<RuntimeStatus | null>;
  updateScopedTags(ref: ConfirmedRuntimeRef): Promise<void>;
  scopedSnapshot(ref: ConfirmedRuntimeRef): Promise<SandboxSnapshot | null>;
  stopScoped(ref: ConfirmedRuntimeRef): Promise<SandboxSnapshot | null>;
  deleteScoped(
    ref: ConfirmedRuntimeRef,
    options?: {
      allowMissingDrive?: boolean;
      claim?: () => Promise<boolean>;
    },
  ): Promise<void>;
  bootstrapExisting(input: BootstrapExistingInput): Promise<RuntimeHandle>;
  probeExisting(ref: ConfirmedRuntimeRef, runtimeToken: string): Promise<boolean>;
  describe(ref: RuntimeObservationRef): Promise<RuntimeStatus>;
  extendTimeout(ref: RuntimeRef, ms: number): Promise<void>;
  /** Idempotent stop. Rejects with RUNTIME_STOP_NOT_CONFIRMED if the stop cannot be confirmed. */
  stop(ref: RuntimeRef): Promise<void>;
  /** Idempotent deletion, including orphan snapshots. Snapshot deletion may complete asynchronously. */
  delete(ref: RuntimeRef): Promise<void>;
  /** Sandbox and all snapshots for the sandbox name are both absent. List failures are not absence. */
  confirmDeleted(ref: RuntimeRef): Promise<boolean>;
}
