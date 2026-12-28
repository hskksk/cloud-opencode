import { describe, expect, it } from 'vitest';
import { loadConfigFromEnv } from '../src/config.js';
import {
  OPENCODE_API_KEY_PLACEHOLDER,
  buildBootstrapConfig,
  buildEnsureRuntimeInput,
  buildGithubAllowedRepositories,
  buildScopedBootstrapInput,
  buildScopedRuntimeInput,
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
  it('keeps Git push disabled unless explicitly enabled', () => {
    expect(configWith().githubAllowPush).toBe(false);
    expect(configWith().githubAllowPrCreate).toBe(false);
    expect(configWith({ GITHUB_ALLOW_PUSH: 'true' }).githubAllowPush).toBe(true);
    expect(configWith({ GITHUB_ALLOW_PR_CREATE: 'true' }).githubAllowPrCreate).toBe(true);
    expect(() => configWith({ GITHUB_ALLOW_PUSH: 'yes' })).toThrow('GITHUB_ALLOW_PUSH');
    expect(() => configWith({ GITHUB_ALLOW_PR_CREATE: 'yes' })).toThrow('GITHUB_ALLOW_PR_CREATE');
  });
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
    expect(input.allowedDomains).toEqual(['cp.example', 'opencode.ai', 'github.com']);
  });

  it('extracts owner-scoped GitHub repositories for egress brokering without exposing the token', () => {
    const config = configWith({
      GITHUB_TOKEN: 'gh-secret',
      GITHUB_ALLOWED_REPOSITORIES: 'own_a:Example/Repo, *:shared/library',
    });
    expect(config.githubToken).toBe('gh-secret');
    expect(buildBootstrapConfig(session as never, 'ses_1', 1, config).extraEnv).toEqual({
      GH_TOKEN: 'brokered-by-egress',
    });

    const input = buildEnsureRuntimeInput({
      config,
      session: { ...session, ownerId: 'own_a' } as never,
      runtime: runtime as never,
      volume: volume as never,
    });
    expect(input.allowedDomains).toEqual([
      'cp.example',
      'opencode.ai',
      'github.com',
      'api.github.com',
    ]);
    expect(input.githubAllowedRepositories).toEqual(['shared/library', 'example/repo']);
    expect(JSON.stringify(input)).not.toContain('gh-secret');
    expect(
      buildGithubAllowedRepositories({ ...session, ownerId: 'own_b' } as never, config),
    ).toEqual(['shared/library']);
  });

  it('requires stored scoped identity and preserves brokered credentials', () => {
    const config = configWith({ SANDBOX_MODE: 'scoped', OPENCODE_GO_API_KEY: 'go-secret' });
    const input = {
      config,
      session: session as never,
      runtime: { ...runtime, sandboxSessionId: 'actual-vm' } as never,
      volume: volume as never,
    };
    expect(buildScopedBootstrapInput(input)).toMatchObject({
      ref: {
        sandboxName: runtime.sandboxName,
        ownership: { sandboxSessionId: 'actual-vm', driveName: volume.providerRef },
      },
      bootstrap: { extraEnv: { OPENCODE_API_KEY: OPENCODE_API_KEY_PLACEHOLDER } },
    });
    expect(JSON.stringify(buildScopedBootstrapInput(input))).not.toContain('go-secret');
    expect(() =>
      buildScopedRuntimeInput({
        ...input,
        runtime: { ...runtime, sandboxName: null } as never,
      }),
    ).toThrow('names must be reserved');
    expect(() =>
      buildScopedBootstrapInput({
        ...input,
        runtime: runtime as never,
      }),
    ).toThrow('session ID must be confirmed');
  });

  it('omits the placeholder when no egress credential is configured', () => {
    const config = configWith();
    expect(config.opencodeGoApiKey).toBeNull();
    const bootstrap = buildBootstrapConfig(session as never, 'ses_1', 1, config);
    expect(bootstrap.extraEnv).toBeUndefined();
  });
});
