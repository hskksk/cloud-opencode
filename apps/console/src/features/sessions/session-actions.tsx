'use client';

import { useState } from 'react';
import type { FormEvent } from 'react';
import type { SessionResponse as Session } from '@cloud-opencode/contracts/public-api';
import { errorText } from '../api';
import { Field, Modal } from './dialog';
import { updateInput } from './forms';
import type { Lifecycle } from './lifecycle';
import { titleOf } from './presentation';

export function SessionActions({
  session,
  active,
  lifecycle,
}: {
  session: Session;
  active: boolean;
  lifecycle: Lifecycle;
}) {
  const [dialog, setDialog] = useState<'settings' | 'delete'>();
  const [validation, setValidation] = useState<unknown>();
  const deleting = session.phase === 'deleting';
  const pending = Boolean(lifecycle.pending);
  const runtime = 'runtime' in session ? session.runtime : null;
  const canStart =
    !active &&
    !deleting &&
    session.phase !== 'provisioning' &&
    (runtime?.state === 'stopped' || runtime?.state === 'error');
  const canStop = Boolean(
    runtime && !active && !deleting && ['ready', 'starting', 'error'].includes(runtime.state),
  );

  function close() {
    setDialog(undefined);
    setValidation(undefined);
    lifecycle.clearError();
  }

  async function update(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (deleting || pending) return;
    setValidation(undefined);
    try {
      const value = updateInput(new FormData(event.currentTarget));
      if (await lifecycle.update(value)) close();
    } catch (error) {
      setValidation(error);
    }
  }

  async function remove(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (deleting || pending) return;
    if (await lifecycle.remove()) close();
  }

  return (
    <>
      {runtime && (
        <section>
          <h3>実行環境の操作</h3>
          <div className="action-row">
            <button
              className="button"
              disabled={!canStart || pending}
              onClick={() => void lifecycle.runtime('start')}
            >
              起動
            </button>
            <button
              className="button"
              disabled={!canStop || pending}
              onClick={() => void lifecycle.runtime('stop')}
            >
              停止
            </button>
          </div>
          <p className="small">
            {active
              ? '停止するには Turn を終了してください。'
              : '停止しても Drive と会話は保持されます。'}
          </p>
        </section>
      )}
      <section>
        <h3>セッションの操作</h3>
        <div className="action-row">
          <button
            className="button"
            disabled={deleting || pending}
            onClick={() => {
              lifecycle.clearError();
              setDialog('settings');
            }}
          >
            設定を編集
          </button>
          <button
            className="button danger"
            disabled={deleting || pending}
            onClick={() => {
              lifecycle.clearError();
              setDialog('delete');
            }}
          >
            セッションを削除
          </button>
        </div>
      </section>
      {dialog === 'settings' && (
        <Modal title="セッションの設定" onClose={close} busy={pending}>
          <form onSubmit={update}>
            <Field name="edit-title" label="タイトル">
              <input
                id="edit-title"
                name="title"
                defaultValue={session.title ?? ''}
                maxLength={200}
              />
            </Field>
            <Field name="edit-metadata" label="メタデータ（JSON）">
              <textarea
                id="edit-metadata"
                name="metadata"
                rows={4}
                defaultValue={JSON.stringify(session.metadata, null, 2)}
              />
            </Field>
            <p className="small">保存するとメタデータ全体を置き換えます。空欄で消去できます。</p>
            {(validation !== undefined || lifecycle.error !== undefined) && (
              <p className="notice danger" role="alert">
                {errorText(validation ?? lifecycle.error)}
              </p>
            )}
            <div className="dialog-actions">
              <button className="button" type="button" disabled={pending} onClick={close}>
                キャンセル
              </button>
              <button className="button primary" type="submit" disabled={deleting || pending}>
                {pending ? '保存中…' : '保存'}
              </button>
            </div>
          </form>
        </Modal>
      )}
      {dialog === 'delete' && (
        <Modal title="セッションを削除しますか？" onClose={close} busy={pending}>
          <form onSubmit={remove}>
            <p>
              <strong>{titleOf(session)}</strong> の Drive と会話が削除されます。
            </p>
            {active && <p className="small">実行中の Turn は削除処理の中で中断されます。</p>}
            {lifecycle.error !== undefined && (
              <p className="notice danger" role="alert">
                {errorText(lifecycle.error)}
              </p>
            )}
            <div className="dialog-actions">
              <button className="button" type="button" disabled={pending} onClick={close}>
                キャンセル
              </button>
              <button className="button destructive" type="submit" disabled={deleting || pending}>
                {pending ? '削除リクエスト中…' : '削除を実行'}
              </button>
            </div>
          </form>
        </Modal>
      )}
    </>
  );
}
