import { z } from 'zod';
import { Rfc3339Schema } from './common.js';
import {
  EventIdSchema,
  OpencodeSessionIdSchema,
  OperationIdSchema,
  SessionIdSchema,
  TurnIdSchema,
} from './ids.js';
import {
  DurableCursorSchema,
  OpencodeEventEnvelopeSchema,
  isOpencodeExecutionTerminalType,
} from './opencode.js';

export const RuntimeGenerationSchema = z.number().int().min(1);
export type RuntimeGeneration = z.infer<typeof RuntimeGenerationSchema>;

export const ScopedRecoveryTargetSchema = z.strictObject({
  turnId: TurnIdSchema,
  runtimeGeneration: RuntimeGenerationSchema,
  opencodeUserMessageId: z.string().min(1),
  startCursor: DurableCursorSchema.nullable(),
  lastAcknowledgedAgentSeq: z.number().int().min(-1),
});

export const ScopedTurnBootstrapSchema = z
  .strictObject({
    turnId: TurnIdSchema,
    deadlineAt: Rfc3339Schema,
    dbDirty: z.boolean(),
    opencodeSessionId: OpencodeSessionIdSchema.optional(),
    expectedCursor: DurableCursorSchema.nullable().optional(),
    recoveryTarget: ScopedRecoveryTargetSchema.optional(),
  })
  .refine(
    (value) =>
      value.dbDirty
        ? value.expectedCursor !== undefined
        : value.expectedCursor === undefined && value.recoveryTarget === undefined,
    {
      message:
        'Dirty scoped bootstraps require an expected cursor and clean bootstraps cannot recover',
    },
  );

export type ScopedTurnBootstrap = z.infer<typeof ScopedTurnBootstrapSchema>;

export const TurnTimeoutRequestSchema = z.strictObject({
  sessionId: SessionIdSchema,
  runtimeGeneration: RuntimeGenerationSchema,
});

export type TurnTimeoutRequest = z.infer<typeof TurnTimeoutRequestSchema>;

const recoveryIdentity = {
  sessionId: SessionIdSchema,
  runtimeGeneration: RuntimeGenerationSchema,
  turnId: TurnIdSchema,
  recoverTurnId: TurnIdSchema.nullable(),
};

export const ScopedRecoverySuccessSchema = z.strictObject({
  ...recoveryIdentity,
  expectedCursor: DurableCursorSchema.nullable(),
  observedCursor: DurableCursorSchema,
  oldGeneration: RuntimeGenerationSchema.nullable(),
  reconciledAgentSeq: z.number().int().min(-1).nullable(),
  endCursor: DurableCursorSchema.nullable(),
});

export const ScopedRecoveryErrorSchema = z.strictObject({
  ...recoveryIdentity,
  errorCode: z.enum(['db_corrupt', 'session_mismatch', 'cursor_unconfirmed']),
});

export const ScopedRecoveryRequestSchema = z.union([
  ScopedRecoverySuccessSchema,
  ScopedRecoveryErrorSchema,
]);

export const ScopedRecoveryResponseSchema = z.strictObject({
  ok: z.literal(true),
  action: z.enum(['continue', 'drain_only']),
  confirmedCursor: DurableCursorSchema.nullable(),
});

export type ScopedRecoverySuccess = z.infer<typeof ScopedRecoverySuccessSchema>;
export type ScopedRecoveryRequest = z.infer<typeof ScopedRecoveryRequestSchema>;
export type ScopedRecoveryResponse = z.infer<typeof ScopedRecoveryResponseSchema>;

export const ScopedFinalizeResponseSchema = z.strictObject({
  ok: z.boolean(),
  turnId: TurnIdSchema,
  runtimeGeneration: RuntimeGenerationSchema,
  processExited: z.boolean(),
  forced: z.boolean(),
  dbChecked: z.boolean(),
  spoolSynced: z.boolean(),
  lastAgentSeq: z.number().int().min(-1),
});

export type ScopedFinalizeResponse = z.infer<typeof ScopedFinalizeResponseSchema>;

export const AgentSeqSchema = z.number().int().min(0);
export type AgentSeq = z.infer<typeof AgentSeqSchema>;

/** Public journal seq is assigned by the Control Plane only. */
export const PublicSeqSchema = z.number().int().min(0);
export type PublicSeq = z.infer<typeof PublicSeqSchema>;

export const InternalAckSchema = z.strictObject({ ok: z.literal(true) });
export type InternalAck = z.infer<typeof InternalAckSchema>;

export const RuntimeReadyRequestSchema = z.strictObject({
  sessionId: SessionIdSchema,
  runtimeGeneration: RuntimeGenerationSchema,
  operationId: OperationIdSchema.optional(),
  opencodeVersion: z.string().optional(),
  startupMs: z.number().int().min(0).optional(),
});
export type RuntimeReadyRequest = z.infer<typeof RuntimeReadyRequestSchema>;

export const HeartbeatSpoolSchema = z.strictObject({
  lastAgentSeq: AgentSeqSchema,
  pendingEvents: z.number().int().min(0),
});
export type HeartbeatSpool = z.infer<typeof HeartbeatSpoolSchema>;

export const HeartbeatRequestSchema = z.strictObject({
  sessionId: SessionIdSchema,
  runtimeGeneration: RuntimeGenerationSchema,
  operationId: OperationIdSchema.optional(),
  activeTurnId: TurnIdSchema.nullable(),
  idle: z.boolean(),
  spool: HeartbeatSpoolSchema.optional(),
  lastActivityAt: Rfc3339Schema.optional(),
});
export type HeartbeatRequest = z.infer<typeof HeartbeatRequestSchema>;

export const PROMPT_ACCEPTED_ACTIONS = ['continue', 'interrupt', 'drain_only'] as const;
export const PromptAcceptedActionSchema = z.enum(PROMPT_ACCEPTED_ACTIONS);
export type PromptAcceptedAction = z.infer<typeof PromptAcceptedActionSchema>;

export const PromptAcceptedRequestSchema = z.strictObject({
  sessionId: SessionIdSchema,
  runtimeGeneration: RuntimeGenerationSchema,
  operationId: OperationIdSchema.optional(),
  opencodeSessionId: z.string().min(1),
  opencodeUserMessageId: z.string().min(1),
});
export type PromptAcceptedRequest = z.infer<typeof PromptAcceptedRequestSchema>;

export const PromptAcceptedResponseSchema = z.strictObject({
  action: PromptAcceptedActionSchema,
});
export type PromptAcceptedResponse = z.infer<typeof PromptAcceptedResponseSchema>;

export const AgentEventSchema = z.strictObject({
  agentSeq: AgentSeqSchema,
  eventId: EventIdSchema,
  rawEvent: OpencodeEventEnvelopeSchema,
  receivedAt: Rfc3339Schema.optional(),
});
export type AgentEvent = z.infer<typeof AgentEventSchema>;

export const TerminalCursorSchema = z.strictObject({
  opencodeEndCursor: DurableCursorSchema,
  watermark: z.string().optional(),
});
export type TerminalCursor = z.infer<typeof TerminalCursorSchema>;

export const EventBatchRequestSchema = z
  .strictObject({
    sessionId: SessionIdSchema,
    runtimeGeneration: RuntimeGenerationSchema,
    turnId: TurnIdSchema,
    operationId: OperationIdSchema.optional(),
    firstAgentSeq: AgentSeqSchema,
    lastAgentSeq: AgentSeqSchema,
    events: z.array(AgentEventSchema).min(1),
    terminalCursor: TerminalCursorSchema.optional(),
  })
  .superRefine((batch, ctx) => {
    if (batch.firstAgentSeq > batch.lastAgentSeq) {
      ctx.addIssue({
        code: 'custom',
        path: ['firstAgentSeq'],
        message: 'firstAgentSeq must not exceed lastAgentSeq',
      });
      return;
    }
    const first = batch.events[0];
    const last = batch.events[batch.events.length - 1];
    if (!first || !last) {
      return;
    }
    if (first.agentSeq !== batch.firstAgentSeq) {
      ctx.addIssue({
        code: 'custom',
        path: ['firstAgentSeq'],
        message: 'firstAgentSeq must match the first event',
      });
    }
    if (last.agentSeq !== batch.lastAgentSeq) {
      ctx.addIssue({
        code: 'custom',
        path: ['lastAgentSeq'],
        message: 'lastAgentSeq must match the last event',
      });
    }
    for (let i = 1; i < batch.events.length; i += 1) {
      const previous = batch.events[i - 1];
      const current = batch.events[i];
      if (previous && current && current.agentSeq !== previous.agentSeq + 1) {
        ctx.addIssue({
          code: 'custom',
          path: ['events', i, 'agentSeq'],
          message: 'agentSeq must be contiguous within a batch',
        });
      }
    }
  });
export type EventBatchRequest = z.infer<typeof EventBatchRequestSchema>;

export const EventBatchResponseSchema = z.strictObject({
  ackAgentSeq: AgentSeqSchema,
  lastSeq: PublicSeqSchema,
});
export type EventBatchResponse = z.infer<typeof EventBatchResponseSchema>;

export const IdleRequestSchema = z.strictObject({
  sessionId: SessionIdSchema,
  runtimeGeneration: RuntimeGenerationSchema,
  operationId: OperationIdSchema.optional(),
  lastActivityAt: Rfc3339Schema,
});
export type IdleRequest = z.infer<typeof IdleRequestSchema>;

export const IdleResponseSchema = z.strictObject({
  ok: z.literal(true),
  idleStopScheduled: z.boolean(),
});
export type IdleResponse = z.infer<typeof IdleResponseSchema>;

export type TerminalPlacementCheck =
  { ok: true } | { ok: false; code: 'AGENT_EVENT_AFTER_TERMINAL'; index: number };

/**
 * Ingest requires an execution terminal event (when present) to be the last
 * event in its batch; later events must be rejected with AGENT_EVENT_AFTER_TERMINAL.
 */
export function checkTerminalEventPlacement(
  events: readonly Pick<AgentEvent, 'rawEvent'>[],
): TerminalPlacementCheck {
  const terminalIndex = events.findIndex((event) =>
    isOpencodeExecutionTerminalType(event.rawEvent.type),
  );
  if (terminalIndex === -1) {
    return { ok: true };
  }
  if (terminalIndex !== events.length - 1) {
    return { ok: false, code: 'AGENT_EVENT_AFTER_TERMINAL', index: terminalIndex + 1 };
  }
  return { ok: true };
}
