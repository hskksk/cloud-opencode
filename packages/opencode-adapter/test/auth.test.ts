import { describe, expect, it } from 'vitest';
import {
  FIXED_OPENCODE_VERSION,
  OPENCODE_BASIC_AUTH_USERNAME,
  OpenCodeAdapterError,
  buildOpenCodeBasicAuthHeader,
  createOpenCodeBasicAuthHeaders,
  createOpenCodeServeSpec,
} from '../src/index.js';

describe('OpenCode serve Basic auth', () => {
  it('builds the fixed-username Basic header', () => {
    expect(OPENCODE_BASIC_AUTH_USERNAME).toBe('opencode');
    expect(buildOpenCodeBasicAuthHeader('p@ss word')).toBe(
      `Basic ${Buffer.from('opencode:p@ss word', 'utf8').toString('base64')}`,
    );
    expect(createOpenCodeBasicAuthHeaders('secret')).toEqual({
      authorization: `Basic ${Buffer.from('opencode:secret', 'utf8').toString('base64')}`,
    });
  });

  it('rejects an empty password', () => {
    expect(() => buildOpenCodeBasicAuthHeader('')).toThrowError(OpenCodeAdapterError);
    expect(() => createOpenCodeServeSpec({ password: '' })).toThrowError(OpenCodeAdapterError);
  });

  it('creates the pinned foreground serve spec', () => {
    const spec = createOpenCodeServeSpec({ password: 'local-secret' });
    expect(spec).toEqual({
      command: 'opencode',
      args: ['serve', '--hostname', '127.0.0.1', '--port', '4096'],
      env: { OPENCODE_PASSWORD: 'local-secret' },
      baseUrl: 'http://127.0.0.1:4096',
      username: 'opencode',
      expectedVersion: FIXED_OPENCODE_VERSION,
    });
    expect(FIXED_OPENCODE_VERSION).toBe('2.6.7');
  });
});
