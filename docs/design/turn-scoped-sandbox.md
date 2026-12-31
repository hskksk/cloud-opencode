# Turn-scoped Sandbox 再設計 要件・設計方針（draft）

> **設計履歴**。この文書は検討・実装当時の記録です。現在の動作と設定は [システム仕様](../design-doc.md) を参照してください。
> 関連する履歴は [詳細設計](turn-scoped-sandbox-design.md)、[移行計画](turn-scoped-sandbox-plan.md)、[Sandbox 再利用](turn-scoped-sandbox-reuse.md)、[再利用の実装計画](turn-scoped-sandbox-reuse-plan.md) です。

Status: 検討中（要件・方針の合意用）

後続の提案は [基本設計・詳細設計](turn-scoped-sandbox-design.md) と
[実装手順・移行・受け入れ試験](turn-scoped-sandbox-plan.md) を参照する。
Sandbox を Turn 後も停止保持して再利用する方針の検討は
[停止保持・再利用 設計メモ](turn-scoped-sandbox-reuse.md) を参照する。

本書は、現行の「常駐 Runtime を維持し、Control Plane（CP）が Runtime の状態機械を持つ」設計を、
「1 Turn = 1 Sandbox session とし、Sandbox の状態管理は Vercel に任せ、CP は Turn と終了処理の
ワークフロー状態だけを持つ」設計へ変更するための要件と設計方針をまとめたものである。

本書の内容はまだ既存の設計書（`docs/design/data-model.md`、`runtime.md`、`lifecycle.md`、
`operations.md`、`docs/openapi.yaml`）には反映していない。詳細設計の確定後に既存設計書を更新する。

## 1. 背景と目的

現行設計では、CP が次のような Runtime の状態を DB に保持し、状態機械として遷移させている。

- `starting / ready / busy / stopping / stopped / error`
- `heartbeat_at` / `idle_deadline` による idle 停止と生存確認
- `current_runtime_id` と generation による fencing
- Reaper による状態遷移の補正

その結果、次の問題がある。

- Sandbox の実際の状態と DB の写し（ミラー）がずれ得る。外部停止・クラッシュ・timeout の検出が
  heartbeat 停止と Reaper 頼りになり、最大数分の遅れと複雑な復旧経路が生じる
- `ready` / `busy` / `idle` / `stopping` など CP 固有の状態と Sandbox の状態が混在し、
  状態遷移図が複雑でバグを生みやすい
- idle 停止、SSE 接続と Runtime 維持の関係、手動 stop、起動失敗、Reaper など、
  常駐 Runtime を前提にした考慮点が多い

新設計では、次を狙う。

1. Sandbox の状態管理は Vercel Sandbox API に任せ、CP は状態のミラーを持たない
2. Sandbox は Turn ごとに使い捨て、Turn と Sandbox session のライフサイクルをほぼ同期させる
3. CP は「Turn の実行と終了処理」という自分のワークフロー状態だけを持ち、状態遷移を単純にする
4. Sandbox の実状態は判断が必要な箇所でライブ取得し、必要なら Webhook を補助トリガーにする

## 2. 決定事項（サマリ）

| ID | 決定内容 |
| --- | --- |
| T-01 | **1 Turn = 1 Sandbox session** とする。Turn 終了後は必ず Sandbox を停止し、次 Turn は新しい Sandbox を起動する |
| T-02 | OpenCode は Turn ごとに `opencode serve` を起動する。OpenCode Session の実体（Drive 上の `opencode.db`）は Turn をまたいで再利用する |
| T-03 | **Sandbox の状態の正は Vercel Sandbox API** とする。CP は `runtimes.state` のような状態ミラーを持たない。必要時に `Sandbox.get({ name, resume: false })` でライブ取得する |
| T-04 | CP は Sandbox 状態の遷移を持たず、自分のワークフロー状態（`Provisioning / Stopped / Starting / Running / Finishing / Error / Deleting`）だけを持つ |
| T-05 | CP と Sandbox は独立に扱う。Sandbox の外部変化は CP 状態を直接書き換えず、ライブ確認・Webhook・Reaper をトリガーに Turn 失敗や終了処理へ反映する |
| T-06 | Turn timeout は **25 分**、Sandbox timeout は **30 分** とする。残り 5 分で interrupt / drain / flush / stop を完了させる |
| T-07 | 25 分の Turn timeout は CP（または Reaper / agent）が検知し、OpenCode に interrupt を送ってから終了処理へ進む |
| T-08 | 30 分の Sandbox timeout 到達は**失敗系**として扱い、Turn を失敗確定する。DB flush を確認できなければ dirty として次 Turn で recovery を行う |
| T-09 | 1 Session につき read-write mount は最大 1 つ。前の Sandbox の停止と Drive unmount を確認するまで次の Sandbox を作らない |
| T-10 | 常駐 Runtime の `ready` / `idle`、idle timeout、`runtime/start`（pre-warm）、手動 stop を前提にした状態機械は廃止する |
| T-11 | Reaper は状態遷移エンジンではなく、孤児 Sandbox・停滞 operation・dirty DB などの回収トリガーに縮小する |
| T-12 | Webhook は状態を同期する正ではなく、reconcile を早く起動する任意のトリガーとして扱う |
| T-13 | Turn timeout と Sandbox timeout の設定は `TURN_TIMEOUT_MS < SANDBOX_TIMEOUT_MS` を満たすことを必須にする（`1500000` / `1800000`） |

## 3. 責務境界: Sandbox 状態と CP 状態

### 3.1 Vercel Sandbox API を正とするもの

次は Vercel Sandbox API のライブ取得結果を正とする。CP の DB に状態ミラーを置かない。

- Sandbox が存在するか（missing / 404）
- 現在の Sandbox session ID
- session の status（`pending / running / stopping / stopped / failed / aborted / snapshotting`）
- timeout / `expiresAt`
- stop / delete / snapshot の実際の結果

取得は既存の `RuntimeProvider.describe()`（内部で `Sandbox.get({ name, resume: false })`）を使う。
`resume: false` で再開せずメタデータだけ取得できる。`listSessions()` で `stopReason` 等が必要な場合は
追加取得する。

### 3.2 CP が正とするもの

次は CP のワークフロー状態であり、Sandbox 状態とは独立に管理する。

- active Turn と Turn の状態（`pending / running / aborting / completed / failed / aborted`）
- Turn の公開 journal（SSE）と event ingest
- OpenCode Session ID / durable cursor / `recovery_required` / OpenCode DB の integrity 状態
- Volume の状態、Drive の削除
- operation / outbox / idempotency / lease
- owner・認証・quota・削除 tombstone
- いつ Sandbox を起動・interrupt・停止するかというオーケストレーション
- 前の Sandbox の停止と Drive unmount を確認してから次を起動する直列化

CP が DB に保持する Runtime 情報は、**状態判断に使わない対応履歴・監査情報**に限定する。
例: `turnId` と `sandboxName` / `sandboxSessionId` / generation / 作成時刻の対応。
状態そのものは保存せず、必要になるたびにライブ取得する。短い TTL のキャッシュを置く場合も、
正は Vercel とし、判断には必ずライブ確認または鮮度確認を挟む。

### 3.3 ライブ取得の原則

- Sandbox の状態を判断に使う操作（Turn 開始、Sandbox 起動/接続、停止確認、unmount 確認、
  Turn timeout 後の停止確認、削除前確認など）ではライブ取得する
- Provider のタイムアウトやエラーは「Sandbox が停止した」ことを意味しない。
  取得不能時は状態を断定せず、既存の operation を retry / reconcile する
- Provider の取得結果が古い可能性があるため、更新は DB の CAS / generation / runtimeId tag で
  fencing する。取得結果だけで無条件に上書きしない
- 一覧 API などで全 Session の Sandbox を N+1 でライブ取得しない。一覧は CP 状態だけを返し、
  reconcile は Reaper / Webhook / 個別 API で行う

### 3.4 Webhook の位置付け（任意）

Vercel Sandbox lifecycle webhook は `sandbox.session.started` / `expiring` / `stopped` を
通知できる（Pro / Enterprise の account webhook）。ただし、次を前提に**補助トリガー**として扱う。

- at-least-once であり、重複配送・`started` / `stopped` の順序逆転・遅延・欠落があり得る
- 起動に失敗した session はイベントが出ない
- 30 秒以内に 2xx を返す必要があるため、ハンドラ内で終端処理まで完結させない
- 受信時は `x-vercel-signature`（secret を使った HMAC-SHA1）を raw body で検証する
- 重複排除は `(event type, payload.session.id)`（expiring は `expiresAt` も含む）で行う。
  `id` だけでは重複排除しない
- `payload.sandbox.name` や session ID から Session / Turn を逆引きする。未知の Sandbox や
  古い generation は破棄する
- 受信内容は状態そのものとして採用せず、reconcile operation を enqueue するだけにする
- Webhook がなくてもライブ取得・Reaper で正しさを保てる設計にする

### 3.5 単一 read-write mount の不変条件

- 1 Session につき、Drive の read-write mount は常に最大 1 Sandbox
- 前の Sandbox の停止と Drive unmount をライブ確認できるまで、次の Sandbox を起動しない
- 新しい Sandbox の起動前に `describe` で mount 状態を確認し、`VOLUME_IN_USE` 等は retry する
- Sandbox の tags（`managedBy` / `sessionId` / `runtimeId` / `generation`）と DB の対応で
  generation fencing を行う
- orphan Sandbox は停止・削除・unmount 確認の対象にする。旧 Sandbox の生存が不明な間に
  同じ Drive を別 Sandbox にマウントしない

## 4. Turn-scoped Sandbox 実行方式

### 4.1 基本サイクル

1. クライアントが message を送信し Turn を受け付ける
2. CP は Turn を `pending` で作成し、Volume ready・前の Sandbox の停止/unmount 確認を行う
3. Sandbox を起動し、runtime-agent と `opencode serve` を起動する
4. CP / agent は OpenCode Session を確認する（必要なら OpenCode DB の integrity check / recover）
5. prompt を送信し、prompt-accepted 後は Turn を `running` とする
6. 実行中は OpenCode の event を spool / ingest し、公開 journal / SSE に流す
7. Turn 終端（completed / failed / aborted）または timeout / abort で終了処理へ進む
   - 必要なら OpenCode に interrupt
   - event drain / spool flush / DB flush を確認
   - runtime-agent を shutdown し、Sandbox を stop
   - ライブ取得で stopped と Drive unmount を確認
   - Turn / Session の DB を finalize し、`Stopped` にする
8. 次の message は新しい Sandbox を起動する（OpenCode Session と Drive は再利用する）

### 4.2 `opencode serve` を Turn ごとに起動する

`opencode run` ではなく `opencode serve` を Turn 単位で起動する。

理由:

- 現行の runtime-agent / `packages/opencode-adapter` は OpenCode V2 HTTP API の
  session / prompt / inbox / interrupt / message / durable log を使っている
- `opencode run --format json` に切り替えると、stdout JSONL のイベント形式、
  durable log、prompt 受理相関、interrupt、reconcile を別途作り直す必要がある
- `opencode serve` を毎 Turn 起動・停止するだけなら、OpenCode Session / DB / V2 API の
  既存の知見と adapter を維持できる

固定版 OpenCode（`2.6.7`）を前提とし、`serve` の起動・readiness・session 検証・
shutdown は既存処理を流用する。Turn 間で `opencode serve` プロセスは残さない。

### 4.3 Timeout と終了処理

- **Turn timeout: 25 分（`TURN_TIMEOUT_MS=1500000`）**
  - CP の Reaper / Turn timeout 監視、または agent 側の監視が検知する
  - OpenCode V2 の interrupt を送り、Turn を失敗（`turn_timeout`）または中断に導く
  - interrupt 後、event drain / DB flush / shutdown / Sandbox stop を実行する
- **Sandbox timeout: 30 分（`SANDBOX_TIMEOUT_MS=1800000`）**
  - 正常系では 25 分の Turn timeout から 5 分以内に終了処理を完了させる
  - 30 分の Sandbox timeout 到達は失敗系として扱う
  - 検知用に `expiresAt` の監視、任意で `sandbox.session.expiring` webhook を使う
- 設計上の制約: `TURN_TIMEOUT_MS < SANDBOX_TIMEOUT_MS` を必須とし、差分は
  interrupt / drain / flush / stop の余裕として扱う
- 現行の既定は Sandbox 5 分 / Turn 60 分で逆転しているため、設定値と Reaper の閾値を
  新設計に合わせて変更する

### 4.4 異常終了と OpenCode DB の recovery

- Sandbox の突然死（timeout / crash / 外部停止）は Turn の失敗として扱う
  - 例: timeout は `runtime_lifetime_exceeded`、クラッシュ・外部終了は `runtime_crashed`
- Sandbox が停止済みの場合、生存 agent を前提にした quarantine drain はできない。
  Drive 上の spool / OpenCode DB を使って次 Turn 起動時または専用 recovery で整合を取る
- 正常に flush / shutdown できなかった場合は Session に **dirty** フラグを残す
  （公開上は `stopped` のまま。dirty の詳細は次設計）
- dirty の場合、次 Turn の `Starting`（serve 起動前）で OpenCode DB の整合性を確認する
  - `PRAGMA integrity_check` / `quick_check`、WAL / hot journal の状態確認
  - 必要なら recovery（チェックポイント、バックアップからの復元等）を行う
  - recover 不能なら `error` / `recovery_required` とし、新規 prompt を拒否する
- 実行中 Turn の event / journal をどう確定させるかは別セッションで詳細設計する
  （Drive spool の回収方法、失敗 Turn の terminal 化、cursor 確定）

### 4.5 SQLite on Vercel Drive の検証要件

Vercel Drive 上の SQLite（`opencode.db`）について、次を実機検証する。

- SQLite の WAL / `-shm` / POSIX lock の挙動
- fsync / flush の耐久性と、強制終了後の hot journal / WAL からの復旧
- 単一 read-write mount の保証、停止後の mount 解放タイミング
- 同一 Sandbox 内で `opencode serve` と CLI / DB check を同時に動かさない運用の徹底
  （DB check / recovery は serve 起動前または停止後に単独で実行する）
- 複数マウントが発生し得るのは、主に
  - 前の Sandbox の停止 / unmount 未確認のまま次の Sandbox を作る
  - 復旧処理や orphan cleanup が旧 Sandbox 生存中に同じ Drive を mount する
  - operation retry / Reaper と新規 Turn が競合して二重に Sandbox を作る
  のいずれかであるため、状態機械と Provider 確認の両方で防ぐ

## 5. CP 状態モデル

### 5.1 CP 状態一覧

CP は Sandbox の状態を写し持たず、自分のワークフロー状態だけを持つ。
複合状態の中身は「内部ステップの目安」であり、実装詳細は次設計で確定する。

| CP 状態 | 公開 phase（案） | 内部ステップ（目安） | 意味 |
| --- | --- | --- | --- |
| `Provisioning` | `provisioning` | Volume provisioning | Session 作成直後。Sandbox はない |
| `Stopped` | `stopped` | clean / dirty | active Turn なし。Sandbox なし・Drive unmount 済み。dirty 時は次 Turn で OpenCode DB check |
| `Starting` | `starting` | TurnQueued → EnsuringSandbox → PreparingRuntime | Turn を受理してから prompt-accepted まで。Sandbox 起動、serve readiness、OpenCode DB check / session 確認を含む |
| `Running` | `busy` | TurnRunning / TurnAborting | active Turn がある状態（running / aborting） |
| `Finishing` | `stopping` | Draining → StoppingSandbox → ConfirmingCleanup | Turn 終了後の interrupt / drain / DB flush / Sandbox stop / unmount・DB finalize |
| `Error` | `error` | RecoveryWaiting | Volume error、起動・DB recovery・cleanup の失敗など。復旧待ちまたは削除待ち |
| `Deleting` | `deleting` | - | Session / Drive の削除処理中。Sandbox の状態は問わない |

補足:

- 常駐 idle Runtime を持たないため、公開 phase `idle` は通常発生しない（互換のため enum を
  残すかは API 設計で決める）
- `ready` / `busy` の Runtime 状態は使わない。`busy` は CP に active Turn があることを表す
- `Stopped` → `Starting` は、前の Sandbox の停止と unmount 確認が取れていることを前提にする

### 5.2 CP 状態遷移図

CP の複合状態の粒度だけで描く（内部ステップは図に描かない）。

```mermaid
stateDiagram-v2
  direction TB

  [*] --> Provisioning

  Provisioning --> Stopped: Volume ready
  Provisioning --> Error: Volume 作成失敗

  Stopped --> Starting: message 受理（前 Turn の停止・unmount 確認済み）
  Stopped --> Finishing: ライブ確認で orphan Sandbox 検出

  Starting --> Running: prompt-accepted
  Starting --> Finishing: abort / 起動失敗の後始末
  Starting --> Stopped: queued Turn を abort（Sandbox 未作成）
  Starting --> Error: 起動失敗 / OpenCode DB recovery 失敗

  Running --> Finishing: Turn terminal（completed / failed / aborted） / 25分 timeout → interrupt / Sandbox 停止をライブ検知

  Finishing --> Stopped: flush 確認（clean） / flush 未確認（dirty・次 Turn で DB check）
  Finishing --> Error: stop / unmount / DB finalize 失敗

  Error --> Finishing: 稼働 Sandbox の停止が必要
  Error --> Stopped: 復旧・清掃完了（clean / dirty）

  Deleting --> [*]: 外部リソース削除確認 + tombstone 保持期限経過

  note right of Deleting: 任意の非 Deleting 状態から DELETE で Deleting へ
```

Deleting への遷移は線が増えるため、図では注記にしている。実装上は全ての非 Deleting 状態から
DELETE を受け付け、削除可能な状態機械へ遷移させる。

### 5.3 Sandbox 実状態（Vercel 管理・CP とは独立）

CP の状態図とは別に、Vercel が管理する Sandbox の状態を示す。CP はこれを DB に保持しない。

```mermaid
stateDiagram-v2
  state "Sandbox 実状態（Vercel）" as Sandbox {
    [*] --> Missing
    Missing: missing（存在しない / 404）
    Pending: pending
    Running: running
    Stopping: stopping / snapshotting
    Stopped: stopped / aborted
    Failed: failed
    Deleted: delete 確認済み

    Missing --> Pending: Sandbox create（新 generation）
    Pending --> Running: session started
    Pending --> Failed: 起動失敗（started 通知なし）
    Running --> Stopping: stop 要求 / timeout / snapshot
    Running --> Stopped: timeout / exited / error（外部終了）
    Running --> Failed: 実行環境障害
    Stopping --> Stopped: stop 確定
    Stopped --> Deleted: delete 要求 + 不在確認
    Failed --> Deleted: delete 要求 + 不在確認
    Deleted --> Missing: 名前再利用可能
  }
  [*] --> Sandbox
```

### 5.4 CP と Sandbox の接続ルール

| CP の操作 | Sandbox 側で確認 / 実行すること |
| --- | --- |
| `Stopped → Starting` | 残存 Sandbox がないことを必要ならライブ確認。orphan があれば停止へ |
| `Starting` | Sandbox の ensure/start を Vercel に委譲し、起動後 agent / `opencode serve` の readiness と OpenCode session を確認。dirty なら DB check / recovery |
| `Running → Finishing` | Turn 終端または timeout / abort。必要なら interrupt し、drain / flush 後に stop を要求 |
| `Finishing` | Sandbox の stop を要求し、ライブ取得で stopped と Drive unmount を確認。DB を finalize |
| Sandbox が外部で停止（timeout / crash） | CP 状態を直接書き換えず、ライブ確認・Webhook・Reaper を契機に Turn 失敗と Finishing / Error へ反映 |

## 6. 既存コンポーネントへの影響（要件）

### 6.1 DB

- `runtimes.state` を正とした状態機械を廃止する
- `runtimes` は Turn と Sandbox の対応履歴（`turnId`、`sandboxName`、`sandboxSessionId`、
  generation、作成時刻、runtime token 用情報など）として残す方向で、詳細な schema は次設計で確定する
- `heartbeat_at` / `idle_deadline` / lease を使った idle 停止・Runtime 生存判定は廃止する
  - agent の heartbeat を残す場合も、active Turn 中の監視用途に限定し、状態遷移の正にしない
- dirty フラグ（OpenCode DB check / recovery が必要）の保存場所を決める
- 既存の OpenCode cursor / `recovery_required` / Turn journal / operation / outbox /
  idempotency は維持する

### 6.2 Public API / Console / CLI

- `Session.runtime` は DB ミラーを返せなくなるため、次のどちらにするか決める
  - 単体の Runtime 取得 API はライブ取得にする。`GET /v1/sessions` 一覧では Vercel を呼ばず
    CP 状態だけ返す
  - `Session.runtime` を縮小・非推奨・削除する
- 常駐 Runtime を前提にした `runtime/start`（pre-warm）、idle 待ち、手動 stop の扱いを
  廃止または再定義する
- 公開 phase `idle` は通常発生しなくなるため、互換性を考慮して扱いを決める
- `pnpm poc` の `start` / `send` / `ensure-state` なども新設計に合わせて更新する
- OpenAPI と Console の表示・操作は詳細設計で更新する

### 6.3 runtime-agent / operation / Reaper

- runtime-agent は `opencode serve` の起動・readiness・event spool・interrupt・shutdown を
  Turn 単位で担う。常駐 idle・idle 通知・heartbeat による idle 停止は不要にする
- Turn 開始・終了・停止確認を operation / outbox でどのように表現するか再設計する
- Reaper は状態遷移エンジンではなく、次を検知して reconcile / cleanup を起動する役割に縮小する
  - 孤児 Sandbox（停止・削除・unmount 未確認）
  - 停滞した operation / outbox / Turn
  - Turn timeout（25 分）の検知と interrupt の起動
  - dirty Session の recovery 確認
  - 削除の停滞

### 6.4 Reaper のスケジュール実行（Hobby プラン対応）

Vercel のネイティブな Cron / Schedules は Hobby プランでは高頻度実行できない。

- legacy Cron Jobs: Hobby は 1 日 1 回まで
- Schedules: Hobby でも 15 分間隔まで（15 分 jitter）。1 分間隔は不可
- Schedules への移行自体は `vercel.json` の `crons` → `schedules` の設定変更が中心で小さい
  （ルートは既存ハンドラが GET/POST 両対応）

Hobby で 1 分間隔の Reaper が必要な場合は、Supabase Cron（pg_cron + pg_net）をトリガーにする案を
採用候補とする。

- Supabase Cron から認証付きの `/api/cron/reaper` へ HTTPS POST
- エンドポイント側は認証確認（共有 secret 等）だけして既存 Queue に `reaper.run` を登録し、即座に応答
- Reaper は冪等なので重複・失敗は次分の実行で吸収する。既存の分単位 `jobId` で Queue の重複も排除
- secret は Supabase Vault と Vercel env に置き、平文をコードや SQL に残さない
- `pg_net` の timeout（既定 2 秒）に収まるよう、エンドポイントは Queue 登録だけにする
- 既存の Vercel の日次 cron は保険として残す
- 認証・Vault・`pg_net` の非同期応答監視の詳細は次設計で確定する

## 7. 検討したが採用しない / 保留するもの

- **`POST /v1/sessions/{id}/messages` の `startIfStopped` パラメータ追加**: 現状の API は停止中
  Runtime を自動起動する実装になっており、追加しない
- **Webhook を状態の正として同期する**: 採用しない。at-least-once・順序逆転・欠落があるため、
  状態の正はライブ取得、Webhook は reconcile トリガーに限定する
- **`opencode run` への移行**: 保留。OpenCode V2 HTTP API / durable log / 相関処理を作り直す
  必要があるため、まずは Turn ごとの `opencode serve` で実現する
- **常駐 idle Runtime / pre-warm**: 新設計では採用しない。必要になれば別途、idle 状態を
  持つことによる複雑さと引き換えに検討する
- **`SandboxLost` / `OrphanSandbox` を独立した CP 状態として持つこと**: CP 状態は
  ワークフロー状態に限定し、Sandbox 状態はライブ確認の入力とする。不一致検出は
  `Stopped → Finishing` や `Running → Finishing` などのトリガーとして扱う

## 8. 詳細設計の対象

1. **DB schema と移行**
   - `runtimes` の役割変更、`state` 系カラムの廃止、dirty フラグ、generation/fencing の保存
   - 既存データ・migration・rollback 方針
2. **Turn / operation / outbox の状態遷移**
   - Turn 開始・prompt-accepted・終端・interrupt・timeout・失敗確定・dirty 化
   - 1 Turn = 1 Sandbox の起動・停止を operation としてどう表現するか
3. **Sandbox 外部停止時の Turn / journal 復旧**
   - 生存 agent がいない場合の spool / OpenCode DB からの回収、terminal 化、cursor 確定
4. **OpenCode DB の recovery 手順**
   - integrity check / WAL 復旧 / バックアップ / 失敗時の `recovery_required`
   - Vercel Drive 上での SQLite の実機検証計画
5. **Public API / OpenAPI / Console / CLI の契約変更**
   - `Session.runtime`、`idle` phase、`runtime/start` / `runtime/stop`、一覧 API
6. **runtime-agent の簡素化**
   - `opencode serve` の per-turn ライフサイクル、interrupt、shutdown の手順
7. **Timeout と Reaper**
   - 25 分 Turn timeout / 30 分 Sandbox timeout の検知、Webhook `expiring` の利用有無
   - Reaper の役割縮小と Supabase Cron トリガーの認証設計
8. **障害注入テストと受け入れ条件**
   - 下記 §9 の検証計画

## 9. 受け入れ条件 / テスト観点（案）

- Sandbox の状態判断が DB のミラーではなく、ライブ取得または鮮度確認に基づくこと
- 前の Sandbox の停止と Drive unmount が確認される前に次の Sandbox を起動しないこと
- Turn の正常終了・失敗・abort のいずれでも Sandbox が停止され、次 Turn で新しい Sandbox が
  起動されること
- 25 分の Turn timeout で interrupt が送られ、30 分の Sandbox timeout 前に停止処理が完了すること
  （テストでは短縮した閾値で検証する）
- 30 分の Sandbox timeout / 外部停止の失敗系で、Turn が失敗確定し、dirty として次 Turn の
  DB check / recovery に進むこと
- Provider のタイムアウト・エラー時に「停止した」と誤判定して二重起動しないこと
- Webhook の重複・順序逆転・未知 Sandbox・署名不正を安全に扱えること
- 孤児 Sandbox、dirty Session、停滞 operation を Reaper が回収できること
- 旧設計の `idle` / `ready` / `heartbeat` 依存の状態遷移が残っていないこと

## 10. 参考

- [Vercel Sandbox Lifecycle Webhooks](https://vercel.com/docs/sandbox/concepts/lifecycle-webhooks)
- [Vercel Webhooks API Reference](https://vercel.com/docs/webhooks/webhooks-api)
- [Vercel Cron Jobs Usage and Pricing](https://vercel.com/docs/schedules/cron-jobs/usage-and-pricing)
- [Migrating from Cron Jobs to Vercel Schedules](https://vercel.com/docs/schedules/migrate-from-cron-jobs)
- [Supabase Cron](https://supabase.com/docs/guides/cron)
- [pg_net: Async Networking](https://supabase.com/docs/guides/database/extensions/pg_net)
