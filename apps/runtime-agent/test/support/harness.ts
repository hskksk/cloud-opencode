import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  OpenCodeV2Adapter,
  type OpenCodeV2Event,
  type OpenCodePermissionRule,
} from '@cloud-opencode/opencode-adapter';
import { serializeDriveMeta, type DriveMeta } from '@cloud-opencode/runtime-provider';
import type { Hono } from 'hono';
import { parseRuntimeAgentConfig, type RuntimeAgentConfig } from '../../src/config.js';
import type { GitCommandRunner } from '../../src/git-clone.js';
import { ControlPlaneHttpClient } from '../../src/cp/client.js';
import { NodeDriveStore } from '../../src/drive.js';
import type { OpenCodeProcessController } from '../../src/opencode/process.js';
import { createDrivePaths, type DrivePaths } from '../../src/paths.js';
import { createInternalApp } from '../../src/routes/internal.js';
import { RuntimeAgentService } from '../../src/services/runtime-agent.js';
import { FakeControlPlaneServer } from './fake-control-plane.js';
import { MockOpenCodeServer } from '@cloud-opencode/opencode-adapter';

export class TestClock {
  private currentMs: number;

  constructor(iso = '2026-12-19T00:00:00.000Z') {
    this.currentMs = Date.parse(iso);
  }

  now = (): Date => new Date(this.currentMs);

  advance(ms: number): void {
    this.currentMs += ms;
  }
}

export class FakeOpencodeProcess implements OpenCodeProcessController {
  running = false;
  stoppedCount = 0;
  exitListener: ((info: { reason: string }) => void) | null = null;
  readonly order: string[];
  onStop: (() => void) | null = null;

  constructor(order: string[]) {
    this.order = order;
  }

  start(): void {
    this.running = true;
    this.order.push('opencode.start');
  }

  async stop() {
    this.running = false;
    this.stoppedCount += 1;
    this.onStop?.();
    this.order.push('opencode.stop');
    return { processExited: true, forced: false };
  }

  isRunning(): boolean {
    return this.running;
  }

  getPid(): number | undefined {
    return this.running ? 4242 : undefined;
  }

  setUnexpectedExitListener(listener: (info: { reason: string }) => void): void {
    this.exitListener = listener;
  }
}

export const TEST_SESSION_ID = 'ses_runtimeagenttest';
export const TEST_RUNTIME_ID = 'rtm_runtimeagenttest';
export const TEST_RUNTIME_TOKEN = 'runtime-token-test-secret';
export const TEST_OPENCODE_SESSION_ID = 'ses_opencode_test_1';

export interface HarnessOptions {
  readonly config?: Record<string, unknown>;
  readonly driveRoot?: string;
  readonly meta?: Partial<DriveMeta>;
  readonly seedTurns?: Record<string, unknown>;
  readonly mockOpencode?: MockOpenCodeServer;
  readonly fakeControlPlane?: FakeControlPlaneServer;
  readonly clock?: TestClock;
  readonly permissions?: readonly OpenCodePermissionRule[];
  readonly withClonedWorkspace?: boolean;
  readonly gitRunner?: GitCommandRunner;
  readonly sessionId?: string;
  readonly runtimeId?: string;
  readonly runtimeGeneration?: number;
  readonly runtimeToken?: string;
}

export interface AgentHarness {
  readonly tempRoot: string;
  readonly paths: DrivePaths;
  readonly store: NodeDriveStore;
  readonly clock: TestClock;
  readonly config: RuntimeAgentConfig;
  readonly adapter: OpenCodeV2Adapter;
  readonly opencode: MockOpenCodeServer;
  readonly controlPlane: FakeControlPlaneServer;
  readonly process: FakeOpencodeProcess;
  readonly order: string[];
  readonly service: RuntimeAgentService;
  readonly app: Hono;
  api(
    method: string,
    path: string,
    body?: unknown,
    headers?: Record<string, string>,
  ): Promise<Response>;
  dispose(): Promise<void>;
}

export async function createHarness(options: HarnessOptions = {}): Promise<AgentHarness> {
  const tempRoot = options.driveRoot ?? (await mkdtemp(join(tmpdir(), 'runtime-agent-test-')));
  const clock = options.clock ?? new TestClock();
  const order: string[] = [];
  const sessionId = options.sessionId ?? TEST_SESSION_ID;
  const runtimeId = options.runtimeId ?? TEST_RUNTIME_ID;
  const runtimeGeneration = options.runtimeGeneration ?? 1;
  const runtimeToken = options.runtimeToken ?? TEST_RUNTIME_TOKEN;
  const opencode = options.mockOpencode ?? new MockOpenCodeServer({ password: 'mock-password' });
  if (options.mockOpencode === undefined) {
    await opencode.start();
  }
  const controlPlane =
    options.fakeControlPlane ??
    new FakeControlPlaneServer({
      runtimeId,
      runtimeToken,
    });
  if (options.fakeControlPlane === undefined) {
    await controlPlane.start();
  }

  const config = parseRuntimeAgentConfig({
    driveRoot: tempRoot,
    agentPort: 18080,
    sessionId,
    runtimeId,
    runtimeGeneration,
    runtimeToken,
    controlPlaneUrl: controlPlane.baseUrl,
    opencodePassword: opencode.password,
    opencodePort: 4096,
    opencodeVersion: '2.6.7',
    opencodeAllowedModels: ['opencode-go/glm-5'],
    heartbeatIntervalMs: 100_000,
    idleTimeoutMs: 60_000,
    callbackTimeoutMs: 2_000,
    callbackMaxAttempts: 4,
    callbackRetryDelayMs: 5,
    readyTimeoutMs: 3_000,
    readyPollIntervalMs: 10,
    eventReconnectDelayMs: 10,
    eventBatchDelayMs: 5,
    eventBatchMaxEvents: 100,
    eventBatchMaxBytes: 256 * 1024,
    shutdownPromptGraceMs: 5,
    shutdownKillTimeoutMs: 50,
    terminalSyncMaxAttempts: 3,
    terminalSyncRetryDelayMs: 5,
    quarantineMaxPolls: 2,
    quarantinePollIntervalMs: 2,
    autoHeartbeat: false,
    ...(options.config ?? {}),
  });

  const paths = createDrivePaths(tempRoot);
  const store = new NodeDriveStore();
  await mkdir(paths.runtimeAgentDir, { recursive: true });
  await mkdir(paths.turnsDir, { recursive: true });
  await mkdir(paths.ackDir, { recursive: true });
  await mkdir(paths.tmpDir, { recursive: true });
  const meta: DriveMeta = {
    schemaVersion: 1,
    sessionId,
    opencodeSessionId: null,
    source: null,
    cloneState: 'ready',
    updatedAt: clock.now().toISOString(),
    ...(options.meta ?? {}),
  };
  if (!(meta.cloneState === 'cloning' && meta.source !== null && !options.withClonedWorkspace)) {
    await mkdir(paths.workspacePath, { recursive: true });
  }
  await writeFile(paths.metaPath, serializeDriveMeta(meta), 'utf8');
  if (options.seedTurns !== undefined) {
    for (const [turnId, state] of Object.entries(options.seedTurns)) {
      const dir = paths.turnDir(turnId);
      await mkdir(dir, { recursive: true });
      await writeFile(paths.turnStatePath(turnId), `${JSON.stringify(state)}\n`, 'utf8');
    }
  }

  const adapter = new OpenCodeV2Adapter({
    baseUrl: opencode.baseUrl,
    password: opencode.password,
    defaultDirectory: paths.workspacePath,
    expectedServerVersion: '2.6.7',
    allowedModels: ['opencode-go/glm-5'],
  });
  const process = new FakeOpencodeProcess(order);
  const client = new ControlPlaneHttpClient({
    baseUrl: controlPlane.baseUrl,
    runtimeId,
    runtimeToken,
    timeoutMs: 2_000,
  });
  const service = new RuntimeAgentService(config, {
    store,
    adapter,
    opencodeProcess: process,
    controlPlane: client,
    now: clock.now,
    ...(options.gitRunner === undefined ? {} : { gitRunner: options.gitRunner }),
    ...(options.permissions === undefined ? {} : { sessionPermissions: options.permissions }),
    onFinalize: () => {
      order.push('agent.finalize');
    },
  });
  const app = createInternalApp(service, runtimeToken);

  const api = (
    method: string,
    path: string,
    body?: unknown,
    headers?: Record<string, string>,
  ): Promise<Response> => {
    return Promise.resolve(
      app.request(path, {
        method,
        headers: {
          authorization: `Bearer ${runtimeToken}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(headers ?? {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  };

  const harness: AgentHarness = {
    tempRoot,
    paths,
    store,
    clock,
    config,
    adapter,
    opencode,
    controlPlane,
    process,
    order,
    service,
    app,
    api,
    async dispose() {
      try {
        await service.finalizeShutdown();
      } catch {
        // best-effort cleanup
      }
      if (options.mockOpencode === undefined) {
        await opencode.close();
      }
      if (options.fakeControlPlane === undefined) {
        await controlPlane.close();
      }
      if (options.driveRoot === undefined) {
        await rm(tempRoot, { recursive: true, force: true });
      }
    },
  };
  return harness;
}

export async function startHarness(options: HarnessOptions = {}): Promise<AgentHarness> {
  const harness = await createHarness(options);
  await harness.service.start();
  return harness;
}

export async function waitFor<T>(
  predicate: () => T | Promise<T>,
  options: { timeoutMs?: number; intervalMs?: number; description?: string } = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 3_000;
  const intervalMs = options.intervalMs ?? 5;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) {
      return value;
    }
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for ${options.description ?? 'condition'}`);
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, intervalMs);
    });
  }
}

let eventCounter = 0;

export function makeOpencodeEvent(input: {
  readonly type: string;
  readonly sessionId?: string;
  readonly id?: string;
  readonly data?: Record<string, unknown>;
  readonly durableSeq?: number;
  readonly aggregateID?: string;
  readonly created?: number;
  readonly metadata?: Record<string, unknown>;
}): OpenCodeV2Event {
  eventCounter += 1;
  const sessionId = input.sessionId ?? TEST_OPENCODE_SESSION_ID;
  const event: Record<string, unknown> = {
    id: input.id ?? `evt_test_${eventCounter}`,
    created: input.created ?? 1766000000000 + eventCounter,
    metadata: input.metadata ?? {},
    type: input.type,
    ...(input.durableSeq === undefined
      ? {}
      : {
          durable: {
            aggregateID: input.aggregateID ?? sessionId,
            seq: input.durableSeq,
            version: 1,
          },
        }),
    location: { directory: '/vol/workspace' },
    data: {
      sessionID: sessionId,
      ...(input.data ?? {}),
    },
  };
  return event as unknown as OpenCodeV2Event;
}
