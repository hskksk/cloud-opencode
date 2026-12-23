# サーバーレス エージェントセッション管理 API 詳細設計書

ドラフト v0.2 ／ 2026-12-18 ／ 実行エンジン: OpenCode V2 ／ 実行基盤: Vercel ／ 制御 DB: Supabase Postgres ／ API 定義: [openapi.yaml](openapi.yaml)

## 設計書の構成

詳細設計は責務ごとに分割する。章番号はファイル全体で連続しており、相互参照には同じ番号を使う。

| 文書 | 章 | 内容 |
| --- | --- | --- |
| 本文書 | §1〜4 | 目的、決定事項、プラットフォーム制約、全体アーキテクチャ |
| [データモデル・DB・状態設計](design/data-model.md) | §5〜8 | ドメイン、Supabase、transaction、排他、状態機械 |
| [イベント・SSE・内部 API 設計](design/event-streaming.md) | §9〜10 | journal、公開 seq、SSE、quarantine drain、内部 API |
| [OpenCode・Runtime・Git / secret 設計](design/runtime.md) | §11〜13 | OpenCode V2 Adapter、Provider、Git clone、credential brokering |
| [ライフサイクル・公開 API・障害復旧](design/lifecycle.md) | §14〜17 | 主要フロー、公開 API、障害復旧、セキュリティ |
| [運用・テスト・開発計画](design/operations.md) | §18〜24 | 設定、観測性、テスト、PoC → MVP、リスク、一次資料 |
| [セッションの登録設定](design/session-presets.md) | - | Environment と GitHub リポジトリの登録・再利用 |
| [OpenAPI 3.1](openapi.yaml) | - | 公開 API の機械可読な契約。分割せず単一ファイルで管理する |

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
  design-doc.md         概要・全体アーキテクチャ・文書案内
  design/
    data-model.md       データモデル・DB・状態設計
    event-streaming.md  イベント・SSE・内部API設計
    runtime.md          OpenCode・Runtime・Git / secret設計
    lifecycle.md        ライフサイクル・公開API・障害復旧
    operations.md       運用・テスト・開発計画
  openapi.yaml          公開APIの機械可読な契約
  runbook.md            MVPで整備する障害・削除・復旧の運用手順
```

`packages/contracts` は外部 OpenAPI と乖離させない。request / response schema、SSE event fixture、OpenAPI parse / validation を CI で検査する。
