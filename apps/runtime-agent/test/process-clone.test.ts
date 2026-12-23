import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { OpenCodeV2Adapter } from '@cloud-opencode/opencode-adapter';
import {
  parseDriveMeta,
  serializeDriveMeta,
  type DriveMeta,
} from '@cloud-opencode/runtime-provider';
import { parseRuntimeAgentConfig } from '../src/config.js';
import { buildOpencodeServeEnv } from '../src/main.js';
import { NodeDriveStore } from '../src/drive.js';
import { CloneError } from '../src/errors.js';
import {
  ensureWorkspaceFromMeta,
  type GitCommandRunner,
  type GitCommandResult,
} from '../src/git-clone.js';
import {
  OpenCodeProcessManager,
  buildOpenCodeChildEnv,
  waitForOpencodeReady,
  type ProcessSpawner,
  type SpawnedChildProcess,
} from '../src/opencode/process.js';
import { createDrivePaths } from '../src/paths.js';
import { MockOpenCodeServer } from '@cloud-opencode/opencode-adapter';

it('passes registered workspace variables to OpenCode without inheriting runtime-only variables', () => {
  const config = parseRuntimeAgentConfig({
    agentPort: 8080,
    sessionId: 'ses_EXAMPLE',
    runtimeId: 'rtm_EXAMPLE',
    runtimeGeneration: 1,
    runtimeToken: 'runtime-only',
    controlPlaneUrl: 'https://cp.example.test',
    opencodePassword: 'loopback-only',
  });
  const paths = createDrivePaths('/vol');
  const env = {
    PATH: '/usr/bin',
    RUNTIME_TOKEN: 'runtime-only',
    CLOUD_OPENCODE_WORKSPACE_VARIABLES: JSON.stringify({ APP_ENV: 'development' }),
  };
  const child = buildOpencodeServeEnv(config, paths, env);
  expect(child).toMatchObject({ APP_ENV: 'development', PATH: '/usr/bin', HOME: '/vol/home' });
  expect(child).not.toHaveProperty('RUNTIME_TOKEN');
  expect(child).not.toHaveProperty('CLOUD_OPENCODE_WORKSPACE_VARIABLES');
  expect(() =>
    buildOpencodeServeEnv(config, paths, {
      ...env,
      CLOUD_OPENCODE_WORKSPACE_VARIABLES: JSON.stringify({ OPENCODE_VERSION: 'override' }),
    }),
  ).toThrow();
});

const tempRoots: string[] = [];

afterEach(async () => {
  while (tempRoots.length > 0) {
    const root = tempRoots.pop();
    if (root !== undefined) {
      await rm(root, { recursive: true, force: true });
    }
  }
});

class FakeChild implements SpawnedChildProcess {
  readonly pid = 9876;
  readonly signals: Array<NodeJS.Signals | number | undefined> = [];
  autoExitOnSigterm = true;
  private exitListener: ((code: number | null, signal: NodeJS.Signals | null) => void) | null =
    null;
  private errorListener: ((error: Error) => void) | null = null;

  onExit(listener: (code: number | null, signal: NodeJS.Signals | null) => void): void {
    this.exitListener = listener;
  }

  onError(listener: (error: Error) => void): void {
    this.errorListener = listener;
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.signals.push(signal);
    if (signal === 'SIGTERM' && this.autoExitOnSigterm) {
      this.exitListener?.(0, null);
    } else if (signal === 'SIGKILL') {
      this.exitListener?.(null, 'SIGKILL');
    }
    return true;
  }

  emitExit(code: number | null, signal: NodeJS.Signals | null): void {
    this.exitListener?.(code, signal);
  }

  emitError(error: Error): void {
    this.errorListener?.(error);
  }
}

class CapturingSpawner implements ProcessSpawner {
  readonly calls: Array<{
    command: string;
    args: readonly string[];
    cwd: string;
    env: Record<string, string>;
  }> = [];
  readonly child = new FakeChild();

  spawn(
    command: string,
    args: readonly string[],
    options: { cwd: string; env: Record<string, string> },
  ): SpawnedChildProcess {
    this.calls.push({
      command,
      args: [...args],
      cwd: options.cwd,
      env: { ...options.env },
    });
    return this.child;
  }
}

describe('OpenCode serve process manager', () => {
  it('spawns pinned serve args on loopback with only loopback password and drive env', async () => {
    const spawner = new CapturingSpawner();
    const unexpected: string[] = [];
    const manager = new OpenCodeProcessManager({
      password: 'opencode-process-password',
      port: 4096,
      cwd: '/vol/workspace',
      opencodeEnv: {
        HOME: '/vol/home',
        PATH: '/usr/bin',
        OPENCODE_DB: '/vol/home/.local/share/opencode/opencode.db',
        RUNTIME_TOKEN: 'runtime-secret',
        GITHUB_TOKEN: 'github-secret',
        OPENCODE_GO_API_KEY: 'llm-secret',
        CONTROL_PLANE_URL: 'https://cp.example.test',
      },
      spawner,
      killTimeoutMs: 50,
      onUnexpectedExit: (info) => unexpected.push(info.reason),
    });
    manager.setUnexpectedExitListener((info) => unexpected.push(info.reason));
    manager.start();
    expect(manager.isRunning()).toBe(true);
    expect(manager.getPid()).toBe(9876);
    expect(spawner.calls).toHaveLength(1);
    const spawnCall = spawner.calls[0]!;
    expect(spawnCall.command).toBe('opencode');
    expect(spawnCall.args).toEqual(['serve', '--hostname', '127.0.0.1', '--port', '4096']);
    expect(spawnCall.cwd).toBe('/vol/workspace');
    expect(spawnCall.env).toMatchObject({
      HOME: '/vol/home',
      OPENCODE_PASSWORD: 'opencode-process-password',
      OPENCODE_DB: '/vol/home/.local/share/opencode/opencode.db',
      PATH: '/usr/bin',
    });
    expect(spawnCall.env.RUNTIME_TOKEN).toBeUndefined();
    expect(spawnCall.env.GITHUB_TOKEN).toBeUndefined();
    expect(spawnCall.env.OPENCODE_GO_API_KEY).toBeUndefined();
    expect(spawnCall.env.CONTROL_PLANE_URL).toBeUndefined();
    expect(JSON.stringify(spawnCall)).not.toContain('runtime-secret');

    spawner.child.emitExit(1, null);
    expect(manager.isRunning()).toBe(false);
    expect(unexpected).toEqual(['opencode_process_exited:1:null']);

    // Unexpected exit while stopped must not be reported again.
    manager.start();
    await manager.stop();
    expect(spawner.child.signals).toContain('SIGTERM');
    expect(unexpected).toHaveLength(1);
  });

  it('force kills a process that ignores SIGTERM', async () => {
    const spawner = new CapturingSpawner();
    spawner.child.autoExitOnSigterm = false;
    const manager = new OpenCodeProcessManager({
      password: 'password',
      port: 4096,
      cwd: '/vol/workspace',
      opencodeEnv: { HOME: '/vol/home', PATH: '/usr/bin' },
      spawner,
      killTimeoutMs: 10,
    });
    manager.start();
    await manager.stop();
    expect(spawner.child.signals).toContain('SIGTERM');
    expect(spawner.child.signals).toContain('SIGKILL');
    expect(manager.isRunning()).toBe(false);
  });

  it('waits for /api/info readiness and enforces the pinned version', async () => {
    const server = new MockOpenCodeServer({ password: 'ready-password' });
    await server.start();
    try {
      const adapter = new OpenCodeV2Adapter({
        baseUrl: server.baseUrl,
        password: server.password,
      });
      const ready = await waitForOpencodeReady(adapter, {
        timeoutMs: 500,
        pollIntervalMs: 5,
        isProcessRunning: () => true,
      });
      expect(ready.version).toBe('2.6.7');

      const wrongVersion = new OpenCodeV2Adapter({
        baseUrl: server.baseUrl,
        password: server.password,
        expectedServerVersion: '9.9.9',
      });
      await expect(
        waitForOpencodeReady(wrongVersion, {
          timeoutMs: 500,
          pollIntervalMs: 5,
          isProcessRunning: () => true,
        }),
      ).rejects.toMatchObject({ code: 'OPENCODE_VERSION_MISMATCH' });
    } finally {
      await server.close();
    }
  });

  it('filters forbidden secrets from child env regardless of caller input', () => {
    const env = buildOpenCodeChildEnv(
      {
        HOME: '/vol/home',
        RUNTIME_TOKEN: 'x',
        GITHUB_TOKEN: 'y',
        OPENCODE_PASSWORD: 'should-be-replaced',
      },
      'fresh-password',
    );
    expect(env).toEqual({ HOME: '/vol/home', OPENCODE_PASSWORD: 'fresh-password' });
  });
});

interface RecordedGitCall {
  command: string;
  args: readonly string[];
  cwd: string;
  env: Record<string, string>;
}

class FakeGitRunner implements GitCommandRunner {
  readonly calls: RecordedGitCall[] = [];
  exitCode = 0;
  onClone: ((stagingPath: string) => Promise<void> | void) | null = null;

  async run(
    command: string,
    args: readonly string[],
    options: { cwd: string; env: Record<string, string> },
  ): Promise<GitCommandResult> {
    this.calls.push({
      command,
      args: [...args],
      cwd: options.cwd,
      env: { ...options.env },
    });
    if (args[0] === 'clone' && this.exitCode === 0) {
      const staging = args[args.length - 1];
      if (staging !== undefined) {
        await mkdir(staging, { recursive: true });
        await writeFile(join(staging, 'README.md'), 'cloned', 'utf8');
        if (this.onClone !== null) {
          await this.onClone(staging);
        }
      }
    }
    return { exitCode: this.exitCode };
  }
}

async function createCloneFixture(metaOverride: Partial<DriveMeta> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'runtime-agent-clone-'));
  tempRoots.push(root);
  const paths = createDrivePaths(root);
  const store = new NodeDriveStore();
  await mkdir(paths.runtimeAgentDir, { recursive: true });
  await store.mkdir(paths.tmpDir);
  await store.mkdir(join(root, 'home'));
  const meta: DriveMeta = {
    schemaVersion: 1,
    sessionId: 'ses_clone_test',
    opencodeSessionId: null,
    source: { type: 'git', url: 'https://github.com/owner/repo.git', ref: 'release/tag-1' },
    cloneState: 'cloning',
    ...metaOverride,
  };
  await writeFile(paths.metaPath, serializeDriveMeta(meta), 'utf8');
  return { root, paths, store, meta };
}

describe('GitHub initial clone', () => {
  it('clones into operation staging, cleans same-operation staging, renames to workspace and marks meta ready', async () => {
    const { paths, store } = await createCloneFixture();
    const git = new FakeGitRunner();
    const staging = paths.stagingWorkspacePath('op_clone_1');
    // Interrupted staging from the same operation is removed before retrying.
    await store.mkdir(staging);
    await writeFile(join(staging, 'stale.txt'), 'stale', 'utf8');

    let stagingExistedAtClone = true;
    git.onClone = async (path) => {
      stagingExistedAtClone = await store.exists(join(path, 'stale.txt'));
    };
    const clockNow = () => new Date('2026-12-19T01:02:03.000Z');
    const updated = await ensureWorkspaceFromMeta({
      store,
      paths,
      expectedSessionId: 'ses_clone_test',
      operationId: 'op_clone_1',
      git,
      baseEnv: {
        PATH: '/usr/bin',
        GITHUB_TOKEN: 'ghp_should_never_reach_git',
        RUNTIME_TOKEN: 'runtime-secret',
        OPENCODE_PASSWORD: 'opencode-secret',
      },
      now: clockNow,
    });

    expect(stagingExistedAtClone).toBe(false);
    expect(updated).toMatchObject({
      cloneState: 'ready',
      updatedAt: '2026-12-19T01:02:03.000Z',
    });
    expect(await readFile(join(paths.workspacePath, 'README.md'), 'utf8')).toBe('cloned');
    expect(await store.exists(staging)).toBe(false);

    expect(git.calls).toHaveLength(2);
    expect(git.calls[0]).toMatchObject({
      command: 'git',
      args: ['clone', '--', 'https://github.com/owner/repo.git', staging],
    });
    expect(git.calls[1]).toMatchObject({
      command: 'git',
      args: ['-C', staging, 'checkout', '--detach', 'release/tag-1'],
    });
    for (const call of git.calls) {
      expect(call.env.HOME).toBe(join(paths.driveRoot, 'home'));
      expect(call.env.GIT_TERMINAL_PROMPT).toBe('0');
      expect(call.env.GITHUB_TOKEN).toBeUndefined();
      expect(call.env.RUNTIME_TOKEN).toBeUndefined();
      expect(call.env.OPENCODE_PASSWORD).toBeUndefined();
      expect(JSON.stringify(call)).not.toContain('ghp_should_never_reach_git');
    }
    const rawMeta = await readFile(paths.metaPath, 'utf8');
    expect(parseDriveMeta(rawMeta).cloneState).toBe('ready');
    expect(rawMeta).not.toContain('ghp_');
  });

  it('does not delete an unmarked workspace and marks needs_attention', async () => {
    const { paths, store } = await createCloneFixture();
    await store.mkdir(paths.workspacePath);
    await writeFile(join(paths.workspacePath, 'important.txt'), 'keep', 'utf8');
    const git = new FakeGitRunner();

    await expect(
      ensureWorkspaceFromMeta({
        store,
        paths,
        expectedSessionId: 'ses_clone_test',
        operationId: 'op_clone_2',
        git,
        now: () => new Date('2026-12-19T01:02:03.000Z'),
      }),
    ).rejects.toMatchObject({ code: 'VOLUME_NEEDS_ATTENTION' });

    expect(git.calls).toHaveLength(0);
    expect(await readFile(join(paths.workspacePath, 'important.txt'), 'utf8')).toBe('keep');
    expect(parseDriveMeta(await readFile(paths.metaPath, 'utf8')).cloneState).toBe(
      'needs_attention',
    );
  });

  it('keeps existing ready workspaces untouched and rejects mismatched or unsafe metadata', async () => {
    const { paths, store } = await createCloneFixture({ cloneState: 'ready' });
    await store.mkdir(paths.workspacePath);
    await writeFile(join(paths.workspacePath, 'keep.txt'), 'existing', 'utf8');
    const git = new FakeGitRunner();
    const meta = await ensureWorkspaceFromMeta({
      store,
      paths,
      expectedSessionId: 'ses_clone_test',
      operationId: 'op_clone_3',
      git,
      now: () => new Date('2026-12-19T01:02:03.000Z'),
    });
    expect(meta.cloneState).toBe('ready');
    expect(git.calls).toHaveLength(0);

    await expect(
      ensureWorkspaceFromMeta({
        store,
        paths,
        expectedSessionId: 'ses_other',
        operationId: 'op_clone_3',
        git,
        now: () => new Date(),
      }),
    ).rejects.toMatchObject({ code: 'VOLUME_META_SESSION_MISMATCH' });

    await writeFile(
      paths.metaPath,
      serializeDriveMeta({
        schemaVersion: 1,
        sessionId: 'ses_clone_test',
        opencodeSessionId: null,
        source: { type: 'git', url: 'https://user:token@github.com/owner/repo.git' },
        cloneState: 'cloning',
      }),
      'utf8',
    );
    await store.rm(paths.workspacePath, { recursive: true, force: true });
    await expect(
      ensureWorkspaceFromMeta({
        store,
        paths,
        expectedSessionId: 'ses_clone_test',
        operationId: 'op_clone_4',
        git,
        now: () => new Date(),
      }),
    ).rejects.toMatchObject({ code: 'VOLUME_META_INVALID' });
    expect(git.calls).toHaveLength(0);
  });

  it('reports clone failure without marking ready and without exposing secrets', async () => {
    const { paths, store } = await createCloneFixture();
    const git = new FakeGitRunner();
    git.exitCode = 128;
    let caught: unknown;
    try {
      await ensureWorkspaceFromMeta({
        store,
        paths,
        expectedSessionId: 'ses_clone_test',
        operationId: 'op_clone_fail',
        git,
        now: () => new Date('2026-12-19T01:02:03.000Z'),
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CloneError);
    expect(caught).toMatchObject({ code: 'REPOSITORY_CLONE_FAILED' });
    expect((caught as Error).message).toContain('exit 128');
    expect(parseDriveMeta(await readFile(paths.metaPath, 'utf8')).cloneState).toBe('cloning');
  });
});
