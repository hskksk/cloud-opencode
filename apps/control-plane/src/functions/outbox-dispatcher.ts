import type { ControlPlaneContainer } from '../container.js';
import { createDefaultControlPlane } from '../default-container.js';
import { jsonResponse } from '../http/request.js';

export type OutboxDispatchHandler = (request: Request) => Promise<Response>;

export function createOutboxDispatchHandler(
  container: ControlPlaneContainer,
): OutboxDispatchHandler {
  return async (request: Request) => {
    if (request.method !== 'GET' && request.method !== 'POST') {
      return jsonResponse({ error: 'method_not_allowed' }, { status: 405 });
    }
    const url = new URL(request.url);
    const rawLimit = url.searchParams.get('limit');
    let limit: number | undefined;
    if (rawLimit !== null) {
      const parsed = Number(rawLimit);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 200) {
        return jsonResponse({ error: 'invalid_limit' }, { status: 400 });
      }
      limit = parsed;
    }
    const summary = await container.dispatcher.dispatchDue(limit);
    return jsonResponse(summary, { status: 200 });
  };
}

let cachedHandler: OutboxDispatchHandler | null = null;

export function getDefaultOutboxDispatchHandler(): OutboxDispatchHandler {
  if (cachedHandler !== null) return cachedHandler;
  cachedHandler = createOutboxDispatchHandler(createDefaultControlPlane());
  return cachedHandler;
}

export async function GET(request: Request): Promise<Response> {
  return getDefaultOutboxDispatchHandler()(request);
}

export async function POST(request: Request): Promise<Response> {
  return getDefaultOutboxDispatchHandler()(request);
}
