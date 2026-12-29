# データモデルと状態仕様

[システム仕様](../design-doc.md) · [DB schema](../../packages/db/src/schema.ts) · [migrations](../../supabase/migrations)

## Control Plane の記録

Supabase Postgres の `control` schema が予約、所有者、操作状態とイベントの正本を持つ。owner 単位の読み書き、worker の処理、outbox の配送にはそれぞれ権限境界を設ける。Vercel の稼働状況と Drive の接続先は、外部変更を伴う操作の前にライブで照合する。

| テーブル | 用途 |
| --- | --- |
| `owners`, `api_keys` | 所有者と API 認証 |
| `managed_sessions`, `volumes` | 会話、設定、active Turn、現在の Runtime 予約、Drive、回収状態 |
| `runtimes`, `turns` | 予約の generation、Sandbox 名・Sandbox Session ID、指示、実行期限・結果 |
| `turn_events`, `turn_reconciliations` | 公開 Journal、永続化証跡と回収の状態 |
| `message_cache` | OpenCode の会話履歴を提供する検証済みキャッシュ |
| `idempotency_keys`, `operations`, `outbox_events` | 冪等性、実行の lease と再試行、Queue への配送 |
| `reaper_scan` | 回収スキャンの進捗と最終成功時刻 |

## 排他とトランザクション

- Session ごとに active Turn は最大一件。新規 Turn の受付時に Turn、初回イベント、dispatch operation と outbox を同じトランザクションで登録する。
- Runtime と Turn は予約された generation と結び付ける。worker は lease と対象を検証して結果を反映する。外部 API を呼ぶ前に意図を記録し、応答不明時はライブ観測で結果を照合する。
- 同じ `Idempotency-Key` と同じリクエストの再送は同じ受付結果に結び付く。キーの有効期間内に異なる本文を再送した場合は競合を返す。
- 実行結果の受信と公開終端は別の確定点。公開終端の commit 時に Journal の期限と Session の予約解除を記録する。Drive や SQLite の回収が必要な場合は dirty と回収対象を記録する。

## 公開 Session phase

公開 phase は永続化した Session、Drive、Turn と回収状態から導出する。Sandbox のスナップショット保持状態を表す値ではない。

| phase | 条件 |
| --- | --- |
| `deleting` | 削除受付済み。削除後の tombstone を含む |
| `error` | Drive の異常、未確認の回収、または blocked |
| `stopping` | Sandbox の停止・解放確認や保持リソースの回収が進行中 |
| `provisioning` | Drive の準備中 |
| `starting` | 受理済みの Turn が pending |
| `busy` | Turn が running または aborting |
| `stopped` | Drive が ready で、active Turn と Runtime 予約がない。停止状態の Sandbox を保持している場合を含む |

新規送信は `stopped` から受理する。dirty が回収可能な場合は、新 Turn の開始時に回収検査を実施し、確認後に prompt を送る。詳しい優先順位は [phase 判定](../../packages/domain/src/session.ts) を参照する。
