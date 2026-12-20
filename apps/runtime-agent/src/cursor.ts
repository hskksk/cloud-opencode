import { z } from 'zod';

/** Plain durable cursor shared by Drive state files and the OpenCode adapter. */
export const AgentCursorSchema = z.strictObject({
  aggregateID: z.string().min(1),
  seq: z.number().int().min(0),
});
export type AgentCursor = z.infer<typeof AgentCursorSchema>;

export const AgentTerminalCursorSchema = z.strictObject({
  opencodeEndCursor: AgentCursorSchema,
  watermark: z.string().min(1).optional(),
});
export type AgentTerminalCursor = z.infer<typeof AgentTerminalCursorSchema>;
