'use client';

import { useRef, useState } from 'react';
import type {
  Runtime,
  SessionResponse as Session,
  Turn,
  UpdateSessionRequest,
} from '@cloud-opencode/contracts/public-api';
import { ConsoleApiError, sessionPath, uncertain, writeApi } from '../api';
import type { WriteMethod } from '../api';

type Operation = 'abort' | 'start' | 'stop' | 'update' | 'delete';

export function useLifecycle({
  id,
  csrf,
  applySession,
  applyTurn,
  refresh,
  refreshList,
  onDeleted,
  onRecovery,
}: {
  id: string;
  csrf: string;
  applySession: (session: Session) => void;
  applyTurn: (turn: Turn) => void;
  refresh: () => Promise<void>;
  refreshList: () => void;
  onDeleted: () => void;
  onRecovery: (error: ConsoleApiError) => void;
}) {
  const [pending, setPending] = useState<Operation>();
  const [error, setError] = useState<unknown>();
  const [notice, setNotice] = useState('');
  const inFlight = useRef(false);
  const keys = useRef(new Map<string, { key: string; expiresAt: number }>());

  async function operate<T>(
    name: Operation,
    method: WriteMethod,
    suffix: string,
    payload: string | undefined,
    accepted: (value: T) => string,
  ) {
    if (inFlight.current) return false;
    inFlight.current = true;
    setPending(name);
    setNotice('');
    setError(undefined);
    const scope = suffix + (payload ?? '');
    let key: string | undefined;
    if (method === 'POST') {
      const prior = keys.current.get(scope);
      key = prior && prior.expiresAt > Date.now() ? prior.key : crypto.randomUUID();
      if (!prior || prior.key !== key) {
        keys.current.set(scope, { key, expiresAt: Date.now() + 48 * 60 * 60 * 1000 });
      }
    }

    try {
      const value = await writeApi<T>(method, sessionPath(id) + suffix, csrf, payload, key);
      keys.current.delete(scope);
      setNotice(accepted(value));
      refreshList();
      void refresh();
      return true;
    } catch (failure) {
      if (!uncertain(failure)) keys.current.delete(scope);
      if (failure instanceof ConsoleApiError) {
        if (name === 'delete' && failure.code === 'SESSION_NOT_FOUND') {
          onDeleted();
          return true;
        }
        if (failure.code === 'SESSION_RECOVERY_REQUIRED') onRecovery(failure);
        if (failure.status === 409) void refresh();
      }
      setError(failure);
      return false;
    } finally {
      inFlight.current = false;
      setPending(undefined);
    }
  }

  return {
    pending,
    error,
    notice,
    clearError: () => setError(undefined),
    abort: (turnId: string) =>
      operate<Turn>('abort', 'POST', '/abort', JSON.stringify({ turnId }), (turn) => {
        applyTurn(turn);
        return '中断リクエストを受け付けました。Turn の結果を確認しています。';
      }),
    runtime: (action: 'start' | 'stop') =>
      operate<Runtime>(action, 'POST', `/runtime/${action}`, undefined, () =>
        action === 'start'
          ? 'Runtime の起動を受け付けました。'
          : 'Runtime の停止を受け付けました。',
      ),
    update: (value: UpdateSessionRequest) =>
      operate<Session>('update', 'PATCH', '', JSON.stringify(value), (session) => {
        applySession(session);
        return 'セッション設定を保存しました。';
      }),
    remove: () =>
      operate<Session>('delete', 'DELETE', '', undefined, (session) => {
        applySession(session);
        return 'セッションの削除を受け付けました。';
      }),
  };
}

export type Lifecycle = ReturnType<typeof useLifecycle>;
