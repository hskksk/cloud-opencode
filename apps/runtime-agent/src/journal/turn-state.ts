import { z } from 'zod';
import {
  AgentSeqSchema,
  OperationIdSchema,
  PromptAcceptedActionSchema,
  Rfc3339Schema,
  RuntimeGenerationSchema,
  SessionIdSchema,
  TurnIdSchema,
} from '@cloud-opencode/contracts';
import { AgentCursorSchema, AgentTerminalCursorSchema } from '../cursor.js';

export const TURN_STATE_SCHEMA_VERSION = 1 as const;

export const TURN_STATE_STATUSES = [
  'intent',
  'prompting',
  'awaiting_accepted',
  'accepted',
  'terminal_pending',
  'terminal_synced',
  'terminal_acked',
  'quarantine_pending',
  'quarantine_complete',
  'quarantine_error',
  'failed_before_prompt',
] as const;
export const TurnStateStatusSchema = z.enum(TURN_STATE_STATUSES);
export type TurnStateStatus = z.infer<typeof TurnStateStatusSchema>;

export const TurnTerminalStateSchema = z.strictObject({
  outcome: z.enum(['succeeded', 'failed', 'interrupted']),
  eventId: z.string().min(1),
  durableCursor: AgentCursorSchema.nullable(),
});
export type TurnTerminalState = z.infer<typeof TurnTerminalStateSchema>;

export const ReconciliationExecutionSchema = z.strictObject({
  outcome: z.enum(['succeeded', 'failed', 'interrupted', 'none']),
  eventId: z.string().min(1).nullable(),
});
export type ReconciliationExecution = z.infer<typeof ReconciliationExecutionSchema>;

export const ReconciliationRecordSchema = z.strictObject({
  status: z.enum(['complete', 'error']),
  reconciledAgentSeq: z.number().int().min(0).nullable(),
  execution: ReconciliationExecutionSchema,
  opencodeEndCursor: AgentCursorSchema.nullable(),
  watermark: z.string().min(1).nullable(),
  activeExecution: z.boolean(),
  logSynced: z.boolean(),
  reason: z.string().min(1).nullable(),
  error: z
    .strictObject({
      code: z.string().min(1),
      message: z.string(),
    })
    .nullable(),
  updatedAt: Rfc3339Schema,
});
export type ReconciliationRecord = z.infer<typeof ReconciliationRecordSchema>;

export const TurnStateSchema = z.strictObject({
  schemaVersion: z.literal(TURN_STATE_SCHEMA_VERSION),
  turnId: TurnIdSchema,
  sessionId: SessionIdSchema,
  runtimeGeneration: RuntimeGenerationSchema,
  operationId: OperationIdSchema.optional(),
  opencodeSessionId: z.string().min(1),
  opencodeUserMessageId: z.string().min(1),
  startCursor: AgentCursorSchema.nullable(),
  status: TurnStateStatusSchema,
  inboxResponded: z.boolean(),
  sendStarted: z.boolean().optional(),
  cancelRequested: z.boolean().optional(),
  promptAccepted: z.boolean(),
  promptAcceptedAction: PromptAcceptedActionSchema.nullable(),
  terminal: TurnTerminalStateSchema.nullable(),
  terminalCursor: AgentTerminalCursorSchema.nullable(),
  assistantMessageIds: z.array(z.string().min(1)),
  syntheticTerminal: z.boolean(),
  quarantineReason: z.string().min(1).nullable(),
  failureDetail: z.string().min(1).nullable(),
  reconciliation: ReconciliationRecordSchema.nullable(),
  createdAt: Rfc3339Schema,
  updatedAt: Rfc3339Schema,
});

export type TurnState = z.infer<typeof TurnStateSchema>;

export const SpoolEventIdSchema = TurnIdSchema;
export const SpoolAgentSeqSchema = AgentSeqSchema;
