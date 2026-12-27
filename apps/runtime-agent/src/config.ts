import { z } from 'zod';
import {
  OperationIdSchema,
  RuntimeGenerationSchema,
  RuntimeIdSchema,
  ScopedTurnBootstrapSchema,
  SessionIdSchema,
} from '@cloud-opencode/contracts';

const nonEmptyString = z.string().min(1);

export const RuntimeAgentConfigSchema = z.object({
  driveRoot: nonEmptyString.default('/vol'),
  agentHost: nonEmptyString.default('0.0.0.0'),
  agentPort: z.number().int().min(1).max(65535),
  sessionId: SessionIdSchema,
  runtimeId: RuntimeIdSchema,
  runtimeGeneration: RuntimeGenerationSchema,
  operationId: OperationIdSchema.optional(),
  runtimeToken: nonEmptyString,
  scopedTurn: ScopedTurnBootstrapSchema.optional(),
  controlPlaneUrl: nonEmptyString,
  opencodePassword: nonEmptyString,
  opencodePort: z.number().int().min(1).max(65535).default(4096),
  opencodeVersion: nonEmptyString.default('2.6.7'),
  opencodeDefaultModel: nonEmptyString.optional(),
  opencodeAllowedModels: z.array(nonEmptyString).default([]),
  heartbeatIntervalMs: z.number().int().min(1).default(10_000),
  idleTimeoutMs: z.number().int().min(0).default(600_000),
  modelCatalogWaitMs: z.number().int().min(0).default(10_000),
  callbackTimeoutMs: z.number().int().min(1).default(10_000),
  callbackMaxAttempts: z.number().int().min(1).default(8),
  callbackRetryDelayMs: z.number().int().min(0).default(50),
  readyTimeoutMs: z.number().int().min(1).default(60_000),
  readyPollIntervalMs: z.number().int().min(1).default(250),
  eventReconnectDelayMs: z.number().int().min(0).default(250),
  eventBatchDelayMs: z.number().int().min(0).default(25),
  eventBatchMaxEvents: z.number().int().min(1).default(100),
  eventBatchMaxBytes: z
    .number()
    .int()
    .min(1)
    .default(256 * 1024),
  shutdownPromptGraceMs: z.number().int().min(0).default(100),
  shutdownKillTimeoutMs: z.number().int().min(1).default(5_000),
  terminalSyncMaxAttempts: z.number().int().min(1).default(3),
  terminalSyncRetryDelayMs: z.number().int().min(0).default(100),
  quarantineMaxPolls: z.number().int().min(1).default(3),
  quarantinePollIntervalMs: z.number().int().min(0).default(20),
  autoHeartbeat: z.boolean().default(true),
});

export type RuntimeAgentConfig = z.infer<typeof RuntimeAgentConfigSchema>;
export type RuntimeAgentConfigInput = z.input<typeof RuntimeAgentConfigSchema>;

export function parseRuntimeAgentConfig(input: unknown): RuntimeAgentConfig {
  const config = RuntimeAgentConfigSchema.parse(input);
  return {
    ...config,
    driveRoot: config.driveRoot.replace(/\/+$/, '') || '/',
    controlPlaneUrl: config.controlPlaneUrl.replace(/\/+$/, ''),
  };
}

function parsePort(value: string | undefined, name: string): number {
  if (value === undefined || value.length === 0) {
    throw new Error(`${name} is required`);
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`${name} must be a valid TCP port`);
  }
  return parsed;
}

function parseIntValue(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback?: number,
): number | undefined {
  const raw = env[name];
  if (raw === undefined || raw.length === 0) {
    return fallback;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`${name} must be a non-negative integer`);
  }
  return parsed;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (value === undefined || value.trim().length === 0) {
    throw new Error(`${name} is required`);
  }
  return value;
}

/**
 * Loads the per-generation environment passed by runCommand({env}) in the bootstrap flow.
 * Runtime token and OpenCode loopback password are expected to come only from this env.
 */
export function loadRuntimeAgentConfigFromEnv(env: NodeJS.ProcessEnv): RuntimeAgentConfig {
  const generation = Number(required(env, 'RUNTIME_GENERATION'));
  if (!Number.isInteger(generation) || generation < 1) {
    throw new Error('RUNTIME_GENERATION must be a positive integer');
  }
  const allowedModelsRaw = env.OPENCODE_ALLOWED_MODELS;
  const allowedModels =
    allowedModelsRaw === undefined
      ? []
      : allowedModelsRaw
          .split(',')
          .map((value) => value.trim())
          .filter((value) => value.length > 0);
  const operationIdRaw = env.RUNTIME_OPERATION_ID;
  const defaultModelRaw = env.OPENCODE_DEFAULT_MODEL;
  const heartbeatIntervalMs = parseIntValue(env, 'HEARTBEAT_INTERVAL_MS') ?? 10_000;
  const idleTimeoutMs = parseIntValue(env, 'IDLE_TIMEOUT_MS') ?? 600_000;
  const modelCatalogWaitMs = parseIntValue(env, 'OPENCODE_MODEL_CATALOG_WAIT_MS') ?? 10_000;

  const {
    RUNTIME_TURN_ID,
    TURN_DEADLINE_AT,
    DB_DIRTY,
    EXPECTED_CURSOR_JSON,
    RECOVERY_TARGET_JSON,
  } = env;
  const scopedSettings = [
    RUNTIME_TURN_ID,
    TURN_DEADLINE_AT,
    DB_DIRTY,
    EXPECTED_CURSOR_JSON,
    RECOVERY_TARGET_JSON,
  ];
  const scopedTurn = scopedSettings.some((value) => value !== undefined)
    ? {
        turnId: RUNTIME_TURN_ID,
        deadlineAt: TURN_DEADLINE_AT,
        opencodeSessionId: env.RUNTIME_OPENCODE_SESSION_ID,
        dbDirty: DB_DIRTY === '1' ? true : DB_DIRTY === '0' ? false : undefined,
        expectedCursor:
          EXPECTED_CURSOR_JSON === undefined
            ? undefined
            : (JSON.parse(EXPECTED_CURSOR_JSON) as unknown),
        recoveryTarget:
          RECOVERY_TARGET_JSON === undefined
            ? undefined
            : (JSON.parse(RECOVERY_TARGET_JSON) as unknown),
      }
    : undefined;

  return parseRuntimeAgentConfig({
    driveRoot: env.RUNTIME_DRIVE_ROOT ?? env.DRIVE_ROOT ?? '/vol',
    agentHost: env.RUNTIME_AGENT_HOST ?? '0.0.0.0',
    agentPort: parsePort(env.RUNTIME_AGENT_PORT, 'RUNTIME_AGENT_PORT'),
    sessionId: required(env, 'RUNTIME_SESSION_ID'),
    runtimeId: required(env, 'RUNTIME_ID'),
    runtimeGeneration: generation,
    ...(operationIdRaw === undefined || operationIdRaw.length === 0
      ? {}
      : { operationId: operationIdRaw }),
    runtimeToken: required(env, 'RUNTIME_TOKEN'),
    scopedTurn,
    controlPlaneUrl: required(env, 'CONTROL_PLANE_URL'),
    opencodePassword: required(env, 'OPENCODE_PASSWORD'),
    opencodePort: parsePort(env.OPENCODE_PORT ?? '4096', 'OPENCODE_PORT'),
    opencodeVersion: env.OPENCODE_VERSION ?? '2.6.7',
    ...(defaultModelRaw === undefined || defaultModelRaw.length === 0
      ? {}
      : { opencodeDefaultModel: defaultModelRaw }),
    opencodeAllowedModels: allowedModels,
    heartbeatIntervalMs,
    idleTimeoutMs,
    modelCatalogWaitMs,
  });
}
