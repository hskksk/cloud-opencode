# `@cloud-opencode/control-plane` (T08 + T09 + T10 + T12 + local dev)

Hono + Vercel Functions の Control Plane。

- Session の CRUD、Drive 用意、履歴、API key 認証と owner 分離を提供します。
- 指示を受け付けると 1 Turn 用に Runtime を予約し、Sandbox を開始または再開します。
- 終端時は SQLite と journal を確定し、Sandbox 停止と Drive 解放を検証してから公開終端を記録します。
- Supabase の毎分 POST から Queue に Reaper を登録し、期限切れ Turn と未確定の外部リソースを回収します。

## 固定 version

- `hono@5.0.3`
- `@hono/vercel@1.0.1`
- `@vercel/queue@0.12.1`
- `@vercel/functions@4.0.4`
- `zod@4.6.7`
- `drizzle-orm@0.45.4`
- `@supabase/supabase-js@2.120.1`（T09 追加。server-side Realtime のみ）

## Vercel Functions

- `api/handler.ts`: 公開 API（`src/functions/public-api.ts`。認証 middleware は `/v1/*`）。
  Vercel Web Function として扱うため、default export ではなく `GET` / `POST` などの named export を使います。
  Vercel の非 Next.js Function は `[...route]` の catch-all を扱わないため、`vercel.json` の
  rewrite で `/v1/*` と `/internal/v1/*` を `/api/handler?__path=...` に渡し、handler 側で
  元のパスへ復元します。`getDefaultPublicApiHandler()` は T09 route extensions を自動で登録します。
- `scripts/build-vercel.mjs`: Vercel の `vercel-build` で API エントリを workspace パッケージ
  込みの自己完結な ESM バンドル（`vercel-bundles/*.mjs`）にし、`api/*.ts` をそれを再 export
  する薄いラッパーへ置き換えます（Vercel は pnpm workspace のリンク先を Function に
  同梱しないため）。バンドルは `.gitignore` 対象です。
- `api/queues/operations.ts`: `@vercel/queue` の `handleCallback` で受ける operation consumer。
  `vercel.json` の `experimentalTriggers` は topic `control-operations` を購読する。
- `api/outbox/dispatch.ts`: 即時 publish が中断された outbox を再送する dispatcher。
  `waitUntil` は応答後の即時 publish 補助にのみ使い、正は DB の outbox と operation lease。

Queue の `idempotencyKey` には常に `operationId` を使い、message payload にも同じ
`operationId` を含めます。重複 publish / delivery は Queue と DB lease の両方で冪等です。

## ローカル開発サーバー（Vercel 不要）

`src/dev-server.ts` は Vercel Functions の代わりに素の Node HTTP で同じ Hono アプリを
起動します。Vercel 専用サービスはローカル代替に配線されます。

- Sandbox / Drive: `FakeRuntimeProvider` / `FakeVolumeProvider`
- Queue: `FakeQueuePublisher` を in-process の `OperationWorker` が 200 ms ごとに drain
- Realtime: Noop

```bash
# local Postgres（supabase start か検証用コンテナ）
export DATABASE_URL='postgresql://postgres:postgres@127.0.0.1:54322/postgres'
export API_KEY_PEPPER='...' RUNTIME_TOKEN_SECRET='...'
pnpm --filter @cloud-opencode/control-plane dev
# または root で
pnpm dev:control-plane
```

- `PORT`（既定 3000、`0` で空きポート）、`HOST`（既定 `127.0.0.1`）、`LOG_LEVEL`、
  `DEV_REAPER=1`（60 秒ごとに Reaper 実行）を環境変数で指定できます。
- `.env.local` / `.env` があれば起動時に読み込みます（export 済みの値を上書きしません）。
- Runtime callback 用の Control Plane URL は、実際に listen した `http://<HOST>:<PORT>` から
  自動導出します（`CONTROL_PLANE_URL` 環境変数は読みません）。
- API key は `scripts/manage-api-key.ts` で作成します（[runbook](../../docs/runbook.md) §2）。
- 実際の Sandbox / Drive / Queue / cron は動かないため、実機 E2E は `vercel dev` または
  Vercel 上の検証環境で行います。

### mock OpenCode での Turn 疎通

Vercel も実 OpenCode CLI も使わず、Control Plane → 実 runtime-agent → mock OpenCode
（`packages/opencode-adapter/src/mock-server.ts`）で Turn を 1 周させるスクリプトがあります。

```bash
DATABASE_URL='postgresql://postgres:postgres@127.0.0.1:54322/postgres' \
  pnpm dev:turn-e2e
```

Session 作成、ready Runtime の seed、runtime-agent 起動、message 送信、Turn 終端、
公開 journal seq の連続性まで確認し、成功時に `PASS local turn e2e` を出力します。
実際のモデル推論は行わず、OpenCode の HTTP API をモックします。

## T09 API / callback

### 公開 API

- `POST /v1/sessions/:sessionId/messages`
  - `Accept: application/json`（省略・`*/*` 含む）は `202` + `Turn`。
  - `Accept: text/event-stream` は `200` + SSE（先頭 `turn.accepted`、`id: 0`）。
  - `Accept` は idempotency request hash に含めず、同じ `Idempotency-Key` で JSON / SSE を
    切り替えても同じ Turn に接続します。未対応 Accept は Turn を作らず `406`。
  - 受理は `TurnRepository.accept`（内部で共通 `JournalWriter`）と `turn.dispatch`
    operation / outbox を 1 transaction で作成し、commit 後に outbox を publish します。
- `GET /v1/sessions/:sessionId/turns` / `GET /v1/sessions/:sessionId/turns/:turnId`
  - owner scope 必須。Turn 一覧は署名済み keyset cursor（`(createdAt, id)`、降順）。
- `GET /v1/sessions/:sessionId/turns/:turnId/events`
  - DB journal（`control.turn_events`）だけを読みます。Runtime 停止中も保持範囲を返します。
  - cursor は `Last-Event-ID` 優先、次に `after`。exclusive（指定 seq の次から）。
  - 未来 cursor / 不正 cursor は `400 INVALID_CURSOR`。TTL 切れ / 保持範囲欠落は
    `410 JOURNAL_EXPIRED`。空 journal は `after < lastSeq` で 410、`after = lastSeq` は
    200 の空ストリームで終了。終端 Turn の `after = lastSeq` も 200 で即終了。
  - 実イベントは `id: seq` / `event:` / `data:`。`stream.continue` は journal 対象外で
    SSE id を付けず、`{afterSeq}` は最後に配信した実イベント seq。
  - 15 秒ごとに `: keep-alive`。Function deadline の安全マージン到達時は
    `stream.continue` を送って正常終了します。client の cancel / 切断は Turn abort や
    OpenCode interrupt へ伝播しません。
  - `Accept` は未指定 / `*/*` / `text/event-stream` を許可し、それ以外は `406`。

### Runtime Agent と Reaper

Runtime Agent は Runtime token と generation を使って `ready`、`prompt-accepted`、
`events:batch`、期限通知、Drive 回収結果を送信します。実行終端イベントと cursor は先に保存され、
`turn.finish` が停止と解放を確認した後に公開終端を確定します。

`POST /v1/sessions/:sessionId/abort` は queued Turn を即時中断し、予約済み Turn の停止を
`turn.finish` に委ねます。Session 削除は Sandbox・Snapshot の不在と Drive の解放を確認してから
Drive を削除し、削除済みの Session を tombstone として保持します。

`POST /api/cron/reaper` は `REAPER_CRON_SECRET` で認証し、分バケットで重複排除して Queue に
登録します。Reaper は期限到達・未解放の回収、削除の再試行、保持期限を超えた行の整理を担当します。
削除候補の横断参照は worker ロールと transaction-local の期限設定で制限します。

## T09 worker / history / Realtime

- `turn.dispatch` は Drive の解放と Sandbox の所有情報を確認し、予約した Turn を送信します。
- 履歴 GET は稼働中の所有確認済み agent、または確定済みメッセージのキャッシュを読みます。
- SSE は Postgres journal を再読込でき、Realtime は更新の通知に使います。

## Environment

`docs/design/operations.md` §18 に対応。追加で以下を利用します。

- `CURSOR_SIGNING_SECRET`（未指定時は `API_KEY_PEPPER`）
- `QUEUE_TOPIC`（既定 `control-operations`、`vercel.json` と一致させる）
- `RUNTIME_AGENT_PORT`（既定 `8080`）
- `GITHUB_ALLOWED_REPOSITORIES`（`ownerId:owner/repo` をカンマ区切り。`*:owner/repo` 可）
- `WORKER_LEASE_SECONDS` / `WORKER_RETRY_DELAY_MS` / `WORKER_MAX_ATTEMPTS` / `WORKER_ID`
- `SUPABASE_URL` / `SUPABASE_SECRET_KEY`（任意。Realtime wake-up）
- `TURN_TIMEOUT_MS`（既定 1,500,000）/ `SANDBOX_TIMEOUT_MS`（既定 1,800,000）。Turn の期限を Sandbox の期限より短くする
- `SCOPED_SANDBOX_IDLE_DELETE_MS`（既定 8 日）
- `REAPER_CRON_SECRET`（Supabase の毎分 POST で使用。Vault の `reaper_cron_secret` と同じ値）
- `PROMPT_RECONCILE_TIMEOUT_MS`（既定 300,000）
- `RELAY_CLOSE_MARGIN_MS`（既定 30,000）
- `RELAY_MAX_DURATION_MS`（既定 300,000）/ `RELAY_KEEP_ALIVE_MS`（既定 15,000）/
  `RELAY_FALLBACK_POLL_MS`（既定 2,000）/ `RELAY_RECONNECT_BASE_MS` /
  `RELAY_RECONNECT_MAX_MS`
- `AGENT_CALLBACK_TIMEOUT_MS`（既定 15,000）
- `REAPER_STALE_QUEUE_MS`（既定 300,000）/ `REAPER_JITTER_MS`（既定 60,000）/
  `REAPER_STALLED_RESOURCE_MS`（既定 300,000）/
  `REAPER_TOMBSTONE_RETENTION_MS`（既定 30 日）

## Extension points

- `src/container.ts`: `createControlPlane({ extraHandlers, historyReader, deletionService, realtime })`
- `src/workers/operation-worker.ts`: `worker.registerHandler(handler)`。T09 が `turn.dispatch` を
  登録済み。T10 は `runtime.stop` / `session.delete` / `turn.interrupt` / `turn.reconcile` /
  Reaper を登録。
- `src/services/extensions.ts`: `TurnApiService`, `TurnEventsRelayService`,
  `InternalIngestService`, `RuntimeLifecycleService`, `ReaperService` の port 定義。
- `src/t09/routes.ts`: `createT09Services(container, options)` と
  `createT09RouteExtensions(container, options)`。`createApp(container, extensions)` の
  extension として渡します。`default-container` は Supabase Realtime と
  RuntimeAgentConversationHistoryReader を標準接続します。
- `src/t09/reconcile.ts`: `TurnReconciliationCoordinator`。T10 の abort / stop / delete /
  Reaper から quarantine reconcile と `failed(journal_sync_failed)` 終端に再利用できます。
- `src/t09/realtime.ts`: `RealtimeWakeService` を差し替え可能（テストでは fake）。
- `src/services/history-service.ts`: `ConversationHistoryReader`。

## 統合時の注意

- **runtime-agent の履歴 route**: T07 時点の `apps/runtime-agent` には OpenCode メッセージ一覧の
  internal route がありません。T09 の `RuntimeAgentConversationHistoryReader` は
  `GET /internal/sessions/:opencodeSessionId/messages?limit=&order=&cursor=` を期待します。
  実接続時に runtime-agent 側へこの route（または同等の reader 実装）の追加が必要です。
- **turn.interrupt / turn.reconcile / runtime.stop / session.delete**: T10 で標準登録済みです。
  `TurnReconciliationCoordinator` が runtime-agent `/internal/turns/:turnId/reconcile` と
  `turn_reconciliations` を一貫して扱います。
- **Reaper の cross-owner 読み取り**: `supabase/migrations/20261219000200_reaper_worker_rls_policies.sql`
  が `control_plane_worker` 向けの最小限の停滞行 SELECT policy を追加します。policy の依存は
  `managed_sessions -> turns -> runtimes`（volumes / operations は managed_sessions を参照）で
  非循環です。`turns.runtime_id` が NULL で `managed_sessions.current_runtime_id` のみが停滞
  runtime を指す turn は worker から見えませんが、Reaper は可視候補だけを処理し、owner scope
  の再確認（`gcTombstones` / `scheduleRuntimeStop` / `session.delete` 登録）で誤爆を防ぎます。
  owner-scoped worker / `control_plane_app` の owner 分離は従来どおりです。operations / outbox /
  TTL GC の既存 worker policy は変更していません。
- **test**: `test/t10.integration.test.ts` が abort/stop/delete/Reaper/故障注入（実行中 abort、
  complete 競合、二段階 shutdown、Snapshot 非同期削除、Drive 削除順、stale outbox/lease、
  heartbeat 欠落、Sandbox/agent crash、prompt 結果不明、Queue 重複、delete/start 競合）を
  検証します。

## Test

`TEST_DATABASE_URL` / `DATABASE_URL` があれば local Supabase の `control` schema に対して
integration test を実行します。未設定時は integration test を skip します。

```bash
TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:56422/postgres \
  pnpm --filter @cloud-opencode/control-plane test
```

integration test は同じ DB の `control` table を truncate するため、専用の local stack で実行し、
`vitest.config.ts` の `fileParallelism: false` を維持してください。T09 の integration test は
fake Queue / Realtime / runtime-agent / OpenCode reader と local Postgres (RLS) で、
受理直後・delta 途中・終端直前・agent 再起動後の切断再接続、重複/欠番、abort 競合、
callback 重複、overflow reconcile を検証します。
