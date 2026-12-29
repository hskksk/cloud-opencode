# Cloud OpenCode Console 仕様

[システム仕様](design-doc.md) · [OpenAPI](openapi.yaml)

[HTML モック](mockups/session-client.html) は初期の画面検討資料です。現在の操作は本仕様とブラウザテストで確認できます。

## 1. 目的と範囲

リポジトリを指定してセッションを作り、OpenCode に指示を出し、応答を読みながら次の指示を考え、あとで同じセッションに戻れる Web クライアント。主画面は会話で、Drive と Turn 履歴は詳細パネルに表示する。

- 単一オーナーの既存セッションを一覧から開き、新規作成、会話、Turn の確認・中断、名前とメタデータの編集を行う。
- 設定の編集とセッション削除は詳細パネルから行う。全オーナー横断の管理、API キー管理、請求、ファイル編集、ファイル添付は初版の対象外。
- 指示、メッセージ、状態の正は Control Plane と OpenCode。クライアントが保持する会話は画面用の一時データとし、独自の会話データベースは追加しない。

## 2. 画面と利用の流れ

| 画面 | 内容 |
| --- | --- |
| `/sessions` | 状態で絞り込めるセッション一覧。タイトル、更新時刻、状態を表示し、無題時は短縮 ID を表示する。新規作成やセッション選択の入口とする。フィルタ変更時はカーソルを破棄し、次ページには設定が一致する API の `nextCursor` を使う。 |
| `/sessions/[sessionId]` | 左にセッション一覧、中央に会話と入力欄、右に Drive・Turn 履歴。会話に指示、応答、起動やツールの短い進捗を時系列で置く。Turn を明示選択した場合は `?turn=` に同期する。狭い画面では会話を優先し、セッション一覧と詳細はボタンで開く。 |
| 新規セッション | タイトル、GitHub URL、ref は任意。モデル、エージェント、許可ドメイン、Drive 容量、メタデータは詳細設定に置く。Drive 割り当て中を表示し、Sandbox と初回 clone は初回実行で開始されることを伝える。 |
| `/login` | ホスト版におけるサインイン入口。指定した GitHub アカウントで続行し、認証後は元のセッションへの内部 URL に戻る。期限切れ時は会話の再取得へ復帰できるようにする。 |

**初めて開くとき。** セッションと Turn 一覧から、指示と実行結果を復元する。応答本文は選択した Turn の journal から再生できる範囲を表示する。canonical な会話履歴は「会話履歴を取得」で読み込む。履歴は稼働中の Agent または保存済みキャッシュから取得し、状態確認・履歴取得・SSE 再生では Sandbox を起動しない。初回指示前は空の会話として表示する。

**指示を送るとき。** 送信直後は入力を保持し、Turn 受理で一件のユーザーメッセージに結び付ける。入力はセッションごとに保持し、既存 Turn が実行中でも次の指示を下書きできる。新規送信は phase が `stopped` で active Turn がないときに行う。モデルとエージェントは詳細設定で上書きできる。選択肢の列挙 API がないため、初版は既定値と明示入力を用意する。

**実行中に離れたとき。** 別セッションへの移動やタブ閉鎖では購読だけを解除する。開き直すと `activeTurnId` の購読を開始する。停止したい場合は対象 Turn ID を指定して「Turn を中断」を実行する。`202` を受付として示し、`aborted`、`completed`、`failed` の実結果を表示する。

**応答を読むとき。** 本文は会話の列に表示し、ツールの過程は折りたたみにする。ユーザーが過去を読んでいる間はスクロールを維持して「最新へ」を表示する。応答の文字ごとの読み上げを避け、受理、再接続、終端などを読み上げる。履歴取得後は `opencodeUserMessageId` と `opencodeAssistantMessageIds` でキャッシュ内の過渡表示を canonical メッセージに差し替え、複数の assistant メッセージと履歴ページの重複を扱う。

### 見た目と応答状態

状態はラベルと色を併用する。狭い画面では会話を優先し、詳細パネルを開閉できる。

| 状態 | 表示と操作 |
| --- | --- |
| 作成直後・起動中 | Drive 割り当てと Runtime 起動は別表示。Turn の起動イベントが届く場合は現在の段階を表示。受理後に画面を閉じても実行が続くことを明示する。 |
| 応答中・中断中 | 本文と最後に受信したイベント位置を表示。中断中も送信を待つ。中断操作は対象 Turn に対して行う。 |
| 接続断・再接続 | 会話を保持して「実行は続いています」と表示し、「今すぐ再接続」を提供。通信状態と Turn 状態を別に扱う。 |
| イベント保持期限切れ | Turn の概要を残し、会話履歴を取得できることを示す。 |
| 実行失敗 | 失敗理由と可能な次の操作を示す。clone 失敗時は URL・ref・許可リストの確認と新規作成を案内。 |
| 復旧が必要 | `SESSION_RECOVERY_REQUIRED` では送信を止め、API が返した `requestId` を運用者に共有できるようにする。 |
| 削除中 | 対象名と Drive／会話が消えることを確認して送信。受付後は更新操作を閉じ、tombstone が見えなくなったら一覧へ戻る。 |

## 3. API と SSE

### HTTP の割り当て

| 操作 | HTTP | 用途 |
| --- | --- | --- |
| `getHealth` | `GET /v1/health` | 接続状態の診断。ログイン確認は別に行う |
| `listSessions` | `GET /v1/sessions` | セッション一覧・絞り込み |
| `createSession` | `POST /v1/sessions` | 新規作成 |
| `getSession` | `GET /v1/sessions/{sessionId}` | 詳細と active Turn の取得 |
| `updateSession` | `PATCH /v1/sessions/{sessionId}` | タイトルと metadata の編集 |
| `deleteSession` | `DELETE /v1/sessions/{sessionId}` | 確認後の削除 |
| `sendMessage` | `POST /v1/sessions/{sessionId}/messages` | 指示を送信 |
| `listMessages` | `GET /v1/sessions/{sessionId}/messages` | 明示取得する会話履歴 |
| `listTurns` | `GET /v1/sessions/{sessionId}/turns` | 実行履歴と指示の概要 |
| `getTurn` | `GET /v1/sessions/{sessionId}/turns/{turnId}` | 結果の確認と復旧 |
| `streamTurnEvents` | `GET /v1/sessions/{sessionId}/turns/{turnId}/events` | ライブ応答・再購読・リプレイ |
| `abortTurn` | `POST /v1/sessions/{sessionId}/abort` | 対象 Turn を指定して中断 |

変更の `202` は受付として扱い、必要な詳細だけを再取得する。PATCH のタイトル消去は `null`、metadata の全消去は `{}`。`429` は `Retry-After` に従う。Drive の `lastPersistedAt` など、未取得の値は空欄として表示する。

### 送信と購読の選択

| 経路 | 振る舞い |
| --- | --- |
| **Console の既定** | `POST /messages` は `Accept: application/json` で `202 + Turn`。Turn ID を得てから同一オリジンの GET 中継を `fetch` で開く。二段階でも journal が seq 0 から返すため、GET 前に発生したイベントを再生できる。 |
| **API の POST SSE** | `Accept: text/event-stream` では `200` と最初の `turn.accepted` を受け取る。既知の Turn の復帰は GET。将来 Web で採用する場合、最初のイベントより前の切断は元の本文・キーで JSON 受理へ再試行し、ID を回収する。 |
| **二重実行の防止** | POST ごとに `Idempotency-Key` を用意する。応答が不明なら保持期限（48 時間）内に元の本文とキーで再試行する。`Accept` はハッシュ対象外。変更済みの本文には新しいキーを使い、期限経過後や確定した失敗からの再実行はユーザーが明示する。 |

```mermaid
sequenceDiagram
    participant B as ブラウザ
    participant W as Console
    participant C as Control Plane
    B->>W: 指示と Idempotency-Key
    W->>C: POST messages / Accept application/json
    C-->>B: Console 経由で 202 と Turn ID
    B->>W: GET Turn events
    W->>C: GET events / Accept text/event-stream
    C-->>B: Console 経由で seq 0 から中継
    C-->>B: stream.continue / afterSeq
    B->>W: GET Turn events / Last-Event-ID
    W->>C: 同じカーソルで再購読
    C-->>B: Console 経由で終端イベント
```

### 受信・再接続・履歴との統合

1. **中継。** サーバーでセッションを認可後、許可した API パスに Bearer を付ける。SSE 本文はバッファリングせずに中継し、キャッシュ対象外とする。ブラウザ切断は上流の購読終了に伝播させる。実行を中断する API は別操作とする。GET の初回 HTTP エラーを読めるよう、ブラウザでは `fetch` と SSE パーサーを使う。
2. **解析。** バイト分割された UTF-8、複数 `data:` 行、CRLF、keep-alive コメントを扱う。公開 `id` が Turn 内の seq であり、OpenCode 独自 ID や durable seq とは区別する。Turn ごとに最後に適用した seq を保持し、同じ seq の再配信を無視する。欠番は見過ごさず最後の適用位置から取り直す。
3. **投影。** `turn.accepted`、`runtime.starting`、`runtime.ready` と `turn.started` を進捗へ変換する。`opencode.event` は対応済みの OpenCode V2 payload のみ読む。例として `session.text.delta` の `assistantMessageID` と `ordinal` ごとに本文を一時構築する。未知イベントはスキップし、対応済みのツールの状態だけを表示する。本文はテキストまたはサニタイズ済み Markdown として描画する。fixture で実 payload と表示を照合する。
4. **再開。** 初回はカーソルを省略。続きは `Last-Event-ID` または `after` の片方を指定し、受信済み seq の次から読む。`stream.continue` は seq を消費しない。受信した `afterSeq` がローカルの適用位置と一致するときはすぐに再接続する。適用済みイベントがない場合はカーソルを省略する。予期しない EOF は `getTurn` で状態を照会し、実行中または未取得の終端があればバックオフ付きで再購読する。再読み込みで会話の投影が消えたら seq 0 から再生する。
5. **結果。** 終端イベントまたは `getTurn` の `completed`、`failed`、`aborted` で結果を表示する。`410 JOURNAL_EXPIRED` で購読を止め、概要を保持する。Journal の保持期限後は、利用可能な場合に明示的に取得した会話履歴から本文を読む。`400 INVALID_CURSOR` は状態照会後にローカル投影を破棄して一度だけ先頭から再生する。`401` はアプリの認証切れと上流キーの設定エラーを区別する。
6. **予算。** Vercel では Control Plane と Console の二つの Function の接続時間上限がある。Console の上限を検証環境で確認し、短い方の期限で接続が閉じても上記の手順で復帰する。表示中の Turn 一件を購読し、画面を切り替えると不要な購読を閉じる。

## 4. ログインと Vercel への配置

**共有 URL へ公開する場合はログインが必要。** Control Plane の Bearer キーは人のログインを表すものではなく、同じキーで API を呼ぶ利用者はそのオーナーの会話と操作権限を共有する。初版は一人または少人数の同一オーナー利用を想定し、GitHub OAuth と不変の GitHub アカウント ID の許可リストを使う。既存の組織 SSO がある場合は、同じ認可条件で置き換えられる。

- `apps/console` に Next.js App Router と TypeScript のアプリを置き、Control Plane と別の Vercel プロジェクトにデプロイする。Node.js 24 と pnpm 11 は既存設定に合わせる。サーバー側クライアントは [共有 DTO・バリデーション](../packages/contracts) を使う。
- ブラウザは同一オリジンの HTTP と SSE のみを使う。アプリ認証のセッション Cookie は HttpOnly・Secure・SameSite を設定する。各読み取り、更新、購読で認可を行い、更新は Origin と CSRF を検証する。ログアウト時にブラウザは購読を閉じる。中継の接続時間はアプリセッションの有効期限を超えないようにし、再接続ごとに再認可する。
- API URL と Bearer キーはデプロイ環境ごとにサーバー側に置く。ブラウザ指定の上流 URL、任意プロキシ、ブラウザへのキー返却、URL へのキー埋め込みを避ける。アプリのログは許可した操作名、ステータス、`requestId` を中心にし、会話・認証情報を共有キャッシュとログの対象から外す。
- 静的モックはログインの見た目も含むローカルデモ。最初の PR Preview は合成データで検証する。実 API を使う Preview は検証用オーナーとキーを使い、ホスト側の認証を適用する。Production は別設定とする。
- 将来オーナーごとにデータを分ける場合は、ログイン主体と API の owner をサーバー側で結び付ける設計を追加する。

## 5. 検証

`pnpm --filter @cloud-opencode/console test:e2e` でログイン、会話の送信・再購読、明示的な履歴取得、中断、編集と削除を確認する。停止中に履歴を取得できない場合も、新規 Turn の送信可否は Session の phase に従う。

SSE とライフサイクルの詳細は [イベント仕様](design/event-streaming.md) と [ライフサイクル仕様](design/lifecycle.md) を参照する。
