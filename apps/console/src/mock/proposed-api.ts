import type { Catalog, TurnDiff } from '../features/proposed-api';

export const demoCatalog: Catalog = {
  models: [
    { id: 'opencode-go/demo', label: 'Demo', providerId: 'opencode-go' },
    { id: 'opencode-go/fast', label: 'Fast', providerId: 'opencode-go' },
    { id: 'local/reasoning', label: 'Reasoning', providerId: 'local' },
  ],
  agents: [
    { id: 'build', label: 'Build', description: 'ファイルを編集して実装する' },
    { id: 'plan', label: 'Plan', description: '変更を加えず調査する' },
  ],
  defaults: { model: 'opencode-go/demo', agent: 'build' },
};

export const demoFiles: TurnDiff['files'] = [
  {
    path: 'README.md',
    status: 'modified',
    kind: 'text',
    additions: 2,
    deletions: 1,
    patch: [
      '--- a/README.md',
      '+++ b/README.md',
      '@@ -1,3 +1,4 @@',
      ' # Cloud OpenCode',
      ' ',
      '-OpenCode のサンプル。',
      '+OpenCode をクラウドで利用するためのコンソールです。',
      '+セッションを作成して会話を開始できます。',
    ].join('\n'),
  },
  {
    path: 'docs/demo.png',
    status: 'added',
    kind: 'binary',
    additions: 0,
    deletions: 0,
    patch: null,
  },
];
