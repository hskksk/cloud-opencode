import {
  Sandbox,
  Snapshot,
  type NetworkPolicy,
  type NetworkPolicyRule,
  type SandboxMounts,
  type SandboxRegion,
} from '@vercel/sandbox';
import { DRIVE_META_PATH, DRIVE_RUNTIME_AGENT_DIR } from './bootstrap.js';
import { createGithubProxyScope } from './github-graphql-proxy.js';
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
import type {
  EnsureRuntimeInput,
  RuntimeHandle,
  RuntimeProvider,
  SandboxSessionStatus,
  SandboxSnapshot,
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
export const GITHUB_API_DOMAIN = 'api.github.com';

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function githubBrokeredRepositoryPathRegex(repository: string, allowPush = false): string {
  const escaped = escapeRegex(repository.trim().toLowerCase());
  return `^/${escaped}(?:\\.git)?/(?:info/refs|git-upload-pack${allowPush ? '|git-receive-pack' : ''})$`;
}

export function buildVercelNetworkPolicy(options: {
  allowedDomains: readonly string[];
  opencodeGoApiKey?: string | null;
  githubToken?: string | null;
  githubAllowPush?: boolean;
  githubGraphqlProxyUrl?: string;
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
    if (domain === GITHUB_API_DOMAIN) {
      const rules: NetworkPolicyRule[] = [];
      if (options.githubGraphqlProxyUrl) {
        rules.push({
          match: { method: ['POST'], path: { exact: '/graphql' } },
          forwardURL: options.githubGraphqlProxyUrl,
        });
      }
      if (githubToken) {
        for (const repository of githubRepositories) {
          rules.push({
            match: {
              method: ['GET'],
              // Reject encoded separators and dot segments before upstream routing.
              path: { regex: `^/repos/${escapeRegex(repository)}(?:/[a-zA-Z0-9_-]+)*/?$` },
            },
            transform: [{ headers: { authorization: `Bearer ${githubToken}` } }],
          });
        }
      }
      // Never allow requests not covered by the explicitly scoped rules.
      rules.push({ response: { statusCode: 403 } });
      allow[domain] = rules;
      continue;
    }
    if (domain === GITHUB_DOMAIN) {
      const rules: NetworkPolicyRule[] = [];
      if (githubToken && githubToken.length > 0) {
        const authorization = `Basic ${Buffer.from(`x-access-token:${githubToken}`).toString('base64')}`;
        for (const repository of githubRepositories) {
          rules.push({
            match: {
              path: {
                regex: githubBrokeredRepositoryPathRegex(repository, options.githubAllowPush),
              },
            },
            transform: [{ headers: { authorization } }],
          });
        }
      }
      // github.com stays reachable without credentials; only allowlisted Git
      // smart-HTTP endpoints receive the brokered token. Push is opt-in.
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
  historicalSession?: { id: string; stopReason?: string; startedAt?: number; createdAt?: number };
  previousSessionId?: string;
}

class VercelSandboxHandle implements BackendSandboxHandle {
  private readonly sandbox: Sandbox;
  private readonly readinessProbe: AgentReadinessProbe;
  private readonly historicalSession: VercelSandboxHandleOptions['historicalSession'];
  readonly previousSessionId: string | null;

  constructor(options: VercelSandboxHandleOptions) {
    this.sandbox = options.sandbox;
    this.readinessProbe = options.readinessProbe;
    this.historicalSession = options.historicalSession;
    this.previousSessionId = options.previousSessionId ?? null;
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
      return this.historicalSession?.id ?? null;
    }
  }

  get stopReason(): string | null {
    try {
      return this.sandbox.currentSession().stopReason ?? null;
    } catch {
      return this.historicalSession?.stopReason ?? null;
    }
  }

  get startedAt(): string | null {
    try {
      const session = this.sandbox.currentSession();
      return (session.startedAt ?? session.createdAt).toISOString();
    } catch {
      const startedAt = this.historicalSession?.startedAt ?? this.historicalSession?.createdAt;
      return startedAt === undefined ? null : new Date(startedAt).toISOString();
    }
  }

  get currentSnapshotId(): string | null {
    return this.sandbox.currentSnapshotId ?? null;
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

  async stopPreservingSnapshot(): Promise<SandboxSnapshot | null> {
    try {
      const { snapshot } = await this.sandbox.stop({ signal: AbortSignal.timeout(20_000) });
      return snapshot
        ? {
            id: snapshot.id,
            sourceSessionId: snapshot.sourceSessionId,
            status: snapshot.status,
            ...(snapshot.expiresAt === undefined ? {} : { expiresAt: snapshot.expiresAt }),
          }
        : null;
    } catch (error) {
      throw wrapProviderError(error, 'Failed to stop scoped Sandbox', { retryable: true });
    }
  }

  async updateTags(tags: Record<string, string>): Promise<void> {
    await this.sandbox.update({ tags }, { signal: AbortSignal.timeout(10_000) });
  }

  async prepareResume(config: {
    timeout: number;
    tags: Record<string, string>;
    networkPolicy: NetworkPolicy;
  }) {
    await this.sandbox.update(config, { signal: AbortSignal.timeout(10_000) });
  }

  async delete(opts: { deleteOrphanSnapshots: boolean; signal?: AbortSignal }): Promise<void> {
    await this.sandbox.delete(opts);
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
  githubAllowPush?: boolean;
  githubAllowPrCreate?: boolean;
  controlPlaneUrl?: string;
  /** Injectable factories for tests; defaults use the pinned SDK. */
  sandboxSdk?: {
    get(params: { name: string; resume?: boolean; signal?: AbortSignal }): Promise<Sandbox>;
    create(params: Parameters<typeof Sandbox.create>[0]): Promise<Sandbox>;
  };
  snapshotSdk?: {
    list(params: { name: string }): Promise<AsyncIterable<BackendSnapshotSummary>>;
    get(params: { snapshotId: string }): Promise<{
      delete(): Promise<void>;
      status?: SandboxSnapshot['status'];
      sourceSessionId?: string;
      expiresAt?: Date;
    }>;
  };
}

const defaultSandboxSdk: NonNullable<VercelSandboxBackendOptions['sandboxSdk']> = {
  get: async (params) => Sandbox.get(params),
  create: async (params) => Sandbox.create(params),
};

const defaultSnapshotSdk: NonNullable<VercelSandboxBackendOptions['snapshotSdk']> = {
  list: async (params) => {
    const paginator = await Snapshot.list({ name: params.name });
    return paginator;
  },
  get: async (params) => Snapshot.get({ snapshotId: params.snapshotId }),
};

export class VercelSandboxBackend implements RuntimeBackend {
  readonly clock: RuntimeClock | undefined;
  private readonly readinessProbe: AgentReadinessProbe;
  private readonly opencodeGoApiKey: string | undefined;
  private readonly githubToken: string | undefined;
  private readonly githubAllowPush: boolean;
  private readonly githubAllowPrCreate: boolean;
  private readonly controlPlaneUrl: string | undefined;
  private readonly sandboxSdk: NonNullable<VercelSandboxBackendOptions['sandboxSdk']>;
  private readonly snapshotSdk: NonNullable<VercelSandboxBackendOptions['snapshotSdk']>;

  constructor(options: VercelSandboxBackendOptions = {}) {
    this.clock = options.clock;
    this.readinessProbe = options.readinessProbe ?? httpAgentReadinessProbe;
    const key = options.opencodeGoApiKey?.trim();
    this.opencodeGoApiKey = key && key.length > 0 ? key : undefined;
    const token = options.githubToken?.trim();
    this.githubToken = token && token.length > 0 ? token : undefined;
    this.githubAllowPush = options.githubAllowPush === true;
    this.githubAllowPrCreate = options.githubAllowPrCreate === true;
    this.controlPlaneUrl = options.controlPlaneUrl?.replace(/\/+$/, '');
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

  async get(
    name: string,
    expectedSessionId?: string,
    includeHistory = false,
  ): Promise<BackendSandboxHandle | null> {
    let sandbox: Sandbox;
    try {
      sandbox = await this.sandboxSdk.get({ name, resume: false });
    } catch (error) {
      if (isVercelNotFoundError(error)) return null;
      throw wrapProviderError(error, 'Failed to get Sandbox');
    }
    const options = { sandbox, readinessProbe: this.readinessProbe };
    const handle = new VercelSandboxHandle(options);
    const fixedName = name.startsWith('co-sbx-scoped-');
    if (!includeHistory && (handle.sessionId !== null || (!fixedName && !expectedSessionId)))
      return handle;
    if (!includeHistory && !['stopped', 'failed', 'aborted'].includes(handle.status)) return handle;
    try {
      if (fixedName) {
        const { sessions } = await sandbox.listSessions({
          sortOrder: 'desc',
          limit: 2,
          signal: AbortSignal.timeout(10_000),
        });
        const [latest, previous] = sessions;
        // GET and list are separate observations. Never join different generations.
        if (!latest || (handle.sessionId !== null && handle.sessionId !== latest.id)) return handle;
        return new VercelSandboxHandle({
          ...options,
          historicalSession: latest,
          ...(previous ? { previousSessionId: previous.id } : {}),
        });
      }
      const sessions = await sandbox.listSessions();
      for await (const session of sessions) {
        if (session.id === expectedSessionId) {
          return new VercelSandboxHandle({ ...options, historicalSession: session });
        }
      }
      return handle;
    } catch (error) {
      throw wrapProviderError(error, 'Failed to observe Sandbox session history');
    }
  }

  private networkPolicy(params: BackendCreateSandboxParams): NetworkPolicy | undefined {
    if (!params.allowedDomains?.length) return undefined;
    const repositories = [
      ...new Set(
        (params.githubAllowedRepositories ?? [])
          .map((repo) => repo.trim().toLowerCase())
          .filter((repo) => /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(repo)),
      ),
    ];
    const scope =
      this.githubToken && this.controlPlaneUrl && repositories.length
        ? createGithubProxyScope(this.githubToken, {
            sandboxName: params.name,
            repositories,
            allowPrCreate: this.githubAllowPrCreate,
          })
        : undefined;
    return buildVercelNetworkPolicy({
      allowedDomains: params.allowedDomains,
      opencodeGoApiKey: this.opencodeGoApiKey,
      githubToken: this.githubToken,
      githubAllowPush: this.githubAllowPush,
      ...(scope
        ? { githubGraphqlProxyUrl: `${this.controlPlaneUrl}/internal/v1/github-graphql/${scope}` }
        : {}),
      ...(params.githubAllowedRepositories === undefined
        ? {}
        : { githubAllowedRepositories: params.githubAllowedRepositories }),
    });
  }

  async resume(params: BackendCreateSandboxParams, handle: BackendSandboxHandle): Promise<void> {
    if (!(handle instanceof VercelSandboxHandle)) throw new Error('Expected a Vercel Sandbox');
    try {
      await handle.prepareResume({
        timeout: params.timeoutMs,
        tags: params.tags,
        networkPolicy: this.networkPolicy(params) ?? 'deny-all',
      });
    } catch (error) {
      const status = readHttpStatus(error);
      const failure = wrapProviderError(error, 'Failed to prepare scoped Sandbox resume', {
        retryable: status === null || status === 429 || status >= 500,
      });
      throw new ProviderError('SANDBOX_RESUME_NOT_REQUESTED', failure.message, {
        cause: error,
        retryable: failure.retryable,
      });
    }
    try {
      await this.sandboxSdk.get({
        name: params.name,
        resume: true,
        signal: AbortSignal.timeout(20_000),
      });
    } catch (error) {
      if (readApiErrorCode(error) === 'snapshot_not_found') {
        throw new ProviderError('SANDBOX_SNAPSHOT_MISSING', 'Scoped Sandbox snapshot is missing', {
          cause: error,
        });
      }
      if (isVercelNotFoundError(error)) {
        throw new ProviderError('SANDBOX_RESUME_NOT_REQUESTED', 'Scoped Sandbox no longer exists', {
          cause: error,
          retryable: true,
        });
      }
      throw wrapProviderError(error, 'Failed to resume scoped Sandbox', { retryable: true });
    }
  }

  async create(params: BackendCreateSandboxParams): Promise<BackendSandboxHandle> {
    const image = requireImage(params.image);
    const networkPolicy = this.networkPolicy(params);
    try {
      const sandbox = await this.sandboxSdk.create({
        name: params.name,
        region: params.region as SandboxRegion,
        mounts: mapVercelMounts(params.mounts),
        tags: params.tags,
        timeout: params.timeoutMs,
        ports: params.ports,
        persistent: params.persistent ?? false,
        ...(params.persistent
          ? {
              snapshotExpiration: 7 * 24 * 60 * 60 * 1000,
              keepLastSnapshots: { count: 1, deleteEvicted: true },
              signal: AbortSignal.timeout(20_000),
            }
          : {}),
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

  async getSnapshot(id: string): Promise<SandboxSnapshot | null> {
    try {
      const snapshot = await this.snapshotSdk.get({ snapshotId: id });
      if (!snapshot.status) return null;
      return {
        id,
        status: snapshot.status,
        sourceSessionId: snapshot.sourceSessionId ?? null,
        expiresAt: snapshot.expiresAt?.getTime() ?? null,
      };
    } catch (error) {
      if (isVercelNotFoundError(error)) return null;
      throw wrapProviderError(error, 'Failed to get scoped Sandbox snapshot', { retryable: true });
    }
  }

  async listSnapshotsBySandboxName(name: string): Promise<readonly BackendSnapshotSummary[]> {
    try {
      const iterable = await this.snapshotSdk.list({ name });
      const result: BackendSnapshotSummary[] = [];
      for await (const snapshot of iterable) {
        result.push(snapshot);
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
  githubAllowPush?: boolean;
  githubAllowPrCreate?: boolean;
  controlPlaneUrl?: string;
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
      ...(options.githubAllowPush === undefined
        ? {}
        : { githubAllowPush: options.githubAllowPush }),
      ...(options.githubAllowPrCreate === undefined
        ? {}
        : { githubAllowPrCreate: options.githubAllowPrCreate }),
      ...(options.controlPlaneUrl === undefined
        ? {}
        : { controlPlaneUrl: options.controlPlaneUrl }),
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
