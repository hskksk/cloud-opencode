import { randomUUID } from 'node:crypto';
import {
  claimOperation,
  completeOperation,
  DbError,
  requeueOperation,
  type CompleteOperationInput,
  type Db,
  type OperationRow,
} from '@cloud-opencode/db';
import { parseOperationQueueMessage, type OperationQueueMessage } from '../queue/types.js';
import { silentLogger, safeErrorSummary, type Logger } from '../util/errors.js';
import {
  OperationLeaseLostError,
  OperationRetryableError,
  OperationTerminalError,
  type OperationHandler,
  type OperationHandlerOutcome,
} from './handlers/types.js';
import { isProviderError } from '@cloud-opencode/runtime-provider';

export class WorkerRetryError extends Error {
  readonly delayMs: number;

  constructor(message: string, delayMs: number) {
    super(message);
    this.name = 'WorkerRetryError';
    this.delayMs = delayMs;
  }
}

export type WorkerMessageOutcome =
  | { readonly outcome: 'succeeded'; readonly operationId: string; readonly type: string }
  | { readonly outcome: 'skipped'; readonly operationId: string }
  | { readonly outcome: 'invalid'; readonly error: string }
  | { readonly outcome: 'lease_lost'; readonly operationId: string }
  | { readonly outcome: 'failed'; readonly operationId: string; readonly error: string }
  | {
      readonly outcome: 'cancelled';
      readonly operationId: string;
      readonly error?: string;
    }
  | {
      readonly outcome: 'needs_attention';
      readonly operationId: string;
      readonly error: string;
    };

export interface OperationWorkerOptions {
  readonly db: Db;
  readonly workerId: string;
  readonly handlers?: readonly OperationHandler[];
  readonly leaseSeconds?: number;
  readonly retryDelayMs?: number;
  readonly retryHeadroomMs?: number;
  readonly onExhausted?: CompleteOperationInput['onExhausted'];
  readonly reaperRunner?: {
    runOnce(input?: { limit?: number; workerId?: string; now?: Date }): Promise<unknown>;
  };
  readonly logger?: Logger;
}

export function isReaperQueueMessage(message: unknown): message is {
  readonly kind: 'reaper.run';
  readonly jobId?: string;
} {
  return (
    typeof message === 'object' &&
    message !== null &&
    !Array.isArray(message) &&
    (message as Record<string, unknown>).kind === 'reaper.run'
  );
}

/**
 * Queue consumer / operation worker. Claiming is a short worker-scoped
 * transaction; handlers perform external calls outside DB transactions and
 * finalize through the lease-fenced operation repository methods.
 */
export class OperationWorker {
  readonly workerId: string;
  private readonly db: Db;
  private readonly handlers = new Map<string, OperationHandler>();
  private readonly leaseSeconds: number;
  private readonly retryDelayMs: number;
  private readonly retryHeadroomMs: number;
  private readonly onExhausted: OperationWorkerOptions['onExhausted'];
  private readonly reaperRunner: OperationWorkerOptions['reaperRunner'];
  private readonly logger: Logger;

  constructor(options: OperationWorkerOptions) {
    this.db = options.db;
    this.workerId = options.workerId;
    this.leaseSeconds = options.leaseSeconds ?? 60;
    this.retryDelayMs = options.retryDelayMs ?? 1_000;
    this.retryHeadroomMs = options.retryHeadroomMs ?? 60_000;
    this.reaperRunner = options.reaperRunner;
    this.onExhausted = options.onExhausted;
    this.logger = options.logger ?? silentLogger;
    for (const handler of options.handlers ?? []) {
      this.registerHandler(handler);
    }
  }

  registerHandler(handler: OperationHandler): void {
    for (const type of handler.types) {
      this.handlers.set(type, handler);
    }
  }

  handlerTypes(): string[] {
    return [...this.handlers.keys()].sort();
  }

  async handleMessage(
    message: unknown,
    metadata?: { deliveryCount?: number; messageId?: string },
  ): Promise<WorkerMessageOutcome> {
    void metadata;
    if (isReaperQueueMessage(message)) {
      const jobId =
        typeof message.jobId === 'string' && message.jobId.length > 0
          ? message.jobId
          : 'reaper_run';
      if (!this.reaperRunner) {
        return {
          outcome: 'needs_attention',
          operationId: jobId,
          error: 'reaper_not_registered',
        };
      }
      await this.reaperRunner.runOnce({ workerId: this.workerId });
      return { outcome: 'succeeded', operationId: jobId, type: 'reaper.run' };
    }
    let parsed: OperationQueueMessage;
    try {
      parsed = parseOperationQueueMessage(message);
    } catch (error) {
      const summary = safeErrorSummary(error);
      this.logger.warn?.('queue_message_invalid', { error: summary });
      return { outcome: 'invalid', error: summary };
    }
    const operationId = parsed.operationId;
    const leaseOwner = generateWorkerId(this.workerId);
    const operation = await claimOperation(this.db, leaseOwner, {
      operationId,
      leaseSeconds: this.leaseSeconds,
    });
    if (!operation) {
      return { outcome: 'skipped', operationId };
    }
    const handler = this.handlers.get(operation.type);
    if (!handler) {
      const messageText = `handler_not_registered:${operation.type}`;
      await this.completeSafe(operation, 'needs_attention', messageText);
      this.logger.warn?.('operation_handler_missing', {
        operationId: operation.id,
        type: operation.type,
      });
      return { outcome: 'needs_attention', operationId, error: messageText };
    }

    let outcome: OperationHandlerOutcome;
    try {
      outcome = await handler.execute({
        db: this.db,
        operation,
        workerId: leaseOwner,
        logger: this.logger,
      });
    } catch (error) {
      return this.handleThrown(operation, error);
    }
    return this.applyOutcome(operation, outcome);
  }

  private async applyOutcome(
    operation: OperationRow,
    outcome: OperationHandlerOutcome,
  ): Promise<WorkerMessageOutcome> {
    switch (outcome.status) {
      case 'succeeded': {
        try {
          await completeOperation(this.db, {
            ...this.leaseIdentity(operation),
            state: 'succeeded',
            lastError: null,
          });
          return { outcome: 'succeeded', operationId: operation.id, type: operation.type };
        } catch (error) {
          return this.handleCompleteError(operation, error);
        }
      }
      case 'failed': {
        try {
          await completeOperation(this.db, {
            ...this.leaseIdentity(operation),
            state: 'failed',
            lastError: outcome.error,
          });
          return { outcome: 'failed', operationId: operation.id, error: outcome.error };
        } catch (error) {
          return this.handleCompleteError(operation, error);
        }
      }
      case 'cancelled': {
        try {
          await completeOperation(this.db, {
            ...this.leaseIdentity(operation),
            state: 'cancelled',
            lastError: outcome.error ?? null,
          });
          return {
            outcome: 'cancelled',
            operationId: operation.id,
            ...(outcome.error === undefined ? {} : { error: outcome.error }),
          };
        } catch (error) {
          return this.handleCompleteError(operation, error);
        }
      }
      case 'needs_attention': {
        return this.completeNeedsAttention(operation, outcome.error);
      }
      case 'wait':
      case 'retry': {
        return this.requeueOrThrow(
          operation,
          outcome.error ?? 'retry',
          outcome.delayMs ?? this.retryDelayMs,
          outcome.headroomMs ?? this.retryHeadroomMs,
          outcome.status === 'wait',
        );
      }
    }
  }

  private async handleThrown(
    operation: OperationRow,
    error: unknown,
  ): Promise<WorkerMessageOutcome> {
    if (error instanceof OperationLeaseLostError) {
      return { outcome: 'lease_lost', operationId: operation.id };
    }
    if (error instanceof DbError && error.code === 'OPERATION_LEASE_MISMATCH') {
      return { outcome: 'lease_lost', operationId: operation.id };
    }
    if (error instanceof OperationTerminalError) {
      try {
        await completeOperation(this.db, {
          ...this.leaseIdentity(operation),
          state: 'failed',
          lastError: error.reasonCode,
        });
        return { outcome: 'failed', operationId: operation.id, error: error.reasonCode };
      } catch (completeError) {
        return this.handleCompleteError(operation, completeError);
      }
    }
    let reason: string;
    let delayMs = this.retryDelayMs;
    let headroomMs = this.retryHeadroomMs;
    if (error instanceof OperationRetryableError) {
      reason = error.reasonCode;
      delayMs = error.delayMs ?? delayMs;
      headroomMs = error.headroomMs ?? headroomMs;
    } else if (isProviderError(error)) {
      reason = error.code;
      if (!error.retryable) {
        return this.completeNeedsAttention(operation, reason);
      }
    } else {
      reason = safeErrorSummary(error);
    }
    return this.requeueOrThrow(operation, reason, delayMs, headroomMs);
  }

  private async completeNeedsAttention(
    operation: OperationRow,
    error: string,
  ): Promise<WorkerMessageOutcome> {
    try {
      await completeOperation(this.db, {
        ...this.leaseIdentity(operation),
        state: 'needs_attention',
        lastError: error,
      });
      this.logger.warn?.('operation_needs_attention', {
        operationId: operation.id,
        type: operation.type,
        error,
      });
      return { outcome: 'needs_attention', operationId: operation.id, error };
    } catch (completeError) {
      return this.handleCompleteError(operation, completeError);
    }
  }

  private async requeueOrThrow(
    operation: OperationRow,
    error: string,
    delayMs: number,
    headroomMs: number,
    waiting = false,
  ): Promise<WorkerMessageOutcome> {
    let result: Awaited<ReturnType<typeof requeueOperation>>;
    try {
      result = await requeueOperation(this.db, {
        ...this.leaseIdentity(operation),
        delayMs,
        headroomMs,
        waiting,
        error,
      });
    } catch (requeueError) {
      return this.handleCompleteError(operation, requeueError);
    }
    if (result.needsAttention) {
      this.logger.warn?.('operation_retry_exhausted', {
        operationId: operation.id,
        type: operation.type,
        error,
      });
      return { outcome: 'needs_attention', operationId: operation.id, error };
    }
    throw new WorkerRetryError(error, delayMs);
  }

  private async completeSafe(
    operation: OperationRow,
    state: 'failed' | 'cancelled' | 'needs_attention',
    error: string,
  ): Promise<void> {
    try {
      await completeOperation(this.db, {
        ...this.leaseIdentity(operation),
        state,
        lastError: error,
      });
    } catch (completeError) {
      if (completeError instanceof DbError && completeError.code === 'OPERATION_LEASE_MISMATCH') {
        return;
      }
      throw completeError;
    }
  }

  private leaseIdentity(operation: OperationRow) {
    if (operation.leaseOwner === null) {
      throw new DbError('OPERATION_LEASE_MISMATCH', 'Operation claim has no lease owner');
    }
    return {
      ownerId: operation.ownerId,
      workerId: operation.leaseOwner,
      operationId: operation.id,
      attempt: operation.attempts,
      onExhausted: this.onExhausted,
    };
  }

  private handleCompleteError(operation: OperationRow, error: unknown): WorkerMessageOutcome {
    if (error instanceof DbError && error.code === 'OPERATION_LEASE_MISMATCH') {
      return { outcome: 'lease_lost', operationId: operation.id };
    }
    throw error;
  }
}

export function generateWorkerId(prefix = 'wrk'): string {
  return `${prefix}_${randomUUID()}`;
}

export type { OperationQueueMessage };
