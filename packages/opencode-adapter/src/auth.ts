import { OpenCodeAdapterError } from './errors.js';

/** OpenCode V2 serve username. The username is fixed; only the password varies. */
export const OPENCODE_BASIC_AUTH_USERNAME = 'opencode';
export const OPENCODE_DEFAULT_HOSTNAME = '127.0.0.1';
export const OPENCODE_DEFAULT_PORT = 4096;
export const OPENCODE_DEFAULT_BASE_URL = `http://${OPENCODE_DEFAULT_HOSTNAME}:${OPENCODE_DEFAULT_PORT}`;

/** The client and CLI versions this adapter was verified against. */
export const FIXED_OPENCODE_VERSION = '2.6.7';

export function buildOpenCodeBasicAuthHeader(password: string): string {
  if (typeof password !== 'string' || password.length === 0) {
    throw new OpenCodeAdapterError(
      'OPENCODE_INVALID_CONFIG',
      'OpenCode serve password must be a non-empty string',
    );
  }
  const encoded = Buffer.from(`${OPENCODE_BASIC_AUTH_USERNAME}:${password}`, 'utf8').toString(
    'base64',
  );
  return `Basic ${encoded}`;
}

export function createOpenCodeBasicAuthHeaders(password: string): { authorization: string } {
  return { authorization: buildOpenCodeBasicAuthHeader(password) };
}

export interface OpenCodeServeSpecOptions {
  readonly password: string;
  readonly hostname?: string;
  readonly port?: number;
}

export interface OpenCodeServeSpec {
  readonly command: 'opencode';
  readonly args: readonly string[];
  readonly env: { readonly OPENCODE_PASSWORD: string };
  readonly baseUrl: string;
  readonly username: typeof OPENCODE_BASIC_AUTH_USERNAME;
  readonly expectedVersion: string;
}

/**
 * Builds the foreground `opencode serve` launch specification expected by the runtime-agent.
 * The process manager owns the lifecycle; this helper only fixes the authentication contract.
 */
export function createOpenCodeServeSpec(options: OpenCodeServeSpecOptions): OpenCodeServeSpec {
  if (typeof options.password !== 'string' || options.password.length === 0) {
    throw new OpenCodeAdapterError(
      'OPENCODE_INVALID_CONFIG',
      'OPENCODE_PASSWORD must be a non-empty string for opencode serve',
    );
  }
  const hostname = options.hostname ?? OPENCODE_DEFAULT_HOSTNAME;
  const port = options.port ?? OPENCODE_DEFAULT_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new OpenCodeAdapterError('OPENCODE_INVALID_CONFIG', 'OpenCode port must be 1..65535');
  }
  return {
    command: 'opencode',
    args: ['serve', '--hostname', hostname, '--port', String(port)],
    env: { OPENCODE_PASSWORD: options.password },
    baseUrl: `http://${hostname}:${port}`,
    username: OPENCODE_BASIC_AUTH_USERNAME,
    expectedVersion: FIXED_OPENCODE_VERSION,
  };
}
