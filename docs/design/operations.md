# 設定・運用・検証仕様

[システム仕様](../design-doc.md) · [運用ランブック](../runbook.md) · [設定例](../../.env.example)

## 18. 設定と環境変数

| 設定 | 用途・既定値 |
| --- | --- |
| `DATABASE_URL`, `DIRECT_DATABASE_URL` | Control Plane の DB 接続と管理用の直接接続 |
| `API_KEY_PEPPER`, `RUNTIME_TOKEN_SECRET` | 公開 API キーと Runtime token の秘密値 |
| `SANDBOX_IMAGE`, `SANDBOX_REGION` | 実行イメージとリージョン。リージョンの既定は `hnd1` |
| `TURN_TIMEOUT_MS`, `SANDBOX_TIMEOUT_MS` | 1,500,000 ms と 1,800,000 ms。Turn の期限は Sandbox の上限より短く設定する |
| `SCOPED_SANDBOX_IDLE_DELETE_MS` | 停止後に Sandbox を回収する閾値。8 日 |
| `MAX_CONCURRENT_RUNTIMES_PER_OWNER` | owner ごとの同時 Runtime 予約の上限。1 |
| `JOURNAL_TTL_HOURS`, `IDEMPOTENCY_TTL_HOURS` | Journal は終端後 24 時間、冪等キーは 48 時間 |
| `REAPER_TOMBSTONE_RETENTION_MS` | 削除済み Session の tombstone 保持。30 日 |
| `QUEUE_TOPIC`, `REAPER_CRON_SECRET` | Queue の既定 topic は `control-operations`。Reaper の POST を認証する |
| `GITHUB_ALLOWED_REPOSITORIES`, `GITHUB_TOKEN`, `OPENCODE_GO_API_KEY` | リポジトリ許可と egress 側の認証設定 |
| `SUPABASE_URL`, `SUPABASE_SECRET_KEY` | Realtime 通知を使う場合の接続設定 |
| `CONTROL_PLANE_URL`, `POC_API_KEY` | PoC CLI の接続先と API キー |

サーバー設定の解析・上限は [Control Plane 設定](../../apps/control-plane/src/config.ts) を参照する。

## Reaper と観測

Supabase から `POST /api/cron/reaper` を毎分呼ぶ。認証済みのリクエストを分バケット単位で重複排除し、Queue に登録する。HTTP `202` は配送受付であり、スキャン成功は `control.reaper_scan.last_success_at` で確認する。

Reaper は期限超過の Turn、未完了の終了・削除、所有確認が必要な Sandbox、停止後に保持期限を超えた Sandbox を回収する。Queue の再配達や lease 失効、outbox の未配送、Journal・冪等キー・履歴キャッシュ・tombstone の期限も処理する。外部リソースを変更する前に、対象の所有とライブ状態を照合する。

運用時は滞留した outbox、終了処理の blocked、dirty、Reaper の最終成功時刻を確認する。ログと試験記録は識別子・時刻・結果を中心とし、秘密値や会話本文を含めない。

## 検証

| コマンド | 検証対象 |
| --- | --- |
| `pnpm check` | 型、lint、書式、単体テスト |
| `pnpm scoped:acceptance faults` | F01〜F11 の関連自動回帰。migration 適用済みの試験 DB を指定する |
| `pnpm dev:turn-e2e` | ローカル DB と fake provider による scoped Turn の回帰 |
| `pnpm scoped:acceptance G1 --test-environment` | 専用環境での Vercel Drive・Sandbox 検査 |
| `pnpm --filter @cloud-opencode/console test:e2e` | Console の画面、再接続、Session 操作 |

G1 の実機で行う追加試験と設定手順は [ランブック](../runbook.md#g1-と-f01f11-の検証-cli) を参照する。回帰試験の成功と実機試験の結果はそれぞれ記録する。

### 受け入れ試験

CLI の回帰テストに加え、検証環境で次の結果を記録する。試験の識別子は `scoped:acceptance --list` と対応する。

| ID | 検証する条件 |
| --- | --- |
| F01 | 成功・失敗・中断後の次の Turn で、同じ Drive、会話、Workspace を使う。generation と Sandbox Session ID が進む |
| F02 | 一覧・詳細は DB から phase を導出する。起動・停止の外部操作に入るときはライブ状態を取得する |
| F03 | 停止の応答が成功しても、Drive 解放前には次の作成・再開を行わない |
| F04 | Turn 期限で Agent を中断し、Sandbox の上限までに停止処理を進める。期限が逆転する設定は拒否する |
| F05 | 強制終了後に永続化の証跡を確認する。不明なら dirty を記録し、未検査の DB に prompt を送らない |
| F06 | create・resume の応答喪失、lease の交代、旧世代の callback を注入しても二重実行や世代の取り違えがない |
| F07 | 状態確認、履歴 GET、SSE の切断、無通信で Sandbox を起動しない |
| F08 | 停滞や再配達の回収で、所有不明の外部リソースを変更せず、不明な状態を記録する |
| F09 | Webhook に依存せず、定期的な Reaper とライブ照合で回収が進む |
| F10 | 再配達、欠番、再接続を経ても公開 seq は連続し、最後の終端は一件。保持期限後の購読は 410 |
| F11 | 遅れて作成された Drive を含め、外部リソースの不在を確認して削除を確定する。別 owner に対象の情報を公開しない |
