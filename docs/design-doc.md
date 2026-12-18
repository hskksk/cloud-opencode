# サーバーレス エージェントセッション管理 API 詳細設計書

ドラフト v0.2 ／ 2026-12-18 ／ 実行エンジン: OpenCode V2 ／ 実行基盤: Vercel ／ 制御 DB: Supabase Postgres ／ API 定義: `openapi.yaml`

## 1. 目的と設計方針

OpenCode を使い捨ての実行エンジンとして必要なときだけ起動し、セッションごとの隔離された永続 Volume、OpenCode セッション、実行履歴への再接続を提供する API を実装するための詳細設計である。常時起動の Control Plane worker やコンテナは持たない。

本書は v0.1 の概念設計を、Vercel Drive / Sandbox、Vercel Functions / Queues / Schedules、Supabase Postgres / Realtime、OpenCode V2 の現在の API に合わせて具体化したものである。数値と API は 2026-12-18 時点の公式資料を基準とし、実装時に固定した SDK バージョンの契約試験でも確認する。

- **スコープ内**: 公開 API、API キー認証、セッション単位の Drive、Runtime の起動・停止・削除、GitHub repository の初回 clone、OpenCode セッションとの対応付け、Turn 実行、SSE 中継・再接続、abort、Reaper、障害復旧、監視
- **スコープ外（初版）**: 独自のエージェントロジック、会話履歴の永続的な複製、マルチテナント向け Supabase Auth、Volume 内ファイルの直接操作、Git clone 後の fetch / pull / push の認証保証、OpenCode の form / question への回答、クラッシュした Turn の自動再開
- **開発方針**: PoC で永続化・実行・再接続・故障復旧を検証してから MVP を完成させる

設計原則は次のとおりである。

> **実行は接続から切り離す。** Turn を実行するのは runtime-agent であり、HTTP 接続や Queue consumer ではない。接続が切れても実行は続き、クライアントは Supabase の journal から続きを読める。

> **状態の正は Control Plane、会話の正は OpenCode、Workspace の正は Drive とする。** runtime-agent と RuntimeProvider は DB を直接更新しない。

> **外部副作用は永続化された操作として実行する。** DB transaction と外部 API 呼び出しを混ぜず、transactional outbox、Queue、冪等な操作、定期 reconcile で収束させる。

## 2. 決定事項

| ID | 決定内容 |
| --- | --- |
| D-01 | 実行基盤は Vercel に固定する。ただしドメインロジックから SDK を隔離するため RuntimeProvider / VolumeProvider Port は維持する |
| D-02 | 単一組織・専用 Bearer API キー認証。API キーから `ownerId` を解決し、全検索・更新を owner で縛る |
| D-03 | 実行と接続を分離する。公開 SSE journal の正は Supabase Postgres とし、seq 付きで再開する |
| D-04 | 1 ManagedSession = 1 Drive = 最大 1 アクティブ Runtime。複数セッションの相乗りはしない |
| D-05 | 同一セッションの同時 Turn は `409 SESSION_BUSY` で拒否する。Turn queue は持たない |
| D-06 | OpenCode のツール権限は Sandbox 内で自動承認する。ただし hard deny policy、egress 制限、秘密情報保護を併用する |
| D-07 | LLM は OpenCode Go を既定とし、モデル設定はサーバー側で管理する。他プロバイダも Adapter 経由で設定可能にする |
| D-08 | OpenCode セッション実体は初回 Turn で遅延作成する。ID は CP が払い出し、OpenCode の冪等作成を利用する |
| D-09 | OpenCode CLI、`@opencode/client`、OpenAPI fixture のバージョンを固定し、V2 API の差は Adapter で吸収する |
| D-10 | Volume は Vercel Drive とし `/vol` に mount する。重要データを Sandbox Snapshot の正にはしない |
| D-11 | Workspace と OpenCode 履歴は明示削除まで保持する。Drive にアプリケーション側の自動 TTL は設けない |
| D-12 | 非同期操作は transactional outbox + Vercel Queues で実行し、Vercel Schedules の Reaper が停滞を回復する |
| D-13 | DB の状態を更新するのは Control Plane のみ。agent と Provider は観測・実行結果を CP に返す |
| D-14 | 公開イベント seq は CP のみが採番する。agent は内部の `agentSeq` を使って再送する |
| D-15 | Workspace は GitHub public/private repository を初回起動時に clone できる。clone 後の Git 認証は初版の保証外とする |
| D-16 | GitHub token と OpenCode Go API キーは Vercel Sandbox の credential brokering で注入し、Sandbox 内には置かない |
| D-17 | OpenCode の question / form は初版では拒否する。権限自動承認と form 処理を混同しない |
| D-18 | 実行中 Turn の自動再開は行わない。復旧不能なら `failed` とし、Drive 上の会話から後続 Turn で再開する |
| D-19 | Control Plane / runtime-agent は TypeScript・Node.js 24.x・Hono で実装し、DB には Drizzle + postgres.js を使う |
| D-20 | 既定リージョンは東京（Vercel `hnd1`、Supabase Tokyo）とし、Drive・Sandbox・Functions・DB を同一リージョンに寄せる |

D-20 はデータ所在要件が変わった場合に作成前の設定で変更する。Drive の region と最大容量は作成後に変更できないため、セッション作成後には変更しない。

## 3. プラットフォームへの対応と制約

### 3.1 リソース対応

| 本システムの要素 | Vercel / Supabase / OpenCode の要素 |
| --- | --- |
| ManagedSession | Supabase の論理レコード。名前付き Sandbox と 1 Drive に対応する |
| Volume | Vercel Drive。`/vol` に read-write mount し、明示削除まで保持する |
| Sandbox | プロジェクト内で一意な名前を持つ長寿命の論理リソース |
| Runtime | Sandbox 内の 1 回の Sandbox Session。再開ごとに新しい generation を持つ |
| Runtime image | Sandbox Snapshot。runtime-agent、OpenCode、依存 package を含む実行環境キャッシュ |
| Control Plane | Vercel Node.js Functions |
| 非同期実行 | transactional outbox + Vercel Queues |
| Reaper | Vercel Schedules → Vercel Queues → private Function |
| Session Store / public journal | Supabase Postgres |
| 新着イベント通知 | Supabase Realtime Broadcast。通知を失っても DB catch-up で復旧する |
| OpenCode | Sandbox 内の `opencode serve`。runtime-agent からのみ loopback で呼ぶ |

Drive と Snapshot を使い分ける理由は次のとおりである。

- Drive は Sandbox とは独立して作成でき、`POST /sessions` で Volume だけを用意する要件に一致する
- Drive は削除するまで保持でき、明示削除まで再開可能という要件に一致する
- Snapshot は Sandbox Session の filesystem 全体の point-in-time 保存であり、Drive のような独立 Volume ではない
- Snapshot 失効や Sandbox 再作成が起きても、Drive に重要データがあれば Runtime を再構築できる

Snapshot は最新 1 件、最終使用から 30 日保持を既定のキャッシュ方針とする。期限切れは Session 喪失ではなく、次回起動時に固定版 runtime image を再構築して同じ Drive を mount する。Drive と OpenCode 履歴の保持期限とは独立させる。

### 3.2 Vercel の制約と設計上の扱い

| 制約・仕様 | 設計上の扱い |
| --- | --- |
| Drive の read-write mount は同時に 1 Sandbox | Runtime generation と fencing で旧 Runtime を排除し、停止確認前に新 Runtime を起動しない |
| Drive の region / maxSize は作成後に変更不可 | 作成時の設定を `volumes` に保存し、API から変更させない |
| Sandbox Session の既定 timeout は 5 分 | 作成時に長めの timeout を設定し、busy 中は CP が延長する |
| Pro / Enterprise の 1 Sandbox Session は最大 24 時間 | 初版の `turnTimeoutMs` は既定 60 分とし、24 時間を超える設定は拒否する |
| 停止・再開でプロセスとメモリは戻らない | create / resume の両方で runtime-agent と OpenCode を起動し、readiness を確認する |
| 公開 port に platform forward auth はない | runtime-agent が Runtime 固有 Bearer token を検証する |
| 停止した公開 URL は HTTP 410 | agent endpoint をキャッシュせず、再開後に `domain()` と session 情報を再取得する |
| Vercel にアイドル自動停止はない | runtime-agent の idle 検知と Reaper が本線。Session timeout は最後の保険とする |
| Functions の streaming にも maxDuration が適用される | Relay は deadline 前に `stream.continue` を返して正常終了する |
| `waitUntil` も Function の maxDuration を共有する | Turn 実行・Reaper・削除の正には使わない。即時 outbox dispatch の補助に限定する |
| Queue / Schedule は重複し得る | operationId、lease、generation、条件付き UPDATE ですべて冪等にする |
| Lifecycle webhook は重複・遅延・欠落し得る | 状態更新を高速化する補助とし、定期 reconcile を残す |

初版は Pro 以上を前提とする。Hobby の 45 分上限と Drive の提供条件では、長時間 Turn と永続 Volume の要件を満たしにくいためである。

### 3.3 OpenCode V2 の制約と設計上の扱い

- `POST /api/session/{id}/prompt` は非同期に inbox へ登録する API であり、最終 assistant message を待たない
- Turn 終端は `session.execution.succeeded / failed / interrupted` で判定する。`session.step.ended`、`session.idle`、tool の終了を Turn 終端にしない
- `/api/event` は live-only で、切断中の欠落と低速 consumer の overflow があり得る。runtime-agent が高速に受信し、spool へ保存する
- `/api/experimental/session/{id}/log` は durable event の再読に使えるが、text / reasoning / tool input delta などの volatile event を完全には復元できない
- OpenCode event ID、durable aggregate seq、agentSeq、公開 SSE seq は別の ID 体系として扱う
- 会話 DB と同じ absolute path の Workspace を復元すれば履歴を再取得できる。実行中 process の状態は復元されない
- question は permission ではなく form API を使う。自動承認だけでは回答されないため、初版は `question` を deny する

## 4. アーキテクチャ

```mermaid
flowchart LR
  C["Client"]
  subgraph CP["Control Plane - Vercel Functions"]
    GW["Public API<br/>Hono + Bearer auth"]
    ORC["Session / Turn Orchestrator"]
    ING["Event Ingest<br/>public seq + journal"]
    RLY["SSE Relay"]
    WRK["Operation Worker"]
    RPR["Reaper"]
  end
  Q[("Vercel Queues")]
  SCH["Vercel Schedules"]
  DB[("Supabase Postgres<br/>metadata + outbox + journal")]
  RTM["Supabase Realtime<br/>Broadcast wake-up"]
  PRV["Vercel Provider Adapter"]
  subgraph RT["Named Sandbox - 1 active Session"]
    AG["runtime-agent<br/>OpenCode管理・spool・再送"]
    OC["opencode serve<br/>127.0.0.1:4096"]
    VOL[("Vercel Drive /vol")]
  end
  GO["OpenCode Go / other LLM"]
  GH["GitHub"]

  C -->|"HTTPS Bearer / SSE"| GW
  GW --> ORC
  GW --> RLY
  ORC <--> DB
  ING <--> DB
  RLY -->|"catch-up after=seq"| DB
  RLY -->|"lastSeq notification"| RTM
  ORC -->|"commit outbox"| Q
  Q --> WRK
  SCH --> Q
  WRK <--> DB
  WRK --> PRV
  PRV -->|"create / resume / stop / delete"| RT
  WRK -->|"turn / interrupt / status"| AG
  AG -->|"ready / heartbeat / event batch"| ING
  ING -->|"lastSeq after commit"| RTM
  AG --> OC
  AG --> VOL
  OC --> VOL
  OC -->|"credential brokering"| GO
  AG -->|"initial clone only"| GH
```

### 4.1 コンポーネント責務

| 要素 | 責務 | 持たない責務 |
| --- | --- | --- |
| Public API | 認証、入力検証、owner 認可、Session / Turn API、問題詳細の返却 | Runtime 内での Turn 実行 |
| Orchestrator | CAS、状態遷移、idempotency、outbox、operation の生成 | DB transaction 内での外部 API 呼び出し |
| Operation Worker | Drive / Sandbox 操作、agent への command、operation retry | Turn 完了まで待つこと |
| Event Ingest | agent batch の検証、公開 seq 採番、journal 保存、Turn 終端処理 | OpenCode 会話履歴の永続複製 |
| SSE Relay | DB catch-up、Realtime wake-up、heartbeat、再接続用の正常終了 | agent への直接 SSE 接続、Turn の abort |
| runtime-agent | OpenCode process 管理、session / prompt、生イベント spool、再送、heartbeat、idle 検知 | Supabase への接続、公開 seq 採番 |
| RuntimeProvider | Sandbox / Drive API の差異隠蔽、冪等な Provider 操作 | Session phase の直接更新 |
| Reaper | lease 切れ、停滞 operation、orphan、整合性異常の検出と operation 登録 | webhook だけに依存した即時失敗判定 |

### 4.2 実装スタック

| 領域 | 採用技術 |
| --- | --- |
| 言語 / runtime | TypeScript、Node.js 24.x、pnpm workspace |
| HTTP | Hono。Control Plane は Vercel adapter、agent は Node server |
| DB | Supabase Postgres、Supavisor Transaction Pooler、Drizzle ORM、postgres.js |
| DB migration | Supabase private schema に対する versioned SQL migration。runtime とは別の direct / session 接続 |
| Queue / Schedule | Vercel Queues、Vercel Schedules |
| Runtime / Volume | `@vercel/sandbox`、`@vercel/drives` |
| OpenCode | 固定版 CLI、`@opencode/client`、OpenCode V2 HTTP API |
| Validation / contract | TypeScript schema、OpenAPI 3.1、契約 fixture |
| Test | Vitest、Supabase local、OpenCode mock、Provider fake、Vercel 実環境 E2E |

Supavisor Transaction Pooler では prepared statement を無効化する（postgres.js の `prepare: false`）。Function instance 内の接続数は `max: 1` など小さな値から開始し、実測に基づいて調整する。Transaction mode では `LISTEN`、session-level advisory lock、transaction をまたぐ一時表に依存しない。

### 4.3 開発物のディレクトリ

```text
apps/
  control-plane/
    src/
      routes/             Public API / internal callback
      services/           Orchestrator / Event Ingest / Relay
      workers/            Queue consumer / Reaper
      runtime.ts          Vercel Function config
  runtime-agent/
    src/
      routes/             Agent internal API
      opencode/           Process owner / readiness / subscription
      journal/            NDJSON spool / ack / resend
      services/           Turn / heartbeat / idle / shutdown
packages/
  contracts/            外部・内部 API、SSE、error、ID の型と validation
  domain/               状態機械、状態導出、遷移・競合規則
  db/                   Drizzle schema、repository、transaction、pagination
  runtime-provider/     Port、Vercel Sandbox / Drive Adapter、fake
  opencode-adapter/     V2 client、event / message 変換、fixture
supabase/
  migrations/           private schema、table、constraint、index、RLS
  tests/                CAS、idempotency、不変条件、TTL、pagination
scripts/
  bootstrap-runtime.ts  Runtime image 構築
  create-api-key.ts     APIキー発行・rotationの運用ツール
  reconcile-session.ts  結果不明Turn / cursorの手動復旧ツール
  verify-poc.ts         実環境の垂直検証
docs/
  design-doc.md
  openapi.yaml
  runbook.md            MVPで整備する障害・削除・復旧の運用手順
```

`packages/contracts` は外部 OpenAPI と乖離させない。request / response schema、SSE event fixture、OpenAPI parse / validation を CI で検査する。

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

## 9. イベント、journal、SSE

### 9.1 ID と順序の使い分け

| 値 | 発行者 | 用途 |
| --- | --- | --- |
| OpenCode `event.id` | OpenCode | 生 event の dedupe |
| `durable.aggregateID + durable.seq` | OpenCode | experimental durable log の再読位置 |
| `agentSeq` | runtime-agent | Turn 内の raw spool 順序、ack、再送、欠番検出 |
| `eventId` | agent または CP | ingest の冪等キー。OpenCode event は原則 `event.id` を使う |
| 公開 `seq` | CP / Postgres | 外部 SSE の `id` と再接続 cursor |

OpenCode の SSE `id` をそのまま外部の `Last-Event-ID` に使わない。CP 生成 event の `eventId` は Turn・event type・generation / operation から決定論的に生成し、`accepted` / `started` / 各終端の retry が別 event として二重追加されないようにする。

### 9.2 Agent の受信と spool

1. runtime-agent は `/api/event` を購読し、最初の `server.connected` を確認してから prompt を送る
2. Turn 開始前に、前 Turn の terminal event と durable cursor が保存・drain 済みで、OpenCode に active execution がないことを確認する。`opencode_start_cursor` を保存する
3. event を OpenCode Session ID と保存した durable cursorで選別し、live event と durable log の重複を OpenCode event ID で除去する
4. `session.inbox.enqueued / delivered` の `inboxID` が `opencodeUserMessageId` に一致することで、現在 Turn の入力が処理対象になったことを確認する。`metadata.managedTurnId` は診断用で、execution 相関には使わない
5. その inbox の delivered 以後、かつ start cursor 以後の最初の `session.execution.started` を現在 Turn に対応付ける。ManagedSession では同時 execution を 1 つに制限しているため、終端までは同じ Turn の execution として扱う。対応が確定しない event は新しい Turn に帰属させない
6. 受信 event は即座に `events.ndjson` へ `turnId, agentSeq, eventId, receivedAt, rawEvent` として追記する。ただし prompt HTTP 応答より先に execution event が到達する場合があるため、prompt accepted を CP が `turn.started` として commit するまでは CP への event batch 送信を保留する
7. Drive への書き込みを確認してから内部送信 queue に登録し、prompt accepted 後は 25 ms・100 event・256 KiB のいずれかで batch にして CP へ送る
8. CP の `ackAgentSeq` と OpenCode durable cursor を保存し、ack 済みより後だけを再送する

再読では OpenCode Session ごとの durable cursorと `inboxID` の対応から復元し、旧 Turn の `session.execution.*` を新 Turn の sessionID 一致だけで取り込まない。前 Turn の終端・cursor が不明な間は次の prompt を開始しない。`session.execution.*` の終端をその Turn の最後の agentSeq とし、それ以降の event を同じ Turn に追加しない。終端を含む CP batch は終端を末尾にする。

正常終端では、agent は execution terminal を spool した後、terminal cursor以後の durable log を `log.synced` まで読み、旧 execution の後続 durable event を公開 Turn には追加せず、最後に確認した durable cursorと API が返す watermarkを確定する。その位置情報を terminal batch の metadata として CP に送り、CP は終端 transaction で `opencode_end_cursor` と Session cursorを保存してから active Turn を解除する。cursor確定前に次の prompt を許可しない。

初版は event を間引かず、HTTP / DB transaction を batch 化する。text delta も個別の public seq を持たせるため、再接続後も同じ event 系列を再現できる。DB 書き込み量が要件を超える場合は、raw spool を残したまま public protocol の version を上げて delta coalescing を導入し、無断で event を欠落させない。

OpenCode の `/api/event` overflow や再接続で raw event の欠落が疑われる場合、durable log・messages・pending form / permission を使って再同期する。volatile event の欠落を完全には排除できない Turn は、継続性を装わず最終的に `failed(journal_sync_failed)` とする。実行がまだ継続している場合は、まず interrupt / Runtime 停止と drain を行ってから終端にし、旧 execution が残ったまま次の Turn を開始しない。

### 9.3 CP Event Ingest

`POST /internal/v1/runtimes/{runtimeId}/events:batch` は、Runtime token、`runtimeGeneration`、`turnId`、batch 先頭・末尾の `agentSeq` を検証する。

- `lastAgentSeq + 1` から始まる連続 batch だけを適用する
- すでに保存済みの batch は同じ `ackAgentSeq` を返す
- 未来の seq が来た場合は `409 AGENT_SEQ_GAP` とし、agent が欠番から再送する
- terminal event を含む batch は terminal が末尾の場合だけ受け付ける。末尾より後の event は `409 AGENT_EVENT_AFTER_TERMINAL` として全体を適用せず、agent が Turn 相関を修復する
- 共通 JournalWriter が Session → Runtime → Turn を lock し、全 event に公開 seq を振って bulk insert する。CP 生成 event も同じ経路を使う
- `session.execution.*` と CP の abort / delete 状態を照合して終端を決める
- commit 後、Realtime topic `turn:{turnId}` に `{turnId,lastSeq}` だけを Broadcast する

Realtime 送信に失敗しても DB commit は巻き戻さない。Relay の定期 DB 確認で補う。Realtime payload に会話内容を入れない。

### 9.4 Relay の読み方

1. API キーと owner を検証し、Turn を取得する
2. `Last-Event-ID` / `after` を解決する。両方ある場合は header を優先する
3. `after` がなければ seq 0 から、あれば `seq > after` を読む
4. `after < earliestSeq - 1` なら `410 JOURNAL_EXPIRED`。cursor なしは内部的に `after=-1` として判定する
5. journal が空の場合、`after < lastSeq`（cursor なしを含む）は `410 JOURNAL_EXPIRED`、`after=lastSeq` はすでに終端を受信済みとして空で正常終了する
6. `after > lastSeq` などの未来 cursor は `400 INVALID_CURSOR`
7. DB から limit 付きで順に読み、SSE `id: seq` で送信する
8. Realtime の `lastSeq` を wake-up として DB を読む。重複 seq は無視し、期待 seq より進んでいたら DB で gap を埋める
9. Realtime が切断された場合は指数 back-off で再接続し、接続中も 2 秒ごとの軽量 DB 確認を fallback とする
10. 終端 event を送ったら正常終了する
11. Function deadline の安全マージン（既定 30 秒）に達したら `stream.continue` を送って正常終了する

`stream.continue` は journal に保存せず、公開 seq も消費せず、SSE `id` も付けない。`data.afterSeq` は最後に実際に配信した journal event の seq とする。EventSource の `Last-Event-ID` は直前の実 event を保持する。

15 秒ごとに `: keep-alive` コメントを送る。`supportsCancellation` の有無にかかわらず、client の `request.signal` を Turn abort や OpenCode prompt cancel に伝播させない。

### 9.5 公開 event

| event | 生成者 | 内容 |
| --- | --- | --- |
| `turn.accepted` | CP | Turn ID、受理時刻。常に seq 0 |
| `runtime.starting` | CP worker | `volume_attach`、`sandbox_boot`、`agent_start`、`opencode_start`、`repository_clone` 等 |
| `runtime.ready` | CP | generation、startupMs |
| `turn.started` | CP ingest | OpenCode Session ID、user message ID |
| `opencode.event` | CP ingest | OpenCode V2 envelope `{id,created,type,durable?,location?,data}` |
| `turn.completed` / `turn.failed` / `turn.aborted` | CP | status、reason、lastSeq |
| `stream.continue` | Relay | afterSeq。journal 対象外 |

### 9.6 失敗時の quarantine drain と cursor 確定

`prompt-accepted` 未確定、prompt / abort の結果不明、Runtime 異常などで公開 `turn.started` や通常の終端処理に依存できない場合は、通常 JournalWriter への遅延追加とは別に quarantine drain を行う。

1. CP は対象 Turn に `turn_reconciliations` を作成・更新し、新規 prompt を停止する。公開 Turn の active 状態は終端処理まで維持する
2. agent は `shutdown/prepare` または復旧 Runtime の `reconcile` command で quarantine mode に入る。`prompt-accepted` を待たず、保存済み spool、inboxID、start cursor、durable log を使って相関を復元する
3. 旧 Runtime が停止済みなら、同じ Drive の復旧 Runtime で同じ OpenCode Session を開き、`after=start_cursor` の durable log と messages / active execution を照会する。旧 Runtime が生存している間は別 Runtime を mount しない
4. 公開 journal には event を追加せず、確認した `reconciled_agent_seq`、execution 結果、`log.synced` まで読んだ最終 durable cursorと watermarkを `turn_reconciliations` に保存する
5. cursor と active execution の消失を確認できたら `turn_reconciliations=complete`、Session cursor と `opencode_session_state=ready` を更新してから、必要なら CP 主導の `failed / aborted` 終端 event を確定する
6. cursorを確定できない場合は `turn_reconciliations=error`、`opencode_session_state=recovery_required` とし、Turn を失敗にしても新規 prompt を拒否する。手動 reconcile 完了までは Session を `error` とする

quarantine mode では `prompt-accepted` の成功を shutdown の前提にしない。prompt HTTP 呼び出しが残っていれば短い grace 後に local request を閉じ、OpenCode の実行有無は spool / inbox / durable log で判定する。local HTTP request の切断は OpenCode interrupt と区別し、旧 Runtime の停止で遅延実行を防ぐ。

## 10. runtime-agent と内部 API

### 10.1 Agent internal API

agent は Sandbox の公開 port で `0.0.0.0` に bind するが、全 endpoint で Runtime 固有 Bearer token を検証する。OpenCode 自体は `127.0.0.1:4096` に限定する。

| メソッド | パス | 用途 |
| --- | --- | --- |
| POST | `/internal/turns` | Turn の受理。Drive に intent を保存してから OpenCode を呼ぶ |
| POST | `/internal/turns/{turnId}/interrupt` | OpenCode interrupt |
| GET | `/internal/turns/{turnId}/events?afterAgentSeq=n` | CP / Reaper による NDJSON drain |
| POST | `/internal/turns/{turnId}/reconcile` | quarantine drain、inbox / durable cursorの確定 |
| GET | `/internal/status` | OpenCode readiness、active Turn、ack / spool 状態 |
| POST | `/internal/shutdown/prepare` | 新規 command を拒否し、spool flush と CP drain 用に process を維持する |
| POST | `/internal/shutdown/finalize` | drain 完了後に OpenCode を停止し、agent を終了する |
| GET | `/internal/health` | liveness。機密情報を返さない |

### 10.2 CP internal callback

| メソッド | パス | 用途 |
| --- | --- | --- |
| POST | `/internal/v1/runtimes/{runtimeId}/ready` | agent / OpenCode readiness |
| POST | `/internal/v1/runtimes/{runtimeId}/heartbeat` | active Turn、idle 状態、spool 水準、lease 更新 |
| POST | `/internal/v1/runtimes/{runtimeId}/turns/{turnId}/prompt-accepted` | pending は started / running、aborting は状態を維持して interrupt を登録、終端済みは drain_only にする条件付き callback |
| POST | `/internal/v1/runtimes/{runtimeId}/events:batch` | event ingest、Turn 終端を含む |
| POST | `/internal/v1/runtimes/{runtimeId}/idle` | idle 停止 operation の登録 |

callback は冪等とし、`runtimeGeneration` を必須にする。agent は DB credential を持たず、Runtime token は HMAC で `sessionId + runtimeGeneration` から導出する。CP は再計算でき、agent には起動時の `runCommand({env})` で渡す。平文 token を DB に保存せず、再開時にローテーションする。

### 10.3 OpenCode process 管理

- `opencode serve --hostname 127.0.0.1 --port 4096` を foreground process として起動する
- 認証は username `opencode`、password は起動ごとの乱数とし、V2 の `OPENCODE_PASSWORD` を使う
- `GET /api/info` を readiness とする
- `--service` は使わず、runtime-agent が子 process を所有する
- graceful shutdown は二段階とする。prepare では新規 command だけを拒否し、OpenCode 購読と agent HTTP server を維持して spool flush / CP drain を受け付ける。CP が ack を確認した後の finalize で購読、OpenCode、agent の順に停止する
- OpenCode password は外部に返さない。Snapshot には保存しない

## 11. OpenCode V2 Adapter

### 11.1 セッション作成

初回 Turn の DB transaction で `opencodeSessionId` を払い出す。agent はその ID を指定して `POST /api/session` を呼ぶ。

主な項目は次のとおりである。

- `id`: CP が払い出した OpenCode Session ID
- `title`: ManagedSession title
- `agent`: 許可リスト内の agent
- `model`: `{providerID,id,variant?}`。公開 API の `provider/model` 表記を Adapter で分解する
- `location.directory`: `/vol/workspace`
- `permissions`: 自動承認と初版の deny rule

同じ ID の作成は冪等に扱う。作成結果が不明なら別 ID で再作成せず、同じ ID の照会と再試行を行う。再開時は `GET /api/session/{id}` と location を確認し、想定外の project / directory なら `OPENCODE_SESSION_MISMATCH` として復旧を止める。

### 11.2 Model / agent の変更

Turn 単位の変更は prompt body に混ぜず、prompt 前に次を呼ぶ。

- `POST /api/session/{id}/agent`
- `POST /api/session/{id}/model`

許可された provider / model / agent のみ受け付ける。OpenCode Go の model ID は `opencode-go/<model-id>` とし、利用可能な model は起動時の server config / catalog で検証する。特定 model ID を設計上の固定値にはしない。

### 11.3 Prompt と結果不明の処理

`POST /api/session/{id}/prompt` に次を送る。

- `id`: CP が発行した `opencodeUserMessageId`
- `text`: Turn の入力
- `metadata.managedTurnId`: Turn ID

prompt API の応答は inbox へ登録された user message であり、Turn 完了ではない。worker が agent command を開始する前に `dispatch_state=queued→dispatching` とし、agent は Drive に prompt intent を保存してから呼び出す。応答を確認した agent は CP の `prompt-accepted` callback を呼ぶ。CP は Session → Turn を lock して条件付きで処理する。

- **pending**: `dispatch_state=accepted`、`status=running` にし、共通 JournalWriter で `turn.started` を追加して event 送信を許可する
- **aborting**: status は `aborting` のまま `dispatch_state=accepted` にし、`turn.started` だけを追加する。既存 abort operation があればそれを、なければ新しい interrupt operation を必ず登録し、応答 `action=interrupt` を返す。abort 要求を running へ巻き戻さない
- **終端済み**: `turn.started` を追加せず `action=drain_only` を返し、quarantine drain へ移す

agent は `continue / interrupt` の commit を確認してから、先に spool へ届いていた execution event を含む batch を送信する。`drain_only` では通常 batch を送らず quarantine で処理する。これにより公開 event が `turn.started` より先に現れず、dispatching 中の abort も消失しない。

HTTP 結果が不明な場合は、別 message ID で再送しない。`dispatch_state=reconciling` と `reconcile_deadline`（既定 5 分）を設定し、inbox / messages / active execution / agent spool を照会する。受理の証拠があれば `prompt-accepted` と同じ手順で `running` にしてから event を drain する。同じ ID・同じ内容の冪等性が固定版 API で保証され、未送信と確認できた場合だけ同じ ID で再送する。

確認できない場合は operation を `needs_attention` とし、公開 Turn は `pending` のまま自動再送しない。手動 reconcile で期限を明示延長しない限り、復旧期限または Turn timeout の早い方で、遅延 prompt を実行しないよう旧 Runtime を停止し、§9.6 の quarantine drain で cursor を確定してから `failed(internal_error)`、failure detail `prompt_dispatch_unknown` で終端にする。cursorを確定できない場合も Turn は失敗にできるが、`opencode_session_state=recovery_required` で次の prompt を拒否する。pending が無期限に active Turn を占有する状態を作らない。

### 11.4 Abort

- `POST /api/session/{id}/interrupt` を呼ぶ
- HTTP `interrupted: true` だけで終了としない
- `session.execution.interrupted` を受け、reason と自前 abort operation を照合して `aborted` にする
- `shutdown / superseded / inactivity` を一律にユーザーの abort とみなさない
- `interrupted: false` では、inbox、active execution、保存した durable cursorを照会する。未配送の入力を固定版 API で取消でき、active execution がなく、後から実行されないことを確認できた場合だけ `aborted` にする。すでに終端ならその結果を使う。確認できない場合は `aborting` のまま reconcile し、確認期限後は旧 Runtime を停止してから `failed(internal_error)`（detail `abort_confirmation_timeout`）として遅延実行を防ぐ

### 11.5 履歴

- `GET /api/session/{id}/message` を使い、OpenCode の cursor で取得する
- V2 の message union に合わせ、`id`、`type`、`content`、`time` を中心とした公開 schema に変換する
- user message の `text / files`、assistant message の `content`、agent / model / finish / error などの差を保持する
- V1 的な `role / parts / properties` を前提にしない
- prompt 直後の inbox item が履歴にまだ現れない場合があるため、Turn の `inputText` と `opencodeUserMessageId` を別に保持する

### 11.6 Event と終端

| OpenCode event | ManagedTurn の処理 |
| --- | --- |
| `session.execution.succeeded` | `completed` |
| `session.execution.failed` | `failed`。構造化 error を保存し、秘密情報を masking する |
| `session.execution.interrupted` | abort operation と照合して `aborted` |
| `session.step.failed` / `session.step.ended` | event として中継するが Turn は継続 |
| `session.tool.failed` | agent が継続できるため Turn は継続 |
| SSE 切断 | Turn 状態は変更せず、spool / durable log で再同期 |
| `session.idle` | 補助情報にのみ使い、成功判定には使わない |

これらの終端判定には §9.2 の inboxID・durable cursorによる Turn 相関が前提である。sessionID の一致だけで終端を現在 Turn に適用しない。1 Turn は複数の model step / assistant message を含み得るため、`opencodeUserMessageId` と `opencodeAssistantMessageIds[]` を分ける。

## 12. RuntimeProvider / VolumeProvider

```ts
interface VolumeProvider {
  create(input: CreateVolumeInput): Promise<VolumeRef>;
  describe(ref: VolumeRef): Promise<VolumeStatus>;
  delete(ref: VolumeRef): Promise<void>; // Idempotent. Not-found is success.
}

interface RuntimeProvider {
  ensureRunning(input: EnsureRuntimeInput): Promise<RuntimeHandle>;
  describe(ref: RuntimeRef): Promise<RuntimeStatus>;
  extendTimeout(ref: RuntimeRef, ms: number): Promise<void>;
  stop(ref: RuntimeRef): Promise<void>; // Idempotent.
  delete(ref: RuntimeRef): Promise<void>; // Idempotent deletion, including orphan snapshots.
  confirmDeleted(ref: RuntimeRef): Promise<boolean>; // Sandbox and snapshots are both absent.
}
```

Provider は DB を更新しない。呼び出し結果を Worker が `runtimes` / `volumes` / operation に反映する。

### 12.1 ensureRunning

1. 現在 generation の operation であることを確認する
2. Drive の状態と region を確認する
3. 旧 Runtime の read-write mount が残っていないことを確認する
4. 名前付き Sandbox を取得し、存在しなければ Drive を `/vol` に mount して作成する
5. 必要なら再開し、`currentSession()`、`domain(port)` を再取得する
6. create / resume の両方で runtime-agent を detached に起動する
7. Runtime token、CP callback URL、固定 OpenCode version、model 設定を渡す
8. agent `/internal/health` と OpenCode readiness を確認する
9. ready より前に新しい Turn / Relay へ成功を通知しない

Snapshot 失効時は `getOrCreate({resume:true})` の暗黙の初期化に依存せず、Drive と `meta.json` を確認したうえで同名 Sandbox を再構築する。Volume が空の新規作成と、既存 Volume の復旧を区別する。

### 12.2 stop / delete

stop は次の順で行う。

1. 新規 dispatch を Session / Runtime の状態と generation で拒否する
2. `shutdown/prepare` を送り、agent HTTP server を維持したまま OpenCode event spool の CP ack を待つ。pending / reconciling / 終端済みの Turn は prompt-accepted を待たず quarantine drain を選ぶ
3. 残る event は `events?afterAgentSeq` で drain する。公開 journal に追加できない event は §9.6 の reconcile API で処理し、cursorの確定を優先する
4. 通常 ack または quarantine の cursor確定が完了したら `shutdown/finalize` を呼び、OpenCode と agent を停止する
5. Sandbox Session を停止する
6. Provider 上の停止を確認し、Runtime を `stopped`、Session の `current_runtime_id` を NULL にする transaction を commit する

prepare / drain が期限内に完了しない場合は agent を強制停止しても Drive 上の spool を削除せず、次の復旧 Runtime で drain する。停止済みを装って event を破棄しない。

delete は stop に加え、Sandbox を `deleteOrphanSnapshots: true` で削除する。この API の snapshot 削除は非同期で完了し得るため、worker / Reaper が Sandbox と snapshot の双方の不在を describe / list で確認するまで削除 operation を完了にしない。read-write mount が外れたことと snapshot 削除を確認してから Drive を削除する。Provider の 404 は冪等な削除成功として扱うが、list の一時失敗は不在とみなさない。

### 12.3 Timeout 延長

- Runtime heartbeat は active Turn と lease を CP に通知する
- CP は busy 中、SSE 接続の有無に関係なく `extendTimeout()` を行う
- Lifecycle webhook の `sandbox.session.expiring` を延長の補助に使う
- 初版の Turn timeout は 60 分、Runtime の最大 24 時間より十分小さくする
- 延長不能、または上限に達した場合は Turn を `failed(runtime_lifetime_exceeded)` とし、Volume と会話は残す

## 13. GitHub clone と network / secret 設計

### 13.1 Session source

`POST /sessions` は次を受け付ける。

```json
{
  "source": {
    "type": "git",
    "url": "https://github.com/owner/repository.git",
    "ref": "optional-branch-tag-or-commit"
  }
}
```

- host は `github.com` だけを許可し、userinfo 付き URL、別 host への手動 redirect、local file、IP address を拒否する
- server 側の owner 別許可リストと照合し、GitHub token でアクセス可能な任意 repository の clone を API 利用者へ開放しない。初版は `GITHUB_ALLOWED_REPOSITORIES` で `owner/repository` を制限する
- `ref` 省略時は default branch とする
- clone は初回 Runtime 起動時に行い、`/vol/workspace` が未初期化の場合だけ実行する。同じ Drive 上の `/vol/.runtime-agent/tmp/workspace-<operationId>` に clone し、成功を確認して `/vol/workspace` へ rename してから完了 metadata を確定する
- clone 完了前に `meta.json` の状態を `cloning`、成功後に `ready` とする。中断した staging directory は同じ operation の retry で削除し、完了 marker のない `/vol/workspace` は自動削除せず `needs_attention` とする
- 失敗した Turn は `failed(repository_clone_failed)` とし、同じ source で retry する。remote URL や log に token を書かず、branch / tag / commit ref は shell 文字列ではなく引数配列で扱う
- 初版は submodule と Git LFS を保証しない。必要になった場合は追加の egress host と認証範囲を別途設計する
- clone 後の fetch / pull / push は初版の認証保証外とする。エージェントによる Workspace 内のファイル編集は可能とする

### 13.2 Credential brokering

GitHub token と OpenCode Go API キーは Vercel の secret 環境変数に置き、Sandbox の network policy が egress request の `Authorization` header に注入する。Sandbox 内の command から実キーを読めないようにする。token 注入は domain 全体には行わず、GitHub は対象 repository の `info/refs` / `git-upload-pack` だけに一致する anchored path regex、OpenCode Go は `/inference/go/` の path prefix に match させる。各 domain の rule には許可 path の transform を先に、matcher なしの `403` direct-response を最後に置き、非対象 path が credential なしで素通しになることも防ぐ。transform では Host header も許可 domain に固定する。

| 通信 | 認証方式 | Sandbox 内の値 |
| --- | --- | --- |
| OpenCode → OpenCode Go | `opencode.ai` への credential brokering | provider 有効化用の dummy / 非秘密設定のみ。実キーは置かない |
| agent → GitHub clone | `github.com` への read-only token brokering | token なし |
| agent → CP callback | Runtime 固有 Bearer token | 当該 generation だけの scoped token |
| agent → OpenCode | loopback Basic | 当該 process のみの random password |
| CP → Supabase | DB connection string / Supabase secret | Sandbox には渡さない |

OpenCode Go の provider 有効化に非空の key 設定が必要な場合は、非秘密の placeholder を使い、firewall が実際の Authorization を付与する構成を PoC で検証する。credential brokering が成立しない場合は一時的な server 側注入へ fallback せず、設計をレビューしてから扱いを決める。

GitHub token は必要 repository への内容 read に限定し、許可リストと network path matcher の両方で対象を制限する。OpenCode Go は Workspace の API キー / service account を使い、選択した Go plan がその key 種別を cover すること、利用上限、privacy 設定を確認する。clone 完了後に GitHub transform を削除する live policy 更新は、更新が live / saved で非原子的な点を検証したうえで MVP の追加 hardening とする。初版は対象 repository 以外を拒否する rule を必須とし、clone 後の fetch / pull の認証は保証しない。

Vercel / Supabase を東京に配置しても、LLM 側の処理 region・model 別の保持期間まで東京になるとは限らないため、OpenCode Go の model 別 privacy / retention を別のデータ所在条件として確認する。

### 13.3 Egress policy

既定は allow-all ではなく、次の最小 allowlist とする。

- CP の callback domain
- `opencode.ai` の必要 endpoint
- `github.com`
- Session 作成時に明示された追加 domain

追加 domain には credential transform を付けず、任意の secret を送らない。package registry を使う Workspace は `network.domains` で必要な exact hostname を指定する。公開 API では wildcard domain を受け付けず、domain fronting 対策が必要な credential 対象では Host header も固定する。

OpenCode には、自動承認と併せて次の制約を設定する。

- `question` を deny
- Workspace 外 directory への tool アクセスを hard deny
- credential path、`.env`、SSH key 等の読み取りを hard deny
- 不要な MCP / plugin を読み込まない
- managed `policies` を使い、session の wildcard allow で上書きできない安全側の制約にする

## 14. 主要フロー

### 14.1 Session 作成

1. API キーと idempotency を検証する
2. Session、Volume(`provisioning`)、`volume.provision` operation、outbox を transaction で作成する
3. `201` と `phase=provisioning` を返す
4. Worker が Drive を作成し、Volume を `ready` にする
5. 以後の GET で `phase=stopped` となる

Runtime と OpenCode Session は作成しない。Drive 作成失敗は Volume `error` とし、operation を retry する。冪等再送は同じ Session を返す。

### 14.2 初回 Turn

```mermaid
sequenceDiagram
  participant C as Client
  participant G as Public API
  participant D as Postgres
  participant Q as Queue / Worker
  participant A as runtime-agent
  participant E as Event Ingest
  participant O as opencode serve

  C->>G: POST /sessions/:id/messages
  G->>D: Turn + CAS + accepted(seq0) + outboxをcommit
  G-->>C: 202 Turn または SSE accepted
  Q->>D: turn.dispatchをclaim
  Q->>E: runtime.startingをappend
  Q->>A: Drive mount / Sandbox / agent / OpenCodeを起動
  A->>A: GitHub cloneとOpenCode sessionを冪等作成
  A->>E: ready / heartbeat
  Q->>E: runtime.readyをappend
  Q->>D: dispatch_stateをdispatchingにCAS
  Q->>A: POST /internal/turns
  A->>O: 同じuser message IDでprompt
  O-->>A: prompt HTTP応答より先のeventもspoolへ保存
  A->>E: prompt-accepted callback
  E->>D: turn.started + runningをcommit
  A->>E: 保留していたeventの送信を再開
  loop OpenCode events
    O-->>A: V2 event
    A->>A: agentSeqを付けてDrive spoolへ保存
    A->>E: event batch
    E->>D: public seqを採番して保存
    E-->>C: Realtime wake-up後、RelayがDBからSSE送信
  end
  A->>E: execution terminal event
  E->>D: terminal event + Turn終端 + activeTurn解除をcommit
  E-->>C: turn.completed / failed / aborted
```

Git clone は初回のみ行う。Runtime 起動済みの Turn では Drive / Sandbox 起動と clone を省略する。`turn.dispatch` と pre-warm は Volume `ready` を前提とし、`provisioning` 中は外部起動を行わず短い backoff で待つ。Volume 作成が確定的に失敗した場合は Turn を `failed(runtime_start_failed)` とする。

### 14.3 切断と再接続

- POST への応答が不明なら同じ Idempotency-Key で再送し、同じ Turn を得る
- Turn ID が分かれば `GET /turns/{turnId}/events` に最後の seq を付けて再接続する
- Runtime が停止していても Postgres journal から保持範囲をそのまま返す
- Relay の上限による切断では `stream.continue` の `afterSeq` を使う
- `410 JOURNAL_EXPIRED` の場合は `GET /turns/{turnId}` と `GET /messages` で状態を取り直す。journal は会話履歴の正ではないため、失われた delta の再構成は保証しない

### 14.4 Abort

- **Pending + queued**: Session 行を lock して worker が dispatching へ進んでいないことを確認し、operation を `cancelled`、Turn を `aborted`、active Turn 解除、終端 event 追加まで同じ transaction で行う。agent には送らない
- **Pending + dispatching / reconciling**: `aborting` にして dispatch 結果を待つ。prompt が受理されていた場合は interrupt、未送信と確認できた場合だけ aborted とする。外部 dispatch 前への巻き戻しはしない
- **Running**: Turn を `aborting` にし、operation を登録する。agent が OpenCode interrupt を呼び、execution event で終端を確定する
- **すでに終端**: `409 NO_ACTIVE_TURN`
- **Delete 由来**: `deleting` を維持し、abort に期限を設けて期限後は強制停止する

### 14.5 手動停止と idle 停止

- 手動停止は active Turn が `pending / running / aborting` なら `409 SESSION_BUSY`
- `stopping` 中の send / start は `409 RUNTIME_STOPPING`
- idle は「active Turn がない」「OpenCode 実行がない」「最後の活動から idleTimeout（既定 10 分）が経過」で判定する
- SSE 購読は Runtime を維持する条件にしない。Relay は DB journal を読むため、spool drain 後なら停止できる
- agent が idle callback を送り、CP が現在 generation を条件に stop operation を登録する

### 14.6 履歴取得

- OpenCode Session ID がなければ Runtime を起動せず空を返す
- Runtime 停止中なら、読み取り専用 operation で起動して OpenCode から取得する
- Turn は作らず、取得後は idle 停止対象にする
- 起動に失敗した同期 request は `503 RUNTIME_START_FAILED` を返し得る

### 14.7 削除

1. Session 行を lock して `deleting` にし、新規 message / start / patch / stop を拒否する。**現在の Runtime generation は維持し**、既存 agent の abort / drain / heartbeat / shutdown command と callback を受け付ける。新規 Turn 拒否は generation ではなく `deleting` で行う
2. active Turn があれば期限付きで abort する
3. 二段階 shutdown で agent spool を drain し、OpenCode / Runtime を停止する
4. Sandbox と orphan snapshot の削除を開始し、describe / list で双方の非同期削除完了を確認する
5. read-write mount が外れ、Drive 以外の課金対象も消えたことを確認して Drive を削除し、describe で不在を確認する
6. Session の `active_turn_id` / `current_runtime_id` を解除済みであることを確認し、**outbox → operation → journal / reconciliation → Turn → Runtime → Volume → Session** の順で DB を整理し、tombstone を一定期間残す。idempotency record は resource ID を持つだけなら TTL 経過後に回収できる

generation を進めるのは、旧 Runtime の停止と Drive unmount を確認した後の通常の再開時だけとする。削除時に generation を進めて、削除に必要な現行 agent の通信を拒否しない。

再 DELETE は同じ `202` を返す。外部 resource の削除を確認するまで DB record を物理削除しない。

### 14.8 Reaper

1 分間隔の Schedule から Queue へ入れ、次を限定 batch で検査する。実行には jitter と重複があるため、厳密な時刻ではなく閾値を超えた停滞の検査に使う。

- `published_at IS NULL` で、対象 operation の `available_at` を過ぎた outbox
- publish 済みで `available_at` を過ぎているのに、Queue message TTLと Schedule jitter に余裕を加えた期間を超えて `queued` の operation。message 消失・期限切れの可能性があるため outbox を未 publish に戻し、同じ operationId の idempotencyKey で再投入する
- lease 切れの queued / running operation
- heartbeat 停止 Runtime、expiring Runtime
- active Turn があるのに agent / Provider 状態が不明な Session
- `stopping` / `deleting` のまま停滞した resource
- 期限切れ journal / idempotency / tombstone

callback timeout だけで実行中 Turn を即 `failed` にしない。まず Provider `describe`、agent `/status`、Drive spool を確認する。旧 Runtime の生存が不明なまま同じ Drive を別 Runtime に mount しない。

## 15. 公開 API 設計

機械可読な定義は `openapi.yaml` v0.2 とする。

### 15.1 共通規約

- ベースパス `/v1`、認証 `Authorization: Bearer <api-key>`
- ID は接頭辞付き、時刻は RFC 3339
- 一覧は不透明な keyset cursor。`(createdAt,id)`、sort、filter を含め、改ざんを検出する
- error は RFC 9457 `application/problem+json` + `code + requestId`
- 全 POST は Idempotency-Key を受け付ける
- `POST /messages` では `Accept` 未指定と `*/*` を `application/json` とする。複数 media range は q 値で最も優先度の高い対応形式を選び、同率は JSON。対応形式がすべて q=0、または未対応形式だけの場合は `406 NOT_ACCEPTABLE`。SSE 購読 endpoint では未指定と `*/*` を `text/event-stream` とする
- 他 owner の resource は `404` として存在を隠す
- `202 + eventsUrl` は POST が必要な点を解消するが、native `EventSource` は `Authorization` header も設定できない。専用 API キーを browser や query parameter に埋め込まず、browser からは same-origin BFF が Bearer を付けて SSE を中継する。server-side client は fetch / EventSource polyfill を使える

### 15.2 Endpoint

| メソッド | パス | 概要 |
| --- | --- | --- |
| POST | `/v1/sessions` | Session と Drive を非同期作成。Runtime は起動しない |
| GET | `/v1/sessions` | owner 内の一覧。phase、cursor |
| GET | `/v1/sessions/{sessionId}` | 導出した phase、Volume、現在の Runtime を返す |
| PATCH | `/v1/sessions/{sessionId}` | title / metadata 更新。metadata は全体 replace |
| DELETE | `/v1/sessions/{sessionId}` | 非同期削除。再送も `202` |
| POST | `/v1/sessions/{sessionId}/messages` | Turn 受理。SSE または `202` |
| GET | `/v1/sessions/{sessionId}/messages` | OpenCode から履歴取得 |
| GET | `/v1/sessions/{sessionId}/turns` | Turn 一覧 |
| GET | `/v1/sessions/{sessionId}/turns/{turnId}` | Turn 状態 |
| GET | `/v1/sessions/{sessionId}/turns/{turnId}/events` | Postgres journal から SSE 再購読 |
| POST | `/v1/sessions/{sessionId}/abort` | active Turn の中断 |
| GET | `/v1/sessions/{sessionId}/runtime` | 停止中も `200 state=stopped` |
| POST | `/v1/sessions/{sessionId}/runtime/start` | pre-warm |
| POST | `/v1/sessions/{sessionId}/runtime/stop` | 手動停止。active Turn 中は 409 |
| GET | `/v1/health` | 認証不要の liveness |

### 15.3 非同期エラーの扱い

Turn 受理後に Runtime 起動・clone・prompt が失敗した場合、すでに返した HTTP を `503` に変えることはできないため、`turn.failed` と Turn の `failureReason` で通知する。`503 RUNTIME_START_FAILED` は、履歴取得など Turn を受理しない同期処理に限定する。

### 15.4 主な error

| HTTP | code | 条件 |
| --- | --- | --- |
| 400 | `INVALID_CURSOR` | 未来 seq、不正 cursor |
| 401 | `UNAUTHORIZED` | API キー認証失敗 |
| 403 | `REPOSITORY_NOT_ALLOWED` | owner 別許可リスト外の GitHub repository |
| 404 | `SESSION_NOT_FOUND` / `TURN_NOT_FOUND` | 不存在、または他 owner |
| 406 | `NOT_ACCEPTABLE` | 応答形式を提供できない |
| 409 | `SESSION_BUSY` | active Turn がある |
| 409 | `NO_ACTIVE_TURN` | abort 対象がない |
| 409 | `SESSION_DELETING` | 削除中 |
| 409 | `RUNTIME_STOPPING` | 停止中の start / message |
| 409 | `SESSION_RECOVERY_REQUIRED` | OpenCode cursor / execution 相関の復旧が必要で新規 prompt を拒否 |
| 410 | `JOURNAL_EXPIRED` | 要求範囲が TTL で失われた |
| 410 | `VOLUME_EXPIRED` | Provider 上で Drive が失効・喪失 |
| 422 | `IDEMPOTENCY_CONFLICT` | 同じ key で異なる内容 |
| 429 | `RATE_LIMITED` | owner / endpoint の制限 |
| 503 | `RUNTIME_START_FAILED` | Turn を伴わない同期起動の失敗 |

## 16. 障害復旧マトリクス

| 障害 | 検出 | 復旧 | 禁止事項 |
| --- | --- | --- | --- |
| Turn CAS 後に Function 終了 | outbox / pending Turn | Queue / Reaper が dispatch | Turn を別 ID で作り直す |
| Queue publish 後に outbox 更新前に終了 | 重複 publish / message | operationId の Queue idempotencyKeyと DB lease で冪等処理 | 重複を前提に状態を二重更新 |
| Sandbox 起動後に Worker 終了 | operation lease、Provider describe | 同じ generation で ready を確認して継続 | すぐに別 Sandbox を作る |
| ready callback 欠落 | heartbeat なし、pending | agent status / OpenCode info を照会 | timeout だけで即失敗 |
| prompt 応答不明 | agent state、inbox | 同じ message ID の照会・条件付き再送 | 別 message ID で再送 |
| agent event batch 欠落 | ack なし | Drive spool から同じ agentSeq を再送 | public seq を agent 側で進める |
| CP ingest commit 後に応答喪失 | agent retry | eventId / agentSeq dedupe で同じ ack | 重複 event を再採番 |
| OpenCode event stream 切断 | reconnect / overflow | durable log / messages で再同期 | volatile の欠落を隠して完了 |
| agent クラッシュ | heartbeat / Provider | 同じ Runtime で再起動し、spool から再送 | Drive mount を別 Runtime と共有 |
| Sandbox クラッシュ | webhook / Provider / Reaper | 旧 Runtime 停止確認、spool drain、Turn 終端処理 | 実行中 Turn を黙って成功にする |
| Sandbox Session 24h 到達 | expiring / timeout | Turn を failed、Drive は保持 | Turn の自動再開 |
| idle stop と新規 Turn | generation / CAS | 勝った操作に収束。停止中は 409 | stopping を idle に巻き戻す |
| abort と complete | 終端 CAS | 先に確定した終端を維持 | 二重終端 event |
| delete と callback | deleting 優先。現行 generation は維持 | 現行 agent の drain / shutdown を許可しつつ削除を継続 | generationを先に進めて削除不能にする、deleting を idle / error に戻す |
| Snapshot 喪失 | Provider describe | Drive から同名 Sandbox を再構築 | Drive も初期化する |
| Sandbox / Snapshot の非同期削除 | delete operation、describe / list | 双方の不在を確認するまで削除を完了にしない | delete APIの受理だけで課金対象ゼロとみなす |
| Drive 喪失 | Provider describe | Session を error、VOLUME_EXPIRED | 空 Drive を黙って再作成 |
| Realtime 切断・通知欠落 | subscription state / poll | DB after=seq で gap を埋める | Realtime Replay を完全な journal とみなす |

Runtime 異常で Turn の終端が確認できない場合は `failed(runtime_crashed)` とする。ただし drain 可能な event は先に取り込み、drain できない場合は failure detail に event 欠損の可能性を残す。

## 17. セキュリティ

### 17.1 API キー

- 256 bit 以上の乱数から生成し、平文は作成時に一度だけ表示する
- DB には `key_prefix + HMAC-SHA-256(pepper, secret)` を保存する
- `expiresAt` / `revokedAt` を検証し、複数 active key による rotation を可能にする
- 初版は bootstrap script / 運用 SQL で発行し、公開 key management API は持たない
- key、DB password、LLM token、Runtime token を log / trace / error detail に出さない

### 17.2 Runtime 境界

- Drive、Sandbox、Runtime token はセッション専用とし、Runtime 同士の通信経路を持たせない
- agent の公開 port は Bearer 必須、OpenCode は loopback のみ
- Runtime token は generation ごとに rotate し、event ingest / status など必要な callback にだけ使える
- agent には Supabase / Vercel 管理用 OIDC / GitHub / OpenCode Go の実 credential を渡さない
- credential brokering で secret を egress に注入し、Snapshot へ秘密情報を保存しない

### 17.3 Tool と data のリスク

Runtime 隔離はホスト保護には有効だが、model 生成 command による外部送信や外部 service の変更を防ぐものではない。自動承認を採用するため、egress allowlist、credential brokering、OpenCode policy、GitHub read-only token、LLM 利用上限を一式として扱う。

履歴・event payload・入力には機密情報が含まれ得るため、ログには payload 全文を出さず、DB / Drive / Realtime / Log Drain の保持期間を別々に管理する。

## 18. 設定と環境変数

| 名前 | 配置 | 用途 |
| --- | --- | --- |
| `DATABASE_URL` | Vercel secret | Supavisor Transaction Pooler |
| `DIRECT_DATABASE_URL` | migration 環境 | direct / session 接続 |
| `SUPABASE_URL` / `SUPABASE_SECRET_KEY` | Vercel secret | Realtime Broadcast / server-side subscription |
| `API_KEY_PEPPER` | Vercel secret | 公開 API キーの HMAC |
| `RUNTIME_TOKEN_SECRET` | Vercel secret | Runtime token の導出 |
| `CONTROL_PLANE_URL` | Vercel / agent 起動設定 | agent callback 先 |
| `SANDBOX_REGION` | Vercel | 既定 `hnd1` |
| `SANDBOX_TIMEOUT_MS` | Vercel | Runtime の timeout |
| `OPENCODE_VERSION` | Vercel / image | 固定する CLI version |
| `OPENCODE_GO_API_KEY` | Vercel secret | brokering 元。Sandbox へ渡さない |
| `OPENCODE_DEFAULT_MODEL` | Vercel | `opencode-go/<model-id>` |
| `OPENCODE_ALLOWED_MODELS` | Vercel | model 許可リスト |
| `GITHUB_TOKEN` | Vercel secret | private clone 用 read-only token。Sandbox へ渡さない |
| `GITHUB_ALLOWED_REPOSITORIES` | Vercel | clone を許可する owner 別の `owner/repository` リスト |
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
- Drive と Snapshot は別の保持リソースであり、Sandbox 削除だけでは課金が止まらない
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
- Snapshot 喪失後に Drive から復元する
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
| F-01 | §15 の Session CRUD、§6 の DB 設計 |
| F-02〜04 | §3、§5、§12。1 Session = 1 Drive と再開時の mount |
| F-05、F-06 | §9、§11、§14。Turn 実行、OpenCode event、SSE |
| F-07 | §12。名前付き Sandbox の再開と Drive mount |
| F-08 | §4、§7、§9。実行を Function / client 接続から分離 |
| F-09 | §11、§14。interrupt と execution event による abort |
| F-10 | D-08、§11。履歴は OpenCode から取得し、Turn / event のみ管理 |
| F-11、F-12 | §8、§12、§14。idle / stop / stopped と Drive からの再開 |
| N-01 | §4。Functions / Queue / Sandbox は必要時のみ起動 |
| N-02 | `runtime.starting`、pre-warm、PoC-4 の計測 |
| N-03 | §9。公開 seq、journal、stream.continue、再接続 |
| N-04 | §5、§13、§17。Drive / Runtime 隔離、policy、egress、secret |
| N-05 | §15、§17。API キー、owner 認可、error |
| N-06 | §8、§15、§19。phase / runtime / turn、log、metrics |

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
