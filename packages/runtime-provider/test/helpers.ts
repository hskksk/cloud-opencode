import {
  generateRuntimeId,
  generateSessionId,
  type RuntimeGeneration,
  type RuntimeId,
  type SessionId,
} from '@cloud-opencode/contracts';
import { parseDriveMeta, serializeDriveMeta, type DriveMeta } from '../src/bootstrap.js';
import { DRIVE_META_PATH } from '../src/bootstrap.js';
import type { RuntimeClock } from '../src/clock.js';
import { createFakeProviders, type FakeProviderState } from '../src/fake.js';
import type {
  EnsureRuntimeInput,
  RuntimeBootstrapConfig,
  RuntimeRef,
  VolumeRef,
} from '../src/types.js';

export class ManualClock implements RuntimeClock {
  private currentMs: number;
  sleepCount = 0;
  onSleep: ((count: number) => void) | null = null;

  constructor(iso = '2026-12-19T00:00:00.000Z') {
    this.currentMs = Date.parse(iso);
  }

  now(): Date {
    return new Date(this.currentMs);
  }

  async sleep(ms: number): Promise<void> {
    this.currentMs += ms;
    this.sleepCount += 1;
    this.onSleep?.(this.sleepCount);
  }

  advance(ms: number): void {
    this.currentMs += ms;
  }
}

const FIXED_DATE = new Date('2026-12-19T00:00:00.000Z');

export function makeFixtures(clock: ManualClock = new ManualClock()) {
  const sessionId: SessionId = generateSessionId(FIXED_DATE);
  const sandboxName = `opencode-${sessionId}`;
  const volumeName = `drive-${sessionId}`;
  const region = 'hnd1';
  const agentPort = 8080;
  const { state, volumes, runtimes } = createFakeProviders({ clock });
  const volumeRef: VolumeRef = { sessionId, name: volumeName, region };

  function runtimeRef(
    generation: RuntimeGeneration,
    runtimeId: RuntimeId = generateRuntimeId(FIXED_DATE),
  ): RuntimeRef {
    return { sessionId, runtimeId, generation, sandboxName, region, agentPort };
  }

  function bootstrap(overrides: Partial<RuntimeBootstrapConfig> = {}): RuntimeBootstrapConfig {
    return {
      opencodeVersion: '2.6.4',
      runtimeToken: 'runtime-secret-token-value',
      controlPlaneUrl: 'https://control-plane.example.test',
      model: 'opencode-go/test-model',
      allowedModels: ['opencode-go/test-model'],
      readinessTimeoutMs: 1_000,
      readinessPollIntervalMs: 100,
      ...overrides,
    };
  }

  function ensureInput(
    ref: RuntimeRef,
    overrides: Partial<EnsureRuntimeInput> = {},
  ): EnsureRuntimeInput {
    return {
      ref,
      volume: volumeRef,
      timeoutMs: 60 * 60 * 1000,
      bootstrap: bootstrap(),
      ...overrides,
    };
  }

  async function withVolume() {
    await volumes.create({ sessionId, name: volumeName, region, maxSizeGiB: 1 });
    return volumeRef;
  }

  return {
    clock,
    state,
    volumes,
    runtimes,
    sessionId,
    sandboxName,
    volumeName,
    region,
    agentPort,
    volumeRef,
    runtimeRef,
    bootstrap,
    ensureInput,
    withVolume,
  };
}

export function getMeta(state: FakeProviderState, driveName: string): DriveMeta {
  const raw = state.readDriveFile(driveName, DRIVE_META_PATH);
  if (raw === null) throw new Error('meta.json missing');
  return parseDriveMeta(raw);
}

export function setMeta(state: FakeProviderState, driveName: string, meta: DriveMeta): void {
  state.seedDriveFile(driveName, DRIVE_META_PATH, serializeDriveMeta(meta));
}
