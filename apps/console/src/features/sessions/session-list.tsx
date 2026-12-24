'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import type {
  Session,
  SessionList as Page,
  SessionPhase,
} from '@cloud-opencode/contracts/public-api';
import { apiQuery, errorText } from '../api';
import { matchesSessionQuery, normalizeSessionQuery } from '../proposed-api';
import { dateTime, mergeById, phases, sessionHref, titleOf } from './presentation';

export function Phase({ phase }: { phase: SessionPhase }) {
  return <span className={`badge ${phase}`}>{phases[phase]}</span>;
}

export function SessionList({
  selected,
  current,
  revision,
  query,
  previewApi,
  onQueryChange,
  onCreate,
  onSelect,
}: {
  selected?: string;
  current?: Session;
  revision: number;
  query: string;
  previewApi: boolean;
  onQueryChange: (value: string) => void;
  onCreate: () => void;
  onSelect: () => void;
}) {
  const [phase, setPhase] = useState<SessionPhase | ''>('');
  const [items, setItems] = useState<Session[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState<unknown>();
  const [retry, setRetry] = useState(0);
  const [resultFilter, setResultFilter] = useState<string>();
  const active = useRef<AbortController | null>(null);
  const search = previewApi ? query.trim() : '';
  const filter = JSON.stringify([phase, search]);
  const resultsCurrent = resultFilter === filter;

  useEffect(() => {
    const abort = new AbortController();
    active.current = abort;
    setLoading(true);
    setFailure(undefined);
    async function load() {
      try {
        const page = await apiQuery<Page>(
          'sessions',
          { phase: phase || undefined, q: search || undefined, limit: '25' },
          abort.signal,
        );
        if (abort.signal.aborted) return;
        setItems(page.items);
        setCursor(page.nextCursor);
      } catch (error) {
        if (abort.signal.aborted) return;
        setItems([]);
        setCursor(null);
        setFailure(error);
      } finally {
        if (!abort.signal.aborted) {
          setResultFilter(filter);
          setLoading(false);
          active.current = null;
        }
      }
    }
    const timer = search ? window.setTimeout(() => void load(), 200) : undefined;
    if (timer === undefined) void load();
    return () => {
      window.clearTimeout(timer);
      abort.abort();
      active.current?.abort();
      active.current = null;
    };
  }, [filter, phase, retry, revision, search]);

  async function more() {
    if (!resultsCurrent || !cursor || active.current) return;
    const abort = new AbortController();
    active.current = abort;
    setLoading(true);
    setFailure(undefined);
    try {
      const page = await apiQuery<Page>(
        'sessions',
        { phase: phase || undefined, q: search || undefined, cursor, limit: '25' },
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

  const terms = normalizeSessionQuery(query);
  const visible = (resultsCurrent ? items : [])
    .map((entry) => (current?.id === entry.id ? current : entry))
    .filter((entry) => {
      if (phase && phase !== entry.phase) return false;
      return previewApi || matchesSessionQuery(entry, terms);
    })
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));

  return (
    <>
      <button className="button primary full" onClick={onCreate}>
        ＋ 新しいセッション
      </button>
      <div className="field session-search">
        <label htmlFor="session-search">セッションを検索</label>
        <input
          id="session-search"
          type="search"
          value={query}
          maxLength={previewApi ? 120 : undefined}
          onChange={(event) => onQueryChange(event.currentTarget.value)}
          placeholder="タイトル・リポジトリ"
        />
      </div>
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
      {(!resultsCurrent || (loading && items.length === 0)) && (
        <p className="small" role="status">
          一覧を読み込み中…
        </p>
      )}
      {resultsCurrent && failure !== undefined && (
        <p className="notice danger" role="alert">
          {errorText(failure)}{' '}
          <button className="button" onClick={() => setRetry((value) => value + 1)}>
            一覧を再取得
          </button>
        </p>
      )}
      {resultsCurrent && !loading && failure === undefined && visible.length === 0 && (
        <p className="small" role="status">
          {!terms.length
            ? 'セッションがありません。'
            : cursor && !previewApi
              ? '読み込み済みのセッションに一致するものがありません。'
              : '検索に一致するセッションがありません。'}
        </p>
      )}
      <ul className="records">
        {visible.map((session) => (
          <li key={session.id}>
            <Link
              className="record"
              href={sessionHref(session.id)}
              aria-current={selected === session.id ? 'page' : undefined}
              onClick={onSelect}
            >
              <strong>{titleOf(session)}</strong>
              {session.source && (
                <span className="record-repository small">
                  {session.source.url.replace('https://github.com/', '').replace(/\.git$/, '')}
                </span>
              )}
              <span className="record-meta">
                <Phase phase={session.phase} />
                <time dateTime={session.updatedAt}>{dateTime(session.updatedAt)}</time>
              </span>
            </Link>
          </li>
        ))}
      </ul>
      {resultsCurrent && cursor && (
        <button className="button full" disabled={loading} onClick={() => void more()}>
          {loading
            ? '読み込み中…'
            : terms && !previewApi
              ? '次のページも検索'
              : '次のセッションを表示'}
        </button>
      )}
    </>
  );
}
