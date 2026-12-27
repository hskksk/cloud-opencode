import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

type Env = Record<string, string | undefined>;

export const VERIFY_POC_VERSION = '0.1.0';
export const REPORT_SCHEMA_VERSION = 1;
const DEFAULT_REGION = 'hnd1';
const DEFAULT_WAIT_MS = 120_000;
const DEFAULT_CLEANUP_WAIT_MS = 30_000;
const DEFAULT_PROMPT = 'Reply with the single word OK.';
const MAX_WAIT_MS = 3_600_000;
// Bounds sequence gap reporting so a corrupted seq cannot allocate unboundedly.
const MAX_REPORTED_MISSING = 100;

export const EXIT_CODES = {
  ok: 0,
  failed: 1,
  usage: 2,
  credentialsRequired: 3,
} as const;

export type Stage = 'poc1' | 'poc2' | 'poc3' | 'poc4';
const ALL_STAGES: readonly Stage[] = ['poc1', 'poc2', 'poc3', 'poc4'];
export type ExecutionMode = 'dry-run' | 'execute';
export type CheckStatus = 'pass' | 'fail' | 'skipped' | 'manual';
type CheckStage = Stage | 'common';
type CheckAutomation = 'live' | 'manual';

type LatencyMetric =
  | 'coldStartMs'
  | 'warmStartMs'
  | 'gitCloneMs'
  | 'stopMs'
  | 'resumeMs'
  | 'eventLatencyMs'
  | 'reconnectMs'
  | 'turnDurationMs'
  | 'apiRequestMs';

const REQUIRED_POC4_METRICS: readonly LatencyMetric[] = [
  'coldStartMs',
  'warmStartMs',
  'gitCloneMs',
  'stopMs',
  'resumeMs',
  'eventLatencyMs',
  'reconnectMs',
];
const LATENCY_METRICS: readonly LatencyMetric[] = [
  ...REQUIRED_POC4_METRICS,
  'turnDurationMs',
  'apiRequestMs',
];
const RESOURCE_SERVICES = ['drive', 'snapshot', 'sandbox', 'db', 'realtime', 'opencodeGo'] as const;
type ResourceService = (typeof RESOURCE_SERVICES)[number];

interface CliOptions {
  readonly help: boolean;
  readonly selfTest: boolean;
  readonly mode: ExecutionMode;
  readonly stages: readonly Stage[];
  readonly json: boolean;
  readonly outPath: string | null;
  readonly baseUrl: string | null;
  readonly baseUrlSource: 'cli' | 'env' | null;
  readonly apiKey: string | null;
  readonly apiKeySource: 'cli' | 'env' | null;
  readonly region: string;
  readonly sessionId: string | null;
  readonly repositoryUrl: string | null;
  readonly repositoryRef: string | null;
  readonly createTestSession: boolean;
  readonly runTurn: boolean;
  readonly prompt: string;
  readonly keepResources: boolean;
  readonly requireCredentials: boolean;
  readonly allowRemote: boolean;
  readonly waitMs: number;
  readonly cleanupWaitMs: number;
  readonly measurementsPath: string | null;
}

interface UsageError extends Error {
  readonly kind: 'usage';
}

interface ConfigError extends Error {
  readonly kind: 'config';
}

type CliError = UsageError | ConfigError;

function usageError(message: string): UsageError {
  const error = new Error(message) as Error & { kind: 'usage' };
  error.name = 'UsageError';
  error.kind = 'usage';
  return error;
}

function configError(message: string): ConfigError {
  const error = new Error(message) as Error & { kind: 'config' };
  error.name = 'ConfigError';
  error.kind = 'config';
  return error;
}

function isUsageError(error: unknown): error is UsageError {
  return error instanceof Error && (error as Partial<CliError>).kind === 'usage';
}

function isConfigError(error: unknown): error is ConfigError {
  return error instanceof Error && (error as Partial<CliError>).kind === 'config';
}

function envValue(env: Env, name: string): string | null {
  const raw = env[name];
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  return trimmed.length === 0 ? null : trimmed;
}

const API_KEY_PATTERN = /^co_[A-Za-z0-9]{8,32}_[A-Za-z0-9_-]{32,}$/;
const SESSION_ID_PATTERN = /^ses_[A-Za-z0-9]+$/;
const GITHUB_REPOSITORY_PATTERN =
  /^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+(?:\.git)?$/;

function validateGitHubRepositoryUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!GITHUB_REPOSITORY_PATTERN.test(trimmed)) {
    throw usageError(
      '--repository-url must be https://github.com/<owner>/<repository>[.git] (no credentials or query)',
    );
  }
  return trimmed;
}

function validateBaseUrl(raw: string, source: 'cli' | 'env'): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw source === 'cli'
      ? usageError('--base-url must be a valid absolute http(s) URL')
      : configError('CONTROL_PLANE_URL must be a valid absolute http(s) URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw source === 'cli'
      ? usageError('--base-url must use http or https')
      : configError('CONTROL_PLANE_URL must use http or https');
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw source === 'cli'
      ? usageError('--base-url must not contain credentials')
      : configError('CONTROL_PLANE_URL must not contain credentials');
  }
  if (parsed.search.length > 0 || parsed.hash.length > 0) {
    throw source === 'cli'
      ? usageError('--base-url must not contain a query string or fragment')
      : configError('CONTROL_PLANE_URL must not contain a query string or fragment');
  }
  return parsed.toString().replace(/\/+$/, '');
}

function validateApiKeyFormat(token: string, source: 'cli' | 'env'): void {
  if (!API_KEY_PATTERN.test(token)) {
    if (source === 'cli') {
      throw usageError('--api-key has an invalid format (value not shown)');
    }
    throw configError('POC_API_KEY has an invalid format (expected co_<prefix>_<secret>)');
  }
}

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '[::1]' || lower === '::1';
}

function isLoopbackUrl(url: string): boolean {
  try {
    return isLoopbackHostname(new URL(url).hostname);
  } catch {
    return false;
  }
}

function takeFlag(args: string[], name: string): string | null {
  const eqPrefix = `${name}=`;
  const eqIndex = args.findIndex((arg) => arg.startsWith(eqPrefix));
  const index = args.indexOf(name);
  if (eqIndex !== -1) {
    const value = args[eqIndex]?.slice(eqPrefix.length) ?? '';
    args.splice(eqIndex, 1);
    if (index !== -1) {
      const adjusted = index > eqIndex ? index - 1 : index;
      args.splice(adjusted, 1);
    }
    if (value.length === 0) throw usageError(`Missing value for ${name}`);
    return value;
  }
  if (index === -1) return null;
  const value = args[index + 1];
  if (value === undefined || value.startsWith('--')) {
    throw usageError(`Missing value for ${name}`);
  }
  args.splice(index, 2);
  return value;
}

function takeBoolean(args: string[], names: readonly string[]): boolean {
  let found = false;
  for (const name of names) {
    let index = args.indexOf(name);
    while (index !== -1) {
      found = true;
      args.splice(index, 1);
      index = args.indexOf(name);
    }
  }
  return found;
}

function parsePositiveInt(raw: string, name: string): number {
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_WAIT_MS) {
    throw usageError(`${name} must be an integer between 1 and ${MAX_WAIT_MS}`);
  }
  return parsed;
}

export function parseStages(raw: string): Stage[] {
  const trimmed = raw.trim();
  if (trimmed.length === 0) throw usageError('Stage list must not be empty');
  if (trimmed === 'all') return [...ALL_STAGES];
  const selected = new Set<Stage>();
  for (const part of trimmed.split(',')) {
    const value = part.trim();
    if (!(ALL_STAGES as readonly string[]).includes(value)) {
      throw usageError(`Unknown stage "${value}" (expected all, poc1, poc2, poc3, or poc4)`);
    }
    selected.add(value as Stage);
  }
  return ALL_STAGES.filter((stage) => selected.has(stage));
}

function parseOptions(argv: readonly string[], env: Env): CliOptions {
  const args = [...argv];
  const help = takeBoolean(args, ['--help', '-h']);
  if (help) {
    return {
      help: true,
      selfTest: false,
      mode: 'dry-run',
      stages: [...ALL_STAGES],
      json: false,
      outPath: null,
      baseUrl: null,
      baseUrlSource: null,
      apiKey: null,
      apiKeySource: null,
      region: DEFAULT_REGION,
      sessionId: null,
      repositoryUrl: null,
      repositoryRef: null,
      createTestSession: false,
      runTurn: false,
      prompt: DEFAULT_PROMPT,
      keepResources: false,
      requireCredentials: false,
      allowRemote: false,
      waitMs: DEFAULT_WAIT_MS,
      cleanupWaitMs: DEFAULT_CLEANUP_WAIT_MS,
      measurementsPath: null,
    };
  }

  const selfTest = takeBoolean(args, ['--self-test']);
  const json = takeBoolean(args, ['--json']);
  const executeFlag = takeBoolean(args, ['--execute', '--live']);
  const dryRunFlag = takeBoolean(args, ['--dry-run', '--preflight']);
  const createTestSession = takeBoolean(args, ['--create-test-session']);
  const runTurn = takeBoolean(args, ['--run-turn']);
  const keepResources = takeBoolean(args, ['--keep-resources']);
  const requireCredentials = takeBoolean(args, ['--require-credentials']);
  const allowRemote = takeBoolean(args, ['--allow-remote']);
  const outPath = takeFlag(args, '--out');
  const stageRaw = takeFlag(args, '--stage');
  const onlyRaw = takeFlag(args, '--only');
  const cliBaseUrlRaw = takeFlag(args, '--base-url');
  const cliApiKey = takeFlag(args, '--api-key');
  const regionRaw = takeFlag(args, '--region');
  const sessionIdRaw = takeFlag(args, '--session-id');
  const repositoryRaw = takeFlag(args, '--repository-url');
  const repositoryRefRaw = takeFlag(args, '--repository-ref');
  const promptRaw = takeFlag(args, '--prompt');
  const waitRaw = takeFlag(args, '--wait-ms');
  const cleanupWaitRaw = takeFlag(args, '--cleanup-wait-ms');
  const measurementsPath = takeFlag(args, '--measurements');

  if (args.length > 0) {
    const first = args[0] ?? '';
    if (first.startsWith('--')) {
      const name = first.split('=')[0] ?? first;
      throw usageError(`Unknown option: ${name}`);
    }
    throw usageError('Unexpected positional argument');
  }
  if (executeFlag && dryRunFlag) {
    throw usageError('--execute and --dry-run cannot be combined');
  }
  if (stageRaw !== null && onlyRaw !== null) {
    throw usageError('Use only one of --stage or --only');
  }
  if (sessionIdRaw !== null && createTestSession) {
    throw usageError('--session-id and --create-test-session cannot be combined');
  }
  if (repositoryRefRaw !== null && repositoryRaw === null) {
    throw usageError('--repository-ref requires --repository-url');
  }
  if (sessionIdRaw !== null && !SESSION_ID_PATTERN.test(sessionIdRaw.trim())) {
    throw usageError('--session-id must match ses_<base62>');
  }
  if (outPath !== null && outPath.trim().length === 0) {
    throw usageError('--out must not be empty');
  }
  if (measurementsPath !== null && measurementsPath.trim().length === 0) {
    throw usageError('--measurements must not be empty');
  }
  if (promptRaw !== null && (promptRaw.length === 0 || promptRaw.length > 32_000)) {
    throw usageError('--prompt must be between 1 and 32000 characters');
  }
  const regionFromEnv = selfTest ? null : envValue(env, 'SANDBOX_REGION');
  const region = (regionRaw ?? regionFromEnv ?? DEFAULT_REGION).trim();
  if (!/^[a-z0-9-]+$/.test(region)) {
    if (regionRaw !== null) {
      throw usageError('--region must contain only lowercase letters, digits, and hyphens');
    }
    throw configError('SANDBOX_REGION must contain only lowercase letters, digits, and hyphens');
  }
  const repositoryUrl = repositoryRaw === null ? null : validateGitHubRepositoryUrl(repositoryRaw);
  const repositoryRef = repositoryRefRaw === null ? null : repositoryRefRaw.trim();
  if (repositoryRef !== null && repositoryRef.length === 0) {
    throw usageError('--repository-ref must not be empty');
  }

  const envBaseUrlRaw = selfTest ? null : envValue(env, 'CONTROL_PLANE_URL');
  let baseUrl: string | null = null;
  let baseUrlSource: 'cli' | 'env' | null = null;
  if (cliBaseUrlRaw !== null) {
    baseUrl = validateBaseUrl(cliBaseUrlRaw, 'cli');
    baseUrlSource = 'cli';
  } else if (envBaseUrlRaw !== null) {
    baseUrl = validateBaseUrl(envBaseUrlRaw, 'env');
    baseUrlSource = 'env';
  }

  const envApiKey = selfTest ? null : envValue(env, 'POC_API_KEY');
  let apiKey: string | null = null;
  let apiKeySource: 'cli' | 'env' | null = null;
  if (cliApiKey !== null) {
    validateApiKeyFormat(cliApiKey, 'cli');
    apiKey = cliApiKey;
    apiKeySource = 'cli';
  } else if (envApiKey !== null) {
    apiKey = envApiKey;
    apiKeySource = 'env';
  }

  const mode: ExecutionMode = executeFlag ? 'execute' : 'dry-run';
  if (mode === 'execute' && baseUrl !== null && !isLoopbackUrl(baseUrl) && !allowRemote) {
    throw usageError(
      'Refusing live execution against a non-loopback base URL without --allow-remote (never run against production)',
    );
  }

  return {
    help: false,
    selfTest,
    mode,
    stages: parseStages(stageRaw ?? onlyRaw ?? 'all'),
    json,
    outPath: outPath === null ? null : outPath.trim(),
    baseUrl,
    baseUrlSource,
    apiKey,
    apiKeySource,
    region,
    sessionId: sessionIdRaw === null ? null : sessionIdRaw.trim(),
    repositoryUrl,
    repositoryRef,
    createTestSession,
    runTurn,
    prompt: promptRaw ?? DEFAULT_PROMPT,
    keepResources,
    requireCredentials,
    allowRemote,
    waitMs: waitRaw === null ? DEFAULT_WAIT_MS : parsePositiveInt(waitRaw, '--wait-ms'),
    cleanupWaitMs:
      cleanupWaitRaw === null
        ? DEFAULT_CLEANUP_WAIT_MS
        : parsePositiveInt(cleanupWaitRaw, '--cleanup-wait-ms'),
    measurementsPath: measurementsPath === null ? null : measurementsPath.trim(),
  };
}

const SECRET_ENV_NAMES: readonly string[] = [
  'POC_API_KEY',
  'OPENCODE_GO_API_KEY',
  'OPENCODE_API_KEY',
  'GITHUB_TOKEN',
  'API_KEY_PEPPER',
  'API_KEY_PEPPER_PREVIOUS',
  'RUNTIME_TOKEN_SECRET',
  'SUPABASE_SECRET_KEY',
  'SUPABASE_URL',
  'CURSOR_SIGNING_SECRET',
  'DATABASE_URL',
  'DIRECT_DATABASE_URL',
  'VERCEL_TOKEN',
  'VERCEL_OIDC_TOKEN',
];

function collectSecretValues(env: Env, apiKey: string | null = null): string[] {
  const values = new Set<string>();
  for (const name of SECRET_ENV_NAMES) {
    const value = envValue(env, name);
    if (value !== null && value.length >= 4) values.add(value);
  }
  if (apiKey !== null && apiKey.length >= 4) values.add(apiKey);
  return [...values].sort((left, right) => right.length - left.length);
}

function replaceAllLiteral(text: string, needle: string, replacement: string): string {
  if (needle.length === 0) return text;
  return text.split(needle).join(replacement);
}

export function sanitizeText(text: string, secrets: readonly string[] = []): string {
  let output = text;
  for (const secret of secrets) {
    output = replaceAllLiteral(output, secret, '[REDACTED]');
  }
  output = output.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]');
  output = output.replace(/co_[A-Za-z0-9]{8,32}_[A-Za-z0-9_-]{32,}/g, '[REDACTED_API_KEY]');
  output = output.replace(/github_pat_[A-Za-z0-9_]+/g, '[REDACTED_TOKEN]');
  output = output.replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, '[REDACTED_TOKEN]');
  output = output.replace(/\bsk-[A-Za-z0-9_-]{20,}\b/g, '[REDACTED_TOKEN]');
  output = output.replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[REDACTED_JWT]');
  output = output.replace(/postgres(?:ql)?:\/\/[^\s"'<>]+/gi, '[REDACTED_DATABASE_URL]');
  return output;
}

function deepSanitize(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === 'string') return sanitizeText(value, secrets);
  if (Array.isArray(value)) return value.map((item) => deepSanitize(item, secrets));
  if (value !== null && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      result[sanitizeText(key, secrets)] = deepSanitize(item, secrets);
    }
    return result;
  }
  return value;
}

function printUsage(stream: (text: string) => void): void {
  stream(
    [
      'Usage: verify-poc.ts [options]',
      '',
      'Reproducible PoC verification CLI for cloud-opencode.',
      'Default mode is a credential-free dry-run/preflight (no network requests).',
      '',
      'Modes:',
      '  --dry-run, --preflight         Preflight + planned/skipped checks only (default)',
      '  --execute                      Run live HTTP/SSE checks against base URL + API key',
      '  --self-test                    Run pure-function self-tests (no network)',
      '  -h, --help                     Show this help',
      '',
      'Selection and output:',
      '  --stage <list>                 all | poc1 | poc2 | poc3 | poc4 (comma-separated)',
      '  --only <list>                  Alias for --stage',
      '  --json                         Print the JSON report to stdout',
      '  --out <file>                   Write the JSON report to a file (sanitized)',
      '',
      'Connection:',
      '  --base-url <url>               Control Plane URL (or CONTROL_PLANE_URL)',
      '  --api-key <key>                Public API key (or POC_API_KEY; prefer env)',
      '  --region <region>              Sandbox region (or SANDBOX_REGION, default hnd1)',
      '  --require-credentials          Exit 3 when client/provider credentials are missing',
      '  --allow-remote                 Allow --execute against a non-loopback test URL',
      '',
      'Live test session options (only with --execute):',
      '  --session-id <ses_...>         Existing disposable test Session to inspect',
      '  --create-test-session          Create a disposable Session and delete it afterward',
      '  --repository-url <url>         GitHub URL to attach to a created test Session',
      '  --repository-ref <ref>         Optional branch/tag/commit for the created Session',
      '  --run-turn                     Send one test prompt (incurs OpenCode Go / Sandbox usage)',
      '  --prompt <text>                Prompt used with --run-turn',
      '  --keep-resources               Do not delete a CLI-created test Session (manual cleanup)',
      '  --wait-ms <ms>                 Per-step live wait timeout (default 120000)',
      '  --cleanup-wait-ms <ms>         Delete/tombstone wait timeout (default 30000)',
      '  --measurements <file>          JSON file with PoC-4 latency samples and resource usage',
      '',
      'Exit codes: 0 ok, 1 verification/config/runtime failure, 2 usage error,',
      '            3 missing required credentials (--require-credentials or --execute).',
      '',
      'Safety: secret env values are only checked for presence/format and are never printed.',
      'Never run live checks against production. Sandboxes, Drives, Snapshots, DB writes, and',
      'OpenCode Go inference can incur charges; cleanup is attempted but verify billing manually.',
      '',
    ].join('\n'),
  );
}

export interface LatencyStats {
  readonly count: number;
  readonly min: number;
  readonly p50: number;
  readonly p95: number;
  readonly max: number;
  readonly mean: number;
}

function roundMs(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function nearestRank(sorted: readonly number[], percentile: number): number {
  const rank = Math.max(1, Math.ceil(percentile * sorted.length));
  return sorted[Math.min(sorted.length - 1, rank - 1)] ?? 0;
}

export function computeLatencyStats(values: readonly number[]): LatencyStats | null {
  if (values.length === 0) return null;
  for (const value of values) {
    if (!Number.isFinite(value) || value < 0) {
      throw new Error('Latency samples must be finite non-negative numbers');
    }
  }
  const sorted = [...values].sort((left, right) => left - right);
  const sum = sorted.reduce((total, value) => total + value, 0);
  return {
    count: sorted.length,
    min: roundMs(sorted[0] ?? 0),
    p50: roundMs(nearestRank(sorted, 0.5)),
    p95: roundMs(nearestRank(sorted, 0.95)),
    max: roundMs(sorted[sorted.length - 1] ?? 0),
    mean: roundMs(sum / sorted.length),
  };
}

export interface ParsedSseEvent {
  readonly id: string | null;
  readonly event: string | null;
  readonly data: unknown;
  readonly dataRaw: string;
}

export class SseParser {
  private buffer = '';

  feed(chunk: string): ParsedSseEvent[] {
    this.buffer += chunk.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const events: ParsedSseEvent[] = [];
    let boundary = this.buffer.indexOf('\n\n');
    while (boundary !== -1) {
      const block = this.buffer.slice(0, boundary);
      this.buffer = this.buffer.slice(boundary + 2);
      const parsed = SseParser.parseBlock(block);
      if (parsed !== null) events.push(parsed);
      boundary = this.buffer.indexOf('\n\n');
    }
    return events;
  }

  finish(): ParsedSseEvent[] {
    if (this.buffer.trim().length === 0) {
      this.buffer = '';
      return [];
    }
    const block = this.buffer;
    this.buffer = '';
    const parsed = SseParser.parseBlock(block);
    return parsed === null ? [] : [parsed];
  }

  private static parseBlock(block: string): ParsedSseEvent | null {
    let id: string | null = null;
    let event: string | null = null;
    const dataLines: string[] = [];
    for (const line of block.split('\n')) {
      if (line.length === 0 || line.startsWith(':')) continue;
      const colon = line.indexOf(':');
      const field = colon === -1 ? line : line.slice(0, colon);
      let value = colon === -1 ? '' : line.slice(colon + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      if (field === 'id') id = value;
      else if (field === 'event') event = value;
      else if (field === 'data') dataLines.push(value);
    }
    if (id === null && event === null && dataLines.length === 0) return null;
    const dataRaw = dataLines.join('\n');
    let data: unknown = null;
    if (dataRaw.length > 0) {
      try {
        data = JSON.parse(dataRaw) as unknown;
      } catch {
        throw new Error('SSE data field is not valid JSON');
      }
    }
    return { id, event, data, dataRaw };
  }
}

export function isTerminalEventName(event: string | null): boolean {
  return event === 'turn.completed' || event === 'turn.failed' || event === 'turn.aborted';
}

function eventSeq(event: ParsedSseEvent): number | null {
  if (event.event === 'stream.continue') return null;
  if (event.id === null) return null;
  if (!/^\d+$/.test(event.id)) return null;
  const parsed = Number(event.id);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export interface SequenceAnalysis {
  readonly count: number;
  readonly uniqueCount: number;
  readonly min: number | null;
  readonly max: number | null;
  readonly duplicates: readonly number[];
  readonly missing: readonly number[];
  readonly contiguousFromZero: boolean;
}

export function analyzeSequence(seqs: readonly number[]): SequenceAnalysis {
  if (seqs.length === 0) {
    return {
      count: 0,
      uniqueCount: 0,
      min: null,
      max: null,
      duplicates: [],
      missing: [],
      contiguousFromZero: false,
    };
  }
  const counts = new Map<number, number>();
  for (const seq of seqs) counts.set(seq, (counts.get(seq) ?? 0) + 1);
  const keys = [...counts.keys()].sort((left, right) => left - right);
  const min = keys[0] ?? 0;
  const max = keys[keys.length - 1] ?? 0;
  const duplicates = keys.filter((key) => (counts.get(key) ?? 0) > 1);
  // Walk the sorted unique keys instead of iterating 0..max so a corrupted or
  // hostile huge seq cannot stall the CLI. Missing seq reporting is bounded.
  const missing: number[] = [];
  let expected = 0;
  for (const key of keys) {
    while (expected < key && missing.length < MAX_REPORTED_MISSING) {
      missing.push(expected);
      expected += 1;
    }
    if (missing.length >= MAX_REPORTED_MISSING) break;
    expected = key + 1;
  }
  return {
    count: seqs.length,
    uniqueCount: keys.length,
    min,
    max,
    duplicates,
    missing,
    contiguousFromZero: min === 0 && duplicates.length === 0 && missing.length === 0,
  };
}

export type ProviderErrorClass =
  'usage_limit' | 'authentication' | 'model_unavailable' | 'transient' | 'other';

export function classifyProviderError(status: number, bodyText: string): ProviderErrorClass {
  const text = bodyText.toLowerCase();
  if (
    status === 401 ||
    status === 403 ||
    /unauthori[sz]ed|invalid[ _-]?(?:api[ _-]?)?key|authentication/.test(text)
  ) {
    return 'authentication';
  }
  if (
    /usage[ _-]*limit|quota|insufficient[ _-]?quota|billing|credit balance|spending limit/.test(
      text,
    )
  ) {
    return 'usage_limit';
  }
  if (/model[^\n]{0,40}(?:not found|unknown|unsupported|does not exist)|unknown model/.test(text)) {
    return 'model_unavailable';
  }
  if (
    status === 429 ||
    status >= 500 ||
    /rate[ _-]*limit|too many requests|overloaded|timeout/.test(text)
  ) {
    return 'transient';
  }
  return 'other';
}

export interface ResourceMeasurement {
  readonly usage: Record<string, unknown> | null;
  readonly costUsd: number | null;
}

export interface MeasurementsInput {
  readonly samples: Partial<Record<LatencyMetric, readonly number[]>>;
  readonly resources: Partial<Record<ResourceService, ResourceMeasurement>>;
  readonly notes: string | null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isLatencyMetric(value: string): value is LatencyMetric {
  return (LATENCY_METRICS as readonly string[]).includes(value);
}

function isResourceService(value: string): value is ResourceService {
  return (RESOURCE_SERVICES as readonly string[]).includes(value);
}

export function parseMeasurementsJson(raw: string): MeasurementsInput {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw configError('Measurements file is not valid JSON');
  }
  if (!isPlainRecord(parsed)) throw configError('Measurements file must contain a JSON object');
  if (parsed.schemaVersion !== undefined && parsed.schemaVersion !== 1) {
    throw configError('Measurements file schemaVersion must be 1');
  }
  const samples: Partial<Record<LatencyMetric, readonly number[]>> = {};
  if (parsed.samples !== undefined) {
    if (!isPlainRecord(parsed.samples)) {
      throw configError('Measurements samples must be an object');
    }
    for (const [name, rawValues] of Object.entries(parsed.samples)) {
      if (!isLatencyMetric(name)) {
        throw configError(`Unsupported latency metric in measurements file: ${name}`);
      }
      if (!Array.isArray(rawValues)) {
        throw configError(`Measurements samples.${name} must be an array of numbers`);
      }
      const values: number[] = [];
      for (const item of rawValues) {
        if (typeof item !== 'number' || !Number.isFinite(item) || item < 0) {
          throw configError(
            `Measurements samples.${name} must contain finite non-negative numbers`,
          );
        }
        values.push(item);
      }
      samples[name] = values;
    }
  }
  const resources: Partial<Record<ResourceService, ResourceMeasurement>> = {};
  if (parsed.resources !== undefined) {
    if (!isPlainRecord(parsed.resources)) {
      throw configError('Measurements resources must be an object');
    }
    for (const [name, rawResource] of Object.entries(parsed.resources)) {
      if (!isResourceService(name)) {
        throw configError(`Unsupported resource in measurements file: ${name}`);
      }
      if (!isPlainRecord(rawResource)) {
        throw configError(`Measurements resources.${name} must be an object`);
      }
      let usage: Record<string, unknown> | null = null;
      if (rawResource.usage !== undefined && rawResource.usage !== null) {
        if (!isPlainRecord(rawResource.usage)) {
          throw configError(`Measurements resources.${name}.usage must be an object`);
        }
        usage = rawResource.usage;
      }
      let costUsd: number | null = null;
      if (rawResource.costUsd !== undefined && rawResource.costUsd !== null) {
        if (
          typeof rawResource.costUsd !== 'number' ||
          !Number.isFinite(rawResource.costUsd) ||
          rawResource.costUsd < 0
        ) {
          throw configError(`Measurements resources.${name}.costUsd must be a non-negative number`);
        }
        costUsd = rawResource.costUsd;
      }
      resources[name] = { usage, costUsd };
    }
  }
  let notes: string | null = null;
  if (parsed.notes !== undefined && parsed.notes !== null) {
    if (typeof parsed.notes !== 'string') throw configError('Measurements notes must be a string');
    notes = parsed.notes;
  }
  return { samples, resources, notes };
}

export type StatsMap = Record<LatencyMetric, LatencyStats | null>;

export interface MvpRecommendations {
  readonly status: 'not_computed' | 'provisional';
  readonly missingMetrics: readonly string[];
  readonly formula: string;
  readonly idleTimeoutMs: {
    readonly initial: number;
    readonly proposed: number;
    readonly rationale: string;
  };
  readonly turnTimeoutMs: {
    readonly initial: number;
    readonly proposed: number;
    readonly rationale: string;
  };
  readonly eventBatch: {
    readonly intervalMs: number;
    readonly maxEvents: number;
    readonly maxBytes: number;
    readonly rationale: string;
  };
  readonly slos: {
    readonly coldStartP95Ms: number | null;
    readonly warmStartP95Ms: number | null;
    readonly gitCloneP95Ms: number | null;
    readonly stopP95Ms: number | null;
    readonly resumeP95Ms: number | null;
    readonly eventLatencyP95Ms: number | null;
    readonly reconnectP95Ms: number | null;
  };
  readonly quota: { readonly maxConcurrentRuntimesPerOwner: number; readonly rationale: string };
}

function provisionalSlo(stats: LatencyStats | null | undefined): number | null {
  return stats ? Math.ceil(stats.p95 * 1.5) : null;
}

export function buildMvpRecommendations(stats: StatsMap): MvpRecommendations {
  const missingMetrics = REQUIRED_POC4_METRICS.filter((metric) => stats[metric] === null);
  return {
    status: missingMetrics.length === 0 ? 'provisional' : 'not_computed',
    missingMetrics,
    formula:
      'provisional SLO = ceil(p95 * 1.5) from nearest-rank p95; recheck with current pricing',
    idleTimeoutMs: {
      initial: 600_000,
      proposed: 600_000,
      rationale:
        'Keep the 10 min initial value until resume/start latency and idle Sandbox cost are measured; review with resume p95.',
    },
    turnTimeoutMs: {
      initial: 3_600_000,
      proposed: 3_600_000,
      rationale:
        'Keep the 60 min initial value until turn duration and runtime lifetime measurements are available.',
    },
    eventBatch: {
      intervalMs: 25,
      maxEvents: 100,
      maxBytes: 262_144,
      rationale:
        'Keep initial agent event batch limits until DB write amplification and event latency are measured.',
    },
    slos: {
      coldStartP95Ms: provisionalSlo(stats.coldStartMs),
      warmStartP95Ms: provisionalSlo(stats.warmStartMs),
      gitCloneP95Ms: provisionalSlo(stats.gitCloneMs),
      stopP95Ms: provisionalSlo(stats.stopMs),
      resumeP95Ms: provisionalSlo(stats.resumeMs),
      eventLatencyP95Ms: provisionalSlo(stats.eventLatencyMs),
      reconnectP95Ms: provisionalSlo(stats.reconnectMs),
    },
    quota: {
      maxConcurrentRuntimesPerOwner: 1,
      rationale:
        'Start with 1 concurrent Runtime per owner until usage/cost measurements justify a higher quota.',
    },
  };
}

export interface ResourceReport {
  readonly provided: boolean;
  readonly usage: Record<string, unknown> | null;
  readonly costUsd: number | null;
}

export interface CostEstimate {
  readonly currency: 'USD';
  readonly complete: boolean;
  readonly sumKnownCostUsd: number | null;
  readonly missingCostServices: readonly ResourceService[];
  readonly note: string;
}

export interface MeasurementsReport {
  readonly sources: { readonly file: boolean; readonly live: boolean };
  readonly rawSampleCounts: Record<LatencyMetric, number>;
  readonly stats: StatsMap;
  readonly resources: Record<ResourceService, ResourceReport>;
  readonly costEstimate: CostEstimate;
  readonly mvpRecommendations: MvpRecommendations;
  readonly notes: string | null;
}

export function buildMeasurementsReport(
  fileInput: MeasurementsInput | null,
  liveSamples: Partial<Record<LatencyMetric, readonly number[]>>,
): MeasurementsReport {
  const counts = {} as Record<LatencyMetric, number>;
  const stats = {} as StatsMap;
  for (const metric of LATENCY_METRICS) {
    const values = [...(fileInput?.samples[metric] ?? []), ...(liveSamples[metric] ?? [])];
    counts[metric] = values.length;
    stats[metric] = computeLatencyStats(values);
  }
  const resources = {} as Record<ResourceService, ResourceReport>;
  for (const service of RESOURCE_SERVICES) {
    const entry = fileInput?.resources[service];
    resources[service] = {
      provided: entry !== undefined,
      usage: entry?.usage ?? null,
      costUsd: entry?.costUsd ?? null,
    };
  }
  const knownCosts = RESOURCE_SERVICES.map((service) => resources[service].costUsd).filter(
    (cost): cost is number => cost !== null,
  );
  const missingCostServices = RESOURCE_SERVICES.filter(
    (service) => resources[service].costUsd === null,
  );
  const costEstimate: CostEstimate = {
    currency: 'USD',
    complete: missingCostServices.length === 0,
    sumKnownCostUsd:
      knownCosts.length === 0 ? null : roundMs(knownCosts.reduce((sum, cost) => sum + cost, 0)),
    missingCostServices,
    note: 'Costs are only reported when supplied in the measurements file; verify provider price sheets and invoices separately.',
  };
  return {
    sources: {
      file: fileInput !== null,
      live: Object.values(liveSamples).some((v) => (v?.length ?? 0) > 0),
    },
    rawSampleCounts: counts,
    stats,
    resources,
    costEstimate,
    mvpRecommendations: buildMvpRecommendations(stats),
    notes: fileInput?.notes ?? null,
  };
}

interface EnvDefinition {
  readonly name: string;
  readonly category: 'client' | 'provider' | 'deployment-secret' | 'deployment-config';
  readonly secret: boolean;
  readonly format: 'apiKey' | 'url' | 'presence';
  readonly note?: string;
}

const ENV_DEFINITIONS: readonly EnvDefinition[] = [
  {
    name: 'POC_API_KEY',
    category: 'client',
    secret: true,
    format: 'apiKey',
    note: 'Public API key used by this CLI',
  },
  { name: 'CONTROL_PLANE_URL', category: 'client', secret: false, format: 'url' },
  { name: 'OPENCODE_GO_API_KEY', category: 'provider', secret: true, format: 'presence' },
  {
    name: 'GITHUB_TOKEN',
    category: 'provider',
    secret: true,
    format: 'presence',
    note: 'Read-only test repo token; revoke after PoC',
  },
  { name: 'DATABASE_URL', category: 'deployment-secret', secret: true, format: 'presence' },
  { name: 'DIRECT_DATABASE_URL', category: 'deployment-secret', secret: true, format: 'presence' },
  { name: 'SUPABASE_URL', category: 'deployment-secret', secret: false, format: 'presence' },
  { name: 'SUPABASE_SECRET_KEY', category: 'deployment-secret', secret: true, format: 'presence' },
  { name: 'API_KEY_PEPPER', category: 'deployment-secret', secret: true, format: 'presence' },
  {
    name: 'API_KEY_PEPPER_PREVIOUS',
    category: 'deployment-secret',
    secret: true,
    format: 'presence',
  },
  { name: 'RUNTIME_TOKEN_SECRET', category: 'deployment-secret', secret: true, format: 'presence' },
  { name: 'VERCEL_TOKEN', category: 'deployment-secret', secret: true, format: 'presence' },
  { name: 'VERCEL_OIDC_TOKEN', category: 'deployment-secret', secret: true, format: 'presence' },
  {
    name: 'SANDBOX_REGION',
    category: 'deployment-config',
    secret: false,
    format: 'presence',
    note: 'Default hnd1',
  },
  { name: 'SANDBOX_TIMEOUT_MS', category: 'deployment-config', secret: false, format: 'presence' },
  { name: 'OPENCODE_VERSION', category: 'deployment-config', secret: false, format: 'presence' },
  {
    name: 'OPENCODE_DEFAULT_MODEL',
    category: 'deployment-config',
    secret: false,
    format: 'presence',
  },
  {
    name: 'OPENCODE_ALLOWED_MODELS',
    category: 'deployment-config',
    secret: false,
    format: 'presence',
  },
  {
    name: 'GITHUB_ALLOWED_REPOSITORIES',
    category: 'deployment-config',
    secret: false,
    format: 'presence',
  },
  {
    name: 'JOURNAL_TTL_HOURS',
    category: 'deployment-config',
    secret: false,
    format: 'presence',
    note: 'Default 24',
  },
  {
    name: 'IDEMPOTENCY_TTL_HOURS',
    category: 'deployment-config',
    secret: false,
    format: 'presence',
    note: 'Default 48',
  },
  {
    name: 'IDLE_TIMEOUT_MS',
    category: 'deployment-config',
    secret: false,
    format: 'presence',
    note: 'Default 600000',
  },
  {
    name: 'TURN_TIMEOUT_MS',
    category: 'deployment-config',
    secret: false,
    format: 'presence',
    note: 'Default 3600000',
  },
  {
    name: 'PROMPT_RECONCILE_TIMEOUT_MS',
    category: 'deployment-config',
    secret: false,
    format: 'presence',
    note: 'Default 300000',
  },
  {
    name: 'RELAY_CLOSE_MARGIN_MS',
    category: 'deployment-config',
    secret: false,
    format: 'presence',
    note: 'Default 30000',
  },
  {
    name: 'MAX_CONCURRENT_RUNTIMES_PER_OWNER',
    category: 'deployment-config',
    secret: false,
    format: 'presence',
    note: 'Default 1',
  },
];

export interface EnvCheck {
  readonly name: string;
  readonly category: EnvDefinition['category'];
  readonly secret: boolean;
  readonly required: boolean;
  readonly present: boolean;
  readonly status: 'ok' | 'missing' | 'invalid';
  readonly note: string | null;
}

export interface PreflightReport {
  readonly ok: boolean;
  readonly missingRequired: readonly string[];
  readonly invalid: readonly { readonly name: string; readonly reason: string }[];
  readonly env: readonly EnvCheck[];
  readonly baseUrl: string | null;
  readonly baseUrlSource: 'cli' | 'env' | null;
  readonly apiKeyConfigured: boolean;
  readonly apiKeySource: 'cli' | 'env' | null;
  readonly region: string;
  readonly notes: readonly string[];
}

function computePreflight(options: CliOptions, env: Env): PreflightReport {
  const requiresClient = options.mode === 'execute' || options.requireCredentials;
  const requiresProvider = options.requireCredentials;
  const missingRequired: string[] = [];
  const invalid: { name: string; reason: string }[] = [];
  const envChecks: EnvCheck[] = [];
  const requiredEnvNames = new Set<string>();
  if (requiresClient && options.baseUrlSource !== 'cli') requiredEnvNames.add('CONTROL_PLANE_URL');
  if (requiresClient && options.apiKeySource !== 'cli') requiredEnvNames.add('POC_API_KEY');
  if (requiresProvider) {
    requiredEnvNames.add('OPENCODE_GO_API_KEY');
    requiredEnvNames.add('GITHUB_TOKEN');
  }

  for (const definition of ENV_DEFINITIONS) {
    const raw = envValue(env, definition.name);
    const required = requiredEnvNames.has(definition.name);
    let present = raw !== null;
    let status: EnvCheck['status'] = present ? 'ok' : 'missing';
    let note = definition.note ?? null;
    if (definition.name === 'CONTROL_PLANE_URL' && options.baseUrlSource === 'cli') {
      present = true;
      status = 'ok';
      note = 'overridden by --base-url';
    } else if (definition.name === 'POC_API_KEY' && options.apiKeySource === 'cli') {
      present = true;
      status = 'ok';
      note = 'overridden by --api-key';
    } else if (present && raw !== null) {
      if (definition.format === 'apiKey' && !API_KEY_PATTERN.test(raw)) {
        status = 'invalid';
        invalid.push({ name: definition.name, reason: 'invalid API key format' });
        note = 'expected co_<prefix>_<secret>';
      } else if (definition.format === 'url') {
        try {
          validateBaseUrl(raw, 'env');
        } catch {
          status = 'invalid';
          invalid.push({ name: definition.name, reason: 'invalid http(s) URL' });
          note = 'expected an absolute URL without credentials/query';
        }
      }
    }
    if (status === 'missing' && required) missingRequired.push(definition.name);
    envChecks.push({
      name: definition.name,
      category: definition.category,
      secret: definition.secret,
      required,
      present,
      status,
      note,
    });
  }

  const notes = [
    'Secret values are never printed; only presence and format are reported.',
    'Deployment secrets/config are reported for awareness; this CLI only needs client credentials to connect.',
  ];
  return {
    ok: missingRequired.length === 0 && invalid.length === 0,
    missingRequired: [...new Set(missingRequired)],
    invalid,
    env: envChecks,
    baseUrl: options.baseUrl,
    baseUrlSource: options.baseUrlSource,
    apiKeyConfigured: options.apiKey !== null,
    apiKeySource: options.apiKeySource,
    region: options.region,
    notes,
  };
}

interface CheckDefinition {
  readonly id: string;
  readonly stage: CheckStage;
  readonly title: string;
  readonly automation: CheckAutomation;
  readonly requiredEnv?: readonly string[];
  readonly description: string;
}

const CATALOG: readonly CheckDefinition[] = [
  {
    id: 'common.health',
    stage: 'common',
    title: 'Health endpoint responds without authentication',
    automation: 'live',
    description: 'GET /v1/health returns 200 with {status:"ok"} and never needs a Bearer token.',
  },
  {
    id: 'common.auth-required',
    stage: 'common',
    title: 'Protected API rejects unauthenticated requests',
    automation: 'live',
    description: 'GET /v1/sessions without Authorization returns 401 problem code UNAUTHORIZED.',
  },
  {
    id: 'common.authenticated-read',
    stage: 'common',
    title: 'Authenticated session listing succeeds',
    automation: 'live',
    description: 'GET /v1/sessions with the configured API key returns 200 and an items array.',
  },
  {
    id: 'common.session-access',
    stage: 'common',
    title: 'Disposable test Session is created or accessible',
    automation: 'live',
    description:
      'With --create-test-session, POST /v1/sessions succeeds and the Session is scheduled for cleanup. With --session-id, GET /v1/sessions/:id succeeds.',
  },
  {
    id: 'common.live-runner',
    stage: 'common',
    title: 'Live check suite completes and cleanup is attempted',
    automation: 'live',
    description:
      'Live HTTP/SSE runner completes without an unhandled error; cleanup runs afterward.',
  },
  {
    id: 'poc1.volume-binding',
    stage: 'poc1',
    title: 'Session volume is bound to vercel_drive',
    automation: 'live',
    description:
      'GET returns session.volume.provider === "vercel_drive" with a non-empty volume id.',
  },
  {
    id: 'poc1.drive-layout',
    stage: 'poc1',
    title: 'Drive mount layout and opencode debug paths verified',
    automation: 'manual',
    description:
      'Inside the Runtime probe /vol, /vol/.runtime-agent/meta.json, /vol/workspace, and `opencode debug paths`; confirm no required data lives outside the Drive.',
  },
  {
    id: 'poc1.sqlite-durability',
    stage: 'poc1',
    title: 'SQLite WAL / lock / fsync / crash consistency recorded',
    automation: 'manual',
    description:
      'Compare normal stop vs forced stop/crash for OpenCode SQLite state on the Drive; record WAL, lock, fsync behavior and any recovery repair needed.',
  },
  {
    id: 'poc1.stop-resume',
    stage: 'poc1',
    title: 'Stop/start resumes the same OpenCode Session and history',
    automation: 'live',
    description:
      'After a terminal Turn, stop the Runtime, replay the journal, start it again, and verify the same opencodeSessionId and non-empty conversation history.',
  },
  {
    id: 'poc1.opencode-session',
    stage: 'poc1',
    title: 'Completed Turn records an OpenCode Session ID',
    automation: 'live',
    description:
      'After --run-turn reaches a terminal state, GET /v1/sessions/:id reports a non-null opencodeSessionId.',
  },
  {
    id: 'poc1.history-read',
    stage: 'poc1',
    title: 'Conversation history is readable through the public API',
    automation: 'live',
    description:
      'After --run-turn, GET /v1/sessions/:id/messages returns 200 with at least one message item.',
  },
  {
    id: 'poc1.github-clone',
    stage: 'poc1',
    title: 'GitHub public/private clone and ref selection verified',
    automation: 'manual',
    requiredEnv: ['GITHUB_TOKEN'],
    description:
      'Clone a safe public repo and a dedicated private test repo (default branch and explicit commit ref) via Runtime startup; record clone result and timing.',
  },
  {
    id: 'poc1.credential-isolation',
    stage: 'poc1',
    title: 'No real provider credentials exist inside the Sandbox',
    automation: 'manual',
    requiredEnv: ['OPENCODE_GO_API_KEY', 'GITHUB_TOKEN'],
    description:
      'Inspect Sandbox env/process/files and network egress; verify only short-lived brokered credentials or proxy access exist, and real keys stay in the Control Plane.',
  },
  {
    id: 'poc1.opencode-go-inference',
    stage: 'poc1',
    title: 'OpenCode Go model list and one Turn inference verified',
    automation: 'manual',
    requiredEnv: ['OPENCODE_GO_API_KEY'],
    description:
      'From Runtime/Control Plane verify the allowed model list and one successful OpenCode Go inference Turn; record chosen model and latency.',
  },
  {
    id: 'poc1.opencode-go-usage-limit',
    stage: 'poc1',
    title: 'OpenCode Go usage-limit errors are distinguished from other failures',
    automation: 'manual',
    requiredEnv: ['OPENCODE_GO_API_KEY'],
    description:
      'Trigger or observe a quota/usage-limit response and confirm it is recorded separately from auth, transient, model, and server errors.',
  },
  {
    id: 'poc1.image-drive-restore',
    stage: 'poc1',
    title: 'A new Sandbox restores Runtime state from the Drive',
    automation: 'manual',
    description:
      'Stop the Runtime, start a new Sandbox from the configured image, and verify it uses the same Drive and OpenCode Session/workspace state.',
  },
  {
    id: 'poc1.opencode-v2-contract',
    stage: 'poc1',
    title: 'Fixed OpenCode V2 contract fixture guards upgrades',
    automation: 'manual',
    description:
      'Run OpenCode V2 fixture/contract tests against the pinned CLI version; do not upgrade without passing contract tests (risk #4).',
  },
  {
    id: 'poc1.git-submodule-lfs',
    stage: 'poc1',
    title: 'Submodule/LFS and post-clone Git operations scope confirmed',
    automation: 'manual',
    description:
      'Confirm submodules, Git LFS, and post-clone Git operations remain out of scope or document network/credential requirements (risk #11).',
  },
  {
    id: 'poc1.tool-policy',
    stage: 'poc1',
    title: 'Form/question, external MCP, and package install policy verified',
    automation: 'manual',
    description:
      'Verify tool policy denies or restricts form/question, external MCP, and arbitrary package installation; record allowed domains/tools (risk #12).',
  },
  {
    id: 'poc2.turn-sse-terminal',
    stage: 'poc2',
    title: 'Turn stream reaches exactly one matching terminal event',
    automation: 'live',
    description:
      'POST /v1/sessions/:id/messages with Accept: text/event-stream returns turn.accepted first and one terminal event matching GET turn status.',
  },
  {
    id: 'poc2.sse-reconnect',
    stage: 'poc2',
    title: 'Disconnect/reconnect yields no duplicate or missing public seq',
    automation: 'live',
    description:
      'Disconnect after accepted and again mid-stream, reconnect with Last-Event-ID, and verify combined public seq is contiguous 0..lastSeq with no duplicates.',
  },
  {
    id: 'poc2.terminal-cursor',
    stage: 'poc2',
    title: 'Terminal-adjacent reconnect replays only the terminal event',
    automation: 'live',
    description:
      'After a Turn reaches terminal, GET events with Last-Event-ID lastSeq-1 returns only seq lastSeq with the terminal event.',
  },
  {
    id: 'poc2.runtime-stopped-journal',
    stage: 'poc2',
    title: 'Journal is re-readable while Runtime is stopped',
    automation: 'live',
    description:
      'For a CLI-created test Session, stop the Runtime, wait for stopped, then re-read the full journal with 200 and contiguous seq.',
  },
  {
    id: 'poc2.stream-continue',
    stage: 'poc2',
    title: 'stream.continue has no seq/SSE id and preserves cursor',
    automation: 'live',
    description:
      'Observe stream.continue during a long relay wait and verify seq is null, no SSE id is emitted, and afterSeq keeps the cursor. Skipped if not observed in the live window.',
  },
  {
    id: 'poc2.journal-ttl-410',
    stage: 'poc2',
    title: 'Expired journal returns 410',
    automation: 'manual',
    description:
      'Use a short-JOURNAL_TTL_HOURS staging deployment or wait past TTL, then verify event subscription returns 410 JOURNAL_EXPIRED.',
  },
  {
    id: 'poc2.function-interruption',
    stage: 'poc2',
    title: 'Turn continues after Function interruption',
    automation: 'manual',
    description:
      'Fault-inject a Function interruption during a Turn and verify the same Turn continues from the Runtime to one terminal state.',
  },
  {
    id: 'poc2.agent-restart-reconnect',
    stage: 'poc2',
    title: 'SSE reconnect after runtime-agent restart has no duplicate or gap',
    automation: 'manual',
    description:
      'Restart the runtime-agent mid-Turn (or force its spool reconnect), then reconnect SSE with Last-Event-ID and verify public seq stays duplicate-free and gap-free with exactly one terminal event.',
  },
  {
    id: 'poc2.event-overflow-resync',
    stage: 'poc2',
    title: 'Event overflow, spool, and durable journal resync verified',
    automation: 'manual',
    description:
      'Flood /api/event to exercise overflow, spool resend, durable log resync, and journal_sync_failed detection (risk #5).',
  },
  {
    id: 'poc2.journal-cost-index',
    stage: 'poc2',
    title: 'Journal write amplification, index size, and batch cost measured',
    automation: 'manual',
    description:
      'Measure all-event Postgres writes/indexes; evaluate batch size and delta coalescing/partitioning if needed (risk #7).',
  },
  {
    id: 'poc2.realtime-fallback',
    stage: 'poc2',
    title: 'Realtime disconnect falls back to DB polling',
    automation: 'manual',
    description:
      'Disconnect Realtime during a Turn and verify DB polling delivers events within the 2 second fallback without gaps (risk #8).',
  },
  {
    id: 'poc3.idempotency-replay',
    stage: 'poc3',
    title: 'Idempotent message resend returns the same Turn',
    automation: 'live',
    description:
      'Resend the same POST /messages body with the same Idempotency-Key and verify 202 returns the original Turn ID.',
  },
  {
    id: 'poc3.tombstone-cleanup',
    stage: 'poc3',
    title: 'Deleted test Session enters deleting tombstone without leftover resources',
    automation: 'live',
    description:
      'After DELETE /v1/sessions/:id on a CLI-created Session, poll until GET returns 200 with phase=deleting (expected; tombstones are kept for REAPER_TOMBSTONE_RETENTION_MS, default 30 days) or 404 when the tombstone was already GCed. A non-deleting phase or unexpected status fails.',
  },
  {
    id: 'poc3.abort-complete-race',
    stage: 'poc3',
    title: 'abort/complete race converges to one terminal',
    automation: 'manual',
    description:
      'Race abort with completion and verify a single terminal state, no duplicate events, and correct cleanup.',
  },
  {
    id: 'poc3.send-stop-race',
    stage: 'poc3',
    title: 'send/stop race converges without orphan Turn',
    automation: 'manual',
    description:
      'Race message send against Runtime stop; verify 409 SESSION_BUSY/RUNTIME_STOPPING behavior and no orphan Turn.',
  },
  {
    id: 'poc3.delete-start-reaper-race',
    stage: 'poc3',
    title: 'delete/start/Reaper races preserve deleting state',
    automation: 'manual',
    description:
      'Race delete with start and Reaper; verify deleting is invariant, state converges, and no orphan resources remain.',
  },
  {
    id: 'poc3.callback-faults',
    stage: 'poc3',
    title: 'Callback loss/duplication/delay causes no double terminal or rollback',
    automation: 'manual',
    description:
      'Inject missing, duplicated, and delayed runtime callbacks; verify idempotent ingest, one terminal, and no state rollback.',
  },
  {
    id: 'poc3.queue-duplication',
    stage: 'poc3',
    title: 'Queue redelivery is idempotent',
    automation: 'manual',
    description:
      'Redeliver Queue messages and verify operation idempotencyKey handling produces one state transition/terminal.',
  },
  {
    id: 'poc3.sandbox-crash',
    stage: 'poc3',
    title: 'Sandbox crash converges without duplicate prompt',
    automation: 'manual',
    description:
      'Kill the Sandbox mid-Turn; verify runtime_crashed/failed terminal, recovery state, and no second prompt with a new message ID.',
  },
  {
    id: 'poc3.prompt-result-unknown',
    stage: 'poc3',
    title: 'Prompt result-unknown does not blindly resend',
    automation: 'manual',
    description:
      'Force a prompt result-unknown scenario; verify reconciliation waits/reconciles and never sends a second prompt or message ID.',
  },
  {
    id: 'poc3.operation-unknown-reconcile',
    stage: 'poc3',
    title: 'Unknown Queue/provider operation result reconciles idempotently',
    automation: 'manual',
    description:
      'Interrupt an operation after provider side effect; verify operation/generation/describe reconciliation converges without duplicate resources (risk #9).',
  },
  {
    id: 'poc3.forced-delete-cleanup',
    stage: 'poc3',
    title: 'Force delete leaves no Sandbox, Snapshot, Drive, or operation',
    automation: 'manual',
    description:
      'Force-delete a Session and verify externally that Sandbox, Snapshot, Drive, and Queue operations are all absent and billing stops.',
  },
  {
    id: 'poc3.owner-isolation',
    stage: 'poc3',
    title: 'Owner isolation across API keys verified',
    automation: 'manual',
    description:
      'With a second owner API key, verify read/update/delete/events are denied and no data crosses owners.',
  },
  {
    id: 'poc4.latency-stats',
    stage: 'poc4',
    title: 'Latency p50/p95/max computed for all PoC-4 metrics',
    automation: 'live',
    description:
      'Provide arrays in --measurements for cold/warm start, clone, stop, resume, event latency, and reconnect; live mode also records event latency and reconnect samples.',
  },
  {
    id: 'poc4.resource-usage',
    stage: 'poc4',
    title: 'Resource usage recorded for all six services',
    automation: 'live',
    description:
      'Provide resources.drive, snapshot, sandbox, db, realtime, and opencodeGo usage objects in --measurements.',
  },
  {
    id: 'poc4.cost-estimate',
    stage: 'poc4',
    title: 'Cost estimate recorded for all six services',
    automation: 'live',
    description:
      'Provide costUsd for all six resources in --measurements; costs are never invented when missing.',
  },
  {
    id: 'poc4.mvp-recommendations',
    stage: 'poc4',
    title: 'MVP recommendations generated from complete measurements',
    automation: 'live',
    description:
      'All required latency metrics and all six resource usage objects are present; SLOs are provisional ceil(p95 * 1.5).',
  },
  {
    id: 'poc4.manual-provider-billing',
    stage: 'poc4',
    title: 'Provider usage and billing reconciled with current price sheets',
    automation: 'manual',
    requiredEnv: ['OPENCODE_GO_API_KEY'],
    description:
      'Reconcile measured usage with Vercel (Sandbox idle time, Drive/Snapshot retention, Functions/Queues/Realtime), Supabase, and OpenCode Go 5h/week/month limits using current price sheets.',
  },
];

export interface CheckResult {
  readonly id: string;
  readonly stage: CheckStage;
  readonly title: string;
  readonly status: CheckStatus;
  readonly automated: boolean;
  readonly detail: string;
  readonly requiredEnv: readonly string[];
  readonly missingEnv: readonly string[];
  readonly measurements?: Record<string, unknown>;
}

function buildBaseChecks(
  options: CliOptions,
  preflight: PreflightReport,
  measurements: MeasurementsReport,
): Map<string, CheckResult> {
  const results = new Map<string, CheckResult>();
  const activeStages = new Set<Stage>(options.stages);
  const envPresent = new Map(preflight.env.map((entry) => [entry.name, entry.present]));
  const preflightBlockedReason =
    preflight.invalid.length > 0
      ? 'preflight failed: invalid configuration'
      : preflight.missingRequired.length > 0
        ? `preflight failed: missing required credentials (${preflight.missingRequired.join(', ')})`
        : null;

  for (const definition of CATALOG) {
    if (definition.stage !== 'common' && !activeStages.has(definition.stage)) continue;
    const requiredEnv = definition.requiredEnv ?? [];
    const missingEnv = requiredEnv.filter((name) => envPresent.get(name) !== true);
    let status: CheckStatus;
    let detail: string;
    const automated = definition.automation === 'live';

    if (definition.automation === 'manual') {
      if (missingEnv.length > 0) {
        status = 'skipped';
        detail = `missing env: ${missingEnv.join(', ')}. Manual check: ${definition.description}`;
      } else {
        status = 'manual';
        detail = `manual: ${definition.description}`;
      }
    } else if (
      definition.id.startsWith('poc4.latency') ||
      definition.id.startsWith('poc4.resource') ||
      definition.id.startsWith('poc4.cost') ||
      definition.id.startsWith('poc4.mvp')
    ) {
      const evaluated = evaluateMeasurementCheck(definition.id, measurements);
      status = evaluated.status;
      detail = evaluated.detail;
    } else if (preflightBlockedReason !== null) {
      status = 'skipped';
      detail = `${preflightBlockedReason}; live check not executed.`;
    } else if (options.mode === 'dry-run') {
      status = 'skipped';
      detail = `dry-run: no network request. Live check: ${definition.description}`;
    } else {
      status = 'skipped';
      detail = `live check was not executed by the runner: ${definition.description}`;
    }

    results.set(definition.id, {
      id: definition.id,
      stage: definition.stage,
      title: definition.title,
      status,
      automated,
      detail,
      requiredEnv,
      missingEnv,
    });
  }
  return results;
}

function evaluateMeasurementCheck(
  id: string,
  measurements: MeasurementsReport,
): { status: CheckStatus; detail: string } {
  if (id === 'poc4.latency-stats') {
    const missing = REQUIRED_POC4_METRICS.filter(
      (metric) => measurements.rawSampleCounts[metric] === 0,
    );
    if (missing.length > 0) {
      return {
        status: 'skipped',
        detail: `missing samples for: ${missing.join(', ')}. Provide --measurements or run live PoC-2.`,
      };
    }
    const parts = REQUIRED_POC4_METRICS.map((metric) => {
      const stats = measurements.stats[metric];
      return stats
        ? `${metric} n=${stats.count} p50=${stats.p50} p95=${stats.p95} max=${stats.max}`
        : `${metric} unavailable`;
    });
    return { status: 'pass', detail: parts.join('; ') };
  }
  if (id === 'poc4.resource-usage') {
    const missing = RESOURCE_SERVICES.filter(
      (service) =>
        !measurements.resources[service].provided || measurements.resources[service].usage === null,
    );
    if (missing.length > 0) {
      return {
        status: 'skipped',
        detail: `missing resource usage for: ${missing.join(', ')}.`,
      };
    }
    return {
      status: 'pass',
      detail: `usage recorded for: ${RESOURCE_SERVICES.join(', ')}.`,
    };
  }
  if (id === 'poc4.cost-estimate') {
    const estimate = measurements.costEstimate;
    if (!estimate.complete) {
      return {
        status: 'skipped',
        detail: `missing costUsd for: ${estimate.missingCostServices.join(', ')}. Costs are not invented.`,
      };
    }
    return {
      status: 'pass',
      detail: `costUsd supplied for all services; sumKnownCostUsd=${estimate.sumKnownCostUsd ?? 0} ${estimate.currency}.`,
    };
  }
  const missingMetrics = measurements.mvpRecommendations.missingMetrics;
  const missingUsage = RESOURCE_SERVICES.filter(
    (service) => measurements.resources[service].usage === null,
  );
  if (missingMetrics.length > 0 || missingUsage.length > 0) {
    return {
      status: 'skipped',
      detail: `insufficient measurements; missing metrics: ${missingMetrics.join(', ') || 'none'}; missing usage: ${missingUsage.join(', ') || 'none'}.`,
    };
  }
  return {
    status: 'pass',
    detail: `recommendations generated (${measurements.mvpRecommendations.status}); initial timeout/batch/quota values shown for review.`,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, ms);
  });
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

function safeErrorMessage(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`.slice(0, 240);
  return `non-error thrown (${typeof error})`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function extractProblemCodeFromText(text: string): string | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!isRecord(parsed)) return null;
    const code = parsed.code;
    return typeof code === 'string' && /^[A-Z0-9_]{1,80}$/.test(code) ? code : null;
  } catch {
    return null;
  }
}

interface LiveResponse {
  readonly status: number;
  readonly json: unknown;
  readonly problemCode: string | null;
  readonly elapsedMs: number;
}

class LiveClient {
  readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly requestTimeoutMs: number;

  constructor(baseUrl: string, apiKey: string, requestTimeoutMs = 120_000) {
    this.baseUrl = baseUrl;
    this.apiKey = apiKey;
    this.requestTimeoutMs = Math.max(1, requestTimeoutMs);
  }

  headers(extra: Readonly<Record<string, string>> = {}): Headers {
    const headers = new Headers(extra);
    headers.set('authorization', `Bearer ${this.apiKey}`);
    return headers;
  }

  async fetchPath(
    path: string,
    init: { method?: string; headers?: Headers; body?: string; signal?: AbortSignal } = {},
  ): Promise<Response> {
    const url = `${this.baseUrl}${path}`;
    return fetch(url, {
      method: init.method ?? 'GET',
      headers: init.headers ?? this.headers(),
      ...(init.body === undefined ? {} : { body: init.body }),
      ...(init.signal === undefined ? {} : { signal: init.signal }),
    });
  }

  async requestJson(
    path: string,
    init: { method?: string; body?: string; idempotencyKey?: string; authenticated?: boolean } = {},
  ): Promise<LiveResponse> {
    const headers = new Headers();
    if (init.authenticated !== false) {
      headers.set('authorization', `Bearer ${this.apiKey}`);
    }
    headers.set('accept', 'application/json');
    if (init.body !== undefined) headers.set('content-type', 'application/json');
    if (init.idempotencyKey !== undefined) headers.set('idempotency-key', init.idempotencyKey);
    const startedAt = performance.now();
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.requestTimeoutMs);
    let response: Response;
    try {
      response = await this.fetchPath(path, {
        method: init.method ?? 'GET',
        headers,
        ...(init.body === undefined ? {} : { body: init.body }),
        signal: controller.signal,
      });
    } catch (error) {
      if (timedOut) {
        throw new Error(`request timed out after ${this.requestTimeoutMs}ms`, { cause: error });
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
    const text = await response.text();
    const elapsedMs = performance.now() - startedAt;
    let json: unknown = null;
    if (text.length > 0) {
      try {
        json = JSON.parse(text) as unknown;
      } catch {
        json = null;
      }
    }
    return {
      status: response.status,
      json,
      problemCode: response.ok ? null : extractProblemCodeFromText(text),
      elapsedMs,
    };
  }
}

interface Deadline {
  readonly signal: AbortSignal;
  didTimeout(): boolean;
  clear(): void;
}

function createDeadline(ms: number): Deadline {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, ms);
  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    clear: () => clearTimeout(timer),
  };
}

interface ObservedSseEvent {
  readonly event: ParsedSseEvent;
  readonly receivedAt: number;
  readonly offsetMs: number;
}

interface SseCallResult {
  readonly ok: boolean;
  readonly status: number;
  readonly problemCode: string | null;
  readonly timedOut: boolean;
  readonly events: readonly ObservedSseEvent[];
  readonly firstEventMs: number | null;
  readonly stoppedByCallback: boolean;
  readonly elapsedMs: number;
  readonly error: string | null;
}

async function safeReadText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return '';
  }
}

async function streamEvents(
  client: LiveClient,
  path: string,
  options: {
    readonly method?: string;
    readonly body?: string;
    readonly idempotencyKey?: string;
    readonly lastEventId?: string;
    readonly deadlineMs: number;
    readonly onEvent?: (event: ParsedSseEvent) => 'continue' | 'stop';
  },
): Promise<SseCallResult> {
  const startedAt = performance.now();
  const deadline = createDeadline(options.deadlineMs);
  let response: Response;
  try {
    const headers = client.headers({ accept: 'text/event-stream' });
    if (options.body !== undefined) headers.set('content-type', 'application/json');
    if (options.idempotencyKey !== undefined) {
      headers.set('idempotency-key', options.idempotencyKey);
    }
    if (options.lastEventId !== undefined) headers.set('last-event-id', options.lastEventId);
    response = await client.fetchPath(path, {
      method: options.method ?? 'GET',
      headers,
      ...(options.body === undefined ? {} : { body: options.body }),
      signal: deadline.signal,
    });
  } catch (error) {
    deadline.clear();
    return {
      ok: false,
      status: 0,
      problemCode: null,
      timedOut: deadline.didTimeout(),
      events: [],
      firstEventMs: null,
      stoppedByCallback: false,
      elapsedMs: performance.now() - startedAt,
      error: `SSE request failed (${errorName(error)})`,
    };
  }

  if (response.status !== 200) {
    const text = await safeReadText(response);
    deadline.clear();
    return {
      ok: false,
      status: response.status,
      problemCode: extractProblemCodeFromText(text),
      timedOut: false,
      events: [],
      firstEventMs: null,
      stoppedByCallback: false,
      elapsedMs: performance.now() - startedAt,
      error: null,
    };
  }
  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.toLowerCase().includes('text/event-stream') || response.body === null) {
    try {
      await response.body?.cancel();
    } catch {
      // Ignore cancellation failures.
    }
    deadline.clear();
    return {
      ok: false,
      status: response.status,
      problemCode: null,
      timedOut: false,
      events: [],
      firstEventMs: null,
      stoppedByCallback: false,
      elapsedMs: performance.now() - startedAt,
      error: 'response was not a readable text/event-stream',
    };
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const parser = new SseParser();
  const events: ObservedSseEvent[] = [];
  let stoppedByCallback = false;
  let timedOut = false;
  let streamError: string | null = null;
  const handle = (event: ParsedSseEvent): boolean => {
    const receivedAt = performance.now();
    events.push({ event, receivedAt, offsetMs: receivedAt - startedAt });
    if (options.onEvent?.(event) === 'stop') {
      stoppedByCallback = true;
      return true;
    }
    return false;
  };
  try {
    let finished = false;
    while (!finished) {
      const result = await reader.read();
      if (result.done) {
        finished = true;
        break;
      }
      const parsed = parser.feed(decoder.decode(result.value, { stream: true }));
      let stop = false;
      for (const event of parsed) {
        if (stop) break;
        stop = handle(event);
      }
      if (stop) break;
    }
    if (!stoppedByCallback && finished) {
      const tail = parser.feed(decoder.decode());
      const finalEvents = [...tail, ...parser.finish()];
      for (const event of finalEvents) {
        if (handle(event)) break;
      }
    }
  } catch (error) {
    if (deadline.didTimeout()) {
      timedOut = true;
    } else if (stoppedByCallback) {
      // reader.cancel() after callback stop can surface as an abort/close error.
    } else {
      streamError = `SSE stream read failed (${errorName(error)})`;
    }
  } finally {
    deadline.clear();
    try {
      await reader.cancel();
    } catch {
      // The reader may already be closed/cancelled.
    }
  }
  return {
    ok: streamError === null && !timedOut,
    status: response.status,
    problemCode: null,
    timedOut,
    events,
    firstEventMs: events.length > 0 ? (events[0]?.offsetMs ?? null) : null,
    stoppedByCallback,
    elapsedMs: performance.now() - startedAt,
    error: streamError,
  };
}

interface CleanupStep {
  readonly action: string;
  readonly target: string;
  readonly status: 'completed' | 'failed' | 'skipped';
  readonly detail: string;
}

interface CleanupResource {
  readonly type: 'session';
  readonly id: string;
  readonly createdByCli: boolean;
  readonly deleted: boolean;
  readonly note?: string;
}

interface CleanupReport {
  readonly attempted: boolean;
  readonly completed: boolean;
  readonly skippedByFlag: boolean;
  readonly steps: readonly CleanupStep[];
  readonly resources: readonly CleanupResource[];
  readonly manualRequired: readonly string[];
}

function updateCheck(
  results: Map<string, CheckResult>,
  id: string,
  status: CheckStatus,
  detail: string,
  measurements?: Record<string, unknown>,
): void {
  const existing = results.get(id);
  if (!existing) return;
  results.set(id, {
    ...existing,
    status,
    detail,
    ...(measurements === undefined ? {} : { measurements }),
  });
}

function markUnrunLiveChecks(results: Map<string, CheckResult>, reason: string): void {
  for (const [id, result] of results) {
    if (
      result.automated &&
      result.status === 'skipped' &&
      result.detail.startsWith('live check was not executed')
    ) {
      results.set(id, { ...result, detail: `not executed: ${reason}` });
    }
  }
}

function formatSseFailure(result: SseCallResult): string {
  if (result.timedOut) return `timed out after ${Math.round(result.elapsedMs)}ms`;
  if (result.error !== null) return result.error;
  const problem = result.problemCode === null ? '' : ` code=${result.problemCode}`;
  return `HTTP ${result.status}${problem}`;
}

function terminalSseEventFor(status: string): string | null {
  if (status === 'completed') return 'turn.completed';
  if (status === 'failed') return 'turn.failed';
  if (status === 'aborted') return 'turn.aborted';
  return null;
}

function isTerminalTurnStatus(status: unknown): status is 'completed' | 'failed' | 'aborted' {
  return status === 'completed' || status === 'failed' || status === 'aborted';
}

interface TurnFlowOutcome {
  readonly turnId: string | null;
  readonly terminal: boolean;
  readonly lastSeq: number | null;
  readonly terminalEvent: string | null;
  readonly abortNeeded: boolean;
}

async function runTurnFlow(
  client: LiveClient,
  options: CliOptions,
  sessionId: string,
  results: Map<string, CheckResult>,
  liveSamples: Partial<Record<LatencyMetric, number[]>>,
): Promise<TurnFlowOutcome> {
  const messageBody = JSON.stringify({ text: options.prompt });
  const idempotencyKey = `verify-poc-${randomUUID()}`;
  const eventsPath = (turnId: string): string => `/v1/sessions/${sessionId}/turns/${turnId}/events`;
  const eventSamples = liveSamples.eventLatencyMs ?? [];
  const reconnectSamples = liveSamples.reconnectMs ?? [];
  liveSamples.eventLatencyMs = eventSamples;
  liveSamples.reconnectMs = reconnectSamples;

  let turnId: string | null = null;
  let acceptedSeen = false;
  let acceptedAt: number | null = null;
  let terminalEvent: string | null = null;
  let terminalCount = 0;
  let lastSeqSeen: number | null = null;
  let reconnectCount = 0;
  let reconnectFailure: string | null = null;
  let streamContinueCount = 0;
  let streamContinueInvalid = 0;
  let lastContinueAfter = -1;
  const seqs: number[] = [];
  const protocolIssues: string[] = [];

  const processEvents = (events: readonly ObservedSseEvent[]): void => {
    for (const observed of events) {
      const event = observed.event;
      if (event.event === 'stream.continue') {
        streamContinueCount += 1;
        const data = isRecord(event.data) ? event.data : null;
        const afterSeq = data?.afterSeq;
        const afterSeqValue =
          typeof afterSeq === 'number' && Number.isSafeInteger(afterSeq) && afterSeq >= 0
            ? afterSeq
            : null;
        if (
          event.id !== null ||
          afterSeqValue === null ||
          (lastContinueAfter >= 0 && afterSeqValue < lastContinueAfter) ||
          // afterSeq must resume after the last journal event actually sent.
          (lastSeqSeen !== null && afterSeqValue !== lastSeqSeen)
        ) {
          streamContinueInvalid += 1;
        }
        if (afterSeqValue !== null) lastContinueAfter = afterSeqValue;
        continue;
      }
      const seq = eventSeq(event);
      if (seq === null) {
        protocolIssues.push(`event ${event.event ?? '(none)'} has no numeric SSE id`);
      } else {
        seqs.push(seq);
        lastSeqSeen = seq;
      }
      if (acceptedAt !== null && event.event !== 'turn.accepted') {
        eventSamples.push(observed.receivedAt - acceptedAt);
      }
      if (event.event === 'turn.accepted' && !acceptedSeen) {
        acceptedSeen = true;
        acceptedAt = observed.receivedAt;
        const data = isRecord(event.data) ? event.data : null;
        if (typeof data?.turnId === 'string' && /^trn_[A-Za-z0-9]+$/.test(data.turnId)) {
          turnId = data.turnId;
        }
      }
      if (isTerminalEventName(event.event)) {
        terminalCount += 1;
        terminalEvent = event.event;
      }
    }
  };

  const initial = await streamEvents(client, `/v1/sessions/${sessionId}/messages`, {
    method: 'POST',
    body: messageBody,
    idempotencyKey,
    deadlineMs: options.waitMs,
    onEvent: (event) => (event.event === 'turn.accepted' ? 'stop' : 'continue'),
  });
  processEvents(initial.events);
  const firstEventName = initial.events[0]?.event.event ?? null;
  if (firstEventName !== 'turn.accepted') {
    protocolIssues.push(
      `first SSE event was ${firstEventName ?? '(none)'}, expected turn.accepted`,
    );
  }
  const initialFailure = initial.ok ? null : formatSseFailure(initial);

  if (initialFailure !== null || !acceptedSeen || turnId === null) {
    const reason =
      initialFailure !== null
        ? `POST messages SSE failed: ${initialFailure}`
        : turnId === null && acceptedSeen
          ? 'turn.accepted did not include a valid turnId'
          : 'stream ended before turn.accepted';
    updateCheck(results, 'poc2.turn-sse-terminal', 'fail', reason);
    updateCheck(results, 'poc2.sse-reconnect', 'fail', `not reached: ${reason}`);
    updateCheck(results, 'poc2.terminal-cursor', 'skipped', `not reached: ${reason}`);
    updateCheck(results, 'poc2.stream-continue', 'skipped', `not reached: ${reason}`);
    updateCheck(results, 'poc1.opencode-session', 'skipped', `not reached: ${reason}`);
    updateCheck(results, 'poc1.history-read', 'skipped', `not reached: ${reason}`);
    updateCheck(results, 'poc3.idempotency-replay', 'skipped', `not reached: ${reason}`);
    return {
      turnId,
      terminal: false,
      lastSeq: null,
      terminalEvent: null,
      abortNeeded: turnId !== null,
    };
  }

  if (terminalCount === 0) {
    let eventsInFirstReconnect = 0;
    const reconnectOne = await streamEvents(client, eventsPath(turnId), {
      lastEventId: String(lastSeqSeen ?? 0),
      deadlineMs: options.waitMs,
      onEvent: (event) => {
        if (isTerminalEventName(event.event)) return 'stop';
        if (event.event !== 'stream.continue') eventsInFirstReconnect += 1;
        return eventsInFirstReconnect >= 2 ? 'stop' : 'continue';
      },
    });
    reconnectCount += 1;
    if (reconnectOne.firstEventMs !== null) reconnectSamples.push(reconnectOne.firstEventMs);
    processEvents(reconnectOne.events);
    if (!reconnectOne.ok) reconnectFailure = formatSseFailure(reconnectOne);
    else if (reconnectOne.timedOut) reconnectFailure = 'timed out during first reconnect';
  }

  while (terminalCount === 0 && reconnectFailure === null && reconnectCount < 6) {
    if (lastSeqSeen === null) {
      reconnectFailure = 'no public seq cursor available for reconnect';
      break;
    }
    const beforeCount = seqs.length;
    const reconnect = await streamEvents(client, eventsPath(turnId), {
      lastEventId: String(lastSeqSeen),
      deadlineMs: options.waitMs,
      onEvent: (event) => (isTerminalEventName(event.event) ? 'stop' : 'continue'),
    });
    reconnectCount += 1;
    if (reconnect.firstEventMs !== null) reconnectSamples.push(reconnect.firstEventMs);
    processEvents(reconnect.events);
    if (!reconnect.ok) {
      reconnectFailure = formatSseFailure(reconnect);
      break;
    }
    if (reconnect.timedOut) {
      reconnectFailure = 'timed out waiting for terminal event';
      break;
    }
    if (terminalCount === 0 && seqs.length === beforeCount) {
      reconnectFailure = 'reconnect stream closed before terminal without new events';
      break;
    }
  }

  let finalStatus: string | null = null;
  let finalLastSeq: number | null = null;
  let turnFetchFailure: string | null = null;
  try {
    const turnResponse = await client.requestJson(`/v1/sessions/${sessionId}/turns/${turnId}`);
    if (turnResponse.status !== 200 || !isRecord(turnResponse.json)) {
      turnFetchFailure = `GET turn returned HTTP ${turnResponse.status}${
        turnResponse.problemCode === null ? '' : ` code=${turnResponse.problemCode}`
      }`;
    } else {
      finalStatus = typeof turnResponse.json.status === 'string' ? turnResponse.json.status : null;
      finalLastSeq =
        typeof turnResponse.json.lastSeq === 'number' &&
        Number.isSafeInteger(turnResponse.json.lastSeq) &&
        turnResponse.json.lastSeq >= 0
          ? turnResponse.json.lastSeq
          : null;
    }
  } catch (error) {
    turnFetchFailure = `GET turn failed (${errorName(error)})`;
  }
  const serverTerminal = isTerminalTurnStatus(finalStatus);
  const seqAnalysis = analyzeSequence(seqs);
  const expectedTerminalEvent = finalStatus === null ? null : terminalSseEventFor(finalStatus);

  const terminalOk =
    acceptedSeen &&
    turnFetchFailure === null &&
    serverTerminal &&
    terminalCount === 1 &&
    expectedTerminalEvent !== null &&
    terminalEvent === expectedTerminalEvent;
  if (terminalOk) {
    updateCheck(
      results,
      'poc2.turn-sse-terminal',
      'pass',
      `turn=${turnId} status=${finalStatus} lastSeq=${finalLastSeq ?? 'n/a'} terminalEvent=${terminalEvent ?? 'none'} observedEvents=${seqAnalysis.count}`,
      { events: seqs.length, reconnects: reconnectCount },
    );
  } else {
    const missingParts = [
      turnFetchFailure,
      serverTerminal ? null : `server status=${finalStatus ?? 'unknown'}`,
      terminalCount === 1 ? null : `terminalEventCount=${terminalCount}`,
      expectedTerminalEvent === null || terminalEvent === expectedTerminalEvent
        ? null
        : `expected=${expectedTerminalEvent} observed=${terminalEvent ?? 'none'}`,
    ].filter((part): part is string => part !== null);
    updateCheck(
      results,
      'poc2.turn-sse-terminal',
      'fail',
      `turn=${turnId} terminal check failed: ${missingParts.join('; ') || 'unknown mismatch'}`,
    );
  }

  const sequenceOk =
    reconnectFailure === null &&
    terminalOk &&
    seqAnalysis.contiguousFromZero &&
    finalLastSeq !== null &&
    seqAnalysis.max === finalLastSeq &&
    protocolIssues.length === 0;
  if (sequenceOk) {
    updateCheck(
      results,
      'poc2.sse-reconnect',
      'pass',
      `reconnects=${reconnectCount} events=${seqAnalysis.uniqueCount} seq=${seqAnalysis.min}..${seqAnalysis.max} duplicates=0 missing=0`,
      { reconnects: reconnectCount, events: seqAnalysis.uniqueCount },
    );
  } else {
    const issues = [
      reconnectFailure,
      terminalOk ? null : 'terminal not confirmed',
      seqAnalysis.contiguousFromZero ? null : `min=${seqAnalysis.min} max=${seqAnalysis.max}`,
      seqAnalysis.duplicates.length > 0 ? `duplicates=${seqAnalysis.duplicates.join(',')}` : null,
      seqAnalysis.missing.length > 0
        ? `missing=${seqAnalysis.missing.slice(0, 20).join(',')}`
        : null,
      finalLastSeq !== null && seqAnalysis.max !== finalLastSeq
        ? `turn.lastSeq=${finalLastSeq} observedMax=${seqAnalysis.max ?? 'none'}`
        : null,
      protocolIssues.length > 0 ? `protocolIssues=${protocolIssues.join('; ')}` : null,
    ].filter((part): part is string => part !== null);
    updateCheck(
      results,
      'poc2.sse-reconnect',
      'fail',
      `reconnects=${reconnectCount} events=${seqs.length} failed: ${issues.join('; ')}`,
    );
  }

  if (streamContinueCount > 0) {
    if (streamContinueInvalid === 0) {
      updateCheck(
        results,
        'poc2.stream-continue',
        'pass',
        `observed ${streamContinueCount} stream.continue event(s); no SSE id, valid afterSeq, non-decreasing cursor`,
        { streamContinueCount },
      );
    } else {
      updateCheck(
        results,
        'poc2.stream-continue',
        'fail',
        `observed ${streamContinueCount} stream.continue event(s) with ${streamContinueInvalid} protocol violation(s)`,
      );
    }
  } else {
    updateCheck(
      results,
      'poc2.stream-continue',
      'skipped',
      'stream.continue not observed in the live window; long relay deadline test remains manual or needs a longer wait',
    );
  }

  if (turnId !== null && serverTerminal && finalLastSeq !== null) {
    if (finalLastSeq < 1) {
      updateCheck(
        results,
        'poc2.terminal-cursor',
        'skipped',
        `turn lastSeq=${finalLastSeq}; no terminal-adjacent cursor exists`,
      );
    } else {
      const cursorResult = await streamEvents(client, eventsPath(turnId), {
        lastEventId: String(finalLastSeq - 1),
        deadlineMs: options.waitMs,
        onEvent: (event) => (isTerminalEventName(event.event) ? 'stop' : 'continue'),
      });
      const nonContinue = cursorResult.events.filter(
        (observed) => observed.event.event !== 'stream.continue',
      );
      const cursorSeqs = nonContinue
        .map((observed) => eventSeq(observed.event))
        .filter((seq): seq is number => seq !== null);
      const cursorOk =
        cursorResult.ok &&
        cursorSeqs.length === 1 &&
        cursorSeqs[0] === finalLastSeq &&
        nonContinue[0]?.event.event === expectedTerminalEvent;
      if (cursorOk) {
        updateCheck(
          results,
          'poc2.terminal-cursor',
          'pass',
          `Last-Event-ID=${finalLastSeq - 1} replayed only seq=${finalLastSeq} (${terminalEvent ?? 'terminal'})`,
        );
      } else {
        updateCheck(
          results,
          'poc2.terminal-cursor',
          'fail',
          `expected only seq=${finalLastSeq}; observed seq=[${cursorSeqs.join(',')}] status=${cursorResult.status}${
            cursorResult.ok ? '' : ` (${formatSseFailure(cursorResult)})`
          }`,
        );
      }
    }
  } else {
    updateCheck(
      results,
      'poc2.terminal-cursor',
      'skipped',
      `turn not confirmed terminal${reconnectFailure === null ? '' : `: ${reconnectFailure}`}`,
    );
  }

  if (turnId !== null && serverTerminal) {
    const replay = await client.requestJson(`/v1/sessions/${sessionId}/messages`, {
      method: 'POST',
      body: messageBody,
      idempotencyKey,
    });
    const replayRecord = isRecord(replay.json) ? replay.json : null;
    const replayedTurnId = typeof replayRecord?.id === 'string' ? replayRecord.id : null;
    if (replay.status === 202 && replayedTurnId === turnId) {
      updateCheck(
        results,
        'poc3.idempotency-replay',
        'pass',
        `same Idempotency-Key returned HTTP 202 with the original turn=${turnId}`,
      );
    } else {
      let extra = '';
      if (
        replay.status === 202 &&
        replayedTurnId !== null &&
        replayRecord !== null &&
        /^trn_[A-Za-z0-9]+$/.test(replayedTurnId) &&
        replayedTurnId !== turnId
      ) {
        try {
          const abort = await client.requestJson(`/v1/sessions/${sessionId}/abort`, {
            method: 'POST',
            body: JSON.stringify({ turnId: replayedTurnId }),
          });
          extra = `; unexpected new turn=${replayedTurnId} abortAttempted status=${abort.status}`;
        } catch (error) {
          extra = `; unexpected new turn=${replayedTurnId} abort attempt failed (${errorName(error)})`;
        }
      }
      updateCheck(
        results,
        'poc3.idempotency-replay',
        'fail',
        `expected HTTP 202 turn=${turnId}; got HTTP ${replay.status} turn=${replayedTurnId ?? 'none'}${
          replay.problemCode === null ? '' : ` code=${replay.problemCode}`
        }${extra}`,
      );
    }

    if (finalStatus === 'completed') {
      try {
        const sessionResponse = await client.requestJson(`/v1/sessions/${sessionId}`);
        const sessionRecord = isRecord(sessionResponse.json) ? sessionResponse.json : null;
        const opencodeSessionId = sessionRecord?.opencodeSessionId;
        if (
          sessionResponse.status === 200 &&
          typeof opencodeSessionId === 'string' &&
          opencodeSessionId.length > 0
        ) {
          updateCheck(
            results,
            'poc1.opencode-session',
            'pass',
            `opencodeSessionId is present (${opencodeSessionId}) after a completed Turn`,
          );
        } else {
          updateCheck(
            results,
            'poc1.opencode-session',
            'fail',
            `GET session status=${sessionResponse.status}, opencodeSessionId=${
              typeof opencodeSessionId === 'string' && opencodeSessionId.length > 0
                ? 'present'
                : 'missing'
            }`,
          );
        }
      } catch (error) {
        updateCheck(
          results,
          'poc1.opencode-session',
          'fail',
          `GET session failed (${errorName(error)})`,
        );
      }
    } else {
      updateCheck(
        results,
        'poc1.opencode-session',
        'skipped',
        `turn status=${finalStatus ?? 'unknown'}; completed Turn required`,
      );
    }

    try {
      const messagesResponse = await client.requestJson(
        `/v1/sessions/${sessionId}/messages?limit=20&order=asc`,
      );
      const items =
        isRecord(messagesResponse.json) && Array.isArray(messagesResponse.json.items)
          ? messagesResponse.json.items
          : null;
      if (messagesResponse.status === 200 && items !== null && items.length > 0) {
        updateCheck(
          results,
          'poc1.history-read',
          'pass',
          `GET messages returned ${items.length} history item(s) after terminal Turn`,
        );
      } else {
        updateCheck(
          results,
          'poc1.history-read',
          'fail',
          `GET messages status=${messagesResponse.status} items=${items?.length ?? 'missing'}`,
        );
      }
    } catch (error) {
      updateCheck(
        results,
        'poc1.history-read',
        'fail',
        `GET messages failed (${errorName(error)})`,
      );
    }
  } else {
    const reason = `turn not confirmed terminal${reconnectFailure === null ? '' : `: ${reconnectFailure}`}`;
    updateCheck(results, 'poc3.idempotency-replay', 'skipped', `not reached: ${reason}`);
    updateCheck(results, 'poc1.opencode-session', 'skipped', `not reached: ${reason}`);
    updateCheck(results, 'poc1.history-read', 'skipped', `not reached: ${reason}`);
  }

  return {
    turnId,
    terminal: serverTerminal,
    lastSeq: finalLastSeq,
    terminalEvent: terminalOk ? terminalEvent : null,
    abortNeeded: !serverTerminal,
  };
}

const TURN_CHECK_IDS: readonly string[] = [
  'poc2.turn-sse-terminal',
  'poc2.sse-reconnect',
  'poc2.terminal-cursor',
  'poc2.runtime-stopped-journal',
  'poc2.stream-continue',
  'poc1.opencode-session',
  'poc1.history-read',
  'poc3.idempotency-replay',
];

function skipTurnChecks(results: Map<string, CheckResult>, reason: string): void {
  for (const id of TURN_CHECK_IDS) updateCheck(results, id, 'skipped', `not executed: ${reason}`);
}

function skipSessionChecks(results: Map<string, CheckResult>, reason: string): void {
  updateCheck(results, 'poc1.volume-binding', 'skipped', `not executed: ${reason}`);
  updateCheck(results, 'poc1.stop-resume', 'skipped', `not executed: ${reason}`);
  skipTurnChecks(results, reason);
  updateCheck(results, 'poc3.tombstone-cleanup', 'skipped', `not executed: ${reason}`);
}

async function checkJournalWhileStopped(
  client: LiveClient,
  options: CliOptions,
  sessionId: string,
  turnId: string,
  expectedLastSeq: number,
  expectedTerminalEvent: string | null,
  results: Map<string, CheckResult>,
): Promise<void> {
  try {
    const beforeStop = await client.requestJson(`/v1/sessions/${sessionId}`);
    const opencodeSessionIdBefore =
      beforeStop.status === 200 &&
      isRecord(beforeStop.json) &&
      typeof beforeStop.json.opencodeSessionId === 'string'
        ? beforeStop.json.opencodeSessionId
        : null;
    const scoped =
      beforeStop.status === 200 && isRecord(beforeStop.json) && !('runtime' in beforeStop.json);
    let state: string | null =
      scoped && isRecord(beforeStop.json) && typeof beforeStop.json.phase === 'string'
        ? beforeStop.json.phase
        : null;
    if (!scoped) {
      const stop = await client.requestJson(`/v1/sessions/${sessionId}/runtime/stop`, {
        method: 'POST',
        body: '{}',
      });
      if (stop.status !== 200 && stop.status !== 202) {
        updateCheck(
          results,
          'poc2.runtime-stopped-journal',
          'fail',
          `POST runtime/stop returned HTTP ${stop.status}${
            stop.problemCode === null ? '' : ` code=${stop.problemCode}`
          }`,
        );
        return;
      }
      const startedAt = performance.now();
      while (performance.now() - startedAt <= options.cleanupWaitMs) {
        const runtime = await client.requestJson(`/v1/sessions/${sessionId}/runtime`);
        if (runtime.status === 200 && isRecord(runtime.json)) {
          state = typeof runtime.json.state === 'string' ? runtime.json.state : null;
          if (state === 'stopped') break;
        }
        await sleep(500);
      }
    }
    if (state !== 'stopped') {
      updateCheck(
        results,
        'poc2.runtime-stopped-journal',
        'fail',
        `Runtime did not reach stopped within ${options.cleanupWaitMs}ms (last state=${state ?? 'unknown'})`,
      );
      return;
    }
    const replay = await streamEvents(client, `/v1/sessions/${sessionId}/turns/${turnId}/events`, {
      deadlineMs: options.waitMs,
      onEvent: (event) => (isTerminalEventName(event.event) ? 'stop' : 'continue'),
    });
    if (!replay.ok) {
      updateCheck(
        results,
        'poc2.runtime-stopped-journal',
        'fail',
        `journal read while Runtime stopped failed: ${formatSseFailure(replay)}`,
      );
      return;
    }
    const replaySeqs: number[] = [];
    let terminalEvent: string | null = null;
    for (const observed of replay.events) {
      if (observed.event.event === 'stream.continue') continue;
      const seq = eventSeq(observed.event);
      if (seq !== null) replaySeqs.push(seq);
      if (isTerminalEventName(observed.event.event)) terminalEvent = observed.event.event;
    }
    const analysis = analyzeSequence(replaySeqs);
    const ok =
      analysis.contiguousFromZero &&
      analysis.max === expectedLastSeq &&
      terminalEvent === expectedTerminalEvent;
    updateCheck(
      results,
      'poc2.runtime-stopped-journal',
      ok ? 'pass' : 'fail',
      `runtime=stopped journal events=${analysis.uniqueCount} seq=${analysis.min ?? 'none'}..${
        analysis.max ?? 'none'
      } expectedLastSeq=${expectedLastSeq} duplicates=${analysis.duplicates.length} missing=${
        analysis.missing.length
      }`,
    );

    if (scoped) {
      const followUpChecks = new Map(results);
      const next = await runTurnFlow(client, options, sessionId, followUpChecks, {});
      const after = await client.requestJson(`/v1/sessions/${sessionId}`);
      const same =
        after.status === 200 &&
        isRecord(after.json) &&
        after.json.opencodeSessionId === opencodeSessionIdBefore &&
        opencodeSessionIdBefore !== null &&
        after.json.phase === 'stopped';
      const historyOk = followUpChecks.get('poc1.history-read')?.status === 'pass';
      updateCheck(
        results,
        'poc1.stop-resume',
        next.terminalEvent === 'turn.completed' && same && historyOk ? 'pass' : 'fail',
        `scoped second Turn=${next.terminalEvent ?? 'unconfirmed'} sameOpenCodeSession=${same} historyVerified=${historyOk}`,
      );
      return;
    }

    // Resume the same Session and verify the OpenCode Session identity and
    // conversation history survive the stop/start cycle.
    const resume = await client.requestJson(`/v1/sessions/${sessionId}/runtime/start`, {
      method: 'POST',
      body: '{}',
      idempotencyKey: `verify-poc-resume-${randomUUID()}`,
    });
    if (resume.status !== 200 && resume.status !== 201 && resume.status !== 202) {
      updateCheck(
        results,
        'poc1.stop-resume',
        'fail',
        `POST runtime/start returned HTTP ${resume.status}${
          resume.problemCode === null ? '' : ` code=${resume.problemCode}`
        }`,
      );
      return;
    }
    let resumedState: string | null = null;
    const resumeStartedAt = performance.now();
    while (performance.now() - resumeStartedAt <= options.waitMs) {
      const runtime = await client.requestJson(`/v1/sessions/${sessionId}/runtime`);
      if (runtime.status === 200 && isRecord(runtime.json)) {
        resumedState = typeof runtime.json.state === 'string' ? runtime.json.state : null;
        if (resumedState === 'ready' || resumedState === 'busy') break;
        if (resumedState === 'error' || resumedState === 'stopped') break;
      }
      await sleep(500);
    }
    if (resumedState !== 'ready' && resumedState !== 'busy') {
      updateCheck(
        results,
        'poc1.stop-resume',
        'fail',
        `Runtime did not resume within ${options.waitMs}ms (last state=${resumedState ?? 'unknown'})`,
      );
      return;
    }
    const afterResume = await client.requestJson(`/v1/sessions/${sessionId}`);
    const opencodeSessionIdAfter =
      afterResume.status === 200 &&
      isRecord(afterResume.json) &&
      typeof afterResume.json.opencodeSessionId === 'string'
        ? afterResume.json.opencodeSessionId
        : null;
    const messages = await client.requestJson(
      `/v1/sessions/${sessionId}/messages?limit=20&order=asc`,
    );
    const historyItems =
      isRecord(messages.json) && Array.isArray(messages.json.items) ? messages.json.items : null;
    const sameOpencodeSession =
      opencodeSessionIdBefore !== null && opencodeSessionIdAfter === opencodeSessionIdBefore;
    const historyOk = messages.status === 200 && historyItems !== null && historyItems.length > 0;
    updateCheck(
      results,
      'poc1.stop-resume',
      sameOpencodeSession && historyOk ? 'pass' : 'fail',
      `runtimeState=${resumedState} opencodeSessionId=${
        sameOpencodeSession
          ? 'same'
          : `${opencodeSessionIdBefore ?? 'none'}->${opencodeSessionIdAfter ?? 'none'}`
      } messagesStatus=${messages.status} historyItems=${historyItems?.length ?? 'missing'}`,
    );
  } catch (error) {
    updateCheck(
      results,
      'poc2.runtime-stopped-journal',
      'fail',
      `stopped-journal check failed (${errorName(error)})`,
    );
  }
}

interface SessionDeletionPoll {
  /**
   * gone: HTTP 404 (tombstone physically removed after Reaper GC).
   * tombstone: HTTP 200 with phase=deleting. This is the expected steady state
   *   because managed_sessions tombstones are retained (default 30 days) and
   *   the Reaper purges them only after REAPER_TOMBSTONE_RETENTION_MS.
   * unexpected: another status (or 200 with a non-deleting phase).
   */
  readonly outcome: 'gone' | 'tombstone' | 'unexpected';
  readonly lastStatus: number | null;
  readonly lastPhase: string | null;
}

function sessionPhaseOf(json: unknown): string | null {
  if (!isRecord(json)) return null;
  return typeof json.phase === 'string' ? json.phase : null;
}

async function pollSessionDeletion(
  client: LiveClient,
  sessionId: string,
  timeoutMs: number,
): Promise<SessionDeletionPoll> {
  const startedAt = performance.now();
  let lastStatus: number | null = null;
  let lastPhase: string | null = null;
  while (performance.now() - startedAt <= timeoutMs) {
    const response = await client.requestJson(`/v1/sessions/${sessionId}`);
    lastStatus = response.status;
    if (response.status === 404) return { outcome: 'gone', lastStatus, lastPhase };
    if (response.status !== 200) return { outcome: 'unexpected', lastStatus, lastPhase };
    lastPhase = sessionPhaseOf(response.json);
    // A deleting tombstone is the designed end state for the default
    // retention; waiting for 404 here would fail normal environments.
    if (lastPhase === 'deleting') return { outcome: 'tombstone', lastStatus, lastPhase };
    await sleep(500);
  }
  return { outcome: 'unexpected', lastStatus, lastPhase };
}

async function runLiveChecks(
  options: CliOptions,
  preflight: PreflightReport,
  results: Map<string, CheckResult>,
  liveSamples: Partial<Record<LatencyMetric, number[]>>,
): Promise<CleanupReport> {
  const cleanupSteps: CleanupStep[] = [];
  const resources: CleanupResource[] = [];
  const manualRequired: string[] = [];
  let skippedByFlag = false;
  let createAttempted = false;
  let createOutcomeUnknown = false;
  let createdSessionId: string | null = null;
  let abortTargetTurnId: string | null = null;
  let sessionId: string | null = null;

  if (!preflight.ok || options.baseUrl === null || options.apiKey === null) {
    return {
      attempted: false,
      completed: true,
      skippedByFlag: false,
      steps: [],
      resources: [],
      manualRequired: [],
    };
  }
  const client = new LiveClient(options.baseUrl, options.apiKey, options.waitMs);
  const apiSamples = liveSamples.apiRequestMs ?? [];
  liveSamples.apiRequestMs = apiSamples;

  try {
    const health = await client.requestJson('/v1/health', { authenticated: false });
    apiSamples.push(health.elapsedMs);
    if (health.status === 200 && isRecord(health.json) && health.json.status === 'ok') {
      updateCheck(
        results,
        'common.health',
        'pass',
        `GET /v1/health -> 200 status=ok (${Math.round(health.elapsedMs)}ms)`,
      );
    } else {
      updateCheck(
        results,
        'common.health',
        'fail',
        `GET /v1/health -> HTTP ${health.status} (${Math.round(health.elapsedMs)}ms)`,
      );
    }

    const unauthenticated = await client.requestJson('/v1/sessions?limit=1', {
      authenticated: false,
    });
    if (unauthenticated.status === 401 && unauthenticated.problemCode === 'UNAUTHORIZED') {
      updateCheck(
        results,
        'common.auth-required',
        'pass',
        'unauthenticated GET /v1/sessions -> 401 code=UNAUTHORIZED',
      );
    } else {
      updateCheck(
        results,
        'common.auth-required',
        'fail',
        `expected HTTP 401 code=UNAUTHORIZED; got HTTP ${unauthenticated.status} code=${
          unauthenticated.problemCode ?? 'none'
        }`,
      );
    }

    const list = await client.requestJson('/v1/sessions?limit=1');
    apiSamples.push(list.elapsedMs);
    if (
      list.status === 200 &&
      isRecord(list.json) &&
      Array.isArray(list.json.items) &&
      (list.json.nextCursor === null || typeof list.json.nextCursor === 'string')
    ) {
      updateCheck(
        results,
        'common.authenticated-read',
        'pass',
        `authenticated GET /v1/sessions -> 200 items=${list.json.items.length} (${Math.round(list.elapsedMs)}ms)`,
      );
    } else {
      updateCheck(
        results,
        'common.authenticated-read',
        'fail',
        `GET /v1/sessions -> HTTP ${list.status}${
          list.problemCode === null ? '' : ` code=${list.problemCode}`
        }`,
      );
    }

    let sessionRecord: Record<string, unknown> | null = null;
    if (options.createTestSession) {
      createAttempted = true;
      const body: Record<string, unknown> = {
        title: `verify-poc ${new Date().toISOString()}`,
        metadata: { verifyPoc: 'true' },
      };
      if (options.repositoryUrl !== null) {
        body.source = {
          type: 'git',
          url: options.repositoryUrl,
          ...(options.repositoryRef === null ? {} : { ref: options.repositoryRef }),
        };
      }
      let create: LiveResponse;
      try {
        create = await client.requestJson('/v1/sessions', {
          method: 'POST',
          body: JSON.stringify(body),
          idempotencyKey: `verify-poc-create-${randomUUID()}`,
        });
      } catch (error) {
        createOutcomeUnknown = true;
        throw error;
      }
      apiSamples.push(create.elapsedMs);
      if (create.status === 201 && isRecord(create.json)) {
        const createdId = create.json.id;
        if (typeof createdId === 'string' && SESSION_ID_PATTERN.test(createdId)) {
          createdSessionId = createdId;
          sessionId = createdId;
          sessionRecord = create.json;
          resources.push({
            type: 'session',
            id: createdId,
            createdByCli: true,
            deleted: false,
          });
          updateCheck(
            results,
            'common.session-access',
            'pass',
            `POST /v1/sessions -> 201 session=${createdId}; cleanup scheduled`,
          );
        } else {
          createOutcomeUnknown = true;
          updateCheck(
            results,
            'common.session-access',
            'fail',
            'POST /v1/sessions returned 201 without a valid session id',
          );
          skipSessionChecks(results, 'test Session creation response was invalid');
        }
      } else {
        updateCheck(
          results,
          'common.session-access',
          'fail',
          `POST /v1/sessions -> HTTP ${create.status}${
            create.problemCode === null ? '' : ` code=${create.problemCode}`
          }`,
        );
        skipSessionChecks(results, 'test Session creation failed');
      }
    } else if (options.sessionId !== null) {
      const get = await client.requestJson(`/v1/sessions/${options.sessionId}`);
      apiSamples.push(get.elapsedMs);
      if (get.status === 200 && isRecord(get.json) && get.json.id === options.sessionId) {
        sessionId = options.sessionId;
        sessionRecord = get.json;
        resources.push({
          type: 'session',
          id: options.sessionId,
          createdByCli: false,
          deleted: false,
        });
        updateCheck(
          results,
          'common.session-access',
          'pass',
          `GET /v1/sessions/${options.sessionId} -> 200 (user-provided session; not deleted by CLI)`,
        );
      } else {
        updateCheck(
          results,
          'common.session-access',
          'fail',
          `GET /v1/sessions/${options.sessionId} -> HTTP ${get.status}${
            get.problemCode === null ? '' : ` code=${get.problemCode}`
          }`,
        );
        skipSessionChecks(results, 'session access failed');
      }
    } else {
      updateCheck(
        results,
        'common.session-access',
        'skipped',
        'not executed: no test session requested (use --session-id or --create-test-session)',
      );
      skipSessionChecks(results, 'no test session requested');
    }

    if (sessionId !== null && sessionRecord !== null) {
      const volume = isRecord(sessionRecord.volume) ? sessionRecord.volume : null;
      const volumeId = typeof volume?.id === 'string' ? volume.id : null;
      if (volume?.provider === 'vercel_drive' && volumeId !== null && volumeId.length > 0) {
        updateCheck(
          results,
          'poc1.volume-binding',
          'pass',
          `session volume provider=vercel_drive id=${volumeId} sizeGiB=${
            typeof volume.sizeGiB === 'number' ? volume.sizeGiB : 'not_reported'
          }`,
        );
      } else {
        updateCheck(
          results,
          'poc1.volume-binding',
          'fail',
          `expected session.volume.provider=vercel_drive with id; got provider=${
            typeof volume?.provider === 'string' ? volume.provider : 'missing'
          } id=${volumeId === null ? 'missing' : 'present'}`,
        );
      }

      if (createdSessionId === null) {
        updateCheck(
          results,
          'poc3.tombstone-cleanup',
          'skipped',
          'not executed: requires a CLI-created test Session (--create-test-session)',
        );
      }

      if (options.runTurn) {
        if (!('runtime' in sessionRecord) && sessionRecord.phase === 'provisioning') {
          const started = performance.now();
          while (
            performance.now() - started <= options.waitMs &&
            sessionRecord.phase === 'provisioning'
          ) {
            await sleep(500);
            const status = await client.requestJson(`/v1/sessions/${sessionId}`);
            if (status.status !== 200 || !isRecord(status.json)) break;
            sessionRecord = status.json;
          }
        }
        const outcome = await runTurnFlow(client, options, sessionId, results, liveSamples);
        abortTargetTurnId = outcome.abortNeeded ? outcome.turnId : null;
        if (createdSessionId !== null) {
          if (outcome.turnId !== null && outcome.terminal && outcome.lastSeq !== null) {
            await checkJournalWhileStopped(
              client,
              options,
              createdSessionId,
              outcome.turnId,
              outcome.lastSeq,
              outcome.terminalEvent,
              results,
            );
          } else {
            updateCheck(
              results,
              'poc2.runtime-stopped-journal',
              'skipped',
              'not reached: turn did not reach a confirmed terminal state within the wait window',
            );
          }
        } else {
          updateCheck(
            results,
            'poc2.runtime-stopped-journal',
            'skipped',
            'not executed: stopping Runtime is only automated for a CLI-created test Session',
          );
        }
      } else {
        skipTurnChecks(results, 'requires --run-turn with a disposable test session');
      }
    }

    markUnrunLiveChecks(results, 'not applicable in this live run');
    updateCheck(
      results,
      'common.live-runner',
      'pass',
      'live HTTP/SSE check suite completed; inspect individual checks and cleanup steps',
    );
  } catch (error) {
    const reason = safeErrorMessage(error);
    updateCheck(results, 'common.live-runner', 'fail', `live suite error: ${reason}`);
    markUnrunLiveChecks(results, `live suite aborted (${errorName(error)})`);
  } finally {
    if (createdSessionId !== null) {
      if (options.keepResources) {
        skippedByFlag = true;
        cleanupSteps.push({
          action: 'delete-session',
          target: createdSessionId,
          status: 'skipped',
          detail: '--keep-resources specified; manual Session deletion is required',
        });
        manualRequired.push(`DELETE /v1/sessions/${createdSessionId}`);
        updateCheck(
          results,
          'poc3.tombstone-cleanup',
          'skipped',
          `not executed: --keep-resources kept session=${createdSessionId}; delete it manually`,
        );
      } else {
        if (abortTargetTurnId !== null) {
          try {
            const abort = await client.requestJson(`/v1/sessions/${createdSessionId}/abort`, {
              method: 'POST',
              body: JSON.stringify({ turnId: abortTargetTurnId }),
            });
            cleanupSteps.push({
              action: 'abort-turn',
              target: abortTargetTurnId,
              status: abort.status === 200 || abort.status === 202 ? 'completed' : 'failed',
              detail: `POST abort returned HTTP ${abort.status}${
                abort.problemCode === null ? '' : ` code=${abort.problemCode}`
              }`,
            });
          } catch (error) {
            cleanupSteps.push({
              action: 'abort-turn',
              target: abortTargetTurnId,
              status: 'failed',
              detail: `POST abort failed (${errorName(error)})`,
            });
          }
        }
        try {
          const deletion = await client.requestJson(`/v1/sessions/${createdSessionId}`, {
            method: 'DELETE',
          });
          if (deletion.status !== 202 && deletion.status !== 404) {
            cleanupSteps.push({
              action: 'delete-session',
              target: createdSessionId,
              status: 'failed',
              detail: `DELETE returned HTTP ${deletion.status}${
                deletion.problemCode === null ? '' : ` code=${deletion.problemCode}`
              }`,
            });
            updateCheck(
              results,
              'poc3.tombstone-cleanup',
              'fail',
              `DELETE /v1/sessions/${createdSessionId} -> HTTP ${deletion.status}`,
            );
          } else if (deletion.status === 404) {
            cleanupSteps.push({
              action: 'delete-session',
              target: createdSessionId,
              status: 'completed',
              detail: 'DELETE returned HTTP 404; tombstone already gone',
            });
            const resource = resources.find((item) => item.id === createdSessionId);
            if (resource !== undefined) {
              resources[resources.indexOf(resource)] = { ...resource, deleted: true };
            }
            updateCheck(
              results,
              'poc3.tombstone-cleanup',
              'pass',
              `session=${createdSessionId} already absent (HTTP 404) after DELETE`,
            );
          } else {
            cleanupSteps.push({
              action: 'delete-session',
              target: createdSessionId,
              status: 'completed',
              detail: 'DELETE accepted with HTTP 202; waiting for deleting tombstone',
            });
            const poll = await pollSessionDeletion(client, createdSessionId, options.cleanupWaitMs);
            const resource = resources.find((item) => item.id === createdSessionId);
            if (poll.outcome === 'gone') {
              cleanupSteps.push({
                action: 'poll-tombstone',
                target: createdSessionId,
                status: 'completed',
                detail: `GET returned HTTP 404 within ${options.cleanupWaitMs}ms`,
              });
              if (resource !== undefined) {
                resources[resources.indexOf(resource)] = { ...resource, deleted: true };
              }
              updateCheck(
                results,
                'poc3.tombstone-cleanup',
                'pass',
                `session=${createdSessionId} tombstone removed (HTTP 404) within ${options.cleanupWaitMs}ms`,
              );
            } else if (poll.outcome === 'tombstone') {
              cleanupSteps.push({
                action: 'poll-tombstone',
                target: createdSessionId,
                status: 'completed',
                detail:
                  'GET returned HTTP 200 phase=deleting; tombstone retained by design ' +
                  '(Reaper GC after REAPER_TOMBSTONE_RETENTION_MS, default 30 days)',
              });
              if (resource !== undefined) {
                resources[resources.indexOf(resource)] = {
                  ...resource,
                  note: 'tombstone retained (phase=deleting); physical GC after REAPER_TOMBSTONE_RETENTION_MS',
                };
              }
              updateCheck(
                results,
                'poc3.tombstone-cleanup',
                'pass',
                `session=${createdSessionId} is a deleting tombstone (HTTP 200 phase=deleting); ` +
                  'physical removal is deferred to the Reaper retention window',
              );
            } else {
              cleanupSteps.push({
                action: 'poll-tombstone',
                target: createdSessionId,
                status: 'failed',
                detail: `unexpected deletion state within ${options.cleanupWaitMs}ms (last HTTP ${
                  poll.lastStatus ?? 'none'
                }${poll.lastPhase === null ? '' : ` phase=${poll.lastPhase}`})`,
              });
              updateCheck(
                results,
                'poc3.tombstone-cleanup',
                'fail',
                `session=${createdSessionId} did not enter deleting tombstone after ${options.cleanupWaitMs}ms (last HTTP ${
                  poll.lastStatus ?? 'none'
                }${poll.lastPhase === null ? '' : ` phase=${poll.lastPhase}`})`,
              );
            }
          }
        } catch (error) {
          cleanupSteps.push({
            action: 'delete-session',
            target: createdSessionId,
            status: 'failed',
            detail: `DELETE/poll failed (${errorName(error)})`,
          });
          updateCheck(
            results,
            'poc3.tombstone-cleanup',
            'fail',
            `delete cleanup failed for session=${createdSessionId} (${errorName(error)})`,
          );
        }
      }
    } else if (createAttempted && createOutcomeUnknown) {
      cleanupSteps.push({
        action: 'reconcile-test-session',
        target: 'unknown',
        status: 'failed',
        detail:
          'Session creation outcome is unknown; list GET /v1/sessions and delete any verify-poc test Session manually',
      });
      manualRequired.push(
        'GET /v1/sessions?limit=200 and DELETE any leftover verify-poc test Session',
      );
    } else if (options.sessionId !== null && abortTargetTurnId !== null && sessionId !== null) {
      try {
        const abort = await client.requestJson(`/v1/sessions/${sessionId}/abort`, {
          method: 'POST',
          body: JSON.stringify({ turnId: abortTargetTurnId }),
        });
        cleanupSteps.push({
          action: 'abort-turn',
          target: abortTargetTurnId,
          status: abort.status === 200 || abort.status === 202 ? 'completed' : 'failed',
          detail: `POST abort on user-provided session returned HTTP ${abort.status}${
            abort.problemCode === null ? '' : ` code=${abort.problemCode}`
          }; Session was not deleted`,
        });
      } catch (error) {
        cleanupSteps.push({
          action: 'abort-turn',
          target: abortTargetTurnId,
          status: 'failed',
          detail: `POST abort on user-provided session failed (${errorName(error)})`,
        });
      }
    }
  }

  const failedSteps = cleanupSteps.filter((step) => step.status === 'failed').length;
  const attempted = cleanupSteps.some((step) => step.status !== 'skipped');
  return {
    attempted,
    completed: failedSteps === 0 && manualRequired.length === 0,
    skippedByFlag,
    steps: cleanupSteps,
    resources,
    manualRequired,
  };
}

interface ReportOptions {
  readonly baseUrl: string | null;
  readonly baseUrlSource: 'cli' | 'env' | null;
  readonly apiKeyConfigured: boolean;
  readonly apiKeySource: 'cli' | 'env' | null;
  readonly region: string;
  readonly sessionId: string | null;
  readonly createTestSession: boolean;
  readonly runTurn: boolean;
  readonly keepResources: boolean;
  readonly requireCredentials: boolean;
  readonly allowRemote: boolean;
  readonly waitMs: number;
  readonly cleanupWaitMs: number;
  readonly measurementsProvided: boolean;
}

interface Summary {
  readonly total: number;
  readonly pass: number;
  readonly fail: number;
  readonly skipped: number;
  readonly manual: number;
}

interface VerifyReport {
  readonly schemaVersion: number;
  readonly tool: { readonly name: 'verify-poc'; readonly version: string };
  readonly generatedAt: string;
  readonly mode: ExecutionMode;
  readonly stages: readonly Stage[];
  readonly options: ReportOptions;
  readonly warnings: readonly string[];
  readonly preflight: PreflightReport;
  readonly summary: Summary;
  readonly checks: readonly CheckResult[];
  readonly measurements: MeasurementsReport;
  readonly cleanup: CleanupReport;
}

const EMPTY_CLEANUP: CleanupReport = {
  attempted: false,
  completed: true,
  skippedByFlag: false,
  steps: [],
  resources: [],
  manualRequired: [],
};

function buildWarnings(options: CliOptions, cleanup: CleanupReport): string[] {
  const warnings = [
    'Never run live checks against production. --execute is restricted to loopback URLs unless --allow-remote is explicitly passed.',
    'Cost warning: Sandboxes are billed while allocated (including idle time), Drives and Snapshots can remain billable after Sandbox deletion, and OpenCode Go has 5-hour/week/month usage limits. Use a dedicated non-production test project and verify cleanup and billing afterward.',
  ];
  if (options.mode === 'dry-run') {
    warnings.push('Dry-run mode: no network requests were made; live checks are skipped.');
  }
  if (
    options.mode === 'execute' &&
    options.allowRemote &&
    options.baseUrl !== null &&
    !isLoopbackUrl(options.baseUrl)
  ) {
    warnings.push(
      'Remote --allow-remote base URL in use; confirm it is an isolated test deployment.',
    );
  }
  if (options.keepResources) {
    warnings.push(
      '--keep-resources was specified: CLI-created resources are not deleted automatically.',
    );
  }
  if (options.runTurn && options.sessionId === null && !options.createTestSession) {
    warnings.push('--run-turn has no target Session: pass --session-id or --create-test-session.');
  }
  if (options.repositoryUrl !== null && !options.createTestSession) {
    warnings.push(
      '--repository-url is only used for a Session created by --create-test-session; it is ignored otherwise.',
    );
  }
  for (const item of cleanup.manualRequired) {
    warnings.push(`Manual cleanup required: ${item}`);
  }
  for (const step of cleanup.steps) {
    if (step.status === 'failed') {
      warnings.push(`Cleanup step failed: ${step.action} ${step.target} (${step.detail})`);
    }
  }
  return warnings;
}

function buildReport(
  options: CliOptions,
  preflight: PreflightReport,
  results: Map<string, CheckResult>,
  measurements: MeasurementsReport,
  cleanup: CleanupReport,
): VerifyReport {
  const checks = [...results.values()];
  const summary: Summary = {
    total: checks.length,
    pass: checks.filter((check) => check.status === 'pass').length,
    fail: checks.filter((check) => check.status === 'fail').length,
    skipped: checks.filter((check) => check.status === 'skipped').length,
    manual: checks.filter((check) => check.status === 'manual').length,
  };
  return {
    schemaVersion: REPORT_SCHEMA_VERSION,
    tool: { name: 'verify-poc', version: VERIFY_POC_VERSION },
    generatedAt: new Date().toISOString(),
    mode: options.mode,
    stages: options.stages,
    options: {
      baseUrl: options.baseUrl,
      baseUrlSource: options.baseUrlSource,
      apiKeyConfigured: options.apiKey !== null,
      apiKeySource: options.apiKeySource,
      region: options.region,
      sessionId: options.sessionId,
      createTestSession: options.createTestSession,
      runTurn: options.runTurn,
      keepResources: options.keepResources,
      requireCredentials: options.requireCredentials,
      allowRemote: options.allowRemote,
      waitMs: options.waitMs,
      cleanupWaitMs: options.cleanupWaitMs,
      measurementsProvided: options.measurementsPath !== null,
    },
    warnings: buildWarnings(options, cleanup),
    preflight,
    summary,
    checks,
    measurements,
    cleanup,
  };
}

function formatStatsLine(metric: LatencyMetric, stats: LatencyStats | null): string {
  if (stats === null) return `${metric}: no samples`;
  return `${metric}: n=${stats.count} min=${stats.min} p50=${stats.p50} p95=${stats.p95} max=${stats.max}`;
}

function formatHumanReport(report: VerifyReport, outPath: string | null): string {
  const lines: string[] = [];
  lines.push(`verify-poc ${report.tool.version}`);
  lines.push(
    `mode: ${report.mode}${report.mode === 'dry-run' ? ' (no network requests)' : ''}; stages: ${report.stages.join(', ')}`,
  );
  const missing = report.preflight.missingRequired;
  const invalid = report.preflight.invalid;
  lines.push(
    `preflight: ${report.preflight.ok ? 'OK' : 'FAILED'}; missing required: ${
      missing.length > 0 ? missing.join(', ') : 'none'
    }; invalid: ${
      invalid.length > 0
        ? invalid.map((item) => `${item.name} (${item.reason})`).join(', ')
        : 'none'
    }`,
  );
  lines.push(
    `summary: total=${report.summary.total} pass=${report.summary.pass} fail=${report.summary.fail} skipped=${report.summary.skipped} manual=${report.summary.manual}`,
  );
  lines.push('checks:');
  for (const check of report.checks) {
    lines.push(`  [${check.status.toUpperCase()}] ${check.id}: ${check.detail}`);
  }
  const measurements = report.measurements;
  lines.push(
    `measurements: sources file=${measurements.sources.file} live=${measurements.sources.live}`,
  );
  for (const metric of LATENCY_METRICS) {
    lines.push(`  ${formatStatsLine(metric, measurements.stats[metric])}`);
  }
  const cost = measurements.costEstimate;
  lines.push(
    `  cost: ${
      cost.complete
        ? `complete sumKnownCostUsd=${cost.sumKnownCostUsd ?? 0} USD`
        : `incomplete; missing=${cost.missingCostServices.join(',')}; sumKnownCostUsd=${
            cost.sumKnownCostUsd === null ? 'not_measured' : `${cost.sumKnownCostUsd} USD`
          }`
    }`,
  );
  lines.push(
    `  mvpRecommendations: status=${measurements.mvpRecommendations.status}${
      measurements.mvpRecommendations.missingMetrics.length > 0
        ? ` missing=${measurements.mvpRecommendations.missingMetrics.join(',')}`
        : ''
    }`,
  );
  lines.push(
    `cleanup: attempted=${report.cleanup.attempted} completed=${report.cleanup.completed} skippedByFlag=${report.cleanup.skippedByFlag} steps=${report.cleanup.steps.length}`,
  );
  for (const step of report.cleanup.steps) {
    lines.push(`  ${step.status.toUpperCase()} ${step.action} ${step.target}: ${step.detail}`);
  }
  for (const item of report.cleanup.manualRequired) {
    lines.push(`  MANUAL REQUIRED: ${item}`);
  }
  lines.push('warnings:');
  for (const warning of report.warnings) lines.push(`  - ${warning}`);
  if (outPath !== null) lines.push(`report written: ${outPath}`);
  lines.push('');
  return lines.join('\n');
}

interface SelfTestResult {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
}

function runSelfTests(): SelfTestResult[] {
  const tests: SelfTestResult[] = [];
  const assert = (condition: unknown, message: string): void => {
    if (!condition) throw new Error(message);
  };
  const add = (name: string, fn: () => string): void => {
    try {
      tests.push({ name, ok: true, detail: fn() });
    } catch (error) {
      tests.push({
        name,
        ok: false,
        detail: error instanceof Error ? error.message : 'unknown self-test failure',
      });
    }
  };

  add('latency-stats', () => {
    const stats = computeLatencyStats([10, 20, 30, 40, 50, 60, 70, 80, 90, 100]);
    if (stats === null) throw new Error('expected stats for non-empty samples');
    assert(stats.count === 10, 'count mismatch');
    assert(stats.min === 10, 'min mismatch');
    assert(stats.p50 === 50, `p50 expected 50 got ${stats.p50}`);
    assert(stats.p95 === 100, `p95 expected 100 got ${stats.p95}`);
    assert(stats.max === 100, 'max mismatch');
    assert(stats.mean === 55, 'mean mismatch');
    const twenty = computeLatencyStats(Array.from({ length: 20 }, (_, index) => index + 1));
    assert(twenty?.p50 === 10, `nearest-rank p50 expected 10 got ${twenty?.p50}`);
    assert(twenty?.p95 === 19, `nearest-rank p95 expected 19 got ${twenty?.p95}`);
    assert(computeLatencyStats([]) === null, 'empty samples must return null');
    let rejected = false;
    try {
      computeLatencyStats([1, -1]);
    } catch {
      rejected = true;
    }
    assert(rejected, 'negative samples must be rejected');
    return 'p50/p95/max and nearest-rank boundaries verified';
  });

  add('secret-sanitization', () => {
    const exactSecret = 's3cr3t-demo-value';
    const apiKey = `co_${'ab'.repeat(4)}_${'a'.repeat(32)}`;
    const ghp = `ghp_${'b'.repeat(36)}`;
    const githubPat = `github_pat_${'c'.repeat(24)}`;
    const sk = `sk-${'d'.repeat(24)}`;
    const databaseUrl = 'postgres://user:pass@example.test/db';
    const input = [
      `Authorization: Bearer demo.token.value`,
      `exact=${exactSecret}`,
      `api=${apiKey}`,
      `ghp=${ghp}`,
      `pat=${githubPat}`,
      `sk=${sk}`,
      `db=${databaseUrl}`,
      'keep ses_ABC123 untouched',
    ].join(' ');
    const output = sanitizeText(input, [exactSecret]);
    for (const forbidden of [
      exactSecret,
      apiKey,
      ghp,
      githubPat,
      sk,
      databaseUrl,
      'demo.token.value',
    ]) {
      assert(
        !output.includes(forbidden),
        `sanitized output still contains a secret: ${forbidden.slice(0, 4)}`,
      );
    }
    assert(output.includes('ses_ABC123'), 'non-secret session id must be preserved');
    const deep = JSON.stringify(deepSanitize({ note: input, list: [exactSecret] }, [exactSecret]));
    assert(!deep.includes(exactSecret), 'deep sanitization leaked an exact secret');
    return 'exact secrets, API keys, GitHub/SK tokens, JWTs, and DB URLs are redacted';
  });

  add('sse-parser', () => {
    const parser = new SseParser();
    const partOne =
      'id: 0\nevent: turn.accepted\ndata: {"turnId":"trn_1"}\n\n: keep-alive\n\nid: 1\nevent: ';
    const partTwo =
      'opencode.event\ndata: {"type":"x"}\n\nevent: stream.continue\ndata: {"afterSeq":1}\n\n';
    const events = [...parser.feed(partOne), ...parser.feed(partTwo)];
    assert(events.length === 3, `expected 3 events got ${events.length}`);
    assert(events[0]?.id === '0' && events[0]?.event === 'turn.accepted', 'first event mismatch');
    assert(
      isRecord(events[0]?.data) && events[0].data.turnId === 'trn_1',
      'first event JSON mismatch',
    );
    assert(events[1]?.id === '1' && events[1]?.event === 'opencode.event', 'second event mismatch');
    assert(
      events[2]?.id === null && events[2]?.event === 'stream.continue',
      'stream.continue mismatch',
    );
    const continueEvent = events[2];
    assert(
      continueEvent !== undefined &&
        continueEvent.data !== null &&
        eventSeq(continueEvent) === null,
      'stream.continue must not carry a seq',
    );
    assert(parser.finish().length === 0, 'parser should have no trailing partial event');
    return 'split chunks, comments, ids, data JSON, and stream.continue parsed';
  });

  add('sequence-analysis', () => {
    const clean = analyzeSequence([0, 1, 2, 3]);
    assert(
      clean.contiguousFromZero && clean.duplicates.length === 0 && clean.missing.length === 0,
      'clean sequence failed',
    );
    const broken = analyzeSequence([0, 1, 1, 3]);
    assert(
      broken.duplicates.length === 1 && broken.duplicates[0] === 1,
      'duplicate detection failed',
    );
    assert(broken.missing.length === 1 && broken.missing[0] === 2, 'gap detection failed');
    assert(!broken.contiguousFromZero, 'broken sequence must not be contiguous');
    assert(!analyzeSequence([1, 2]).contiguousFromZero, 'sequence not starting at 0 must fail');
    return 'duplicate, gap, and zero-origin detection verified';
  });

  add('provider-error-classification', () => {
    assert(classifyProviderError(401, '') === 'authentication', '401 classification failed');
    assert(
      classifyProviderError(429, '{"error":"usage limit reached"}') === 'usage_limit',
      'usage limit classification failed',
    );
    assert(
      classifyProviderError(400, 'unknown model: foo') === 'model_unavailable',
      'model classification failed',
    );
    assert(classifyProviderError(503, '') === 'transient', 'transient classification failed');
    assert(classifyProviderError(400, 'bad request') === 'other', 'other classification failed');
    return 'usage_limit, authentication, model, transient, and other are distinct';
  });

  add('mvp-recommendations', () => {
    const stats = {} as StatsMap;
    for (const metric of LATENCY_METRICS) stats[metric] = computeLatencyStats([100, 200]);
    const complete = buildMvpRecommendations(stats);
    assert(complete.status === 'provisional', `expected provisional got ${complete.status}`);
    assert(
      complete.slos.coldStartP95Ms === 300,
      `SLO formula expected 300 got ${complete.slos.coldStartP95Ms}`,
    );
    assert(complete.idleTimeoutMs.proposed === 600_000, 'idle timeout recommendation mismatch');
    stats.coldStartMs = null;
    const partial = buildMvpRecommendations(stats);
    assert(
      partial.status === 'not_computed',
      'missing metrics must not produce provisional status',
    );
    assert(partial.missingMetrics.includes('coldStartMs'), 'missing metric must be listed');
    return 'provisional SLO formula and incomplete-measurement gating verified';
  });

  add('measurements-parser-and-stages', () => {
    const parsed = parseMeasurementsJson(
      JSON.stringify({
        schemaVersion: 1,
        samples: { coldStartMs: [1, 2, 3] },
        resources: { drive: { usage: { gib: 1 }, costUsd: 0.5 } },
      }),
    );
    assert(parsed.samples.coldStartMs?.length === 3, 'samples parse failed');
    assert(parsed.resources.drive?.costUsd === 0.5, 'resource parse failed');
    let rejected = false;
    try {
      parseMeasurementsJson('{"samples":{"coldStartMs":[-1]}}');
    } catch {
      rejected = true;
    }
    assert(rejected, 'negative measurement samples must be rejected');
    assert(parseStages('all').join(',') === 'poc1,poc2,poc3,poc4', 'stage all mismatch');
    assert(parseStages('poc3,poc1').join(',') === 'poc1,poc3', 'stage selection order mismatch');
    let badStage = false;
    try {
      parseStages('poc9');
    } catch {
      badStage = true;
    }
    assert(badStage, 'unknown stage must be rejected');
    return 'measurements validation and stage selection verified';
  });

  return tests;
}

const MEASUREMENT_CHECK_IDS = [
  'poc4.latency-stats',
  'poc4.resource-usage',
  'poc4.cost-estimate',
  'poc4.mvp-recommendations',
] as const;

function refreshMeasurementChecks(
  results: Map<string, CheckResult>,
  measurements: MeasurementsReport,
): void {
  for (const id of MEASUREMENT_CHECK_IDS) {
    if (!results.has(id)) continue;
    const evaluated = evaluateMeasurementCheck(id, measurements);
    updateCheck(results, id, evaluated.status, evaluated.detail);
  }
}

export async function runCli(
  argv: readonly string[],
  env: Env,
  stdout: (text: string) => void,
  stderr: (text: string) => void,
): Promise<number> {
  let options: CliOptions;
  try {
    options = parseOptions(argv, env);
  } catch (error) {
    const secrets = collectSecretValues(env);
    if (isUsageError(error)) {
      printUsage(stderr);
      stderr(sanitizeText(`${error.message}\n`, secrets));
      return EXIT_CODES.usage;
    }
    const message = isConfigError(error)
      ? error.message
      : `argument parsing failed (${errorName(error)})`;
    stderr(sanitizeText(`verify-poc: ${message}\n`, secrets));
    return EXIT_CODES.failed;
  }
  if (options.help) {
    printUsage(stdout);
    return EXIT_CODES.ok;
  }
  const secrets = collectSecretValues(env, options.apiKey);

  if (options.selfTest) {
    const tests = runSelfTests();
    const ok = tests.every((test) => test.ok);
    if (options.json) {
      stdout(sanitizeText(`${JSON.stringify({ ok, tests }, null, 2)}\n`, secrets));
    } else {
      const lines = [
        `self-test: ${tests.filter((test) => test.ok).length}/${tests.length} passed`,
        ...tests.map((test) => `  [${test.ok ? 'PASS' : 'FAIL'}] ${test.name}: ${test.detail}`),
        '',
      ];
      stdout(sanitizeText(lines.join('\n'), secrets));
    }
    return ok ? EXIT_CODES.ok : EXIT_CODES.failed;
  }

  let fileInput: MeasurementsInput | null = null;
  if (options.measurementsPath !== null) {
    try {
      const raw = await readFile(resolve(options.measurementsPath), 'utf8');
      fileInput = parseMeasurementsJson(raw);
    } catch (error) {
      const message = isConfigError(error)
        ? error.message
        : `Measurements file could not be read (${errorName(error)})`;
      stderr(sanitizeText(`verify-poc: ${message}\n`, secrets));
      return EXIT_CODES.failed;
    }
  }

  const preflight = computePreflight(options, env);
  const liveSamples: Partial<Record<LatencyMetric, number[]>> = {};
  const initialMeasurements = buildMeasurementsReport(fileInput, liveSamples);
  const results = buildBaseChecks(options, preflight, initialMeasurements);
  let cleanup: CleanupReport = EMPTY_CLEANUP;
  if (options.mode === 'execute' && preflight.ok) {
    cleanup = await runLiveChecks(options, preflight, results, liveSamples);
  }
  const finalMeasurements = buildMeasurementsReport(fileInput, liveSamples);
  refreshMeasurementChecks(results, finalMeasurements);
  const report = buildReport(options, preflight, results, finalMeasurements, cleanup);

  const serializedReport = `${sanitizeText(
    JSON.stringify(deepSanitize(report, secrets), null, 2),
    secrets,
  )}\n`;

  if (options.json) {
    stdout(serializedReport);
  } else {
    stdout(sanitizeText(formatHumanReport(report, options.outPath), secrets));
  }
  if (options.outPath !== null) {
    try {
      await writeFile(resolve(options.outPath), serializedReport, 'utf8');
    } catch (error) {
      stderr(
        sanitizeText(`verify-poc: failed to write --out report (${errorName(error)})\n`, secrets),
      );
      return EXIT_CODES.failed;
    }
  }

  const checksFailed = [...results.values()].some((check) => check.status === 'fail');
  const cleanupFailed = cleanup.steps.some((step) => step.status === 'failed');
  if (checksFailed || cleanupFailed || preflight.invalid.length > 0) return EXIT_CODES.failed;
  if (preflight.missingRequired.length > 0) return EXIT_CODES.credentialsRequired;
  if (!preflight.ok) return EXIT_CODES.failed;
  return EXIT_CODES.ok;
}

async function main(): Promise<void> {
  const code = await runCli(
    process.argv.slice(2),
    process.env as Env,
    (text) => {
      process.stdout.write(text);
    },
    (text) => {
      process.stderr.write(text);
    },
  );
  process.exitCode = code;
}

if (process.argv[1] !== undefined) {
  const entryUrl = pathToFileURL(resolve(process.argv[1])).href;
  if (entryUrl === import.meta.url) {
    main().catch((error: unknown) => {
      const secrets = collectSecretValues(process.env as Env);
      process.stderr.write(
        sanitizeText(`verify-poc failed: ${safeErrorMessage(error)}\n`, secrets),
      );
      process.exitCode = EXIT_CODES.failed;
    });
  }
}
