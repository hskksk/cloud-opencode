import { pathToFileURL } from 'node:url';
import { serve } from '@hono/node-server';
import { GH_TOKEN_PLACEHOLDER } from '@cloud-opencode/contracts';
import { OpenCodeV2Adapter } from '@cloud-opencode/opencode-adapter';
import { loadRuntimeAgentConfigFromEnv, type RuntimeAgentConfig } from './config.js';
import { ControlPlaneHttpClient } from './cp/client.js';
import { NodeDriveStore } from './drive.js';
import { opencodeDatabasePath } from './opencode/database.js';
import { OpenCodeProcessManager } from './opencode/process.js';
import { createDrivePaths, type DrivePaths } from './paths.js';
import { createInternalApp } from './routes/internal.js';
import { RuntimeAgentService } from './services/runtime-agent.js';

export function buildOpencodeServeEnv(
  config: RuntimeAgentConfig,
  paths: DrivePaths,
  baseEnv: NodeJS.ProcessEnv,
): Record<string, string> {
  return {
    PATH: `${paths.driveRoot}/home/.local/share/mise/shims:${baseEnv.PATH ?? '/usr/local/bin:/usr/bin:/bin'}`,
    HOME: `${paths.driveRoot}/home`,
    XDG_DATA_HOME: `${paths.driveRoot}/home/.local/share`,
    XDG_CONFIG_HOME: `${paths.driveRoot}/home/.config`,
    XDG_STATE_HOME: `${paths.driveRoot}/home/.local/state`,
    XDG_CACHE_HOME: `${paths.driveRoot}/home/.cache`,
    MISE_DATA_DIR: `${paths.driveRoot}/home/.local/share/mise`,
    OPENCODE_DB: opencodeDatabasePath(paths.driveRoot),
    ...(baseEnv.LANG === undefined ? {} : { LANG: baseEnv.LANG }),
    ...(baseEnv.TMPDIR === undefined ? {} : { TMPDIR: baseEnv.TMPDIR }),
    // Non-secret placeholder that enables paid providers; the Sandbox egress
    // firewall replaces it with the real credential for opencode.ai inference.
    ...(baseEnv.OPENCODE_API_KEY === undefined || baseEnv.OPENCODE_API_KEY.length === 0
      ? {}
      : { OPENCODE_API_KEY: baseEnv.OPENCODE_API_KEY }),
    ...(baseEnv.GH_TOKEN === GH_TOKEN_PLACEHOLDER ? { GH_TOKEN: GH_TOKEN_PLACEHOLDER } : {}),
    // Model selection/default env belongs to runtime-agent config, not to the
    // OpenCode serve process (OpenCode does not read these names).
    OPENCODE_VERSION: config.opencodeVersion,
  };
}

export async function runRuntimeAgentMain(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const config = loadRuntimeAgentConfigFromEnv(env);
  if (!config.scopedTurn) throw new Error('Runtime requires a reserved Turn and deadline');
  const paths = createDrivePaths(config.driveRoot);
  const store = new NodeDriveStore();
  const adapter = new OpenCodeV2Adapter({
    password: config.opencodePassword,
    baseUrl: `http://127.0.0.1:${config.opencodePort}`,
    defaultDirectory: paths.workspacePath,
    ...(config.opencodeAllowedModels.length === 0
      ? {}
      : { allowedModels: config.opencodeAllowedModels }),
    expectedServerVersion: config.opencodeVersion,
  });
  const processManager = new OpenCodeProcessManager({
    password: config.opencodePassword,
    port: config.opencodePort,
    cwd: paths.workspacePath,
    opencodeEnv: buildOpencodeServeEnv(config, paths, env),
    killTimeoutMs: config.shutdownKillTimeoutMs,
  });
  const controlPlane = new ControlPlaneHttpClient({
    baseUrl: config.controlPlaneUrl,
    runtimeId: config.runtimeId,
    runtimeToken: config.runtimeToken,
    timeoutMs: config.callbackTimeoutMs,
  });

  let closeAgentServer: (() => void) | null = null;
  const service = new RuntimeAgentService(config, {
    store,
    adapter,
    opencodeProcess: processManager,
    controlPlane,
    baseEnv: env,
    onFinalize: async () => {
      closeAgentServer?.();
    },
  });
  const app = createInternalApp(service, config.runtimeToken);
  const server = serve({
    fetch: app.fetch,
    hostname: config.agentHost,
    port: config.agentPort,
  });

  let closing = false;
  const shutdownProcess = (): void => {
    if (closing) return;
    closing = true;
    closeAgentServer = null;
    // Stop accepting connections after the handler returns. Node drains the
    // in-flight finalize response before invoking the close callback.
    setImmediate(() => server.close(() => process.exit(0)));
  };
  closeAgentServer = shutdownProcess;

  const signalHandler = (): void => {
    void service.finalizeShutdown().catch(() => {
      if (!closing) {
        closing = true;
        server.close(() => process.exit(0));
      }
    });
  };
  process.once('SIGTERM', signalHandler);
  process.once('SIGINT', signalHandler);

  try {
    await service.start();
  } catch (error) {
    await processManager.stop().catch(() => undefined);
    server.close();
    const detail =
      typeof error === 'object' && error !== null && 'code' in error
        ? String((error as { code?: unknown }).code)
        : 'START_FAILED';
    console.error(`runtime-agent failed to start (${detail})`);
    process.exitCode = 1;
    return;
  }
}

const invokedPath = process.argv[1];
if (invokedPath !== undefined && import.meta.url === pathToFileURL(invokedPath).href) {
  void runRuntimeAgentMain().catch(() => {
    console.error('runtime-agent fatal error');
    process.exitCode = 1;
  });
}
