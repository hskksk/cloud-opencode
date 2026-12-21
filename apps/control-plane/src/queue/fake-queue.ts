import type { OutboundQueueMessage, QueuePublisher } from './types.js';

export interface FakeQueuePublisherOptions {
  /** Mimic Vercel Queue idempotencyKey dedupe. Defaults to true. */
  dedupe?: boolean;
}

/**
 * Deterministic in-memory QueuePublisher for tests and local fake wiring.
 * Tracks every send attempt separately from accepted (delivered) messages so
 * duplicate-publish tests can assert both the idempotencyKey and dedupe.
 */
export class FakeQueuePublisher implements QueuePublisher {
  readonly attempts: OutboundQueueMessage[] = [];
  readonly accepted: OutboundQueueMessage[] = [];
  private readonly dedupe: boolean;
  private readonly byKey = new Map<string, OutboundQueueMessage>();
  private failureQueue: Error[] = [];

  constructor(options: FakeQueuePublisherOptions = {}) {
    this.dedupe = options.dedupe ?? true;
  }

  failNext(error: Error = new Error('queue send failed')): void {
    this.failureQueue.push(error);
  }

  failNextTimes(count: number, error: Error = new Error('queue send failed')): void {
    for (let i = 0; i < count; i += 1) this.failureQueue.push(error);
  }

  async send(message: OutboundQueueMessage): Promise<void> {
    this.attempts.push(message);
    const failure = this.failureQueue.shift();
    if (failure) throw failure;
    const key = `${message.topic}\u0000${message.idempotencyKey}`;
    if (this.dedupe && this.byKey.has(key)) {
      return;
    }
    const copy: OutboundQueueMessage = {
      topic: message.topic,
      payload: { ...message.payload },
      idempotencyKey: message.idempotencyKey,
    };
    this.byKey.set(key, copy);
    this.accepted.push(copy);
  }
}
