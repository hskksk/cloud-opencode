import { DbError } from '@cloud-opencode/db';
import { createProblem, type ProblemCode } from '@cloud-opencode/contracts';
import { ZodError } from 'zod';
import { ApiProblemError, HistoryReaderUnavailableError, isApiProblemError } from '../errors.js';

const DB_ERROR_CODE_MAP: Readonly<Record<string, ProblemCode>> = {
  SESSION_NOT_FOUND: 'SESSION_NOT_FOUND',
  PRESET_NOT_FOUND: 'PRESET_NOT_FOUND',
  PRESET_LIMIT_REACHED: 'PRESET_LIMIT_REACHED',
  TURN_NOT_FOUND: 'TURN_NOT_FOUND',
  SESSION_BUSY: 'SESSION_BUSY',
  NO_ACTIVE_TURN: 'NO_ACTIVE_TURN',
  SESSION_DELETING: 'SESSION_DELETING',
  RUNTIME_STOPPING: 'RUNTIME_STOPPING',
  SESSION_RECOVERY_REQUIRED: 'SESSION_RECOVERY_REQUIRED',
  IDEMPOTENCY_CONFLICT: 'IDEMPOTENCY_CONFLICT',
  VOLUME_EXPIRED: 'VOLUME_EXPIRED',
  RUNTIME_START_FAILED: 'RUNTIME_START_FAILED',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
  // API-level conflicts/codes that can surface as DbError from repositories.
  RUNTIME_GENERATION_MISMATCH: 'SESSION_BUSY',
  ILLEGAL_TRANSITION: 'SESSION_BUSY',
};

export function toApiProblemError(error: unknown): ApiProblemError {
  if (isApiProblemError(error)) return error;
  if (error instanceof HistoryReaderUnavailableError) {
    return new ApiProblemError('RUNTIME_START_FAILED', { detail: error.message });
  }
  if (error instanceof ZodError) {
    return new ApiProblemError('INVALID_REQUEST', { detail: 'Request validation failed' });
  }
  if (error instanceof DbError) {
    if (error.code === 'IDEMPOTENCY_IN_PROGRESS') {
      const retryAfterMs =
        typeof error.details?.retryAfterMs === 'number' ? error.details.retryAfterMs : 1_000;
      return new ApiProblemError('RATE_LIMITED', {
        detail: 'Idempotent request is still in progress',
        retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)),
      });
    }
    const mapped = DB_ERROR_CODE_MAP[error.code];
    if (mapped !== undefined) {
      return new ApiProblemError(mapped);
    }
  }
  return new ApiProblemError('INTERNAL_ERROR');
}

export function problemResponse(
  requestId: string,
  error: ApiProblemError,
  extraHeaders: Readonly<Record<string, string>> = {},
): Response {
  const problem = createProblem({
    code: error.code,
    requestId,
    ...(error.detail === undefined ? {} : { detail: error.detail }),
    ...(error.instance === undefined ? {} : { instance: error.instance }),
    ...(error.type === undefined ? {} : { type: error.type }),
  });
  const headers: Record<string, string> = {
    'content-type': 'application/problem+json; charset=utf-8',
    ...error.headers,
    ...extraHeaders,
  };
  if (error.retryAfterSeconds !== undefined) {
    headers['retry-after'] = String(Math.max(0, Math.ceil(error.retryAfterSeconds)));
  }
  return new Response(JSON.stringify(problem), { status: error.status, headers });
}
