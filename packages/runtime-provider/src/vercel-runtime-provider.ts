import {
  Sandbox,
  Snapshot,
  type NetworkPolicy,
  type NetworkPolicyRule,
  type SandboxMounts,
  type SandboxRegion,
} from '@vercel/sandbox';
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
import { isProviderError, ProviderError, readHttpStatus, wrapProviderError } from './errors.js';
import {
  httpAgentReadinessProbe,
  waitForAgentReady,
  type AgentReadinessProbe,
} from './readiness.js';
import type {
  EnsureRuntimeInput,
  RuntimeHandle,
  RuntimeProvider,
  SandboxSessionStatus,
  VolumeProvider,
  VolumeRef,
} from './types.js';
import { RUNTIME_DRIVE_MOUNT_PATH } from './types.js';

function requireImage(image: string | undefined): string {
  if (!image?.trim()) {
    throw new ProviderError('INVALID_ARGUMENT', 'SANDBOX_IMAGE is required to create a Sandbox');
  }
  return image;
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

export const OPENCODE_AI_DOMAIN = 'opencode.ai';
export const OPENCODE_BROKERED_INFERENCE_PATHS = ['/inference/openai/', '/inference/go/'] as const;
export const GITHUB_DOMAIN = 'github.com';

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function githubBrokeredRepositoryPathRegex(repository: string): string {
  const escaped = escapeRegex(repository.trim().toLowerCase());
  return `^/${escaped}(?:\\.git)?/(?:info/refs|git-upload-pack)$`;
}

export function buildVercelNetworkPolicy(options: {
  allowedDomains: readonly string[];
  opencodeGoApiKey?: string | null;
  githubToken?: string | null;
  githubAllowedRepositories?: readonly string[];
}): NetworkPolicy {
  const allow: Record<string, NetworkPolicyRule[]> = {};
  const domains = [
    ...new Set(
      options.allowedDomains
        .map((domain) => domain.trim().toLowerCase())
        .filter((domain) => domain.length > 0),
    ),
  ];
  const githubToken = options.githubToken?.trim();
  const githubRepositories = [
    ...new Set(
      (options.githubAllowedRepositories ?? [])
        .map((repository) => repository.trim().toLowerCase())
        .filter((repository) => /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(repository)),
    ),
  ];
  for (const domain of domains) {
    if (domain === GITHUB_DOMAIN) {
      const rules: NetworkPolicyRule[] = [];
      if (githubToken && githubToken.length > 0) {
        const authorization = `Basic ${Buffer.from(`x-access-token:${githubToken}`).toString('base64')}`;
        for (const repository of githubRepositories) {
          rules.push({
            match: { path: { regex: githubBrokeredRepositoryPathRegex(repository) } },
            transform: [{ headers: { authorization } }],
          });
        }
      }
      // github.com stays reachable without credentials; only allowlisted Git
      // smart-HTTP endpoints receive the brokered read-only token.
      allow[domain] = rules;
      continue;
    }
    if (domain !== OPENCODE_AI_DOMAIN) {
      allow[domain] = [];
      continue;
    }
    const rules: NetworkPolicyRule[] = [];
    if (options.opencodeGoApiKey) {
      for (const path of OPENCODE_BROKERED_INFERENCE_PATHS) {
        rules.push({
          match: { path: { startsWith: path } },
          transform: [{ headers: { authorization: `Bearer ${options.opencodeGoApiKey}` } }],
        });
      }
    }
    // Do not pass through unmatched paths on an allowed domain without a credential.
    rules.push({ response: { statusCode: 403 } });
    allow[domain] = rules;
  }
  return { allow };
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
  previousSession?: { id: string; stopReason?: string };
}

class VercelSandboxHandle implements BackendSandboxHandle {
  private readonly sandbox: Sandbox;
  private readonly readinessProbe: AgentReadinessProbe;
  private readonly previousSession: VercelSandboxHandleOptions['previousSession'];

  constructor(options: VercelSandboxHandleOptions) {
    this.sandbox = options.sandbox;
    this.readinessProbe = options.readinessProbe;
    this.previousSession = options.previousSession;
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
      return this.previousSession?.id ?? null;
    }
  }

  get stopReason(): string | null {
    try {
      return this.sandbox.currentSession().stopReason ?? null;
    } catch {
      return this.previousSession?.stopReason ?? null;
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

  async probeReady(port: number, runtimeToken: string): Promise<boolean> {
    const endpoint = this.endpoint(port);
    return endpoint !== null && this.readinessProbe.isReady(endpoint, runtimeToken);
  }

  async stop(): Promise<void> {
    // Retire legacy persistent Sandboxes without asking them to snapshot on stop.
    if (this.sandbox.persistent) {
      await this.sandbox.delete({ deleteOrphanSnapshots: true });
      return;
    }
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
  /** Secret injected by the Sandbox firewall for brokered OpenCode inference requests. */
  opencodeGoApiKey?: string | null;
  /** Secret injected by the Sandbox firewall for allowlisted GitHub Git requests. */
  githubToken?: string | null;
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
  private readonly opencodeGoApiKey: string | undefined;
  private readonly githubToken: string | undefined;
  private readonly sandboxSdk: NonNullable<VercelSandboxBackendOptions['sandboxSdk']>;
  private readonly snapshotSdk: NonNullable<VercelSandboxBackendOptions['snapshotSdk']>;

  constructor(options: VercelSandboxBackendOptions = {}) {
    this.clock = options.clock;
    this.readinessProbe = options.readinessProbe ?? httpAgentReadinessProbe;
    const key = options.opencodeGoApiKey?.trim();
    this.opencodeGoApiKey = key && key.length > 0 ? key : undefined;
    const token = options.githubToken?.trim();
    this.githubToken = token && token.length > 0 ? token : undefined;
    this.sandboxSdk = options.sandboxSdk ?? defaultSandboxSdk;
    this.snapshotSdk = options.snapshotSdk ?? defaultSnapshotSdk;
  }

  async listManagedSandboxNames(input: { cursor: string | null; limit: number }) {
    try {
      const page = await Sandbox.list({
        tags: { managedBy: 'cloud-opencode' },
        limit: input.limit,
        ...(input.cursor ? { cursor: input.cursor } : {}),
      });
      return {
        names: page.sandboxes.map((sandbox) => sandbox.name),
        nextCursor: page.pagination.next,
      };
    } catch (error) {
      throw wrapProviderError(error, 'Failed to list managed Sandboxes');
    }
  }

  async get(name: string, expectedSessionId?: string): Promise<BackendSandboxHandle | null> {
    let sandbox: Sandbox;
    try {
      sandbox = await this.sandboxSdk.get({ name, resume: false });
    } catch (error) {
      if (isVercelNotFoundError(error)) return null;
      throw wrapProviderError(error, 'Failed to get Sandbox');
    }
    const options = { sandbox, readinessProbe: this.readinessProbe };
    const handle = new VercelSandboxHandle(options);
    if (!expectedSessionId || handle.sessionId !== null) return handle;
    if (!['stopped', 'failed', 'aborted'].includes(handle.status)) return handle;
    try {
      const sessions = await sandbox.listSessions();
      for await (const session of sessions) {
        if (session.id !== expectedSessionId) continue;
        return new VercelSandboxHandle({ ...options, previousSession: session });
      }
      return handle;
    } catch (error) {
      throw wrapProviderError(error, 'Failed to observe Sandbox session history');
    }
  }

  async create(params: BackendCreateSandboxParams): Promise<BackendSandboxHandle> {
    const image = requireImage(params.image);
    const networkPolicy =
      params.allowedDomains === undefined || params.allowedDomains.length === 0
        ? undefined
        : buildVercelNetworkPolicy({
            allowedDomains: params.allowedDomains,
            opencodeGoApiKey: this.opencodeGoApiKey,
            githubToken: this.githubToken,
            ...(params.githubAllowedRepositories === undefined
              ? {}
              : { githubAllowedRepositories: params.githubAllowedRepositories }),
          });
    try {
      const sandbox = await this.sandboxSdk.create({
        name: params.name,
        region: params.region as SandboxRegion,
        mounts: mapVercelMounts(params.mounts),
        tags: params.tags,
        timeout: params.timeoutMs,
        ports: params.ports,
        persistent: false,
        image,
        ...(networkPolicy === undefined ? {} : { networkPolicy }),
      });
      return new VercelSandboxHandle({ sandbox, readinessProbe: this.readinessProbe });
    } catch (error) {
      const status = readHttpStatus(error);
      throw wrapProviderError(error, 'Failed to create Sandbox', {
        retryable: status === 409 || status === 429 || (status !== null && status >= 500),
      });
    }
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
  opencodeGoApiKey?: string | null;
  githubToken?: string | null;
  sandboxSdk?: VercelSandboxBackendOptions['sandboxSdk'];
  snapshotSdk?: VercelSandboxBackendOptions['snapshotSdk'];
}

export class VercelRuntimeProvider extends RuntimeProviderCore implements RuntimeProvider {
  constructor(options: VercelRuntimeProviderOptions) {
    const backend = new VercelSandboxBackend({
      ...(options.clock === undefined ? {} : { clock: options.clock }),
      ...(options.readinessProbe === undefined ? {} : { readinessProbe: options.readinessProbe }),
      ...(options.opencodeGoApiKey === undefined
        ? {}
        : { opencodeGoApiKey: options.opencodeGoApiKey }),
      ...(options.githubToken === undefined ? {} : { githubToken: options.githubToken }),
      ...(options.sandboxSdk === undefined ? {} : { sandboxSdk: options.sandboxSdk }),
      ...(options.snapshotSdk === undefined ? {} : { snapshotSdk: options.snapshotSdk }),
    });
    super(backend, options.volumes, options);
  }

  override async ensureRunning(input: EnsureRuntimeInput): Promise<RuntimeHandle> {
    requireImage(input.image);
    return super.ensureRunning(input);
  }
}

// Re-exported constants kept in sync with the Drive mount contract.
export const VERCEL_RUNTIME_DRIVE_MOUNT_PATH = RUNTIME_DRIVE_MOUNT_PATH;
export const VERCEL_DRIVE_META_PATH = DRIVE_META_PATH;
export const VERCEL_DRIVE_RUNTIME_AGENT_DIR = DRIVE_RUNTIME_AGENT_DIR;

export type { VolumeRef };
