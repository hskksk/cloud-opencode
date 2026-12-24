export type DbErrorCode =
  | 'PRESET_NOT_FOUND'
  | 'PRESET_LIMIT_REACHED'
  | 'SESSION_NOT_FOUND'
  | 'TURN_NOT_FOUND'
  | 'RUNTIME_NOT_FOUND'
  | 'OPERATION_NOT_FOUND'
  | 'OUTBOX_NOT_FOUND'
  | 'SESSION_BUSY'
  | 'SESSION_DELETING'
  | 'RUNTIME_STOPPING'
  | 'SESSION_RECOVERY_REQUIRED'
  | 'VOLUME_EXPIRED'
  | 'NO_ACTIVE_TURN'
  | 'IDEMPOTENCY_CONFLICT'
  | 'IDEMPOTENCY_IN_PROGRESS'
  | 'AGENT_SEQ_GAP'
  | 'AGENT_EVENT_AFTER_TERMINAL'
  | 'OPENCODE_SESSION_MISMATCH'
  | 'RUNTIME_GENERATION_MISMATCH'
  | 'RUNTIME_NOT_CURRENT'
  | 'STALE_RUNTIME_GENERATION'
  | 'TURN_ALREADY_TERMINAL'
  | 'EVENT_ID_CONFLICT'
  | 'ILLEGAL_TRANSITION'
  | 'OPERATION_LEASE_MISMATCH'
  | 'INTERNAL_ERROR';

export interface DbErrorDetails {
  [key: string]: unknown;
}

/**
 * Domain/DB error carrying a stable code that the API layer can map to a
 * Problem response or an internal error category.
 */
export class DbError extends Error {
  readonly code: DbErrorCode;
  readonly details?: DbErrorDetails;

  constructor(code: DbErrorCode, message?: string, details?: DbErrorDetails) {
    super(message ?? code);
    this.name = 'DbError';
    this.code = code;
    this.details = details;
  }
}

export function isDbError(error: unknown): error is DbError {
  return error instanceof DbError;
}

export interface PgErrorLike {
  code?: string;
  constraint_name?: string;
  constraint?: string;
  detail?: string;
}

export function isPgErrorLike(error: unknown): error is PgErrorLike {
  return typeof error === 'object' && error !== null && 'code' in error;
}

export function pgErrorCode(error: unknown): string | null {
  return isPgErrorLike(error) && typeof error.code === 'string' ? error.code : null;
}

/**
 * 40001 serialization_failure and 40P01 deadlock_detected mean the whole
 * transaction can be retried safely.
 */
export function isRetryableTransactionError(error: unknown): boolean {
  const code = pgErrorCode(error);
  return code === '40001' || code === '40P01';
}

export function pgConstraintName(error: unknown): string | null {
  if (!isPgErrorLike(error)) return null;
  if (typeof error.constraint_name === 'string') return error.constraint_name;
  if (typeof error.constraint === 'string') return error.constraint;
  return null;
}
