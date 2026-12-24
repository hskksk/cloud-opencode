import { z } from 'zod';

// Keep in sync with components.schemas.ProblemCode in docs/openapi.yaml.
export const PROBLEM_CODES = [
  'UNAUTHORIZED',
  'REPOSITORY_NOT_ALLOWED',
  'INVALID_REQUEST',
  'INVALID_CURSOR',
  'NOT_ACCEPTABLE',
  'SESSION_NOT_FOUND',
  'PRESET_NOT_FOUND',
  'PRESET_LIMIT_REACHED',
  'TURN_NOT_FOUND',
  'SESSION_BUSY',
  'NO_ACTIVE_TURN',
  'SESSION_DELETING',
  'RUNTIME_STOPPING',
  'SESSION_RECOVERY_REQUIRED',
  'IDEMPOTENCY_CONFLICT',
  'JOURNAL_EXPIRED',
  'VOLUME_EXPIRED',
  'RATE_LIMITED',
  'RUNTIME_START_FAILED',
  'INTERNAL_ERROR',
] as const;

export const ProblemCodeSchema = z.enum(PROBLEM_CODES);
export type ProblemCode = z.infer<typeof ProblemCodeSchema>;

export const PROBLEM_STATUS_BY_CODE: Readonly<Record<ProblemCode, number>> = {
  UNAUTHORIZED: 401,
  REPOSITORY_NOT_ALLOWED: 403,
  INVALID_REQUEST: 400,
  INVALID_CURSOR: 400,
  NOT_ACCEPTABLE: 406,
  SESSION_NOT_FOUND: 404,
  PRESET_NOT_FOUND: 404,
  PRESET_LIMIT_REACHED: 409,
  TURN_NOT_FOUND: 404,
  SESSION_BUSY: 409,
  NO_ACTIVE_TURN: 409,
  SESSION_DELETING: 409,
  RUNTIME_STOPPING: 409,
  SESSION_RECOVERY_REQUIRED: 409,
  IDEMPOTENCY_CONFLICT: 422,
  JOURNAL_EXPIRED: 410,
  VOLUME_EXPIRED: 410,
  RATE_LIMITED: 429,
  RUNTIME_START_FAILED: 503,
  INTERNAL_ERROR: 500,
};

// Internal callbacks return the same RFC 9457 envelope with internal-only codes.
export const INTERNAL_PROBLEM_CODES = [
  'AGENT_SEQ_GAP',
  'AGENT_EVENT_AFTER_TERMINAL',
  'OPENCODE_SESSION_MISMATCH',
  'RUNTIME_GENERATION_MISMATCH',
  'RUNTIME_NOT_CURRENT',
  'RUNTIME_UNAUTHORIZED',
  'STALE_RUNTIME_GENERATION',
] as const;

export const InternalProblemCodeSchema = z.enum(INTERNAL_PROBLEM_CODES);
export type InternalProblemCode = z.infer<typeof InternalProblemCodeSchema>;
export type AnyProblemCode = ProblemCode | InternalProblemCode;

const problemShape = {
  type: z.string().optional(),
  title: z.string(),
  status: z.number().int().min(400).max(599),
  detail: z.string().optional(),
  instance: z.string().optional(),
  requestId: z.string(),
};

export const ProblemSchema = z.strictObject({
  ...problemShape,
  code: ProblemCodeSchema,
});
export type Problem = z.infer<typeof ProblemSchema>;

export const InternalProblemSchema = z.strictObject({
  ...problemShape,
  code: z.union([ProblemCodeSchema, InternalProblemCodeSchema]),
});
export type InternalProblem = z.infer<typeof InternalProblemSchema>;

export const INTERNAL_PROBLEM_STATUS_BY_CODE: Readonly<Record<InternalProblemCode, number>> = {
  AGENT_SEQ_GAP: 409,
  AGENT_EVENT_AFTER_TERMINAL: 409,
  OPENCODE_SESSION_MISMATCH: 409,
  RUNTIME_GENERATION_MISMATCH: 409,
  RUNTIME_NOT_CURRENT: 409,
  RUNTIME_UNAUTHORIZED: 401,
  STALE_RUNTIME_GENERATION: 409,
};

export function createProblem(input: {
  code: ProblemCode;
  requestId: string;
  detail?: string;
  instance?: string;
  type?: string;
}): Problem {
  return ProblemSchema.parse({
    type: input.type ?? 'about:blank',
    title: input.code,
    status: PROBLEM_STATUS_BY_CODE[input.code],
    code: input.code,
    requestId: input.requestId,
    ...(input.detail === undefined ? {} : { detail: input.detail }),
    ...(input.instance === undefined ? {} : { instance: input.instance }),
  });
}
