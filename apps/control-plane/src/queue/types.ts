export interface OutboundQueueMessage {
  readonly topic: string;
  readonly payload: Readonly<Record<string, unknown>>;
  /** Queue idempotency key. For outbox operations this is always operationId. */
  readonly idempotencyKey: string;
}

export interface QueuePublisher {
  send(message: OutboundQueueMessage): Promise<void>;
}

export interface OperationQueueMessage {
  readonly operationId: string;
  readonly sessionId?: string;
  readonly turnId?: string;
  readonly runtimeGeneration?: number;
  readonly traceId?: string;
}

export function parseOperationQueueMessage(value: unknown): OperationQueueMessage {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Queue message must be an object');
  }
  const record = value as Record<string, unknown>;
  if (typeof record.operationId !== 'string' || record.operationId.length === 0) {
    throw new Error('Queue message is missing operationId');
  }
  return {
    operationId: record.operationId,
    ...(typeof record.sessionId === 'string' ? { sessionId: record.sessionId } : {}),
    ...(typeof record.turnId === 'string' ? { turnId: record.turnId } : {}),
    ...(typeof record.runtimeGeneration === 'number'
      ? { runtimeGeneration: record.runtimeGeneration }
      : {}),
    ...(typeof record.traceId === 'string' ? { traceId: record.traceId } : {}),
  };
}
