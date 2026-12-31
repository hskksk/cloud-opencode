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

## dirty Drive の再開条件

Control Plane は、flush と結果カーソルが確定できなかった Drive を dirty として保持する。次の Turn の bootstrap で Agent に確定済みカーソルと、存在する場合は未回収の旧 Turn を渡す。以下の証跡が揃うまで prompt を送信しない。

| 回収対象 | 必要な証跡 |
| --- | --- |
| dirty Drive | Agent の SQLite 検査と、Control Plane の保存値に一致する期待カーソル。観測したカーソルは同じ OpenCode Session に属し、確定済みの seq 以上である |
| 未回収の旧 Turn がある | 上記に加え、同じ Session の終端済み Turn と generation が一致する。回収済み `agentSeq` は旧 Turn の記録位置以上であり、回収後のカーソルは確定済み位置以上かつ実際の観測位置以下である |
| 未回収の旧 Turn がない | 新しい旧 Turn 終端カーソルを要求せず、既存の確定カーソルを維持する |

例えば確定済みの seq が 47 で観測が 42 の場合、回収を受理せず、47 を維持して prompt を止める。証跡が揃った場合は、現在の予約をロックして回収記録、確定済みカーソル、dirty の解除を同一トランザクションで反映する。証跡の再送は保存した内容と一致するときに同じ結果を返す。公開済みの旧 Turn にはイベントを追記しない。

実装は [回収の判定](../../packages/db/src/reconciliation.ts) を参照する。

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
