import type { GitSource, RuntimeGeneration, RuntimeId, SessionId } from '@cloud-opencode/contracts';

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
}

export interface RuntimeBootstrapConfig {
  opencodeVersion: string;
  runtimeToken: string;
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
  /** Non-secret variables passed to OpenCode and workspace commands. */
  workspaceVariables?: Record<string, string>;
}

export interface EnsureRuntimeInput {
  ref: RuntimeRef;
  volume: VolumeRef;
  /** Session timeout in milliseconds for the Sandbox runtime. Clamped by Vercel plan limits. */
  timeoutMs: number;
  vcpus?: number;
  /** Exact egress hosts, including the required platform endpoints. */
  allowedDomains?: readonly string[];
  bootstrap: RuntimeBootstrapConfig;
  /** Git source used only when initializing metadata on a fresh Drive. */
  source?: GitSource | null;
  /** DB-allocated OpenCode session ID, used to validate existing meta.json. */
  expectedOpencodeSessionId?: string | null;
  /** Base Vercel Sandbox image, used when no runtime snapshot is supplied. */
  image?: string;
  /** Runtime image snapshot built by scripts/bootstrap-runtime.ts. */
  runtimeSnapshotId?: string;
  /** Default automatic snapshot TTL. Defaults to 30 days. */
  snapshotExpirationMs?: number;
}

export type RuntimeDisposition = 'created' | 'resumed' | 'already_running' | 'recreated';

export type VolumeKind = 'fresh' | 'recovery';

export interface RuntimeHandle {
  sessionId: SessionId;
  runtimeId: RuntimeId;
  generation: RuntimeGeneration;
  sandboxName: string;
  sandboxSessionId: string;
  /** Freshly resolved after create / resume. Never cache an endpoint across sessions. */
  endpoint: string;
  region: string;
  startedAt: string;
  disposition: RuntimeDisposition;
  volumeKind: VolumeKind | null;
  snapshotLossRecovered: boolean;
}

export interface SandboxMountInfo {
  drive: string;
  mode: 'read-write' | 'snapshot';
  snapshot?: string;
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
  /** Configured mounts from the Sandbox resource metadata. */
  mounts: Readonly<Record<string, SandboxMountInfo>>;
  /** Read-write mounts currently attached to an active session. */
  activeReadWriteMounts: readonly string[];
  expiresAt: string | null;
}

export interface RuntimeProvider {
  ensureRunning(input: EnsureRuntimeInput): Promise<RuntimeHandle>;
  describe(ref: RuntimeRef): Promise<RuntimeStatus>;
  extendTimeout(ref: RuntimeRef, ms: number): Promise<void>;
  /** Idempotent stop. Rejects with RUNTIME_STOP_NOT_CONFIRMED if the stop cannot be confirmed. */
  stop(ref: RuntimeRef): Promise<void>;
  /** Idempotent deletion, including orphan snapshots. Snapshot deletion may complete asynchronously. */
  delete(ref: RuntimeRef): Promise<void>;
  /** Sandbox and all snapshots for the sandbox name are both absent. List failures are not absence. */
  confirmDeleted(ref: RuntimeRef): Promise<boolean>;
}

export const DEFAULT_RUNTIME_SNAPSHOT_EXPIRATION_MS = 30 * 24 * 60 * 60 * 1000;
