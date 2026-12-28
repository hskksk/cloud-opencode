import { createHmac } from 'node:crypto';

export type SandboxMode = 'legacy' | 'scoped';

interface TurnLimits {
  readonly turnTimeoutMs: number;
  readonly sandboxTimeoutMs: number;
}

const scopedTurnLimits: TurnLimits = { turnTimeoutMs: 1_500_000, sandboxTimeoutMs: 1_800_000 };

export interface ControlPlaneConfig {
  readonly sandboxMode?: SandboxMode;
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
  readonly githubAllowPush?: boolean;
  readonly githubAllowPrCreate?: boolean;
  readonly maxConcurrentRuntimesPerOwner: number;
  readonly journalTtlHours: number;
  readonly idempotencyTtlHours: number;
  readonly idleTimeoutMs: number;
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
  readonly reaperHeartbeatTimeoutMs?: number;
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

function githubAllowPushFromEnv(env: NodeJS.ProcessEnv): boolean {
  const value = optionalString(env, 'GITHUB_ALLOW_PUSH');
  if (value === null || value === 'false') return false;
  if (value === 'true') return true;
  throw new Error('GITHUB_ALLOW_PUSH must be true or false');
}

function githubAllowPrCreateFromEnv(env: NodeJS.ProcessEnv): boolean {
  const value = optionalString(env, 'GITHUB_ALLOW_PR_CREATE');
  if (value === null || value === 'false') return false;
  if (value === 'true') return true;
  throw new Error('GITHUB_ALLOW_PR_CREATE must be true or false');
}

function intFromEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  options: { min?: number; max?: number } = {},
): number {
  const raw = env[name];
  if (raw === undefined || raw.trim().length === 0) return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed)) {
    throw new Error(`${name} must be an integer`);
  }
  if (options.min !== undefined && parsed < options.min) {
    throw new Error(`${name} must be >= ${options.min}`);
  }
  if (options.max !== undefined && parsed > options.max) {
    throw new Error(`${name} must be <= ${options.max}`);
  }
  return parsed;
}

export function validateScopedTurnLimits(limits: {
  readonly turnTimeoutMs?: number;
  readonly sandboxTimeoutMs: number;
}): void {
  const { turnTimeoutMs = scopedTurnLimits.turnTimeoutMs, sandboxTimeoutMs } = limits;
  if (!Number.isSafeInteger(turnTimeoutMs) || turnTimeoutMs <= 0) {
    throw new Error('TURN_TIMEOUT_MS must be a positive safe integer');
  }
  if (!Number.isSafeInteger(sandboxTimeoutMs) || sandboxTimeoutMs <= 0) {
    throw new Error('SANDBOX_TIMEOUT_MS must be a positive safe integer');
  }
  if (turnTimeoutMs >= sandboxTimeoutMs) {
    throw new Error('TURN_TIMEOUT_MS must be less than SANDBOX_TIMEOUT_MS in scoped mode');
  }
}

export function parseTurnLimits(
  env: NodeJS.ProcessEnv,
): TurnLimits & { readonly sandboxMode: SandboxMode } {
  const sandboxMode = optionalString(env, 'SANDBOX_MODE') ?? 'legacy';
  if (sandboxMode !== 'legacy' && sandboxMode !== 'scoped') {
    throw new Error('SANDBOX_MODE must be legacy or scoped');
  }
  const defaults =
    sandboxMode === 'scoped'
      ? scopedTurnLimits
      : { turnTimeoutMs: 3_600_000, sandboxTimeoutMs: 300_000 };
  const limits = {
    sandboxMode,
    turnTimeoutMs: intFromEnv(env, 'TURN_TIMEOUT_MS', defaults.turnTimeoutMs, { min: 1 }),
    sandboxTimeoutMs: intFromEnv(env, 'SANDBOX_TIMEOUT_MS', defaults.sandboxTimeoutMs, { min: 1 }),
  };
  if (sandboxMode === 'scoped') validateScopedTurnLimits(limits);
  return { ...limits, sandboxMode };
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
    apiKeyPepper,
    cursorSecret: optionalString(env, 'CURSOR_SIGNING_SECRET') ?? apiKeyPepper,
    runtimeTokenSecret,
    controlPlaneUrl,
    queueTopic: optionalString(env, 'QUEUE_TOPIC') ?? 'control-operations',
    sandboxRegion: optionalString(env, 'SANDBOX_REGION') ?? 'hnd1',
    sandboxImage: optionalString(env, 'SANDBOX_IMAGE'),
    ...parseTurnLimits(env),
    agentPort: intFromEnv(env, 'RUNTIME_AGENT_PORT', 8080, { min: 1, max: 65_535 }),
    opencodeVersion: optionalString(env, 'OPENCODE_VERSION') ?? '2.6.7',
    opencodeGoApiKey: optionalString(env, 'OPENCODE_GO_API_KEY'),
    defaultModel: optionalString(env, 'OPENCODE_DEFAULT_MODEL'),
    allowedModels: listFromEnv(env.OPENCODE_ALLOWED_MODELS),
    githubAllowedRepositories: parseGithubAllowedRepositories(env.GITHUB_ALLOWED_REPOSITORIES),
    githubToken: optionalString(env, 'GITHUB_TOKEN'),
    githubAllowPush: githubAllowPushFromEnv(env),
    githubAllowPrCreate: githubAllowPrCreateFromEnv(env),
    maxConcurrentRuntimesPerOwner: intFromEnv(env, 'MAX_CONCURRENT_RUNTIMES_PER_OWNER', 1, {
      min: 0,
    }),
    journalTtlHours: intFromEnv(env, 'JOURNAL_TTL_HOURS', 24, { min: 1 }),
    idempotencyTtlHours: intFromEnv(env, 'IDEMPOTENCY_TTL_HOURS', 48, { min: 1 }),
    idleTimeoutMs: intFromEnv(env, 'IDLE_TIMEOUT_MS', 600_000, { min: 0 }),
    workerLeaseSeconds: intFromEnv(env, 'WORKER_LEASE_SECONDS', 60, { min: 1 }),
    workerRetryDelayMs: intFromEnv(env, 'WORKER_RETRY_DELAY_MS', 1_000, { min: 0 }),
    scopedSandboxIdleDeleteMs: intFromEnv(
      env,
      'SCOPED_SANDBOX_IDLE_DELETE_MS',
      8 * 24 * 60 * 60 * 1000,
      { min: 1 },
    ),
    workerMaxAttempts: intFromEnv(env, 'WORKER_MAX_ATTEMPTS', 5, { min: 1 }),
    workerId: optionalString(env, 'WORKER_ID'),
    reaperCronSecret:
      optionalString(env, 'REAPER_CRON_SECRET') ?? optionalString(env, 'CRON_SECRET'),
    supabaseUrl: optionalString(env, 'SUPABASE_URL'),
    supabaseSecretKey: optionalString(env, 'SUPABASE_SECRET_KEY'),
    promptReconcileTimeoutMs: intFromEnv(env, 'PROMPT_RECONCILE_TIMEOUT_MS', 300_000, { min: 1 }),
    relayCloseMarginMs: intFromEnv(env, 'RELAY_CLOSE_MARGIN_MS', 30_000, { min: 0 }),
    relayMaxDurationMs: intFromEnv(env, 'RELAY_MAX_DURATION_MS', 300_000, { min: 1 }),
    relayKeepAliveMs: intFromEnv(env, 'RELAY_KEEP_ALIVE_MS', 15_000, { min: 1 }),
    relayFallbackPollMs: intFromEnv(env, 'RELAY_FALLBACK_POLL_MS', 2_000, { min: 1 }),
    relayReconnectBaseMs: intFromEnv(env, 'RELAY_RECONNECT_BASE_MS', 250, { min: 1 }),
    relayReconnectMaxMs: intFromEnv(env, 'RELAY_RECONNECT_MAX_MS', 5_000, { min: 1 }),
    agentCallbackTimeoutMs: intFromEnv(env, 'AGENT_CALLBACK_TIMEOUT_MS', 15_000, { min: 1 }),
    reaperStaleQueueMs: intFromEnv(env, 'REAPER_STALE_QUEUE_MS', 5 * 60_000, { min: 0 }),
    reaperJitterMs: intFromEnv(env, 'REAPER_JITTER_MS', 60_000, { min: 0 }),
    reaperHeartbeatTimeoutMs: intFromEnv(env, 'REAPER_HEARTBEAT_TIMEOUT_MS', 5 * 60_000, {
      min: 1,
    }),
    reaperStalledResourceMs: intFromEnv(env, 'REAPER_STALLED_RESOURCE_MS', 5 * 60_000, { min: 0 }),
    reaperTombstoneRetentionMs: intFromEnv(
      env,
      'REAPER_TOMBSTONE_RETENTION_MS',
      30 * 24 * 60 * 60 * 1000,
      { min: 0 },
    ),
    rateLimitPerMinute: intFromEnv(env, 'RATE_LIMIT_PER_MINUTE', 600, { min: 0 }),
    rateLimitWritePerMinute: intFromEnv(env, 'RATE_LIMIT_WRITE_PER_MINUTE', 120, { min: 0 }),
    apiKeyPepperPrevious: optionalString(env, 'API_KEY_PEPPER_PREVIOUS'),
  };
}

export function withConfigOverrides(
  config: ControlPlaneConfig,
  overrides: Partial<ControlPlaneConfig>,
): ControlPlaneConfig {
  return { ...config, ...overrides };
}
