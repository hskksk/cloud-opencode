# `@cloud-opencode/control-plane` (T08 + T09 + T10 + T12 + local dev)

Hono + Vercel Functions の Control Plane。

- T08: API key 認証、Session CRUD、idempotency、outbox の即時 publish と Vercel Queue、
  operation worker、pre-warm、履歴取得、owner quota、health、Problem / Accept / cursor。
- T09: `POST /messages`（202 / SSE）、Turn list/get、イベント再購読（SSE Relay）、
  internal callback（`ready` / `heartbeat` / `prompt-accepted` / `events:batch` / `idle`）、
  `turn.dispatch` operation handler、ConversationHistoryReader 接続、Realtime wake-up。
- T10: 公開 `POST /abort` / `POST /runtime/stop`、`turn.interrupt` / `turn.reconcile` /
  `runtime.stop` / `session.delete` worker、二段階 shutdown、Snapshot / Drive の非同期
  削除確認、Schedules → Queue → Reaper、故障注入 test。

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
  Vercel 上の検証環境で行います。Vercel Sandbox では `pnpm runtime:image` で作成した
  Runtime image Snapshot の ID を `RUNTIME_IMAGE_SNAPSHOT_ID` に設定します。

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

### Internal callback

すべて `Authorization: Bearer <Runtime token>` 必須。token は
`HMAC-SHA256(RUNTIME_TOKEN_SECRET, sessionId + runtimeGeneration)` を CP が再計算し、
path の `runtimeId` の pre-auth lookup 後に検証します。`sessionId` と
`runtimeGeneration` を検証し、現在の Runtime 以外・古い generation は拒否します。
callback は冪等です。

- `POST /internal/v1/runtimes/:runtimeId/ready`
  - Runtime を ready にし、active Turn に `runtime.ready` を 1 回だけ append。
- `POST /internal/v1/runtimes/:runtimeId/heartbeat`
  - `heartbeat_at` / `idle_deadline` / `last_activity_at` を更新。
- `POST /internal/v1/runtimes/:runtimeId/turns/:turnId/prompt-accepted`
  - `pending` のみ `running` + `dispatch_state=accepted` + `turn.started`（action `continue`）。
  - `aborting` は維持し、action `interrupt`（`turn.interrupt` operation を必ず 1 つ確保）。
  - 終端済みは `turn.started` を追加せず action `drain_only`。`turn_reconciliations` に
    pending 行を作成し、新規 prompt を止めます。
- `POST /internal/v1/runtimes/:runtimeId/events:batch`
  - `agentSeq` 連続性・重複 batch・`AGENT_SEQ_GAP` / `AGENT_EVENT_AFTER_TERMINAL` を検証し、
    公開 seq は共通 `JournalWriter` だけが採番。terminal event は末尾のみ。
  - terminal batch で `terminalCursor` を保存し、Turn 終端 + activeTurn 解除 + TTL stamp。
  - commit 後 Realtime topic `turn:{turnId}` に `{turnId, lastSeq}` だけを broadcast。
    Realtime 失敗は DB commit / ack を失敗させません。
  - volatile event 欠落シグナル（`*overflow*` event type / `data.overflow` 等）や
    execution terminal event なのに `terminalCursor` がない batch は、CP 側の
    `TurnReconciliationCoordinator` が runtime-agent の reconcile endpoint を呼び、
    `turn_reconciliations` を記録して `failed(journal_sync_failed)` にします。cursor を
    確定できなければ Session を `recovery_required` にします。
- `POST /internal/v1/runtimes/:runtimeId/idle`
  - 条件を満たす場合だけ `runtime.stop` operation を 1 つ登録し
    `{ok: true, idleStopScheduled: true}`。重複 callback は既存 queued operation を再利用。

## T10 lifecycle / Reaper

### 公開 API

- `POST /v1/sessions/:sessionId/abort`
  - body は任意 `{ turnId? }`。`Idempotency-Key` 対応。
  - pending + queued は Session lock 下で `turn.dispatch` を `cancelled`、Turn を即
    `aborted`（`turn.aborted` 追加、`active_turn_id` 解除）。
  - pending + dispatching / reconciling は `aborting` を維持し `turn.reconcile` を登録。
    prompt 受理 callback は `aborting` を保ったまま `turn.started` と `turn.interrupt` を
    1 回だけ確保します。
  - running は `aborting` + `turn.interrupt`。abort / complete の競合は共通 JournalWriter の
    終端 CAS で先勝ちし、遅延 event は終端を上書きしません。
  - deleting 中は `409 SESSION_DELETING`、active Turn なしは `409 NO_ACTIVE_TURN`。
- `POST /v1/sessions/:sessionId/runtime/stop`
  - active Turn（pending / running / aborting）中は `409 SESSION_BUSY`。
  - deleting 中は `409 SESSION_DELETING`。stopping 中の再送は現在の Runtime を返します。
  - 受付時に Session / Runtime を lock して `stopping` へ CAS し `runtime.stop` operation と
    outbox を 1 transaction で登録するため、後続の send / start は `409 RUNTIME_STOPPING`。

### Worker handler

- `turn.interrupt`: runtime-agent `POST /internal/turns/:turnId/interrupt` を generation token で
  呼ぶ。確認済み abort / synthetic terminal は quarantine reconcile 後に終端化、未確認は
  `reconcile_deadline` を設定して `aborting` のまま Reaper に委ねる。
- `turn.reconcile`: quarantine reconcile（`TurnReconciliationCoordinator`）を実行し、cursor 確認後
  に outcome に応じて `completed` / `aborted` / `failed` を終端 CAS。cursor 未確認は
  `failed(internal_error)` + `opencode_session_state=recovery_required` にし、新規 prompt を拒否。
- `runtime.stop`: `shutdown/prepare` → `shutdown/finalize` → Provider `stop`（停止確認込み）→
  Runtime `stopped` + `current_runtime_id` 解除。停止結果不明は retryable / needs_attention。
- `session.delete`:
  - deleting を維持し generation は進めない。現行 Runtime の callback（heartbeat 等）は受け付ける。
  - active Turn を期限付き abort。二段階 shutdown 後に Provider `delete(deleteOrphanSnapshots:true)`
    を呼び、`confirmDeleted`（Sandbox と全 Snapshot の不在）が true になるまで Drive を削除しない。
  - Drive unmount と不在を `describe` で確認後、Drive `delete` → `describe` 不在確認 → DB の
    Runtime / Volume / Session pointer を整理し、Session 行は deleting tombstone として残す。
    Snapshot 非同期削除中は operation を retry し、Sandbox / Snapshot が残る間は Drive も残る。
  - Re-DELETE は同じ `202` を返し、`session.delete` operation を重複登録しない。

### Reaper / Schedules

- `vercel.json` の cron `/api/cron/reaper`（毎分）→ Queue message `{kind:'reaper.run'}` →
  operation worker の `reaperRunner`。message の `idempotencyKey` は分バケットで重複を抑止。
- `runOnce()` は限定 batch で次を回復:
  - 未 publish outbox の即時 dispatch、lease 切れ running operation の requeue / needs_attention
  - stale queued operation（`available_at` が Queue 遅延 + jitter を超過）は outbox を未 publish に
    戻し同じ `operationId` idempotencyKey で再投入
  - TTL 切れ `turn_events` / `idempotency_keys` の bounded DELETE、期限切れ tombstone の順序削除
  - 停滞 Turn（reconcile deadline / timeout / heartbeat 不明）。heartbeat 不明は Provider
    `describe` と agent `/status` で生存確認し、生存中は観測として記録、不明・停止は旧 Runtime を
    停止 + quarantine drain してから `failed(runtime_crashed|turn_timeout|internal_error)`。
    cursor 未確認は `recovery_required`。
  - 停止・idle 超過 Runtime の `runtime.stop` 登録、停滞 deleting Session の `session.delete` 再登録。
- `current_runtime_id` は停止確認済み / 削除確認済みの transaction でのみ解除します。
- cross-owner 候補抽出は `withWorkerScope(workerId)` 内で transaction-local GUC
  `control.reaper_at` / `control.reaper_heartbeat_cutoff` / `control.reaper_stalled_cutoff` /
  `control.reaper_reconcile_cutoff` / `control.reaper_turn_cutoff` /
  `control.reaper_tombstone_cutoff` を設定し、SQL と RLS policy の両方で同じ閾値
  （`runOnce({now})` と jitter 込み）を使います。GUC 未設定時は worker から停滞行が
  見えません（fail-closed）。
- `gcTombstones` は worker 候補抽出後に owner scope の transaction 内で volume の
  `deleted`/不在、live runtime 不在、queued/running operation 不在、active turn 不在を
  再確認してから purge します（RLS の under-visibility に対する安全側の再検証）。

## T09 worker / history / Realtime

- `TurnDispatchHandler`（`turn.dispatch`）は `createControlPlane` が標準登録します。
  T10 の `TurnInterruptHandler` / `TurnReconcileHandler` / `RuntimeStopHandler` /
  `SessionDeleteHandler` も標準登録されます。
  Volume `provisioning` 中は backoff retry、ready 後に Runtime を作成/再利用し、
  `runtime.starting` / `runtime.ready` を JournalWriter で append。`dispatch_state` を
  `dispatching` にして runtime-agent `POST /internal/turns` を呼びます。
  - Runtime 起動・clone 失敗は retry 後に `turn.failed(runtime_start_failed)` /
    `failed(repository_clone_failed)` で終端。
  - prompt HTTP 結果不明（timeout / network / 5xx）は別 message ID で再送せず、
    `dispatch_state=reconciling` + `reconcile_deadline` + `turn_reconciliations` を作り、
    operation を `needs_attention` にします。公開 Turn は `pending` のままです。
  - T10 の lifecycle handler は `createControlPlane` 標準登録です（`extraHandlers` で上書き可）。
- `RuntimeAgentConversationHistoryReader` は `SUPABASE` secret ではなく世代別 Runtime token を
  server-to-server `Authorization` に付けて runtime-agent の
  `GET /internal/sessions/:opencodeSessionId/messages` を呼びます。`default-container` で
  標準接続済みです（未設定時は従来どおり `UnconfiguredConversationHistoryReader`）。
- Realtime は wake-up 専用です。
  - `SupabaseRealtimeWakeService` は server-side secret で Realtime HTTP Broadcast
    (`/realtime/v1/api/broadcast`) と server-side channel subscription だけを使い、
    browser / SSE response / Realtime payload に secret や会話内容を渡しません。
  - payload は `{turnId, lastSeq}` のみ。Relay は wake を DB catch-up のきっかけにし、
    Realtime 切断時は指数 backoff で再 subscribe、接続中も 2 秒ごとの DB poll fallback を
    常時動かします。
  - `SUPABASE_URL` / `SUPABASE_SECRET_KEY` 未設定時は `NoopRealtimeWakeService`
    として DB poll だけで動作します。

## Environment

`docs/design/operations.md` §18 に対応。追加で以下を利用します。

- `CURSOR_SIGNING_SECRET`（未指定時は `API_KEY_PEPPER`）
- `QUEUE_TOPIC`（既定 `control-operations`、`vercel.json` と一致させる）
- `RUNTIME_AGENT_PORT`（既定 `8080`）
- `GITHUB_ALLOWED_REPOSITORIES`（`ownerId:owner/repo` をカンマ区切り。`*:owner/repo` 可）
- `WORKER_LEASE_SECONDS` / `WORKER_RETRY_DELAY_MS` / `WORKER_MAX_ATTEMPTS` / `WORKER_ID`
- `SUPABASE_URL` / `SUPABASE_SECRET_KEY`（任意。Realtime wake-up）
- `TURN_TIMEOUT_MS`（既定 3,600,000）
- `PROMPT_RECONCILE_TIMEOUT_MS`（既定 300,000）
- `RELAY_CLOSE_MARGIN_MS`（既定 30,000）
- `RELAY_MAX_DURATION_MS`（既定 300,000）/ `RELAY_KEEP_ALIVE_MS`（既定 15,000）/
  `RELAY_FALLBACK_POLL_MS`（既定 2,000）/ `RELAY_RECONNECT_BASE_MS` /
  `RELAY_RECONNECT_MAX_MS`
- `AGENT_CALLBACK_TIMEOUT_MS`（既定 15,000）
- `REAPER_STALE_QUEUE_MS`（既定 300,000）/ `REAPER_JITTER_MS`（既定 60,000）/
  `REAPER_HEARTBEAT_TIMEOUT_MS`（既定 300,000）/ `REAPER_STALLED_RESOURCE_MS`（既定 300,000）/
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
