import { send as vercelSend } from '@vercel/queue';
import type { OutboundQueueMessage, QueuePublisher } from './types.js';

export type VercelSendFn = (
  topicName: string,
  payload: unknown,
  options?: { idempotencyKey?: string; region?: string },
) => Promise<unknown>;

/**
 * Thin Vercel Queues adapter around the pinned @vercel/queue SDK.
 * The idempotencyKey is always forwarded so duplicate outbox publishes dedupe.
 */
export class VercelQueuePublisher implements QueuePublisher {
  private readonly sendFn: VercelSendFn;
  private readonly region: string | undefined;

  constructor(options: { region?: string; sendFn?: VercelSendFn } = {}) {
    this.region = options.region;
    this.sendFn =
      options.sendFn ??
      ((topic, payload, sendOptions) =>
        vercelSend(topic, payload, {
          ...(sendOptions?.idempotencyKey ? { idempotencyKey: sendOptions.idempotencyKey } : {}),
          ...(sendOptions?.region ? { region: sendOptions.region } : {}),
        }));
  }

  async send(message: OutboundQueueMessage): Promise<void> {
    await this.sendFn(message.topic, message.payload, {
      idempotencyKey: message.idempotencyKey,
      ...(this.region ? { region: this.region } : {}),
    });
  }
}
