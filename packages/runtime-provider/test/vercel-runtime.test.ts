import { describe, expect, it } from 'vitest';
import type { Sandbox } from '@vercel/sandbox';
import { DRIVE_META_PATH, parseDriveMeta } from '../src/bootstrap.js';
import {
  VercelSandboxBackend,
  githubBrokeredRepositoryPathRegex,
} from '../src/vercel-runtime-provider.js';
import { verifyGithubProxyScope } from '../src/github-graphql-proxy.js';
import { ManualClock } from './helpers.js';

const image = 'vcr.vercel.com/team/project/cloud-opencode-runtime:commit';

function apiError(status: number, code?: string): unknown {
  return {
    response: { status },
    json: code === undefined ? undefined : { error: { code } },
  };
}

class FakeSdkSandbox {
  readonly name: string;
  readonly region: string;
  status: 'pending' | 'running' | 'stopping' | 'stopped' | 'failed' | 'aborted' | 'snapshotting' =
    'running';
  tags: Record<string, string> | undefined;
  mounts: Record<string, { drive: string; mode: 'read-write' | 'snapshot'; snapshot?: string }> =
    {};
  readonly sessionId = 'sbxses_adapter';
  readonly startedAt = new Date('2026-12-19T00:00:00.000Z');
  readonly createdAt = new Date('2026-12-19T00:00:00.000Z');
  extending: number[] = [];
  stopCalls = 0;
  sessionUnavailable = false;
  previousSessions: Array<{ id: string; stopReason?: string }> = [];
  deleteCalls: Array<{ deleteOrphanSnapshots?: boolean }> = [];
  commands: Array<Record<string, unknown>> = [];
  persistent = false;
  readonly files = new Map<string, string>();
  readonly dirs = new Set<string>(['/vol']);

  constructor(name: string, region: string) {
    this.name = name;
    this.region = region;
  }

  get expiresAt(): Date | undefined {
    return new Date('2026-12-19T01:00:00.000Z');
  }

  currentSession() {
    if (this.sessionUnavailable) throw new Error('No current VM');
    const name = this.name;
    const sessionId = this.sessionId;
    return {
      sessionId,
      status: this.status,
      startedAt: this.startedAt,
      createdAt: this.createdAt,
      domain(port: number) {
        return `https://${name}-${sessionId}-${String(port)}.vercel.test`;
      },
      extendTimeout: async (ms: number) => {
        this.extending.push(ms);
      },
    };
  }

  async *listSessions() {
    yield* this.previousSessions;
  }

  async stop() {
    this.stopCalls += 1;
    this.status = 'stopped';
  }

  async delete(opts: { deleteOrphanSnapshots?: boolean } = {}) {
    this.deleteCalls.push(opts);
    this.status = 'stopped';
  }

  async runCommand(params: Record<string, unknown>) {
    this.commands.push(params);
    return {};
  }

  readonly fs = {
    readdir: async (path: string) => {
      if (!this.dirs.has(path)) {
        const error = new Error(`ENOENT ${path}`) as NodeJS.ErrnoException;
        error.code = 'ENOENT';
        throw error;
      }
      const prefix = `${path}/`;
      const names = new Set<string>();
      for (const dir of this.dirs) {
        if (dir.startsWith(prefix)) names.add(dir.slice(prefix.length).split('/')[0] ?? '');
      }
      for (const file of this.files.keys()) {
        if (file.startsWith(prefix)) names.add(file.slice(prefix.length).split('/')[0] ?? '');
      }
      return [...names].filter(Boolean).sort();
    },
    readFile: async (path: string, encoding: string) => {
      if (!this.files.has(path)) {
        const error = new Error(`ENOENT ${path}`) as NodeJS.ErrnoException;
        error.code = 'ENOENT';
        throw error;
      }
      void encoding;
      return this.files.get(path) ?? '';
    },
    mkdir: async (path: string) => {
      const parts = path.split('/').filter(Boolean);
      let current = '';
      for (const part of parts) {
        current = `${current}/${part}`;
        this.dirs.add(current);
      }
    },
    writeFile: async (path: string, content: string) => {
      this.files.set(path, content);
    },
  };
}

function makeBackend(
  options: { opencodeGoApiKey?: string; githubToken?: string; controlPlaneUrl?: string } = {},
) {
  const sandboxes = new Map<string, FakeSdkSandbox>();
  const createParams: Array<Record<string, unknown>> = [];
  const deletedSnapshotIds: string[] = [];
  const snapshotState: Array<{ id: string; status: 'created' | 'deleted' | 'failed' }> = [];
  let snapshotListError: unknown = null;
  let snapshotDeleteError: unknown = null;

  const backend = new VercelSandboxBackend({
    clock: new ManualClock(),
    readinessProbe: { isReady: async () => true },
    ...(options.opencodeGoApiKey === undefined
      ? {}
      : { opencodeGoApiKey: options.opencodeGoApiKey }),
    ...(options.githubToken === undefined ? {} : { githubToken: options.githubToken }),
    ...(options.controlPlaneUrl === undefined ? {} : { controlPlaneUrl: options.controlPlaneUrl }),
    sandboxSdk: {
      async get(params) {
        if (params.name === 'missing') throw apiError(404);
        expect(params.resume).toBe(false);
        if (params.name === 'broken') throw apiError(500, 'internal');
        const sandbox = sandboxes.get(params.name) ?? new FakeSdkSandbox(params.name, 'hnd1');
        sandboxes.set(params.name, sandbox);
        return sandbox as unknown as Sandbox;
      },
      async create(params) {
        createParams.push(params as unknown as Record<string, unknown>);
        const record = params as unknown as {
          name: string;
          region: string;
          mounts?: Record<
            string,
            { drive: string; mode: 'read-write' | 'snapshot'; snapshot?: string }
          >;
          tags?: Record<string, string>;
        };
        const sandbox = new FakeSdkSandbox(record.name, record.region);
        sandbox.mounts = record.mounts ? { ...record.mounts } : {};
        sandbox.tags = record.tags ? { ...record.tags } : undefined;
        sandboxes.set(record.name, sandbox);
        return sandbox as unknown as Sandbox;
      },
    },
    snapshotSdk: {
      async list() {
        if (snapshotListError) throw snapshotListError;
        return (async function* () {
          for (const snapshot of snapshotState) yield snapshot;
        })();
      },
      async get(params) {
        return {
          async delete() {
            if (snapshotDeleteError) throw snapshotDeleteError;
            deletedSnapshotIds.push(params.snapshotId);
            const found = snapshotState.find((item) => item.id === params.snapshotId);
            if (found) found.status = 'deleted';
          },
        };
      },
    },
  });

  return {
    backend,
    sandboxes,
    createParams,
    deletedSnapshotIds,
    snapshotState,
    setSnapshotListError(value: unknown) {
      snapshotListError = value;
    },
    setSnapshotDeleteError(value: unknown) {
      snapshotDeleteError = value;
    },
  };
}

describe('VercelSandboxBackend mapping', () => {
  it('reads the exact saved session stop reason when there is no current VM', async () => {
    const { backend, sandboxes } = makeBackend();
    const sandbox = new FakeSdkSandbox('observed', 'hnd1');
    sandbox.status = 'stopped';
    sandbox.sessionUnavailable = true;
    sandbox.previousSessions = [
      { id: 'other', stopReason: 'exited' },
      { id: 'saved', stopReason: 'timeout' },
    ];
    sandboxes.set(sandbox.name, sandbox);

    expect(await backend.get(sandbox.name, 'saved')).toMatchObject({
      sessionId: 'saved',
      stopReason: 'timeout',
      status: 'stopped',
    });
    expect(await backend.get(sandbox.name, 'missing')).toMatchObject({
      sessionId: null,
      stopReason: null,
    });
    expect(sandbox.commands).toHaveLength(0);
  });

  it('creates a non-persistent Sandbox from the custom image with /vol mount and tags', async () => {
    const f = makeBackend();
    const handle = await f.backend.create({
      name: 'sandbox-1',
      region: 'hnd1',
      mounts: { '/vol': { drive: 'drive-1', mode: 'read-write' } },
      tags: { managedBy: 'cloud-opencode', generation: '1' },
      timeoutMs: 60_000,
      ports: [8080],
      image,
    });
    expect(f.createParams[0]).toMatchObject({
      name: 'sandbox-1',
      region: 'hnd1',
      mounts: { '/vol': { drive: 'drive-1', mode: 'read-write' } },
      tags: { managedBy: 'cloud-opencode', generation: '1' },
      timeout: 60_000,
      ports: [8080],
      persistent: false,
      image,
    });
    expect(f.createParams[0]?.source).toBeUndefined();
    expect(f.createParams[0]?.keepLastSnapshots).toBeUndefined();
    expect(f.createParams[0]?.env).toBeUndefined();
    expect(f.createParams[0]?.networkPolicy).toBeUndefined();
    expect(handle.mounts['/vol']).toEqual({ drive: 'drive-1', mode: 'read-write' });
    expect(handle.endpoint(8080)).toContain('vercel.test');
    expect(handle.sessionId).toBe('sbxses_adapter');
  });

  it('maps allowed domains and brokered OpenCode credentials into the Sandbox network policy', async () => {
    const f = makeBackend({ opencodeGoApiKey: 'go-secret' });
    await f.backend.create({
      name: 'sandbox-1',
      region: 'hnd1',
      mounts: { '/vol': { drive: 'drive-1', mode: 'read-write' } },
      tags: {},
      timeoutMs: 60_000,
      ports: [8080],
      allowedDomains: ['control-plane.test', 'opencode.ai', 'github.com'],
      image,
    });
    expect(f.createParams[0]?.networkPolicy).toEqual({
      allow: {
        'control-plane.test': [],
        'opencode.ai': [
          {
            match: { path: { startsWith: '/inference/openai/' } },
            transform: [{ headers: { authorization: 'Bearer go-secret' } }],
          },
          {
            match: { path: { startsWith: '/inference/go/' } },
            transform: [{ headers: { authorization: 'Bearer go-secret' } }],
          },
          { response: { statusCode: 403 } },
        ],
        'github.com': [],
      },
    });
  });

  it('brokers GitHub tokens only for allowlisted repository Git endpoints', async () => {
    const token = 'gh-secret';
    const f = makeBackend({ githubToken: token });
    await f.backend.create({
      name: 'sandbox-1',
      region: 'hnd1',
      mounts: { '/vol': { drive: 'drive-1', mode: 'read-write' } },
      tags: {},
      timeoutMs: 60_000,
      ports: [8080],
      allowedDomains: ['control-plane.test', 'github.com'],
      githubAllowedRepositories: ['example/repo', 'invalid entry'],
      image,
    });
    const authorization = `Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;
    expect(f.createParams[0]?.networkPolicy).toEqual({
      allow: {
        'control-plane.test': [],
        'github.com': [
          {
            match: { path: { regex: '^/example/repo(?:\\.git)?/(?:info/refs|git-upload-pack)$' } },
            transform: [{ headers: { authorization } }],
          },
        ],
      },
    });
  });

  it('brokers read-only REST for allowed repos and rejects all other API paths', async () => {
    const f = makeBackend({ githubToken: 'gh-secret' });
    await f.backend.create({
      name: 'sandbox-1',
      region: 'hnd1',
      mounts: {},
      tags: {},
      timeoutMs: 60_000,
      ports: [8080],
      allowedDomains: ['api.github.com'],
      githubAllowedRepositories: ['example/repo', 'bad repo'],
      image,
    });
    expect(f.createParams[0]?.networkPolicy).toEqual({
      allow: {
        'api.github.com': [
          {
            match: {
              method: ['GET'],
              path: { regex: '^/repos/example/repo(?:/[a-zA-Z0-9_-]+)*/?$' },
            },
            transform: [{ headers: { authorization: 'Bearer gh-secret' } }],
          },
          { response: { statusCode: 403 } },
        ],
      },
    });
    const policy = f.createParams[0]?.networkPolicy as {
      allow: Record<string, Array<{ match?: { path?: { regex?: string } } }>>;
    };
    const path = new RegExp(policy.allow['api.github.com']?.[0]?.match?.path?.regex ?? '');
    expect(path.test('/repos/example/repo/issues/1')).toBe(true);
    for (const other of [
      '/repos/example/repo-other/issues',
      '/repos/example/repo/../private/issues',
      '/repos/example/repo/%2e%2e/private/issues',
      '/repos/example/repo%2f..%2fprivate/issues',
      '/graphql',
    ]) {
      expect(path.test(other)).toBe(false);
    }
  });

  it('sends GraphQL through a scope signed for the sandbox and allowed repositories', async () => {
    const f = makeBackend({ githubToken: 'gh-secret', controlPlaneUrl: 'https://cp.example' });
    await f.backend.create({
      name: 'sandbox-one',
      region: 'hnd1',
      mounts: {},
      tags: {},
      timeoutMs: 60_000,
      ports: [8080],
      allowedDomains: ['api.github.com'],
      githubAllowedRepositories: ['example/repo'],
      image,
    });
    const policy = f.createParams[0]?.networkPolicy as {
      allow: Record<string, Array<{ forwardURL?: string }>>;
    };
    const forwardUrl = policy.allow['api.github.com']?.[0]?.forwardURL;
    expect(forwardUrl).toMatch(/^https:\/\/cp\.example\/internal\/v1\/github-graphql\//);
    expect(forwardUrl).not.toContain('gh-secret');
    expect(
      verifyGithubProxyScope('gh-secret', forwardUrl!.split('/').at(-1)!, 'sandbox-one'),
    ).toEqual({ repositories: ['example/repo'], allowPrCreate: false });
    expect(verifyGithubProxyScope('gh-secret', forwardUrl!.split('/').at(-1)!, 'other')).toBeNull();
  });

  it('allows Git push only when explicitly enabled and only for the selected repository', () => {
    const readOnly = new RegExp(githubBrokeredRepositoryPathRegex('example/repo'));
    const writable = new RegExp(githubBrokeredRepositoryPathRegex('example/repo', true));
    expect(readOnly.test('/example/repo.git/git-receive-pack')).toBe(false);
    expect(writable.test('/example/repo.git/git-receive-pack')).toBe(true);
    expect(writable.test('/example/other.git/git-receive-pack')).toBe(false);
  });

  it('blocks uncredentialed opencode.ai paths when no brokered key is configured', async () => {
    const f = makeBackend();
    await f.backend.create({
      name: 'sandbox-1',
      region: 'hnd1',
      mounts: {},
      tags: {},
      timeoutMs: 60_000,
      ports: [8080],
      allowedDomains: ['opencode.ai'],
      image,
    });
    expect(f.createParams[0]?.networkPolicy).toEqual({
      allow: {
        'opencode.ai': [{ response: { statusCode: 403 } }],
      },
    });
  });

  it('requires an image and retrieves Sandboxes without resuming them', async () => {
    const f = makeBackend();
    await expect(
      f.backend.create({
        name: 'missing-image',
        region: 'hnd1',
        mounts: {},
        tags: {},
        timeoutMs: 60_000,
        ports: [],
      }),
    ).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: expect.stringContaining('SANDBOX_IMAGE'),
    });
    expect(f.createParams).toHaveLength(0);
    expect(await f.backend.get('missing')).toBeNull();
    await expect(f.backend.get('broken')).rejects.toMatchObject({
      code: 'PROVIDER_API_ERROR',
      status: 500,
      retryable: true,
    });
  });

  it('deletes a legacy persistent Sandbox rather than taking a snapshot on stop', async () => {
    const f = makeBackend();
    const handle = await f.backend.get('legacy');
    const sandbox = f.sandboxes.get('legacy');
    if (!handle || !sandbox) throw new Error('missing Sandbox fixture');
    sandbox.persistent = true;
    await handle.stop();
    expect(sandbox.stopCalls).toBe(0);
    expect(sandbox.deleteCalls).toEqual([{ deleteOrphanSnapshots: true }]);
  });

  it('bootstraps meta.json, starts the agent detached with env', async () => {
    const f = makeBackend();
    const handle = await f.backend.create({
      name: 'sandbox-1',
      region: 'hnd1',
      mounts: { '/vol': { drive: 'drive-1', mode: 'read-write' } },
      tags: {},
      timeoutMs: 60_000,
      ports: [8080],
      image,
    });
    const sandbox = f.sandboxes.get('sandbox-1');
    if (!sandbox) throw new Error('missing fake sdk sandbox');

    const outcome = await handle.bootstrap({
      ref: {
        sessionId: 'ses_1' as never,
        runtimeId: 'rtm_1' as never,
        generation: 1,
        sandboxName: 'sandbox-1',
        region: 'hnd1',
        agentPort: 8080,
      },
      bootstrap: {
        opencodeVersion: '2.6.7',
        runtimeToken: 'secret-token',
        controlPlaneUrl: 'https://cp.example.test',
        model: 'opencode-go/model',
      },
      source: null,
      expectedOpencodeSessionId: 'ses_opencode_1',
      clock: new ManualClock(),
      resolveEndpoint: () => handle.endpoint(8080),
    });
    expect(outcome.volumeKind).toBe('fresh');
    const meta = parseDriveMeta(sandbox.files.get(DRIVE_META_PATH) ?? '');
    expect(meta).toMatchObject({
      sessionId: 'ses_1',
      opencodeSessionId: 'ses_opencode_1',
      cloneState: 'ready',
    });
    expect(sandbox.commands).toHaveLength(1);
    expect(sandbox.commands[0]).toMatchObject({
      cmd: 'runtime-agent',
      detached: true,
      cwd: '/vol',
      env: {
        RUNTIME_TOKEN: 'secret-token',
        CONTROL_PLANE_URL: 'https://cp.example.test',
        OPENCODE_VERSION: '2.6.7',
      },
    });
  });

  it('lists snapshots, treats list errors distinctly, and deletes remaining snapshots', async () => {
    const f = makeBackend();
    f.snapshotState.push({ id: 'snap_1', status: 'created' }, { id: 'snap_2', status: 'deleted' });
    expect(await f.backend.listSnapshotsBySandboxName('sandbox-1')).toEqual([
      { id: 'snap_1', status: 'created' },
      { id: 'snap_2', status: 'deleted' },
    ]);
    await f.backend.deleteSnapshotsBySandboxName('sandbox-1');
    expect(f.deletedSnapshotIds).toEqual(['snap_1']);

    f.setSnapshotListError(apiError(503));
    await expect(f.backend.listSnapshotsBySandboxName('sandbox-1')).rejects.toMatchObject({
      code: 'SNAPSHOT_LIST_FAILED',
      status: 503,
      retryable: true,
    });
    f.setSnapshotListError(null);

    f.snapshotState.push({ id: 'snap_3', status: 'created' });
    f.setSnapshotDeleteError(apiError(500));
    await expect(f.backend.deleteSnapshotsBySandboxName('sandbox-1')).rejects.toMatchObject({
      code: 'PROVIDER_API_ERROR',
    });
  });

  it('maps stop, delete orphan snapshots, and extend timeout to SDK methods', async () => {
    const f = makeBackend();
    const handle = await f.backend.create({
      name: 'sandbox-1',
      region: 'hnd1',
      mounts: {},
      tags: {},
      timeoutMs: 60_000,
      ports: [8080],
      image,
    });
    await handle.extendTimeout(5_000);
    await handle.delete({ deleteOrphanSnapshots: true });
    const sandbox = f.sandboxes.get('sandbox-1');
    expect(sandbox?.extending).toEqual([5_000]);
    expect(sandbox?.deleteCalls).toEqual([{ deleteOrphanSnapshots: true }]);
  });
});

it('configures a stopped persistent Sandbox before resume and stops it without deleting', async () => {
  const sandbox = new FakeSdkSandbox('co-sbx-scoped-session', 'hnd1');
  sandbox.persistent = true;
  const snapshot = {
    id: 'snap_scoped',
    status: 'created' as const,
    sourceSessionId: sandbox.sessionId,
  };
  const events: unknown[] = [];
  let failResume = false;
  const backend = new VercelSandboxBackend({
    sandboxSdk: {
      async create(params) {
        events.push([
          'create',
          params?.persistent,
          params?.snapshotExpiration,
          params?.keepLastSnapshots,
        ]);
        return sandbox as unknown as Sandbox;
      },
      async get({ resume }) {
        events.push(['get', resume]);
        if (resume && failResume) throw apiError(410, 'snapshot_not_found');
        return sandbox as unknown as Sandbox;
      },
    },
  });
  const sdk = Object.assign(sandbox, {
    async update(config: unknown) {
      events.push(['update', config]);
    },
    async stop() {
      sandbox.status = 'stopped';
      sandbox.stopCalls += 1;
      return { snapshot };
    },
  });
  const params = {
    name: sdk.name,
    region: sdk.region,
    mounts: {},
    ports: [8080],
    image,
    tags: { generation: '2' },
    timeoutMs: 25_000,
    persistent: true,
  };
  const handle = await backend.create(params);
  expect(await handle.stopPreservingSnapshot()).toEqual(snapshot);
  expect(sandbox.stopCalls).toBe(1);
  expect(sandbox.deleteCalls).toEqual([]);
  await backend.resume(params, handle);
  expect(events).toEqual([
    ['create', true, 7 * 24 * 60 * 60 * 1000, { count: 1, deleteEvicted: true }],
    ['update', { timeout: 25_000, tags: { generation: '2' }, networkPolicy: 'deny-all' }],
    ['get', true],
  ]);
  failResume = true;
  await expect(backend.resume(params, handle)).rejects.toMatchObject({
    code: 'SANDBOX_SNAPSHOT_MISSING',
  });
});
