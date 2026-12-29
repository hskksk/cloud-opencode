# ライフサイクル・公開 API・障害復旧

[設計書トップ](../design-doc.md) ｜ [前: OpenCode・Runtime](runtime.md) ｜ [次: 運用・開発計画](operations.md)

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
| Sandbox 停止・喪失 | Provider describe | custom image と既存 Drive から同名 Sandbox を再構築 | Drive も初期化する |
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

Runtime 隔離はホスト保護には有効だが、model 生成 command による外部送信や外部 service の変更を防ぐものではない。自動承認を採用するため、egress allowlist、credential brokering、OpenCode policy、必要な repository・操作に限定した GitHub token、LLM 利用上限を一式として扱う。

履歴・event payload・入力には機密情報が含まれ得るため、ログには payload 全文を出さず、DB / Drive / Realtime / Log Drain の保持期間を別々に管理する。
