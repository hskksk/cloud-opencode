import { spawn } from 'node:child_process';
import { GH_TOKEN_PLACEHOLDER } from '@cloud-opencode/contracts';
import {
  FIXED_OPENCODE_VERSION,
  OpenCodeAdapterError,
  isOpenCodeAdapterError,
  createOpenCodeServeSpec,
  type OpenCodeV2Adapter,
} from '@cloud-opencode/opencode-adapter';
import { delay } from '../util/async.js';

export interface SpawnedChildProcess {
  readonly pid: number | undefined;
  onExit(listener: (code: number | null, signal: NodeJS.Signals | null) => void): void;
  onError(listener: (error: Error) => void): void;
  kill(signal?: NodeJS.Signals | number): boolean;
}

export interface ProcessSpawner {
  spawn(
    command: string,
    args: readonly string[],
    options: { cwd: string; env: Record<string, string> },
  ): SpawnedChildProcess;
}

export const nodeProcessSpawner: ProcessSpawner = {
  spawn(command, args, options) {
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    return {
      pid: child.pid,
      onExit(listener) {
        child.once('exit', (code, signal) => listener(code, signal));
      },
      onError(listener) {
        child.once('error', listener);
      },
      kill(signal) {
        return child.kill(signal);
      },
    };
  },
};

const FORBIDDEN_CHILD_ENV_KEYS = [
  'RUNTIME_TOKEN',
  'CONTROL_PLANE_URL',
  'GITHUB_TOKEN',
  'GITHUB_ALLOWED_REPOSITORIES',
  'OPENCODE_GO_API_KEY',
  'DATABASE_URL',
  'DIRECT_DATABASE_URL',
  'SUPABASE_URL',
  'SUPABASE_SECRET_KEY',
  'RUNTIME_TOKEN_SECRET',
  'API_KEY_PEPPER',
] as const;

export function buildOpenCodeChildEnv(
  opencodeEnv: Record<string, string>,
  password: string,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(opencodeEnv)) {
    if (key === 'GH_TOKEN' && value !== GH_TOKEN_PLACEHOLDER) continue;
    if ((FORBIDDEN_CHILD_ENV_KEYS as readonly string[]).includes(key)) {
      continue;
    }
    env[key] = value;
  }
  env.OPENCODE_PASSWORD = password;
  return env;
}

export interface OpenCodeStopResult {
  readonly processExited: boolean;
  readonly forced: boolean;
}

export interface OpenCodeProcessController {
  start(): void;
  stop(): Promise<OpenCodeStopResult>;
  isRunning(): boolean;
  getPid(): number | undefined;
  setUnexpectedExitListener(listener: (info: { reason: string }) => void): void;
}

export interface OpenCodeProcessOptions {
  readonly password: string;
  readonly port: number;
  readonly hostname?: string;
  readonly cwd: string;
  /** Non-secret environment for the serve child: HOME, XDG_*, OPENCODE_DB, PATH. */
  readonly opencodeEnv: Record<string, string>;
  readonly spawner?: ProcessSpawner;
  readonly killTimeoutMs?: number;
  readonly onUnexpectedExit?: (info: { reason: string }) => void;
}

/**
 * Owns the foreground `opencode serve` child process. The process is bound to loopback and
 * receives only the per-process password and non-secret Drive/XDG env.
 */
export class OpenCodeProcessManager implements OpenCodeProcessController {
  private readonly options: OpenCodeProcessOptions;
  private readonly spawner: ProcessSpawner;
  private child: SpawnedChildProcess | null = null;
  private stopping = false;
  private confirmedExit = true;
  private forcedExit = false;
  private stopPromise: Promise<OpenCodeStopResult> | null = null;
  private exitReported = false;
  private exitWaiters: Array<() => void> = [];
  private unexpectedExitListener: ((info: { reason: string }) => void) | null = null;

  constructor(options: OpenCodeProcessOptions) {
    this.options = options;
    this.spawner = options.spawner ?? nodeProcessSpawner;
    this.unexpectedExitListener = options.onUnexpectedExit ?? null;
  }

  setUnexpectedExitListener(listener: (info: { reason: string }) => void): void {
    this.unexpectedExitListener = listener;
  }

  start(): void {
    if (this.child !== null) {
      return;
    }
    const spec = createOpenCodeServeSpec({
      password: this.options.password,
      ...(this.options.hostname === undefined ? {} : { hostname: this.options.hostname }),
      port: this.options.port,
    });
    const childEnv = buildOpenCodeChildEnv(this.options.opencodeEnv, spec.env.OPENCODE_PASSWORD);
    this.stopping = false;
    this.confirmedExit = false;
    this.forcedExit = false;
    this.stopPromise = null;
    this.exitReported = false;
    const child = this.spawner.spawn(spec.command, spec.args, {
      cwd: this.options.cwd,
      env: childEnv,
    });
    this.child = child;
    child.onError((error) => {
      this.handleExit('error', error);
    });
    child.onExit((code, signal) => {
      this.handleExit(code, signal);
    });
  }

  private handleExit(
    codeOrReason: number | null | 'error',
    signalOrError: NodeJS.Signals | null | Error,
  ): void {
    const wasChild = this.child !== null;
    this.child = null;
    this.confirmedExit = codeOrReason !== 'error';
    this.forcedExit ||= signalOrError === 'SIGKILL';
    for (const resolve of this.exitWaiters.splice(0)) {
      resolve();
    }
    if (!wasChild) {
      return;
    }
    if (this.stopping || this.exitReported) {
      return;
    }
    this.exitReported = true;
    const reason =
      codeOrReason === 'error'
        ? `opencode_process_error:${signalOrError instanceof Error ? signalOrError.name : 'unknown'}`
        : `opencode_process_exited:${String(codeOrReason ?? 'null')}:${String(signalOrError ?? 'null')}`;
    this.unexpectedExitListener?.({ reason });
  }

  isRunning(): boolean {
    return this.child !== null;
  }

  getPid(): number | undefined {
    return this.child?.pid;
  }

  stop(): Promise<OpenCodeStopResult> {
    this.stopPromise ??= this.stopChild();
    return this.stopPromise;
  }

  private async stopChild(): Promise<OpenCodeStopResult> {
    const child = this.child;
    if (child === null) return { processExited: this.confirmedExit, forced: this.forcedExit };
    this.stopping = true;
    const timeoutMs = this.options.killTimeoutMs ?? 5_000;
    try {
      child.kill('SIGTERM');
      if (!(await this.waitForExit(timeoutMs))) {
        this.forcedExit = true;
        child.kill('SIGKILL');
        await this.waitForExit(timeoutMs);
      }
      return { processExited: this.confirmedExit, forced: this.forcedExit };
    } finally {
      this.stopping = false;
    }
  }

  private async waitForExit(timeoutMs: number): Promise<boolean> {
    if (this.child === null) {
      return true;
    }
    let timedOut = false;
    const exitPromise = new Promise<void>((resolve) => {
      this.exitWaiters.push(resolve);
    });
    await Promise.race([
      exitPromise,
      delay(timeoutMs).then(() => {
        timedOut = true;
      }),
    ]);
    return !timedOut && this.child === null;
  }
}

export interface WaitForOpencodeReadyOptions {
  timeoutMs: number;
  pollIntervalMs: number;
  isProcessRunning?: () => boolean;
}

/**
 * Polls GET /api/info until the pinned OpenCode server responds successfully.
 * Version mismatch and auth errors are treated as fatal rather than transient.
 */
export async function waitForOpencodeReady(
  adapter: Pick<OpenCodeV2Adapter, 'getServerInfo'>,
  options: WaitForOpencodeReadyOptions,
): Promise<{ version: string }> {
  const startedAt = Date.now();
  for (;;) {
    try {
      const info = await adapter.getServerInfo();
      return { version: info.version };
    } catch (error) {
      const mapped = isOpenCodeAdapterError(error) ? error : null;
      if (
        mapped !== null &&
        (mapped.code === 'OPENCODE_VERSION_MISMATCH' ||
          mapped.code === 'OPENCODE_UNAUTHORIZED' ||
          mapped.code === 'OPENCODE_INVALID_CONFIG')
      ) {
        throw error;
      }
      if (options.isProcessRunning !== undefined && !options.isProcessRunning()) {
        throw new OpenCodeAdapterError(
          'OPENCODE_TRANSPORT_ERROR',
          'opencode serve process exited before readiness',
          { cause: error, retryable: true },
        );
      }
      if (Date.now() - startedAt >= options.timeoutMs) {
        throw new OpenCodeAdapterError(
          'OPENCODE_TRANSPORT_ERROR',
          'opencode serve readiness timed out',
          { cause: error, retryable: true },
        );
      }
      await delay(options.pollIntervalMs);
    }
  }
}

export const PINNED_OPENCODE_VERSION = FIXED_OPENCODE_VERSION;
