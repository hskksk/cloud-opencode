import { z } from 'zod';

/**
 * OpenCode V2 event envelope: {id, created, type, durable?, location?, data}.
 * Field semantics follow docs/design/runtime.md §11 and docs/openapi.yaml OpencodeEventData.
 */
export const OpencodeEventEnvelopeSchema = z.strictObject({
  id: z.string().min(1),
  created: z.number(),
  type: z.string().min(1),
  durable: z.record(z.string(), z.unknown()).optional(),
  location: z.record(z.string(), z.unknown()).optional(),
  data: z.record(z.string(), z.unknown()),
});
export type OpencodeEventEnvelope = z.infer<typeof OpencodeEventEnvelopeSchema>;

export const DurableCursorSchema = z.looseObject({
  aggregateID: z.string().min(1),
  seq: z.number().int().min(0),
});
export type DurableCursor = z.infer<typeof DurableCursorSchema>;

export const OpencodePromptRequestSchema = z.strictObject({
  id: z.string().min(1),
  text: z.string(),
  metadata: z
    .strictObject({
      managedTurnId: z.string().min(1),
    })
    .optional(),
});
export type OpencodePromptRequest = z.infer<typeof OpencodePromptRequestSchema>;

export const OPENCODE_EVENT_TYPES = {
  executionStarted: 'session.execution.started',
  executionSucceeded: 'session.execution.succeeded',
  executionFailed: 'session.execution.failed',
  executionInterrupted: 'session.execution.interrupted',
  stepFailed: 'session.step.failed',
  stepEnded: 'session.step.ended',
  toolFailed: 'session.tool.failed',
  sessionIdle: 'session.idle',
  inboxEnqueued: 'session.inbox.enqueued',
  inboxDelivered: 'session.inbox.delivered',
} as const;

export const OPENCODE_EXECUTION_TERMINAL_TYPES = [
  OPENCODE_EVENT_TYPES.executionSucceeded,
  OPENCODE_EVENT_TYPES.executionFailed,
  OPENCODE_EVENT_TYPES.executionInterrupted,
] as const;

export type OpencodeExecutionTerminalType = (typeof OPENCODE_EXECUTION_TERMINAL_TYPES)[number];

export function isOpencodeExecutionTerminalType(
  type: string,
): type is OpencodeExecutionTerminalType {
  return (OPENCODE_EXECUTION_TERMINAL_TYPES as readonly string[]).includes(type);
}

export type OpencodeExecutionOutcome = 'completed' | 'failed' | 'interrupted';

/** Map only execution terminal events to Turn terminal outcomes (step/idle are not terminal). */
export function classifyOpencodeExecutionTerminal(
  envelope: Pick<OpencodeEventEnvelope, 'type'>,
): OpencodeExecutionOutcome | null {
  switch (envelope.type) {
    case OPENCODE_EVENT_TYPES.executionSucceeded:
      return 'completed';
    case OPENCODE_EVENT_TYPES.executionFailed:
      return 'failed';
    case OPENCODE_EVENT_TYPES.executionInterrupted:
      return 'interrupted';
    default:
      return null;
  }
}
