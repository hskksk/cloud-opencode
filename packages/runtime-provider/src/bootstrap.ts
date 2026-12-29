import { randomBytes } from 'node:crypto';
import type { GitSource } from '@cloud-opencode/contracts';
import type { RuntimeClock } from './clock.js';
import { ProviderError } from './errors.js';
import type { RuntimeBootstrapConfig, RuntimeRef, VolumeKind } from './types.js';
import { RUNTIME_DRIVE_MOUNT_PATH } from './types.js';

export const DRIVE_META_SCHEMA_VERSION = 1 as const;
export const DRIVE_META_PATH = `${RUNTIME_DRIVE_MOUNT_PATH}/.runtime-agent/meta.json`;
export const DRIVE_WORKSPACE_PATH = `${RUNTIME_DRIVE_MOUNT_PATH}/workspace`;
export const DRIVE_RUNTIME_AGENT_DIR = `${RUNTIME_DRIVE_MOUNT_PATH}/.runtime-agent`;

// Vercel Drives are backed by a filesystem whose root contains lost+found.
// It is not application data and must not block initializing a fresh Drive.
export const DRIVE_SYSTEM_ENTRIES: ReadonlySet<string> = new Set(['lost+found']);

/** Directories required under /vol per docs/design/data-model.md §5.2. */
export const DRIVE_LAYOUT_DIRS = [
  `${RUNTIME_DRIVE_MOUNT_PATH}/home/.local/share/opencode`,
  `${RUNTIME_DRIVE_MOUNT_PATH}/home/.config/opencode`,
  `${RUNTIME_DRIVE_MOUNT_PATH}/home/.local/state/opencode`,
  `${RUNTIME_DRIVE_MOUNT_PATH}/home/.cache/opencode`,
  `${DRIVE_RUNTIME_AGENT_DIR}`,
  `${DRIVE_RUNTIME_AGENT_DIR}/turns`,
  `${DRIVE_RUNTIME_AGENT_DIR}/ack`,
  `${DRIVE_RUNTIME_AGENT_DIR}/tmp`,
] as const;

export const DEFAULT_RUNTIME_AGENT_COMMAND: { cmd: string; args: readonly string[] } = {
  cmd: 'runtime-agent',
  args: [],
};

export type DriveCloneState = 'cloning' | 'ready' | 'needs_attention';

export interface DriveMetaSource {
  type: 'git';
  url: string;
  ref?: string;
}

export interface DriveMeta {
  schemaVersion: typeof DRIVE_META_SCHEMA_VERSION;
  sessionId: string;
  opencodeSessionId: string | null;
  source: DriveMetaSource | null;
  cloneState: DriveCloneState;
  updatedAt?: string;
}

export interface BootstrapFileSystem {
  readdir(path: string): Promise<string[]>;
  /** Return file contents, or null when the file does not exist. */
  readFile(path: string): Promise<string | null>;
  mkdir(path: string): Promise<void>;
  writeFile(path: string, content: string): Promise<void>;
}

export interface BootstrapAgentStartParams {
  cmd: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
}

export interface BootstrapReadyParams {
  endpoint: string;
  port: number;
  runtimeToken: string;
  timeoutMs: number;
  pollIntervalMs: number;
  clock: RuntimeClock;
}

export interface BootstrapIO {
  files: BootstrapFileSystem;
  startAgent(params: BootstrapAgentStartParams): Promise<void>;
  waitForReady(params: BootstrapReadyParams): Promise<void>;
}

export interface BootstrapExecutionOptions {
  ref: RuntimeRef;
  bootstrap: RuntimeBootstrapConfig;
  source?: GitSource | null;
  expectedOpencodeSessionId?: string | null;
  clock: RuntimeClock;
  resolveEndpoint(): string | null;
}

export interface BootstrapOutcome {
  volumeKind: VolumeKind;
  meta: DriveMeta;
}

interface VolumeBootstrapOptions {
  ref: RuntimeRef;
  source?: GitSource | null;
  expectedOpencodeSessionId?: string | null;
  clock: RuntimeClock;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeSource(source: GitSource | null | undefined): DriveMetaSource | null {
  if (!source) return null;
  return source.ref === undefined
    ? { type: 'git', url: source.url }
    : { type: 'git', url: source.url, ref: source.ref };
}

function sourcesMatch(left: DriveMetaSource | null, right: DriveMetaSource | null): boolean {
  if (left === null || right === null) return true;
  return left.type === right.type && left.url === right.url && left.ref === right.ref;
}

export function serializeDriveMeta(meta: DriveMeta): string {
  return `${JSON.stringify(meta)}\n`;
}

export function parseDriveMeta(raw: string): DriveMeta {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    throw new ProviderError('VOLUME_META_INVALID', 'meta.json is not valid JSON', {
      cause: error,
    });
  }
  if (!isRecord(value)) {
    throw new ProviderError('VOLUME_META_INVALID', 'meta.json must be an object');
  }
  if (value.schemaVersion !== DRIVE_META_SCHEMA_VERSION) {
    throw new ProviderError(
      'VOLUME_META_UNSUPPORTED',
      `Unsupported meta.json schemaVersion: ${String(value.schemaVersion)}`,
    );
  }
  if (typeof value.sessionId !== 'string' || value.sessionId.length === 0) {
    throw new ProviderError('VOLUME_META_INVALID', 'meta.json sessionId is required');
  }
  if (value.opencodeSessionId !== null && typeof value.opencodeSessionId !== 'string') {
    throw new ProviderError(
      'VOLUME_META_INVALID',
      'meta.json opencodeSessionId must be a string or null',
    );
  }
  if (
    value.cloneState !== 'cloning' &&
    value.cloneState !== 'ready' &&
    value.cloneState !== 'needs_attention'
  ) {
    throw new ProviderError('VOLUME_META_INVALID', 'meta.json cloneState is invalid');
  }
  let source: DriveMetaSource | null = null;
  if (value.source !== null) {
    if (
      !isRecord(value.source) ||
      value.source.type !== 'git' ||
      typeof value.source.url !== 'string' ||
      (value.source.ref !== undefined && typeof value.source.ref !== 'string')
    ) {
      throw new ProviderError('VOLUME_META_INVALID', 'meta.json source is invalid');
    }
    source = {
      type: 'git',
      url: value.source.url,
      ...(value.source.ref === undefined ? {} : { ref: value.source.ref }),
    };
  }
  if (value.updatedAt !== undefined && typeof value.updatedAt !== 'string') {
    throw new ProviderError('VOLUME_META_INVALID', 'meta.json updatedAt must be a string');
  }
  return {
    schemaVersion: DRIVE_META_SCHEMA_VERSION,
    sessionId: value.sessionId,
    opencodeSessionId: value.opencodeSessionId,
    source,
    cloneState: value.cloneState,
    ...(value.updatedAt === undefined ? {} : { updatedAt: value.updatedAt }),
  };
}

function validateExistingMeta(meta: DriveMeta, options: VolumeBootstrapOptions): void {
  if (meta.sessionId !== options.ref.sessionId) {
    throw new ProviderError(
      'VOLUME_META_SESSION_MISMATCH',
      'meta.json belongs to a different session',
    );
  }
  const expectedOpencode = options.expectedOpencodeSessionId ?? null;
  if (
    expectedOpencode !== null &&
    meta.opencodeSessionId !== null &&
    meta.opencodeSessionId !== expectedOpencode
  ) {
    throw new ProviderError(
      'OPENCODE_SESSION_MISMATCH',
      'meta.json opencodeSessionId differs from the Control Plane value',
    );
  }
  const inputSource = normalizeSource(options.source);
  if (inputSource !== null && meta.source !== null && !sourcesMatch(inputSource, meta.source)) {
    throw new ProviderError('VOLUME_SOURCE_MISMATCH', 'meta.json repository source differs');
  }
  if (meta.cloneState === 'needs_attention') {
    throw new ProviderError('VOLUME_NEEDS_ATTENTION', 'Drive metadata requires manual attention');
  }
}

async function ensureDirectories(
  files: BootstrapFileSystem,
  paths: readonly string[],
): Promise<void> {
  for (const path of paths) {
    await files.mkdir(path);
  }
}

export async function inspectOrInitializeVolume(
  files: BootstrapFileSystem,
  options: VolumeBootstrapOptions,
): Promise<BootstrapOutcome> {
  const { ref, clock } = options;
  let entries: string[];
  try {
    entries = await files.readdir(RUNTIME_DRIVE_MOUNT_PATH);
  } catch (error) {
    throw new ProviderError('VOLUME_NOT_MOUNTED', 'Drive is not mounted at /vol', {
      cause: error,
    });
  }

  const rawMeta = await files.readFile(DRIVE_META_PATH);
  if (rawMeta !== null) {
    const meta = parseDriveMeta(rawMeta);
    validateExistingMeta(meta, options);
    const workspaceExists = entries.includes('workspace');
    if (workspaceExists && meta.cloneState !== 'ready') {
      throw new ProviderError(
        'VOLUME_NEEDS_ATTENTION',
        'workspace exists without a completed clone marker',
      );
    }
    const effectiveSource = meta.source ?? normalizeSource(options.source);
    await ensureDirectories(files, DRIVE_LAYOUT_DIRS);
    if (!workspaceExists && effectiveSource === null) {
      await files.mkdir(DRIVE_WORKSPACE_PATH);
    }
    return { volumeKind: 'recovery', meta };
  }

  // No meta.json: accept only a fresh Drive (ignoring filesystem system
  // entries such as lost+found), or a crash before meta.json was written that
  // left only an empty .runtime-agent directory.
  const dataEntries = entries.filter((entry) => !DRIVE_SYSTEM_ENTRIES.has(entry));
  const onlyRuntimeAgentDir =
    dataEntries.length === 0 || (dataEntries.length === 1 && dataEntries[0] === '.runtime-agent');
  if (!onlyRuntimeAgentDir) {
    throw new ProviderError(
      'VOLUME_NEEDS_ATTENTION',
      'Drive contains data without a valid meta.json; refusing to initialize',
    );
  }
  if (dataEntries.includes('.runtime-agent')) {
    const inner = await files.readdir(DRIVE_RUNTIME_AGENT_DIR);
    if (inner.length > 0) {
      throw new ProviderError(
        'VOLUME_NEEDS_ATTENTION',
        'Drive metadata is missing but .runtime-agent contains data',
      );
    }
  }

  const source = normalizeSource(options.source);
  const meta: DriveMeta = {
    schemaVersion: DRIVE_META_SCHEMA_VERSION,
    sessionId: ref.sessionId,
    opencodeSessionId: options.expectedOpencodeSessionId ?? null,
    source,
    cloneState: source === null ? 'ready' : 'cloning',
    updatedAt: clock.now().toISOString(),
  };
  await files.mkdir(DRIVE_RUNTIME_AGENT_DIR);
  await files.writeFile(DRIVE_META_PATH, serializeDriveMeta(meta));
  await ensureDirectories(files, DRIVE_LAYOUT_DIRS);
  if (source === null) {
    await files.mkdir(DRIVE_WORKSPACE_PATH);
  }
  return { volumeKind: 'fresh', meta };
}

export function assertValidBootstrapConfig(
  ref: RuntimeRef,
  bootstrap: RuntimeBootstrapConfig,
): void {
  if (!Number.isInteger(ref.agentPort) || ref.agentPort < 1 || ref.agentPort > 65535) {
    throw new ProviderError('INVALID_ARGUMENT', 'agentPort must be a valid TCP port');
  }
  if (!Number.isInteger(ref.generation) || ref.generation < 1) {
    throw new ProviderError('INVALID_ARGUMENT', 'generation must be a positive integer');
  }
  if (bootstrap.runtimeToken.trim().length === 0) {
    throw new ProviderError('INVALID_ARGUMENT', 'runtimeToken is required');
  }
  if (bootstrap.controlPlaneUrl.trim().length === 0) {
    throw new ProviderError('INVALID_ARGUMENT', 'controlPlaneUrl is required');
  }
  if (bootstrap.opencodeVersion.trim().length === 0) {
    throw new ProviderError('INVALID_ARGUMENT', 'opencodeVersion is required');
  }
  const opencodePort = bootstrap.opencodePort ?? 4096;
  if (!Number.isInteger(opencodePort) || opencodePort < 1 || opencodePort > 65535) {
    throw new ProviderError('INVALID_ARGUMENT', 'opencodePort must be a valid TCP port');
  }
  if (
    bootstrap.readinessTimeoutMs !== undefined &&
    (!Number.isFinite(bootstrap.readinessTimeoutMs) || bootstrap.readinessTimeoutMs < 0)
  ) {
    throw new ProviderError('INVALID_ARGUMENT', 'readinessTimeoutMs must be non-negative');
  }
  if (
    bootstrap.readinessPollIntervalMs !== undefined &&
    (!Number.isFinite(bootstrap.readinessPollIntervalMs) || bootstrap.readinessPollIntervalMs <= 0)
  ) {
    throw new ProviderError('INVALID_ARGUMENT', 'readinessPollIntervalMs must be positive');
  }
}

/**
 * Build the per-generation agent environment. Secrets (runtime token, loopback OpenCode
 * password) are passed only to the detached runCommand env, never to Sandbox.create env.
 */
export function buildRuntimeAgentEnv(options: {
  ref: RuntimeRef;
  bootstrap: RuntimeBootstrapConfig;
  opencodePassword: string;
}): Record<string, string> {
  const { bootstrap, ref } = options;
  const opencodePort = bootstrap.opencodePort ?? 4096;
  const env: Record<string, string> = {
    ...(bootstrap.extraEnv ?? {}),
    HOME: `${RUNTIME_DRIVE_MOUNT_PATH}/home`,
    XDG_DATA_HOME: `${RUNTIME_DRIVE_MOUNT_PATH}/home/.local/share`,
    XDG_CONFIG_HOME: `${RUNTIME_DRIVE_MOUNT_PATH}/home/.config`,
    XDG_STATE_HOME: `${RUNTIME_DRIVE_MOUNT_PATH}/home/.local/state`,
    XDG_CACHE_HOME: `${RUNTIME_DRIVE_MOUNT_PATH}/home/.cache`,
    OPENCODE_DB: `${RUNTIME_DRIVE_MOUNT_PATH}/home/.local/share/opencode/opencode.db`,
    RUNTIME_AGENT_PORT: String(ref.agentPort),
    OPENCODE_PORT: String(opencodePort),
    OPENCODE_VERSION: bootstrap.opencodeVersion,
    RUNTIME_SESSION_ID: ref.sessionId,
    RUNTIME_ID: ref.runtimeId,
    RUNTIME_GENERATION: String(ref.generation),
    RUNTIME_TOKEN: bootstrap.runtimeToken,
    CONTROL_PLANE_URL: bootstrap.controlPlaneUrl,
    OPENCODE_PASSWORD: options.opencodePassword,
  };
  if (bootstrap.scopedTurn) {
    const { turnId, deadlineAt, dbDirty, expectedCursor, recoveryTarget } = bootstrap.scopedTurn;
    env.RUNTIME_TURN_ID = turnId;
    env.TURN_DEADLINE_AT = deadlineAt;
    if (bootstrap.scopedTurn.opencodeSessionId) {
      env.RUNTIME_OPENCODE_SESSION_ID = bootstrap.scopedTurn.opencodeSessionId;
    }
    env.DB_DIRTY = dbDirty ? '1' : '0';
    if (expectedCursor !== undefined) env.EXPECTED_CURSOR_JSON = JSON.stringify(expectedCursor);
    if (recoveryTarget !== undefined) env.RECOVERY_TARGET_JSON = JSON.stringify(recoveryTarget);
  }
  if (bootstrap.model !== undefined) {
    env.OPENCODE_DEFAULT_MODEL = bootstrap.model;
  }
  if (bootstrap.allowedModels !== undefined) {
    env.OPENCODE_ALLOWED_MODELS = bootstrap.allowedModels.join(',');
  }
  return env;
}

export async function runRuntimeBootstrap(
  io: BootstrapIO,
  options: BootstrapExecutionOptions,
): Promise<BootstrapOutcome> {
  assertValidBootstrapConfig(options.ref, options.bootstrap);
  const outcome = await inspectOrInitializeVolume(io.files, {
    ref: options.ref,
    source: options.source,
    expectedOpencodeSessionId: options.expectedOpencodeSessionId,
    clock: options.clock,
  });

  const endpoint = options.resolveEndpoint();
  if (endpoint === null) {
    throw new ProviderError(
      'AGENT_ENDPOINT_UNAVAILABLE',
      `Sandbox has no public route for agent port ${options.ref.agentPort}`,
    );
  }

  const command = options.bootstrap.agentCommand ?? DEFAULT_RUNTIME_AGENT_COMMAND;
  const opencodePassword = randomBytes(32).toString('base64url');
  const env = buildRuntimeAgentEnv({
    ref: options.ref,
    bootstrap: options.bootstrap,
    opencodePassword,
  });
  try {
    await io.startAgent({
      cmd: command.cmd,
      args: [...(command.args ?? [])],
      cwd: options.bootstrap.agentCwd ?? RUNTIME_DRIVE_MOUNT_PATH,
      env,
    });
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    throw new ProviderError('AGENT_START_FAILED', 'Failed to start runtime-agent', {
      cause: error,
    });
  }

  if (options.bootstrap.scopedTurn) return outcome;

  try {
    await io.waitForReady({
      endpoint,
      port: options.ref.agentPort,
      runtimeToken: options.bootstrap.runtimeToken,
      timeoutMs: options.bootstrap.readinessTimeoutMs ?? 60_000,
      pollIntervalMs: options.bootstrap.readinessPollIntervalMs ?? 500,
      clock: options.clock,
    });
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    throw new ProviderError('RUNTIME_NOT_READY', 'Runtime did not become ready', {
      cause: error,
    });
  }

  return outcome;
}
