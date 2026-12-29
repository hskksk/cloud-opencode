# 運用 runbook（T12: MVP hardening）

対象: `apps/control-plane`、`supabase/`、`scripts/`。設計は
[docs/design/operations.md](design/operations.md) §18〜§23、
[docs/design/lifecycle.md](design/lifecycle.md) §14〜§17 を正とします。

> 注意: このリポジトリの T12 実装は、実 Vercel / Supabase / GitHub / OpenCode Go の
> credential を使った接続確認を**行っていません**。以下はコードと設計に基づく手順であり、
> 実環境での初回適用時は staging / 検証プロジェクトで確認してください。

## 1. アーキテクチャと運用境界

- **Vercel Functions（Control Plane）**: Hono API。`api/handler.ts` が公開 API、
  `api/queues/operations.ts` が operation consumer、`api/outbox/dispatch.ts` が outbox
  dispatcher、cron `/api/cron/reaper` が Reaper を起動します。
- **Supabase Postgres**: private `control` schema（Data API 非公開、RLS 有効）。
  `control_plane_app` / `control_plane_worker` / `control_plane_dispatcher` の
  3 group role はすべて `NOLOGIN NOINHERIT NOBYPASSRLS` です（詳細は
  [supabase/README.md](../supabase/README.md)）。
- **Vercel Sandbox / Drive / Snapshot**: Session ごとの実行基盤。Drive / OpenCode 履歴は
  Postgres の backup 対象外で、別管理です。
- **Vercel Queue / Realtime**: Queue は outbox の配送先、Realtime は wake-up 専用です。
  Realtime 切断時も DB poll fallback で journal を追従します。
- **OpenCode Go / GitHub**: 実 credential は Vercel 側で brokering し、Sandbox には
  渡しません。Sandbox 内に実キーがないことを前提に運用します。

### 1.1 環境変数と秘密配置

`.env.example` を正とします。秘密は Vercel Secret（本番 / preview）と、migration 用の
ローカル / CI 環境だけに置き、リポジトリや log に出しません。

| 変数 | 配置 | 用途 |
| --- | --- | --- |
| `DATABASE_URL` | Vercel secret | アプリ用 Supavisor Transaction Pooler |
| `DIRECT_DATABASE_URL` | 運用 CLI / CI / migration | direct / session 接続（Pooler 不可） |
| `API_KEY_PEPPER` / `API_KEY_PEPPER_PREVIOUS` | Vercel secret | API key HMAC の現行 / ローテーション前 pepper |
| `RUNTIME_TOKEN_SECRET` | Vercel secret | Runtime token の HMAC 鍵 |
| `CURSOR_SIGNING_SECRET` | Vercel secret | 一覧 cursor 署名（未指定時は `API_KEY_PEPPER`） |
| `SUPABASE_URL` / `SUPABASE_SECRET_KEY` | Vercel secret | Realtime Broadcast（任意） |
| `OPENCODE_GO_API_KEY` / `GITHUB_TOKEN` | Vercel secret | egress brokering 元（Sandbox へ渡さない） |
| `SANDBOX_IMAGE` | Vercel | 本番では GitHub Actions が公開した VCR イメージの `:latest` 参照 |
| `RATE_LIMIT_PER_MINUTE` / `RATE_LIMIT_WRITE_PER_MINUTE` | Vercel | owner 単位 rate limit（既定 600 / 120、0 で無効） |
| `LOG_LEVEL` | Vercel | JSON logger の出力下限（既定 `info`） |
| `MAX_CONCURRENT_RUNTIMES_PER_OWNER` | Vercel / DB | owner quota（既定 1） |

Runtime に渡すのは非秘密の version / model / CP URL と、当該 generation の Runtime token、
OpenCode loopback password だけです。Supabase / Vercel / GitHub / OpenCode Go の実 secret を
Sandbox へ出さないでください。

`gh` の API 権限は `GITHUB_TOKEN` に依存します。`GITHUB_ALLOWED_REPOSITORIES` の owner 別
制限は GraphQL に適用されず、許可 repository がある各 owner が同じ token の全権限を使えます。
共有してよい repository と操作だけを token に許可し、owner ごとの隔離が必要な環境では使わないでください。
設定や token の変更は、新しく作成または再開される Sandbox で確認してください。

### 1.2 Runtime イメージの公開と切り替え

`Runtime image` workflow は対象の PR で Linux amd64 イメージをビルドします。
`main` への push では同じイメージを Control Plane プロジェクトの Vercel Container Registry に
コミット SHA と `latest` の両方のタグで公開します。
初回や再実行時には `main` を指定して GitHub Actions の Run workflow から実行できます。

Runtime は Ubuntu 24.04 ベースで、Node.js 24 / npm / pnpm、Python 3 / venv / uv、
mise、Git / Git LFS、GitHub CLI、curl、jq、ripgrep、C/C++ ビルドツールを同梱します。
OpenCode の非対話シェルでは mise のデータと shims を Drive 上の
`/vol/home/.local/share/mise` に置きます。プロジェクトのランタイム導入やパッケージ取得は
Sandbox の許可ドメインに依存します。`gh` のインストールは GitHub API 認証を意味しません。

1. [VCR の GitHub OIDC 設定](https://vercel.com/docs/container-registry/github-actions) に従い、
   対象の Control Plane プロジェクトに `vercel-container-registry` の read-write ポリシーを作ります。
   issuer は `https://token.actions.githubusercontent.com`、claims は
   `aud=https://github.com/hskksk`、`repository=hskksk/cloud-opencode`、`ref=refs/heads/main` に限定します。
2. GitHub Actions のリポジトリ変数に `VERCEL_TEAM_ID`（`team_...`）、`VCR_TEAM_SLUG`、
   `VCR_PROJECT`（Control Plane の Vercel プロジェクト名）を設定します。
3. Vercel の Images で `latest` が Ready になったら、Workflow Summary の `SANDBOX_IMAGE` の値を
   Production の環境変数に設定し、Control Plane を再デプロイします。以後は `main` にマージして
   公開が完了すると、新しく作成される Sandbox が `latest` を使います。イメージ更新ごとの環境変数変更や
   Control Plane の再デプロイは不要です。`OPENCODE_VERSION` を明示する場合はイメージ内の固定版に合わせます。
   特定のビルドに固定する場合は、同じ Summary の `DIGEST_REFERENCE` を `SANDBOX_IMAGE` に設定します。
4. 既存 Sandbox は通常の停止・次回起動で切り替わります。移行前の standalone イメージ用 snapshot
   （`runtime-image-*`）は、対象プロジェクトで対応する ID と参照元 Sandbox がないことを確認し、
   Vercel の管理画面から削除します。セッションに紐づく旧 snapshot は Sandbox の削除時に回収します。

## 2. API key の運用手順

公開 API キーは `scripts/manage-api-key.ts` で管理します。キーは `co_<prefix>_<secret>`
形式で、DB には `key_prefix` と `HMAC-SHA256(pepper, secret)`（`key_hash`）だけを保存します。
平文は発行時に一度だけ stdout へ出力されます。出力をログやチャットに貼り付けないでください。

実行例（TypeScript のまま実行する場合）:

```bash
DIRECT_DATABASE_URL='postgresql://...' API_KEY_PEPPER='...' \
  pnpm dlx tsx scripts/manage-api-key.ts <subcommand> [options]
```

- `DIRECT_DATABASE_URL` は Supabase Transaction Pooler ではなく direct / session 接続を使います。
- `DIRECT_DATABASE_URL` 未設定・`API_KEY_PEPPER` 未設定は exit code 1 と明確なエラーになります。
- `--json` を付けると 1 行の JSON を出力します（`keyHash` や pepper は出力しません）。

### 2.1 発行（bootstrap）

```bash
... manage-api-key.ts create --owner own_xxx --name "Team A" \
  [--expires-at 2027-01-01T00:00:00Z] [--json]
```

- owner が存在しなければ `--name` の名前で `control.owners` を作成します。
- owner が既に存在する場合はその owner に新しい key を追加します（`--name` は既存名を
  上書きしません）。
- 出力の `apiKey` を secret manager へ保存し、検証後は平文を破棄します。

### 2.2 ローテーション

**キー単体の rotation（推奨・無停止）**

```bash
... manage-api-key.ts rotate --key-id key_xxx [--expires-at <iso>] [--json]
```

- 同一 owner の新しいキーを発行し、既定では旧キーを同じ transaction で `revoked_at` にします。
- `--expires-at` を省略すると旧キーの `expires_at` を引き継ぎます。
- 旧キーを猶予付きで残す場合は `--no-revoke-old` を付け、クライアント移行後に
  `revoke --key-id <旧keyId>` を実行します。

**API key pepper の rotation（全キー対象）**

`DbApiKeyService` は current pepper に加えて `API_KEY_PEPPER_PREVIOUS` を受け付けます。
previous pepper で一致したキーは、認証成功時に current pepper へ**自動 rehash**されます。

1. Vercel の環境変数で `API_KEY_PEPPER` を新しい値に、`API_KEY_PEPPER_PREVIOUS` を旧値に
   設定し、再デプロイします（両方を同時に切り替える）。
2. しばらくクライアントの通常認証を流し、previous pepper のキーが current pepper へ
   rehash されるのを待ちます。rehash 済みの確認例:

   ```sql
   select count(*) as pending_rehash
   from control.api_keys
   where revoked_at is null
     and (last_used_at is null or last_used_at < $rotation_started_at::timestamptz);
   ```

   `pending_rehash` に残るキーは `manage-api-key.ts rotate --key-id ...` で個別に更新するか、
   クライアントへ再認証させます。失効・未使用キーは放置せず `revoke` してください。
3. 残りが 0（またはすべて revoke 済み）になったら `API_KEY_PEPPER_PREVIOUS` を削除して
   再デプロイします。以後、旧 pepper のキーは 401 になります。

注意:

- `CURSOR_SIGNING_SECRET` が未設定の場合、cursor 署名は `API_KEY_PEPPER` にフォールバック
  します。pepper rotation の影響で既存の署名付き cursor が無効になるため、本番では
  `CURSOR_SIGNING_SECRET` を明示設定してください。
- pepper / previous pepper を CLI やログに出力しないでください。

### 2.3 失効（revoke）

```bash
... manage-api-key.ts revoke --key-id key_xxx [--json]
```

- `revoked_at` を設定します。同じ key への再実行は冪等（既存の `revoked_at` を維持）です。
- 既存の HTTP request 中の認証済み処理は完了し得ます。新規認証は即時に 401 になります。

### 2.4 一覧確認

```bash
... manage-api-key.ts list --owner own_xxx [--json]
```

出力するのは `id` / `ownerId` / `keyPrefix` / `expiresAt` / `revokedAt` / `lastUsedAt` /
`createdAt` のみで、`key_hash` は出力しません。

### 2.5 owner の disable / enable

公開 API からの owner 管理はありません。direct 接続で運用 SQL を実行します
（本番ではアプリ用 LOGIN role ではなく、権限を絞った管理接続を使います）。

```sql
-- disable: 全キーが認証で拒否される（401）
update control.owners
set status = 'disabled', updated_at = now()
where id = 'own_xxx';

-- enable
update control.owners
set status = 'active', updated_at = now()
where id = 'own_xxx';
```

緊急時は owner disable を優先し、必要なら該当キーを `revoke` します。

## 3. 監視・alert・ログ

### 3.1 監視項目（設計 §19.1）

主な計測対象:

- Drive 作成時間、Sandbox cold / warm start、Git clone、OpenCode ready の時間
- Turn 受理から `turn.started` までの時間、Turn 総時間、終端別件数
- OpenCode event 受信から spool、ingest commit、Relay 配信までの遅延
- agentSeq / publicSeq の gap、再送件数、Realtime 切断、DB fallback 件数
- Queue delivery 回数、operation 停滞、Reaper 回復件数、orphan resource 件数
- SSE 接続数、再接続回数、`stream.continue` 回数、journal 410 件数
- Runtime 稼働時間、Drive 容量、Snapshot 容量

MVP の alert 対象: Turn 終端不整合、停滞 deleting、古い outbox、連続する journal sync failure。
加えて lease 切れ、`needs_attention` operation、`recovery_required` session、Runtime error /
heartbeat 停止、孤立気味の Runtime を `scripts/ops-alerts.ts` で点検します。

### 3.2 `scripts/ops-alerts.ts`

`DIRECT_DATABASE_URL` で `control` schema を読み取り、JSON を stdout に出力します。

```bash
DIRECT_DATABASE_URL='postgresql://...' \
  pnpm dlx tsx scripts/ops-alerts.ts [--samples 5] [--stale-outbox-ms 300000] ...
```

出力形式: `{ "checkedAt": "<iso>", "ok": true|false, "alerts": [{ "code", "severity", "count", "samples"? }] }`

- exit code: `0` = alert なし、`2` = alert あり、`1` = 実行エラー。
- samples は ID・state・時刻などの安全な項目だけで、prompt 本文・payload・secret・
  DB URL は出力しません。
- `--help` で全オプションを表示します。閾値は flag または env で上書きできます。

| alert code | severity | 既定閾値 | 意味 |
| --- | --- | --- | --- |
| `OUTBOX_STALE_UNPUBLISHED` | critical | `REAPER_STALE_QUEUE_MS` (300,000ms) | `published_at IS NULL` のまま `available_at` を過ぎた outbox |
| `OPERATION_LEASE_EXPIRED` | critical | `ALERT_LEASE_GRACE_MS` (0) | `running` で lease 切れ（`lease_expires_at` なし/期限切れ）の operation |
| `OPERATION_STALE_QUEUED` | warning | `REAPER_STALE_QUEUE_MS` | `queued` のまま `available_at` を過ぎた operation |
| `OPERATION_NEEDS_ATTENTION` | critical | なし | `needs_attention` の operation |
| `TURN_RECONCILE_OVERDUE` | critical | `ALERT_RECONCILE_GRACE_MS` (0) | active Turn の `reconcile_deadline` 超過 |
| `TURN_STALE_ACTIVE` | warning | `TURN_TIMEOUT_MS` (3,600,000ms) | pending/running/aborting の Turn が timeout 超過 |
| `DELETING_SESSION_STALLED` | critical | `REAPER_STALLED_RESOURCE_MS` (300,000ms) | 削除中の Session が停止（Volume が `deleted` でない） |
| `SESSION_RECOVERY_REQUIRED` | critical | なし | `opencode_session_state = 'recovery_required'` |
| `JOURNAL_SYNC_FAILED_RECENT` | critical | `ALERT_RECENT_WINDOW_MS` (24h) | 直近の `failed(journal_sync_failed)` Turn |
| `RUNTIME_ERROR` | critical | なし | `runtimes.state = 'error'` |
| `RUNTIME_HEARTBEAT_STALE` | warning | `REAPER_HEARTBEAT_TIMEOUT_MS` (300,000ms) | 非 stopped Runtime の heartbeat 停滞 |
| `RUNTIME_STOPPING_STALLED` | warning | `REAPER_STALLED_RESOURCE_MS` | `stopping` のまま停滞した Runtime |
| `RUNTIME_ORPHAN` | warning | なし | live Runtime が Session の `current_runtime_id` から参照されていない |
| `SESSION_STALE_RUNTIME_POINTER` | warning | なし | Session の `current_runtime_id` が `stopped` Runtime を指す |
| `VOLUME_STALLED` | warning | `REAPER_STALLED_RESOURCE_MS` | `provisioning` / `deleting` のまま停滞した Volume |

関連 env: `ALERT_STALE_OUTBOX_MS`, `ALERT_LEASE_GRACE_MS`, `ALERT_STALLED_RESOURCE_MS`,
`ALERT_HEARTBEAT_TIMEOUT_MS`, `ALERT_TURN_TIMEOUT_MS`, `ALERT_RECONCILE_GRACE_MS`,
`ALERT_RECENT_WINDOW_MS`, `ALERT_MAX_SAMPLES`、および `config.ts` と同じ
`REAPER_*` / `TURN_TIMEOUT_MS`。定期実行（cron / 監視基盤）では exit code 2 を alert として
扱い、`code` ごとに通知します。仕様上、`deleting_at` が残る tombstone は監視対象外です
（`gcTombstones` が保持期間後に削除します）。

### 3.3 構造化ログと masking

- `createDefaultControlPlane` は `LOG_LEVEL`（既定 `info`）の JSON logger
  （`apps/control-plane/src/util/logging.ts`）を使います。1 行 1 JSON:
  `{ time, level, msg, ...fields }`。level は debug < info < warn < error でフィルタします。
- HTTP リクエスト完了ごとに `request_completed` を記録します:
  `requestId`, `method`, `path`, `status`, `durationMs`, 認証済みなら `ownerId`。
  headers / request body / API key / token は記録しません。
- 内部エラーは `request_failed` に `requestId`, `method`, `path`, `status`, `code`,
  `errorName` だけを記録します（error message 全文は乗せません）。
- 調査時は `requestId`（HTTP header `x-request-id` でも返却）から、outbox / operation の
  `operationId`、Turn / Session ID をたどります。payload や会話内容はログに出しません。
- masking は `maskSecrets` が再帰的に適用されます:
  - フィールド名ベース: `authorization`, `cookie`, `token`, `secret`, `password`,
    `apiKey` / `api_key`, `keyHash` / `key_hash`, `pepper`, `credential`, `private_key` 等を
    `[REDACTED]` に置換。
  - 文字列パターン: `Bearer <token>` / `Basic <token>`、`co_<prefix>_<secret>` API key、
    `ghp_` / `github_pat_` GitHub token、`sk-...`、JWT、URL の userinfo
    （`postgresql://user:pass@host` の userinfo）、`NAME_SECRET=value` 形式の env 代入。
  - ネスト・配列・Error・循環参照・深さ超過・長すぎる文字列（既定 2048 文字で truncate）も
    安全に処理します。
- `safeErrorSummary`（operation / outbox の `last_error` 用）も error message を同パターンで
  mask してから 160 文字に切り詰めます。secret を含み得る message をそのまま保存しないで
  ください。

## 4. rate limit / quota とコスト上限

- 認証後（`/v1/health` は対象外）に owner 単位の rate limit がかかります。
  - global: 全 `/v1/*` リクエスト、`RATE_LIMIT_PER_MINUTE`（既定 600 / 分）
  - write: POST / PATCH / DELETE / PUT、`RATE_LIMIT_WRITE_PER_MINUTE`（既定 120 / 分）
  - `0` で該当 scope を無効化。
  - 超過時は `429 RATE_LIMITED` + `Retry-After` + `RateLimit-Limit` / `RateLimit-Remaining` /
    `RateLimit-Reset` ヘッダ。未認証は従来どおり 401 が先です。
- 実装は `InMemoryRateLimiter`（固定ウィンドウ、`services/rate-limit.ts`）で、
  **インスタンス単位の best-effort** です。Vercel Functions のように複数インスタンスが並ぶ
  環境では合計が設定値を超え得ます。ハードな上限は Vercel Firewall / 外部 gateway でも
  設定してください。分散制限が必要になった場合は `createControlPlane({ rateLimiter })` に
  Postgres / Redis ベースの `RateLimiter` port 実装を注入して差し替えます。
- owner quota: `MAX_CONCURRENT_RUNTIMES_PER_OWNER`（既定 1）。超過は `409 SESSION_BUSY` /
  quota エラーとして扱われます。
- コスト上限の目安:
  - **Vercel**: Sandbox は idle 中も memory 課金対象。`IDLE_TIMEOUT_MS`（既定 10 分）と
    `TURN_TIMEOUT_MS`（既定 60 分、24h 未満）を長く放置しない。Drive / Snapshot は Sandbox
    削除だけでは止まらないため削除確認（`confirmDeleted`）を維持する。Functions duration /
    Queue / Log Drain の使用量をダッシュボードで確認する。
  - **Supabase**: DB サイズ、Realtime メッセージ数、backup / PITR の保持を管理する。
    `JOURNAL_TTL_HOURS`（24h）と `IDEMPOTENCY_TTL_HOURS`（48h）の TTL GC、古い outbox /
    operation / tombstone の整理で容量を抑える。
  - **OpenCode Go**: 5 時間 / 週 / 月の利用上限を把握し、provider error を区別して記録する。
    `OPENCODE_ALLOWED_MODELS` と `OPENCODE_DEFAULT_MODEL` で許可モデルを絞る。
  - 費用アラート（Vercel / Supabase / OpenCode の請求通知）を有効にし、月次で確認する。

## 5. 障害対応

共通の原則:

- **別 message ID で Turn を再送しない**（同じ message ID / 同じ Idempotency-Key の照会・
  条件付き再送だけを行う）。
- **generation を勝手に進めない**。停止確認・Drive unmount 確認前の新 Runtime 作成は禁止。
- Turn を黙って成功にしない。terminal 不整合は `failed` / `aborted` と failure reason で
  確定させ、必要なら `recovery_required` にする。
- 旧 Runtime の生存が不明なまま同じ Drive を別 Runtime に mount しない。
- payload / prompt / secret をログ・alert 出力・incident ticket に貼らない。

### 5.1 Turn 終端不整合

検出: `ops-alerts.ts` の `TURN_RECONCILE_OVERDUE` / `TURN_STALE_ACTIVE` /
`JOURNAL_SYNC_FAILED_RECENT`、または `GET /v1/sessions/:id/turns/:turnId` と journal の不一致。

確認 SQL:

```sql
select id, session_id, owner_id, status, dispatch_state, runtime_generation,
       reconcile_deadline, started_at, ended_at, failure_reason
from control.turns
where status in ('pending', 'running', 'aborting')
   or (status = 'failed' and failure_reason = 'journal_sync_failed')
order by updated_at desc
limit 20;

select id, session_id, active_turn_id, current_runtime_id
from control.managed_sessions
where active_turn_id is not null
limit 20;
```

復旧: Reaper の `recoverStalledTurns` が Provider `describe` / agent `/status` で生存確認し、
必要なら旧 Runtime 停止 + quarantine drain 後に終端化します。手動で介入する場合も
`turn_reconciliations` と journal の cursor を確認し、正規の Reconcile / abort / stop
service（operation 経由）で終端化します。cursor 未確認のまま成功扱いにしないでください。

### 5.2 停滞 deleting

検出: `DELETING_SESSION_STALLED`。Sandbox / Snapshot の非同期削除待ちや `session.delete`
operation の停滞です。

確認 SQL:

```sql
select s.id, s.owner_id, s.deleting_at, s.current_runtime_id, s.active_turn_id,
       v.state as volume_state, v.provider_ref,
       (select state from control.runtimes r
        where r.session_id = s.id order by r.generation desc limit 1) as runtime_state
from control.managed_sessions s
left join control.volumes v on v.session_id = s.id and v.owner_id = s.owner_id
where s.deleting_at is not null
order by s.deleting_at desc
limit 20;

select id, type, state, attempts, lease_expires_at, updated_at
from control.operations
where session_id = $session_id and type = 'session.delete'
order by created_at desc limit 5;
```

復旧: 再 DELETE は idempotent に同じ 202 を返します。Reaper が `session.delete` を再登録
します（既存の queued/running/succeeded があれば重複しません）。Sandbox と全 Snapshot の
不在を `describe` で確認するまで Drive を削除しない、という順序を守ります。

やってはいけないこと: generation を先に進める、deleting を idle/error に戻す、外部 resource の
削除完了前に DB 行を物理削除する。

### 5.3 stale outbox

検出: `OUTBOX_STALE_UNPUBLISHED`。

確認 SQL:

```sql
select oe.id, oe.operation_id, oe.topic, oe.published_at, oe.publish_attempts,
       op.type, op.state, op.available_at
from control.outbox_events oe
join control.operations op on op.id = oe.operation_id
where oe.published_at is null
order by oe.created_at
limit 20;
```

復旧: `api/outbox/dispatch.ts` または Reaper が `operationId` を Queue の idempotencyKey として
同じ outbox を再 publish します。Queue 重複は DB lease で冪等です。手動で別 operation を
作らず、既存 operation の状態と Queue の受け入れ状況を確認します。

### 5.4 lease 切れ / needs_attention operation

検出: `OPERATION_LEASE_EXPIRED` / `OPERATION_NEEDS_ATTENTION` / `OPERATION_STALE_QUEUED`。

確認 SQL:

```sql
select id, type, owner_id, session_id, turn_id, state, attempts, max_attempts,
       available_at, lease_owner, lease_expires_at, updated_at
from control.operations
where state in ('queued', 'running', 'needs_attention')
order by updated_at desc
limit 30;
```

`last_error` は `safeErrorSummary` で mask 済みの短い文字列だけを使います。復旧は
Reaper の lease recovery（同一 `operationId` の Queue idempotencyKey で再投入）と、
handler の冪等な再実行です。`needs_attention` は自動再試行しないため原因を確認し、
対象 Turn / Session の状態を確認した上で正規の操作（abort / reconcile / delete の再実行）を
行います。

### 5.5 journal_sync_failed

検出: `JOURNAL_SYNC_FAILED_RECENT`、Turn の `failure_reason = 'journal_sync_failed'`。

確認 SQL:

```sql
select id, session_id, owner_id, status, failure_reason, ended_at,
       opencode_start_cursor, opencode_end_cursor, last_agent_seq, last_seq
from control.turns
where failure_reason = 'journal_sync_failed'
order by ended_at desc nulls last
limit 20;

select turn_id, reason, state, reconciled_agent_seq, created_at, updated_at
from control.turn_reconciliations
order by updated_at desc
limit 20;
```

volatile event 欠落（overflow）や execution terminal event に `terminalCursor` がない場合に
発生します。cursor が確定できなければ Session は `recovery_required` になります。
journal は会話履歴の正ではないため、失われた delta の再構成は保証せず、
`GET /messages` で履歴を取り直します。

### 5.6 recovery_required

検出: `SESSION_RECOVERY_REQUIRED`。新規 prompt は `409 SESSION_RECOVERY_REQUIRED` で拒否
されます。

確認 SQL:

```sql
select id, owner_id, opencode_session_id, opencode_session_state,
       opencode_durable_cursor, current_runtime_id, updated_at
from control.managed_sessions
where opencode_session_state = 'recovery_required';
```

復旧: まず該当 Session の active Turn / reconciliation を確認し、Runtime を停止して
Drive 上の OpenCode 状態と durable cursor を確認します。自動で状態を `ready` に戻す
SQL を打つ前に、quarantine drain / reconcile の結果と OpenCode 履歴の整合を確認します。
復旧不能な場合は Session を DELETE して新規 Session を作成するのが安全です
（同じ Session ID での履歴継続を無理に再開しない）。

### 5.7 Runtime error / heartbeat 停止 / 孤立 Runtime

検出: `RUNTIME_ERROR` / `RUNTIME_HEARTBEAT_STALE` / `RUNTIME_STOPPING_STALLED` /
`RUNTIME_ORPHAN` / `SESSION_STALE_RUNTIME_POINTER`。

確認 SQL:

```sql
select r.id, r.session_id, r.owner_id, r.generation, r.state, r.provider,
       r.sandbox_name, r.heartbeat_at, r.idle_deadline, r.lease_owner,
       r.lease_expires_at, r.updated_at, s.current_runtime_id
from control.runtimes r
join control.managed_sessions s
  on s.id = r.session_id and s.owner_id = r.owner_id
where r.state <> 'stopped'
order by r.updated_at desc
limit 20;
```

復旧: Provider `describe` / agent `/status` で生存確認し、停止・停止確認後に Reaper または
`runtime.stop` operation で `stopped` にします。`current_runtime_id` は停止 / 削除確認済み
transaction でのみ解除します。旧実装の生成物や対象外 Runtime を手動で削除せず、Provider の
`describe` 結果に基づき通常の shutdown 経路を使ってください。

### 5.8 Sandbox の喪失

検出: Provider の `describe` が Sandbox 不在を返した、または Runtime 起動失敗。

復旧: 設定済みの custom image と既存 Drive から同名 Sandbox を再構築します。Drive も初期化する必要が
ある場合は黙って空 Drive を作らず、Session を error / `VOLUME_EXPIRED` として扱い、
ユーザーへ状態を通知します。旧 Runtime の停止確認前に Drive を別 Runtime へ mount しないで
ください。

### 5.9 Provider / Queue 障害

- Provider（Vercel）障害: Runtime / Volume / Snapshot 操作は retryable / needs_attention に
  なり、Reaper が lease / stalled を回復します。create/session API の失敗を盲目的に別 ID で
  再作成せず、`Idempotency-Key` で再送します。
- Queue 障害: outbox は DB に残るため、復旧後に dispatcher / Reaper が同じ
  `operationId` で再 publish します。Queue の重複配信は operation lease で冪等です。
- OpenCode Go / GitHub: `llm_error` / `repository_clone_failed` は非同期 Turn 失敗として
  通知されます。credential の有効性・利用上限・許可モデル / 許可 repository を確認します。

### 5.10 Reaper 停止

検出: Queue / Schedule の未実行、`REAPER_*` alert の増加、cron ログ欠落。

確認: `/api/cron/reaper` の実行履歴、Queue `control-operations` の配送、cron 設定
（`vercel.json`）、Vercel の deployment / region 状態を確認します。Reaper は Vercel Schedule → Queue → operation worker の `reaperRunner` 経由で起動します。Reaper が止まっても
Queue からの通常 operation 配送は継続しますが、lease recovery / TTL GC / stale outbox /
stalled delete の回復が止まるため、原因（deploy 失敗、環境変数不備、DB 接続 / RLS 設定）
を解消して再デプロイします。復旧後は `ops-alerts.ts` で解消を確認します。

### 5.11 Reaper の RLS と worker role

- アプリ / Worker / Dispatcher は専用 LOGIN user を作り、対応する group role
  （`control_plane_app` / `control_plane_worker` / `control_plane_dispatcher`）を `GRANT`
  して使います。これらは `NOBYPASSRLS` です。`postgres` / `supabase_admin` / table owner
  をアプリや Worker の接続に使わないでください。
- Worker / Reaper は transaction-local GUC（`control.worker_id` と `control.reaper_*` の
  時刻閾値）を設定して cross-owner 候補を限定 batch で読み取ります。既存 migration
  （`supabase/migrations/20261219000100_control_rls_and_roles.sql`）に加え、Reaper 用の
  worker policy は `supabase/migrations/20261219000200_reaper_worker_rls_policies.sql` で
  追加されています。詳細と GUC 仕様は [supabase/README.md](../supabase/README.md) を参照
  してください。
- `DIRECT_DATABASE_URL` を使う運用 CLI（`manage-api-key.ts` / `ops-alerts.ts`）や
  migration / backup は管理接続であり、アプリの least-privilege 接続とは分離します。
  least-privilege 接続の Worker role を `BYPASSRLS` にして回避しないでください。

## 6. Backup / restore

### 6.1 対象と前提

- **Postgres（`control` schema）**: Supabase の自動 backup / PITR、または `pg_dump` で保護
  します。prompt 本文・journal・idempotency のレスポンス・API key hash を含むため、
  ダンプは secret と同等に扱い、暗号化した保存先へ置きます（リポジトリに置かない）。
- **Drive / OpenCode 履歴（SQLite / Workspace）**: Postgres backup の対象外です。
  別途、Provider の保持期間・Snapshot / Drive のバックアップ方針で管理します。
- **Queue / Realtime**: 揮発性。DB の outbox / operation から再構築します。

### 6.2 Supabase backup / PITR

Supabase プロジェクトの Dashboard / CLI で Backup と PITR の有効状況・保持期間を確認し、
復旧手順を staging で演習します。PITR 復元はプロジェクトを指定時点へ巻き戻すため、
実行前に影響範囲（他機能と共有していないか）を確認してください。

### 6.3 `pg_dump` / `pg_restore` の手順例

```bash
# バックアップ（direct / session 接続、サーバーと同 major の pg_dump を使う）
export DIRECT_DATABASE_URL='postgresql://...'
pg_dump "$DIRECT_DATABASE_URL" \
  --schema=control \
  --format=custom \
  --file="control-$(date +%Y%m%d%H%M%S).dump"

# 検証: 別 DB（または一時ローカルスタック）へ復元
createdb -h 127.0.0.1 -p 56424 -U postgres restore_check
# 先に migration を適用して schema / role / policy を用意する
for f in $(ls supabase/migrations/*.sql | sort); do
  psql 'postgresql://postgres:postgres@127.0.0.1:56424/restore_check?sslmode=disable' \
    -v ON_ERROR_STOP=1 -f "$f"
done
# データのみ復元（本番リストアでは既存データを消す可能性があるため必ず確認してから）
pg_restore --data-only --no-owner --no-privileges \
  --dbname 'postgresql://postgres:postgres@127.0.0.1:56424/restore_check?sslmode=disable' \
  control-YYYYMMDDHHMMSS.dump
```

- 既存 DB へ上書きする `pg_restore --clean` は本番では実行しないでください。まず空 DB へ
  復元し、検証後に切り替えます。
- schema ごと復元する場合は group role（`control_plane_*`）と `GRANT` が migration と
  一致していることを確認します。role が存在しないと policy / grant の復元が失敗します。
- 復元した DB へアプリを向ける前に、restore 時点以降の外部 resource 差分を確認します。

### 6.4 復元後の検証

1. migration と一致していること（`supabase db advisors` / `supabase test db` は staging で）。
2. 行数・FK 整合・active Turn / live Runtime の一意制約:
   ```sql
   select count(*) from control.managed_sessions;
   select count(*) from control.turns where status in ('pending','running','aborting');
   select count(*) from control.runtimes where state <> 'stopped';
   select count(*) from control.managed_sessions where active_turn_id is not null;
   ```
3. `ops-alerts.ts` が exit 0（または既知の差分だけ）になること。
4. `/v1/health` が 200、検証用 API key で `GET /v1/sessions` が読めること。
5. Drive / Sandbox / Snapshot の実在を Provider で確認し、DB に残る
   `current_runtime_id` が指す先がない場合は Reaper / runtime.stop で収束させます。
   復元により削除済み resource への参照が復活し得るため、二重課金と stale pointer を
   必ず点検します。
6. 復元後に発行・失効した API key の差分を確認し、必要なら `manage-api-key.ts` で
   再発行 / revoke します（backup 時点の key_hash が戻るため）。

### 6.5 ローカル演習例

```bash
# 自前の一時コンテナ（既存の検証用コンテナには触れない）
docker run -d --name cloud-opencode-restore-pg \
  -e POSTGRES_PASSWORD=postgres -p 127.0.0.1:56424:5432 \
  public.ecr.aws/supabase/postgres:17.11.0.011
for f in $(ls supabase/migrations/*.sql | sort); do
  PGPASSWORD=postgres psql 'postgresql://postgres:postgres@127.0.0.1:56424/postgres?sslmode=disable' \
    -v ON_ERROR_STOP=1 -f "$f"
done
# seed → pg_dump → truncate / drop schema → 再 migration → pg_restore → ops-alerts で検証
# 終了後は自分のコンテナだけを停止・削除する
docker rm -f cloud-opencode-restore-pg
```

## 7. Migration 運用手順

- 適用は `DIRECT_DATABASE_URL`（direct / session 接続）を使います。Pooler では
  `pg_dump` / migration の lock・prepared statement 挙動が異なります。
- migration ファイルは `supabase/migrations/` に連番で追加し、**適用済みファイルを書き換え
  ません**。
- Supabase CLI で remote に適用する手順（`supabase/migrations/` を `supabase_migrations.schema_migrations` の履歴で管理する）:

  ```bash
  supabase db push --db-url "$DIRECT_DATABASE_URL" --dry-run
  supabase db push --db-url "$DIRECT_DATABASE_URL"
  ```

  `supabase link --project-ref <ref>` 済みなら `supabase db push --linked` でも適用できます
  （Supabase CLI の version によっては `--linked` の代わりに `--remote`。リポジトリの
  固定版は 2.122.0）。`--db-url` を使う場合、パスワードの特殊文字は URL エンコードします。
  `psql` で既に適用済みのプロジェクトへ `db push` すると履歴が未記録のため再適用を試みるので、
  その場合は `supabase migration repair` で適用済み version を記録するか、新規 DB へ適用します。
- CLI を利用できない環境では CI と同じ `psql` でも適用できます:

  ```bash
  for file in $(ls supabase/migrations/*.sql | sort); do
    psql "$DIRECT_DATABASE_URL" -v ON_ERROR_STOP=1 -f "$file"
  done
  ```

  ローカルでは `supabase db reset` / `supabase migration up` を使います。
  `psql` で適用する場合は transaction 単位になるよう `ON_ERROR_STOP=1` と、必要なら
  ファイル内の `BEGIN/COMMIT` を確認します。
- `control` schema は Supabase Data API の exposed schema に**追加しません**
  （`supabase/config.toml` の `[api].schemas` は変更しない）。
- 適用後に advisors を確認します:
  `supabase db advisors --db-url "$DIRECT_DATABASE_URL" --type security`（0 件を維持）、
  `--type performance`（既知の INFO / WARN 以外を減らす）。`--linked` の場合は
  `supabase db advisors --linked --type security`。RLS の変更は
  `supabase test db` で検証します。
- rollback は前方修正（forward fix）を原則とします。緊急時も新規 migration を追加して
  戻します。データや列の削除は expand / contract:
  1. expand: 新列 / 新 table / 新 policy を追加（既存コードと互換）。
  2. デプロイ・dual write / backfill（bounded batch、lock 時間管理）。
  3. 切替・検証。
  4. contract: 旧列 / 旧 policy の削除は別 migration で、数回のデプロイ後に実施。
- 長時間 lock を避けるため、大 table への index / constraint 追加は `CONCURRENTLY` や
  別 migration を検討し、適用前に staging で時間を計測します。
- 破壊的変更（DROP / TRUNCATE / type 変更）は backup 取得後、変更点と復旧手順を
  PR / 変更記録に残して実施します。

## 8. Secret rotation

| Secret | 影響 | 手順の要点 |
| --- | --- | --- |
| `API_KEY_PEPPER` / `API_KEY_PEPPER_PREVIOUS` | 公開 API キーの HMAC。全キーが対象 | §2.2。current と previous を同時に設定してデプロイし、rehash 完了を確認後に previous を削除。`CURSOR_SIGNING_SECRET` 未設定だと cursor も無効化される |
| `RUNTIME_TOKEN_SECRET` | Runtime token の HMAC。稼働中 Runtime の callback 認証に影響 | オンライン二重受け入れはない。active Turn のない時間帯に Runtime を停止 / drain し、secret 更新・再デプロイ後に新 generation の Runtime から新しい token を導出する。旧 Runtime の callback は 401 になるため、先に reconcile / stop を完了させる |
| `CURSOR_SIGNING_SECRET` | 一覧 cursor の署名鍵 | 既存 cursor は `400 INVALID_CURSOR` になるのでクライアントは先頭から再取得する。データ欠損はない。`API_KEY_PEPPER` と独立して設定する |
| `SUPABASE_SECRET_KEY` | Realtime Broadcast / server-side subscription の認証 | Supabase で新 key を発行し Vercel secret を更新・再デプロイ。旧 key を失効。Realtime が失敗しても DB poll fallback（2 秒）で継続する。`SUPABASE_URL` 未設定時は Noop |
| `OPENCODE_GO_API_KEY` | egress brokering 経由の LLM 呼び出し | OpenCode Go で新 key を発行し Vercel secret 更新・再デプロイ。移行確認後に旧 key を失効。provider error / 利用上限を監視 |
| `GITHUB_TOKEN` | private repository の Git / GitHub API | GitHub で新 token を発行し Vercel secret 更新・再デプロイ。旧 token を失効。`repository_clone_failed` と `GITHUB_ALLOWED_REPOSITORIES` を確認 |

共通: 変更は Vercel の environment（production / preview / development）ごとに行い、
変更後にヘルスチェック・認証スモーク・`ops-alerts.ts` を確認します。secret の値を
ログ・PR・チャット・ダンプへ残さないでください。

## 9. CI 手順と例外対応

`.github/workflows/ci.yml`:

- **check job**: `pnpm/action-setup@v4` で pnpm `11.25.0`、`actions/setup-node@v4` で
  Node `24`（pnpm cache）。`pnpm install --frozen-lockfile` の後、DB 環境変数なしで
  `pnpm check`（typecheck / lint / format / unit・contract test。DB integration test は
  skip される）。
- **db job**: PostgreSQL と Supabase CLI の `pg_prove` の Docker イメージを、タグ・OS・アーキテクチャごとに
  GitHub Actions キャッシュへ保存します。ヒット時は `docker load` で復元し、ミス時は ECR から取得して
  `docker save` で保存します。PostgreSQL は復元後に `docker run --pull=never` で起動し、
  `pg_isready` で確認します（`POSTGRES_PASSWORD=postgres`、`127.0.0.1:5432`）。
  Supabase CLI のバージョンを更新するときは `PG_PROVE_IMAGE` も確認します。`postgresql-client` を入れ、
  `supabase/migrations/*.sql` を名前順に `psql -v ON_ERROR_STOP=1` で適用。
  `supabase/setup-cli@v1`（version `2.122.0`）で
  `supabase test db --db-url "postgresql://postgres:postgres@127.0.0.1:5432/postgres?sslmode=disable"`。
  その後 `TEST_DATABASE_URL` を設定して
  `pnpm --filter @cloud-opencode/db test` → `pnpm --filter @cloud-opencode/control-plane test`
  を**順次**実行します（各テストは `control` table を truncate するため並列実行しない）。

例外対応:

- CI の一時的な失敗（runner / network）は再実行してよい。同じテストを skip したり
  workflow を編集して迂回しない。
- security advisor / pgTAP / DB integration の失敗は merge をブロックする。修正は
  前方 migration かコードで行う。
- 緊急修正（hotfix）は main へ直接ではなく、最小差分の PR を作り、check job を必須に
  したままレビューを省略しない。DB migration を含む場合は db job の成功を確認する。
- CI が落ちたまま別作業を積まない。原因が既存の flaky と判断する場合も issue に記録し、
  再現条件を残す。

## 10. Postmortem テンプレート

```markdown
# Incident: <短いタイトル>

- 発生日時: YYYY-MM-DD HH:MM JST（UTC: ...）
- 検出日時 / 検出方法: （ops-alerts の code / 監視 / ユーザー報告など）
- 影響範囲: （owner / Session / Turn 数、期間、機能）
- 重大度: SEV-1 / SEV-2 / SEV-3
- 対応者:

## サマリー
何が起き、どう復旧したか（3〜5 行）。

## タイムライン
- HH:MM 検知 …
- HH:MM 調査 …
- HH:MM 復旧操作 …
- HH:MM 解消確認（ops-alerts / スモーク）

## 根本原因
（コード / 設定 / 外部依存 / 運用のどこか。証拠となる requestId / operationId / 時刻）

## 影響とデータ整合
- Turn 終端 / journal / outbox / Runtime / Drive / Snapshot の状態
- データ欠損・重複・課金影響の有無

## 対応内容
実施した操作と、実施しなかった選択肢（例: 別 message ID 再送をしなかった理由）。

## うまくいったこと / 改善点

## 再発防止アクション
| アクション | 担当 | 期限 | 状態 |
| --- | --- | --- | --- |

## 秘密情報の扱い
ログ・チケット・この文書に secret / prompt / payload を含めていないことを確認した。
```

Postmortem には secret、API key、DB URL、prompt 本文、event payload 全文を記載しません。
必要な場合は `[REDACTED]` と ID / 時刻だけを残します。

### scoped Reaper の毎分実行

M2 の切替前に、Control Plane に `REAPER_CRON_SECRET` を設定し、Supabase Vault に同じ値を `reaper_cron_secret` として登録します。Vault の `reaper_cron_url` には Control Plane の `/api/cron/reaper` の HTTPS URL を登録します。検証環境で `pg_cron` と `pg_net` を有効にし、M2 で毎分の POST を設定します。

```sql
select cron.schedule('cloud-opencode-scoped-reaper', '* * * * *', $$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'reaper_cron_url'),
    headers := jsonb_build_object('Authorization', 'Bearer ' ||
      (select decrypted_secret from vault.decrypted_secrets where name = 'reaper_cron_secret')),
    body := '{}'::jsonb
  );
$$);
```

202 は Queue への登録を示します。処理の完了は `control.reaper_scan.last_success_at` で確認します。停止時は `cron.unschedule('cloud-opencode-scoped-reaper')` を実行します。鍵更新時はスケジュールを停止し、Vault と Control Plane の値を揃え、認証済み POST が 202 を返してから再開します。旧 Vercel スケジュールを使う間は `CRON_SECRET` を設定します。scoped への切替時は旧スケジュールの停止も確認します。

### scoped 切替の DB リハーサル

旧 writer、Queue consumer、Cron を停止し、各 Drive と旧 Sandbox の停止・接続解除・削除をライブで照合してから実行します。検証環境では使い捨て DB と Drive を使います。既存 [移行手順](design/turn-scoped-sandbox-plan.md) のバックアップと照合一覧を保存します。

同じ `psql` セッションで `BEGIN` し、次の一時表に照合済みデータを読み込みます。削除済み Drive の要求 ID は空欄で構いません。稼働済み Drive は対応する成功済み provision operation を記録します。

```sql
BEGIN;
CREATE TEMP TABLE scoped_volume_evidence (
  volume_id text PRIMARY KEY,
  session_id text NOT NULL,
  provider_ref text,
  region text NOT NULL,
  provider_state text NOT NULL CHECK (provider_state IN ('released', 'deleted')),
  provision_operation_id text
) ON COMMIT DROP;
```

`\copy scoped_volume_evidence FROM 'verified-volumes.csv' CSV HEADER` で記録を読み込み、`\i scripts/scoped-cutover.sql` を実行します。事前条件が成立すると、確定済み provision 記録と次世代番号を補完し、旧会話を DB 照合対象にします。リハーサルは `ROLLBACK` で終え、同じデータに対して再実行できることを確認します。本番の `COMMIT` は M2 の運用者が実行します。

G1、障害注入、切替後の既定の保持期間を満たすまで、旧 API・worker・RLS の廃止は保留します。本番切替後に未解決の Drive 予約や dirty が残る場合は scoped 対応版に切り戻します。

### G1 と F01〜F12 の検証 CLI

リポジトリのルートで `pnpm scoped:acceptance --list` を実行すると、F01〜F12 と
割り当て済みの自動テストを確認できます。migration を適用済みの使い捨て PostgreSQL を
用意し、その接続先を `TEST_DATABASE_URL` に設定してください。

```sh
pnpm scoped:acceptance F03 F06
pnpm scoped:acceptance faults
```

`faults` は F01〜F12 に関連する既存の Vitest スイートをまとめて実行します。
指定したケースでスイートが重なる場合は一度だけ実行します。これは自動回帰確認です。
各ケースの合否は [受け入れ試験の一覧](design/turn-scoped-sandbox-plan.md#受け入れ試験の一覧)
の注入条件・期待結果と照合してください。特に F09 の Webhook 導入時の試験と、
F12 の旧 Control Plane と更新済み Console を組み合わせた試験は別途実施します。
新規環境で旧データ・旧クライアントの移行がない場合は、F12 の移行固有部分を対象外として記録します。

G1 の Drive 検査では、専用 Vercel 試験 Project の ID、Team ID、トークンをそれぞれ
`G1_VERCEL_PROJECT_ID`、`G1_VERCEL_TEAM_ID`、`G1_VERCEL_TOKEN` に設定します。
`G1_REGION` と、Node.js 24 を含む固定 runtime イメージ
`G1_SANDBOX_IMAGE`（`@sha256:…` で固定）も設定します。

```sh
pnpm scoped:acceptance G1 --test-environment
```

実行ごとに専用 Drive と Sandbox を作成し、二重 read-write mount の拒否、SQLite の
WAL と rollback journal の排他、プロセス強制終了時の commit/rollback、再 mount 後の
整合性、stop から接続情報が消えるまでの時間を検査します。永続 Sandbox では停止した
session から作成された snapshot と、同名での再開時に新しい session ID・timeout・Drive の
接続先が反映されることも確認します。標準出力の JSON 行を試験記録に
保存し、複数回の観測値を比較してください。作成したリソースは終了時に削除します。
失敗時に出力された Drive 名で試験 Project 上の残存 Sandbox と Drive を確認できます。

通常の実 OpenCode 2 Turn は、scoped モードの検証用 Control Plane と API キーを
`CONTROL_PLANE_URL`、`POC_API_KEY` に設定し、次のコマンドで確認できます。

```sh
pnpm poc:verify --execute --stage poc1,poc2 --allow-remote --create-test-session --run-turn
```

G1 の合否には、設計書にある 25 分の interrupt、30 分の Sandbox 強制終了、
Control Plane の解放前 create の抑止、Cron/Queue 障害注入の結果も必要です。
上のコマンドの実行結果と合わせて試験記録に残してください。
