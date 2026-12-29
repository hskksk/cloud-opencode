import { expect, it, vi } from 'vitest';
import type { ControlPlaneContainer } from '../src/container.js';
import { createReaperCronHandler } from '../src/functions/reaper-cron.js';
import { FakeQueuePublisher } from '../src/queue/fake-queue.js';
import { makeTestConfig } from './helpers.js';

it('authenticates Cron before scheduling and deduplicates by minute', async () => {
  const queue = new FakeQueuePublisher();
  const logger = { error: vi.fn() };
  const secret = 'test-reaper-cron-token';
  const container = {
    config: makeTestConfig({ reaperCronSecret: secret }),
    queue,
    logger,
  } as unknown as ControlPlaneContainer;
  const url = 'https://control.example/api/cron/reaper';
  let now = new Date('2026-12-27T12:00:00Z');
  const handler = createReaperCronHandler(container, () => now);
  const authorized = { authorization: `Bearer ${secret}` };
  expect((await handler(new Request(url))).status).toBe(405);
  expect((await handler(new Request(url, { method: 'POST' }))).status).toBe(401);
  expect((await handler(new Request(url, { method: 'PUT', headers: authorized }))).status).toBe(
    405,
  );
  expect(queue.attempts).toHaveLength(0);
  expect((await handler(new Request(url, { method: 'POST', headers: authorized }))).status).toBe(
    202,
  );
  expect((await handler(new Request(url, { method: 'POST', headers: authorized }))).status).toBe(
    202,
  );
  expect(queue.accepted).toHaveLength(1);
  now = new Date('2026-12-27T12:01:00Z');
  expect((await handler(new Request(url, { method: 'POST', headers: authorized }))).status).toBe(
    202,
  );
  expect(queue.accepted).toHaveLength(2);
  queue.failNext(new Error(secret));
  expect((await handler(new Request(url, { method: 'POST', headers: authorized }))).status).toBe(
    503,
  );
  expect(JSON.stringify(logger.error.mock.calls)).not.toContain(secret);
  const missing = createReaperCronHandler({ ...container, config: makeTestConfig() });
  expect((await missing(new Request(url, { method: 'POST' }))).status).toBe(503);
});
