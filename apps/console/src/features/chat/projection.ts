import type {
  FailureReason,
  RuntimeStartingStep,
  SseEvent,
  TurnStatus,
} from '@cloud-opencode/contracts/public-api';

type ToolState = { name: string; status: '準備中' | '実行中' | '完了' | '失敗' };
export type TurnProjection = {
  seq: number | null;
  status?: TurnStatus;
  reason?: FailureReason | null;
  progress?: string;
  text: Map<string, Map<number, string>>;
  tools: Map<string, ToolState>;
};

export function emptyProjection(): TurnProjection {
  return { seq: null, text: new Map(), tools: new Map() };
}

const startup: Record<RuntimeStartingStep, string> = {
  volume_attach: 'Drive を接続しています',
  sandbox_boot: 'Sandbox を起動しています',
  agent_start: 'Runtime Agent を起動しています',
  opencode_start: 'OpenCode を起動しています',
  repository_clone: 'リポジトリを clone しています',
};

const toolStatus = new Map<string, ToolState['status']>([
  ['session.tool.input.started', '準備中'],
  ['session.tool.called', '実行中'],
  ['session.tool.success', '完了'],
  ['session.tool.failed', '失敗'],
]);

export function project(
  previous: TurnProjection,
  seq: number,
  event: SseEvent | null,
): TurnProjection {
  const next = { ...previous, seq };
  switch (event?.event) {
    case 'turn.accepted':
      return { ...next, status: 'pending', progress: '指示を受け付けました' };
    case 'runtime.starting':
      return { ...next, progress: startup[event.data.step] };
    case 'runtime.ready':
      return { ...next, progress: 'Runtime の準備ができました' };
    case 'turn.started':
      return { ...next, status: 'running', progress: 'OpenCode が実行中です' };
    case 'turn.completed':
    case 'turn.failed':
    case 'turn.aborted':
      return { ...next, status: event.data.status, reason: event.data.reason, progress: undefined };
    case 'opencode.event': {
      const { type, data } = event.data;
      if (typeof data.assistantMessageID !== 'string') return next;
      const messageId = data.assistantMessageID;
      if (type === 'session.text.delta' || type === 'session.text.ended') {
        const ordinal = data.ordinal;
        const value = type === 'session.text.delta' ? data.delta : data.text;
        if (
          typeof ordinal !== 'number' ||
          !Number.isSafeInteger(ordinal) ||
          ordinal < 0 ||
          typeof value !== 'string'
        )
          return next;
        const previousParts = previous.text.get(messageId);
        const parts = new Map(previousParts);
        parts.set(
          ordinal,
          type === 'session.text.delta' ? (parts.get(ordinal) ?? '') + value : value,
        );
        return { ...next, text: new Map(previous.text).set(messageId, parts) };
      }
      const status = toolStatus.get(type);
      if (!status || typeof data.id !== 'string') return next;
      const key = JSON.stringify([messageId, data.id]);
      const name =
        typeof data.name === 'string' ? data.name : (previous.tools.get(key)?.name ?? 'ツール');
      return { ...next, tools: new Map(previous.tools).set(key, { name, status }) };
    }
    default:
      return next;
  }
}

export function streamedText(parts: Map<number, string>) {
  return [...parts]
    .sort(([a], [b]) => a - b)
    .map(([, text]) => text)
    .join('\n');
}
