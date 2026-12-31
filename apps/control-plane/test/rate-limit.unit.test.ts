import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import type { ControlPlaneContainer } from '../src/container.js';
import { loadConfigFromEnv } from '../src/config.js';
import { createApp, type AppEnv } from '../src/http/app.js';
import { InMemoryRateLimiter, isWriteMethod } from '../src/services/rate-limit.js';
import type { AuthenticatedApiKey } from '../src/services/api-keys.js';
import { silentLogger, type Logger } from '../src/util/errors.js';

describe('InMemoryRateLimiter', () => {
  it('allows requests up to the global limit then denies with retryAfterSeconds', () => {
    let now = 1_000_000;
    const limiter = new InMemoryRateLimiter({
      globalPerMinute: 2,
      writePerMinute: 0,
      now: () => now,
    });
    expect(limiter.check({ ownerId: 'own_a', method: 'GET', path: '/v1/sessions' }).allowed).toBe(
      true,
    );
    const second = limiter.check({ ownerId: 'own_a', method: 'GET', path: '/v1/sessions' });
    expect(second).toMatchObject({ allowed: true, remaining: 0, limit: 2 });
    const denied = limiter.check({ ownerId: 'own_a', method: 'GET', path: '/v1/sessions' });
    expect(denied.allowed).toBe(false);
    expect(denied.retryAfterSeconds).toBeGreaterThan(0);
    expect(denied.remaining).toBe(0);
    // Window reset allows traffic again.
    now += 60_000;
    expect(limiter.check({ ownerId: 'own_a', method: 'GET', path: '/v1/sessions' }).allowed).toBe(
      true,
    );
  });

  it('applies the write limit only to write methods and counts both scopes', () => {
    const limiter = new InMemoryRateLimiter({
      globalPerMinute: 10,
      writePerMinute: 2,
      now: () => 0,
    });
    expect(isWriteMethod('POST')).toBe(true);
    expect(isWriteMethod('PATCH')).toBe(true);
    expect(isWriteMethod('DELETE')).toBe(true);
    expect(isWriteMethod('GET')).toBe(false);
    for (let i = 0; i < 5; i += 1) {
      expect(limiter.check({ ownerId: 'own_a', method: 'GET', path: '/v1/sessions' }).allowed).toBe(
        true,
      );
    }
    expect(limiter.check({ ownerId: 'own_a', method: 'POST', path: '/v1/sessions' }).allowed).toBe(
      true,
    );
    expect(
      limiter.check({ ownerId: 'own_a', method: 'PATCH', path: '/v1/sessions/ses_1' }).allowed,
    ).toBe(true);
    const denied = limiter.check({
      ownerId: 'own_a',
      method: 'DELETE',
      path: '/v1/sessions/ses_1',
    });
    expect(denied.allowed).toBe(false);
    expect(denied.scope).toBe('write');
    expect(denied.limit).toBe(2);
    // Other owners have independent budgets.
    expect(limiter.check({ ownerId: 'own_b', method: 'POST', path: '/v1/sessions' }).allowed).toBe(
      true,
    );
    // Rejected write did not consume global quota: GET still allowed.
    expect(limiter.check({ ownerId: 'own_a', method: 'GET', path: '/v1/sessions' }).allowed).toBe(
      true,
    );
  });

  it('disables a scope when its limit is 0', () => {
    const limiter = new InMemoryRateLimiter({ globalPerMinute: 0, writePerMinute: 0 });
    for (let i = 0; i < 50; i += 1) {
      const decision = limiter.check({ ownerId: 'own_a', method: 'POST', path: '/v1/sessions' });
      expect(decision.allowed).toBe(true);
      expect(decision.limit).toBe(0);
    }
    const writeOnly = new InMemoryRateLimiter({ globalPerMinute: 0, writePerMinute: 1 });
    for (let i = 0; i < 20; i += 1) {
      expect(
        writeOnly.check({ ownerId: 'own_a', method: 'GET', path: '/v1/sessions' }).allowed,
      ).toBe(true);
    }
    expect(
      writeOnly.check({ ownerId: 'own_a', method: 'POST', path: '/v1/sessions' }).allowed,
    ).toBe(true);
    const denied = writeOnly.check({ ownerId: 'own_a', method: 'POST', path: '/v1/sessions' });
    expect(denied.allowed).toBe(false);
    expect(denied.scope).toBe('write');
  });

  it('reports retryAfterSeconds based on the remaining window', () => {
    const limiter = new InMemoryRateLimiter({
      globalPerMinute: 1,
      now: () => 59_500,
    });
    expect(limiter.check({ ownerId: 'own_a', method: 'GET', path: '/v1/x' }).allowed).toBe(true);
    const denied = limiter.check({ ownerId: 'own_a', method: 'GET', path: '/v1/x' });
    expect(denied.allowed).toBe(false);
    expect(denied.retryAfterSeconds).toBe(1);
  });
});

describe('rate limit middleware', () => {
  const auth: AuthenticatedApiKey = {
    ownerId: 'own_a',
    apiKeyId: 'key_1',
    keyPrefix: 'abcdef12',
  };

  function makeApp(options: {
    limiter?: InMemoryRateLimiter;
    logger?: Logger;
    authenticate?: (token: string) => Promise<AuthenticatedApiKey | null>;
  }) {
    const container = {
      apiKeys: {
        authenticate: options.authenticate ?? (async () => auth),
      },
      logger: options.logger ?? silentLogger,
      ...(options.limiter ? { rateLimiter: options.limiter } : {}),
    } as unknown as ControlPlaneContainer;
    return createApp(container, {
      registerRoutes(app: Hono<AppEnv>) {
        app.get('/v1/probe', (c) => c.json({ ok: true, ownerId: c.get('auth').ownerId }));
        app.post('/v1/probe', (c) => c.json({ ok: true }));
      },
    });
  }

  it('returns 401 before rate limiting for unauthenticated requests', async () => {
    const limiter = new InMemoryRateLimiter({ globalPerMinute: 0, writePerMinute: 0 });
    const app = makeApp({ limiter, authenticate: async () => null });
    const response = await app.request('/v1/probe', {
      method: 'GET',
      headers: { authorization: 'Bearer bad' },
    });
    expect(response.status).toBe(401);
    expect(response.headers.get('ratelimit-limit')).toBeNull();
  });

  it('adds RateLimit headers on success and returns 429 with Retry-After on excess', async () => {
    let now = 960_000;
    const limiter = new InMemoryRateLimiter({
      globalPerMinute: 2,
      writePerMinute: 1,
      now: () => now,
    });
    const app = makeApp({ limiter });
    const headers = { authorization: `Bearer ${'x'.repeat(10)}` };

    const first = await app.request('/v1/probe', { method: 'GET', headers });
    expect(first.status).toBe(200);
    expect(first.headers.get('ratelimit-limit')).toBe('2');
    expect(first.headers.get('ratelimit-remaining')).toBe('1');
    expect(first.headers.get('ratelimit-reset')).toBe('60');

    const write = await app.request('/v1/probe', { method: 'POST', headers });
    expect(write.status).toBe(200);
    expect(write.headers.get('ratelimit-limit')).toBe('2');

    const denied = await app.request('/v1/probe', { method: 'POST', headers });
    expect(denied.status).toBe(429);
    expect(denied.headers.get('retry-after')).toBe('60');
    expect(denied.headers.get('ratelimit-remaining')).toBe('0');
    const body = (await denied.json()) as { code: string; status: number; requestId: string };
    expect(body.code).toBe('RATE_LIMITED');
    expect(body.status).toBe(429);
    expect(body.requestId.length).toBeGreaterThan(0);

    // /v1/health is exempt from rate limiting.
    for (let i = 0; i < 5; i += 1) {
      const health = await app.request('/v1/health');
      expect(health.status).toBe(200);
    }
    now += 60_000;
    const reset = await app.request('/v1/probe', { method: 'GET', headers });
    expect(reset.status).toBe(200);
  });

  it('works when the container has no rate limiter', async () => {
    const app = makeApp({});
    const headers = { authorization: `Bearer ${'x'.repeat(10)}` };
    for (let i = 0; i < 5; i += 1) {
      const response = await app.request('/v1/probe', { method: 'GET', headers });
      expect(response.status).toBe(200);
      expect(response.headers.get('ratelimit-limit')).toBeNull();
    }
  });

  it('logs request completion without headers or tokens', async () => {
    const lines: string[] = [];
    const logger: Logger = {
      info(message, fields) {
        lines.push(JSON.stringify({ message, ...fields }));
      },
    };
    const app = makeApp({ logger });
    const response = await app.request('/v1/probe', {
      method: 'GET',
      headers: { authorization: `Bearer super-secret-token` },
    });
    expect(response.status).toBe(200);
    const entry = lines.map((line) => JSON.parse(line) as Record<string, unknown>)[0];
    expect(entry?.message).toBe('request_completed');
    expect(entry?.method).toBe('GET');
    expect(entry?.path).toBe('/v1/probe');
    expect(entry?.status).toBe(200);
    expect(entry?.ownerId).toBe('own_a');
    expect(typeof entry?.durationMs).toBe('number');
    expect(JSON.stringify(entry)).not.toContain('super-secret-token');
    expect(entry?.headers).toBeUndefined();
    expect(entry?.authorization).toBeUndefined();
  });
});

describe('rate limit config', () => {
  const baseEnv: NodeJS.ProcessEnv = {
    API_KEY_PEPPER: 'pepper',
    RUNTIME_TOKEN_SECRET: 'runtime-secret',
    VERCEL_ENV: 'production',
    VERCEL_PROJECT_PRODUCTION_URL: 'control-plane.example.test',
  };

  it('enables production defaults in loadConfigFromEnv', () => {
    const config = loadConfigFromEnv(baseEnv);
    expect(config.rateLimitPerMinute).toBe(600);
    expect(config.rateLimitWritePerMinute).toBe(120);
    expect(config.apiKeyPepperPrevious).toBeNull();
  });

  it('uses code-defined limits and reads the previous pepper from env', () => {
    const config = loadConfigFromEnv({
      ...baseEnv,
      RATE_LIMIT_PER_MINUTE: '0',
      RATE_LIMIT_WRITE_PER_MINUTE: '0',
      API_KEY_PEPPER_PREVIOUS: 'old-pepper',
    });
    expect(config.rateLimitPerMinute).toBe(600);
    expect(config.rateLimitWritePerMinute).toBe(120);
    expect(config.apiKeyPepperPrevious).toBe('old-pepper');
  });
});
