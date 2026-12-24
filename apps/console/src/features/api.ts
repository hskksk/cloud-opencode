export class ConsoleApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly requestId?: string,
    readonly retryAt?: number,
  ) {
    super(code);
    this.name = 'ConsoleApiError';
  }
}

let rateLimitedUntil = 0;
export const signInRequiredEvent = 'console:sign-in-required';
export const signOutEvent = 'console:sign-out';

export function endpoint(path: string, query?: Record<string, string | undefined>) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined) params.set(key, value);
  }
  return `/api/control/${path}${params.size ? `?${params}` : ''}`;
}

export function sessionPath(sessionId: string) {
  return `sessions/${encodeURIComponent(sessionId)}`;
}

export async function requestApi(path: string, init: RequestInit = {}) {
  init.signal?.throwIfAborted();
  if (rateLimitedUntil > Date.now()) {
    throw new ConsoleApiError(429, 'RATE_LIMITED', undefined, rateLimitedUntil);
  }
  const response =
    typeof document !== 'undefined' && document.querySelector('[data-console-mock]')
      ? (await import('../mock/api')).requestMock(path, init)
      : await fetch(endpoint(path), { ...init, cache: 'no-store' });
  if (response.ok) return response;

  const problem: { code?: string; requestId?: string } =
    (await response.json().catch(() => null)) ?? {};
  if (response.status === 401 && typeof window !== 'undefined') {
    window.dispatchEvent(new Event(signInRequiredEvent));
  }
  let retryAt: number | undefined;
  if (response.status === 429) {
    const retryAfter = response.headers.get('retry-after');
    const timestamp =
      retryAfter && /^\d+$/.test(retryAfter)
        ? Date.now() + Number(retryAfter) * 1000
        : Date.parse(retryAfter ?? '');
    retryAt = Number.isFinite(timestamp) ? Math.max(Date.now(), timestamp) : Date.now() + 1000;
    rateLimitedUntil = Math.max(rateLimitedUntil, retryAt);
  }
  throw new ConsoleApiError(
    response.status,
    problem.code ?? 'NETWORK_ERROR',
    problem.requestId,
    retryAt,
  );
}

export async function apiJson<T>(path: string, init?: RequestInit): Promise<T> {
  return (await requestApi(path, init)).json() as Promise<T>;
}

export function apiQuery<T>(
  path: string,
  query: Record<string, string | undefined>,
  signal?: AbortSignal,
) {
  const url = endpoint(path, query);
  return apiJson<T>(url.slice('/api/control/'.length), { signal });
}

export type WriteMethod = 'POST' | 'PATCH' | 'PUT' | 'DELETE';

export function writeApi<T>(
  method: WriteMethod,
  path: string,
  csrf: string,
  body?: string,
  key?: string,
) {
  const headers = new Headers({ 'X-Console-CSRF': csrf });
  if (body !== undefined) headers.set('Content-Type', 'application/json');
  if (key !== undefined) headers.set('Idempotency-Key', key);
  return apiJson<T>(path, { method, headers, body });
}

export function uncertain(error: unknown) {
  return (
    !(error instanceof ConsoleApiError) ||
    error.status >= 500 ||
    error.status === 429 ||
    error.code === 'CONSOLE_SIGN_IN_REQUIRED'
  );
}

const errors: Record<string, string> = {
  CONSOLE_SIGN_IN_REQUIRED: 'ログインの期限が切れました。',
  CONTROL_PLANE_UNAUTHORIZED: 'Control Plane の API キーを運用者に確認してください。',
  CONTROL_PLANE_UNAVAILABLE: 'Control Plane に接続できません。時間をおいて再試行してください。',
  SESSION_NOT_FOUND: 'セッションが見つかりません。',
  PRESET_NOT_FOUND: '登録設定が見つかりません。一覧から選び直してください。',
  PRESET_LIMIT_REACHED: '登録の上限に達しました。登録を削除してから追加してください。',
  TURN_NOT_FOUND: 'Turn が見つかりません。',
  SESSION_BUSY: 'Turn が実行中です。終端を待ってから再試行してください。',
  NO_ACTIVE_TURN: '対象の Turn はすでに終了しています。',
  SESSION_DELETING: 'このセッションは削除中です。',
  RUNTIME_STOPPING: 'Runtime の停止が完了するまでお待ちください。',
  RUNTIME_START_FAILED: 'Runtime を起動できませんでした。実行環境を確認してください。',
  SESSION_RECOVERY_REQUIRED:
    'セッションの復旧が必要です。リクエスト ID を運用者に共有してください。',
  REPOSITORY_NOT_ALLOWED: 'GitHub URL と、オーナーのリポジトリ許可リストを確認してください。',
  VOLUME_EXPIRED: 'Drive を利用できません。運用者に確認してください。',
  IDEMPOTENCY_CONFLICT: 'この操作キーは別の内容に使用されています。',
  INVALID_REQUEST: '入力内容を確認してください。',
  INVALID_CURSOR: '取得位置が無効です。先頭から読み直してください。',
  JOURNAL_EXPIRED: 'イベントの保持期限が切れています。会話履歴から応答を取得できます。',
  RATE_LIMITED: 'リクエストが集中しています。',
};

export function errorText(error: unknown) {
  if (error instanceof ConsoleApiError) {
    const text = errors[error.code] ?? '操作に失敗しました。';
    const retry = error.retryAt
      ? ` ${new Intl.DateTimeFormat('ja-JP', { timeStyle: 'medium' }).format(error.retryAt)} 以降に再試行してください。`
      : '';
    return `${text}${retry}${error.requestId ? ` リクエスト ID ${error.requestId}` : ''}`;
  }
  return error instanceof Error && error.name === 'FormError'
    ? error.message
    : '通信に失敗しました。再試行してください。';
}
