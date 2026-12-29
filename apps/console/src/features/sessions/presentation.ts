import type {
  FailureReason,
  RuntimeState,
  SessionResponse as Session,
  SessionPhase,
  TurnStatus,
} from '@cloud-opencode/contracts/public-api';

export const phases: Record<SessionPhase, string> = {
  provisioning: 'Drive 割り当て中',
  stopped: '停止中',
  starting: '起動中',
  idle: '待機中',
  busy: '実行中',
  stopping: '停止処理中',
  deleting: '削除中',
  error: '要確認',
};

export const turnStatuses: Record<TurnStatus, string> = {
  pending: '受付済み',
  running: '実行中',
  aborting: '中断処理中',
  completed: '完了',
  failed: '失敗',
  aborted: '中断済み',
};

export const runtimeStates: Record<RuntimeState, string> = {
  stopped: '停止中',
  starting: '起動中',
  ready: '待機中',
  busy: '実行中',
  stopping: '停止処理中',
  error: '要確認',
};

export const failures: Record<FailureReason, string> = {
  runtime_start_failed: 'Runtime を起動できませんでした。',
  runtime_crashed: 'Runtime が異常終了しました。',
  runtime_lifetime_exceeded: 'Runtime の最大実行時間に達しました。',
  llm_error: 'モデルの応答中にエラーが発生しました。',
  turn_timeout: 'Turn が制限時間に達しました。',
  journal_sync_failed: 'イベントの保存に失敗しました。',
  repository_clone_failed:
    'リポジトリを clone できませんでした。URL・ref・許可リストを確認して、新しいセッションを作成してください。',
  internal_error: '実行中にエラーが発生しました。',
};

export function titleOf(session: Session) {
  return session.title?.trim() || session.id.slice(0, 12);
}

export function dateTime(value: string | number | null | undefined) {
  if (value == null) return '—';
  const date = new Date(value);
  return Number.isNaN(date.valueOf())
    ? '—'
    : new Intl.DateTimeFormat('ja-JP', { dateStyle: 'short', timeStyle: 'short' }).format(date);
}

export function sessionHref(sessionId: string, turnId?: string) {
  return `/sessions/${encodeURIComponent(sessionId)}${turnId ? `?turn=${encodeURIComponent(turnId)}` : ''}`;
}

export function mergeById<T extends { id: string }>(current: T[], incoming: T[]) {
  const items = new Map(current.map((item) => [item.id, item]));
  for (const item of incoming) items.set(item.id, item);
  return [...items.values()];
}
