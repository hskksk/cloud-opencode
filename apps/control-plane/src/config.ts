import { createHmac } from 'node:crypto';
import { FIXED_OPENCODE_VERSION } from '@cloud-opencode/opencode-adapter';

interface TurnLimits {
  readonly turnTimeoutMs: number;
  readonly sandboxTimeoutMs: number;
}

export const CONTROL_PLANE_DEFAULTS = {
  queueTopic: 'control-operations',
  turnTimeoutMs: 25 * 60_000,
  sandboxTimeoutMs: 30 * 60_000,
  agentPort: 8080,
  opencodeVersion: FIXED_OPENCODE_VERSION,
  maxConcurrentRuntimesPerOwner: 1,
  journalTtlHours: 24,
  idempotencyTtlHours: 48,
  workerLeaseSeconds: 60,
  workerRetryDelayMs: 1_000,
  workerMaxAttempts: 5,
  workerId: null,
  scopedSandboxIdleDeleteMs: 8 * 24 * 60 * 60_000,
  promptReconcileTimeoutMs: 5 * 60_000,
  relayCloseMarginMs: 30_000,
  relayMaxDurationMs: 5 * 60_000,
  relayKeepAliveMs: 15_000,
  relayFallbackPollMs: 2_000,
  relayReconnectBaseMs: 250,
  relayReconnectMaxMs: 5_000,
  agentCallbackTimeoutMs: 15_000,
  reaperStaleQueueMs: 5 * 60_000,
  reaperJitterMs: 60_000,
  reaperStalledResourceMs: 5 * 60_000,
  reaperTombstoneRetentionMs: 30 * 24 * 60 * 60_000,
  rateLimitPerMinute: 600,
  rateLimitWritePerMinute: 120,
} as const satisfies Partial<ControlPlaneConfig>;

export interface ControlPlaneConfig {
  readonly apiKeyPepper: string;
  readonly cursorSecret: string;
  readonly runtimeTokenSecret: string;
  readonly controlPlaneUrl: string;
  readonly queueTopic: string;
  readonly sandboxRegion: string;
  readonly sandboxImage?: string | null;
  readonly sandboxTimeoutMs: number;
  readonly agentPort: number;
  readonly opencodeVersion: string;
  readonly opencodeGoApiKey: string | null;
  readonly defaultModel: string | null;
  readonly allowedModels: readonly string[];
  readonly githubAllowedRepositories: Readonly<Record<string, readonly string[]>>;
  readonly githubToken?: string | null;
  readonly maxConcurrentRuntimesPerOwner: number;
  readonly journalTtlHours: number;
  readonly idempotencyTtlHours: number;
  readonly workerLeaseSeconds: number;
  readonly workerRetryDelayMs: number;
  readonly scopedSandboxIdleDeleteMs?: number;
  readonly workerMaxAttempts: number;
  readonly workerId: string | null;
  readonly reaperCronSecret?: string | null;
  // T09 turn execution / relay settings. Optional so T08-shaped configs stay valid.
  readonly supabaseUrl?: string | null;
  readonly supabaseSecretKey?: string | null;
  readonly turnTimeoutMs?: number;
  readonly promptReconcileTimeoutMs?: number;
  readonly relayCloseMarginMs?: number;
  readonly relayMaxDurationMs?: number;
  readonly relayKeepAliveMs?: number;
  readonly relayFallbackPollMs?: number;
  readonly relayReconnectBaseMs?: number;
  readonly relayReconnectMaxMs?: number;
  readonly agentCallbackTimeoutMs?: number;
  // T10 Reaper / lifecycle thresholds.
  readonly reaperStaleQueueMs?: number;
  readonly reaperJitterMs?: number;
  readonly reaperStalledResourceMs?: number;
  readonly reaperTombstoneRetentionMs?: number;
  // T12 hardening: optional so pre-T12 configs stay valid. Undefined in
  // createControlPlane means rate limiting is disabled unless a limiter is
  // injected; loadConfigFromEnv enables the production defaults (600 / 120).
  readonly rateLimitPerMinute?: number;
  readonly rateLimitWritePerMinute?: number;
  // Previous API key pepper accepted during rotation. Keys verified with the
  // previous pepper are rehashed with the current pepper on successful auth.
  readonly apiKeyPepperPrevious?: string | null;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (value === undefined || value.trim().length === 0) {
    throw new Error(`${name} is required`);
  }
  return value;
}

function optionalString(env: NodeJS.ProcessEnv, name: string): string | null {
  const value = env[name];
  if (value === undefined || value.trim().length === 0) return null;
  return value.trim();
}

export function validateScopedTurnLimits(limits: {
  readonly turnTimeoutMs?: number;
  readonly sandboxTimeoutMs: number;
}): void {
  const { turnTimeoutMs = CONTROL_PLANE_DEFAULTS.turnTimeoutMs, sandboxTimeoutMs } = limits;
  if (!Number.isSafeInteger(turnTimeoutMs) || turnTimeoutMs <= 0) {
    throw new Error('turnTimeoutMs must be a positive safe integer');
  }
  if (!Number.isSafeInteger(sandboxTimeoutMs) || sandboxTimeoutMs <= 0) {
    throw new Error('sandboxTimeoutMs must be a positive safe integer');
  }
  if (turnTimeoutMs >= sandboxTimeoutMs) {
    throw new Error('turnTimeoutMs must be less than sandboxTimeoutMs in scoped mode');
  }
}

export function computeDeadline(
  limits: TurnLimits,
  createdAt: Date,
  expiresAt?: Date,
  previousDeadlineAt?: Date,
): { readonly deadlineAt: Date; readonly stopBy: Date } {
  const reserve = limits.sandboxTimeoutMs - limits.turnTimeoutMs;
  const expiry = expiresAt?.getTime() ?? Infinity;
  const deadline = Math.min(
    createdAt.getTime() + limits.turnTimeoutMs,
    expiry - reserve,
    previousDeadlineAt?.getTime() ?? Infinity,
  );
  return {
    deadlineAt: new Date(deadline),
    stopBy: new Date(Math.min(deadline + reserve, expiry)),
  };
}

function listFromEnv(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  return raw
    .split(',')
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
}

/**
 * Parse owner-scoped repository allowlist entries.
 * Format: comma-separated `ownerId:owner/repository` entries. `*` is allowed
 * as the owner wildcard for a repository shared by every owner.
 */
export function parseGithubAllowedRepositories(raw: string | undefined): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  for (const entry of listFromEnv(raw)) {
    const separator = entry.indexOf(':');
    if (separator <= 0 || separator === entry.length - 1) {
      throw new Error(
        'GITHUB_ALLOWED_REPOSITORIES entries must look like ownerId:owner/repository',
      );
    }
    const ownerId = entry.slice(0, separator).trim();
    const repository = entry
      .slice(separator + 1)
      .trim()
      .toLowerCase();
    if (!/^[^/\s]+\/[^/\s]+$/.test(repository)) {
      throw new Error(
        'GITHUB_ALLOWED_REPOSITORIES entries must look like ownerId:owner/repository',
      );
    }
    const existing = result[ownerId] ?? [];
    existing.push(repository);
    result[ownerId] = existing;
  }
  return result;
}

export function normalizeGithubRepository(url: string): string | null {
  const match = /^https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(url);
  if (!match) return null;
  const owner = match[1];
  const repository = match[2];
  if (!owner || !repository) return null;
  return `${owner}/${repository}`.toLowerCase();
}

export function isRepositoryAllowed(
  allowed: Readonly<Record<string, readonly string[]>>,
  ownerId: string,
  url: string,
): boolean {
  const repository = normalizeGithubRepository(url);
  if (repository === null) return false;
  const ownerEntries = allowed[ownerId] ?? [];
  const globalEntries = allowed['*'] ?? [];
  return ownerEntries.includes(repository) || globalEntries.includes(repository);
}

export function deriveRuntimeToken(
  secret: string,
  sessionId: string,
  runtimeGeneration: number,
): string {
  return createHmac('sha256', secret)
    .update(`cloud-opencode:runtime-token:v1:${sessionId}:${runtimeGeneration}`)
    .digest('base64url');
}

export interface LoadConfigOptions {
  // Internal override for non-Vercel servers (the local dev server supplies
  // the address it actually bound). Not a user-facing environment variable.
  readonly controlPlaneUrl?: string;
}

function withProtocol(rawHost: string): string {
  const host = rawHost.trim();
  if (/^https?:\/\//i.test(host)) return host;
  const loopback = /^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(host);
  return `${loopback ? 'http' : 'https'}://${host}`;
}

function controlPlaneUrlFromVercel(env: NodeJS.ProcessEnv): string | null {
  const vercelEnv = optionalString(env, 'VERCEL_ENV');
  if (vercelEnv === null) return null;
  const productionHost = optionalString(env, 'VERCEL_PROJECT_PRODUCTION_URL');
  const deploymentHost = optionalString(env, 'VERCEL_URL');
  const host =
    vercelEnv === 'production'
      ? (productionHost ?? deploymentHost)
      : (deploymentHost ?? productionHost);
  if (host === null) return null;
  return withProtocol(host).replace(/\/+$/, '');
}

export function loadConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  options: LoadConfigOptions = {},
): ControlPlaneConfig {
  const apiKeyPepper = required(env, 'API_KEY_PEPPER');
  const runtimeTokenSecret = required(env, 'RUNTIME_TOKEN_SECRET');
  const controlPlaneUrl =
    options.controlPlaneUrl !== undefined
      ? withProtocol(options.controlPlaneUrl).replace(/\/+$/, '')
      : controlPlaneUrlFromVercel(env);
  if (controlPlaneUrl === null) {
    throw new Error(
      'Control Plane URL is only derived from Vercel system environment variables outside the local dev server',
    );
  }
  return {
    ...CONTROL_PLANE_DEFAULTS,
    apiKeyPepper,
    cursorSecret: optionalString(env, 'CURSOR_SIGNING_SECRET') ?? apiKeyPepper,
    runtimeTokenSecret,
    controlPlaneUrl,
    sandboxRegion: optionalString(env, 'SANDBOX_REGION') ?? 'hnd1',
    sandboxImage: optionalString(env, 'SANDBOX_IMAGE'),
    opencodeGoApiKey: optionalString(env, 'OPENCODE_GO_API_KEY'),
    defaultModel: optionalString(env, 'OPENCODE_DEFAULT_MODEL'),
    allowedModels: listFromEnv(env.OPENCODE_ALLOWED_MODELS),
    githubAllowedRepositories: parseGithubAllowedRepositories(env.GITHUB_ALLOWED_REPOSITORIES),
    githubToken: optionalString(env, 'GITHUB_TOKEN'),
    reaperCronSecret: optionalString(env, 'REAPER_CRON_SECRET'),
    supabaseUrl: optionalString(env, 'SUPABASE_URL'),
    supabaseSecretKey: optionalString(env, 'SUPABASE_SECRET_KEY'),
    apiKeyPepperPrevious: optionalString(env, 'API_KEY_PEPPER_PREVIOUS'),
  };
}

export function withConfigOverrides(
  config: ControlPlaneConfig,
  overrides: Partial<ControlPlaneConfig>,
): ControlPlaneConfig {
  return { ...config, ...overrides };
}
