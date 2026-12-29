import { GH_TOKEN_PLACEHOLDER } from '@cloud-opencode/contracts';
import { describe, expect, it } from 'vitest';
import { loadRuntimeAgentConfigFromEnv } from '../src/config.js';
import { buildOpencodeServeEnv } from '../src/main.js';
import { createDrivePaths } from '../src/paths.js';

function makeConfig() {
  return loadRuntimeAgentConfigFromEnv({
    RUNTIME_SESSION_ID: 'ses_1',
    RUNTIME_ID: 'rtm_1',
    RUNTIME_GENERATION: '1',
    RUNTIME_AGENT_PORT: '8080',
    RUNTIME_TOKEN: 'runtime-token',
    CONTROL_PLANE_URL: 'https://cp.example',
    OPENCODE_PASSWORD: 'opencode-password',
  });
}

describe('buildOpencodeServeEnv', () => {
  it('passes only the non-secret GitHub placeholder to OpenCode', () => {
    const paths = createDrivePaths('/vol');
    expect(
      buildOpencodeServeEnv(makeConfig(), paths, { GH_TOKEN: GH_TOKEN_PLACEHOLDER }).GH_TOKEN,
    ).toBe(GH_TOKEN_PLACEHOLDER);
    expect(
      buildOpencodeServeEnv(makeConfig(), paths, { GH_TOKEN: 'real-secret' }).GH_TOKEN,
    ).toBeUndefined();
  });
  it('uses persistent mise shims for non-interactive agent commands', () => {
    const env = buildOpencodeServeEnv(makeConfig(), createDrivePaths('/vol'), {
      PATH: '/usr/bin:/bin',
    });
    expect(env.MISE_DATA_DIR).toBe('/vol/home/.local/share/mise');
    expect(env.PATH).toBe('/vol/home/.local/share/mise/shims:/usr/bin:/bin');
  });

  it('passes the non-secret OPENCODE_API_KEY placeholder to opencode serve', () => {
    const env = buildOpencodeServeEnv(makeConfig(), createDrivePaths('/vol'), {
      PATH: '/usr/bin',
      OPENCODE_API_KEY: 'brokered-by-egress',
      OPENCODE_GO_API_KEY: 'must-not-leak',
      OPENCODE_PASSWORD: 'must-not-leak',
      RUNTIME_TOKEN: 'must-not-leak',
    });
    expect(env.OPENCODE_API_KEY).toBe('brokered-by-egress');
    expect(JSON.stringify(env)).not.toContain('must-not-leak');
  });

  it('omits OPENCODE_API_KEY when the runtime-agent env does not provide it', () => {
    const env = buildOpencodeServeEnv(makeConfig(), createDrivePaths('/vol'), {
      PATH: '/usr/bin',
    });
    expect(env.OPENCODE_API_KEY).toBeUndefined();
  });
});
