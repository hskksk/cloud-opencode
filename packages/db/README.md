# `@cloud-opencode/db`

Drizzle ORM + postgres.js で Supabase local の private `control` schema を操作する package です。
固定 version: `drizzle-orm@0.45.4`、`postgres@4.3.0`。

## 接続と transaction

```ts
import { createDb, createDbFromEnv } from '@cloud-opencode/db';

const { db, sql, close } = createDbFromEnv();
// or: createDb({ url: process.env.DATABASE_URL!, max: 5 })
```

- `prepare: false`（Supabase Transaction Pooler 互換）、`max` は既定 5。
- 接続は `postgres` / table owner ではなく、`control_plane_*` group role を
  付与された LOGIN user を使う。`SET LOCAL ROLE` は transaction 内だけで有効。
- `withAppOwnerScope` / `withWorkerScope` / `withWorkerOwnerScope` /
  `withDispatcherScope` は `SET LOCAL ROLE` + transaction-local GUC
  (`control.owner_id`, `control.worker_id`, `control.publish_outbox_id` 等) を設定し、
  `40001` / `40P01` は transaction 全体を最大 3 回 retry する。
- 外部 API 呼び出し（Provider / OpenCode / Queue publish）は必ず transaction の外で行う。
  Outbox は `listDueOutbox()` → 外部へ publish → `markOutboxPublished()` の 2 段階。
- Lock 順は `Session -> Runtime -> Turn -> event` に統一。`acquireJournalLocks()` /
  `JournalWriter` がこの順で `FOR UPDATE` する。

## 認証前 lookup と RLS

- `lookupApiKeyByPrefix(prefix)`: `control.api_key_prefix` のみ設定し、`owner_id=''`。
  matching prefix の `api_keys` 1 行だけが見える。HMAC / revoke / expiry 検証は呼び出し側。
- `lookupRuntimeForAuth(runtimeId)`: `control.runtime_id` のみ設定し、`owner_id=''`。
  path の runtime 1 行だけが見える。token / generation 検証後に `withAppOwnerScope` へ進む。
- Owner 確定後の query はすべて `owner_id` predicate を SQL にも明示する。
- Worker claim は `control.worker_id` を `lease_owner` と一致させ、claim 後に
  owner-scoped transaction へ移る。Dispatcher 更新は `control.publish_outbox_id` を
  1 行ごとに設定する。

## 主な API

### Session

`SessionRepository` / `createSessionInTransaction`, `getSessionById`,
`getSessionDetail`, `updateSession`, `beginSessionDelete`

- `create()` は Session + Volume(`provisioning`) + `volume.provision` operation + outbox を
  1 transaction で作る。`idempotency` 指定時は `(owner, method, path, key)` を同じ
  transaction で確保・完了する。
- `getSessionDetail()` は Volume / 現在 Runtime / active Turn / 未完了 reconciliation を返し、
  domain の `deriveSessionPhase()` で phase を導出する。
- `beginSessionDelete()` は `deleting_at` を設定し、`current_runtime_id` / generation は維持する。

### Turn

`TurnRepository` / `acceptTurnInTransaction`, `getTurnById`, `listTurns`,
`getTurnJournal`, `markPromptAcceptedInTransaction`, `abortTurnInTransaction`

- `accept()`: Idempotency 確保 → Session `FOR UPDATE` → Runtime lock → 検査 →
  Turn(`pending`/`queued`) 挿入 → Session CAS → `JournalWriter` で `turn.accepted` **seq 0** →
  `turn.dispatch` operation + outbox → idempotency 完了を 1 transaction で行う。
- `markPromptAccepted()`: `prompt_accepted` callback。pending は `running` + `turn.started`、
  aborting は interrupt 登録、terminal は `drain_only` を返す。OpenCode session ID は不変。
- `abort()`: pending+queued は即 `aborted`（dispatch operation cancel + terminal event）、
  それ以外は `aborting` にして `turn.interrupt` / `turn.reconcile` operation を重複なく登録。

### JournalWriter

`new JournalWriter(db, options?)` / 各 `*InTransaction` 関数

- `append()`: CP 生成 event (`turn.accepted`, `runtime.starting`, `runtime.ready`,
  `turn.started`)。決定論的な `eventId` で重複を冪等化し、終端後の遅延 event は
  追加せず audit log へ記録。
- `appendAgentBatch()`: `firstAgentSeq` が `lastAgentSeq + 1` の連続 batch だけを適用。
  - 保存済み batch の再送は同じ `ackAgentSeq` / `lastSeq` を返す。
  - 欠番・重複は `AGENT_SEQ_GAP`、terminal が末尾でない batch は
    `AGENT_EVENT_AFTER_TERMINAL`。
  - execution terminal を含む batch は同じ transaction で全 batch event、
    `turn.completed|failed|aborted`、Turn 終端、`active_turn_id` 解除、
    全 event の `expires_at = ended_at + 24h`、`opencode_end_cursor` と
    Session の `opencode_durable_cursor`、Runtime `busy -> ready` を原子化する。
- `appendTerminal()`: CP 主導の終端。すでに別の終端が確定していれば追加せず ignored を返す。
- すべての公開 `seq` は Turn の `last_seq` から JournalWriter だけが採番する。

### Idempotency

`beginIdempotency()`, `completeIdempotency()`, `failIdempotency()`

- `acquired` / `replay` / `in_progress` を返す。hash 不一致は `IDEMPOTENCY_CONFLICT`。
- in-progress lease 切れは DB clock で再取得可能。既定 TTL 48h / lease 30s。

### Operations / Outbox

`OperationRepository` / `claimOperation`, `claimOperations`, `recoverExpiredLeases`,
`completeOperation`, `requeueOperation`, `cancelQueuedOperationsForTurnInTransaction`,
`listDueOutbox`, `markOutboxPublished`, `republishStaleOutbox`

- `claimOperations()` は short transaction の `FOR UPDATE SKIP LOCKED`、attempts +1、
  `lease_owner = workerId`。処理は別の owner-scoped transaction で行う。
- 完了 / retry / lease 切れ回収は `lease_owner` を fencing に使う。
- Outbox payload は `operationId`, 対象 ID, `runtimeGeneration`, `traceId` に限定する。

### 終端後 quarantine reconciliation

`ReconciliationRepository` / `beginReconciliationInTransaction`,
`updateReconciliationDrainInTransaction`, `completeReconciliationInTransaction`

- `begin()` は公開 journal に触れず `turn_reconciliations` を作成し、Turn を `reconciling` にする。
- `drain()` は確認済み `reconciled_agent_seq` / `end_cursor` / details を保存。
- `complete()` は domain の `evaluateReconciliationOutcome()` に従い、
  cursor 確定時は `complete` + Session `ready` + durable cursor 更新、
  未確定時は `error` + Session `recovery_required` にする。
  `terminalTurn` 指定時は terminal event / Turn 終端 / activeTurn 解除を同じ transaction で行う。

## Integration test

Supabase local は既存 project と port を共有しないよう、隔離した workdir で起動する。
（Supabase official docs: `--workdir` で config を読み替え、 `project_id` と各 `port` を
別 project と重複しない値にする。`supabase db start` は Postgres だけを起動する。）

```bash
# 1. repo の supabase を壊さないよう一時 workdir に migrations と config をコピーし、
#    project_id と port (例: 56320-56329) を変更して起動
# 2. package の test を実行
DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:56322/postgres \
  pnpm --filter @cloud-opencode/db test
```

`DATABASE_URL` / `TEST_DATABASE_URL` が未設定の integration test は skip される。
Test は `control` 全 table を truncate してから実行するため、専用 stack でのみ実行すること。

## 統合メモ

- root `tsconfig.json` の `references`、root `vitest.config.ts` の projects への追加は
  統合担当が行う（本 package では変更していない）。
- `pnpm-lock.yaml` に `drizzle-orm@0.45.4` / `postgres@4.3.0` と `packages/db` importer が入る。
- OpenCode / Vercel / Queue の外部呼び出しはこの package に含めない。
