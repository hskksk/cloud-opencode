# Cloud OpenCode 管理コンソールの設計と実装計画

対象は [OpenAPI 3.1 v0.2.0](openapi.yaml) と [Control Plane の詳細設計](design-doc.md)。API の参照時点は `main@0bbd06c`。

## 1. 目的と構成

運用者がセッションを作成し、指示の実行から Sandbox の起動・停止、セッションの削除までを一つの画面で管理できるようにする。初版は API キーに紐づく単一オーナーを対象とする。全オーナー横断の監視、請求、API キー管理、Queue 操作は、それぞれの公開 API が整った段階で扱う。

同じ pnpm workspace に `apps/console`（`@cloud-opencode/console`）を追加する。Next.js App Router と TypeScript を採用し、Control Plane とは別の Vercel プロジェクトにデプロイする。Node.js 24 と pnpm 11 は既存リポジトリの設定に合わせる。

```text
Browser ── 同一オリジン / アプリセッション ──> Console on Vercel
                                                │
                                                └── Bearer ──> Control Plane /v1
```

- 初版のログイン方式は GitHub OAuth を想定する。許可した GitHub アカウント ID をアプリ側で確認し、許可された利用者はデプロイ先に設定された同一オーナーを操作する。
- サーバー側の API クライアントが Control Plane URL と Bearer キーを環境設定から取得する。接続先とパスはサーバーで決定する。データ取得、更新、SSE の各入口で認可を検証し、更新では Origin と CSRF 対策も適用する。
- 初期表示の取得はサーバーから直接 API クライアントを使う。ブラウザからの更新と SSE は、同一オリジンの Route Handler を通す。オーナーのデータは共有キャッシュの対象外とし、API キー、指示本文、イベントの生データをアプリログへ出さない。
- DTO、入力検証、Problem、イベント判定に [`@cloud-opencode/contracts`](../packages/contracts) を再利用する。API の追加・変更は OpenAPI と既存の契約テストを起点に確認する。

## 2. 画面と操作

| 画面 | ルート | 表示と操作 |
| --- | --- | --- |
| セッション一覧 | `/sessions` | タイトル、リポジトリ、Session の状態、Runtime の状態、最終活動を表で比較する。状態フィルタを URL に同期し、API の `nextCursor` で次ページを取得する。ヘッダーは API の疎通結果を示す。 |
| セッション作成 | 一覧の「セッションを作成」 | タイトルと任意の GitHub URL／ref を最初に表示する。エージェント、モデル、許可する追加ドメイン、Drive 容量、メタデータは詳細設定に置く。作成結果の ID で詳細へ移動する。 |
| セッション詳細 | `/sessions/[sessionId]?turn=…` | Turn 一覧、選択した Turn のタイムライン、Runtime と Drive の情報を表示する。指示送信、中断、Sandbox の起動・停止をここで行う。選択した Turn に直接アクセスできる。 |
| 会話履歴 | 詳細の「会話」 | 「会話履歴を取得」からページ単位で取得する。停止中の Sandbox を起動する場合があることを取得前に伝える。初期表示、タブ切替、自動更新では履歴 API を呼ばない。 |
| セッション設定 | 詳細の「設定」 | タイトルとメタデータを編集する。削除時は対象のセッション名と、Drive に保存したデータも消えることを確認ダイアログに示す。 |

### レイアウトと視覚仕様

```text
セッション / example-repo                  実行中    [Turn を中断]
──────────────────────────────────────────────────────────────
実行履歴              選択中の Turn                   Runtime / Drive
09:42  実行中         09:42:01  指示を受理             Sandbox 稼働中
09:31  完了           09:42:03  Drive を接続           Generation 3
09:18  失敗           09:42:08  Runtime 準備完了
                      09:42:09  実行開始
──────────────────────────────────────────────────────────────
                      [ 次の指示を入力                 ] [送信]
```

- 実行タイムラインを詳細の中心に置く。受理、起動、実行、終端を時刻順に並べ、失敗した段階と理由を表示する。過去のイベントを読んでいる間はスクロール位置を維持する。
- 背景は `#F2F5F8`、面は `#FFFFFF`、本文は `#182634`、補助文字は `#536476`、罫線は `#D7DFE8`、主操作は `#126B65`。本文は Noto Sans JP、ID とイベント番号は Geist Mono を使用する。
- 広い画面は左に Turn 一覧、中央にタイムライン、右に Runtime と Drive を置く。狭い画面は「実行」「会話」「Runtime」を切り替える。長いリポジトリ名や ID は詳細で全文を確認できるようにする。
- 状態は色とラベルで伝える。キーボードで操作できる一覧とタブ、可視フォーカス、確認後のフォーカス復帰、非同期状態の読み上げ、動きの軽減を確認する。

## 3. 公開 API との対応

| 操作 | HTTP | 画面 |
| --- | --- | --- |
| `getHealth` | `GET /v1/health` | API 疎通表示 |
| `listSessions` | `GET /v1/sessions` | 一覧と状態フィルタ |
| `createSession` | `POST /v1/sessions` | 作成 |
| `getSession` | `GET /v1/sessions/{sessionId}` | 詳細、削除中の状態確認 |
| `updateSession` | `PATCH /v1/sessions/{sessionId}` | タイトル・メタデータ編集 |
| `deleteSession` | `DELETE /v1/sessions/{sessionId}` | 確認後の削除 |
| `sendMessage` | `POST /v1/sessions/{sessionId}/messages` | 指示を送信 |
| `listMessages` | `GET /v1/sessions/{sessionId}/messages` | 明示的な会話履歴の取得 |
| `listTurns` | `GET /v1/sessions/{sessionId}/turns` | 実行履歴 |
| `getTurn` | `GET /v1/sessions/{sessionId}/turns/{turnId}` | 選択中の Turn と終端確認 |
| `streamTurnEvents` | `GET /v1/sessions/{sessionId}/turns/{turnId}/events` | タイムラインと再接続 |
| `abortTurn` | `POST /v1/sessions/{sessionId}/abort` | 選択した active Turn を中断 |
| `getRuntime` | `GET /v1/sessions/{sessionId}/runtime` | Runtime 状態と世代 |
| `startRuntime` | `POST /v1/sessions/{sessionId}/runtime/start` | Sandbox の起動 |
| `stopRuntime` | `POST /v1/sessions/{sessionId}/runtime/stop` | Sandbox の停止 |

### 状態と再試行

- Session の `phase`、Runtime の `state`、Turn の `status` はそれぞれ API の値を表示する。作成直後の `201 provisioning` は「Drive を割り当て中」と示す。Runtime 停止中は Sandbox ID、generation、停止予定などの null を区別して表示する。
- 起動・停止・中断・削除の `202` は受付として表示する。必要な詳細を再取得して結果を確定する。中断には `turnId` を指定し、競合で `completed` に着地した場合も最終状態を表示する。削除中は更新操作を制限し、tombstone が見えなくなったら一覧へ戻れるようにする。
- active Turn があるときは中断の導線を示し、停止は Turn の終端後に行う。Runtime の停止は Drive を保持する。`409` では最新状態を取得し、競合の内容に応じて次の操作を案内する。
- タイトルの消去には `null` を使用する。メタデータは PATCH で全体を置き換え、全消去は `{}` を送信する。フィルタや並び順を変えたときは、直前の一覧カーソルを破棄する。
- 各 POST の論理操作に `Idempotency-Key` を割り当てる。送信結果が不明な場合は、契約の保持期間内に同じキーと本文で再試行する。編集後は新しい操作として扱う。`429` は `Retry-After` を尊重し、障害表示には取得できた `requestId` を添える。

### Turn のライブ表示

1. `Accept: application/json` で指示を送信する。`202` から Turn ID を得て、同一オリジンの SSE 入口を購読する。
2. 初回はカーソルを省略して seq 0 から表示する。切断時は最後に表示した seq、`stream.continue` を受けたときは `afterSeq` から排他的に再開する。Turn ID と seq で重複を防ぐ。
3. `turn.completed`、`turn.failed`、`turn.aborted` で Turn を確定する。接続だけが切れた場合は Turn を確認し、実行中なら再接続する。終端、画面離脱、Turn の切替で不要になった接続は閉じる。
4. `410 JOURNAL_EXPIRED` ではイベントの保持期間（Turn 終端から 24 時間）の経過を示し、`getTurn` で結果表示を続ける。OpenCode の会話履歴は会話タブから取得できる。

## 4. 実装計画

### 1. 接続と認証

- [ ] `apps/console` の workspace 設定と、サーバー側の API クライアント・認証を追加する。
- [ ] ローカルでは契約 fixture で疎通を確認する。検証用 Control Plane が用意できたら、実デプロイの `/v1/health` と認証付き一覧を確認する。
- [ ] 未認証・権限外のアクセスが上流に届かず、ログイン後のブラウザ通信や配信データに Bearer キーが含まれないことを確認する。

### 2. 一覧・詳細・作成

- [ ] 一覧、セッション詳細の外枠、作成フォーム、設定フォームを実装する。
- [ ] 空一覧、ページ送り、フィルタ切替、無効なカーソル、作成直後の Drive 割り当て中、タイトル消去とメタデータ全置換を確認する。

### 3. Turn とイベント

- [ ] 指示送信、Turn の選択、SSE 中継、タイムライン、会話の明示取得を実装する。
- [ ] 二重送信、seq 0、重複イベント、意図的な接続切断、`stream.continue`、保持期限切れを fixture で確認する。詳細を開くだけで会話の取得 API を呼ばないことを確認する。

### 4. Sandbox の操作と削除

- [ ] Sandbox の起動・停止、Turn ID を指定した中断、セッション削除を実装する。処理中の状態に限って必要な情報を更新する。
- [ ] 実行中の停止拒否、中断と完了の競合、停止後の Drive 保持、再起動後の世代変更、削除中の更新拒否を確認する。

### 5. Vercel Preview と受け入れ

- [ ] Console 用 Vercel プロジェクトの Root Directory を `apps/console` に設定し、workspace の共有パッケージを含めてビルドする。既存 CI にフロントエンドの型検査・テスト・ビルドを組み込む。
- [ ] 固定データの PR Preview を PC とモバイルで確認する。実 API への接続は、検証用 Control Plane・オーナー・キーを使用する。Production の接続先と認証設定は検証環境から分離する。
- [ ] 検証用セッションで作成、起動、指示、SSE の切断と再開、中断または終端、停止、削除を通す。二つの Vercel Function を経由する SSE の接続時間と切断時の解放も確認する。

## 参考

- デザインの方向性とレビュー観点は Anthropic の [frontend-design](https://skills.sh/anthropics/skills/frontend-design) と Vercel の [web-design-guidelines](https://skills.sh/vercel-labs/agent-skills/web-design-guidelines) を参照。
- 工程と完了条件の分解は Superpowers の [writing-plans](https://skills.sh/obra/superpowers/writing-plans) を参照。
- デプロイ構成は [Vercel のモノレポドキュメント](https://vercel.com/docs/monorepos) を参照。
