'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { TURN_TERMINAL_STATUSES } from '@cloud-opencode/contracts/public-api';
import type { Message, MessageList, Session, Turn } from '@cloud-opencode/contracts/public-api';
import { apiQuery, ConsoleApiError, errorText, sessionPath } from '../api';
import type { StoredHistory } from '../proposed-api';
import { Composer } from '../chat/composer';
import { ResponseMarkdown } from '../chat/response-markdown';
import { chronologicalMessages, chronologicalTurns, messageText } from '../chat/history';
import { assistantMessages } from '../chat/history';
import { useTurnStream } from '../chat/use-turn-stream';
import { Modal } from './dialog';
import {
  dateTime,
  failures,
  mergeById,
  runtimeStates,
  sessionHref,
  titleOf,
  turnStatuses,
} from './presentation';
import { useLifecycle } from './lifecycle';
import { SessionActions } from './session-actions';
import { useSessionData } from './session-data';
import { Phase } from './session-list';
import { TurnChanges } from './turn-changes';
import type { CatalogResource } from './model-agent-fields';

function Bubble({ text, user = false }: { text: string; user?: boolean }) {
  return user ? (
    <div className="user-message">
      <span className="sr-only">あなた</span>
      {text}
    </div>
  ) : (
    <article className="assistant-message">
      <span className="assistant-mark" aria-hidden="true">
        O
      </span>
      <div>
        <p className="assistant-name">OpenCode</p>
        <ResponseMarkdown text={text} />
      </div>
    </article>
  );
}

export function SessionView({
  id,
  turnId,
  csrf,
  previewApi,
  catalog,
  onSession,
  refreshList,
  mobile,
  detailsOpen,
  toggleDetails,
  closeDetails,
}: {
  id: string;
  turnId?: string;
  csrf: string;
  previewApi: boolean;
  catalog: CatalogResource;
  onSession: (session: Session) => void;
  refreshList: () => void;
  mobile: boolean;
  detailsOpen: boolean;
  toggleDetails: () => void;
  closeDetails: () => void;
}) {
  const router = useRouter();
  const data = useSessionData(id, turnId, onSession);
  const { session } = data;
  const [accepted, setAccepted] = useState<Turn>();
  const [recovery, setRecovery] = useState<ConsoleApiError>();
  const [messages, setMessages] = useState<Message[]>([]);
  const [historyCursor, setHistoryCursor] = useState<string | null>(null);
  const [historyLoaded, setHistoryLoaded] = useState(false);
  const [historyPending, setHistoryPending] = useState(false);
  const [historyError, setHistoryError] = useState<unknown>();
  const [historyAvailability, setHistoryAvailability] = useState<StoredHistory['availability']>();
  const [historyUsesStored, setHistoryUsesStored] = useState(previewApi);
  const historyRequest = useRef<AbortController | null>(null);
  const [detailsView, setDetailsView] = useState<'runtime' | 'changes'>('runtime');
  const conversation = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const [atLatest, setAtLatest] = useState(true);
  useEffect(
    () => () => {
      historyRequest.current?.abort();
      historyRequest.current = null;
    },
    [],
  );

  const recentTurn = accepted && data.turns.find((turn) => turn.id === accepted.id);
  const unconfirmedActive =
    accepted && !TURN_TERMINAL_STATUSES.has(recentTurn?.status ?? accepted.status);
  const activeId = session?.activeTurnId ?? (unconfirmedActive ? accepted?.id : undefined);
  const turns = chronologicalTurns(data.turns);
  const selected = turns.find((turn) => turn.id === (turnId ?? activeId ?? turns.at(-1)?.id));

  useEffect(() => {
    if (!unconfirmedActive) return;
    const timer = window.setInterval(() => void data.refreshTurns(), 2500);
    return () => window.clearInterval(timer);
  }, [data.refreshTurns, unconfirmedActive]);

  const streamTurnId = turnId ?? activeId ?? selected?.id;
  const syncTurn = useCallback(
    (turn: Turn) => {
      data.applyTurn(turn);
      if (TURN_TERMINAL_STATUSES.has(turn.status)) void data.refresh();
    },
    [data.applyTurn, data.refresh],
  );
  const stream = useTurnStream(id, streamTurnId, syncTurn);
  const connection = streamTurnId ? stream.snapshots.get(streamTurnId) : undefined;
  const activeTurn = turns.find((turn) => turn.id === activeId);
  const deleting = session?.phase === 'deleting';
  const onDeleted = useCallback(() => {
    closeDetails();
    refreshList();
    router.replace('/sessions');
  }, [closeDetails, refreshList, router]);
  const lifecycle = useLifecycle({
    id,
    csrf,
    applySession: data.adoptSession,
    applyTurn: data.applyTurn,
    refresh: data.refresh,
    refreshList,
    onDeleted,
    onRecovery: setRecovery,
  });

  const sessionRemoved =
    data.sessionError instanceof ConsoleApiError && data.sessionError.code === 'SESSION_NOT_FOUND';
  useEffect(() => {
    if (deleting && sessionRemoved) onDeleted();
  }, [deleting, onDeleted, sessionRemoved]);

  const selectedId = selected?.id;
  useEffect(() => {
    if (!turnId || selectedId !== turnId) return;
    follow.current = false;
    document.getElementById(turnId)?.scrollIntoView({ block: 'nearest' });
  }, [selectedId, turnId]);

  useLayoutEffect(() => {
    const region = conversation.current;
    if (region && follow.current) region.scrollTop = region.scrollHeight;
  });

  const readHistory = useCallback(
    async (cursor?: string, stored = previewApi) => {
      if (historyRequest.current) return;
      const abort = new AbortController();
      historyRequest.current = abort;
      setHistoryPending(true);
      setHistoryError(undefined);
      try {
        const page = await apiQuery<MessageList | StoredHistory>(
          `${sessionPath(id)}/messages`,
          { order: 'desc', cursor, limit: '25', runtime: stored ? 'never' : undefined },
          abort.signal,
        );
        if (abort.signal.aborted) return;
        setMessages((before) => mergeById(before, page.items));
        setHistoryUsesStored(stored);
        setHistoryAvailability('availability' in page ? page.availability : undefined);
        setHistoryCursor(page.nextCursor);
        setHistoryLoaded(true);
        if (!stored) {
          void data.refresh();
          void data.refreshTurns();
        }
      } catch (error) {
        if (abort.signal.aborted) return;
        if (
          !stored &&
          error instanceof ConsoleApiError &&
          error.code === 'SESSION_RECOVERY_REQUIRED'
        )
          setRecovery(error);
        else setHistoryError(error);
        if (!stored) void data.refresh();
      } finally {
        if (historyRequest.current === abort) historyRequest.current = null;
        if (!abort.signal.aborted) setHistoryPending(false);
      }
    },
    [data.refresh, data.refreshTurns, id, previewApi],
  );

  const readStoredOnOpen = previewApi && Boolean(session?.opencodeSessionId) && !deleting;
  useEffect(() => {
    if (readStoredOnOpen) void readHistory();
  }, [readHistory, readStoredOnOpen]);

  if (!session) {
    return (
      <main className="empty-page">
        <div>
          <h1 id="chat-title" tabIndex={-1}>
            {data.sessionError !== undefined ? 'セッションを開けません' : 'セッションを読み込み中…'}
          </h1>
          {data.sessionError !== undefined && <p role="alert">{errorText(data.sessionError)}</p>}
          {data.sessionError !== undefined && (
            <button className="button" onClick={() => void data.refresh()}>
              再試行
            </button>
          )}{' '}
          <Link href="/sessions">セッション一覧</Link>
        </div>
      </main>
    );
  }

  const historyStartsRuntime =
    session.runtime.state === 'stopped' && session.opencodeSessionId !== null;
  const historyCanUseRuntime =
    historyAvailability === 'partial' ||
    historyAvailability === 'unavailable' ||
    (previewApi && historyError !== undefined);
  const canonical = new Map(messages.map((message) => [message.id, message]));
  const assigned = new Set(
    turns.flatMap((turn) => [
      turn.opencodeUserMessageId,
      ...turn.opencodeAssistantMessageIds,
      ...(stream.snapshots.get(turn.id)?.projection.text.keys() ?? []),
    ]),
  );
  const standalone = chronologicalMessages(messages.filter((message) => !assigned.has(message.id)));
  const turnEntries = turns.map((turn) => ({
    at: Date.parse(turn.createdAt),
    turn,
    message: undefined,
  }));
  const messageEntries = standalone.map((message) => ({
    at: message.time.created,
    turn: undefined,
    message,
  }));
  const entries = [...turnEntries, ...messageEntries].sort((a, b) => a.at - b.at);

  const runtimeDetails = (
    <>
      <section>
        <h3>Runtime</h3>
        <dl className="facts">
          <dt>状態</dt>
          <dd>{runtimeStates[session.runtime.state]}</dd>
          <dt>世代</dt>
          <dd>{session.runtime.generation ?? '—'}</dd>
          <dt>Sandbox</dt>
          <dd className="mono">{session.runtime.sandboxSessionId ?? '—'}</dd>
          <dt>起動時刻</dt>
          <dd>{dateTime(session.runtime.startedAt)}</dd>
          <dt>最終アクティビティ</dt>
          <dd>{dateTime(session.runtime.lastActivityAt)}</dd>
          <dt>OpenCode</dt>
          <dd>{session.runtime.opencodeVersion ?? '—'}</dd>
          <dt>アイドル停止予定</dt>
          <dd>{dateTime(session.runtime.idleDeadline)}</dd>
        </dl>
      </section>
      <section>
        <h3>Drive</h3>
        <dl className="facts">
          <dt>Drive ID</dt>
          <dd className="mono">{session.volume.id}</dd>
          <dt>容量</dt>
          <dd>{session.volume.sizeGiB == null ? '—' : `${session.volume.sizeGiB} GiB`}</dd>
          <dt>有効期限</dt>
          <dd>{dateTime(session.volume.expiresAt)}</dd>
          <dt>最終保存</dt>
          <dd>{dateTime(session.volume.lastPersistedAt)}</dd>
        </dl>
      </section>
      <section>
        <h3>Turn 履歴</h3>
        {turnId && (
          <Link
            className="record"
            href={sessionHref(id)}
            onClick={mobile ? closeDetails : undefined}
          >
            最新の Turn に戻る
          </Link>
        )}
        <ul className="records">
          {[...turns].reverse().map((turn) => (
            <li key={turn.id}>
              <Link
                className="record"
                href={sessionHref(id, turn.id)}
                onClick={mobile ? closeDetails : undefined}
                aria-current={selected?.id === turn.id ? 'true' : undefined}
              >
                <strong>{turn.inputText.slice(0, 80)}</strong>
                <span className="record-meta">
                  {turnStatuses[turn.status]} · {dateTime(turn.createdAt)}
                </span>
              </Link>
            </li>
          ))}
        </ul>
        {data.hasMore && (
          <button
            className="button"
            disabled={data.loadingMore}
            onClick={() => void data.moreTurns()}
          >
            以前の Turn
          </button>
        )}
      </section>
      <SessionActions session={session} active={Boolean(activeId)} lifecycle={lifecycle} />
    </>
  );

  const detail = (
    <>
      {previewApi && (
        <div className="detail-switch" role="group" aria-label="詳細パネルの表示">
          <button
            type="button"
            className="button"
            aria-pressed={detailsView === 'runtime'}
            onClick={() => setDetailsView('runtime')}
          >
            実行情報
          </button>
          <button
            type="button"
            className="button"
            aria-pressed={detailsView === 'changes'}
            onClick={() => setDetailsView('changes')}
          >
            変更差分
          </button>
        </div>
      )}
      {previewApi && detailsView === 'changes' ? (
        <TurnChanges key={selectedId} sessionId={id} turn={selected} />
      ) : (
        runtimeDetails
      )}
    </>
  );

  return (
    <>
      <main className="chat">
        <header className="chat-head">
          <div className="chat-title">
            <h1 id="chat-title" tabIndex={-1}>
              {titleOf(session)}
            </h1>
            {session.environment && (
              <p className="small">Environment · {session.environment.name}</p>
            )}
            {session.repository && <p className="small">リポジトリ · {session.repository.name}</p>}
            {session.source && (
              <p className="small mono">
                {session.source.url}
                {session.source.ref && ` · ${session.source.ref}`}
              </p>
            )}
          </div>
          <Phase phase={session.phase} />
          {session.opencodeSessionId && (
            <button
              className="button"
              disabled={historyPending || deleting}
              onClick={() => void readHistory()}
            >
              {historyPending
                ? '履歴を読み込み中…'
                : previewApi
                  ? '履歴を更新'
                  : historyStartsRuntime
                    ? '起動して履歴を読む'
                    : '会話履歴を取得'}
            </button>
          )}
          {previewApi && selected && (
            <button
              type="button"
              className="button quiet"
              onClick={() => {
                setDetailsView('changes');
                if (!detailsOpen) toggleDetails();
              }}
            >
              差分を表示
            </button>
          )}
          <button
            className="button quiet"
            onClick={toggleDetails}
            aria-haspopup={mobile ? 'dialog' : undefined}
            aria-expanded={detailsOpen}
            aria-controls={mobile ? undefined : 'execution-details'}
          >
            詳細
          </button>
          {!previewApi && historyStartsRuntime && (
            <p className="small history-note">会話履歴の取得には Runtime の起動が必要です。</p>
          )}
        </header>
        <div
          className="messages"
          tabIndex={0}
          aria-label="会話"
          ref={conversation}
          onScroll={(event) => {
            const area = event.currentTarget;
            follow.current = area.scrollHeight - area.scrollTop - area.clientHeight < 56;
            setAtLatest(follow.current);
          }}
        >
          <div className="conversation">
            {session.phase === 'provisioning' && (
              <p className="notice" role="status">
                Drive を割り当てています。
              </p>
            )}
            {deleting && (
              <p className="notice" role="status">
                セッションを削除しています。
              </p>
            )}
            {data.sessionError !== undefined && (
              <p className="notice danger" role="alert">
                {errorText(data.sessionError)}
              </p>
            )}
            {data.turnError !== undefined && (
              <div className="notice danger" role="alert">
                {errorText(data.turnError)}{' '}
                <button className="button" onClick={() => void data.refreshTurns()}>
                  Turn 一覧を再取得
                </button>
              </div>
            )}
            {historyError !== undefined && (
              <p className="notice danger" role="alert">
                {errorText(historyError)}
              </p>
            )}
            {historyAvailability && historyAvailability !== 'complete' && (
              <p className="small" role="status">
                {historyAvailability === 'partial'
                  ? '保存済みの履歴の一部を表示しています。'
                  : '保存済みの履歴を取得できません。'}
              </p>
            )}
            {previewApi && historyCanUseRuntime && (
              <button
                className="button"
                disabled={historyPending || deleting}
                onClick={() => void readHistory(undefined, false)}
              >
                {historyStartsRuntime ? 'Runtime を起動して履歴を読む' : 'Runtime から履歴を取得'}
              </button>
            )}
            {lifecycle.notice && (
              <p className="notice" role="status">
                {lifecycle.notice}
              </p>
            )}
            {lifecycle.error !== undefined && (
              <p className="notice danger" role="alert">
                {errorText(lifecycle.error)}
              </p>
            )}
            {recovery && (
              <p className="notice danger" role="alert">
                {errorText(recovery)}
              </p>
            )}
            {historyLoaded &&
              !messages.length &&
              !turns.length &&
              historyAvailability !== 'unavailable' && (
                <p className="small" role="status">
                  保存済みの会話はありません。
                </p>
              )}
            {historyCursor && (
              <button
                className="button"
                disabled={historyPending || deleting}
                onClick={() => {
                  follow.current = false;
                  void readHistory(historyCursor, historyUsesStored);
                }}
              >
                以前の会話を取得
              </button>
            )}
            {entries.length === 0 && (
              <p className="empty-chat">最初の指示を入力すると、ここに会話が表示されます。</p>
            )}
            {entries.map(({ message, turn }) => {
              if (message)
                return (
                  <Bubble
                    key={message.id}
                    text={messageText(message)}
                    user={message.type === 'user'}
                  />
                );
              const item = turn!;
              const canonicalUser = canonical.get(item.opencodeUserMessageId);
              const projection = stream.snapshots.get(item.id)?.projection;
              const assistants = assistantMessages(item, canonical, projection);
              const status =
                projection?.status && TURN_TERMINAL_STATUSES.has(projection.status)
                  ? projection.status
                  : item.status === 'aborting' || TURN_TERMINAL_STATUSES.has(item.status)
                    ? item.status
                    : (projection?.status ?? item.status);
              const failure = projection?.reason ?? item.failureReason;
              return (
                <section key={item.id} id={item.id} className="turn" aria-label={`Turn ${item.id}`}>
                  <Bubble user text={canonicalUser ? messageText(canonicalUser) : item.inputText} />
                  {assistants.map((assistant) => (
                    <Bubble key={assistant.id} text={assistant.text} />
                  ))}
                  {projection && projection.tools.size > 0 && (
                    <details className="toolbox">
                      <summary>ツールの進捗（{projection.tools.size}）</summary>
                      <ul>
                        {[...projection.tools].map(([key, tool]) => {
                          const label = (
                            <>
                              <span className="mono">{tool.name}</span>
                              {tool.path && <code className="tool-path">{tool.path}</code>}
                              <span className="tool-status">{tool.status}</span>
                            </>
                          );
                          return (
                            <li key={key}>
                              {tool.error || tool.output ? (
                                <details>
                                  <summary>{label}</summary>
                                  {tool.error && <p className="danger tool-error">{tool.error}</p>}
                                  {tool.output && <pre className="tool-output">{tool.output}</pre>}
                                </details>
                              ) : (
                                <div>{label}</div>
                              )}
                            </li>
                          );
                        })}
                      </ul>
                    </details>
                  )}
                  {projection?.progress && !TURN_TERMINAL_STATUSES.has(status) && (
                    <p className="small" role="status">
                      {projection.progress}
                    </p>
                  )}
                  <p className="small turn-summary" role="status">
                    {turnStatuses[status]} · {dateTime(item.createdAt)}
                    {projection?.seq != null && (
                      <span aria-hidden="true"> · seq {projection.seq}</span>
                    )}
                  </p>
                  {failure && <p className="notice danger">{failures[failure]}</p>}
                </section>
              );
            })}
            {connection?.connection === 'reconnecting' && (
              <div className="notice" role="status">
                接続が途切れました。実行は続いています。{' '}
                <button className="button" onClick={stream.reconnect}>
                  今すぐ再接続
                </button>
              </div>
            )}
            {connection?.connection === 'expired' && (
              <p className="notice" role="status">
                {errorText(connection.error)}
              </p>
            )}
            {connection?.connection === 'error' && (
              <div className="notice danger" role="alert">
                {errorText(connection.error)}{' '}
                <button className="button" onClick={stream.reconnect}>
                  今すぐ再接続
                </button>
              </div>
            )}
          </div>
        </div>
        {!atLatest && (
          <button
            className="button latest"
            onClick={() => {
              follow.current = true;
              setAtLatest(true);
              if (conversation.current)
                conversation.current.scrollTop = conversation.current.scrollHeight;
            }}
          >
            最新へ ↓
          </button>
        )}
        <Composer
          session={session}
          csrf={csrf}
          previewApi={previewApi}
          catalog={catalog}
          active={Boolean(activeId)}
          abortControl={
            activeId &&
            !deleting && (
              <button
                type="button"
                className="button danger"
                disabled={Boolean(
                  lifecycle.pending ||
                  activeTurn?.status === 'aborting' ||
                  (activeTurn && TURN_TERMINAL_STATUSES.has(activeTurn.status)),
                )}
                onClick={() => void lifecycle.abort(activeId)}
              >
                {activeTurn?.status === 'aborting' ? '中断処理中' : 'Turn を中断'}
              </button>
            )
          }
          blocked={Boolean(
            deleting || recovery || lifecycle.pending || session.phase === 'stopping',
          )}
          onAccepted={(turn) => {
            setAccepted(turn);
            data.applyTurn(turn);
            void data.refresh();
            refreshList();
            if (turnId) router.replace(sessionHref(id));
          }}
          onRecovery={setRecovery}
          onSync={() => void data.refresh()}
        />
      </main>
      <aside
        id="execution-details"
        className="details"
        aria-label="実行の詳細"
        hidden={mobile || !detailsOpen}
      >
        {!mobile && detailsOpen && (
          <>
            <h2>実行の詳細</h2>
            {detail}
          </>
        )}
      </aside>
      {mobile && detailsOpen && (
        <Modal title="実行の詳細" onClose={closeDetails}>
          <div className="details-content">
            {lifecycle.notice && (
              <p className="notice" role="status">
                {lifecycle.notice}
              </p>
            )}
            {lifecycle.error !== undefined && (
              <p className="notice danger" role="alert">
                {errorText(lifecycle.error)}
              </p>
            )}
            {detail}
          </div>
          <div className="dialog-actions">
            <button className="button" onClick={closeDetails}>
              閉じる
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}
