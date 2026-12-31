# Turn ごとに Sandbox を使い切るための基本設計・詳細設計

> **設計履歴**。この文書は検討・実装当時の記録です。現在の動作と設定は [システム仕様](../design-doc.md) を参照してください。

[要件と判断の背景](turn-scoped-sandbox.md) ｜ [実装手順・移行・受け入れ試験](turn-scoped-sandbox-plan.md)

**提案。調査基準は `main` の `e7522fc`。** この文書で提案する API、列、操作は未実装。
現行仕様は [設計書](../design-doc.md) と [OpenAPI](../openapi.yaml) を参照する。
ここでいう Session は CP の ManagedSession、Sandbox session は Vercel の一回の実行を指す。

| 読みたい内容 | 参照先 |
| --- | --- |
| 1 Turn の流れと送信可否 | [基本設計](#1-基本設計) |
| DB の責務と二重起動の防止 | [永続化と排他](#2-永続化と排他)・[起動と prompt 送信](#3-起動と-prompt-送信) |
| どの時点で完了を返すか | [終了処理と journal](#4-終了処理と-journal) |
| 突然死とタイムアウト | [旧 Turn の回収](#5-drivesqlite-と旧-turn-の回収)・[期限と監視](#6-期限監視削除) |
| 利用者に見える変更 | [公開契約](#7-公開契約と利用側) |

## 1. 基本設計

1 回のメッセージ送信に対し、CP は 1 個の Turn を受理し、専用の Sandbox を最大 1 回作る。
実行前のキャンセルでは 0 回でよい。次の Turn に渡すのは Drive、Workspace、OpenCode Session ID、
確認済みの durable cursor。プロセス、endpoint、runtime token は引き継がない。

**例**　同じ Session で A、B と送る。A の最後のテキストが画面に届いても、Drive がまだ A に
接続中なら phase は `stopping`。B は `409 RUNTIME_STOPPING` となり、Turn を作らない。
A の停止と切断を確認し、`turn.completed` を commit した後に B を受理する。
B は新しい generation と Sandbox session で同じ `/vol/workspace` を開く。
A の SSE が切れていてもこの順序は変わらない。

### 現行コードからの変更点

| 入口・確認箇所 | 現在の動き | 変更後の責務 |
| --- | --- | --- |
| [Turn 受理](../../packages/db/src/turn.ts)・[dispatch](../../apps/control-plane/src/t09/turn-dispatch.ts) | current Runtime を引き継ぎ、なければ作る | 受理時は未割当。dispatch が Turn 専用の世代を一度だけ予約 |
| [Provider](../../packages/runtime-provider/src/core.ts)・[名前解決](../../apps/control-plane/src/services/runtime-bootstrap.ts) | 同名の稼働個体を返すか、停止済みなら消して再作成できる | 世代固有の名前を使う。作成と既存個体の照合を分離 |
| [agent](../../apps/runtime-agent/src/services/runtime-agent.ts) | serve 起動後に旧 Turn を復元し、terminal ACK 後に次の入力を待てる | 起動前に単独で DB 検査。旧 Turn は回収のみ。1 回の prompt 後に shutdown |
| [journal](../../packages/db/src/journal.ts)・[reconciliation](../../packages/db/src/reconciliation.ts) | 最終 batch や補正処理から terminal、cursor、active 解放まで進める。busy を ready に戻す | 実行結果を一旦保存し、停止確認後に同じ関数で公開結果を確定 |
| [履歴](../../apps/control-plane/src/services/history-service.ts) | `ensureRuntimeForHistoryRead` が GET でも起動する | 実行中は既存 agent、停止中は期限付きの読み取り用コピーを使う（§7） |
| [phase](../../packages/domain/src/session.ts)・[quota](../../apps/control-plane/src/services/quota.ts)・[Reaper](../../apps/control-plane/src/t10/reaper.ts) | state、heartbeat、idle に依存 | CP の予約、終了処理、期限で判断。実在確認は Provider に委譲 |

### 1 Turn の順序

```mermaid
sequenceDiagram
    participant U as Client
    participant C as CP + DB
    participant W as Queue worker
    participant V as Sandbox + Drive
    participant A as runtime-agent
    U->>C: POST messages
    C-->>U: 202 または SSE (turn.accepted)
    C->>W: turn.dispatch
    W->>V: 前世代と Drive を照合
    W->>C: 新世代を予約し作成権を取得
    W->>V: create (persistent false)
    W->>C: Sandbox session ID を固定
    W->>A: bootstrap、DB 検査、serve、必要なら旧 Turn 回収
    W->>A: prompt (同一 message ID)
    A->>C: prompt-accepted
    A->>C: events:batch (最終 batch に cursor)
    C-->>A: 永続化した agentSeq を ACK
    C->>W: turn.finish
    W->>A: prepare、drain、finalize
    A-->>W: flush 結果
    W->>V: stop、停止と unmount を再取得
    W->>C: terminal、cursor、予約解放を一括 commit
    C-->>U: turn.completed / failed / aborted
```

図の CP → worker は transaction 内の operation + outbox 登録と commit 後の publish を略記した。
履歴・SSE の購読や Queue の接続時間は実行時間を決めない。1 回の Function で 25 分待たない。

### CP の状態と送信可否

`deriveSessionPhase` は次の表を上から評価する。DB に phase 列は作らない。Session の一覧と詳細、
送信の判定で同じ条件を使い、更新時はロック下で再評価する。認証、owner 確認、同じ
Idempotency-Key と同じ入力の再取得は新規送信判定より先に行う。

| 条件 | CP / phase | 新規 POST messages |
| --- | --- | --- |
| `deleting_at` あり | Deleting / `deleting` | 409 SESSION_DELETING |
| Volume 消失・error・deleted | Error / `error` | 410 VOLUME_EXPIRED |
| cleanup 保留エラー、`recovery_required`、許可外の未完了照合 | Error / `error` | 409 SESSION_RECOVERY_REQUIRED |
| 終了処理中。Turn なしの orphan も含む | Finishing / `stopping` | 409 RUNTIME_STOPPING |
| Volume provisioning | Provisioning / `provisioning` | 409 SESSION_BUSY。ready 後に再送 |
| active Turn が pending | Starting / `starting` | 409 SESSION_BUSY |
| active Turn が running / aborting | Running / `busy` | 409 SESSION_BUSY |
| Volume ready、active なし、予約なし、終了処理なし | Stopped / `stopped` | 受理。dirty なら prompt 前に回収 |
| その他の矛盾 | Error / `error` | 409 SESSION_RECOVERY_REQUIRED。調査対象 |

新規受理を provisioning 中にも許していた経路は閉じる。Stopped は最後の確認が済んだという CP の判断であり、
外部変更を排除できない。次の作成直前にも再取得する。誤って別の mount を見つけたら作成を止める。

## 2. 永続化と排他

### 追加・変更する列

スキーマは `control`。下表で指定のない新規列は nullable、時刻は `timestamptz`。
列名は SQL、コード側は [schema.ts](../../packages/db/src/schema.ts) に合わせて camelCase にする。

| 表 | 列・制約 | 用途 |
| --- | --- | --- |
| `managed_sessions` | `next_generation integer NOT NULL DEFAULT 1 CHECK (> 0)` | 切替時に過去最大 + 1 に補正。予約ごとに加算、履歴 GC 後も戻さない |
| 同上 | `cleanup_step text` = NULL / `drain` / `shutdown` / `stop` / `verify` / `blocked`、`cleanup_since`、`cleanup_error text` | CP の次の作業。blocked は自動継続できない理由コードを必須にする。対象は current、active は任意 |
| 同上 | `db_dirty boolean NOT NULL DEFAULT false`、`recover_turn_id text` | SQLite 要検査と旧 Turn の照合要求を区別。後者ありなら dirty 必須。`(recover_turn_id,id) → turns(id,session_id)` を RESTRICT |
| 同上 | `next_probe_at` | Reaper が次に確認する CP 時刻。到来順の部分 index `(next_probe_at,id) WHERE next_probe_at IS NOT NULL` |
| `volumes` | `provision_operation_id text`、`provision_requested_at`、`provision_result text` = NULL / `created` / `not_created` | Drive 作成の送信権と結果。要求時刻あり・結果 NULL は未確定。Turn 作成前から存在し、lease や削除状態とは独立 |
| `turns` | `execution_mode text NOT NULL DEFAULT 'legacy'` = `legacy` / `scoped`、`deadline_at`、`create_requested_at`、`bootstrap_requested_at` | 旧データと区別。scoped は期限必須。後二者は外部要求の送信権を一度だけ消費した証跡 |
| 同上 | `finish_cause text`、`result_status text`、`result_reason text`、`result_cursor jsonb`、`interrupt_requested_at`、`flush_confirmed_at`、`stop_requested_at`、`stop_ack_at` | 終了契機、候補、外部処理の証跡。公開 status / failure_reason / ended_at は確定まで書き換えない（中断時の aborting を除く） |
| `runtimes` | 既存 id、owner、session、generation、provider、sandbox_name、sandbox_session_id、opencode_version、作成・終了時刻 | 対応履歴。名前と session ID は一度固定したら差し替えない。終了時刻は監査専用 |
| `operations` | `dedupe_key text`。`UNIQUE(owner_id,dedupe_key) WHERE dedupe_key IS NOT NULL AND state IN ('queued','running')` | 同じ作業の同時 enqueue を防ぐ。完了後の再登録には別途業務条件を確認 |

- `finish_cause` は `execution / abort / delete / timeout / lost / startup / journal`。候補 status は
  `completed / failed / aborted` のみ、failed のときだけ reason 必須。既存 `FailureReason` と同じ CHECK を使う。
  cursor は `DurableCursorSchema` で検査する。エラー詳細には列挙したコードと ID のみを残す。
- 既存の `turns.runtime_id` から対応を引く。逆 FK を増やさない。旧 Runtime は複数 Turn に共有されているため、
  `UNIQUE(runtime_id) WHERE execution_mode='scoped' AND runtime_id IS NOT NULL` を使う。
  `runtimes(id,session_id,generation)` に UNIQUE、Turn の対応する 3 列に複合 FK を追加する。
  既存行は不整合を先に検査し、scoped では runtime ID と generation の両方が NULL または両方が非 NULL。
- `turns_one_active_per_session_idx`、`runtimes_session_generation_key`、owner 複合 FK、
  `managed_sessions.active_turn_id / current_runtime_id` を維持する。current は CP の排他予約で、
  **生存判定には使わない**。解放するまで quota に含める。旧 `runtimes_one_live_per_session_idx` は
  旧経路の停止後に置き換える。移行中の列の扱いは実装計画の M1〜M3 に従う。
- `turn_events` の `(turn_id,seq)`、`event_id`、`(turn_id,agent_seq)` の一意性を維持。
  調査で既存重複がゼロなら public terminal 3 種に限定した `UNIQUE(turn_id)` も追加する。
  未解決の recovery、公開中のイベント、参照中の履歴は GC しない。

### ロックと外部呼出しの順序

1. Worker は claim ごとに一意の lease_owner を使う。固定 `WORKER_ID` は prefix に限る。
   [withOperationLease](../../apps/control-plane/src/workers/lease.ts) で operation 行を先に取り、
   lease の期限・owner・attempts を確認する。完了と requeue も同じ条件で更新する。
2. [acquireJournalLocks](../../packages/db/src/locks.ts) の Session → Runtime（ID 昇順）→ Turn → events を守る。
   新規割当は Session lock 後、owner advisory lock 下で `current_runtime_id IS NOT NULL` の Session 数を検査。
   同じ予約の再照合では加算しない。他の Session はロックしない。API 側で Session を保持したまま
   実行中 operation の行ロックを待たない。キャンセルは業務条件で無効にする。
   例として dispatch が後から来ても `active_turn_id` 不一致なら `cancelled` で返す。
3. 短い transaction で意図を記録し commit。外部 I/O は transaction 外で期限付きにする。
   次の transaction で lease、owner、Session version、active、current、generation、対象の
   Sandbox session ID、許可された step を再検査する。CAS 0 件なら読み直し。
   version だけ変わった場合も古い観測を無条件に適用しない。DELETE 以降は回収だけ許す。
4. 重複 enqueue は `INSERT ... ON CONFLICT ... DO NOTHING RETURNING` で解決する。
   勝者だけが同じ transaction で outbox を 1 行作る。敗者は再読込し、行が既に完了していたら
   業務条件から再判定する。ここで既存 operation を `FOR UPDATE` しない。
   競合キーを持つ operation 自身の完了更新と Session ロックを逆順に取らない。
5. agent callback は既存の runtime ID 限定 RLS と `deriveRuntimeToken` で認証後、owner scope で
   current、generation、active Turn、OpenCode Session / user message ID を再照合する。
   別世代は 409、認証失敗は 401。token、endpoint、入力、イベント本文を Queue・ログへ出さない。

## 3. 起動と prompt 送信

### 予約から readiness まで

1. `acceptTurnInTransaction` が Session を lock。§1 の表に従い、現在の Runtime をコピーせず
   pending / queued の Turn、active、`turn.accepted`（seq 0）、`turn.dispatch` と outbox、
   idempotency 結果を一括確定する。初回のみ OpenCode Session ID を確保して `creating` にする。
   別の Turn でも会話 ID は同じ。user message ID は Turn ごとに一つ。
2. dispatch は直前の generation（移行時は旧固定名も）と Drive をライブ確認する。下表の解放条件を満たしたら
   §2 の CAS で generation を採番し、名前 `co-sbx-<runtimeId の rtm_ を除いた小文字 ULID>` を保存。
   Runtime 行と current、Turn の組を同時に設定する。旧名 `co-sbx-<sessionId>` を新規作成に使わない。
   quota 超過は既定の短い retry 後、未割当のまま `failed(runtime_start_failed)` とする。
3. 作成直前にもう一度接続先を検査。`create_requested_at IS NULL` かつ active、未中断、未削除、期限内の
   CAS を通った呼出しだけが `Sandbox.create` できる。`persistent:false`、既存の image、region、
   `/vol` read-write、4 tags、egress allowlist と credential brokering を維持する。
4. `ensureRunning` の「同名を消して再作成」「already_running なら即使用」の分岐を通さない。
   Provider に `createOnce(input)` と `bootstrapExisting(ref, sandboxSessionId, config)` を追加。
   create の結果かライブ取得で一致した ID を NULL から一度だけ保存し、その後に bootstrap する。
   `bootstrap_requested_at` も一度だけ CAS。応答が消えたら status の再取得に限り、agent を二重起動しない。
   同一個体の readiness が期限内に取れなければ startup 失敗として回収する。
5. `/internal/health` と `/internal/status` で同じ Turn・世代、OpenCode 2.6.7、購読、§5 の回収完了を検証。
   `runtime.starting / runtime.ready` は進捗イベントとして決定的 ID で一度だけ残す。
   ready callback だけで prompt を送らない。endpoint は接続の都度ライブ取得する。

### ライブ確認の判定表

[RuntimeStatus](../../packages/runtime-provider/src/types.ts) に `managedBy` と CP の `sessionId` を追加し、
`runtimeId / generation` と合わせて検査する。`Sandbox.get({name,resume:false})` を使い、
metadata の確認でコマンドを実行しない。停止時に `currentSession()` が取れなければ
`listSessions()` の `id` で保存済み ID を探す。Drive の `currentSessionId` は Vercel の ID。

| 観測 | 許可する処理 |
| --- | --- |
| 前世代が 404 または stopped / failed / aborted、作成未確定なし。Drive は存在し名前・region 一致、`attachedReadWrite=false` かつ `currentSessionId / currentSandboxName` とも NULL | 解放確認。configured mounts だけでは判断しない |
| 当該世代が running、4 tags・session ID・region・`/vol` の Drive が一致、Drive 側の接続先も一致 | agent 接続可。pending は待つ。停止要求の対象も同じ本人確認を行う |
| stopping / snapshotting、片側だけ切断、`VOLUME_IN_USE`、429、5xx、取得 timeout | 作成・解放せず再確認。create 前の競合は同じ予約で待機 |
| 別世代の既知の所有個体が生存 | 新規起動を保留。対象世代に限定した回収へ。別の active Turn の個体を止めない |
| 所有タグ・ID 不一致、未知の接続先 | 接続・停止・削除を禁止して blocked。正しい対応が判明するまで通知を継続 |
| Drive が 404 | 通常は Volume error。再作成しない。作成結果が未確定なら §6 に従い DELETE 中でも待機 |

create 送信後の通信断や lease 切れは特別扱いする。作成済みの可能性があるので、
同じ名前と tags で照会するだけにする。**単発の 404 で送信権を戻さない**。
明確な未作成応答なら startup 失敗。存在が判明すれば同じ個体に復帰するか、キャンセル済みなら停止する。
未送信のまま worker が落ちた場合も区別できなければ blocked とし、Provider の要求記録と接続先を照合して
未処理の要求がないと確認してから回収する。SDK 内部の retry と遅延 create を実機試験に含める。
DB の CAS 単独で外部 API の exactly-once は保証できない。

### prompt の境界

- dispatch が `queued → dispatching` と start cursor を保存してから agent へ送る。agent は
  `state.json` に意図を永続化後、V2 prompt を呼ぶ。同一 Turn の再要求には保存した結果を返し、
  別 Turn は拒否する。送信後の通信断や dispatching の再配達は `reconciling` とし、
  `min(now + PROMPT_RECONCILE_TIMEOUT_MS, deadline_at)` まで inbox、messages、spool、
  active execution を同じ user message ID で照合。別 ID や無条件の再送は禁止。
- 受理の証拠または `prompt-accepted` callback で `running / accepted`、`started_at`、
  OpenCode の `ready`、`turn.started` を一度だけ commit。競合中断なら `interrupt`、
  終了確定に向かっている場合は `drain_only`、通常は `continue`。不明のままなら
  `failed(internal_error)`、詳細コード `prompt_dispatch_unknown`、回収要求を残す。
- `/abort` は未割当かつ queued のときだけ即 `turn.aborted`。予約後は queued でも同じ近道を使わない。
  aborting にして以降の起動と prompt を抑止し、送信の可能性があれば interrupt を実行する。
  DELETE、期限到来、遅延 callback にも同じ規則を使う。

### agent 内で中断と送信開始の順序を決める

CP が `POST /internal/turns` を送った後も、agent は Session とモデルを準備している。
この間に V2 interrupt が「実行なし」を返しても、待機中の `startTurn` は残る。
そこで agent は bootstrap で指定された Turn と世代ごとに `cancelRequested` と `sendStarted` を
一度だけ false から true にできるようにする。予約前に届いた中断も同じ対象に記録し、予約時に初期化し直さない。

1. `interruptTurn`（abort / DELETE）、`prepareShutdown`、期限 timer、送信開始は
   同じ `turnStartMutex` を通す。認証と対象確認後、まず中断要求または `prepareRequested` を記録する。
   実行前なら待機をキャンセルする。通常の `ctx.mutex` も必要な場合はこの順に取り、逆順に入らない。
2. `prepareOpenCodeSessionAndCursor` と `waitForModelCatalog` はロック外で待つ。
   準備完了だけで `prompting` に進めず、準備の遅延結果で中断記録を消さない。
   送信意図を Drive に保存した後、排他区間内で対象、未送信、
   中断なし、prepare なし、phase が running、現在時刻が期限前であることを再確認する。
   全て満たせば `sendStarted=true` と `promptInFlight=true` を設定し、**途中に await を挟まず**
   `adapter.prompt` を呼ぶ。Promise はオブジェクトに包んで mutex から返し、応答はロック外で待つ。
3. 中断が先なら待機の成功・例外のどちらでも送信しない。対象と未送信を Drive に記録してから
   `promptSent:false` を中断応答に含める。CP はこれを未送信の証拠として finish へ進め、
   abort / DELETE は aborted、期限なら turn_timeout とする。prepare 単独では終了理由を変更しない。
   送信開始が先なら interrupt と inbox cancel、受理照合へ進む。中断の記録失敗や応答喪失の場合も
   未送信と断定せず照合する。既に送信した可能性がある prompt を再実行しない。

## 4. 終了処理と journal

### 操作の分担

`dedupe_key` は表の操作名と対象を連結する。dispatch は割当前に作るので generation を必須にしない。
それ以外は存在する世代を `operations.runtime_generation` に写す。worker は payload を信用せず DB の対象を読む。

| operation / 対象 | 登録する契機 | 終了条件と後続 |
| --- | --- | --- |
| `volume.provision` / Session | Session 作成 | Drive ready。削除と競合したら §6 の作成記録を残し、session.delete に照合を引き渡す |
| `turn.dispatch` / Turn | 受理 | 受理確認、照合への引き渡し、または終了要求 |
| `turn.interrupt` / Turn | abort、DELETE、timeout | V2 interrupt と必要な inbox cancel。応答だけで中断確定せず、照合か finish へ |
| `turn.reconcile` / Turn | 受理不明、欠落、稼働確認、期限 | 証拠を照合し、実行継続または終了要求。旧 Turn の再実行は禁止 |
| **`turn.finish`** / Turn | 実行結果、失敗、中断、期限 | 下記 step を進める唯一の worker。停止・解放確認後に公開 terminal |
| **`sandbox.cleanup`** / Session + 対象 generation | active に属さない確認済みの孤児 | 本人確認、停止、unmount、削除確認。Turn の journal を作らない |
| `session.delete` / Session | DELETE | 他の処理の停止を待ち、全世代の Sandbox・snapshot と Drive を削除確認 |

outbox は `operation_id` ごとに 1 行、初回の Queue key も operation ID。publish 失敗は未送信行を再走査する。
通常 retry は `requeueOperation` と `WorkerRetryError`、`available_at` 以降の再配達で処理する。
既に publish 済みで配達が消えた場合は、Reaper が期限超過の queued 行を再読し、
再通知専用の key `operationId:attempts:分バケット` で同じ operation ID を送る。claim が二重実行を防ぐ。
既定の 5 分の停滞判定では清掃予算を使い切る。scoped では `available_at` から 60 秒で再通知対象にし、
発行済み行の `published_at` を消さず、未送信行の通常 publish と区別する。
lease 失効時は `recoverExpiredLeases(mode='requeue')` を使う。失効した worker の完了を拒否する。

**待機と失敗を分ける。** step の進行や正常な unmount 待ちは失敗回数に数えない。
短い処理で次まで進めなければ、同じ operation を queued に戻し `available_at` を設定する。
claim ごとに増える `attempts` は fencing 用に保持し、別の `operations.failure_count integer NOT NULL DEFAULT 0` を
追加する。scoped の失敗だけを加算して `max_attempts`（既定 5）と比較し、待機の上限は §6 の絶対時刻で判定する。
worker の列権限、失効回収 SQL も揃える。Queue の `maxDeliveries=20` に達しても DB の due 行は再通知対象。
cleanup の失敗上限では `needs_attention` と `blocked` を同時に記録して予約を保持する。
dispatch・interrupt・reconcile の上限では失敗候補と finish を同時に登録する。
実行中の operation を自身の dedupe key で enqueue し直さない。

### 結果候補と公開 terminal を分離する

**A. 実行結果の記録**　`appendAgentBatchInTransaction` は従来の連番、重複、末尾配置、
aggregateID 検査を維持する。最終 `opencode.event` を含む batch の transaction で
`last_agent_seq / last_seq`、結果候補、`cleanup_step=drain`、`cleanup_since`、finish と outbox を保存する。
ここでは active と current を保持し、Turn.status は元の非終端のまま。ACK は commit 後に返し、
publish と Realtime wake が失敗しても同じ batch を再送できる。

- 同じ `agentSeq + eventId` と同じ内容の再送には保存済み ACK を返す。重複範囲の内容不一致、
  連番飛び、execution terminal より後の新しい event は 409 と照合対象。未保存の seq を ACK しない。
  現行 ingest の ignored 時の `Math.max` と cursor 欠落時の無条件 ACK を外す。
- `terminalCursor` 欠落・overflow 時は受信失敗を返す前に `journal_sync_failed` 候補と
  `turn.reconcile` を永続化。再送待ちのまま止まらないように照合期限で finish を起こす。
  公開できないデータは quarantine（非公開の照合）に分ける。CP 発の失敗・中断も共通の
  `requestFinish(tx, target, cause, candidate)` を通す。
- agent の `terminal_acked` は CP が batch を保存した意味に限る。
  `applyTerminalAckLocked` から Session の確定 cursor 更新と回収フラグ解除を外す。
  `state.json` に候補を保持し、次回 CP の確定値と照合する。agent 内の active が NULL になっても
  予約した Turn ID 以外を実行しない。

**B. 外部処理**　各 step は入る前と返った後に §2 の条件を再検査する。再開時は保存済みの step から始める。

| step | 処理 | 次へ進める証拠 |
| --- | --- | --- |
| `drain` | 送信中なら interrupt の結果を照合。`/internal/shutdown/prepare` で新規 prompt を止める。未 ACK 分を `/internal/turns/{id}/events?afterAgentSeq=...` から回収し同じ ingest に通す。必要に応じ V2 log と照合 | 連続した ACK と terminal cursor、または未送信の確証。期限切れ・agent 消失なら不足を記録し dirty |
| `shutdown` | 残り時間内で §7 の履歴を取得。購読停止、serve 終了、DB 検査、spool 同期を `/internal/shutdown/finalize` で要求 | §5 の肯定応答を CP に commit。応答なし・強制 kill は dirty のまま stop を優先 |
| `stop` | 直前にライブ照合し、稼働中なら `stop_requested_at` を保存して対象だけ stop。既に外部停止なら原因を分類。agent が死んでいれば前二段を打ち切る | stop 呼び出し成功または停止観測。通信断時は同じ対象を再取得し、未停止なら再要求 |
| `verify` | Sandbox と Drive を再取得。停止理由を保存してから対象名を delete、`confirmDeleted` で snapshot も確認 | §3 の解放条件と削除確認が両方成立。未確認なら待機、上限超過で blocked |
| `blocked` | 次 Turn を拒否。Reaper は一時障害の再確認、所有不一致や create 不明は運用通知 | 同じ対象の安全を再確認し、残っている最初の step へ。flush が不明なら clean にしない |

stop 前に failure / timeout が判明したら候補を更新してから削除する。停止済みか不明な間に
DB の pointer を外さない。未割当・作成権未消費の起動失敗は外部処理を省略できる。
未使用の予約を解放する際も、前世代の未解決 orphan があれば別途 cleanup の予約を保持する。

**C. 確定**　`finalizeScopedTurn(tx, evidence)` の transaction を一つにする。

```text
lease と対象を再検査 → active が同一で非終端か検査
→ 解放証拠を照合（未割当の即時終了だけ例外）
→ last_seq + 1 で public terminal を挿入、Turn の status / ended_at / reason を更新
→ 同じ Turn の全 event に ended_at + journalTtlHours（既定 24h）を設定
→ 確認済み cursor のみ CAS、dirty / recover_turn_id を設定
→ Runtime の監査終了時刻、active / current / cleanup の解放、version 加算
→ deleting_at を維持して commit → wake
```

同じ処理の再配達は既存 terminal を読み、seq を増やさない。DB commit 失敗なら verify を再実行する。
長時間の確認不能時は phase が error でも未確定の Turn を残し、監視で検知する。
SSE は public terminal まで閉じず、接続期限による再接続には既存の Last-Event-ID を使う。
既に確定した Turn の結果、公開 journal、TTL は復旧によって変更しない。

### 進行中の操作を再開するときの判断例

| 直前の commit | 再配達した worker が行うこと | 禁止する処理 |
| --- | --- | --- |
| 作成権消費前 | 前世代と Drive の再確認から始める | 照合を省いて create |
| 作成権消費済み、ID 未保存 | 同じ名前と tags で照合し本人なら ID を固定 | 別名や別世代で retry |
| dispatching、prompt 応答なし | reconcile に引き渡す | 二つ目の prompt |
| 最終 batch 保存済み、ACK 未達 | 同一 batch に保存済み ACK、finish の存在を確認 | terminal の先行公開 |
| stop 成功、DB 未反映 | 両 Provider を再取得し、理由と解放を再検査 | active の無条件解除 |
| 最終 commit 済み、Queue ACK 未達 | terminal を読み succeeded | 同一 Turn の再実行や TTL 延長 |

### 競合時の結果

上から最初に該当する規則を使う。未送信が確実な場合は cursor 不明や実行中の crash と判定しない。最終 commit 後の通知は無視する。

| 観測 | 公開結果と後処理 |
| --- | --- |
| 対象の `stopReason=timeout`、または 30 分の上限到達が確認できた | `failed(runtime_lifetime_exceeded)`。25 分の候補にも優先。flush 証拠なしなら dirty |
| stop 要求前の予期しない消失、`exited / error`、外部停止 | `failed(runtime_crashed)`。停止理由不明を timeout と推測しない。flush 不明なら dirty |
| 実行結果未記録のまま期限到来、または agent の期限 interrupt | `failed(turn_timeout)`。遅れて来た interrupted で aborted に変えない |
| prompt 受理後、回収しても公開イベント欠落、または cursor 不明 | `failed(journal_sync_failed)`。確定不能な cursor は保持せず旧値から回収 |
| 起動、clone、DB 検査失敗 | `failed(runtime_start_failed / repository_clone_failed)`。DB 復旧不能ならさらに recovery_required |
| ユーザー中断・DELETE、実行中断の証拠または未送信確認あり | `aborted`。既に観測した正常完了を遅延 abort で変更しない |
| それ以外 | 実行証拠に従い `completed` または `failed(llm_error)`。中断の成否も不明なら `failed(internal_error)` |

停止理由が取れない 404 でも、自分の stop 成功を `stop_ack_at` に記録済みで解放確認できた場合は元の候補を使う。
stop の意図だけ残り応答も根拠もない場合は `failed(runtime_crashed)` とする。agent の異常終了や DB 同期失敗は
少なくとも dirty とし、結果と cursor が揃っていても flush 未確認の成功候補は
`failed(journal_sync_failed)` に下げる。通常の完了記録後に清掃だけで 25 分を過ぎても timeout にしない。

## 5. Drive、SQLite と旧 Turn の回収

### clean の条件

[main.ts](../../apps/runtime-agent/src/main.ts) が設定する
`/vol/home/.local/share/opencode/opencode.db` を一箇所で解決する。
[process.ts](../../apps/runtime-agent/src/opencode/process.ts) の `stop(): Promise<void>` を
終了確認と強制 kill の有無が分かる型に変更する。agent が購読を止めて serve の終了を待ち、
単独で SQLite を開く。WAL のときは `PRAGMA wal_checkpoint(TRUNCATE)` の busy と未反映 frame を検査し、
`quick_check` が `ok` であることを確かめて close。spool、ack、状態ファイルと rename 先の
親ディレクトリを同期する。未処理 sender を打ち切っただけでは成功にしない。

`finalize` の応答を `{ok, turnId, runtimeGeneration, processExited, forced, dbChecked, spoolSynced, lastAgentSeq}`
にする。CP が対象一致、終了、非強制、検査と同期、最後の受理 seq（一件もなければ -1）を検証して
`flush_confirmed_at` を保存する。応答を書き終えてから agent の HTTP server を閉じる。
例外・切断・タイムアウト時に確認した扱いにしない。Drive 上で fsync 等の保証を実証するまでは
この応答だけで耐久性を保証しない。実機の合否条件は実装計画の G1 を参照。

### 次の Starting での手順

| 保存状態 | 新規受理 | prompt の条件 |
| --- | --- | --- |
| clean、未完了照合なし | 可 | 通常の ID・readiness 確認 |
| dirty、`recover_turn_id` なし | 可 | DB 検査、既存 Session と V2 log の確定位置の照合、回収 commit。flush ACK 消失だけの場合も必須 |
| dirty、`recover_turn_id` あり | 条件付きで可 | 対象が同一 Session の終了済み Turn で、未完了照合がその 1 行の pending のみ。以下の回収 commit 必須 |
| `recovery_required`、複数未解決または照合 error | 不可 | 管理者が復旧と証拠を確認するか DELETE |

1. 旧 Turn の cursor を確定できなければ、§4C で `turn_reconciliations` に
   `pending`、旧 start cursor、最後の連続 seq と理由を残す。通常の
   `hasIncompleteReconciliation` 拒否には上表の狭い例外だけを設ける。dirty 単独で
   `recovery_required` にしない。次の Turn が回収前に失敗しても旧 ID を上書きしない。
2. 新しい Sandbox 一つにだけ Drive を mount。agent の `start()` で meta と
   `.runtime-agent/session.json` を検証した後、**serve 起動前**に DB 検査する。
   初回で DB 作成歴がなく未送信と確認できた場合だけ新規 DB を許す。
   `creating` のまま初回作成が中断した場合は同じ ID で存在確認し、未作成が明確な場合だけ作成する。既存 DB 消失時は空 DB を作らない。
   dirty 時は空き容量を確認し、書き手のいない状態で DB、存在する `-wal / -shm / -journal` と
   関連メタデータを隔離バックアップ。アクセス権を制限し、不完全なコピーを復元に使わない。
3. Node 24 の `node:sqlite` を使う検査モジュールを分離する。存在を検査してから read-write で開き、
   SQLite 自身の hot journal / WAL 復旧を待つ。sidecar を手で消さない。
   `integrity_check`、必要な checkpoint、再 open 後の `quick_check` を検証する。
   lock 競合、容量不足、破損時は自動上書き禁止。退避版を別パスで検査し、
   管理者が同一 Session と確定 cursor までの連続性を確認できた場合だけ、単独 mount 下で
   ファイル一式を復元する。確認できなければ Error のまま保持する。
4. DB を閉じてから serve を起動する。**全ての dirty Session** で次の照合を行う。
   CP は bootstrap 時点の `managed_sessions.opencode_durable_cursor` を `expectedCursor` として渡す。
   agent は既存 Session の ID と場所を確認し、V2 log を `follow:false` で同期する。
   `readDurableLog` の `items` から実際の `log.synced` を取り、明示された `aggregateID / seq` を
   `observedCursor` とする。引数の `after` で補完された cursor や session.json は到達の証拠にしない。
   同じ OpenCode Session に属し、確定位置がある場合は同一 aggregate で
   `observedCursor.seq >= expectedCursor.seq` を必須とする。欠落・不一致・読取り失敗は回収失敗。
   確定位置が NULL なら比較の下限はない。未作成が明確な初回も同じ ID で Session を作成後に log を確認する。

   `recover_turn_id` がある場合だけ、さらに `recoverFromDrive` で旧 active を通常 sender から隔離する。
   CP から渡した旧 Turn の ID と generation、user message ID、start cursor、CP の最終 ACK を
   `turns/<id>/state.json`、`events.ndjson`、`ack/<id>.json`（すべて `/vol/.runtime-agent` 配下）と照合する。
   途中の欠番、別 Session、識別不能な末尾、進行中の旧 execution があれば prompt を保留する。
   V2 log を `after=startCursor` で読み、messages / inbox と照合し、残る旧 execution は interrupt して再照合する。
   volatile delta は再構成できたとみなさない。
5. 新設 `POST /internal/v1/runtimes/{runtimeId}/recovery-complete` は現世代の token、
   `sessionId, runtimeGeneration, turnId, expectedCursor, observedCursor` と
   `recoverTurnId, oldGeneration, reconciledAgentSeq, endCursor` を検証する。
   旧 Turn がないときは後半 4 項目を NULL にする。この場合も `observedCursor` は必須。
   旧 Turn を中断・再照合した場合は最後の同期結果を報告する。復旧失敗は同じパスの
   `{sessionId,runtimeGeneration,turnId,recoverTurnId,errorCode}` 分岐に送り、errorCode は
   `db_corrupt / session_mismatch / cursor_unconfirmed` に限定する。Session → 関係 Runtime の ID 順 → 関係 Turn の ID 順で lock。
   現 active、旧対象、DB の確定値と `expectedCursor` の一致を確認し、手順 4 の到達判定を CP でも行う。
   旧対象なしなら確定値をそのまま新 Turn の start cursor に使う。観測が先でも自動的に進めない。
   旧対象ありなら旧実行の終了と同じ aggregate 上の `確定位置 ≤ endCursor ≤ 観測位置` を確認し、
   reconciliation を complete にして Session と新 Turn に endCursor を設定する。
   どちらも成功時だけ同一 transaction で dirty と旧 ID を解除する。
   commit 済みの再送は更新前の CAS と分け、同じ世代・対象・確定値に限り保存済みの結果を返す。
   旧 journal に追記せず旧 token でも ingest しない。
6. CP commit の確認後にだけ agent は session.json を同期して新 prompt を許す。
   CP commit 後に応答を失ったら CP の値を再読する。証拠不足や DB 破損なら旧 cursor を維持して
   dirty を残し `recovery_required` にする。新 Turn は prompt を送らず startup 失敗として finish する。
   この新 Turn の flush 成功で旧 dirty を解除しない。例えば旧対象なしで CP が 47、復旧した DB が
   42 なら、SQLite が正常でも `cursor_unconfirmed` とする。

**例**　旧 A は agentSeq 7 まで CP 保存済み、Drive に 8 と 9、cursor は 42 のまま外部停止。
A は `turn.failed` で閉じる。B の起動中に 8、9 と旧実行の終了を確認し、同じ aggregate の
durable log が 47 まで確定した場合だけ B を 47 から始める。8、9 を B の seq に混ぜない。
agentSeq と cursor.seq は別の番号なので相互変換しない。

## 6. 期限・監視・削除

### 時間の起点と責任者

`TURN_TIMEOUT_MS=1500000`、`SANDBOX_TIMEOUT_MS=1800000`。正の安全な整数で前者が後者未満で
なければ起動時に拒否する。旧値 `3600000 / 300000`、Reaper 内の fallback、テスト用 config、
デプロイ環境の上書きも対象。期限は CP の DB 時計で決め、再試行で延長しない。

```text
reserve = SANDBOX_TIMEOUT_MS - TURN_TIMEOUT_MS
deadline_at = Turn.created_at + TURN_TIMEOUT_MS
ライブ expiresAt があれば deadline_at = min(deadline_at, expiresAt - reserve)
stopBy = min(deadline_at + reserve, ライブ expiresAt)
```

- 受理から 25 分に準備時間を含める。たとえば 12:00 受理、12:02 作成なら interrupt は 12:25、
  stop 完了目標は 12:30。実際の Sandbox 期限が 12:28 に短縮されたら 12:23 に前倒しする。
  expiresAt は永続ミラーにせず、短縮後の CP 期限だけ保存。実効上限が確認できず安全な時間を
  設定できない場合は prompt を送らず起動失敗。`extendTimeout` は使わない。
- agent は bootstrap で絶対期限を受け取り、prompt 前に再検査し、実行中は単調時計の timer で
  V2 interrupt を発行する。新設の認証済み `POST /internal/v1/runtimes/{runtimeId}/turns/{turnId}/timeout`
  を再送可能にする。CP は DB 期限を再確認し、期限前の完了候補がなければ timeout を固定。
  callback 消失時も ingest 時の期限判定と Reaper が同じ処理を呼ぶ。中断 command は Turn ID で冪等。
- CP は受理時と各進展時に `next_probe_at=min(now+60s,deadline_at,照合期限)` を設定する。
  期限到来なら prompt 未送信時は直接 finish、送信の可能性があれば同一 transaction で
  timeout 候補、aborting、interrupt と finish を登録。finish は interrupt 未完了なら同じ command を
  再要求できる。Cron の遅延を通常の時間管理に織り込まない。
- 既定の 300 秒枠は最初の 60 秒で interrupt と drain、次の 60 秒で flush、残り 180 秒を
  stop と確認に割り当てる。早期終端でも `min(cleanup_since + reserve, stopBy)` を清掃目標とする。
  短縮試験は同じ比率。遅く検知した場合は絶対時刻で残りを再計算し、任意処理を飛ばす。
  停止予算に入ったら未確認を dirty にして停止を最優先する。目標超過は警報と blocked、
  ライブ確認の再試行を続ける。外部障害時の 30 分以内の成功は保証しない。
- 一回の I/O は残りの step 予算、Function 制限、lease 残時間から余裕を引いた最小値で打ち切る。
  現状の readiness 60 秒と worker lease 60 秒を同じ呼出しに収めない。作成・bootstrap 送信・
  readiness probe を分け、probe は短い単発にする。長い create の結果不明時は §3 に戻る。

### Worker と agent の境界

| 呼出し | scoped での追加項目と応答 |
| --- | --- |
| bootstrap → agent | 既存 env に `RUNTIME_TURN_ID`、`TURN_DEADLINE_AT`（UTC の RFC 3339）、`DB_DIRTY`（0/1）を追加。dirty 時は旧対象の有無を問わず `EXPECTED_CURSOR_JSON`（確定 cursor または JSON null）を渡す。旧 Turn があれば `RECOVERY_TARGET_JSON` に旧 ID、世代、user message ID、start cursor、最終 ACK だけを渡す。serve の env へ転送しない |
| CP → `GET /internal/status` | 予約した `turnId`、`runtimeGeneration`、`opencodeReady`、`recoveryRequired` を検査する。回収前に ready を返さない |
| CP → `POST /internal/turns` | 既存 command に `deadlineAt` を追加し bootstrap 時との早い方を採用。終了時刻を延ばす要求は無視する |
| CP → `POST /internal/turns/{turnId}/interrupt` | 未送信の確定時だけ応答に `{turnId, runtimeGeneration, promptSent:false}` を追加。欠落時は受理照合を続ける |
| agent → timeout | path の runtimeId / turnId と body の `sessionId / runtimeGeneration` を検証。重複を含め commit 後 200 `{ok:true}`。早すぎる通知は 409、agent は期限を再照合 |
| agent → recovery-complete | §5 の成功・失敗を判別。200 で `{ok:true, action: "continue" または "drain_only", confirmedCursor}`。失敗または削除中は必ず drain_only |

時刻短縮を検出した CP は `deadline_at` と次の確認時刻を一緒に更新する。期限を過ぎたら
agent の timer を待たず interrupt を送る。CP への callback は長い DB transaction 内で待たない。

### Reaper とトリガー

[reaper-cron.ts](../../apps/control-plane/src/functions/reaper-cron.ts) の GET/POST は現状メソッド検査のみ。
両方で `Authorization: Bearer <CRON_SECRET>` を必須にし、長さを検査して定時間比較する。
未設定は 503、認証失敗は 401、他メソッドは 405、Queue 失敗は 503。成功は既存の
`reaper_<floor(epochMs/60000)>` を使い `reaper.run` を send して 202。ハンドラで DB 走査しない。

1. 本番では Supabase Cron で毎分 `* * * * *`。Vault に CP の固定 HTTPS URL と secret を分けて置き、
   Vercel に同じ `CRON_SECRET` を設定する。専用ジョブの実行ロールだけが必要値を読めるようにする。
   migration に本番 URL や secret、外向きジョブを入れない。管理者用 runbook で
   `cron.schedule` に秘密を含まない関数呼出しのみ登録。関数は固定された宛先を検証し、
   Vault から実行時に読み、`net.http_post` で `/api/cron/reaper` へ送る。本文は `{}`、timeout は 2 秒。
   public / anon / authenticated に関数の実行や Vault、送信キューの参照権限を付けない。
2. 非同期の request ID と起動時刻のみ記録。次回に `net._http_response` の status、timed_out、
   error の有無を照合する。`cron.job_run_details` の成功だけでは HTTP 成功にならない。
   2 回連続失敗、応答なし 2 分、worker 成功記録なし 3 分で通知。ログに header・本文は出さない。
   ローテーションは短時間だけ旧値も検証可能にして Vault 更新、202 と消費を確認し旧値を失効。
   [vercel.json](../../apps/control-plane/vercel.json) の日次 cron は保険として維持する。
3. Reaper は期限順に上限 50 件ずつ抽出し、owner scope で再読して操作を登録する。
   due な active は reconcile、停滞 cleanup は finish または sandbox.cleanup、削除は session.delete。
   終了処理中は次回確認を `min(now+60s,次の step 期限)` に更新し、過ぎた期限は再選択し続けない。
   dirty 単独では起動せず、回収行の欠落や長期滞留を通知する。既存の outbox、lease、TTL、tombstone 回収も維持。
4. `Sandbox.list` を `managedBy=cloud-opencode` でページ走査し、DB 対応・全 tags・Drive と再照合する。
   タグだけで owner を決めない。active なしで対応が確定した孤児は Session lock 下で current を予約し
   Finishing にする。新 Turn が既に pending なら予約前に保留し、旧個体だけを清掃後 dispatch に戻す。
   既に別の current があれば上書きせず blocked として調査。未知の個体は通知のみ。
   1 実行の上限を超えるときはページ位置を保存して次回へ回す。list の失敗は不在の証明にならない。
5. 横断 SELECT は [既存の RLS](../../supabase/migrations/20261219000200_reaper_worker_rls_policies.sql)
   を追加 migration で置換。owner 未設定、worker、時刻 GUC、期限条件を要求し、Session の
   `next_probe_at` と削除期限から候補を得る。Turn 本文・履歴を横断取得しない。
   孤児の逆引きは runtime ID 限定の検索で owner を得てから scoped transaction に戻す。
   policy 間の循環参照、全件許可、service role への切替を避ける。

**Webhook は初回リリースでは無効。** 将来有効化する場合のみ raw body と専用 secret で
`x-vercel-signature`（HMAC-SHA1）を検証し、署名不正は 401。started / stopped は
`(type,payload.session.id)`、expiring はさらに `expiresAt` で重複排除する。
旧世代・未知は変更なしで 2xx。有効な通知は重複記録と reconcile の outbox を同一 transaction で登録して
30 秒以内に 2xx。逆順、欠落、起動失敗でイベントなしでも Provider の再取得だけで判断する。

### Drive 作成と DELETE の競合

[VolumeProvisionHandler](../../apps/control-plane/src/workers/handlers/volume-provision.ts) が
`volumes.create` を呼ぶ時点で Turn はまだない。作成の証跡を Volume 行に持ち、
`volume.provision` と `session.delete` で次の判定を共有する。

1. 有効な lease の下で Session → Volume の順にロック。削除開始前かつ未要求のときだけ
   `provider_ref` に決定済みの Drive 名を固定し、region・容量とともに `provision_operation_id`、
   `provision_requested_at`、結果 NULL を一括 commit する。CAS に勝った呼出しだけがロック外で
   create を一度送る。DELETE が先なら送信権を渡さない。
2. 要求済みで結果 NULL なら、再配達時は create を送らず、固定名で `VolumeProvider.describe` する。
   lease 失効、queued への復帰、キャンセル、試行上限、時間経過、**404 の反復でも未確定のまま**。
   DELETE 中は delete worker が同じ照合を継続する。旧 worker の遅延応答では DB を更新しない。
3. 現在の lease と保存した要求 ID、Session、Volume、未確定条件を再検査して結果を一度だけ確定する。
   固定名・region・指定容量の一致を作成成功応答または Drive のライブ取得で確認できたら
   `created`。`not_created` は当該要求が未作成で確定し、遅れて実行されない証拠があるときだけ
   （送信前の確定失敗、Provider の明示的拒否または要求記録による確認）。通信断や一般的な例外だけでは不可。
   判別できないまま試行上限に達した場合は `needs_attention` とし、Reaper が再照合と通知を続ける。
4. `created` で削除中なら ready に戻さず、unmount 確認、Drive delete、削除後の再取得で 404 を
   確認してから deleted にする。未要求または `not_created` でも固定名の不在を確認する。
   未確定なら deleted と tombstone GC の両方を禁止する。旧形式の行は M2 で照合してから切り替える。

### DELETE

任意の phase で `deleting_at` と `session.delete` を一括記録。再 DELETE は同じ削除に合流。
新規入力・変更・bootstrap を止め、現世代の中断、drain、回収用 callback は維持する。
delete worker は active があれば §3 の中断を呼び、既存の finish に合流する。未割当 queued は
即時終了、起動中は作成結果を確認して finish を登録し、active 解放まで Drive を消さない。復旧不能でも prompt や DB 修復を要求しない。
provision / create の未確定要求があれば解決まで待つ。過去と current の全対象名を重複なく走査し、
所有確認、停止、Sandbox と snapshot の削除・不在確認、Drive の unmount 確認、Drive delete、再取得 404 の順。
旧固定名は複数世代で共有されるので、最後の対応と照合して一度だけ処理する。
外部確認後に Volume を deleted にする。未確認、未完了操作、参照が残る間は GC しない。
既定 30 日経過後に recovery を含む pointer を先に NULL にし、outbox → operations →
照合・events → turns → runtimes → volumes → Session の順に消す。履歴コピーは削除要求時に消す。

## 7. 公開契約と利用側

**移行案は v1 の破壊的変更を一度に切り替える。** 先に旧新両方を読める Console / CLI を配布し、
外部利用者には更新期限を告知する。旧 DTO を保存した idempotency replay も移行対象とする。

| 入口（Session 配下） | 切替後の契約 |
| --- | --- |
| Session の作成・一覧・詳細・更新・削除 | `Session.runtime` と `idle` を削除。`phase / activeTurnId` を使う。一覧・詳細で Provider を呼ばない |
| `GET /runtime`、`POST /runtime/start`、`/runtime/stop`、`/runtime/ensure-state` | 移行期間は認証・owner 確認後に 410 `RUNTIME_API_RETIRED`、副作用なし。互換期間後に route と OpenAPI から除去 |
| `POST /messages` | JSON 202 または SSE 200 を維持。`startIfStopped` なし。受理後の失敗は Turn と SSE で通知 |
| `POST /abort` | 既存 202、対象なしは 409 `NO_ACTIVE_TURN`。finish 中の再要求は現在の Turn を返し作業を増やさない |
| `GET /turns`、個別 Turn、events | 既存 status、failureReason、seq、再接続、410 `JOURNAL_EXPIRED` を維持 |
| `GET /messages` | 下記の取得方法。ページ順と署名付き cursor を維持。完全な履歴を取得できない場合は 503 `HISTORY_UNAVAILABLE` |

### 停止中の履歴をどう読むか

固定版 `@vercel/drives@1.2.9` の公開 `Drive` 型には SQLite から会話を読める API がない。
GET ごとに Sandbox を作ると Turn 以外の実行が必要になる。そこで **読み取り用コピーを最長 24 時間** 保持する案とする。
OpenCode DB が正であり、journal の delta をつなぎ直して履歴として返さない。
これは [現行の履歴取得](lifecycle.md) からの変更で、短期でも本文の保存先が増える。
無期限の停止中閲覧が必要な場合はこの案を採用する前に保持要件の再決定が必要。

- 新設 `control.message_cache` は `(session_id, generation, message_id)` 主キー、
  `owner_id, created_ms bigint, body jsonb, expires_at` と Session の owner 複合 FK を持つ。
  Session に `history_generation integer`、`history_expires_at` を追加。完全な空結果も pointer で識別する。
  owner RLS を FORCE、app は owner 内 SELECT と削除、worker は owner 内の書込み・読取り・削除、
  横断 GC は期限切れに限定。dispatcher と一般公開 role には権限を与えない。
- dispatch で prompt 送信前に旧 pointer を無効化。終了時、serve 停止前に既存の
  `/internal/sessions/{opencodeSessionId}/messages` から全ページを順に取り `MessageSchema` で検証して
  世代別に格納。1 ページ 200 件、最大 100 ページ。期限は取得開始から最長 24 時間で全ページ共通。
  取得の制限時間は `min(10秒, shutdown 残時間の 1/4)` とし、flush の時間を残す。
  重複 ID、cursor 循環、最終ページ未達、旧世代、削除中なら公開しない。
  完全な取得のみ同一世代の CAS で pointer を切り替える。失敗は通知し、停止を妨げない。
  各書込み前に削除・世代を再検査。未公開行にも TTL を付け、読取時の期限判定と物理 GC を併用する。
- まだ会話が作られていないと確認できれば 200 空配列。実行中はライブ照合した既存 agent で読む。
  それ以外は有効な pointer のみを owner 内で読み、`(time.created,id)` 順でページングする。
  期限切れ、旧 Session の初回、クラッシュでコピー欠落時は 503。既存の履歴は Drive に残り、
  次の通常 Turn で再取得できる。GET から起動や自動送信をしない。
- Console は履歴取得失敗と送信可否を分け、空会話と誤表示しない。Turn 一覧と SSE 再接続を使えるようにする。
  新規送信は下表に従う。中断は starting / busy、削除は deleting を除き可能。停止処理中はその旨を表示。
  start / stop ボタン、relay 許可ルート、mock も更新する。
- `pnpm poc start` は Session 作成または確認と Volume 準備待ちまで。`send` だけが実行を開始する。
  `ensure-state` は GET Session と active Turn による読み取り専用の確認に変更し、表示は CP の phase に限る。
  `db check / runtimes`、削除スクリプト、ローカル E2E の直書き SQL も監査履歴に合わせる。

### Console 先行配布中の新規送信

S18a で定義した二つの strict schema で、取得した Session ごとに形式を判別する。
履歴 GET、Turn 終了、切り戻しの後は Session を再取得して判定し直す。
共通条件は active Turn なし、送信処理中・削除中・復旧待ちでないこと。同じキーの冪等な再送は別に扱う。

| 検証できた Session 形式 | 新規送信を許す phase |
| --- | --- |
| 旧 CP（`runtime` 必須） | `stopped` または `idle`。履歴 GET で ready になった直後と前 Turn 終了直後も送信可能 |
| scoped CP（`runtime` なし） | `stopped` のみ。`idle` を受理しない |
| どちらにも合わない | 送信を保留し再取得。形式不一致を表示する |

M3 で旧形式の利用がなくなってから旧 schema と `idle` の許可を一緒に外す。
