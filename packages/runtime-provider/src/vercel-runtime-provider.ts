import { Sandbox, Snapshot, type SandboxMounts, type SandboxRegion } from '@vercel/sandbox';
import { DRIVE_META_PATH, DRIVE_RUNTIME_AGENT_DIR } from './bootstrap.js';
import { runRuntimeBootstrap, type BootstrapFileSystem } from './bootstrap.js';
import type { RuntimeClock } from './clock.js';
import type {
  BackendCreateSandboxParams,
  BackendMount,
  BackendSandboxHandle,
  BackendSnapshotSummary,
  RuntimeBackend,
  RuntimeProviderCoreOptions,
} from './core.js';
import { RuntimeProviderCore } from './core.js';
import {
  isProviderError,
  ProviderError,
  readApiErrorCode,
  readHttpStatus,
  wrapProviderError,
} from './errors.js';
import {
  httpAgentReadinessProbe,
  waitForAgentReady,
  type AgentReadinessProbe,
} from './readiness.js';
import type { RuntimeProvider, SandboxSessionStatus, VolumeProvider, VolumeRef } from './types.js';
import { RUNTIME_DRIVE_MOUNT_PATH } from './types.js';

export function isVercelSnapshotLostError(error: unknown): boolean {
  return readHttpStatus(error) === 410 && readApiErrorCode(error) === 'snapshot_not_found';
}

function isVercelNotFoundError(error: unknown): boolean {
  return readHttpStatus(error) === 404;
}

function isFsNotFoundError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'ENOENT'
  );
}

function mapVercelMounts(mounts: Readonly<Record<string, BackendMount>>): SandboxMounts {
  const result: SandboxMounts = {};
  for (const [path, mount] of Object.entries(mounts)) {
    if (mount.mode === 'read-write') {
      result[path] = { drive: mount.drive, mode: 'read-write' };
    } else {
      result[path] = {
        drive: mount.drive,
        mode: 'snapshot',
        ...(mount.snapshot === undefined ? {} : { snapshot: mount.snapshot }),
      };
    }
  }
  return result;
}

function readMounts(sandbox: Sandbox): Record<string, BackendMount> {
  const raw = sandbox.mounts ?? {};
  const result: Record<string, BackendMount> = {};
  for (const [path, mount] of Object.entries(raw)) {
    if (mount.mode === 'read-write') {
      result[path] = { drive: mount.drive, mode: 'read-write' };
    } else {
      result[path] = {
        drive: mount.drive,
        mode: 'snapshot',
        ...(mount.snapshot === undefined ? {} : { snapshot: mount.snapshot }),
      };
    }
  }
  return result;
}

interface VercelSandboxHandleOptions {
  sandbox: Sandbox;
  readinessProbe: AgentReadinessProbe;
}

class VercelSandboxHandle implements BackendSandboxHandle {
  private readonly sandbox: Sandbox;
  private readonly readinessProbe: AgentReadinessProbe;

  constructor(options: VercelSandboxHandleOptions) {
    this.sandbox = options.sandbox;
    this.readinessProbe = options.readinessProbe;
  }

  get name(): string {
    return this.sandbox.name;
  }

  get region(): string {
    return this.sandbox.region;
  }

  get status(): SandboxSessionStatus {
    return this.sandbox.status;
  }

  get tags(): Readonly<Record<string, string>> | undefined {
    return this.sandbox.tags;
  }

  get mounts(): Readonly<Record<string, BackendMount>> {
    return readMounts(this.sandbox);
  }

  get sessionId(): string | null {
    try {
      return this.sandbox.currentSession().sessionId;
    } catch {
      return null;
    }
  }

  get startedAt(): string | null {
    try {
      const session = this.sandbox.currentSession();
      return (session.startedAt ?? session.createdAt).toISOString();
    } catch {
      return null;
    }
  }

  get expiresAt(): string | null {
    return this.sandbox.expiresAt?.toISOString() ?? null;
  }

  endpoint(port: number): string | null {
    if (this.sandbox.status !== 'running' && this.sandbox.status !== 'pending') {
      return null;
    }
    try {
      return this.sandbox.currentSession().domain(port);
    } catch {
      return null;
    }
  }

  async updateTags(tags: Record<string, string>): Promise<void> {
    try {
      await this.sandbox.update({ tags });
    } catch (error) {
      throw wrapProviderError(error, 'Failed to update Sandbox tags');
    }
  }

  async stop(): Promise<void> {
    await this.sandbox.stop();
  }

  async delete(opts: { deleteOrphanSnapshots: boolean }): Promise<void> {
    await this.sandbox.delete({ deleteOrphanSnapshots: opts.deleteOrphanSnapshots });
  }

  async extendTimeout(ms: number): Promise<void> {
    try {
      await this.sandbox.currentSession().extendTimeout(ms);
    } catch (error) {
      throw wrapProviderError(error, 'Failed to extend Sandbox timeout');
    }
  }

  async bootstrap(options: Parameters<BackendSandboxHandle['bootstrap']>[0]) {
    const files: BootstrapFileSystem = {
      readdir: async (path) => this.sandbox.fs.readdir(path),
      readFile: async (path) => {
        try {
          return await this.sandbox.fs.readFile(path, 'utf8');
        } catch (error) {
          if (isFsNotFoundError(error)) return null;
          throw error;
        }
      },
      mkdir: async (path) => {
        await this.sandbox.fs.mkdir(path, { recursive: true });
      },
      writeFile: async (path, content) => {
        await this.sandbox.fs.writeFile(path, content, 'utf8');
      },
    };
    try {
      return await runRuntimeBootstrap(
        {
          files,
          startAgent: async (params) => {
            await this.sandbox.runCommand({
              cmd: params.cmd,
              args: params.args,
              cwd: params.cwd,
              env: params.env,
              detached: true,
            });
          },
          waitForReady: async (params) => {
            await waitForAgentReady({
              endpoint: params.endpoint,
              runtimeToken: params.runtimeToken,
              timeoutMs: params.timeoutMs,
              pollIntervalMs: params.pollIntervalMs,
              clock: params.clock,
              probe: this.readinessProbe,
            });
          },
        },
        options,
      );
    } catch (error) {
      if (isProviderError(error)) throw error;
      throw wrapProviderError(error, 'Sandbox bootstrap failed');
    }
  }
}

export interface VercelSandboxBackendOptions {
  clock?: RuntimeClock;
  readinessProbe?: AgentReadinessProbe;
  /** Injectable factories for tests; defaults use the pinned SDK. */
  sandboxSdk?: {
    get(params: { name: string; resume?: boolean }): Promise<Sandbox>;
    create(params: Parameters<typeof Sandbox.create>[0]): Promise<Sandbox>;
  };
  snapshotSdk?: {
    list(params: {
      name: string;
    }): Promise<AsyncIterable<{ id: string; status: 'created' | 'deleted' | 'failed' }>>;
    get(params: { snapshotId: string }): Promise<{ delete(): Promise<void> }>;
  };
}

const defaultSandboxSdk: NonNullable<VercelSandboxBackendOptions['sandboxSdk']> = {
  get: async (params) => Sandbox.get(params),
  create: async (params) => Sandbox.create(params),
};

const defaultSnapshotSdk: NonNullable<VercelSandboxBackendOptions['snapshotSdk']> = {
  list: async (params) => {
    const paginator = await Snapshot.list({ name: params.name });
    return paginator as AsyncIterable<{ id: string; status: 'created' | 'deleted' | 'failed' }>;
  },
  get: async (params) => Snapshot.get({ snapshotId: params.snapshotId }),
};

export class VercelSandboxBackend implements RuntimeBackend {
  readonly clock: RuntimeClock | undefined;
  private readonly readinessProbe: AgentReadinessProbe;
  private readonly sandboxSdk: NonNullable<VercelSandboxBackendOptions['sandboxSdk']>;
  private readonly snapshotSdk: NonNullable<VercelSandboxBackendOptions['snapshotSdk']>;

  constructor(options: VercelSandboxBackendOptions = {}) {
    this.clock = options.clock;
    this.readinessProbe = options.readinessProbe ?? httpAgentReadinessProbe;
    this.sandboxSdk = options.sandboxSdk ?? defaultSandboxSdk;
    this.snapshotSdk = options.snapshotSdk ?? defaultSnapshotSdk;
  }

  async get(name: string): Promise<BackendSandboxHandle | null> {
    let sandbox: Sandbox;
    try {
      sandbox = await this.sandboxSdk.get({ name, resume: false });
    } catch (error) {
      if (isVercelNotFoundError(error)) return null;
      throw wrapProviderError(error, 'Failed to get Sandbox');
    }
    return new VercelSandboxHandle({ sandbox, readinessProbe: this.readinessProbe });
  }

  async create(params: BackendCreateSandboxParams): Promise<BackendSandboxHandle> {
    const base = {
      name: params.name,
      region: params.region as SandboxRegion,
      mounts: mapVercelMounts(params.mounts),
      tags: params.tags,
      timeout: params.timeoutMs,
      ...(params.vcpus === undefined ? {} : { resources: { vcpus: params.vcpus } }),
      ...(params.allowedDomains === undefined
        ? {}
        : { networkPolicy: { allow: [...params.allowedDomains] } }),
      ports: params.ports,
      persistent: params.persistent,
      snapshotExpiration: params.snapshotExpirationMs,
      keepLastSnapshots: { count: params.keepLastSnapshotsCount },
    };
    let sandbox: Sandbox;
    try {
      if (params.runtimeSnapshotId !== undefined) {
        sandbox = await this.sandboxSdk.create({
          ...base,
          source: { type: 'snapshot', snapshotId: params.runtimeSnapshotId },
        });
      } else {
        sandbox = await this.sandboxSdk.create({
          ...base,
          ...(params.image === undefined ? {} : { image: params.image }),
        });
      }
    } catch (error) {
      if (isVercelSnapshotLostError(error)) {
        throw new ProviderError('SNAPSHOT_NOT_FOUND', 'Runtime image snapshot not found', {
          cause: error,
          status: 410,
        });
      }
      throw wrapProviderError(error, 'Failed to create Sandbox');
    }
    return new VercelSandboxHandle({ sandbox, readinessProbe: this.readinessProbe });
  }

  async resume(name: string): Promise<BackendSandboxHandle> {
    let sandbox: Sandbox;
    try {
      sandbox = await this.sandboxSdk.get({ name, resume: true });
    } catch (error) {
      if (isVercelSnapshotLostError(error)) {
        throw new ProviderError('SNAPSHOT_NOT_FOUND', 'Sandbox snapshot is no longer available', {
          cause: error,
          status: 410,
        });
      }
      if (isVercelNotFoundError(error)) {
        throw new ProviderError('SANDBOX_NOT_FOUND', 'Sandbox was not found during resume', {
          cause: error,
          status: 404,
        });
      }
      throw wrapProviderError(error, 'Failed to resume Sandbox');
    }
    return new VercelSandboxHandle({ sandbox, readinessProbe: this.readinessProbe });
  }

  async listSnapshotsBySandboxName(name: string): Promise<readonly BackendSnapshotSummary[]> {
    try {
      const iterable = await this.snapshotSdk.list({ name });
      const result: BackendSnapshotSummary[] = [];
      for await (const snapshot of iterable) {
        result.push({ id: snapshot.id, status: snapshot.status });
      }
      return result;
    } catch (error) {
      const status = readHttpStatus(error);
      throw new ProviderError('SNAPSHOT_LIST_FAILED', 'Failed to list Sandbox snapshots', {
        cause: error,
        ...(status === null ? {} : { status }),
        retryable: true,
      });
    }
  }

  async deleteSnapshotsBySandboxName(name: string): Promise<void> {
    const snapshots = await this.listSnapshotsBySandboxName(name);
    for (const snapshot of snapshots) {
      if (snapshot.status === 'deleted') continue;
      try {
        const handle = await this.snapshotSdk.get({ snapshotId: snapshot.id });
        await handle.delete();
      } catch (error) {
        if (isVercelNotFoundError(error)) continue;
        throw wrapProviderError(error, 'Failed to delete orphan Sandbox snapshot');
      }
    }
  }
}

export interface VercelRuntimeProviderOptions extends RuntimeProviderCoreOptions {
  volumes: VolumeProvider;
  readinessProbe?: AgentReadinessProbe;
  sandboxSdk?: VercelSandboxBackendOptions['sandboxSdk'];
  snapshotSdk?: VercelSandboxBackendOptions['snapshotSdk'];
}

export class VercelRuntimeProvider extends RuntimeProviderCore implements RuntimeProvider {
  constructor(options: VercelRuntimeProviderOptions) {
    const backend = new VercelSandboxBackend({
      ...(options.clock === undefined ? {} : { clock: options.clock }),
      ...(options.readinessProbe === undefined ? {} : { readinessProbe: options.readinessProbe }),
      ...(options.sandboxSdk === undefined ? {} : { sandboxSdk: options.sandboxSdk }),
      ...(options.snapshotSdk === undefined ? {} : { snapshotSdk: options.snapshotSdk }),
    });
    super(backend, options.volumes, options);
  }
}

// Re-exported constants kept in sync with the Drive mount contract.
export const VERCEL_RUNTIME_DRIVE_MOUNT_PATH = RUNTIME_DRIVE_MOUNT_PATH;
export const VERCEL_DRIVE_META_PATH = DRIVE_META_PATH;
export const VERCEL_DRIVE_RUNTIME_AGENT_DIR = DRIVE_RUNTIME_AGENT_DIR;

export type { VolumeRef };
