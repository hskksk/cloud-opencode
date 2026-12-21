import type { RuntimeClock } from './clock.js';
import { systemClock } from './clock.js';
import type { BootstrapFileSystem, BootstrapOutcome } from './bootstrap.js';
import { runRuntimeBootstrap } from './bootstrap.js';
import type {
  BackendCreateSandboxParams,
  BackendMount,
  BackendSandboxHandle,
  BackendSnapshotSummary,
  RuntimeBackend,
} from './core.js';
import { RuntimeProviderCore } from './core.js';
import { ProviderError, wrapProviderError } from './errors.js';
import type {
  CreateVolumeInput,
  RuntimeProvider,
  SandboxSessionStatus,
  VolumeProvider,
  VolumeRef,
  VolumeStatus,
} from './types.js';
import { RUNTIME_DRIVE_MOUNT_PATH } from './types.js';

const GIB_BYTES = 1024 * 1024 * 1024;
const DEFAULT_DRIVE_MAX_SIZE_BYTES = 1024 * GIB_BYTES;

export interface FakeDriveRecord {
  name: string;
  region: string;
  maxSizeBytes: number;
  currentSessionId: string | null;
  currentSandboxName: string | null;
  dirs: Set<string>;
  files: Map<string, string>;
  deleted: boolean;
  createCount: number;
  describeCount: number;
  deleteCount: number;
}

export interface FakeSnapshotRecord {
  id: string;
  sandboxName: string;
  status: 'created' | 'deleted' | 'failed';
  pendingDeletion: boolean;
}

export type FakeStopBehavior = 'stop' | 'remain_running' | 'remain_stopping' | 'throw';

export interface FakeBootstrapCall {
  generation: number;
  runtimeId: string;
  cmd: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
}

export interface FakeSandboxRecord {
  name: string;
  region: string;
  tags: Record<string, string>;
  mounts: Record<string, BackendMount>;
  status: SandboxSessionStatus;
  sessionId: string;
  sessionCount: number;
  ports: number[];
  timeoutMs: number;
  createdAt: number;
  startedAt: number;
  expiresAt: number | null;
  persistent: boolean;
  driveName: string | null;
  hasRestorableSnapshot: boolean;
  agentRunning: boolean;
  opencodeReady: boolean;
  agentStarts: FakeBootstrapCall[];
  lastVolumeKind: 'fresh' | 'recovery' | null;
  createCount: number;
  resumeCount: number;
  stopCount: number;
  deleteCount: number;
  extendCount: number;
}

export interface FakeProviderCall {
  provider: 'volume' | 'runtime';
  method: string;
  target: string;
}

export interface FakeReadinessState {
  agentReady: boolean;
  opencodeReady: boolean;
}

export interface FakeProviderStateOptions {
  clock?: RuntimeClock;
}

/**
 * In-memory provider state shared by FakeVolumeProvider and FakeRuntimeProvider.
 * No network or Vercel SDK calls are made anywhere in this fake.
 */
export class FakeProviderState {
  readonly clock: RuntimeClock;
  readonly drives = new Map<string, FakeDriveRecord>();
  readonly sandboxes = new Map<string, FakeSandboxRecord>();
  readonly snapshots = new Map<string, FakeSnapshotRecord[]>();
  readonly calls: FakeProviderCall[] = [];
  readonly readiness: FakeReadinessState = { agentReady: true, opencodeReady: true };
  stopBehavior: FakeStopBehavior = 'stop';
  agentStartFailure: Error | null = null;
  extendFailure: Error | null = null;
  snapshotListFailure: Error | null = null;
  failNextSnapshotList = false;
  autoCompleteSnapshotDeletion = false;
  maxRuntimeLifetimeMs = 24 * 60 * 60 * 1000;
  private nextSessionNumber = 1;
  private nextSnapshotNumber = 1;

  constructor(options: FakeProviderStateOptions = {}) {
    this.clock = options.clock ?? systemClock;
  }

  recordCall(provider: 'volume' | 'runtime', method: string, target: string): void {
    this.calls.push({ provider, method, target });
  }

  getSandbox(name: string): FakeSandboxRecord | undefined {
    return this.sandboxes.get(name);
  }

  getDrive(name: string): FakeDriveRecord | undefined {
    return this.drives.get(name);
  }

  /** Simulate automatic Sandbox snapshot expiry/loss for a named sandbox. */
  loseSandboxSnapshot(name: string): void {
    const record = this.sandboxes.get(name);
    if (!record) throw new Error(`Unknown fake sandbox ${name}`);
    record.hasRestorableSnapshot = false;
    for (const snapshot of this.snapshots.get(name) ?? []) {
      snapshot.status = 'deleted';
      snapshot.pendingDeletion = false;
    }
  }

  /** Complete asynchronous orphan snapshot deletion previously requested by delete. */
  completePendingSnapshotDeletions(name?: string): void {
    const names = name === undefined ? [...this.snapshots.keys()] : [name];
    for (const sandboxName of names) {
      for (const snapshot of this.snapshots.get(sandboxName) ?? []) {
        if (snapshot.pendingDeletion) {
          snapshot.status = 'deleted';
          snapshot.pendingDeletion = false;
        }
      }
    }
  }

  seedDriveFile(driveName: string, path: string, content: string): void {
    const drive = this.drives.get(driveName);
    if (!drive || drive.deleted) throw new Error(`Unknown fake drive ${driveName}`);
    if (!path.startsWith(`${RUNTIME_DRIVE_MOUNT_PATH}/`)) {
      throw new Error(`Drive paths must start with ${RUNTIME_DRIVE_MOUNT_PATH}/`);
    }
    const parent = parentPath(path);
    let current = '';
    for (const segment of parent.split('/').filter(Boolean)) {
      current = `${current}/${segment}`;
      drive.dirs.add(current);
    }
    drive.files.set(path, content);
  }

  readDriveFile(driveName: string, path: string): string | null {
    const drive = this.drives.get(driveName);
    if (!drive || drive.deleted) return null;
    return drive.files.get(path) ?? null;
  }

  allocateSessionId(): string {
    return `sbxses_${String(this.nextSessionNumber++).padStart(6, '0')}`;
  }

  allocateSnapshotId(): string {
    return `snap_${String(this.nextSnapshotNumber++).padStart(6, '0')}`;
  }

  addSnapshot(sandboxName: string): FakeSnapshotRecord {
    const snapshot: FakeSnapshotRecord = {
      id: this.allocateSnapshotId(),
      sandboxName,
      status: 'created',
      pendingDeletion: false,
    };
    const list = this.snapshots.get(sandboxName) ?? [];
    list.push(snapshot);
    this.snapshots.set(sandboxName, list);
    return snapshot;
  }
}

function parentPath(path: string): string {
  const index = path.lastIndexOf('/');
  if (index <= 0) return '/';
  return path.slice(0, index);
}

function ensureDriveDirs(drive: FakeDriveRecord, path: string): void {
  if (path !== RUNTIME_DRIVE_MOUNT_PATH && !path.startsWith(`${RUNTIME_DRIVE_MOUNT_PATH}/`)) {
    throw new ProviderError(
      'INVALID_ARGUMENT',
      `Path outside ${RUNTIME_DRIVE_MOUNT_PATH}: ${path}`,
    );
  }
  const segments = path.split('/').filter(Boolean);
  let current = '';
  for (const segment of segments) {
    current = `${current}/${segment}`;
    if (
      current === RUNTIME_DRIVE_MOUNT_PATH ||
      current.startsWith(`${RUNTIME_DRIVE_MOUNT_PATH}/`)
    ) {
      drive.dirs.add(current);
    }
  }
}

function directChildren(drive: FakeDriveRecord, path: string): string[] {
  const prefix = path === '/' ? '/' : `${path}/`;
  const names = new Set<string>();
  for (const dir of drive.dirs) {
    if (dir !== path && dir.startsWith(prefix)) {
      const rest = dir.slice(prefix.length);
      const first = rest.split('/')[0];
      if (first) names.add(first);
    }
  }
  for (const file of drive.files.keys()) {
    if (file.startsWith(prefix)) {
      const rest = file.slice(prefix.length);
      const first = rest.split('/')[0];
      if (first) names.add(first);
    }
  }
  return [...names].sort();
}

function createFakeDriveFs(state: FakeProviderState, driveName: string): BootstrapFileSystem {
  const requireDrive = (): FakeDriveRecord => {
    const drive = state.drives.get(driveName);
    if (!drive || drive.deleted) {
      throw new ProviderError('VOLUME_NOT_MOUNTED', `Drive ${driveName} is not available`);
    }
    return drive;
  };
  return {
    async readdir(path) {
      const drive = requireDrive();
      if (!drive.dirs.has(path)) {
        const error = new Error(`ENOENT: ${path}`) as NodeJS.ErrnoException;
        error.code = 'ENOENT';
        throw error;
      }
      return directChildren(drive, path);
    },
    async readFile(path) {
      const drive = requireDrive();
      return drive.files.get(path) ?? null;
    },
    async mkdir(path) {
      const drive = requireDrive();
      ensureDriveDirs(drive, path);
    },
    async writeFile(path, content) {
      const drive = requireDrive();
      const parent = parentPath(path);
      if (!drive.dirs.has(parent)) {
        const error = new Error(`ENOENT: ${parent}`) as NodeJS.ErrnoException;
        error.code = 'ENOENT';
        throw error;
      }
      drive.files.set(path, content);
    },
  };
}

export class FakeVolumeProvider implements VolumeProvider {
  readonly state: FakeProviderState;

  constructor(state: FakeProviderState = new FakeProviderState()) {
    this.state = state;
  }

  async create(input: CreateVolumeInput): Promise<VolumeRef> {
    this.state.recordCall('volume', 'create', input.name);
    if (input.name.trim().length === 0) {
      throw new ProviderError('INVALID_ARGUMENT', 'Drive name is required');
    }
    if (
      input.maxSizeGiB !== undefined &&
      (!Number.isInteger(input.maxSizeGiB) || input.maxSizeGiB <= 0)
    ) {
      throw new ProviderError('INVALID_ARGUMENT', 'maxSizeGiB must be a positive integer');
    }
    const maxSizeBytes =
      input.maxSizeGiB === undefined ? DEFAULT_DRIVE_MAX_SIZE_BYTES : input.maxSizeGiB * GIB_BYTES;
    const existing = this.state.drives.get(input.name);
    if (existing && !existing.deleted) {
      if (existing.region !== input.region) {
        throw new ProviderError('VOLUME_CONFIGURATION_MISMATCH', 'Drive region differs');
      }
      if (input.maxSizeGiB !== undefined && existing.maxSizeBytes !== maxSizeBytes) {
        throw new ProviderError('VOLUME_CONFIGURATION_MISMATCH', 'Drive maxSize differs');
      }
      existing.createCount += 1;
      return { sessionId: input.sessionId, name: existing.name, region: existing.region };
    }
    const drive: FakeDriveRecord = {
      name: input.name,
      region: input.region,
      maxSizeBytes,
      currentSessionId: null,
      currentSandboxName: null,
      dirs: new Set([RUNTIME_DRIVE_MOUNT_PATH]),
      files: new Map(),
      deleted: false,
      createCount: 1,
      describeCount: 0,
      deleteCount: 0,
    };
    this.state.drives.set(input.name, drive);
    return { sessionId: input.sessionId, name: drive.name, region: drive.region };
  }

  async describe(ref: VolumeRef): Promise<VolumeStatus> {
    this.state.recordCall('volume', 'describe', ref.name);
    const drive = this.state.drives.get(ref.name);
    if (!drive || drive.deleted) {
      return {
        exists: false,
        name: ref.name,
        region: null,
        maxSizeBytes: null,
        currentSessionId: null,
        currentSandboxName: null,
        attachedReadWrite: false,
      };
    }
    drive.describeCount += 1;
    return {
      exists: true,
      name: drive.name,
      region: drive.region,
      maxSizeBytes: drive.maxSizeBytes,
      currentSessionId: drive.currentSessionId,
      currentSandboxName: drive.currentSandboxName,
      attachedReadWrite: drive.currentSandboxName !== null || drive.currentSessionId !== null,
    };
  }

  async delete(ref: VolumeRef): Promise<void> {
    this.state.recordCall('volume', 'delete', ref.name);
    const drive = this.state.drives.get(ref.name);
    if (!drive || drive.deleted) return;
    if (drive.currentSandboxName !== null || drive.currentSessionId !== null) {
      throw new ProviderError(
        'VOLUME_IN_USE',
        'Drive has an active read-write mount and cannot be deleted',
      );
    }
    drive.deleted = true;
    drive.deleteCount += 1;
    drive.dirs.clear();
    drive.files.clear();
  }
}

class FakeSandboxHandle implements BackendSandboxHandle {
  private readonly state: FakeProviderState;
  private readonly record: FakeSandboxRecord;

  constructor(state: FakeProviderState, record: FakeSandboxRecord) {
    this.state = state;
    this.record = record;
  }

  get name(): string {
    return this.record.name;
  }

  get region(): string {
    return this.record.region;
  }

  get status(): SandboxSessionStatus {
    return this.record.status;
  }

  get tags(): Readonly<Record<string, string>> | undefined {
    return this.record.tags;
  }

  get mounts(): Readonly<Record<string, BackendMount>> {
    return this.record.mounts;
  }

  get sessionId(): string | null {
    return this.record.sessionId;
  }

  get startedAt(): string | null {
    return new Date(this.record.startedAt).toISOString();
  }

  get expiresAt(): string | null {
    return this.record.expiresAt === null ? null : new Date(this.record.expiresAt).toISOString();
  }

  endpoint(port: number): string | null {
    if (this.record.status !== 'running' && this.record.status !== 'pending') return null;
    if (!this.record.ports.includes(port)) return null;
    return `https://${this.record.name}-${this.record.sessionId}-${String(port)}.sandbox.fake.test`;
  }

  async updateTags(tags: Record<string, string>): Promise<void> {
    this.state.recordCall('runtime', 'updateTags', this.record.name);
    this.record.tags = { ...tags };
  }

  async stop(): Promise<void> {
    this.state.recordCall('runtime', 'stop', this.record.name);
    const behavior = this.state.stopBehavior;
    if (behavior === 'throw') {
      throw new ProviderError('PROVIDER_API_ERROR', 'Injected stop failure', {
        retryable: true,
      });
    }
    if (behavior === 'remain_running') {
      return;
    }
    if (behavior === 'remain_stopping') {
      this.record.status = 'stopping';
      return;
    }
    if (
      this.record.status === 'stopped' ||
      this.record.status === 'failed' ||
      this.record.status === 'aborted'
    ) {
      return;
    }
    this.record.status = 'stopped';
    this.record.stopCount += 1;
    this.record.agentRunning = false;
    this.record.opencodeReady = false;
    this.record.expiresAt = null;
    this.releaseDrive();
    if (this.record.persistent) {
      for (const snapshot of this.state.snapshots.get(this.record.name) ?? []) {
        snapshot.status = 'deleted';
        snapshot.pendingDeletion = false;
      }
      this.state.addSnapshot(this.record.name);
      this.record.hasRestorableSnapshot = true;
    }
  }

  async delete(opts: { deleteOrphanSnapshots: boolean }): Promise<void> {
    this.state.recordCall('runtime', 'delete', this.record.name);
    if (!this.state.sandboxes.has(this.record.name)) return;
    this.record.deleteCount += 1;
    this.state.sandboxes.delete(this.record.name);
    this.releaseDrive();
    this.record.status = 'stopped';
    this.record.agentRunning = false;
    this.record.opencodeReady = false;
    if (opts.deleteOrphanSnapshots) {
      for (const snapshot of this.state.snapshots.get(this.record.name) ?? []) {
        if (snapshot.status !== 'deleted') {
          snapshot.pendingDeletion = true;
          if (this.state.autoCompleteSnapshotDeletion) {
            snapshot.status = 'deleted';
            snapshot.pendingDeletion = false;
          }
        }
      }
    }
  }

  async extendTimeout(ms: number): Promise<void> {
    this.state.recordCall('runtime', 'extendTimeout', this.record.name);
    this.record.extendCount += 1;
    if (this.state.extendFailure !== null) throw this.state.extendFailure;
    const base = this.record.expiresAt ?? this.state.clock.now().getTime() + this.record.timeoutMs;
    const next = base + ms;
    if (next > this.record.createdAt + this.state.maxRuntimeLifetimeMs) {
      throw new ProviderError(
        'RUNTIME_LIFETIME_EXCEEDED',
        'Sandbox timeout cannot be extended beyond the maximum lifetime',
      );
    }
    this.record.expiresAt = next;
  }

  async bootstrap(
    options: Parameters<BackendSandboxHandle['bootstrap']>[0],
  ): Promise<BootstrapOutcome> {
    this.state.recordCall('runtime', 'bootstrap', this.record.name);
    const driveName = this.record.driveName;
    if (driveName === null) {
      throw new ProviderError('VOLUME_NOT_MOUNTED', 'Sandbox has no Drive mount');
    }
    const files = createFakeDriveFs(this.state, driveName);
    try {
      const outcome = await runRuntimeBootstrap(
        {
          files,
          startAgent: async (params) => {
            if (this.state.agentStartFailure !== null) {
              throw this.state.agentStartFailure;
            }
            this.record.agentRunning = true;
            this.record.agentStarts.push({
              generation: options.ref.generation,
              runtimeId: options.ref.runtimeId,
              cmd: params.cmd,
              args: params.args,
              cwd: params.cwd,
              env: { ...params.env },
            });
          },
          waitForReady: async (params) => {
            const deadline = params.clock.now().getTime() + params.timeoutMs;
            for (;;) {
              if (this.state.readiness.agentReady && this.state.readiness.opencodeReady) {
                this.record.opencodeReady = true;
                return;
              }
              if (params.clock.now().getTime() >= deadline) {
                throw new ProviderError(
                  'RUNTIME_NOT_READY',
                  'runtime-agent health and OpenCode readiness were not confirmed',
                  { retryable: true },
                );
              }
              await params.clock.sleep(params.pollIntervalMs);
            }
          },
        },
        options,
      );
      this.record.lastVolumeKind = outcome.volumeKind;
      return outcome;
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      throw wrapProviderError(error, 'Sandbox bootstrap failed');
    }
  }

  private releaseDrive(): void {
    if (this.record.driveName === null) return;
    const drive = this.state.drives.get(this.record.driveName);
    if (!drive || drive.deleted) return;
    if (drive.currentSandboxName === this.record.name) {
      drive.currentSandboxName = null;
      drive.currentSessionId = null;
    }
  }
}

export class FakeSandboxBackend implements RuntimeBackend {
  readonly clock: RuntimeClock;
  private readonly state: FakeProviderState;

  constructor(state: FakeProviderState) {
    this.state = state;
    this.clock = state.clock;
  }

  async get(name: string): Promise<BackendSandboxHandle | null> {
    this.state.recordCall('runtime', 'get', name);
    const record = this.state.sandboxes.get(name);
    return record ? new FakeSandboxHandle(this.state, record) : null;
  }

  async create(params: BackendCreateSandboxParams): Promise<BackendSandboxHandle> {
    this.state.recordCall('runtime', 'create', params.name);
    if (this.state.sandboxes.has(params.name)) {
      throw new ProviderError('PROVIDER_API_ERROR', `Sandbox ${params.name} already exists`);
    }
    const driveMount = params.mounts[RUNTIME_DRIVE_MOUNT_PATH];
    let drive: FakeDriveRecord | null = null;
    if (driveMount && driveMount.mode === 'read-write') {
      const found = this.state.drives.get(driveMount.drive);
      if (!found || found.deleted) {
        throw new ProviderError('VOLUME_NOT_FOUND', `Drive ${driveMount.drive} does not exist`);
      }
      if (found.region !== params.region) {
        throw new ProviderError(
          'VOLUME_REGION_MISMATCH',
          'Sandbox region must match the Drive region',
        );
      }
      if (found.currentSandboxName !== null || found.currentSessionId !== null) {
        throw new ProviderError('VOLUME_IN_USE', 'Drive already has a read-write mount');
      }
      drive = found;
    }
    const now = this.state.clock.now().getTime();
    const sessionId = this.state.allocateSessionId();
    const mounts: Record<string, BackendMount> = {};
    for (const [path, mount] of Object.entries(params.mounts)) {
      mounts[path] = { ...mount };
    }
    const record: FakeSandboxRecord = {
      name: params.name,
      region: params.region,
      tags: { ...params.tags },
      mounts,
      status: 'running',
      sessionId,
      sessionCount: 1,
      ports: [...params.ports],
      timeoutMs: params.timeoutMs,
      createdAt: now,
      startedAt: now,
      expiresAt: now + params.timeoutMs,
      persistent: params.persistent,
      driveName: drive ? drive.name : null,
      hasRestorableSnapshot: false,
      agentRunning: false,
      opencodeReady: false,
      agentStarts: [],
      lastVolumeKind: null,
      createCount: 1,
      resumeCount: 0,
      stopCount: 0,
      deleteCount: 0,
      extendCount: 0,
    };
    this.state.sandboxes.set(params.name, record);
    if (drive) {
      drive.currentSessionId = sessionId;
      drive.currentSandboxName = params.name;
    }
    return new FakeSandboxHandle(this.state, record);
  }

  async resume(name: string): Promise<BackendSandboxHandle> {
    this.state.recordCall('runtime', 'resume', name);
    const record = this.state.sandboxes.get(name);
    if (!record) {
      throw new ProviderError('SANDBOX_NOT_FOUND', `Sandbox ${name} does not exist`);
    }
    if (record.status === 'stopping' || record.status === 'snapshotting') {
      throw new ProviderError('RUNTIME_STOP_NOT_CONFIRMED', 'Sandbox is still stopping', {
        retryable: true,
      });
    }
    if (record.status === 'running' || record.status === 'pending') {
      return new FakeSandboxHandle(this.state, record);
    }
    if (!record.hasRestorableSnapshot) {
      throw new ProviderError('SNAPSHOT_NOT_FOUND', 'Sandbox snapshot is missing');
    }
    if (record.driveName === null) {
      throw new ProviderError('VOLUME_NOT_FOUND', 'Sandbox Drive mount is missing');
    }
    const drive = this.state.drives.get(record.driveName);
    if (!drive || drive.deleted) {
      throw new ProviderError('VOLUME_NOT_FOUND', `Drive ${record.driveName} does not exist`);
    }
    if (drive.region !== record.region) {
      throw new ProviderError('VOLUME_REGION_MISMATCH', 'Drive region differs');
    }
    if (drive.currentSandboxName !== null || drive.currentSessionId !== null) {
      throw new ProviderError('VOLUME_IN_USE', 'Drive already has a read-write mount');
    }
    const now = this.state.clock.now().getTime();
    record.sessionId = this.state.allocateSessionId();
    record.sessionCount += 1;
    record.resumeCount += 1;
    record.status = 'running';
    record.startedAt = now;
    record.expiresAt = now + record.timeoutMs;
    record.agentRunning = false;
    record.opencodeReady = false;
    drive.currentSessionId = record.sessionId;
    drive.currentSandboxName = record.name;
    return new FakeSandboxHandle(this.state, record);
  }

  async listSnapshotsBySandboxName(name: string): Promise<readonly BackendSnapshotSummary[]> {
    this.state.recordCall('runtime', 'listSnapshots', name);
    if (this.state.snapshotListFailure !== null) {
      throw this.state.snapshotListFailure;
    }
    if (this.state.failNextSnapshotList) {
      this.state.failNextSnapshotList = false;
      throw new ProviderError('SNAPSHOT_LIST_FAILED', 'Injected snapshot list failure', {
        retryable: true,
      });
    }
    return (this.state.snapshots.get(name) ?? []).map((snapshot) => ({
      id: snapshot.id,
      status: snapshot.status,
    }));
  }

  async deleteSnapshotsBySandboxName(name: string): Promise<void> {
    this.state.recordCall('runtime', 'deleteSnapshots', name);
    for (const snapshot of this.state.snapshots.get(name) ?? []) {
      if (snapshot.status !== 'deleted') {
        snapshot.pendingDeletion = true;
        if (this.state.autoCompleteSnapshotDeletion) {
          snapshot.status = 'deleted';
          snapshot.pendingDeletion = false;
        }
      }
    }
  }
}

export interface FakeRuntimeProviderOptions {
  state?: FakeProviderState;
  volumes?: VolumeProvider;
  clock?: RuntimeClock;
}

export class FakeRuntimeProvider extends RuntimeProviderCore implements RuntimeProvider {
  readonly state: FakeProviderState;

  constructor(options: FakeRuntimeProviderOptions = {}) {
    const state =
      options.state ??
      new FakeProviderState(options.clock === undefined ? {} : { clock: options.clock });
    const volumes = options.volumes ?? new FakeVolumeProvider(state);
    super(new FakeSandboxBackend(state), volumes, {
      ...(options.clock === undefined ? {} : { clock: options.clock }),
    });
    this.state = state;
  }
}

export interface FakeProviders {
  state: FakeProviderState;
  volumes: FakeVolumeProvider;
  runtimes: FakeRuntimeProvider;
}

export function createFakeProviders(
  options: FakeProviderStateOptions & { volumes?: VolumeProvider } = {},
): FakeProviders {
  const state = new FakeProviderState(options);
  const volumes = new FakeVolumeProvider(state);
  const runtimeVolumes = options.volumes ?? volumes;
  const runtimes = new FakeRuntimeProvider({ state, volumes: runtimeVolumes });
  return { state, volumes, runtimes };
}
