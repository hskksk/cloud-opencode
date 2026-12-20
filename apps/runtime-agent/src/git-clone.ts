import { spawn } from 'node:child_process';
import { GitSourceSchema } from '@cloud-opencode/contracts';
import type { DriveStore } from './drive.js';
import { CloneError } from './errors.js';
import { readDriveMeta, writeDriveMeta, type DriveMeta } from './meta.js';
import type { DrivePaths } from './paths.js';

export interface GitCommandResult {
  readonly exitCode: number;
}

export interface GitCommandRunner {
  run(
    command: string,
    args: readonly string[],
    options: { cwd: string; env: Record<string, string> },
  ): Promise<GitCommandResult>;
}

export class NodeGitCommandRunner implements GitCommandRunner {
  async run(
    command: string,
    args: readonly string[],
    options: { cwd: string; env: Record<string, string> },
  ): Promise<GitCommandResult> {
    return new Promise<GitCommandResult>((resolve, reject) => {
      const child = spawn(command, [...args], {
        cwd: options.cwd,
        env: options.env,
        stdio: ['ignore', 'ignore', 'ignore'],
      });
      child.once('error', (error) => reject(error));
      child.once('exit', (code) => resolve({ exitCode: code ?? 1 }));
    });
  }
}

function safeSegment(value: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(value) || value === '.' || value === '..') {
    throw new CloneError('REPOSITORY_CLONE_FAILED', 'Invalid clone staging identifier');
  }
  return value;
}

function buildGitEnv(paths: DrivePaths, baseEnv: NodeJS.ProcessEnv): Record<string, string> {
  // Never expose runtime/CP/GitHub/LLM credentials to git. Token brokering happens at egress.
  const env: Record<string, string> = {
    PATH: baseEnv.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: `${paths.driveRoot}/home`,
    GIT_TERMINAL_PROMPT: '0',
  };
  return env;
}

async function failNeedsAttention(
  store: DriveStore,
  paths: DrivePaths,
  meta: DriveMeta,
  now: () => Date,
  message: string,
): Promise<never> {
  const updated: DriveMeta = {
    ...meta,
    cloneState: 'needs_attention',
    updatedAt: now().toISOString(),
  };
  await writeDriveMeta(store, paths, updated);
  throw new CloneError('VOLUME_NEEDS_ATTENTION', message);
}

/**
 * Initializes /vol/workspace from meta.json on first Runtime startup.
 * A clone goes to tmp/workspace-<operationId>, then atomically renames into /vol/workspace.
 * A workspace without a completed clone marker is never deleted automatically.
 */
export async function ensureWorkspaceFromMeta(options: {
  store: DriveStore;
  paths: DrivePaths;
  expectedSessionId: string;
  operationId: string;
  git: GitCommandRunner;
  baseEnv?: NodeJS.ProcessEnv;
  now: () => Date;
}): Promise<DriveMeta> {
  const { store, paths, operationId, git, now } = options;
  const meta = await readDriveMeta(store, paths);
  if (meta.sessionId !== options.expectedSessionId) {
    throw new CloneError(
      'VOLUME_META_SESSION_MISMATCH',
      'meta.json belongs to a different session',
    );
  }

  if (meta.cloneState === 'needs_attention') {
    throw new CloneError('VOLUME_NEEDS_ATTENTION', 'Drive metadata requires manual attention');
  }

  const workspaceExists = await store.exists(paths.workspacePath);

  if (meta.cloneState === 'ready') {
    if (workspaceExists) {
      return meta;
    }
    if (meta.source !== null) {
      return failNeedsAttention(
        store,
        paths,
        meta,
        now,
        'workspace is missing even though cloneState is ready',
      );
    }
    await store.mkdir(paths.workspacePath);
    return meta;
  }

  // cloneState === 'cloning'
  if (workspaceExists) {
    return failNeedsAttention(
      store,
      paths,
      meta,
      now,
      'workspace exists without a completed clone marker',
    );
  }
  if (meta.source === null) {
    await store.mkdir(paths.workspacePath);
    const ready: DriveMeta = {
      ...meta,
      cloneState: 'ready',
      updatedAt: now().toISOString(),
    };
    await writeDriveMeta(store, paths, ready);
    return ready;
  }

  let source;
  try {
    source = GitSourceSchema.parse(meta.source);
  } catch (error) {
    throw new CloneError(
      'VOLUME_META_INVALID',
      'meta.json source is not an allowed GitHub source',
      {
        cause: error,
      },
    );
  }
  if (source.ref !== undefined && (source.ref.startsWith('-') || source.ref.includes('\0'))) {
    throw new CloneError('REPOSITORY_CLONE_FAILED', 'Unsafe Git ref');
  }

  const stagingId = safeSegment(operationId);
  const stagingPath = paths.stagingWorkspacePath(stagingId);
  const gitEnv = buildGitEnv(paths, options.baseEnv ?? {});
  const cwd = paths.runtimeAgentDir;
  await store.mkdir(paths.tmpDir);

  // Same-operation retry removes only its own interrupted staging directory.
  if (await store.exists(stagingPath)) {
    await store.rm(stagingPath, { recursive: true, force: true });
  }

  const cloneArgs = ['clone', '--', source.url, stagingPath];
  let cloneResult: GitCommandResult;
  try {
    cloneResult = await git.run('git', cloneArgs, { cwd, env: gitEnv });
  } catch (error) {
    throw new CloneError('REPOSITORY_CLONE_FAILED', 'git clone failed to start', {
      cause: error,
    });
  }
  if (cloneResult.exitCode !== 0) {
    throw new CloneError(
      'REPOSITORY_CLONE_FAILED',
      `git clone failed (exit ${cloneResult.exitCode})`,
    );
  }
  if (!(await store.exists(stagingPath))) {
    throw new CloneError('REPOSITORY_CLONE_FAILED', 'git clone did not create staging directory');
  }

  if (source.ref !== undefined) {
    const checkoutResult = await git.run(
      'git',
      ['-C', stagingPath, 'checkout', '--detach', source.ref],
      { cwd, env: gitEnv },
    );
    if (checkoutResult.exitCode !== 0) {
      throw new CloneError(
        'REPOSITORY_CLONE_FAILED',
        `git checkout failed (exit ${checkoutResult.exitCode})`,
      );
    }
  }

  if (await store.exists(paths.workspacePath)) {
    // Defensive recheck: never auto-delete a workspace that appeared concurrently.
    return failNeedsAttention(
      store,
      paths,
      meta,
      now,
      'workspace appeared before clone rename; refusing to overwrite',
    );
  }
  await store.rename(stagingPath, paths.workspacePath);

  const ready: DriveMeta = {
    ...meta,
    cloneState: 'ready',
    updatedAt: now().toISOString(),
  };
  await writeDriveMeta(store, paths, ready);
  return ready;
}
