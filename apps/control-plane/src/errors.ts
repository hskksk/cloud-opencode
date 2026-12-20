import {
  createProblem,
  PROBLEM_STATUS_BY_CODE,
  ProblemSchema,
  type Problem,
  type ProblemCode,
} from '@cloud-opencode/contracts';

export interface ApiProblemOptions {
  readonly detail?: string;
  readonly instance?: string;
  readonly type?: string;
  readonly retryAfterSeconds?: number;
  readonly headers?: Readonly<Record<string, string>>;
}

export class ApiProblemError extends Error {
  readonly code: ProblemCode;
  readonly status: number;
  readonly detail?: string;
  readonly instance?: string;
  readonly type?: string;
  readonly retryAfterSeconds?: number;
  readonly headers: Readonly<Record<string, string>>;

  constructor(code: ProblemCode, options: ApiProblemOptions = {}) {
    super(options.detail ?? code);
    this.name = 'ApiProblemError';
    this.code = code;
    this.status = PROBLEM_STATUS_BY_CODE[code];
    if (options.detail !== undefined) this.detail = options.detail;
    if (options.instance !== undefined) this.instance = options.instance;
    if (options.type !== undefined) this.type = options.type;
    if (options.retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = options.retryAfterSeconds;
    }
    this.headers = options.headers ?? {};
  }

  toProblem(requestId: string): Problem {
    return createProblem({
      code: this.code,
      requestId,
      ...(this.detail === undefined ? {} : { detail: this.detail }),
      ...(this.instance === undefined ? {} : { instance: this.instance }),
      ...(this.type === undefined ? {} : { type: this.type }),
    });
  }
}

export function isApiProblemError(error: unknown): error is ApiProblemError {
  return error instanceof ApiProblemError;
}

export function parseProblemStatus(problem: Problem): number {
  return ProblemSchema.parse(problem).status;
}

/**
 * Raised by the conversation history service when the injected reader cannot
 * be used. The route maps this to a non-mocked failure instead of returning
 * fabricated history.
 */
export class HistoryReaderUnavailableError extends Error {
  constructor(message = 'Conversation history reader is not configured') {
    super(message);
    this.name = 'HistoryReaderUnavailableError';
  }
}
