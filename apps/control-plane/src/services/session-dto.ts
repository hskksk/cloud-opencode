import {
  MessageSchema,
  RuntimeSchema,
  SessionSchema,
  TurnSchema,
  type Message,
  type Runtime,
  type Session,
  type Turn,
} from '@cloud-opencode/contracts';
import type {
  ManagedSessionRow,
  RuntimeRow,
  TurnRow,
  VolumeRow,
  SessionDetail,
} from '@cloud-opencode/db';

function iso(value: Date | null | undefined): string | null {
  if (!value) return null;
  return value.toISOString();
}

export function toVolumeDto(volume: VolumeRow) {
  return {
    id: volume.id,
    provider: 'vercel_drive' as const,
    ...(volume.maxSizeGib === null ? {} : { sizeGiB: volume.maxSizeGib }),
    expiresAt: null,
    lastPersistedAt: null,
  };
}

export function toRuntimeDto(runtime: RuntimeRow | null): Runtime {
  if (runtime === null || runtime.state === 'stopped') {
    return RuntimeSchema.parse({
      state: 'stopped',
      generation: null,
      sandboxSessionId: null,
      startedAt: null,
      lastActivityAt: null,
      idleDeadline: null,
      opencodeVersion: null,
    });
  }
  return RuntimeSchema.parse({
    state: runtime.state,
    generation: runtime.generation,
    sandboxSessionId: runtime.sandboxSessionId,
    startedAt: iso(runtime.agentStartedAt),
    lastActivityAt: iso(runtime.heartbeatAt),
    idleDeadline: iso(runtime.idleDeadline),
    opencodeVersion: runtime.opencodeVersion,
  });
}

export function toSessionDto(detail: SessionDetail): Session {
  const { session, volume, runtime } = detail;
  if (!volume) {
    throw new Error(`Session ${session.id} has no volume row`);
  }
  const model =
    session.modelProvider !== null && session.modelId !== null
      ? `${session.modelProvider}/${session.modelId}`
      : session.modelId;
  const source =
    session.repositoryUrl !== null
      ? {
          type: 'git' as const,
          url: session.repositoryUrl,
          ...(session.repositoryRef !== null ? { ref: session.repositoryRef } : {}),
        }
      : null;
  return SessionSchema.parse({
    id: session.id,
    ownerId: session.ownerId,
    title: session.title,
    phase: detail.phase,
    opencodeSessionId: session.opencodeSessionId,
    activeTurnId: session.activeTurnId,
    agent: session.agent,
    model,
    source,
    ...(session.environmentSnapshot && {
      environment: { id: session.environmentSnapshot.id, name: session.environmentSnapshot.name },
    }),
    ...(session.repositoryPreset && { repository: session.repositoryPreset }),
    network: { domains: session.networkAllowedDomains },
    volume: toVolumeDto(volume),
    runtime: toRuntimeDto(runtime),
    metadata: session.metadata,
    createdAt: session.createdAt.toISOString(),
    updatedAt: session.updatedAt.toISOString(),
    lastActivityAt: iso(session.lastActivityAt),
  });
}

export function toTurnDto(turn: TurnRow): Turn {
  const eventsUrl = `/v1/sessions/${turn.sessionId}/turns/${turn.id}/events`;
  return TurnSchema.parse({
    id: turn.id,
    sessionId: turn.sessionId,
    status: turn.status,
    inputText: turn.inputText,
    failureReason: turn.failureReason,
    lastSeq: turn.lastSeq < 0 ? 0 : turn.lastSeq,
    opencodeUserMessageId: turn.opencodeUserMessageId,
    opencodeAssistantMessageIds: turn.opencodeAssistantMessageIds,
    eventsUrl,
    createdAt: turn.createdAt.toISOString(),
    startedAt: iso(turn.startedAt),
    endedAt: iso(turn.endedAt),
  });
}

export function toMessageDto(message: Message): Message {
  return MessageSchema.parse(message);
}

export function sessionRowOrThrow(
  row: ManagedSessionRow | null | undefined,
  sessionId: string,
): ManagedSessionRow {
  if (!row) {
    throw new Error(`Session ${sessionId} not found after mutation`);
  }
  return row;
}
