import type { Db, OperationRow } from '@cloud-opencode/db';
import type { Logger } from '../../util/errors.js';

export interface OperationHandlerContext {
  readonly db: Db;
  readonly operation: OperationRow;
  readonly workerId: string;
  readonly logger?: Logger;
}

export type OperationHandlerOutcome =
  | { readonly status: 'succeeded' }
  | {
      readonly status: 'retry' | 'wait';
      readonly delayMs?: number;
      readonly headroomMs?: number;
      readonly error?: string;
    }
  | { readonly status: 'needs_attention'; readonly error: string }
  | { readonly status: 'failed'; readonly error: string }
  | { readonly status: 'cancelled'; readonly error?: string };

export interface OperationHandler {
  readonly types: readonly string[];
  execute(context: OperationHandlerContext): Promise<OperationHandlerOutcome>;
}

export class OperationRetryableError extends Error {
  readonly delayMs: number | undefined;
  readonly headroomMs: number | undefined;
  readonly reasonCode: string;

  constructor(
    reasonCode: string,
    options: { delayMs?: number; headroomMs?: number; message?: string } = {},
  ) {
    super(options.message ?? reasonCode);
    this.name = 'OperationRetryableError';
    this.reasonCode = reasonCode;
    this.delayMs = options.delayMs;
    this.headroomMs = options.headroomMs;
  }
}

export class OperationTerminalError extends Error {
  readonly reasonCode: string;

  constructor(reasonCode: string, message?: string) {
    super(message ?? reasonCode);
    this.name = 'OperationTerminalError';
    this.reasonCode = reasonCode;
  }
}

export class OperationLeaseLostError extends Error {
  constructor(message = 'Operation lease is no longer held by this worker') {
    super(message);
    this.name = 'OperationLeaseLostError';
  }
}
