import { ModelRefSchema, SelectionCatalogSchema } from '@cloud-opencode/contracts';
import type { ControlPlaneConfig } from '../config.js';
import { ApiProblemError } from '../errors.js';

const primaryAgents = [
  { id: 'build', label: 'Build', description: 'ファイルを編集して実装する' },
  { id: 'plan', label: 'Plan', description: '変更を加えず調査する' },
];

export function selectionCatalog(config: ControlPlaneConfig) {
  const models = config.allowedModels.length ? config.allowedModels : [config.defaultModel];
  const agentIds = config.allowedAgents?.length ? config.allowedAgents : ['build', 'plan'];
  return SelectionCatalogSchema.parse({
    models: [...new Set(models)].flatMap((id) => {
      const parsed = ModelRefSchema.safeParse(id);
      if (!parsed.success) return [];
      const [providerId, label] = parsed.data.split('/');
      return [{ id: parsed.data, providerId, label }];
    }),
    agents: [...new Set(agentIds)].map(
      (id) =>
        primaryAgents.find((agent) => agent.id === id) ?? {
          id,
          label: id,
        },
    ),
    defaults: {
      model:
        models.includes(config.defaultModel ?? '') &&
        ModelRefSchema.safeParse(config.defaultModel).success
          ? config.defaultModel
          : (models.find((id) => ModelRefSchema.safeParse(id).success) ?? null),
      agent: agentIds.includes('build') ? 'build' : (agentIds[0] ?? null),
    },
  });
}

export function assertAllowedSelection(
  config: ControlPlaneConfig,
  input: { model?: string; agent?: string },
) {
  if (
    input.model &&
    (!ModelRefSchema.safeParse(input.model).success ||
      (config.allowedModels.length && !config.allowedModels.includes(input.model)))
  ) {
    throw new ApiProblemError('INVALID_REQUEST', { detail: 'Model is not allowed' });
  }
  if (input.agent && config.allowedAgents?.length && !config.allowedAgents.includes(input.agent)) {
    throw new ApiProblemError('INVALID_REQUEST', { detail: 'Agent is not allowed' });
  }
}
