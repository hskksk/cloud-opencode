'use client';

import { useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { SessionResponse as Session } from '@cloud-opencode/contracts/public-api';
import { errorText, uncertain, writeApi } from '../api';
import { Field, Modal } from './dialog';
import { createInput } from './forms';

export function CreateSession({
  csrf,
  onClose,
  onCreated,
}: {
  csrf: string;
  onClose: () => void;
  onCreated: (session: Session) => void;
}) {
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<unknown>();
  const active = useRef(false);
  const attempt = useRef<{ key: string; body: string; at: number } | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (active.current) return;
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
        作成時は Drive を割り当てます。Sandbox は指示ごとに起動し、GitHub リポジトリは最初の指示で
        clone します。
      </p>
      <form onSubmit={submit}>
        <Field name="title" label="タイトル">
          <input id="title" name="title" maxLength={200} />
        </Field>
        <Field name="source" label="GitHub リポジトリ">
          <input id="source" name="source" type="url" placeholder="https://github.com/owner/repo" />
        </Field>
        <Field name="ref" label="ブランチ・タグ・コミット">
          <input id="ref" name="ref" maxLength={255} placeholder="既定ブランチ" />
        </Field>
        <details className="advanced">
          <summary>詳細設定</summary>
          <Field name="model" label="モデル">
            <input id="model" name="model" placeholder="provider/model" />
          </Field>
          <Field name="agent" label="エージェント">
            <input id="agent" name="agent" />
          </Field>
          <Field name="domains" label="追加で許可するドメイン">
            <input id="domains" name="domains" placeholder="example.com" />
          </Field>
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
