import { timingSafeEqual } from 'node:crypto';
import type { ControlPlaneContainer } from '../container.js';
import { createDefaultControlPlane } from '../default-container.js';
import { jsonResponse } from '../http/request.js';
import type { OutboundQueueMessage } from '../queue/types.js';

export type ReaperCronHandler = (request: Request) => Promise<Response>;

export interface ReaperCronResult {
  readonly scheduled: true;
  readonly jobId: string;
  readonly message: OutboundQueueMessage;
}

/**
 * Vercel Schedules -> Queue hand-off. Schedule delivery has jitter and can
 * duplicate; the minute-bucket idempotencyKey dedupes queue jobs and Reaper
 * itself is idempotent.
 */
export async function scheduleReaperRun(
  container: ControlPlaneContainer,
  now: Date = new Date(),
): Promise<ReaperCronResult> {
  const bucket = Math.floor(now.getTime() / 60_000);
  const jobId = `reaper_${bucket}`;
  const message: OutboundQueueMessage = {
    topic: container.config.queueTopic,
    idempotencyKey: jobId,
    payload: {
      kind: 'reaper.run',
      jobId,
      scheduledAt: now.toISOString(),
    },
  };
  await container.queue.send(message);
  return { scheduled: true, jobId, message };
}

export function createReaperCronHandler(
  container: ControlPlaneContainer,
  now: () => Date = () => new Date(),
): ReaperCronHandler {
  return async (request: Request) => {
    if (request.method !== 'GET' && request.method !== 'POST') {
      return jsonResponse({ error: 'method_not_allowed' }, { status: 405 });
    }
    const secret = container.config.reaperCronSecret;
    if (!secret) return jsonResponse({ error: 'reaper_schedule_unavailable' }, { status: 503 });
    const actual = Buffer.from(request.headers.get('authorization') ?? '');
    const expected = Buffer.from(`Bearer ${secret}`);
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      return jsonResponse({ error: 'unauthorized' }, { status: 401 });
    }
    try {
      const result = await scheduleReaperRun(container, now());
      return jsonResponse({ scheduled: result.scheduled, jobId: result.jobId }, { status: 202 });
    } catch (error) {
      container.logger.error?.('reaper_schedule_failed', {
        code: error instanceof Error ? error.name : 'unknown',
      });
      return jsonResponse({ error: 'reaper_schedule_failed' }, { status: 503 });
    }
  };
}

let cachedHandler: ReaperCronHandler | null = null;

export function getDefaultReaperCronHandler(): ReaperCronHandler {
  if (cachedHandler !== null) return cachedHandler;
  cachedHandler = createReaperCronHandler(createDefaultControlPlane());
  return cachedHandler;
}

export async function GET(request: Request): Promise<Response> {
  return getDefaultReaperCronHandler()(request);
}

export async function POST(request: Request): Promise<Response> {
  return getDefaultReaperCronHandler()(request);
}
