import { z } from 'zod';
import { NetworkPolicySchema } from './common.js';

export const MAX_SESSION_PRESETS_PER_KIND = 100;

export const PresetIdSchema = z.uuid();
export const PresetNameSchema = z.string().trim().min(1).max(100);
export const PresetReferenceSchema = z.strictObject({ id: PresetIdSchema, name: PresetNameSchema });
export const DeletedPresetSchema = z.strictObject({ id: PresetIdSchema });

const RESERVED_VARIABLE =
  /^(?:__|(?:OPENCODE|RUNTIME|CONTROL_PLANE|CLOUD_OPENCODE|VERCEL|XDG|GIT|SSH|LD|DYLD|SUPABASE|DATABASE|DIRECT_DATABASE|API_KEY|BASH|ENV|PATH|HOME|TMPDIR|SHELL|PWD|USER|LOGNAME|SHLVL|NODE_OPTIONS|NODE_PATH|NODE_EXTRA_CA_CERTS|OPENSSL_CONF|SSL_CERT_FILE|SSL_CERT_DIR)(?:_|$)|.*(?:_PROXY|_TOKEN|_PASSWORD|_SECRET(?:_KEY)?|_API_KEY)$)/i;

export const WorkspaceVariablesSchema = z
  .record(
    z
      .string()
      .regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/)
      .refine((name) => !RESERVED_VARIABLE.test(name), 'Reserved environment variable'),
    z
      .string()
      .max(1024)
      .refine((value) => !/[\0\r\n]/.test(value), 'Invalid environment value'),
  )
  .refine(
    (value) => Object.keys(value).length <= 32 && JSON.stringify(value).length <= 8192,
    'Environment variables exceed the size limit',
  );

export const SandboxSettingsSchema = z.strictObject({
  vcpus: z.number().int().min(1).max(4).optional(),
  timeoutMs: z.number().int().min(60_000).max(1_800_000).optional(),
});

const environmentShape = {
  name: PresetNameSchema,
  network: NetworkPolicySchema,
  variables: WorkspaceVariablesSchema,
  sandbox: SandboxSettingsSchema,
};
export const SaveEnvironmentSchema = z.strictObject(environmentShape);
export const EnvironmentSchema = SaveEnvironmentSchema.extend({ id: PresetIdSchema });
export const EnvironmentListSchema = z.strictObject({ items: z.array(EnvironmentSchema) });

const gitUrl = z
  .string()
  .regex(/^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+(?:\.git)?$/);
const gitRef = z.string().min(1).max(255);
export const GitSourceSchema = z.strictObject({
  type: z.literal('git'),
  url: gitUrl,
  ref: gitRef.optional(),
});
export const SaveRepositorySchema = z.strictObject({
  name: PresetNameSchema,
  url: gitUrl,
  ref: gitRef.optional(),
});
export const RegisteredRepositorySchema = SaveRepositorySchema.extend({ id: PresetIdSchema });
export const RegisteredRepositoryListSchema = z.strictObject({
  items: z.array(RegisteredRepositorySchema),
});

export type GitSource = z.infer<typeof GitSourceSchema>;
export type PresetReference = z.infer<typeof PresetReferenceSchema>;
export type Environment = z.infer<typeof EnvironmentSchema>;
export type SaveEnvironment = z.infer<typeof SaveEnvironmentSchema>;
export type RegisteredRepository = z.infer<typeof RegisteredRepositorySchema>;
export type SaveRepository = z.infer<typeof SaveRepositorySchema>;
