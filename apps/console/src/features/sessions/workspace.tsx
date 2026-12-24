'use client';

import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import { TurnIdSchema } from '@cloud-opencode/contracts/id-schemas';
import type { Session } from '@cloud-opencode/contracts/public-api';
import { signInRequiredEvent, signOutEvent } from '../api';
import { clearDrafts } from '../chat/composer';
import { CreateSession } from './create-session';
import { Modal } from './dialog';
import { useCatalog } from './model-agent-fields';
import { sessionHref } from './presentation';
import { SessionPresetManager, useSessionPresets } from './session-presets';
import { SessionList } from './session-list';
import { SessionView } from './session-view';

const narrow = '(max-width: 850px)';
function subscribe(listener: () => void) {
  const media = window.matchMedia(narrow);
  media.addEventListener('change', listener);
  return () => media.removeEventListener('change', listener);
}
function mobileSnapshot() {
  return window.matchMedia(narrow).matches;
}
function serverSnapshot() {
  return false;
}

export function Workspace({
  csrf,
  logout,
  mock,
  children,
}: {
  csrf: string;
  logout?: () => Promise<void>;
  mock?: boolean;
  children: ReactNode;
}) {
  const { sessionId } = useParams<{ sessionId?: string }>();
  const query = useSearchParams();
  const parsed = TurnIdSchema.safeParse(query.get('turn'));
  const turnId = parsed.success ? parsed.data : undefined;
  const router = useRouter();
  const mobile = useSyncExternalStore(subscribe, mobileSnapshot, serverSnapshot);
  const catalog = useCatalog(true);
  const previewApi = Boolean(mock || catalog.value);
  const [panel, setPanel] = useState<'sessions' | 'details' | null>(null);
  const [desktopDetails, setDesktopDetails] = useState(false);
  const [create, setCreate] = useState(false);
  const [managePresets, setManagePresets] = useState(false);
  const presets = useSessionPresets(create || managePresets);
  const [expired, setExpired] = useState(false);
  const [revision, setRevision] = useState(0);
  const [sessionQuery, setSessionQuery] = useState('');
  const [current, setCurrent] = useState<Session>();
  const closePanel = useCallback(() => setPanel(null), []);
  const refreshList = useCallback(() => setRevision((value) => value + 1), []);
  const onSession = useCallback((session: Session) => setCurrent(session), []);
  const detailsOpen = mobile ? panel === 'details' : desktopDetails;

  function toggleDetails() {
    if (mobile) setPanel(panel === 'details' ? null : 'details');
    else setDesktopDetails(!desktopDetails);
  }

  useEffect(() => {
    const expire = () => setExpired(true);
    window.addEventListener(signInRequiredEvent, expire);
    return () => window.removeEventListener(signInRequiredEvent, expire);
  }, []);

  if (expired) {
    const next = sessionId ? sessionHref(sessionId, turnId) : '/sessions';
    return (
      <main className="login-page">
        <section className="login-card">
          <h1>ログインの期限が切れました</h1>
          <p>もう一度ログインするとセッションに戻れます。</p>
          <Link className="button primary" href={`/login?next=${encodeURIComponent(next)}`}>
            ログイン
          </Link>
        </section>
      </main>
    );
  }

  const list = (
    <SessionList
      selected={sessionId}
      current={current}
      revision={revision}
      query={sessionQuery}
      previewApi={previewApi}
      onQueryChange={setSessionQuery}
      onCreate={() => {
        closePanel();
        setCreate(true);
      }}
      onSelect={closePanel}
    />
  );

  return (
    <>
      {children}
      <a className="skip" href="#chat-title">
        会話に移動
      </a>
      <div className="shell" data-console-mock={mock ? '' : undefined}>
        <header className="topbar">
          {mobile && (
            <button
              className="button quiet"
              onClick={() => setPanel('sessions')}
              aria-haspopup="dialog"
              aria-expanded={panel === 'sessions'}
            >
              セッション
            </button>
          )}
          <Link className="brand" href="/sessions">
            <span className="brand-mark" aria-hidden="true">
              &gt;_
            </span>
            Cloud OpenCode
          </Link>
          {mock && <span className="badge">デモモード</span>}
          <button
            className="button quiet"
            aria-haspopup="dialog"
            onClick={() => setManagePresets(true)}
          >
            登録設定
          </button>
          {logout && (
            <form
              action={logout}
              onSubmit={() => {
                window.dispatchEvent(new Event(signOutEvent));
                clearDrafts();
              }}
            >
              <button className="button quiet" type="submit">
                ログアウト
              </button>
            </form>
          )}
        </header>
        <div className={sessionId && desktopDetails ? 'workspace with-details' : 'workspace'}>
          <aside className="sidebar" aria-label="セッション">
            {!mobile && (
              <>
                <h2>セッション</h2>
                {list}
              </>
            )}
          </aside>
          {mobile && panel === 'sessions' && (
            <Modal title="セッション" onClose={closePanel}>
              {list}
              <div className="dialog-actions">
                <button className="button" onClick={closePanel}>
                  閉じる
                </button>
              </div>
            </Modal>
          )}
          {sessionId ? (
            <SessionView
              key={sessionId}
              id={sessionId}
              turnId={turnId}
              csrf={csrf}
              previewApi={previewApi}
              catalog={catalog}
              onSession={onSession}
              refreshList={refreshList}
              mobile={mobile}
              detailsOpen={detailsOpen}
              toggleDetails={toggleDetails}
              closeDetails={closePanel}
            />
          ) : (
            <main className="empty-page">
              <div>
                <h1 id="chat-title" tabIndex={-1}>
                  セッションを選択
                </h1>
                <p>一覧から会話を開くか、新しいセッションを作成できます。</p>
                <button className="button primary" onClick={() => setCreate(true)}>
                  新しいセッション
                </button>
              </div>
            </main>
          )}
        </div>
      </div>
      {create && (
        <CreateSession
          csrf={csrf}
          previewApi={previewApi}
          catalog={catalog}
          presets={presets}
          onManagePresets={() => setManagePresets(true)}
          onClose={() => setCreate(false)}
          onCreated={(value) => {
            setCreate(false);
            setCurrent(value);
            refreshList();
            router.push(sessionHref(value.id));
          }}
        />
      )}
      {managePresets && (
        <SessionPresetManager
          csrf={csrf}
          presets={presets}
          onClose={() => setManagePresets(false)}
        />
      )}
    </>
  );
}
