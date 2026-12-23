import type { RuntimeGeneration, RuntimeId, SessionId, GitSource } from '@cloud-opencode/contracts';
import type { ManagedSessionRow, RuntimeRow, VolumeRow } from '@cloud-opencode/db';
import type {
  EnsureRuntimeInput,
  RuntimeBootstrapConfig,
  RuntimeRef,
  VolumeRef,
} from '@cloud-opencode/runtime-provider';
import { deriveRuntimeToken, type ControlPlaneConfig } from '../config.js';
import { selectionCatalog } from './catalog.js';
import { driveNameForSession, sandboxNameForSession } from './runtime-service.js';

export function volumeNameForVolume(sessionId: string, volume: VolumeRow): string {
  return volume.providerRef ?? driveNameForSession(sessionId);
}

export function buildVolumeRef(sessionId: string, volume: VolumeRow): VolumeRef {
  return {
    sessionId: sessionId as SessionId,
    name: volumeNameForVolume(sessionId, volume),
    region: volume.region,
  };
}

export function buildRuntimeRef(
  sessionId: string,
  runtime: RuntimeRow,
  volume: VolumeRow,
  config: ControlPlaneConfig,
): RuntimeRef {
  return {
    sessionId: sessionId as SessionId,
    runtimeId: runtime.id as RuntimeId,
    generation: runtime.generation as RuntimeGeneration,
    sandboxName: runtime.sandboxName ?? sandboxNameForSession(sessionId),
    region: volume.region,
    agentPort: config.agentPort,
  };
}

export function buildBootstrapConfig(
  session: ManagedSessionRow,
  sessionId: string,
  generation: number,
  config: ControlPlaneConfig,
): RuntimeBootstrapConfig {
  const model =
    session.modelProvider !== null && session.modelId !== null
      ? `${session.modelProvider}/${session.modelId}`
      : (selectionCatalog(config).defaults.model ?? undefined);
  return {
    opencodeVersion: config.opencodeVersion,
    runtimeToken: deriveRuntimeToken(config.runtimeTokenSecret, sessionId, generation),
    controlPlaneUrl: config.controlPlaneUrl,
    ...(model ? { model } : {}),
    allowedModels: [...config.allowedModels],
    ...(config.runtimeArchiveTimeoutMs === undefined
      ? {}
      : {
          extraEnv: { RUNTIME_ARCHIVE_TIMEOUT_MS: String(config.runtimeArchiveTimeoutMs) },
        }),
    ...(session.environmentSnapshot && {
      workspaceVariables: session.environmentSnapshot.variables,
    }),
    readinessTimeoutMs: 60_000,
    readinessPollIntervalMs: 200,
  };
}

export function buildGitSource(session: ManagedSessionRow): GitSource | null {
  if (session.repositoryUrl === null) return null;
  return {
    type: 'git',
    url: session.repositoryUrl,
    ...(session.repositoryRef !== null ? { ref: session.repositoryRef } : {}),
  };
}

export function buildEnsureRuntimeInput(input: {
  config: ControlPlaneConfig;
  session: ManagedSessionRow;
  runtime: RuntimeRow;
  volume: VolumeRow;
}): EnsureRuntimeInput {
  const { config, session, runtime, volume } = input;
  const source = buildGitSource(session);
  const environment = session.environmentSnapshot;
  const allowedDomains = environment
    ? [
        ...new Set([
          new URL(config.controlPlaneUrl).hostname,
          'opencode.ai',
          ...(source ? ['github.com'] : []),
          ...session.networkAllowedDomains.map((domain) => domain.toLowerCase()),
        ]),
      ]
    : undefined;
  return {
    ref: buildRuntimeRef(session.id, runtime, volume, config),
    volume: buildVolumeRef(session.id, volume),
    timeoutMs: environment?.sandbox.timeoutMs ?? config.sandboxTimeoutMs,
    ...(environment?.sandbox.vcpus !== undefined && { vcpus: environment.sandbox.vcpus }),
    ...(allowedDomains && { allowedDomains }),
    bootstrap: buildBootstrapConfig(session, session.id, runtime.generation, config),
    ...(source ? { source } : {}),
    ...(session.opencodeSessionId ? { expectedOpencodeSessionId: session.opencodeSessionId } : {}),
  };
}
