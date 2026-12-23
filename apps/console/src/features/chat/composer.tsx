'use client';

import { useEffect, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent, ReactNode } from 'react';
import { SendMessageRequestSchema } from '@cloud-opencode/contracts/public-api';
import type { Session, Turn } from '@cloud-opencode/contracts/public-api';
import { ConsoleApiError, errorText, sessionPath, uncertain, writeApi } from '../api';
import { ModelAgentFields, type CatalogResource } from '../sessions/model-agent-fields';

const storagePrefix = 'cloud-opencode.draft.';
const idempotencyAge = 48 * 60 * 60 * 1000;
type Attempt = { body: string; key: string; at: number };
type Draft = { text: string; model: string; agent: string; attempt?: Attempt };
const emptyDraft: Draft = { text: '', model: '', agent: '' };
const memory = new Map<string, Draft>();

export function clearDrafts() {
  memory.clear();
  try {
    for (const key of Object.keys(sessionStorage)) {
      if (key.startsWith(storagePrefix)) sessionStorage.removeItem(key);
    }
  } catch {
    /* Storage can be unavailable. */
  }
}

function loadDraft(id: string): Draft {
  try {
    const raw = sessionStorage.getItem(storagePrefix + id);
    if (raw) return JSON.parse(raw) as Draft;
  } catch {
    /* Fall back to memory. */
  }
  return memory.get(id) ?? emptyDraft;
}

function saveDraft(id: string, value: Draft) {
  memory.set(id, value);
  try {
    if (!value.text && !value.agent && !value.model && !value.attempt)
      sessionStorage.removeItem(storagePrefix + id);
    else sessionStorage.setItem(storagePrefix + id, JSON.stringify(value));
  } catch {
    /* The draft remains available in memory. */
  }
}

export function Composer({
  session,
  csrf,
  previewApi,
  catalog,
  blocked,
  active,
  abortControl,
  onAccepted,
  onRecovery,
  onSync,
}: {
  session: Session;
  csrf: string;
  previewApi: boolean;
  catalog: CatalogResource;
  blocked: boolean;
  active: boolean;
  abortControl: ReactNode;
  onAccepted: (turn: Turn) => void;
  onRecovery: (error: ConsoleApiError) => void;
  onSync: () => void;
}) {
  const [draft, setDraft] = useState(emptyDraft);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<unknown>();
  const current = useRef(draft);
  const sending = useRef(false);
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    current.current = loadDraft(session.id);
    setDraft(current.current);
    return () => {
      mounted.current = false;
    };
  }, [session.id]);

  function update(change: Partial<Draft>) {
    const value = { ...current.current, ...change };
    current.current = value;
    saveDraft(session.id, value);
    if (mounted.current) setDraft(value);
  }

  function payload(value: Draft) {
    return {
      text: value.text,
      ...(value.model.trim() && { model: value.model.trim() }),
      ...(value.agent.trim() && { agent: value.agent.trim() }),
    };
  }

  function canReplay(value: Draft) {
    return (
      value.attempt !== undefined &&
      Date.now() - value.attempt.at < idempotencyAge &&
      value.attempt.body === JSON.stringify(payload(value))
    );
  }

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const snapshot = current.current;
    if (blocked || sending.current || (active && !canReplay(snapshot))) return;
    const parsed = SendMessageRequestSchema.safeParse(payload(snapshot));
    if (!snapshot.text.trim() || !parsed.success) {
      setFailure(
        Object.assign(new Error('指示とモデル（provider/model）を確認してください。'), {
          name: 'FormError',
        }),
      );
      return;
    }
    const body = JSON.stringify(parsed.data);
    const previous = snapshot.attempt;
    const same = previous?.body === body;
    const expired = same && Date.now() - previous.at >= idempotencyAge;
    if (
      expired &&
      !window.confirm('再送できる期限を過ぎました。この指示を新しい Turn として送信しますか？')
    )
      return;
    const attempt =
      same && !expired ? previous : { body, key: crypto.randomUUID(), at: Date.now() };
    update({ attempt });
    sending.current = true;
    setPending(true);
    setFailure(undefined);
    try {
      const turn = await writeApi<Turn>(
        'POST',
        `${sessionPath(session.id)}/messages`,
        csrf,
        body,
        attempt.key,
      );
      const latest = mounted.current ? current.current : loadDraft(session.id);
      if (latest.attempt?.key === attempt.key) {
        const change = {
          ...latest,
          text: latest.text === snapshot.text ? '' : latest.text,
          attempt: undefined,
        };
        if (mounted.current) update(change);
        else saveDraft(session.id, change);
      }
      if (mounted.current) onAccepted(turn);
    } catch (error) {
      if (mounted.current) {
        if (!uncertain(error)) update({ attempt: undefined });
        if (error instanceof ConsoleApiError && error.status === 409) onSync();
        if (error instanceof ConsoleApiError && error.code === 'SESSION_RECOVERY_REQUIRED') {
          onRecovery(error);
        } else {
          setFailure(error);
        }
      }
    } finally {
      sending.current = false;
      if (mounted.current) setPending(false);
    }
  }

  const replay = canReplay(draft);
  const canSend = !blocked && !pending && Boolean(draft.text.trim()) && (!active || replay);
  const model = draft.model.trim() || session.model || catalog.value?.defaults.model;
  const agent = draft.agent.trim() || session.agent || catalog.value?.defaults.agent;
  const modelLabel = catalog.value?.models.find((item) => item.id === model)?.label ?? model;
  const agentLabel = catalog.value?.agents.find((item) => item.id === agent)?.label ?? agent;

  function onPromptKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (
      event.key !== 'Enter' ||
      event.shiftKey ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.nativeEvent.isComposing ||
      event.nativeEvent.keyCode === 229
    )
      return;
    event.preventDefault();
    if (canSend && !event.repeat) event.currentTarget.form?.requestSubmit();
  }

  return (
    <form className="composer" onSubmit={send}>
      <div className="conversation">
        {failure !== undefined && (
          <p className="notice danger" role="alert">
            {errorText(failure)}
          </p>
        )}
        {active && !replay && (
          <p className="small">次の指示を下書きできます。送信は Turn の終了後に行えます。</p>
        )}
        <label className="sr-only" htmlFor="prompt">
          OpenCode への指示
        </label>
        <textarea
          id="prompt"
          value={draft.text}
          onChange={(event) => update({ text: event.target.value })}
          onKeyDown={onPromptKeyDown}
          aria-describedby="prompt-keys"
          maxLength={32000}
          rows={3}
          placeholder="OpenCode への指示を入力…"
        />
        <span id="prompt-keys" className="sr-only">
          Enter で送信、Shift + Enter で改行
        </span>
        <div className="composer-actions">
          <details className="composer-options">
            <summary>
              <span>
                モデル <strong>{modelLabel || '既定'}</strong>
              </span>
              <span>
                エージェント <strong>{agentLabel || '既定'}</strong>
              </span>
            </summary>
            {previewApi ? (
              <ModelAgentFields
                catalog={catalog}
                selection={draft}
                defaults={{ model: session.model, agent: session.agent }}
                disabled={pending}
                update={update}
              />
            ) : (
              <div className="composer-settings">
                <label>
                  モデル
                  <input
                    value={draft.model}
                    onChange={(event) => update({ model: event.target.value })}
                    placeholder={session.model || 'provider/model'}
                  />
                </label>
                <label>
                  エージェント
                  <input
                    value={draft.agent}
                    onChange={(event) => update({ agent: event.target.value })}
                    placeholder={session.agent || '既定'}
                  />
                </label>
              </div>
            )}
            {(draft.model || draft.agent) && (
              <button
                type="button"
                className="button quiet"
                onClick={() => update({ model: '', agent: '' })}
              >
                セッションの既定値に戻す
              </button>
            )}
          </details>
          <div className="composer-submit">
            {abortControl}
            <button className="button primary" disabled={!canSend}>
              {pending ? '送信中…' : replay ? '送信を再試行 ↑' : '送信 ↑'}
            </button>
          </div>
        </div>
      </div>
    </form>
  );
}
