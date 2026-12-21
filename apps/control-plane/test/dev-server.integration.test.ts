import { afterEach, describe, expect, it } from 'vitest';
import { startDevServer, type DevServerHandle } from '../src/dev-server.js';
import { hasDatabase, TEST_DATABASE_URL } from './helpers.js';

const describeIntegration = hasDatabase ? describe : describe.skip;

describeIntegration('Control Plane dev server', () => {
  let handle: DevServerHandle | null = null;

  afterEach(async () => {
    if (handle !== null) await handle.close();
    handle = null;
  });

  it('serves the public API over Node HTTP with fake providers', async () => {
    handle = await startDevServer({
      env: {
        DATABASE_URL: TEST_DATABASE_URL,
        API_KEY_PEPPER: 'dev-test-pepper',
        RUNTIME_TOKEN_SECRET: 'dev-test-runtime-secret',
        PORT: '0',
        HOST: '127.0.0.1',
      },
      stdout: () => undefined,
    });
    expect(handle.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    const health = await fetch(`${handle.url}/v1/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ status: 'ok' });

    const unauthorized = await fetch(`${handle.url}/v1/sessions?limit=1`);
    expect(unauthorized.status).toBe(401);
    const problem = (await unauthorized.json()) as { code?: string };
    expect(problem.code).toBe('UNAUTHORIZED');
  });
});
