# データモデル・DB・状態設計

[設計書トップ](../design-doc.md) ｜ [前: 全体アーキテクチャ](../design-doc.md) ｜ [次: イベント・SSE](event-streaming.md)

## 5. ドメインモデルと不変条件

```mermaid
classDiagram
  class Owner {
    id
    name
    status
  }
  class ApiKey {
    id
    ownerId
    keyPrefix
    keyHash
    expiresAt
    revokedAt
  }
  class ManagedSession {
    id
    ownerId
    title
    repositoryUrl
    repositoryRef
    opencodeSessionId
    opencodeSessionState
    activeTurnId
    currentRuntimeId
    version
    deletingAt
  }
  class Volume {
    id
    sessionId
    providerRef
    region
    state
    maxSizeGiB
  }
  class Runtime {
    id
    sessionId
    generation
    sandboxName
    sandboxSessionId
    state
    agentEndpoint
    heartbeatAt
    leaseExpiresAt
  }
  class Turn {
    id
    sessionId
    status
    inputText
    opencodeUserMessageId
    opencodeAssistantMessageIds
    lastAgentSeq
    lastSeq
    leaseExpiresAt
    failureReason
  }
  class TurnEvent {
    turnId
    seq
    eventId
    agentSeq
    type
    payload
    expiresAt
  }
  class Operation {
    id
    type
    sessionId
    generation
    state
    attempts
    availableAt
  }
  class OpenCodeSession {
    <<external>>
    id
    location
    messages
  }

  Owner "1" --> "0..*" ApiKey
  Owner "1" --> "0..*" ManagedSession
  ManagedSession "1" --> "1" Volume
  ManagedSession "1" --> "0..*" Runtime : 世代履歴
  ManagedSession "1" --> "0..*" Turn
  ManagedSession "1" ..> "0..1" OpenCodeSession : 遅延作成
  ManagedSession "1" --> "0..*" Operation
  Turn "1" --> "0..*" TurnEvent : TTL あり
  Volume "1" o-- "0..1" OpenCodeSession : DBを格納
```

### 5.1 不変条件

1. ManagedSession と Drive は 1:1 で、他セッションと共有しない
2. Drive を read-write mount できる Runtime は同時に 1 つだけとする
3. `opencodeSessionId` は初回 Turn で一度だけ払い出し、以後変更しない。実体の作成に失敗しても別 ID を作り直さない。ManagedSession ID と OpenCode Session ID は同じ `ses_` 接頭辞を持ち得るが別 namespace の値であり、同一値を流用しない
4. `pending / running / aborting` の Turn は 1 セッションに最大 1 つとし、DB の partial UNIQUE と Session CAS で保証する
5. Turn の終端は 1 回だけ確定する。古い generation、重複 event、遅延 callback は終端を上書きしない
6. 公開 `(turnId, seq)` は一意で、採番は CP のみが行う
7. 公開 Turn 終端 event の追加、Turn 終端化、`activeTurnId` 解除は原子化する
8. `deleting` は Turn callback、stop、Reaper で上書きしない。新規 message / start / patch は拒否する
9. 失ってはいけないデータは `/vol` にだけ置く。runtime token 以外の永続秘密情報を Sandbox image / Snapshot に書かない
10. Turn journal は再接続用の一時バッファであり、会話履歴の正は OpenCode DB と Workspace に残す
11. Runtime と agent は Supabase credential、GitHub token、OpenCode Go 実キーを保持しない

### 5.2 Drive レイアウト

```text
/vol
├─ workspace/                    Git clone 先。OpenCode の cwd
├─ home/
│  ├─ .local/share/opencode/     OpenCode DB、log、repos 等
│  ├─ .local/state/opencode/
│  ├─ .config/opencode/
│  └─ .cache/opencode/
└─ .runtime-agent/
   ├─ meta.json                  schemaVersion、IDs、source、clone状態
   ├─ turns/<turnId>/
   │  ├─ state.json              Turn dispatch / prompt の内部状態
   │  └─ events.ndjson           eventId + agentSeq の raw spool
   └─ ack/<turnId>.json          CP が確認した agentSeq
```

`meta.json` は復旧用の複製であり、DB の `opencodeSessionId` と不一致なら新規 ID を発行せず復旧エラーにする。`state.json` と `events.ndjson` の schemaVersion を持ち、runtime-agent 更新時の migration 手順を設ける。

OpenCode には少なくとも次を設定する。

```text
HOME=/vol/home
XDG_DATA_HOME=/vol/home/.local/share
XDG_CONFIG_HOME=/vol/home/.config
XDG_STATE_HOME=/vol/home/.local/state
XDG_CACHE_HOME=/vol/home/.cache
OPENCODE_DB=/vol/home/.local/share/opencode/opencode.db
```

`OPENCODE_DB` は absolute path とする。`opencode debug paths` の結果を PoC で保存し、固定版 OpenCode が必要データを Drive 外に書かないことを確認する。

## 6. Supabase Postgres 設計

### 6.1 schema と接続

- 内部 table は `control` schema に置き、Supabase Data API には公開しない
- `anon` / `authenticated` には GRANT しない。RLS と `FORCE ROW LEVEL SECURITY` を有効化し、migration role、Control Plane の application role、worker / dispatcher role を分ける。application query に superuser / table owner を使わない
- API から渡された `ownerId` を信頼せず、API キーまたは Runtime callback の認証から owner を決める
- API キー認証の最初の transaction では `SET LOCAL control.api_key_prefix` を設定する。`api_keys` の認証用 SELECT policy はその prefix に一致する行だけを許可し、application が HMAC、revoke、期限を検証する。平文 key を保存しないため、認証前に全 table を読む role は不要とする
- Runtime callback では path の runtimeId を `SET LOCAL control.runtime_id` に設定し、Runtime 認証用 SELECT policy はその ID の行だけを許可する。Runtime token と generation を検証した後に owner を確定する
- owner 確定後は同じ transaction で `SET LOCAL control.owner_id` を設定する。owner を持つ全 table の policy は `USING (owner_id = current_setting('control.owner_id', true))` と同じ条件の `WITH CHECK` を使い、全 query にも owner predicate を残す。`owners` は `id`、Runtime 認証中の `runtimes` は `id` を同様に制限する
- Queue dispatcher は unpublished outbox の読み取り・publish 記録だけを許可する。worker は operation / outbox の claim 用 policy で対象 operation を取得し、claim 後にその owner を `SET LOCAL` してから domain table を更新する。worker に全 owner の会話・event を読める恒常的な権限は与えない
- 時刻は `timestamptz`、状態は `text + CHECK`、payload は `jsonb` とする
- 外部公開 ID はアプリケーションで生成する接頭辞付きの時刻ソート可能な値とする。例: `ses_`、`trn_`、`rtm_`、`vol_`、`evt_`、`msg_`、`op_` + UUIDv7 / ULID

### 6.2 主な table

| Table | 主な列 | 主な制約・index |
| --- | --- | --- |
| `owners` | `id`, `name`, `status`, timestamps | PK、status CHECK |
| `api_keys` | `id`, `owner_id`, `key_prefix`, `key_hash`, `expires_at`, `revoked_at`, `last_used_at`, timestamps | `key_prefix` UNIQUE、`key_hash` UNIQUE、owner index |
| `managed_sessions` | `id`, `owner_id`, `title`, `repository_url`, `repository_ref`, `network_allowed_domains`, `agent`, `model_provider`, `model_id`, `model_variant`, `opencode_session_id`, `opencode_session_state`, `opencode_durable_cursor`, `active_turn_id`, `current_runtime_id`, `version`, `metadata`, `last_activity_at`, `deleting_at`, timestamps | `(owner_id, created_at, id)` index、`active_turn_id` index、`deleting_at` partial index |
| `volumes` | `id`, `session_id`, `owner_id`, `provider`, `provider_ref`, `region`, `max_size_gib`, `state`, `last_error`, timestamps | `session_id` UNIQUE、`(provider, provider_ref)` UNIQUE、state partial index |
| `runtimes` | `id`, `session_id`, `owner_id`, `generation`, `provider`, `sandbox_name`, `sandbox_session_id`, `state`, `agent_endpoint`, `agent_started_at`, `heartbeat_at`, `idle_deadline`, `lease_owner`, `lease_expires_at`, `opencode_version`, `last_error`, `ended_at`, timestamps | `(id, session_id)` UNIQUE、`(session_id, generation)` UNIQUE、`(provider, sandbox_name)` index、active lease partial index |
| `turns` | `id`, `session_id`, `owner_id`, `runtime_id`, `runtime_generation`, `status`, `dispatch_state`, `input_text`, `agent`, model fields、`opencode_user_message_id`, `opencode_assistant_message_ids`, `opencode_start_cursor`, `opencode_end_cursor`, `last_agent_seq`, `last_seq`, `lease_owner`, `lease_expires_at`, `reconcile_deadline`, `failure_reason`, `failure_detail`, `started_at`, `ended_at`, timestamps | `(id, session_id)` UNIQUE、`(session_id, created_at, id)` index、active status の `(session_id)` partial UNIQUE、active lease / reconcile deadline partial index |
| `turn_events` | `turn_id`, `session_id`, `owner_id`, `seq`, `event_id`, `agent_seq`, `type`, `payload`, `created_at`, `expires_at` | `(turn_id, seq)` PK、`event_id` UNIQUE、`(turn_id, agent_seq)` UNIQUE、`expires_at` index |
| `turn_reconciliations` | `turn_id`, `session_id`, `owner_id`, `reason`, `state`, `start_cursor`, `end_cursor`, `reconciled_agent_seq`, `details`, timestamps | `turn_id` UNIQUE、state / updated_at index |
| `idempotency_keys` | `owner_id`, `method`, `path`, `key`, `request_hash`, `state`, `resource_type`, `resource_id`, `response_status`, `response_body`, `locked_until`, `expires_at`, timestamps | `(owner_id, method, path, key)` PK、`expires_at` index |
| `operations` | `id`, `type`, `owner_id`, `session_id`, `turn_id`, `runtime_generation`, `state`, `attempts`, `max_attempts`, `available_at`, `lease_owner`, `lease_expires_at`, `last_error`, timestamps | type + target index、`(available_at, id) WHERE state='queued'`、running lease partial index |
| `outbox_events` | `id`, `operation_id`, `topic`, `payload`, `published_at`, `publish_attempts`, `last_error`, `created_at` | `operation_id` UNIQUE、`created_at WHERE published_at IS NULL` partial index |

`managed_sessions.active_turn_id` と `current_runtime_id` は、対応する `turns` / `runtimes` の `(id, session_id)` を参照する複合 FK で別 Session の resource を指せないようにする。Turn / Runtime 挿入後に Session を更新する順序と、物理削除時の解除順を migration に明記する。

`turn_events.agent_seq` は CP 生成 event では NULL とする。agent 生成 event では NOT NULL とし、`agent_seq` の連続性を ingest が検証する。

outbox / Queue payload は `operationId`、対象 ID、generation、trace ID に限定し、prompt、会話、GitHub / LLM credential を含めない。worker は claim 後に owner を設定して本文を DB から読む。

`opencode_session_state` は `uninitialized / creating / ready / recovery_required` とする。初回 Turn の ID 払い出しで `creating`、OpenCode の実体と location を確認して `ready` にする。作成失敗後は `creating` のまま同じ ID で retry でき、別 ID に切り替えない。`managed_sessions.opencode_durable_cursor` は Session ごとの最新の確定済み位置で、正常終端または quarantine drain でだけ進める。`recovery_required` は cursor / execution 相関が未確定の状態で、reconcile 完了まで新しい prompt を拒否する。

`turn_reconciliations` は公開 journal を締めた後の内部 drain を `pending / draining / complete / error` で管理する。公開 `turn_events` には追加せず、OpenCode cursor、agentSeq、終端の確認結果を保存する。raw spool は Drive に残し、次 Turn の開始条件は公開 event の有無ではなく `turn_reconciliations=complete` と Session cursor で判定する。

`turns.dispatch_state` は公開 `status` とは別の内部状態で、`queued / dispatching / accepted / reconciling` を持つ。外部 dispatch 前の `queued` だけが「agent へ送らず abort できる pending」を意味する。`dispatching` 以降は prompt が既に送信された可能性があるため、abort / reconcile が必要になる。`opencode_start_cursor` と `opencode_end_cursor` には OpenCode Session ごとの durable log 位置を保存し、旧 execution の event を新しい Turn に帰属させない。

### 6.3 TTL と GC

| 対象 | 既定保持 | 回収方法 |
| --- | --- | --- |
| `turn_events` | Turn 終端から 24 時間。active Turn の `expires_at` は NULL | 終端 transaction で同じ Turn の全 event に `ended_at + 24時間` を設定し、上限付き batch DELETE で回収 |
| `idempotency_keys` | 48 時間 | `expires_at` index を使う batch DELETE |
| 終端 Turn / 過去 Runtime / Turn reconciliation の論理履歴 | MVP では 30 日 | 監査要件確定後に調整。OpenCode 会話の正には影響させない |
| 失敗 operation / outbox | 完了後 7〜30 日 | DLQ 相当の記録を先に alert してから回収 |
| Drive / OpenCode 履歴 | 明示 DELETE まで | 自動 TTL を設定しない |

初期は partitioning を行わない。`turn_events` の書き込み量と削除負荷を計測し、必要になった場合に日 / 週 partition を検討する。

## 7. Transaction、排他、冪等性

### 7.1 Turn 受理 transaction

次を 1 transaction で行う。

1. API キーから owner を解決し、Idempotency-Key を確保する
2. Session を owner 条件で `FOR UPDATE` lock し、`deleting` / `stopping` / active Turn / `opencode_session_state=recovery_required` / 前 Turn の未完了 reconcile を検査する。以後の Turn 挿入・active Turn 設定まで同じ transaction で保持する
3. Turn ID、OpenCode user message ID、必要なら OpenCode Session ID を生成する
4. Turn を `pending`、内部 `dispatch_state=queued` で挿入する
5. 同じ Session 行の `active_turn_id` を CAS で設定する
6. 共通 JournalWriter で `turn.accepted` を必ず seq 0 として `turn_events` に追加する
7. `turn.dispatch` operation と outbox record を挿入する
8. idempotency record に Turn ID と受理結果を保存して commit する

Session CAS の概念を示す。

```sql
update control.managed_sessions
set active_turn_id = $turn_id,
    version = version + 1,
    updated_at = now()
where id = $session_id
  and owner_id = $owner_id
  and deleting_at is null
  and active_turn_id is null
  and not exists (
    select 1
    from control.runtimes as r
    where r.id = managed_sessions.current_runtime_id
      and r.state = 'stopping'
  )
returning id;
```

1 行も更新できない場合は transaction ごと rollback し、別 query で「不存在」「busy」「deleting」「stopping」を区別する。同時更新は Postgres の行 lock と `WHERE` の再評価により 1 件だけが成功する。stop / delete も同じ Session 行を短時間 lock または CAS してから Runtime 状態を変え、事前検査と Turn 受理の間に stop が割り込む経路を防ぐ。stop が先なら `NOT EXISTS` が Turn 受理を拒否し、Turn 受理が先なら stop は active Turn を検出して拒否する。

### 7.2 共通 JournalWriter と終端 transaction

`turn.accepted`、`runtime.starting`、`runtime.ready`、`turn.started`、agent 由来の `opencode.event`、Turn 終端 event のすべてを共通の JournalWriter で追加する。個別の worker が独自に seq や `lastSeq` を更新してはならない。

1. Turn から sessionId を解決し、**Session → 必要な Runtime → Turn** の順に `FOR UPDATE` lock する
2. Turn がすでに終端なら、同一 eventId の再読だけを冪等成功とし、それ以外の遅延 event は追加せず監査 log に記録する
3. eventId / agentSeq の重複と agentSeq の連続性を検査する
4. Turn の現在値から公開 seq を採番し、event insert、`lastSeq`、必要なら `lastAgentSeq` を同じ transaction で更新する
5. 終端 event を含む場合は `turn.completed|failed|aborted` を追加し、Turn が非終端であることを条件に status、failure、endedAt を更新する。agent が terminal 後の durable log を `log.synced` まで読んで確定した cursorが供給された場合は、それを `turns.opencode_end_cursor` と `managed_sessions.opencode_durable_cursor` に保存する。CP 主導の失敗では quarantine drain で先に確定した cursorを使う
6. `active_turn_id = turnId` に一致する場合だけ Session の active Turn を解除する
7. active Turn の全 event に `ended_at + 24時間` の `expires_at` を設定し、idle 停止など後続 operation を outbox に登録する
8. commit 後に Realtime へ `lastSeq` を通知する

すでに別の終端が確定している場合は、終端 event を追加せず ingest を冪等成功または状態競合として記録する。Session が `deleting` でもこの解除以外の状態を巻き戻さない。遅延した `runtime.ready` などを終端の後に追加しない。

OpenCode 以外の異常を CP が検出して `failed` にする場合も、実行中 process を放置したまま active Turn だけ解除しない。interrupt または旧 Runtime の停止と spool drain を確認してから終端にし、次の Turn が旧 execution と並行しないようにする。OpenCode の execution terminal event が確定済みの場合はこの確認が不要である。

### 7.3 Idempotency

- 一意キー: `(ownerId, method, normalizedPath, Idempotency-Key)`
- request hash: path parameter と canonical JSON body から計算する。`Accept` は表現形式なので含めない
- 同じ key・同じ内容: 同じ Session / Turn / operation を返す。SSE 要求なら同じ Turn の journal に接続する
- 同じ key・異なる内容: `422 IDEMPOTENCY_CONFLICT`
- `in_progress`: lease 内は同じ resource の受理中として扱い、lease 切れは Reaper が回復する
- key は全 POST で受け付ける。abort / start / stop も同じ operation を返す

外部処理の完了を DB に保存する前に Function が落ちても、outbox と operation が残るため Queue / Reaper が処理を継続できる。

通常経路では API / worker が commit 直後に `available_at <= now()` の operation を Queue へ publish し、応答後 publish の補助にだけ `waitUntil` を使うため、次の Schedule を待たずに処理を開始する。未来の操作は `available_at` 以降に dispatcher が publish する。`send()` の `idempotencyKey` には operationId を設定し、message payload にも同じ ID を含める。publish 成功後に `published_at` を記録する。この間の障害では再 publish し得るため、Queue の dedup と DB の operation lease を両方で冪等に処理する。publish 失敗時は `published_at IS NULL` のまま残し、Reaper が再 publish する。

Queue が delivery retry、retry delay、message TTL を担当する。worker は失敗時に operation を `queued` に戻し、attempts / available_at / lease を更新して例外を投げ、Queue の retry callback で backoff する。`available_at` は初回・遅延操作の not-before と retry 予定の記録とし、retry 登録時は `lease_expires_at` に retry delay + visibility timeout + Schedule jitter の余裕を持たせて、Reaper が Queue の生存中 message を再投入しないようにする。retry 上限では Queue を acknowledge して operation を `needs_attention` にする。

### 7.4 Worker lease と fencing

operation の状態は `queued / running / succeeded / failed / needs_attention / cancelled` とする。一時失敗は `queued` に戻して Queue retry に任せ、自動判断が危険な結果不明や retry 上限超過は `needs_attention` として alert する。`needs_attention` の対象は新しい外部副作用を起こさず、手動または reconcile operation で確認してから再開する。Schedule には jitter があるため、Reaper は厳密な毎分 timer ではなく最終的な回収経路とし、lease / retry / TTL の閾値には jitter 以上の余裕を持たせる。

- worker は `UPDATE ... WHERE state='queued' AND available_at<=now()` で operation を claim する
- 複数 worker の batch 取得には短い transaction の `FOR UPDATE SKIP LOCKED` を使う
- 外部 API 呼び出し中は DB transaction / row lock を保持しない
- Runtime command と callback は `sessionId + runtimeId + runtimeGeneration + operationId` を持つ
- 現在の generation と一致しない command / callback は拒否または観測ログとして扱う
- `40001` / `40P01` は transaction 全体を retry し、lock 順序を Session → Runtime → Turn → event に統一する

## 8. 状態機械

### 8.1 Volume state

```mermaid
stateDiagram-v2
  [*] --> Provisioning: Session受理
  Provisioning --> Ready: Drive作成・検証
  Provisioning --> Error: 作成失敗
  Error --> Provisioning: operation retry
  Error --> Deleting: 削除operation・Runtime停止後
  Ready --> Deleting: 削除operation・Runtime停止後
  Deleting --> Deleted: Drive削除確認
  Deleted --> [*]
```

Drive は無期限保持のため、通常遷移に `expired` は持たない。Provider 上で検出した予期しない喪失は `error` とし、API には `VOLUME_EXPIRED` を返す。一時的な障害では空の Drive を再作成せず、operation retry または `RUNTIME_START_FAILED` で表す。

### 8.2 Runtime state

```mermaid
stateDiagram-v2
  [*] --> Starting: start / dispatch
  Starting --> Ready: agent + OpenCode ready
  Starting --> Error: 起動失敗
  Ready --> Busy: prompt受理
  Busy --> Ready: Turn終端
  Ready --> Stopping: idle / manual stop
  Busy --> Stopping: deleteの強制停止
  Starting --> Stopping: delete /起動取消
  Error --> Stopping: 回収
  Stopping --> Stopped: Session停止・spool drain完了
  Stopped --> Starting: 次のgenerationで再開
  Stopping --> Error: 停止結果不明
  Stopped --> [*]
```

`Stopped` は歴代 Runtime の状態である。停止確定 transaction で Session の `current_runtime_id` を解除するため、公開 phase は Volume の `Ready` から `stopped` と導出できる。歴代 Runtime は監査用に残すが、Session の現在 Runtime には含めない。

### 8.3 Turn state

```mermaid
stateDiagram-v2
  [*] --> Pending: CP受理
  Pending --> Running: prompt受理を確認
  Pending --> Aborted: queuedのみ。外部dispatch前のabort
  Pending --> Aborting: dispatching / reconciling中のabort
  Pending --> Failed: start / clone / prompt失敗 / reconcile期限
  Running --> Aborting: abort受理
  Aborting --> Aborted: execution.interruptedを確認
  Running --> Completed: execution.succeeded
  Running --> Failed: execution.failed / Runtime異常 / timeout
  Aborting --> Completed: interrupt前に成功が確定
  Aborting --> Failed: 異常終了
  Completed --> [*]
  Failed --> [*]
  Aborted --> [*]
```

abort request と完了が競合した場合、終端 CAS を先に通した状態が勝つ。abort が `202` を返した後でも、interrupt 前に成功が確定すれば最終状態は `completed` になる。クライアントは最終 event / Turn を確認する。

Turn 受理と abort / stop / delete は同じ Session 行を線形化点として直列化する。`dispatch_state=queued` の abort だけが operation を `cancelled` にして即 `aborted` にできる。worker が `dispatching` へ CAS した後は prompt の有無が未確定でも `aborting` にし、dispatch 結果を reconcile してから interrupt / 終端処理を行う。worker は外部 dispatch 直前にもう一度 Turn と Session を確認し、すでに `aborted` / `deleting` なら prompt を送らない。

### 8.4 公開 Session phase の導出

Session phase を独立に手動更新せず、次の優先順で導出する。

| 優先 | 条件 | phase |
| --- | --- | --- |
| 1 | `deleting_at IS NOT NULL` | `deleting` |
| 2 | Volume が `provisioning` | `provisioning` |
| 3 | Volume / Runtime が `error`、または `opencode_session_state` が `recovery_required` | `error` |
| 4 | active Turn が `pending`、または Runtime が `starting` | `starting` |
| 5 | active Turn が `running / aborting` | `busy` |
| 6 | Runtime が `stopping` | `stopping` |
| 7 | 現在の Runtime が `ready / busy` で active Turn なし | `idle` |
| 8 | Volume が `ready` で現在の Runtime がない | `stopped` |

`starting` と `busy` の間で active Turn が存在しても phase が重複しないよう、優先順を domain package の純粋関数として実装する。
