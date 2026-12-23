import { SessionIdSchema, TurnIdSchema } from '@cloud-opencode/contracts/id-schemas';
import type {
  CreateSessionRequest,
  Environment,
  RegisteredRepository,
  Runtime,
  Session,
  Turn,
} from '@cloud-opencode/contracts/public-api';

export const storageKey = 'cloud-opencode.demo.v1';
export const stoppedRuntime: Runtime = {
  state: 'stopped',
  generation: null,
  sandboxSessionId: null,
  startedAt: null,
  lastActivityAt: null,
  idleDeadline: null,
  opencodeVersion: null,
};

export type DemoTurn = {
  turn: Turn;
  reply: string;
  completeAt: number;
  archiveMissing?: boolean;
  key?: string;
};

export type DemoData = {
  sessions: Session[];
  environments: Environment[];
  repositories: RegisteredRepository[];
  turns: DemoTurn[];
  creations: { key: string; sessionId: string }[];
};

function demoId() {
  return 'DEMO' + crypto.randomUUID().replaceAll('-', '');
}

export function mockRuntime(session: Session, state: 'ready' | 'busy'): Runtime {
  const at = new Date().toISOString();
  return {
    state,
    generation: 1,
    sandboxSessionId: `sandbox_${session.id}`,
    startedAt: session.runtime.startedAt ?? at,
    lastActivityAt: at,
    idleDeadline: null,
    opencodeVersion: 'demo',
  };
}

export function mockSession(input: CreateSessionRequest, id = demoId()): Session {
  const at = new Date().toISOString();
  return {
    id: SessionIdSchema.parse(`ses_${id}`),
    ownerId: 'demo',
    title: input.title ?? null,
    phase: 'stopped',
    opencodeSessionId: null,
    activeTurnId: null,
    agent: input.agent ?? null,
    model: input.model ?? null,
    source: input.source ?? null,
    network: input.network ?? { domains: [] },
    volume: {
      id: `vol_${id}`,
      provider: 'vercel_drive',
      sizeGiB: input.volume?.sizeGiB ?? 2,
      expiresAt: null,
      lastPersistedAt: null,
    },
    runtime: stoppedRuntime,
    metadata: input.metadata ?? {},
    createdAt: at,
    updatedAt: at,
    lastActivityAt: null,
  };
}

export function mockTurn(session: Session, text: string, id = demoId()): Turn {
  const at = new Date().toISOString();
  const turnId = TurnIdSchema.parse(`trn_${id}`);
  return {
    id: turnId,
    sessionId: session.id,
    status: 'running',
    inputText: text,
    failureReason: null,
    lastSeq: 1,
    opencodeUserMessageId: `msg_${id}USER`,
    opencodeAssistantMessageIds: [],
    eventsUrl: `/v1/sessions/${session.id}/turns/${turnId}/events`,
    createdAt: at,
    startedAt: at,
    endedAt: null,
  };
}

export function completeTurn(turn: Turn, aborted = false) {
  return {
    ...turn,
    status: aborted ? 'aborted' : 'completed',
    lastSeq: aborted ? 2 : 3,
    opencodeAssistantMessageIds: aborted ? [] : [`msg_${turn.id.slice(4)}ASSISTANT`],
    endedAt: new Date().toISOString(),
  } satisfies Turn;
}

export function initialDemoData(): DemoData {
  const sample = mockSession(
    {
      title: 'Cloud OpenCode のデモ',
      source: { type: 'git', url: 'https://github.com/hskksk/cloud-opencode', ref: 'main' },
      agent: 'build',
      model: 'opencode-go/demo',
    },
    'DEMOSAMPLE',
  );
  sample.opencodeSessionId = sample.id;
  const intro = completeTurn(mockTurn(sample, 'セッションを作ると何ができますか？', 'DEMOINTRO'));
  const turn = completeTurn(mockTurn(sample, 'このリポジトリの概要を教えて。', 'DEMOSAMPLE'));
  const reply = [
    'Cloud OpenCode は、クラウドで OpenCode のセッションを管理するためのコンソールです。',
    '',
    'このデモでは、セッションの作成、指示の送信、会話履歴の表示を試せます。',
  ].join('\n');
  return {
    sessions: [sample, mockSession({ title: '空のデモセッション' }, 'DEMOEMPTY')],
    turns: [
      {
        turn: intro,
        reply: 'セッションを追加すると、プロジェクトごとの会話を管理できます。',
        completeAt: 0,
      },
      { turn, reply, completeAt: 0 },
    ],
    creations: [],
    environments: [],
    repositories: [],
  };
}
