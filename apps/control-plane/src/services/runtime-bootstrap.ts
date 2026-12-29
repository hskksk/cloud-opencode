import {
  ScopedTurnBootstrapSchema,
  type RuntimeGeneration,
  type RuntimeId,
  type SessionId,
  type GitSource,
} from '@cloud-opencode/contracts';
import type { ManagedSessionRow, RuntimeRow, TurnRow, VolumeRow } from '@cloud-opencode/db';
import type {
  BootstrapExistingInput,
  EnsureRuntimeInput,
  RuntimeBootstrapConfig,
  RuntimeRef,
  VolumeRef,
} from '@cloud-opencode/runtime-provider';
import { ProviderError } from '@cloud-opencode/runtime-provider';
import { deriveRuntimeToken, type ControlPlaneConfig } from '../config.js';
import { driveNameForSession, sandboxNameForSession } from './runtime-service.js';

export const OPENCODE_API_KEY_PLACEHOLDER = 'brokered-by-egress';
export const GH_TOKEN_PLACEHOLDER = 'brokered-by-egress';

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
      : (config.defaultModel ?? undefined);
  const githubApiEnabled =
    !!config.githubToken && buildGithubAllowedRepositories(session, config).length > 0;
  return {
    opencodeVersion: config.opencodeVersion,
    runtimeToken: deriveRuntimeToken(config.runtimeTokenSecret, sessionId, generation),
    controlPlaneUrl: config.controlPlaneUrl,
    ...(model ? { model } : {}),
    allowedModels: [...config.allowedModels],
    ...(config.opencodeGoApiKey || githubApiEnabled
      ? {
          extraEnv: {
            ...(config.opencodeGoApiKey ? { OPENCODE_API_KEY: OPENCODE_API_KEY_PLACEHOLDER } : {}),
            ...(githubApiEnabled ? { GH_TOKEN: GH_TOKEN_PLACEHOLDER } : {}),
          },
        }
      : {}),
    readinessTimeoutMs: 60_000,
    readinessPollIntervalMs: 200,
  };
}

export function buildGithubAllowedRepositories(
  session: ManagedSessionRow,
  config: ControlPlaneConfig,
): string[] {
  const ownerId = typeof session.ownerId === 'string' ? session.ownerId : null;
  return [
    ...new Set([
      ...(config.githubAllowedRepositories['*'] ?? []),
      ...(ownerId === null ? [] : (config.githubAllowedRepositories[ownerId] ?? [])),
    ]),
  ];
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
  const githubAllowedRepositories = buildGithubAllowedRepositories(session, config);
  const allowedDomains = [
    ...new Set([
      new URL(config.controlPlaneUrl).hostname.toLowerCase(),
      'opencode.ai',
      'github.com',
      ...(config.githubToken && githubAllowedRepositories.length ? ['api.github.com'] : []),
    ]),
  ];
  return {
    ref: buildRuntimeRef(session.id, runtime, volume, config),
    volume: buildVolumeRef(session.id, volume),
    timeoutMs: config.sandboxTimeoutMs,
    allowedDomains,
    ...(githubAllowedRepositories.length === 0 ? {} : { githubAllowedRepositories }),
    ...(config.sandboxImage ? { image: config.sandboxImage } : {}),
    bootstrap: buildBootstrapConfig(session, session.id, runtime.generation, config),
    ...(source ? { source } : {}),
    ...(session.opencodeSessionId ? { expectedOpencodeSessionId: session.opencodeSessionId } : {}),
  };
}

export function buildScopedRuntimeInput(
  input: Parameters<typeof buildEnsureRuntimeInput>[0],
): EnsureRuntimeInput {
  if (!input.runtime.sandboxName || !input.volume.providerRef) {
    throw new ProviderError('INVALID_ARGUMENT', 'Scoped Sandbox and Drive names must be reserved');
  }
  return buildEnsureRuntimeInput(input);
}

export function buildScopedBootstrapInput(
  input: Parameters<typeof buildEnsureRuntimeInput>[0],
): BootstrapExistingInput {
  const scoped = buildScopedRuntimeInput(input);
  const sandboxSessionId = input.runtime.sandboxSessionId;
  if (!sandboxSessionId) {
    throw new ProviderError('INVALID_ARGUMENT', 'Scoped Sandbox session ID must be confirmed');
  }
  return {
    ...scoped,
    ref: {
      ...scoped.ref,
      ownership: { sandboxSessionId, driveName: scoped.volume.name },
    },
  };
}

export function buildScopedTurnBootstrapInput(
  input: Parameters<typeof buildEnsureRuntimeInput>[0] & { turn: TurnRow; recoveryTurn?: TurnRow },
): BootstrapExistingInput {
  const scoped = buildScopedBootstrapInput(input);
  const { session, turn, recoveryTurn } = input;
  if (
    turn.executionMode !== 'scoped' ||
    turn.sessionId !== session.id ||
    turn.runtimeId !== input.runtime.id ||
    turn.runtimeGeneration !== input.runtime.generation ||
    !turn.deadlineAt ||
    !session.opencodeSessionId ||
    (session.recoverTurnId !== null && recoveryTurn?.id !== session.recoverTurnId) ||
    (recoveryTurn &&
      (recoveryTurn.sessionId !== session.id || recoveryTurn.runtimeGeneration === null))
  ) {
    throw new ProviderError(
      'INVALID_ARGUMENT',
      'Scoped bootstrap does not match the reserved Turn',
    );
  }
  const scopedTurn = ScopedTurnBootstrapSchema.parse({
    turnId: turn.id,
    deadlineAt: turn.deadlineAt.toISOString(),
    opencodeSessionId: session.opencodeSessionId,
    dbDirty: session.dbDirty,
    ...(session.dbDirty ? { expectedCursor: session.opencodeDurableCursor } : {}),
    ...(recoveryTurn
      ? {
          recoveryTarget: {
            turnId: recoveryTurn.id,
            runtimeGeneration: recoveryTurn.runtimeGeneration,
            opencodeUserMessageId: recoveryTurn.opencodeUserMessageId,
            startCursor: recoveryTurn.opencodeStartCursor,
            lastAcknowledgedAgentSeq: recoveryTurn.lastAgentSeq,
          },
        }
      : {}),
  });
  return { ...scoped, bootstrap: { ...scoped.bootstrap, scopedTurn } };
}
