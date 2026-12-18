# イベント・SSE・内部 API 設計

[設計書トップ](../design-doc.md) ｜ [前: データモデル](data-model.md) ｜ [次: OpenCode・Runtime](runtime.md)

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
