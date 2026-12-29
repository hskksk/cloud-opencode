import { z } from 'zod';
import {
  DurableCursorSchema,
  ModelRefSchema,
  OperationIdSchema,
  PromptAcceptedActionSchema,
  Rfc3339Schema,
  RuntimeGenerationSchema,
  SessionIdSchema,
  TurnIdSchema,
} from '@cloud-opencode/contracts';
import type { OpenCodeModelInput } from '@cloud-opencode/opencode-adapter';

export const TurnModelSchema = z.union([
  ModelRefSchema,
  z.strictObject({
    providerID: z.string().min(1),
    id: z.string().min(1),
    variant: z.string().min(1).optional(),
  }),
]);
export type TurnModel = z.infer<typeof TurnModelSchema> & OpenCodeModelInput;

export const TurnCommandRequestSchema = z.strictObject({
  sessionId: SessionIdSchema,
  runtimeGeneration: RuntimeGenerationSchema,
  operationId: OperationIdSchema.optional(),
  turnId: TurnIdSchema,
  opencodeSessionId: z.string().min(1),
  opencodeUserMessageId: z.string().min(1),
  inputText: z.string().min(1).max(32_000),
  agent: z.string().min(1).optional(),
  model: TurnModelSchema.optional(),
  startCursor: DurableCursorSchema.nullable().optional(),
  deadlineAt: Rfc3339Schema.optional(),
});
export type TurnCommandRequest = z.infer<typeof TurnCommandRequestSchema>;

export const RuntimeClaimsSchema = z.strictObject({
  sessionId: SessionIdSchema.optional(),
  runtimeGeneration: RuntimeGenerationSchema.optional(),
  operationId: OperationIdSchema.optional(),
});
export type RuntimeClaims = z.infer<typeof RuntimeClaimsSchema>;

export const ReconcileRequestBodySchema = z.strictObject({
  sessionId: SessionIdSchema.optional(),
  runtimeGeneration: RuntimeGenerationSchema.optional(),
  operationId: OperationIdSchema.optional(),
  interruptActiveExecution: z.boolean().optional(),
  reason: z.string().min(1).max(128).optional(),
});
export type ReconcileRequestBody = z.infer<typeof ReconcileRequestBodySchema>;

export const TurnCommandResponseSchema = z.strictObject({
  ok: z.literal(true),
  turnId: TurnIdSchema,
  action: PromptAcceptedActionSchema.nullable(),
  duplicate: z.boolean().optional(),
  interrupted: z.boolean().optional(),
  reconciliation: z.unknown().optional(),
});
export type TurnCommandResponse = z.infer<typeof TurnCommandResponseSchema>;

export const InterruptResponseSchema = z.strictObject({
  ok: z.literal(true),
  turnId: TurnIdSchema,
  interrupted: z.boolean(),
  alreadyTerminal: z.boolean().optional(),
  confirmedAborted: z.boolean().optional(),
  runtimeGeneration: RuntimeGenerationSchema.optional(),
  promptSent: z.literal(false).optional(),
  syntheticTerminal: z.boolean().optional(),
  unconfirmed: z.boolean().optional(),
});
export type InterruptResponse = z.infer<typeof InterruptResponseSchema>;
