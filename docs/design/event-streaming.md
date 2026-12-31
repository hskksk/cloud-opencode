# イベント・SSE・内部 callback 仕様

[システム仕様](../design-doc.md) · [OpenAPI](../openapi.yaml)

## Journal と終端

Runtime Agent は OpenCode のイベントを取り込み、再送に使う spool を Drive に置く。Control Plane は generation と Runtime token を検証し、イベントの重複・欠番と終端の配置を確認して Postgres Journal に保存する。

| 識別子 | 用途 |
| --- | --- |
| `agentSeq` | Agent が送るイベントの順序と再送確認 |
| 公開 `seq` | Turn 内で 0 から採番する SSE の位置 |
| OpenCode durable cursor | OpenCode の永続データと回収の照合 |
| `eventId` | 再配達時の同一イベントの識別 |

公開イベントには `turn.accepted`、`runtime.starting`、`runtime.ready`、`turn.started`、`opencode.event`、Turn の終端イベントがある。OpenCode の実行終了はまず実行結果として保存する。Agent の終了証跡と Sandbox の停止・Drive 解放を確認した後、`turn.completed`、`turn.failed`、`turn.aborted` のいずれかを末尾に一度だけ確定する。

## SSE と再接続

- 初回は `GET /v1/sessions/{sessionId}/turns/{turnId}/events` で購読する。送信時に SSE を要求した場合は、POST の応答から購読を開始できる。
- 再接続は `Last-Event-ID` または `after` の片方に適用済みの公開 seq を指定する。Control Plane はその次から再生する。
- `stream.continue` は接続の継続位置を知らせる制御イベントで、公開 seq を消費しない。keep-alive は SSE コメントを使う。
- Realtime は新着の通知に使い、Relay は Postgres Journal を読む。Realtime が利用できないときはポーリングで新着を確認する。
- 保持期限後の Journal は `410 JOURNAL_EXPIRED` を返す。Turn の概要と、提供可能な canonical 履歴はそれぞれの API から取得できる。

## Agent の内部 callback

Control Plane は Runtime ID、Session ID、generation と Runtime token を照合する。現世代の `ready`、`prompt-accepted`、`timeout`、`recovery-complete`、`events:batch` を受け付ける。進捗の公開と終端確定は、callback 受信だけでなく予約と worker の状態に従う。

実装は [内部 callback](../../apps/control-plane/src/t09/routes.ts)、[Journal](../../packages/db/src/journal.ts)、[SSE Relay](../../apps/control-plane/src/t09/sse-relay.ts) を参照する。
