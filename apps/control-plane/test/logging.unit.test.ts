import { describe, expect, it } from 'vitest';
import {
  REDACTED,
  createJsonLogger,
  maskSecrets,
  maskSecretsInString,
  parseLogLevel,
} from '../src/util/logging.js';
import { safeErrorSummary } from '../src/util/errors.js';
import { DbApiKeyService, generateApiKey, hashApiKeySecret } from '../src/services/api-keys.js';

describe('secret masking', () => {
  it('masks bearer tokens, API keys, GitHub tokens, sk keys and JWTs', () => {
    const coKey = generateApiKey('pepper').apiKey;
    const samples = [
      'Authorization: Bearer abc.def-ghi_123',
      `key=${coKey}`,
      'ghp_abcdefghijklmnopqrstuvwxyz0123456789',
      'github_pat_11ABCDEFG_abcdefghijklmnopqrstuvwxyz0123456789',
      'sk-proj-abcdefghijklmnop1234567890',
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnopqrstuvwxyz',
    ];
    for (const sample of samples) {
      const masked = maskSecretsInString(sample);
      expect(masked).toContain(REDACTED);
      expect(masked).not.toContain(coKey);
      expect(masked).not.toContain('abcdefghijklmnopqrstuvwxyz0123456789');
      expect(masked).not.toContain('sk-proj-abcdefghijklmnop');
      expect(masked).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    }
    expect(maskSecretsInString('Authorization: Bearer abc.def-ghi_123')).toBe(
      `Authorization: Bearer ${REDACTED}`,
    );
  });

  it('masks URL userinfo and env-style assignments', () => {
    const url = maskSecretsInString('postgresql://user:sup3rsecret@db.example.com:5432/postgres');
    expect(url).not.toContain('sup3rsecret');
    expect(url).not.toContain('user:');
    expect(url).toContain('db.example.com');
    const envLine = maskSecretsInString('API_KEY_PEPPER=pepper-value RUNTIME_TOKEN_SECRET=abc123');
    expect(envLine).not.toContain('pepper-value');
    expect(envLine).not.toContain('abc123');
    expect(envLine).toContain(`API_KEY_PEPPER=${REDACTED}`);
    expect(envLine).toContain(`RUNTIME_TOKEN_SECRET=${REDACTED}`);
  });

  it('masks sensitive field names recursively and keeps safe values', () => {
    const masked = maskSecrets({
      authorization: 'Bearer leaked',
      headers: { cookie: 'sid=abc', 'x-request-id': 'req_1' },
      apiKey: 'co_abcdefgh_secretsecretsecretsecretsecretsecret',
      api_key: 'raw',
      keyHash: 'hash',
      pepper: 'pepper',
      password: 'pw',
      credentials: { user: 'a', pass: 'b' },
      nested: [{ token: 't', ok: true }, 'plain'],
      ownerId: 'own_a',
    }) as Record<string, unknown>;
    expect(masked.authorization).toBe(REDACTED);
    expect(masked.apiKey).toBe(REDACTED);
    expect(masked.api_key).toBe(REDACTED);
    expect(masked.keyHash).toBe(REDACTED);
    expect(masked.pepper).toBe(REDACTED);
    expect(masked.password).toBe(REDACTED);
    expect(masked.credentials).toBe(REDACTED);
    expect((masked.headers as Record<string, unknown>).cookie).toBe(REDACTED);
    expect((masked.headers as Record<string, unknown>)['x-request-id']).toBe('req_1');
    expect((masked.nested as unknown[])[0]).toEqual({ token: REDACTED, ok: true });
    expect((masked.nested as unknown[])[1]).toBe('plain');
    expect(masked.ownerId).toBe('own_a');
  });

  it('handles Error instances, circular references, depth and long strings', () => {
    const error = new Error('failed with Bearer topsecret123456');
    (error as Error & { code?: string }).code = 'E_FAIL';
    const errorMasked = maskSecrets({ error }) as { error: Record<string, unknown> };
    expect(errorMasked.error.name).toBe('Error');
    expect(String(errorMasked.error.message)).toContain(REDACTED);
    expect(String(errorMasked.error.message)).not.toContain('topsecret123456');
    expect(errorMasked.error.code).toBe('E_FAIL');

    const circular: Record<string, unknown> = { name: 'root' };
    circular.self = circular;
    const circularMasked = maskSecrets(circular) as Record<string, unknown>;
    expect(circularMasked.self).toBe('[Circular]');

    const deep = { a: { b: { c: { d: { e: { f: { g: 'x' } } } } } } };
    const deepMasked = maskSecrets(deep, { maxDepth: 3 }) as Record<string, unknown>;
    expect(JSON.stringify(deepMasked)).toContain('[MaxDepth]');

    const longString = 'a'.repeat(5000);
    const longMasked = maskSecrets({ value: longString }, { maxStringLength: 100 }) as {
      value: string;
    };
    expect(longMasked.value.length).toBeLessThan(200);
    expect(longMasked.value).toContain('[truncated]');
  });
});

describe('createJsonLogger', () => {
  it('writes JSON lines with level filtering and injected sink/clock/base', () => {
    const lines: string[] = [];
    const logger = createJsonLogger({
      level: 'warn',
      sink: (line) => lines.push(line),
      now: () => new Date('2026-12-19T00:00:00.000Z'),
      base: { service: 'control-plane' },
    });
    logger.debug?.('debug_message');
    logger.info?.('info_message');
    logger.warn?.('warn_message', { requestId: 'req_1', authorization: 'Bearer abc' });
    logger.error?.('error_message', {
      error: new Error('token=ghp_abcdefghijklmnopqrstuvwxyz0123456789'),
    });
    expect(lines).toHaveLength(2);
    const warnEntry = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;
    expect(warnEntry).toMatchObject({
      time: '2026-12-19T00:00:00.000Z',
      level: 'warn',
      msg: 'warn_message',
      service: 'control-plane',
      requestId: 'req_1',
    });
    expect(warnEntry.authorization).toBe(REDACTED);
    expect(lines[0]).not.toContain('Bearer abc');
    const errorEntry = JSON.parse(lines[1] ?? '{}') as Record<string, unknown>;
    expect(errorEntry.level).toBe('error');
    expect(lines[1]).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123456789');
    const errorField = errorEntry.error as Record<string, unknown>;
    expect(String(errorField.message)).toContain(REDACTED);
  });

  it('masks secrets in the message itself and parses levels', () => {
    const lines: string[] = [];
    const logger = createJsonLogger({ level: 'info', sink: (line) => lines.push(line) });
    logger.info?.('failed Authorization: Bearer abcdef123456');
    expect(lines[0]).toContain(REDACTED);
    expect(lines[0]).not.toContain('abcdef123456');
    expect(parseLogLevel('DEBUG')).toBe('debug');
    expect(parseLogLevel('nope')).toBeNull();
    expect(parseLogLevel(undefined)).toBeNull();
  });
});

describe('safeErrorSummary masking', () => {
  it('keeps plain messages unchanged and masks secret-looking content', () => {
    expect(safeErrorSummary(new Error('connection refused'))).toBe('Error: connection refused');
    const summary = safeErrorSummary(
      new Error('auth failed for Bearer abc.def.ghi and API_KEY_PEPPER=supersecret'),
    );
    expect(summary).not.toContain('abc.def.ghi');
    expect(summary).not.toContain('supersecret');
    expect(summary).toContain(REDACTED);
    expect(safeErrorSummary({ code: 'MY_CODE' })).toBe('MY_CODE');
  });
});

describe('DbApiKeyService previous pepper wiring', () => {
  it('accepts previous pepper option without breaking the default constructor', async () => {
    // Pure construction check; database behaviour is covered by integration tests.
    const fakeDb = {} as never;
    const service = new DbApiKeyService(fakeDb, 'current', { previousPepper: 'previous' });
    await expect(service.authenticate('not-a-key')).resolves.toBeNull();
    expect(hashApiKeySecret('current', 'secret')).not.toBe(hashApiKeySecret('previous', 'secret'));
  });
});
