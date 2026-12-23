import {
  CreateSessionRequestSchema,
  UpdateSessionRequestSchema,
} from '@cloud-opencode/contracts/public-api';
import type {
  CreateSessionRequest,
  UpdateSessionRequest,
} from '@cloud-opencode/contracts/public-api';

function formError(message: string) {
  const error = new Error(message);
  error.name = 'FormError';
  return error;
}

function text(form: FormData, field: string) {
  const value = form.get(field);
  return typeof value === 'string' ? value.trim() : '';
}

function metadata(form: FormData): unknown {
  const value = text(form, 'metadata');
  try {
    return value ? JSON.parse(value) : {};
  } catch {
    throw formError('メタデータには JSON オブジェクトを入力してください。');
  }
}

export function createInput(form: FormData): CreateSessionRequest {
  const title = text(form, 'title');
  const environmentId = text(form, 'environmentId');
  const repositoryId = text(form, 'repositoryId');
  const url = text(form, 'source');
  const ref = text(form, 'ref');
  if (ref && !url) throw formError('ref を指定する場合は GitHub URL を入力してください。');
  const agent = text(form, 'agent');
  const model = text(form, 'model');
  const domains = text(form, 'domains');
  const size = text(form, 'size');
  const result = CreateSessionRequestSchema.safeParse({
    ...(title && { title }),
    ...(environmentId && { environmentId }),
    ...(repositoryId && { repositoryId }),
    ...(url && { source: { type: 'git', url, ...(ref && { ref }) } }),
    ...(agent && { agent }),
    ...(model && { model }),
    ...(domains && { network: { domains: domains.split(/[\s,]+/).filter(Boolean) } }),
    ...(size && { volume: { sizeGiB: Number(size) } }),
    ...(text(form, 'metadata') && { metadata: metadata(form) }),
  });
  if (!result.success) {
    const labels: Record<string, string> = {
      title: 'タイトル',
      source: 'GitHub URL と ref',
      model: 'モデル（provider/model）',
      network: '許可ドメイン',
      volume: 'Drive 容量',
      metadata: 'メタデータ（文字列の値）',
    };
    const field = String(result.error.issues[0]?.path[0]);
    throw formError(`${labels[field] ?? '入力内容'}を確認してください。`);
  }
  return result.data;
}

export function updateInput(form: FormData): UpdateSessionRequest {
  const result = UpdateSessionRequestSchema.safeParse({
    title: text(form, 'title') || null,
    metadata: metadata(form),
  });
  if (!result.success) throw formError('タイトルとメタデータ（文字列の値）を確認してください。');
  return result.data;
}
