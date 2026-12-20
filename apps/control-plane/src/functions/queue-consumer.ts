import { handleCallback } from '@vercel/queue';
import type { ControlPlaneContainer } from '../container.js';
import { createDefaultControlPlane } from '../default-container.js';
import { WorkerRetryError } from '../workers/operation-worker.js';
import type { OperationQueueMessage } from '../queue/types.js';

export type QueueCallbackHandler = (requestOrEvent: Request) => Promise<Response>;

export function createQueueConsumerHandler(container: ControlPlaneContainer): QueueCallbackHandler {
  return handleCallback<OperationQueueMessage>(
    async (message, metadata) => {
      container.logger.info?.('queue_message_received', {
        operationId: typeof message?.operationId === 'string' ? message.operationId : null,
        deliveryCount: metadata.deliveryCount,
        messageId: metadata.messageId,
      });
      await container.worker.handleMessage(message, {
        deliveryCount: metadata.deliveryCount,
        messageId: metadata.messageId,
      });
    },
    {
      visibilityTimeoutSeconds: Math.max(30, container.config.workerLeaseSeconds + 30),
      retry: (error, metadata) => {
        if (error instanceof WorkerRetryError) {
          return { afterSeconds: Math.max(1, Math.ceil(error.delayMs / 1000)) };
        }
        const attempt = Math.max(1, metadata.deliveryCount);
        const delay = Math.min(300, 2 ** Math.min(attempt - 1, 8));
        return { afterSeconds: delay };
      },
    },
  );
}

let cachedHandler: QueueCallbackHandler | null = null;

export function getDefaultQueueConsumerHandler(): QueueCallbackHandler {
  if (cachedHandler !== null) return cachedHandler;
  cachedHandler = createQueueConsumerHandler(createDefaultControlPlane());
  return cachedHandler;
}

export async function POST(request: Request): Promise<Response> {
  return getDefaultQueueConsumerHandler()(request);
}
