'use client';

import { useState, type FormEvent } from 'react';
import {
  SaveEnvironmentSchema,
  SaveRepositorySchema,
  type Environment,
  type RegisteredRepository,
} from '@cloud-opencode/contracts/public-api';
import { errorText, writeApi } from '../api';
import { usePreviewResource } from '../use-preview-resource';
import { Field, Modal } from './dialog';

export function useSessionPresets(enabled: boolean) {
  const environments = usePreviewResource<{ items: Environment[] }>(
    enabled ? 'environments' : undefined,
  );
  const repositories = usePreviewResource<{ items: RegisteredRepository[] }>(
    enabled ? 'repositories' : undefined,
  );
  return { environments, repositories };
}

export type SessionPresets = ReturnType<typeof useSessionPresets>;

function value(form: FormData, name: string) {
  return String(form.get(name) ?? '').trim();
}

function invalid(message: string) {
  const error = new Error(message);
  error.name = 'FormError';
  return error;
}

function workspaceVariables(text: string) {
  const variables = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const separator = line.indexOf('=');
    const name = line.slice(0, separator).trim();
    if (separator < 1 || variables.has(name)) {
      throw invalid('環境変数は 1 行に 1 つずつ KEY=value の形式で入力してください。');
    }
    variables.set(name, line.slice(separator + 1));
  }
  return Object.fromEntries(variables);
}

function environmentInput(form: FormData) {
  const vcpus = value(form, 'vcpus');
  const minutes = value(form, 'minutes');
  const result = SaveEnvironmentSchema.safeParse({
    name: value(form, 'name'),
    network: {
      domains: value(form, 'domains')
        .split(/[\s,]+/)
        .filter(Boolean),
    },
    variables: workspaceVariables(String(form.get('variables') ?? '')),
    sandbox: {
      ...(vcpus && { vcpus: Number(vcpus) }),
      ...(minutes && { timeoutMs: Math.round(Number(minutes) * 60_000) }),
    },
  });
  if (!result.success) {
    const field = result.error.issues[0]?.path[0];
    if (field === 'variables') {
      throw invalid(
        '環境変数の名前と長さを確認してください。システムが予約している名前は設定できません。',
      );
    }
    if (field === 'network') throw invalid('許可ドメインにはホスト名を 1 つずつ入力してください。');
    throw invalid('名前、vCPU 数、実行時間を確認してください。');
  }
  return result.data;
}

function repositoryInput(form: FormData) {
  const ref = value(form, 'ref');
  const result = SaveRepositorySchema.safeParse({
    name: value(form, 'name'),
    url: value(form, 'url'),
    ...(ref && { ref }),
  });
  if (!result.success)
    throw invalid('名前、GitHub URL、ブランチ・タグ・コミットを確認してください。');
  return result.data;
}

export function SessionPresetManager({
  csrf,
  presets,
  onClose,
}: {
  csrf: string;
  presets: SessionPresets;
  onClose: () => void;
}) {
  const [kind, setKind] = useState<'environments' | 'repositories'>('environments');
  const [editing, setEditing] = useState<{
    id: string;
    item?: Environment | RegisteredRepository;
  }>();
  const [deleting, setDeleting] = useState<Environment | RegisteredRepository>();
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<unknown>();
  const resource = presets[kind];
  const item = editing?.item;

  function choose(next: typeof kind) {
    setKind(next);
    setEditing(undefined);
    setDeleting(undefined);
    setFailure(undefined);
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editing || pending) return;
    setFailure(undefined);
    const form = new FormData(event.currentTarget);
    try {
      const body = kind === 'environments' ? environmentInput(form) : repositoryInput(form);
      setPending(true);
      await writeApi('PUT', `${kind}/${editing.id}`, csrf, JSON.stringify(body));
      setEditing(undefined);
      resource.retry();
    } catch (error) {
      setFailure(error);
    } finally {
      setPending(false);
    }
  }

  async function remove() {
    if (!deleting || pending) return;
    setFailure(undefined);
    setPending(true);
    try {
      await writeApi('DELETE', `${kind}/${deleting.id}`, csrf);
      setDeleting(undefined);
      resource.retry();
    } catch (error) {
      setFailure(error);
    } finally {
      setPending(false);
    }
  }

  return (
    <Modal title="セッションの登録設定" onClose={onClose} busy={pending}>
      <div className="preset-actions" role="group" aria-label="登録の種類">
        <button
          type="button"
          className="button"
          aria-pressed={kind === 'environments'}
          disabled={pending}
          onClick={() => choose('environments')}
        >
          Environment
        </button>
        <button
          type="button"
          className="button"
          aria-pressed={kind === 'repositories'}
          disabled={pending}
          onClick={() => choose('repositories')}
        >
          リポジトリ
        </button>
      </div>
      {resource.loading && (
        <p className="small" role="status">
          読み込み中…
        </p>
      )}
      {resource.error !== undefined && (
        <p className="notice danger" role="alert">
          {errorText(resource.error)}{' '}
          <button type="button" className="button" onClick={resource.retry}>
            再取得
          </button>
        </p>
      )}
      {resource.value && (
        <>
          {resource.value.items.length ? (
            <ul className="preset-list">
              {resource.value.items.map((row) => (
                <li key={row.id}>
                  <div>
                    <strong>{row.name}</strong>
                    {'url' in row && (
                      <div className="small mono">
                        {row.url}
                        {row.ref && ` · ${row.ref}`}
                      </div>
                    )}
                  </div>
                  <div className="preset-actions">
                    <button
                      type="button"
                      className="button"
                      aria-label={`${row.name}を編集`}
                      disabled={pending}
                      onClick={() => {
                        setDeleting(undefined);
                        setFailure(undefined);
                        setEditing({ id: row.id, item: row });
                      }}
                    >
                      編集
                    </button>
                    <button
                      type="button"
                      className="button"
                      aria-label={`${row.name}を削除`}
                      disabled={pending}
                      onClick={() => {
                        setEditing(undefined);
                        setFailure(undefined);
                        setDeleting(row);
                      }}
                    >
                      削除
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <p className="small">登録はまだありません。</p>
          )}
          {!editing && !deleting && (
            <button
              type="button"
              className="button"
              onClick={() => {
                setFailure(undefined);
                setEditing({ id: crypto.randomUUID() });
              }}
            >
              {kind === 'environments' ? 'Environment を追加' : 'リポジトリを追加'}
            </button>
          )}
        </>
      )}
      {editing && (
        <form key={editing.id} className="preset-editor" onSubmit={save}>
          <Field name="preset-name" label="名前">
            <input
              id="preset-name"
              name="name"
              maxLength={100}
              defaultValue={item?.name}
              required
            />
          </Field>
          {kind === 'environments' ? (
            <EnvironmentFields environment={item && 'sandbox' in item ? item : undefined} />
          ) : (
            <RepositoryFields repository={item && 'url' in item ? item : undefined} />
          )}
          <div className="preset-actions">
            <button type="submit" className="button primary" disabled={pending}>
              {pending ? '保存中…' : '保存'}
            </button>
            <button
              type="button"
              className="button"
              disabled={pending}
              onClick={() => {
                setEditing(undefined);
                setFailure(undefined);
              }}
            >
              キャンセル
            </button>
          </div>
        </form>
      )}
      {deleting && (
        <div className="notice">
          <p>
            「{deleting.name}
            」を登録一覧から削除します。作成済みのセッションには保存時の設定が残ります。
          </p>
          <div className="preset-actions">
            <button
              type="button"
              className="button"
              disabled={pending}
              onClick={() => void remove()}
            >
              登録を削除
            </button>
            <button
              type="button"
              className="button"
              disabled={pending}
              onClick={() => {
                setDeleting(undefined);
                setFailure(undefined);
              }}
            >
              キャンセル
            </button>
          </div>
        </div>
      )}
      {failure !== undefined && (
        <p className="notice danger" role="alert">
          {errorText(failure)}
        </p>
      )}
      <div className="dialog-actions">
        <button type="button" className="button" disabled={pending} onClick={onClose}>
          閉じる
        </button>
      </div>
    </Modal>
  );
}

function EnvironmentFields({ environment }: { environment?: Environment }) {
  const timeout = environment?.sandbox.timeoutMs;
  return (
    <>
      <Field name="preset-domains" label="追加で許可するドメイン">
        <textarea
          id="preset-domains"
          name="domains"
          rows={2}
          placeholder="registry.npmjs.org"
          defaultValue={environment?.network.domains.join('\n')}
        />
      </Field>
      <Field name="preset-variables" label="環境変数（非機密、1 行に 1 つ）">
        <textarea
          id="preset-variables"
          name="variables"
          rows={3}
          placeholder="APP_ENV=development"
          defaultValue={Object.entries(environment?.variables ?? {})
            .map(([key, val]) => `${key}=${val}`)
            .join('\n')}
        />
      </Field>
      <div className="catalog-selects">
        <Field name="preset-vcpus" label="vCPU 数">
          <input
            id="preset-vcpus"
            name="vcpus"
            type="number"
            min={1}
            max={4}
            placeholder="既定"
            defaultValue={environment?.sandbox.vcpus}
          />
        </Field>
        <Field name="preset-timeout" label="Sandbox 実行時間（分）">
          <input
            id="preset-timeout"
            name="minutes"
            type="number"
            min={1}
            max={30}
            step="any"
            placeholder="既定"
            defaultValue={timeout === undefined ? undefined : timeout / 60_000}
          />
        </Field>
      </div>
    </>
  );
}

function RepositoryFields({ repository }: { repository?: RegisteredRepository }) {
  return (
    <>
      <Field name="preset-url" label="GitHub URL">
        <input
          id="preset-url"
          name="url"
          type="url"
          placeholder="https://github.com/owner/repo"
          defaultValue={repository?.url}
          required
        />
      </Field>
      <Field name="preset-ref" label="ブランチ・タグ・コミット">
        <input
          id="preset-ref"
          name="ref"
          maxLength={255}
          placeholder="既定ブランチ"
          defaultValue={repository?.ref}
        />
      </Field>
    </>
  );
}
