import {
  listDueOutbox,
  markOutboxPublished,
  type Db,
  type OutboxEventRow,
} from '@cloud-opencode/db';
import type { OutboundQueueMessage, QueuePublisher } from '../queue/types.js';
import { errorCode, safeErrorSummary, silentLogger, type Logger } from '../util/errors.js';

export interface OutboxPublishable {
  readonly id: string;
  readonly operationId: string;
  readonly topic: string;
  readonly payload: Record<string, unknown>;
  readonly publishedAt?: Date | null;
  readonly deliveryGeneration?: number;
}

export interface PublishOutboxResult {
  readonly outboxId: string;
  readonly operationId: string;
  readonly status: 'published' | 'skipped' | 'failed';
  readonly error?: string;
}

export interface OutboxPublisherOptions {
  readonly db: Db;
  readonly queue: QueuePublisher;
  readonly queueTopic: string;
  readonly logger?: Logger;
}

/**
 * Publishes outbox rows to the queue with operationId as idempotencyKey, then
 * records the publish result in a fresh dispatcher-scoped transaction. It
 * never throws: failures stay unpublished for the scheduled dispatcher/Reaper.
 */
export class OutboxPublisher {
  private readonly db: Db;
  private readonly queue: QueuePublisher;
  private readonly queueTopic: string;
  private readonly logger: Logger;

  constructor(options: OutboxPublisherOptions) {
    this.db = options.db;
    this.queue = options.queue;
    this.queueTopic = options.queueTopic;
    this.logger = options.logger ?? silentLogger;
  }

  async publish(outbox: OutboxPublishable): Promise<PublishOutboxResult> {
    if (outbox.publishedAt !== null && outbox.publishedAt !== undefined) {
      return { outboxId: outbox.id, operationId: outbox.operationId, status: 'skipped' };
    }
    const message: OutboundQueueMessage = {
      topic: this.queueTopic,
      payload: {
        ...outbox.payload,
        operationId: outbox.operationId,
      },
      idempotencyKey: outbox.deliveryGeneration
        ? `${outbox.operationId}_${outbox.deliveryGeneration}`
        : outbox.operationId,
    };
    try {
      await this.queue.send(message);
    } catch (error) {
      const summary = safeErrorSummary(error);
      try {
        await markOutboxPublished(this.db, outbox.id, { success: false, error: summary });
      } catch (markError) {
        this.logger.error?.('outbox_mark_failed_error', {
          outboxId: outbox.id,
          operationId: outbox.operationId,
          code: errorCode(markError),
        });
      }
      this.logger.warn?.('outbox_publish_failed', {
        outboxId: outbox.id,
        operationId: outbox.operationId,
        code: errorCode(error),
      });
      return {
        outboxId: outbox.id,
        operationId: outbox.operationId,
        status: 'failed',
        error: summary,
      };
    }
    try {
      await markOutboxPublished(this.db, outbox.id, { success: true });
    } catch (error) {
      this.logger.error?.('outbox_mark_published_failed', {
        outboxId: outbox.id,
        operationId: outbox.operationId,
        code: errorCode(error),
      });
      return {
        outboxId: outbox.id,
        operationId: outbox.operationId,
        status: 'failed',
        error: safeErrorSummary(error),
      };
    }
    return { outboxId: outbox.id, operationId: outbox.operationId, status: 'published' };
  }
}

export interface DispatchDueOutboxOptions {
  readonly db: Db;
  readonly publisher: OutboxPublisher;
  readonly limit?: number;
}

export interface DispatchDueOutboxSummary {
  readonly attempted: number;
  readonly published: number;
  readonly failed: number;
  readonly skipped: number;
  readonly results: readonly PublishOutboxResult[];
}

/**
 * Dispatcher used by the scheduled Function as a safety net and by tests to
 * recover from interrupted immediate publishes. Each row is published with
 * the same operationId idempotencyKey.
 */
export async function dispatchDueOutbox(
  options: DispatchDueOutboxOptions,
): Promise<DispatchDueOutboxSummary> {
  const items = await listDueOutbox(options.db, { limit: options.limit ?? 20 });
  const results: PublishOutboxResult[] = [];
  for (const item of items) {
    const result = await options.publisher.publish({
      id: item.id,
      operationId: item.operationId,
      topic: item.topic,
      payload: item.payload,
      publishedAt: null,
      deliveryGeneration: item.deliveryGeneration,
    });
    results.push(result);
  }
  return {
    attempted: results.length,
    published: results.filter((result) => result.status === 'published').length,
    failed: results.filter((result) => result.status === 'failed').length,
    skipped: results.filter((result) => result.status === 'skipped').length,
    results,
  };
}

export type { OutboxEventRow };
