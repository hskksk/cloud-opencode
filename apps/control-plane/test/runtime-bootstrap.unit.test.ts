import { describe, expect, it } from 'vitest';
import { loadConfigFromEnv } from '../src/config.js';
import {
  OPENCODE_API_KEY_PLACEHOLDER,
  buildBootstrapConfig,
  buildEnsureRuntimeInput,
} from '../src/services/runtime-bootstrap.js';

function configWith(env: NodeJS.ProcessEnv = {}) {
  return loadConfigFromEnv({
    API_KEY_PEPPER: 'pepper',
    RUNTIME_TOKEN_SECRET: 'runtime',
    VERCEL_ENV: 'production',
    VERCEL_PROJECT_PRODUCTION_URL: 'cp.example',
    ...env,
  });
}

const session = {
  id: 'ses_1',
  modelProvider: null,
  modelId: null,
  repositoryUrl: null,
  repositoryRef: null,
  opencodeSessionId: null,
};
const runtime = {
  id: 'rtm_1',
  generation: 1,
  sandboxName: 'sandbox-1',
};
const volume = {
  providerRef: 'co-vol-ses_1',
  region: 'hnd1',
};

describe('runtime bootstrap egress settings', () => {
  it('loads OPENCODE_GO_API_KEY for egress brokering and places only a placeholder in bootstrap env', () => {
    const config = configWith({ OPENCODE_GO_API_KEY: 'go-secret' });
    expect(config.opencodeGoApiKey).toBe('go-secret');

    const bootstrap = buildBootstrapConfig(session as never, 'ses_1', 1, config);
    expect(bootstrap.extraEnv).toEqual({ OPENCODE_API_KEY: OPENCODE_API_KEY_PLACEHOLDER });
    expect(JSON.stringify(bootstrap)).not.toContain('go-secret');

    const input = buildEnsureRuntimeInput({
      config,
      session: session as never,
      runtime: runtime as never,
      volume: volume as never,
    });
    expect(input.allowedDomains).toEqual(['cp.example', 'opencode.ai']);
  });

  it('allows github.com only when a repository source is configured', () => {
    const config = configWith({ OPENCODE_GO_API_KEY: 'go-secret' });
    const input = buildEnsureRuntimeInput({
      config,
      session: {
        ...session,
        repositoryUrl: 'https://github.com/example/repo.git',
      } as never,
      runtime: runtime as never,
      volume: volume as never,
    });
    expect(input.allowedDomains).toEqual(['cp.example', 'opencode.ai', 'github.com']);
  });

  it('omits the placeholder when no egress credential is configured', () => {
    const config = configWith();
    expect(config.opencodeGoApiKey).toBeNull();
    const bootstrap = buildBootstrapConfig(session as never, 'ses_1', 1, config);
    expect(bootstrap.extraEnv).toBeUndefined();
  });
});
