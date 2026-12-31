import { describe, expect, it } from 'vitest';
import { ZodError, z } from 'zod';
import { DbError } from '@cloud-opencode/db';
import { FIXED_OPENCODE_VERSION } from '@cloud-opencode/opencode-adapter';
import {
  ApiKeyIdSchema,
  HealthSchema,
  MessageSchema,
  ProblemSchema,
  type Message,
} from '@cloud-opencode/contracts';
import {
  computeDeadline,
  deriveRuntimeToken,
  isRepositoryAllowed,
  loadConfigFromEnv,
  normalizeGithubRepository,
  parseGithubAllowedRepositories,
  validateScopedTurnLimits,
} from '../src/config.js';
import {
  negotiateEventAccept,
  negotiateMessageAccept,
  parseAcceptHeader,
} from '../src/http/accept.js';
import { canonicalJson, computeRequestHash } from '../src/http/request.js';
import { toApiProblemError, problemResponse } from '../src/http/problem.js';
import { generateApiKey, hashApiKeySecret, parseApiKey } from '../src/services/api-keys.js';
import { paginateMessages } from '../src/services/history-service.js';
import { FakeQueuePublisher } from '../src/queue/fake-queue.js';
import { parseOperationQueueMessage } from '../src/queue/types.js';
import * as vercelHandlerEntry from '../api/handler.js';
import { HistoryReaderUnavailableError, ApiProblemError } from '../src/errors.js';
import { normalizeVercelRequest } from '../src/functions/public-api.js';

describe('Accept negotiation', () => {
  it('uses application/json for messages by default and */*', () => {
    expect(negotiateMessageAccept(undefined)).toEqual({
      ok: true,
      mediaType: 'application/json',
    });
    expect(negotiateMessageAccept('*/*')).toEqual({
      ok: true,
      mediaType: 'application/json',
    });
  });

  it('prefers text/event-stream when q is higher and JSON on ties', () => {
    expect(negotiateMessageAccept('text/event-stream')).toEqual({
      ok: true,
      mediaType: 'text/event-stream',
    });
    expect(negotiateMessageAccept('application/json;q=0.5, text/event-stream;q=1')).toEqual({
      ok: true,
      mediaType: 'text/event-stream',
    });
    expect(negotiateMessageAccept('text/event-stream;q=0.5, application/json;q=0.5')).toEqual({
      ok: true,
      mediaType: 'application/json',
    });
  });

  it('rejects unsupported or q=0 media ranges with 406 semantics', () => {
    expect(negotiateMessageAccept('image/png')).toEqual({
      ok: false,
      code: 'NOT_ACCEPTABLE',
    });
    expect(negotiateMessageAccept('application/json;q=0, text/event-stream;q=0')).toEqual({
      ok: false,
      code: 'NOT_ACCEPTABLE',
    });
    expect(negotiateMessageAccept('text/event-stream;q=0, */*;q=1')).toEqual({
      ok: true,
      mediaType: 'application/json',
    });
    expect(negotiateEventAccept('application/json')).toEqual({
      ok: false,
      code: 'NOT_ACCEPTABLE',
    });
    expect(negotiateEventAccept(undefined)).toEqual({
      ok: true,
      mediaType: 'text/event-stream',
    });
    expect(negotiateEventAccept('*/*')).toEqual({
      ok: true,
      mediaType: 'text/event-stream',
    });
    expect(parseAcceptHeader('')).toEqual([]);
  });
});

describe('request hashing and idempotency inputs', () => {
  it('canonicalizes JSON key order and excludes Accept', () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}');
    const hash1 = computeRequestHash({
      method: 'post',
      path: '/v1/sessions?ignored=1',
      body: { b: 1, a: 2 },
    });
    const hash2 = computeRequestHash({
      method: 'POST',
      path: '/v1/sessions',
      body: { a: 2, b: 1 },
    });
    expect(hash1).toBe(hash2);
    expect(
      computeRequestHash({ method: 'POST', path: '/v1/sessions', body: { a: 3, b: 1 } }),
    ).not.toBe(hash1);
  });
});

describe('API key helpers', () => {
  it('generates prefixed keys and HMAC hashes secrets', () => {
    const generated = generateApiKey('pepper');
    expect(generated.apiKey.startsWith(`co_${generated.keyPrefix}_`)).toBe(true);
    expect(ApiKeyIdSchema.safeParse(generated.id).success).toBe(true);
    const parsed = parseApiKey(generated.apiKey);
    expect(parsed?.prefix).toBe(generated.keyPrefix);
    expect(parsed).not.toBeNull();
    expect(hashApiKeySecret('pepper', parsed!.secret)).toBe(generated.keyHash);
    expect(hashApiKeySecret('other', parsed!.secret)).not.toBe(generated.keyHash);
    expect(parseApiKey('not-a-key')).toBeNull();
    expect(parseApiKey('co_short_secret')).toBeNull();
  });
});

describe('config helpers', () => {
  it('parses owner-scoped repository allowlists', () => {
    const parsed = parseGithubAllowedRepositories(
      'own_a:Example/Repo,own_b:other/project.git,*:shared/lib',
    );
    expect(parsed).toEqual({
      own_a: ['example/repo'],
      own_b: ['other/project.git'],
      '*': ['shared/lib'],
    });
    expect(normalizeGithubRepository('https://github.com/Example/Repo.git')).toBe('example/repo');
    expect(normalizeGithubRepository('https://github.com/Example/Repo')).toBe('example/repo');
    expect(isRepositoryAllowed(parsed, 'own_a', 'https://github.com/example/repo.git')).toBe(true);
    expect(isRepositoryAllowed(parsed, 'own_b', 'https://github.com/example/repo')).toBe(false);
    expect(isRepositoryAllowed(parsed, 'own_b', 'https://github.com/shared/lib')).toBe(true);
    expect(() => parseGithubAllowedRepositories('bad-entry')).toThrow();
  });

  it('derives deterministic per-generation runtime tokens', () => {
    const first = deriveRuntimeToken('secret', 'ses_abc', 1);
    expect(first).toBe(deriveRuntimeToken('secret', 'ses_abc', 1));
    expect(first).not.toBe(deriveRuntimeToken('secret', 'ses_abc', 2));
    expect(first).not.toBe(deriveRuntimeToken('other', 'ses_abc', 1));
  });

  it('uses code defaults alongside deployment settings and validates required secrets', () => {
    const config = loadConfigFromEnv({
      API_KEY_PEPPER: 'pepper',
      RUNTIME_TOKEN_SECRET: 'runtime',
      VERCEL_ENV: 'production',
      VERCEL_PROJECT_PRODUCTION_URL: 'cp.example',
      VERCEL_URL: 'deployment.example',
      // Ignored: the Control Plane never reads a manually configured URL.
      CONTROL_PLANE_URL: 'https://ignored.example/',
      QUEUE_TOPIC: 'legacy-queue',
      MAX_CONCURRENT_RUNTIMES_PER_OWNER: '2',
      OPENCODE_VERSION: '9.9.9',
      SANDBOX_REGION: 'iad1',
      OPENCODE_DEFAULT_MODEL: 'opencode-go/test-model',
      OPENCODE_ALLOWED_MODELS: 'opencode-go/test-model',
    });
    expect(config.cursorSecret).toBe('pepper');
    expect(config.controlPlaneUrl).toBe('https://cp.example');
    expect(config.queueTopic).toBe('control-operations');
    expect(config.maxConcurrentRuntimesPerOwner).toBe(1);
    expect(config.opencodeVersion).toBe(FIXED_OPENCODE_VERSION);
    expect(config.sandboxRegion).toBe('iad1');
    expect(config.defaultModel).toBe('opencode/big-pickle');
    expect(config.allowedModels).toEqual([]);
    expect(() => loadConfigFromEnv({ API_KEY_PEPPER: 'pepper' })).toThrow(/RUNTIME_TOKEN_SECRET/);
  });

  it('derives the Control Plane URL from Vercel system environment variables', () => {
    const preview = loadConfigFromEnv({
      API_KEY_PEPPER: 'pepper',
      RUNTIME_TOKEN_SECRET: 'runtime',
      VERCEL_ENV: 'preview',
      VERCEL_PROJECT_PRODUCTION_URL: 'cp.example',
      VERCEL_URL: 'branch-deploy.vercel.app',
    });
    expect(preview.controlPlaneUrl).toBe('https://branch-deploy.vercel.app');
    expect(() =>
      loadConfigFromEnv({
        API_KEY_PEPPER: 'pepper',
        RUNTIME_TOKEN_SECRET: 'runtime',
        CONTROL_PLANE_URL: 'https://ignored.example',
      }),
    ).toThrow(/Vercel system environment/);
  });
});

describe('Vercel request normalization', () => {
  it('uses the Vercel Web Function named exports instead of a default Node handler', () => {
    expect('default' in vercelHandlerEntry).toBe(false);
    expect(typeof vercelHandlerEntry.GET).toBe('function');
    expect(typeof vercelHandlerEntry.POST).toBe('function');
  });

  it('handles path-only request URLs and strips rewrite query parameters', () => {
    const relative = new Request('https://api.test/v1/health', {
      headers: { host: 'cloud-opencode-test.vercel.app' },
    });
    Object.defineProperty(relative, 'url', {
      value: '/v1/health?__path=%2Fv1%2Fhealth&path=health&limit=1',
      configurable: true,
    });
    const normalized = normalizeVercelRequest(relative);
    expect(normalized.url).toBe('https://cloud-opencode-test.vercel.app/v1/health?limit=1');

    const rewritten = normalizeVercelRequest(
      new Request('https://api.test/api/handler?__path=/v1/health&path=health'),
    );
    expect(rewritten.url).toBe('https://api.test/v1/health');
  });

  it('reads host headers from plain header records as well', () => {
    const nodeLike = new Request('https://api.test/v1/health');
    Object.defineProperty(nodeLike, 'url', {
      value: '/v1/health?__path=%2Fv1%2Fhealth&path=health',
      configurable: true,
    });
    Object.defineProperty(nodeLike, 'headers', {
      value: { host: 'cloud-opencode-test.vercel.app' },
      configurable: true,
    });
    const normalized = normalizeVercelRequest(nodeLike);
    expect(normalized.url).toBe('https://cloud-opencode-test.vercel.app/v1/health');
  });
});

describe('Problem mapping', () => {
  it('maps DbError, ZodError and explicit API errors to contract problems', () => {
    expect(toApiProblemError(new DbError('SESSION_NOT_FOUND')).code).toBe('SESSION_NOT_FOUND');
    expect(toApiProblemError(new DbError('IDEMPOTENCY_CONFLICT')).code).toBe(
      'IDEMPOTENCY_CONFLICT',
    );
    const inProgress = toApiProblemError(
      new DbError('IDEMPOTENCY_IN_PROGRESS', 'busy', { retryAfterMs: 2500 }),
    );
    expect(inProgress.code).toBe('RATE_LIMITED');
    expect(inProgress.retryAfterSeconds).toBe(3);
    expect(toApiProblemError(new HistoryReaderUnavailableError()).code).toBe(
      'RUNTIME_START_FAILED',
    );
    const parsed = z.object({ a: z.string() }).safeParse({});
    expect(parsed.success).toBe(false);
    expect(toApiProblemError(new ZodError([])).code).toBe('INVALID_REQUEST');
    expect(toApiProblemError(new ApiProblemError('NOT_ACCEPTABLE')).code).toBe('NOT_ACCEPTABLE');
    expect(toApiProblemError(new Error('secret detail')).code).toBe('INTERNAL_ERROR');
  });

  it('renders RFC 9457 application/problem+json with requestId', async () => {
    const response = problemResponse(
      'req_123',
      new ApiProblemError('RATE_LIMITED', { retryAfterSeconds: 60 }),
    );
    expect(response.status).toBe(429);
    expect(response.headers.get('content-type')).toContain('application/problem+json');
    expect(response.headers.get('retry-after')).toBe('60');
    const body = ProblemSchema.parse(await response.json());
    expect(body).toMatchObject({
      code: 'RATE_LIMITED',
      status: 429,
      requestId: 'req_123',
    });
    expect(HealthSchema.parse({ status: 'ok' }).status).toBe('ok');
  });
});

describe('message pagination', () => {
  function message(id: string, created: number, type: 'user' | 'assistant' = 'user'): Message {
    return MessageSchema.parse({
      id,
      type,
      content: type === 'user' ? [{ type: 'text', text: id }] : [{ type: 'text', text: id }],
      time: { created },
    });
  }

  it('paginates ascending and descending by (time.created, id)', () => {
    const messages = [message('m3', 3), message('m1', 1), message('m2', 2), message('m2b', 2)];
    const page1 = paginateMessages({ messages, limit: 2, order: 'asc', cursor: null });
    expect(page1.items.map((item) => item.id)).toEqual(['m1', 'm2']);
    expect(page1.nextCursor).toEqual({ createdAt: 2, id: 'm2' });
    const page2 = paginateMessages({
      messages,
      limit: 2,
      order: 'asc',
      cursor: page1.nextCursor,
    });
    expect(page2.items.map((item) => item.id)).toEqual(['m2b', 'm3']);
    expect(page2.nextCursor).toBeNull();

    const desc1 = paginateMessages({ messages, limit: 1, order: 'desc', cursor: null });
    expect(desc1.items.map((item) => item.id)).toEqual(['m3']);
    const desc2 = paginateMessages({
      messages,
      limit: 2,
      order: 'desc',
      cursor: desc1.nextCursor,
    });
    expect(desc2.items.map((item) => item.id)).toEqual(['m2b', 'm2']);
  });
});

describe('fake queue and queue message validation', () => {
  it('deduplicates repeated publishes by idempotencyKey', async () => {
    const queue = new FakeQueuePublisher();
    const message = {
      topic: 'control-operations',
      payload: { operationId: 'op_1' },
      idempotencyKey: 'op_1',
    };
    await queue.send(message);
    await queue.send(message);
    expect(queue.attempts).toHaveLength(2);
    expect(queue.accepted).toHaveLength(1);
    expect(queue.accepted[0]?.idempotencyKey).toBe('op_1');
  });

  it('validates operation queue messages conservatively', () => {
    expect(parseOperationQueueMessage({ operationId: 'op_1', sessionId: 'ses_1' })).toEqual({
      operationId: 'op_1',
      sessionId: 'ses_1',
    });
    expect(() => parseOperationQueueMessage({})).toThrow(/operationId/);
    expect(() => parseOperationQueueMessage(null)).toThrow();
  });
});

describe('Turn limits', () => {
  it('defaults scoped Turns to 25 minutes within a 30 minute Sandbox', () => {
    const config = loadConfigFromEnv(
      {
        API_KEY_PEPPER: 'pepper',
        RUNTIME_TOKEN_SECRET: 'runtime-secret',
        TURN_TIMEOUT_MS: '3600000',
        SANDBOX_TIMEOUT_MS: '300000',
      },
      { controlPlaneUrl: 'localhost:3000' },
    );
    expect(config).toMatchObject({
      turnTimeoutMs: 1_500_000,
      sandboxTimeoutMs: 1_800_000,
    });
  });

  it.each([
    [30_000, 30_000],
    [30_001, 30_000],
    [0, 30_000],
    [25_000.5, 30_000],
    [25_000, Number.MAX_SAFE_INTEGER + 1],
  ])('rejects scoped limits %s / %s', (turn, sandbox) => {
    expect(() =>
      validateScopedTurnLimits({
        turnTimeoutMs: turn,
        sandboxTimeoutMs: sandbox,
      }),
    ).toThrow();
  });

  it('uses a shorter observed expiry and never extends a persisted deadline', () => {
    const limits = { turnTimeoutMs: 25_000, sandboxTimeoutMs: 30_000 };
    const createdAt = new Date(10_000);
    expect(computeDeadline(limits, createdAt)).toEqual({
      deadlineAt: new Date(35_000),
      stopBy: new Date(40_000),
    });
    const shortened = computeDeadline(limits, createdAt, new Date(38_000));
    expect(shortened).toEqual({ deadlineAt: new Date(33_000), stopBy: new Date(38_000) });
    expect(computeDeadline(limits, createdAt, new Date(45_000), shortened.deadlineAt)).toEqual(
      shortened,
    );
  });
});
