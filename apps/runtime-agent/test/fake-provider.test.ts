import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { generateRuntimeId, generateSessionId } from '@cloud-opencode/contracts';
import {
  DRIVE_META_PATH,
  createFakeProviders,
  parseDriveMeta,
} from '@cloud-opencode/runtime-provider';
import type { GitCommandRunner, GitCommandResult } from '../src/git-clone.js';
import {
  TEST_OPENCODE_SESSION_ID,
  createHarness,
  waitFor,
  type AgentHarness,
} from './support/harness.js';
import { MockOpenCodeServer } from './support/mock-opencode-server.js';

const harnesses: AgentHarness[] = [];

afterEach(async () => {
  while (harnesses.length > 0) {
    const harness = harnesses.pop();
    if (harness !== undefined) {
      await harness.dispose();
    }
  }
});

class CloneRunner implements GitCommandRunner {
  readonly calls: Array<{ args: readonly string[]; env: Record<string, string> }> = [];

  async run(
    _command: string,
    args: readonly string[],
    options: { cwd: string; env: Record<string, string> },
  ): Promise<GitCommandResult> {
    this.calls.push({ args: [...args], env: { ...options.env } });
    if (args[0] === 'clone') {
      const staging = args[args.length - 1]!;
      await mkdir(staging, { recursive: true });
      await writeFile(join(staging, 'README.md'), 'from fake provider bootstrap', 'utf8');
    }
    return { exitCode: 0 };
  }
}

describe('fake RuntimeProvider bootstrap compatibility', () => {
  it('consumes fake Provider meta/env, clones with staging rename, and becomes ready', async () => {
    const fixed = new Date('2026-12-19T00:00:00.000Z');
    const sessionId = generateSessionId(fixed);
    const runtimeId = generateRuntimeId(fixed);
    const sandboxName = `opencode-${sessionId}`;
    const volumeName = `drive-${sessionId}`;
    const { state, volumes, runtimes } = createFakeProviders();
    await volumes.create({ sessionId, name: volumeName, region: 'hnd1', maxSizeGiB: 1 });
    const handle = await runtimes.ensureRunning({
      ref: {
        sessionId,
        runtimeId,
        generation: 1,
        sandboxName,
        region: 'hnd1',
        agentPort: 8080,
      },
      volume: { sessionId, name: volumeName, region: 'hnd1' },
      timeoutMs: 60_000,
      bootstrap: {
        opencodeVersion: '2.6.4',
        runtimeToken: 'runtime-token-from-fake-provider',
        controlPlaneUrl: 'https://cp.invalid.example',
        opencodePort: 4096,
        model: 'opencode-go/glm-5',
        allowedModels: ['opencode-go/glm-5'],
        readinessTimeoutMs: 500,
        readinessPollIntervalMs: 10,
      },
      source: {
        type: 'git',
        url: 'https://github.com/owner/private-repo.git',
        ref: 'main',
      },
      expectedOpencodeSessionId: TEST_OPENCODE_SESSION_ID,
    });
    expect(handle.volumeKind).toBe('fresh');
    const rawMeta = state.readDriveFile(volumeName, DRIVE_META_PATH);
    expect(rawMeta).not.toBeNull();
    const meta = parseDriveMeta(rawMeta!);
    expect(meta).toMatchObject({
      sessionId,
      opencodeSessionId: TEST_OPENCODE_SESSION_ID,
      source: {
        type: 'git',
        url: 'https://github.com/owner/private-repo.git',
        ref: 'main',
      },
      cloneState: 'cloning',
    });

    const started = state.getSandbox(sandboxName)?.agentStarts[0];
    expect(started).toBeDefined();
    const env = started!.env;
    expect(env).toMatchObject({
      RUNTIME_SESSION_ID: sessionId,
      RUNTIME_ID: runtimeId,
      RUNTIME_GENERATION: '1',
      RUNTIME_TOKEN: 'runtime-token-from-fake-provider',
      OPENCODE_VERSION: '2.6.4',
      OPENCODE_DEFAULT_MODEL: 'opencode-go/glm-5',
      OPENCODE_ALLOWED_MODELS: 'opencode-go/glm-5',
      OPENCODE_DB: '/vol/home/.local/share/opencode/opencode.db',
    });
    expect(env.OPENCODE_PASSWORD).toEqual(expect.any(String));
    expect(env.OPENCODE_PASSWORD).not.toBe(env.RUNTIME_TOKEN);
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(Object.keys(env).some((key) => key.includes('SUPABASE'))).toBe(false);
    expect(Object.keys(env).some((key) => key.includes('DATABASE'))).toBe(false);

    const opencode = new MockOpenCodeServer({ password: env.OPENCODE_PASSWORD! });
    await opencode.start();
    const gitRunner = new CloneRunner();
    const harness = await createHarness({
      sessionId: env.RUNTIME_SESSION_ID,
      runtimeId: env.RUNTIME_ID,
      runtimeGeneration: Number(env.RUNTIME_GENERATION),
      runtimeToken: env.RUNTIME_TOKEN,
      mockOpencode: opencode,
      gitRunner,
      meta: {
        sessionId: meta.sessionId,
        opencodeSessionId: meta.opencodeSessionId,
        source: meta.source,
        cloneState: meta.cloneState,
      },
    });
    harnesses.push(harness);
    await harness.service.start();

    expect(gitRunner.calls).toHaveLength(2);
    const expectedStaging = harness.paths.stagingWorkspacePath(runtimeId);
    expect(gitRunner.calls[0]?.args).toEqual([
      'clone',
      '--',
      'https://github.com/owner/private-repo.git',
      expectedStaging,
    ]);
    expect(gitRunner.calls[1]?.args).toEqual([
      '-C',
      expectedStaging,
      'checkout',
      '--detach',
      'main',
    ]);
    expect(gitRunner.calls[0]?.env.GITHUB_TOKEN).toBeUndefined();
    expect(gitRunner.calls[0]?.env.RUNTIME_TOKEN).toBeUndefined();
    expect(await readFile(join(harness.paths.workspacePath, 'README.md'), 'utf8')).toBe(
      'from fake provider bootstrap',
    );
    const updatedMeta = parseDriveMeta(await readFile(harness.paths.metaPath, 'utf8'));
    expect(updatedMeta.cloneState).toBe('ready');
    expect(harness.service.getStatus()).toMatchObject({
      status: 'ready',
      ready: true,
      opencodeReady: true,
      cloneState: 'ready',
    });
    expect(harness.controlPlane.readyRequests).toHaveLength(1);
    expect(harness.controlPlane.readyRequests[0]).toMatchObject({
      sessionId,
      runtimeGeneration: 1,
      opencodeVersion: '2.6.4',
    });
    await waitFor(() => harness.opencode.setEventStreamsCount() === 1, {
      description: 'fake provider agent ready with event subscription',
    });
  });
});
