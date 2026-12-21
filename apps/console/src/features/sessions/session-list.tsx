'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import type {
  Session,
  SessionList as Page,
  SessionPhase,
} from '@cloud-opencode/contracts/public-api';
import { apiQuery, errorText } from '../api';
import { dateTime, mergeById, phases, sessionHref, titleOf } from './presentation';

export function Phase({ phase }: { phase: SessionPhase }) {
  return <span className={`badge ${phase}`}>{phases[phase]}</span>;
}

export function SessionList({
  selected,
  current,
  revision,
  onCreate,
  onSelect,
}: {
  selected?: string;
  current?: Session;
  revision: number;
  onCreate: () => void;
  onSelect: () => void;
}) {
  const [phase, setPhase] = useState<SessionPhase | ''>('');
  const [items, setItems] = useState<Session[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState<unknown>();
  const [retry, setRetry] = useState(0);
  const active = useRef<AbortController | null>(null);

  useEffect(() => {
    const abort = new AbortController();
    active.current = abort;
    setLoading(true);
    setFailure(undefined);
    void apiQuery<Page>('sessions', { phase: phase || undefined, limit: '25' }, abort.signal)
      .then((page) => {
        if (abort.signal.aborted) return;
        setItems(page.items);
        setCursor(page.nextCursor);
      })
      .catch((error: unknown) => {
        if (!abort.signal.aborted) setFailure(error);
      })
      .finally(() => {
        if (!abort.signal.aborted) {
          setLoading(false);
          active.current = null;
        }
      });
    return () => {
      abort.abort();
      active.current?.abort();
      active.current = null;
    };
  }, [phase, retry, revision]);

  async function more() {
    if (!cursor || active.current) return;
    const abort = new AbortController();
    active.current = abort;
    setLoading(true);
    setFailure(undefined);
    try {
      const page = await apiQuery<Page>(
        'sessions',
        { phase: phase || undefined, cursor, limit: '25' },
        abort.signal,
      );
      if (abort.signal.aborted) return;
      setItems((before) => mergeById(before, page.items));
      setCursor(page.nextCursor);
    } catch (error) {
      if (!abort.signal.aborted) setFailure(error);
    } finally {
      if (!abort.signal.aborted) {
        active.current = null;
        setLoading(false);
      }
    }
  }

  return (
    <>
      <button className="button primary full" onClick={onCreate}>
        ＋ 新しいセッション
      </button>
      <div className="field filter">
        <label htmlFor="phase">状態で絞り込む</label>
        <select
          id="phase"
          value={phase}
          onChange={(event) => {
            setItems([]);
            setCursor(null);
            setPhase(event.currentTarget.value as SessionPhase | '');
          }}
        >
          <option value="">すべて</option>
          {Object.entries(phases).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </div>
      {loading && items.length === 0 && (
        <p className="small" role="status">
          一覧を読み込み中…
        </p>
      )}
      {failure !== undefined && (
        <p className="notice danger" role="alert">
          {errorText(failure)}{' '}
          <button className="button" onClick={() => setRetry((value) => value + 1)}>
            一覧を再取得
          </button>
        </p>
      )}
      {!loading && failure === undefined && items.length === 0 && (
        <p className="small">セッションがありません。</p>
      )}
      <ul className="records">
        {items
          .map((entry) => (current?.id === entry.id ? current : entry))
          .filter((entry) => !phase || phase === entry.phase)
          .map((session) => (
            <li key={session.id}>
              <Link
                className="record"
                href={sessionHref(session.id)}
                aria-current={selected === session.id ? 'page' : undefined}
                onClick={onSelect}
              >
                <strong>{titleOf(session)}</strong>
                <span className="record-meta">
                  <Phase phase={session.phase} />
                  <time dateTime={session.updatedAt}>{dateTime(session.updatedAt)}</time>
                </span>
              </Link>
            </li>
          ))}
      </ul>
      {cursor && (
        <button className="button full" disabled={loading} onClick={() => void more()}>
          {loading ? '読み込み中…' : '次のセッションを表示'}
        </button>
      )}
    </>
  );
}
