import { z } from 'zod';
import { MetadataSchema, ModelRefSchema, NetworkPolicySchema, Rfc3339Schema } from './common.js';
import { SessionIdSchema, TurnIdSchema } from './id-schemas.js';
import { OpencodeEventEnvelopeSchema } from './opencode.js';
import { GitSourceSchema, PresetIdSchema, PresetReferenceSchema } from './session-presets.js';
export * from './session-presets.js';

// Keep these literals aligned with docs/openapi.yaml components.schemas.
export const SESSION_PHASES = [
  'provisioning',
  'stopped',
  'starting',
  'idle',
  'busy',
  'stopping',
  'deleting',
  'error',
] as const;
export const SessionPhaseSchema = z.enum(SESSION_PHASES);
export type SessionPhase = z.infer<typeof SessionPhaseSchema>;

export const RUNTIME_STATES = [
  'stopped',
  'starting',
  'ready',
  'busy',
  'stopping',
  'error',
] as const;
export const RuntimeStateSchema = z.enum(RUNTIME_STATES);
export type RuntimeState = z.infer<typeof RuntimeStateSchema>;

export const TURN_STATUSES = [
  'pending',
  'running',
  'aborting',
  'completed',
  'failed',
  'aborted',
] as const;
export const TurnStatusSchema = z.enum(TURN_STATUSES);
export type TurnStatus = z.infer<typeof TurnStatusSchema>;

export const FAILURE_REASONS = [
  'runtime_start_failed',
  'runtime_crashed',
  'runtime_lifetime_exceeded',
  'llm_error',
  'turn_timeout',
  'journal_sync_failed',
  'repository_clone_failed',
  'internal_error',
] as const;
export const FailureReasonSchema = z.enum(FAILURE_REASONS);
export type FailureReason = z.infer<typeof FailureReasonSchema>;

export const VolumeSchema = z.strictObject({
  id: z.string(),
  provider: z.literal('vercel_drive'),
  sizeGiB: z.number().int().min(1).nullable().optional(),
  expiresAt: Rfc3339Schema.nullable(),
  lastPersistedAt: Rfc3339Schema.nullable(),
});
export type Volume = z.infer<typeof VolumeSchema>;

export const RuntimeSchema = z
  .strictObject({
    state: RuntimeStateSchema,
    generation: z.number().int().min(1).nullable(),
    sandboxSessionId: z.string().nullable(),
    startedAt: Rfc3339Schema.nullable(),
    lastActivityAt: Rfc3339Schema.nullable(),
    idleDeadline: Rfc3339Schema.nullable(),
    opencodeVersion: z.string().nullable(),
  })
  .superRefine((runtime, ctx) => {
    if (runtime.state !== 'stopped') {
      return;
    }
    if (runtime.generation !== null) {
      ctx.addIssue({
        code: 'custom',
        path: ['generation'],
        message: 'stopped runtime has no generation',
      });
    }
    if (runtime.sandboxSessionId !== null) {
      ctx.addIssue({
        code: 'custom',
        path: ['sandboxSessionId'],
        message: 'stopped runtime has no sandboxSessionId',
      });
    }
    for (const field of ['startedAt', 'lastActivityAt', 'idleDeadline'] as const) {
      if (runtime[field] !== null) {
        ctx.addIssue({
          code: 'custom',
          path: [field],
          message: `stopped runtime has null ${field}`,
        });
      }
    }
  });
export type Runtime = z.infer<typeof RuntimeSchema>;

export const SessionSchema = z.strictObject({
  id: SessionIdSchema,
  ownerId: z.string(),
  title: z.string().nullable(),
  phase: SessionPhaseSchema,
  opencodeSessionId: z.string().nullable(),
  activeTurnId: TurnIdSchema.nullable(),
  agent: z.string().nullable(),
  model: z.string().nullable(),
  source: GitSourceSchema.nullable(),
  environment: PresetReferenceSchema.optional(),
  repository: PresetReferenceSchema.optional(),
  network: NetworkPolicySchema,
  volume: VolumeSchema,
  runtime: RuntimeSchema,
  metadata: MetadataSchema,
  createdAt: Rfc3339Schema,
  updatedAt: Rfc3339Schema,
  lastActivityAt: Rfc3339Schema.nullable(),
});
export type Session = z.infer<typeof SessionSchema>;

export const CreateSessionRequestSchema = z
  .strictObject({
    title: z.string().max(200).optional(),
    agent: z.string().min(1).optional(),
    model: ModelRefSchema.optional(),
    source: GitSourceSchema.optional(),
    environmentId: PresetIdSchema.optional(),
    repositoryId: PresetIdSchema.optional(),
    network: NetworkPolicySchema.optional(),
    volume: z
      .strictObject({
        sizeGiB: z.number().int().min(1).optional(),
      })
      .optional(),
    metadata: MetadataSchema.optional(),
  })
  .refine((value) => !(value.environmentId && value.network), {
    path: ['environmentId'],
    message: 'Choose an environment or direct network settings',
  })
  .refine((value) => !(value.repositoryId && value.source), {
    path: ['repositoryId'],
    message: 'Choose a registered repository or direct source',
  });
export type CreateSessionRequest = z.infer<typeof CreateSessionRequestSchema>;

export const UpdateSessionRequestSchema = z
  .strictObject({
    title: z.string().max(200).nullable().optional(),
    metadata: MetadataSchema.optional(),
  })
  .refine((value) => Object.keys(value).length >= 1, 'At least one field is required');
export type UpdateSessionRequest = z.infer<typeof UpdateSessionRequestSchema>;

export const SessionListSchema = z.strictObject({
  items: z.array(SessionSchema),
  nextCursor: z.string().nullable(),
});
export type SessionList = z.infer<typeof SessionListSchema>;

export const SendMessageRequestSchema = z.strictObject({
  text: z.string().min(1).max(32000),
  agent: z.string().min(1).optional(),
  model: ModelRefSchema.optional(),
});
export type SendMessageRequest = z.infer<typeof SendMessageRequestSchema>;

export const AbortRequestSchema = z.strictObject({
  turnId: TurnIdSchema.optional(),
});
export type AbortRequest = z.infer<typeof AbortRequestSchema>;

export const TURN_FAILURE_REASON_REQUIRED: ReadonlySet<TurnStatus> = new Set(['failed']);
export const TURN_TERMINAL_STATUSES: ReadonlySet<TurnStatus> = new Set([
  'completed',
  'failed',
  'aborted',
]);
export const TURN_ACTIVE_STATUSES: ReadonlySet<TurnStatus> = new Set([
  'pending',
  'running',
  'aborting',
]);

export const TurnSchema = z
  .strictObject({
    id: TurnIdSchema,
    sessionId: SessionIdSchema,
    status: TurnStatusSchema,
    inputText: z.string(),
    failureReason: FailureReasonSchema.nullable(),
    lastSeq: z.number().int().min(0),
    opencodeUserMessageId: z.string(),
    opencodeAssistantMessageIds: z
      .array(z.string())
      .refine((ids) => new Set(ids).size === ids.length, 'Assistant message IDs must be unique'),
    eventsUrl: z.string(),
    createdAt: Rfc3339Schema,
    startedAt: Rfc3339Schema.nullable(),
    endedAt: Rfc3339Schema.nullable(),
  })
  .superRefine((turn, ctx) => {
    const terminal = TURN_TERMINAL_STATUSES.has(turn.status);
    if (terminal !== (turn.endedAt !== null)) {
      ctx.addIssue({
        code: 'custom',
        path: ['endedAt'],
        message: 'endedAt must be set exactly when the Turn is terminal',
      });
    }
    if (turn.status === 'failed' && turn.failureReason === null) {
      ctx.addIssue({
        code: 'custom',
        path: ['failureReason'],
        message: 'failed Turn requires failureReason',
      });
    }
    if (turn.status !== 'failed' && turn.failureReason !== null) {
      ctx.addIssue({
        code: 'custom',
        path: ['failureReason'],
        message: 'failureReason is only allowed for failed Turns',
      });
    }
  });
export type Turn = z.infer<typeof TurnSchema>;

export const TurnListSchema = z.strictObject({
  items: z.array(TurnSchema),
  nextCursor: z.string().nullable(),
});
export type TurnList = z.infer<typeof TurnListSchema>;

export const MessageContentSchema = z.looseObject({
  type: z.string(),
  text: z.string().optional(),
});
export type MessageContent = z.infer<typeof MessageContentSchema>;

export const MessageTimeSchema = z.looseObject({
  created: z.number(),
  firstToken: z.number().optional(),
  streamed: z.number().optional(),
  completed: z.number().optional(),
});
export type MessageTime = z.infer<typeof MessageTimeSchema>;

export const UserMessageSchema = z.looseObject({
  id: z.string(),
  type: z.literal('user'),
  content: z.array(MessageContentSchema),
  time: MessageTimeSchema,
});

export const AssistantMessageSchema = z.looseObject({
  id: z.string(),
  type: z.literal('assistant'),
  content: z.array(MessageContentSchema),
  time: MessageTimeSchema,
});

/** Public canonical message union; OpenCode-specific extra fields are preserved. */
export const MessageSchema = z.discriminatedUnion('type', [
  UserMessageSchema,
  AssistantMessageSchema,
]);
export type Message = z.infer<typeof MessageSchema>;

export const MessageListSchema = z.strictObject({
  items: z.array(MessageSchema),
  nextCursor: z.string().nullable(),
});
export type MessageList = z.infer<typeof MessageListSchema>;

export const SelectionCatalogSchema = z.strictObject({
  models: z.array(
    z.strictObject({
      id: ModelRefSchema,
      label: z.string().min(1),
      providerId: z.string().min(1),
    }),
  ),
  agents: z.array(
    z.strictObject({
      id: z.string().min(1),
      label: z.string().min(1),
      description: z.string().optional(),
    }),
  ),
  defaults: z.strictObject({
    model: ModelRefSchema.nullable(),
    agent: z.string().min(1).nullable(),
  }),
});
export type SelectionCatalog = z.infer<typeof SelectionCatalogSchema>;

export const StoredHistorySchema = MessageListSchema.extend({
  availability: z.enum(['complete', 'partial', 'unavailable']),
});
export type StoredHistory = z.infer<typeof StoredHistorySchema>;

export const TurnDiffSchema = z.strictObject({
  status: z.enum(['ready', 'pending', 'unavailable']),
  files: z.array(
    z.strictObject({
      path: z.string().min(1),
      status: z.enum(['added', 'modified', 'deleted']),
      kind: z.enum(['text', 'binary', 'truncated']),
      additions: z.number().int().nonnegative(),
      deletions: z.number().int().nonnegative(),
      patch: z.string().nullable(),
    }),
  ),
  truncated: z.boolean(),
});
export type TurnDiff = z.infer<typeof TurnDiffSchema>;

export const SessionQuerySchema = z
  .string()
  .max(120)
  .refine(
    (query) =>
      !Array.from(query).some((character) => {
        const code = character.charCodeAt(0);
        return code < 32 || (code >= 127 && code <= 159);
      }),
    'Search query must not contain control characters',
  );

export function normalizeSessionQuery(value: string): string {
  return value.normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ');
}

export const HealthSchema = z.strictObject({
  status: z.literal('ok'),
});
export type Health = z.infer<typeof HealthSchema>;

export const RUNTIME_STARTING_STEPS = [
  'volume_attach',
  'sandbox_boot',
  'agent_start',
  'opencode_start',
  'repository_clone',
] as const;
export const RuntimeStartingStepSchema = z.enum(RUNTIME_STARTING_STEPS);
export type RuntimeStartingStep = z.infer<typeof RuntimeStartingStepSchema>;

export const TurnAcceptedDataSchema = z.strictObject({
  turnId: TurnIdSchema,
  eventsUrl: z.string(),
  acceptedAt: Rfc3339Schema,
});
export type TurnAcceptedData = z.infer<typeof TurnAcceptedDataSchema>;

export const RuntimeStartingDataSchema = z.strictObject({
  step: RuntimeStartingStepSchema,
  generation: z.number().int().min(1),
});
export type RuntimeStartingData = z.infer<typeof RuntimeStartingDataSchema>;

export const RuntimeReadyDataSchema = z.strictObject({
  generation: z.number().int().min(1),
  startupMs: z.number().int().min(0).optional(),
});
export type RuntimeReadyData = z.infer<typeof RuntimeReadyDataSchema>;

export const TurnStartedDataSchema = z.strictObject({
  opencodeSessionId: z.string(),
  opencodeUserMessageId: z.string(),
});
export type TurnStartedData = z.infer<typeof TurnStartedDataSchema>;

export const OpencodeEventDataSchema = OpencodeEventEnvelopeSchema;

export const StreamContinueDataSchema = z.strictObject({
  afterSeq: z.number().int().min(0),
});
export type StreamContinueData = z.infer<typeof StreamContinueDataSchema>;

export const TurnTerminalDataSchema = z.strictObject({
  status: z.enum(['completed', 'failed', 'aborted']),
  reason: FailureReasonSchema.nullable(),
  lastSeq: z.number().int().min(0),
});
export type TurnTerminalData = z.infer<typeof TurnTerminalDataSchema>;

export const SSE_EVENT_NAMES = [
  'turn.accepted',
  'runtime.starting',
  'runtime.ready',
  'turn.started',
  'opencode.event',
  'stream.continue',
  'turn.completed',
  'turn.failed',
  'turn.aborted',
] as const;
export const SseEventNameSchema = z.enum(SSE_EVENT_NAMES);
export type SseEventName = z.infer<typeof SseEventNameSchema>;

const PublicSeqSchema = z.number().int().min(0);

const TurnAcceptedSseEventSchema = z.strictObject({
  seq: PublicSeqSchema,
  event: z.literal('turn.accepted'),
  data: TurnAcceptedDataSchema,
});
const RuntimeStartingSseEventSchema = z.strictObject({
  seq: PublicSeqSchema,
  event: z.literal('runtime.starting'),
  data: RuntimeStartingDataSchema,
});
const RuntimeReadySseEventSchema = z.strictObject({
  seq: PublicSeqSchema,
  event: z.literal('runtime.ready'),
  data: RuntimeReadyDataSchema,
});
const TurnStartedSseEventSchema = z.strictObject({
  seq: PublicSeqSchema,
  event: z.literal('turn.started'),
  data: TurnStartedDataSchema,
});
const OpencodeEventSseEventSchema = z.strictObject({
  seq: PublicSeqSchema,
  event: z.literal('opencode.event'),
  data: OpencodeEventDataSchema,
});
const StreamContinueSseEventSchema = z.strictObject({
  seq: z.null(),
  event: z.literal('stream.continue'),
  data: StreamContinueDataSchema,
});
const TurnCompletedSseEventSchema = z.strictObject({
  seq: PublicSeqSchema,
  event: z.literal('turn.completed'),
  data: TurnTerminalDataSchema,
});
const TurnFailedSseEventSchema = z.strictObject({
  seq: PublicSeqSchema,
  event: z.literal('turn.failed'),
  data: TurnTerminalDataSchema,
});
const TurnAbortedSseEventSchema = z.strictObject({
  seq: PublicSeqSchema,
  event: z.literal('turn.aborted'),
  data: TurnTerminalDataSchema,
});

/** stream.continue is the only event without a journal seq / SSE id. */
export const SseEventSchema = z
  .discriminatedUnion('event', [
    TurnAcceptedSseEventSchema,
    RuntimeStartingSseEventSchema,
    RuntimeReadySseEventSchema,
    TurnStartedSseEventSchema,
    OpencodeEventSseEventSchema,
    StreamContinueSseEventSchema,
    TurnCompletedSseEventSchema,
    TurnFailedSseEventSchema,
    TurnAbortedSseEventSchema,
  ])
  .superRefine((event, ctx) => {
    if (
      event.event === 'turn.completed' &&
      (event.data.status !== 'completed' || event.data.reason !== null)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['data'],
        message: 'turn.completed requires status completed and reason null',
      });
    }
    if (
      event.event === 'turn.failed' &&
      (event.data.status !== 'failed' || event.data.reason === null)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['data'],
        message: 'turn.failed requires status failed and a failure reason',
      });
    }
    if (
      event.event === 'turn.aborted' &&
      (event.data.status !== 'aborted' || event.data.reason !== null)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['data'],
        message: 'turn.aborted requires status aborted and reason null',
      });
    }
  });
export type SseEvent = z.infer<typeof SseEventSchema>;
