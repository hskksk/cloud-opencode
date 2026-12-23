'use client';

import { useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { Session } from '@cloud-opencode/contracts/public-api';
import { errorText, uncertain, writeApi } from '../api';
import { Field, Modal } from './dialog';
import { createInput } from './forms';
import { ModelAgentFields, type CatalogResource } from './model-agent-fields';
import type { SessionPresets } from './session-presets';

export function CreateSession({
  csrf,
  previewApi,
  catalog,
  presets,
  onManagePresets,
  onClose,
  onCreated,
}: {
  csrf: string;
  previewApi: boolean;
  catalog: CatalogResource;
  presets: SessionPresets;
  onManagePresets: () => void;
  onClose: () => void;
  onCreated: (session: Session) => void;
}) {
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<unknown>();
  const [selection, setSelection] = useState({ model: '', agent: '' });
  const [environmentId, setEnvironmentId] = useState('');
  const [repositoryChoice, setRepositoryChoice] = useState('');
  const repositories = presets.repositories.value?.items ?? [];
  const environments = presets.environments.value?.items ?? [];
  const selectedRepositoryId = repositories.some((item) => item.id === repositoryChoice)
    ? repositoryChoice
    : '';
  const selectedEnvironmentId = environments.some((item) => item.id === environmentId)
    ? environmentId
    : '';
  const presetsLoading = presets.environments.loading || presets.repositories.loading;
  const active = useRef(false);
  const attempt = useRef<{ key: string; body: string; at: number } | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (active.current || (presetsLoading && (environmentId || repositoryChoice))) return;
    if (
      (environmentId && !selectedEnvironmentId) ||
      (repositoryChoice && repositoryChoice !== 'direct' && !selectedRepositoryId)
    ) {
      setFailure(
        Object.assign(
          new Error('登録が見つかりません。Environment またはリポジトリを選び直してください。'),
          { name: 'FormError' },
        ),
      );
      return;
    }
    setFailure(undefined);
    let body: string;
    try {
      body = JSON.stringify(createInput(new FormData(event.currentTarget)));
    } catch (error) {
      setFailure(error);
      return;
    }
    if (attempt.current?.body !== body || Date.now() - attempt.current.at >= 48 * 60 * 60 * 1000) {
      attempt.current = { body, key: crypto.randomUUID(), at: Date.now() };
    }
    active.current = true;
    setPending(true);
    try {
      onCreated(await writeApi<Session>('POST', 'sessions', csrf, body, attempt.current.key));
    } catch (error) {
      if (!uncertain(error)) attempt.current = null;
      setFailure(error);
    } finally {
      active.current = false;
      setPending(false);
    }
  }

  return (
    <Modal title="新しいセッション" onClose={onClose} busy={pending}>
      <p className="small">
        作成時は Drive を割り当てます。Sandbox と初回の clone は最初の指示で開始します。
      </p>
      <form onSubmit={submit}>
        <Field name="title" label="タイトル">
          <input id="title" name="title" maxLength={200} />
        </Field>
        <Field name="environmentId" label="Environment">
          <select
            id="environmentId"
            name="environmentId"
            value={environmentId}
            onChange={(event) => setEnvironmentId(event.currentTarget.value)}
          >
            <option value="">既定の実行環境</option>
            {environmentId && !selectedEnvironmentId && (
              <option value={environmentId} disabled>
                登録を選び直してください
              </option>
            )}
            {environments.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
        </Field>
        <Field name="registered-repository" label="GitHub リポジトリ">
          <select
            id="registered-repository"
            value={repositoryChoice}
            onChange={(event) => setRepositoryChoice(event.currentTarget.value)}
          >
            <option value="">リポジトリなし</option>
            {repositoryChoice && repositoryChoice !== 'direct' && !selectedRepositoryId && (
              <option value={repositoryChoice} disabled>
                登録を選び直してください
              </option>
            )}
            {repositories.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name} · {item.url.replace('https://github.com/', '')}
                {item.ref && ` · ${item.ref}`}
              </option>
            ))}
            <option value="direct">URL を直接入力</option>
          </select>
          {selectedRepositoryId && (
            <input name="repositoryId" type="hidden" value={selectedRepositoryId} />
          )}
        </Field>
        {repositoryChoice === 'direct' && (
          <>
            <Field name="source" label="GitHub URL">
              <input
                id="source"
                name="source"
                type="url"
                placeholder="https://github.com/owner/repo"
              />
            </Field>
            <Field name="ref" label="ブランチ・タグ・コミット">
              <input id="ref" name="ref" maxLength={255} placeholder="既定ブランチ" />
            </Field>
          </>
        )}
        <button className="button quiet" type="button" disabled={pending} onClick={onManagePresets}>
          Environment・リポジトリを管理
        </button>
        {presetsLoading && (
          <p className="small" role="status">
            登録設定を読み込み中…
          </p>
        )}
        {previewApi && (
          <ModelAgentFields
            catalog={catalog}
            selection={selection}
            disabled={pending}
            update={(change) => setSelection((previous) => ({ ...previous, ...change }))}
          />
        )}
        <details className="advanced">
          <summary>詳細設定</summary>
          {!previewApi && (
            <>
              <Field name="model" label="モデル">
                <input id="model" name="model" placeholder="provider/model" />
              </Field>
              <Field name="agent" label="エージェント">
                <input id="agent" name="agent" />
              </Field>
            </>
          )}
          {!environmentId && (
            <Field name="domains" label="追加で許可するドメイン">
              <input id="domains" name="domains" placeholder="example.com" />
            </Field>
          )}
          <Field name="size" label="Drive 容量（GiB）">
            <input id="size" name="size" type="number" min={1} />
          </Field>
          <Field name="metadata" label="メタデータ（JSON）">
            <textarea id="metadata" name="metadata" rows={2} placeholder={'{"team":"docs"}'} />
          </Field>
        </details>
        {failure !== undefined && (
          <p className="notice danger" role="alert">
            {errorText(failure)}
          </p>
        )}
        <div className="dialog-actions">
          <button className="button" type="button" disabled={pending} onClick={onClose}>
            キャンセル
          </button>
          <button className="button primary" type="submit" disabled={pending}>
            {pending ? '作成中…' : 'セッションを作成'}
          </button>
        </div>
      </form>
    </Modal>
  );
}
