import { expect, it } from 'vitest';
import { loadRuntimeAgentConfigFromEnv } from '../src/config.js';
import { buildOpencodeServeEnv } from '../src/main.js';
import { createDrivePaths } from '../src/paths.js';

it('passes only the non-secret GitHub placeholder to OpenCode', () => {
  const config = loadRuntimeAgentConfigFromEnv({
    RUNTIME_SESSION_ID: 'ses_1',
    RUNTIME_ID: 'rtm_1',
    RUNTIME_GENERATION: '1',
    RUNTIME_AGENT_PORT: '8080',
    RUNTIME_TOKEN: 'runtime-token',
    CONTROL_PLANE_URL: 'https://cp.example',
    OPENCODE_PASSWORD: 'opencode-password',
  });
  const paths = createDrivePaths('/vol');
  expect(buildOpencodeServeEnv(config, paths, { GH_TOKEN: 'brokered-by-egress' }).GH_TOKEN).toBe(
    'brokered-by-egress',
  );
  expect(
    buildOpencodeServeEnv(config, paths, { GH_TOKEN: 'real-secret' }).GH_TOKEN,
  ).toBeUndefined();
});
