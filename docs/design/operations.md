# 運用・テスト・開発計画

[設計書トップ](../design-doc.md) ｜ [前: ライフサイクル](lifecycle.md) ｜ [次: 設計書トップ](../design-doc.md)

## 18. 設定と環境変数

| 名前 | 配置 | 用途 |
| --- | --- | --- |
| `DATABASE_URL` | Vercel secret | Supavisor Transaction Pooler |
| `DIRECT_DATABASE_URL` | migration 環境 | direct / session 接続 |
| `SUPABASE_URL` / `SUPABASE_SECRET_KEY` | Vercel secret | Realtime Broadcast / server-side subscription |
| `API_KEY_PEPPER` | Vercel secret | 公開 API キーの HMAC |
| `RUNTIME_TOKEN_SECRET` | Vercel secret | Runtime token の導出 |
| `CONTROL_PLANE_URL` | agent 起動設定（Control Plane が自動注入） | agent callback 先。Vercel では system environment variable から自動導出し、環境変数として手動設定しない |
| `SANDBOX_IMAGE` | Vercel | GitHub Actions で公開した VCR イメージの参照。本番では `:latest` |
| `SANDBOX_REGION` | Vercel | 既定 `hnd1` |
| `SANDBOX_TIMEOUT_MS` | Vercel | Runtime の timeout |
| `OPENCODE_VERSION` | Vercel / image | 固定する CLI version |
| `OPENCODE_GO_API_KEY` | Vercel secret | egress brokering 元。OpenCode の `OPENCODE_API_KEY` としても使う。Sandbox へは渡さず placeholder のみ渡す |
| `OPENCODE_DEFAULT_MODEL` | Vercel | `opencode-go/<model-id>` |
| `OPENCODE_ALLOWED_MODELS` | Vercel | model 許可リスト |
| `GITHUB_TOKEN` | Vercel secret | Git / GitHub API 用 egress brokering 元。権限は必要な repository・操作に限定し、Sandbox へは渡さない |
| `GITHUB_ALLOWED_REPOSITORIES` | Vercel | Git clone / push と API の有効化を許可する owner 別の `owner/repository` リスト。API の対象は token の権限による |
| `JOURNAL_TTL_HOURS` | Vercel | 既定 24 |
| `IDEMPOTENCY_TTL_HOURS` | Vercel | 既定 48 |
| `IDLE_TIMEOUT_MS` | Vercel | 既定 10 分 |
| `TURN_TIMEOUT_MS` | Vercel | 既定 60 分、24h 未満に制限 |
| `PROMPT_RECONCILE_TIMEOUT_MS` | Vercel | prompt / abort の結果不明時の復旧期限。既定 5 分 |
| `RELAY_CLOSE_MARGIN_MS` | Vercel | 既定 30 秒 |
| `MAX_CONCURRENT_RUNTIMES_PER_OWNER` | Vercel / DB | owner quota |

Runtime には、上記のうち非秘密の version / model / CP URL と、当該 generation の Runtime token、OpenCode の loopback password だけを渡す。

## 19. 観測性、性能、料金

### 19.1 構造化ログと trace

全 log に `requestId`、`traceId`、`ownerId`、`sessionId`、`turnId`、`operationId`、`runtimeId`、`runtimeGeneration` を付ける。ownerId は運用内の識別子に限定し、API キー自体は記録しない。

主なメトリクス:

- Drive 作成時間、Sandbox cold / warm start、Git clone、OpenCode ready の時間
- Turn 受理から `turn.started` までの時間、Turn 総時間、終端別件数
- OpenCode event 受信から spool、ingest commit、Relay 配信までの遅延
- agentSeq / publicSeq の gap、再送件数、Realtime 切断、DB fallback 件数
- Queue delivery 回数、operation 停滞、Reaper 回復件数、orphan resource 件数
- SSE 接続数、再接続回数、`stream.continue` 回数、journal 410
- Runtime 稼働時間、Drive 容量、Snapshot 容量

MVP では Turn 終端不整合、停滞 deleting、古い outbox、連続する journal sync failure を alert 対象とする。

### 19.2 初期上限

| 設定 | 初期値 |
| --- | --- |
| prompt 本文 | 32,000 文字 |
| request body | 128 KiB |
| Session metadata | 16 KiB |
| SSE heartbeat | 15 秒 |
| Relay deadline margin | 30 秒 |
| agent event batch | 25 ms / 100 event / 256 KiB |
| Realtime なし時の DB fallback | 2 秒 |
| idle timeout | 10 分 |
| Turn timeout | 60 分 |
| Reaper | 毎分、上限付き batch |
| journal TTL | 24 時間 |
| idempotency TTL | 48 時間 |

これらはコード上の定数に固定せず、PoC の計測で調整する。

### 19.3 料金の考慮

- Sandbox はアイドル中も割当 memory の課金対象になるため、長い timeout のまま放置しない
- セッションの Drive と、移行前に作成した旧 snapshot は独立した保持リソースとして確認する
- Drive / Sandbox / Functions / Supabase の region をそろえ、SSE と管理 API の遅延・転送量を抑える
- Turn event は全件保存する初版の DB 書き込み量を計測し、保持期間と batch サイズを調整する
- OpenCode Go の 5 時間・週・月の利用上限を考慮し、provider error を区別して記録する

## 20. テスト設計

### 20.1 Unit / contract

- 状態遷移と Session phase 導出の table-driven test
- 同時 send、abort / complete、send / stop、delete / start / Reaper の競合 test
- idempotency canonical hash、cursor、owner 認可、API key rotation
- OpenCode V2 OpenAPI fixture による request / response / event decode test
- execution event と Turn 終端の対応、message ID 複数化
- agentSeq gap / duplicate、公開 seq の一意性、stream.continue の非採番
- dispatching 中の abort 後に prompt-accepted が来ても `aborting` を維持し、interrupt operation が残る
- prompt HTTP 応答より先に execution terminal が来ても `turn.started` の後に公開され、終端 cursorが保存される
- quarantine drain が公開 journal を汚染せず、cursor未確定時は次の prompt を拒否する

### 20.2 DB integration

Supabase local で次を並列実行する。

- 同時 Turn 受理で 1 件だけ成功し、orphan Turn が残らない
- 終端 transaction が active Turn を一度だけ解除する
- event batch の重複・再送で同じ ack が返り、seq が重複しない
- 他 owner の read / update / callback ができない。認証前は API key prefix / runtimeId の policy 対象行だけを読める
- keyset pagination に重複・欠落がない
- Runtime 停止と `current_runtime_id` 解除が原子化され、停止後の phase が `stopped` になる
- TTL / GC / Reaper batch が index を使い、長時間 lock しない
- migration 後に Supabase advisors / security checks を実行する

### 20.3 Runtime / E2E

- Drive mount 上の OpenCode DB、Git clone、Workspace 編集を停止・再開後に確認する
- OpenCode Go と GitHub private clone の credential brokering を確認し、Sandbox 内に実キーがないことを検査する
- Sandbox の再作成後に同じ Drive から履歴と作業ファイルを復元する
- accepted 直後、delta 途中、終端直前、agent 再起動後に SSE を切断・再接続する
- Function / agent / Sandbox を fault injection し、callback 欠落・重複・遅延を再現する
- prompt 結果不明で別 message ID の二重送信が起きないことを確認する
- 強制削除後に Sandbox、Snapshot、Drive、Queue operation が残らないことを確認する

## 21. PoC → MVP の開発計画

### PoC-0: 契約と開発基盤

**開発物**

- `packages/contracts`、`packages/domain`、`packages/db` の骨格
- Supabase migration、状態遷移表、OpenCode fixture、Vitest、CI
- OpenAPI parse / contract test

**完了条件**

- 単一 active Turn、単一終端、公開 seq 一意、deleting 不変を test で表現できる
- 全操作の競合について状態遷移が一意に決まる

### PoC-1: Runtime / Volume / OpenCode の垂直検証

**開発物**

- `@vercel/drives` / `@vercel/sandbox` Adapter、bootstrap script
- 最小 runtime-agent、OpenCode V2 Adapter、Git clone、OpenCode Go 接続
- Drive レイアウトと `opencode debug paths` の検証結果

**完了条件**

- private GitHub repository を clone し、OpenCode Go で 1 Turn を実行できる
- 停止・再開後も同一 OpenCode Session ID、履歴、Workspace を参照できる
- Volume 外に必須データがなく、Sandbox 内に実 credential がない
- credential brokering、SQLite / WAL / lock / fsync の実挙動を記録している

### PoC-2: Turn・journal・再接続

**開発物**

- Public messages API、outbox / Queue worker、Event Ingest、Postgres journal、SSE Relay
- agent spool / ack / resend、再接続クライアント、TTL / GC

**完了条件**

- accepted 直後・delta 途中・終端直前・agent 再起動後の切断で、保持範囲内に重複 seq / 欠番がない
- Runtime 停止中も同じ journal を再購読でき、期限切れは必ず 410 になる
- Function 中断後も同じ Turn が継続する

### PoC-3: ライフサイクルと故障試験

**開発物**

- abort / stop / delete / Reaper、fencing、operation recovery、fault injection test

**完了条件**

- Idempotency 再送で Turn が一意になる
- abort / complete、send / stop、delete / start / Reaper の競合で状態が収束する
- callback 欠落・重複・遅延、Queue 重複、Sandbox crash で二重終端や状態巻き戻りがない
- prompt 結果不明時に盲目的な二重送信をしない

### PoC-4: 性能・料金計測

**開発物**

- 計測 script、構造化 log / metrics、料金レポート、MVP 運用値の提案

**完了条件**

- cold / warm start、clone、停止、再開、event 遅延、再接続時間を p50 / p95 / max で取得する
- Drive / Snapshot / Sandbox / DB / Realtime の利用量を測定する
- idle timeout、Turn timeout、batch、SLO、quota を計測値から確定する

### MVP

**開発物**

- 全公開 API、API key rotation、rate limit / quota、監視 / alert、runbook
- CI の unit / DB / contract / E2E、migration 運用、backup / restore 手順

**完了条件**

- 上記試験を CI と定期実環境試験で継続実行できる
- request / operation / event を trace で追跡でき、障害時の runbook どおりに復旧できる
- 強制削除後に外部 resource と課金対象が残らない
- owner 間の data access、secret の非露出、ログの masking を検査できる

## 22. 要件トレーサビリティ

| 要件 | 対応 |
| --- | --- |
| F-01 | [§15](lifecycle.md) の Session CRUD、[§6](data-model.md) の DB 設計 |
| F-02〜04 | [§3](../design-doc.md)、[§5](data-model.md)、[§12](runtime.md)。1 Session = 1 Drive と再開時の mount |
| F-05、F-06 | [§9](event-streaming.md)、[§11](runtime.md)、[§14](lifecycle.md)。Turn 実行、OpenCode event、SSE |
| F-07 | [§12](runtime.md)。名前付き Sandbox の再開と Drive mount |
| F-08 | [§4](../design-doc.md)、[§7](data-model.md)、[§9](event-streaming.md)。実行を Function / client 接続から分離 |
| F-09 | [§11](runtime.md)、[§14](lifecycle.md)。interrupt と execution event による abort |
| F-10 | D-08、[§11](runtime.md)。履歴は OpenCode から取得し、Turn / event のみ管理 |
| F-11、F-12 | [§8](data-model.md)、[§12](runtime.md)、[§14](lifecycle.md)。idle / stop / stopped と Drive からの再開 |
| N-01 | [§4](../design-doc.md)。Functions / Queue / Sandbox は必要時のみ起動 |
| N-02 | `runtime.starting`、pre-warm、PoC-4 の計測 |
| N-03 | [§9](event-streaming.md)。公開 seq、journal、stream.continue、再接続 |
| N-04 | [§5](data-model.md)、[§13](runtime.md)、[§17](lifecycle.md)。Drive / Runtime 隔離、policy、egress、secret |
| N-05 | [§15](lifecycle.md)、[§17](lifecycle.md)。API キー、owner 認可、error |
| N-06 | [§8](data-model.md)、[§15](lifecycle.md)、[§19](operations.md)。phase / runtime / turn、log、metrics |

## 23. 残リスクと PoC で確定する事項

| # | 内容 | 対応 |
| --- | --- | --- |
| 1 | Drive 上の OpenCode DB、特に SQLite WAL / lock / fsync / crash consistency | PoC-1 / PoC-3 で正常停止・強制停止を比較する。必要なら停止時の DB 整合化を追加する |
| 2 | OpenCode Go の credential brokering と provider 有効化 | PoC-1 で model list / inference / usage limit を検証する。成立しない場合は設計レビューに戻す |
| 3 | GitHub private clone の credential brokering | PoC-1 で public / private、default branch / commit ref を検証する |
| 4 | OpenCode V2 API 変更 | CLI / client / fixture を固定し、契約試験なしに upgrade しない |
| 5 | `/api/event` の overflow と volatile event 欠落 | 高速受信、spool、durable log 再同期、検出時の `journal_sync_failed` を実証する |
| 6 | 1 Turn の最大時間と Runtime 上限 | 初版は 60 分に制限し、延長・expiring webhook・timeout を実測する |
| 7 | 全 event を Postgres に保存する料金・性能 | batch と index を実測し、必要なら protocol version を上げて delta coalescing / partition を導入する |
| 8 | Realtime の遅延・切断 | DB を正として 2 秒 fallback を維持し、Realtime は最適化とみなす |
| 9 | Queue / Provider の結果不明 | operation / generation / describe / reconcile で冪等に収束させる |
| 10 | コストと起動時間の目標値 | PoC-4 で p50 / p95 / max と料金を測定してから SLO を確定する |
| 11 | Git submodule / LFS、clone 後の Git 操作 | 初版の対象外。追加要件として network・credential・権限を設計する |
| 12 | form / question、外部 MCP、任意 package install | 初版は deny / domain 指定。利用実績を見て許可範囲を見直す |

## 24. 一次資料

調査基準日は 2026-12-17〜18。実装時は固定バージョンの資料と契約試験を優先する。

### Vercel

- [Persistent Sandboxes](https://vercel.com/docs/sandbox/concepts/persistent-sandboxes)
- [Sandbox SDK](https://vercel.com/docs/sandbox/sdk/javascript)
- [Drives](https://vercel.com/docs/sandbox/concepts/drives)
- [Drives SDK](https://vercel.com/docs/drives/sdk-reference)
- [Sandbox pricing and quotas](https://vercel.com/docs/sandbox/pricing)
- [Sandbox lifecycle webhooks](https://vercel.com/docs/sandbox/lifecycle-webhooks)
- [Sandbox firewall / credential brokering](https://vercel.com/docs/sandbox/concepts/firewall)
- [Expose a port](https://vercel.com/docs/sandbox/examples/expose-a-port)
- [Streaming Functions](https://vercel.com/docs/functions/streaming-functions)
- [Functions API](https://vercel.com/docs/functions/functions-api-reference/vercel-functions-package)
- [Functions duration](https://vercel.com/docs/functions/configuring-functions/duration)
- [Node.js versions](https://vercel.com/docs/functions/runtimes/node-js/node-js-versions)
- [Schedules](https://vercel.com/docs/schedules)
- [Queues concepts](https://vercel.com/docs/queues/concepts)
- [Queues SDK](https://vercel.com/docs/queues/sdk)
- [Workflow limits](https://vercel.com/docs/workflows/pricing#workflow-run-limits)

### Supabase / Postgres

- [Supabase Changelog](https://supabase.com/changelog.md)
- [Connecting to Postgres](https://supabase.com/docs/guides/database/connecting-to-postgres)
- [Serverless drivers](https://supabase.com/docs/guides/database/connecting-to-postgres/serverless-drivers)
- [Drizzle](https://supabase.com/docs/guides/database/drizzle)
- [Row Level Security](https://supabase.com/docs/guides/database/postgres/row-level-security)
- [Data API security](https://supabase.com/docs/guides/api/securing-your-api)
- [Realtime Broadcast](https://supabase.com/docs/guides/realtime/broadcast)
- [Realtime Postgres Changes](https://supabase.com/docs/guides/realtime/postgres-changes)
- [Cron](https://supabase.com/docs/guides/cron)
- [Queues](https://supabase.com/docs/guides/queues)
- [PostgreSQL transaction isolation](https://www.postgresql.org/docs/current/transaction-iso.html)
- [PostgreSQL explicit locking](https://www.postgresql.org/docs/current/explicit-locking.html)
- [PostgreSQL multicolumn indexes](https://www.postgresql.org/docs/current/indexes-multicolumn.html)

### OpenCode

- [OpenCode V2 documentation](https://opencode.ai/docs/)
- [OpenCode V2 API](https://opencode.ai/docs/build/api/)
- [OpenCode V2 OpenAPI](https://opencode.ai/docs/openapi.json)
- [OpenCode JavaScript client](https://opencode.ai/docs/build/client/)
- [OpenCode serve / authentication / Docker](https://opencode.ai/docs/cli/web/)
- [OpenCode V1 to V2 migration](https://opencode.ai/docs/migrate-v1/)
- [OpenCode providers](https://opencode.ai/docs/providers/)
- [OpenCode Go](https://opencode.ai/docs/console/go/)
- [OpenCode permissions](https://opencode.ai/docs/permissions/)
- [OpenCode policies](https://opencode.ai/docs/policies/)
- [OpenCode tools](https://opencode.ai/docs/tools/)
- [OpenCode troubleshooting / paths](https://opencode.ai/docs/troubleshooting/)
