# ライフサイクルと公開 API

[システム仕様](../design-doc.md) · [OpenAPI](../openapi.yaml)

## Session 作成と Turn 実行

1. `POST /v1/sessions` は Session を作成し、Drive 用の `volume.provision` を登録する。Drive が使える状態になると公開 phase は `stopped` になる。
2. `POST /v1/sessions/{sessionId}/messages` は送信可否を Session の DB 状態から判定する。受理すると Turn、`turn.accepted`、`turn.dispatch` と outbox を登録する。通常は `202` と Turn を返し、SSE を要求した場合は `200` でストリームを返す。
3. worker は Runtime を予約し、ライブ状態を確認して Sandbox を作成または再開する。Runtime Agent と OpenCode を起動し、必要に応じて Drive の回収検査と最初の clone を行う。
4. prompt 受理の callback により Turn を実行中として扱う。実行結果は Journal に記録し、`turn.finish` が Agent の終了、Sandbox の停止と Drive の解放を確認する。
5. 公開終端と Session の予約解除を確定する。正常終了後は `stopped` に戻り、同じ Drive と Workspace で次の Turn を受理できる。

`poc start` は Session の作成・準備待ちを行う。新規 Session の `poc start --repository-url <URL> [--repository-ref <ref>]` は clone 元を登録する。Sandbox と clone は最初の `poc send` から始まる。旧 Runtime API にアクセスすると `410 RUNTIME_API_GONE` を返す。

## 中断と接続断

`POST /v1/sessions/{sessionId}/abort` は active Turn を対象とする。対象を固定するには body に `turnId` を指定する。予約前の queued Turn は即時に中断できる。予約済みの Turn は終了処理へ渡し、後から実際の終端状態が確定する。HTTP `202` は受付を示す。

SSE 切断や Console からの離脱では購読が終了する。Turn の実行は継続し、再接続には [イベント仕様](event-streaming.md) のカーソルを使う。PoC CLI の `send` を Ctrl-C で中断した場合は、対象 Turn を特定できれば中断 API を呼ぶ。受理結果が不明な送信の再試行には、保存した同一リクエストの冪等キーを使う。

## 読み取りと削除

Session 一覧と詳細は DB の状態から phase を返す。会話履歴は、稼働中で所有確認済みの Agent、または保存済みの完全な履歴キャッシュから取得する。履歴取得のために Sandbox を起動しない。履歴を提供できない状態では `503 HISTORY_UNAVAILABLE` を返す。

`DELETE /v1/sessions/{sessionId}` は非同期処理を受け付ける。実行中の Turn があれば終了処理と調整し、Sandbox と関連 Snapshot の不在、Drive の解放と削除を確認する。削除中の Session は `deleting` として扱い、外部リソースの削除を確認した後も保持期間中は tombstone が残る。

## 終端の確定条件

`turn.finish` は状態を `drain → shutdown → stop → verify` の順に進める。各段階を DB に記録し、再配達は記録済みの段階から再開する。停止操作や終端の commit は対象 Turn・Runtime・generation と operation lease の一致を条件とする。

| 段階 | 判定と動作 |
| --- | --- |
| `drain` | Abort、期限到達、削除、Journal 異常では、prompt が未送信と確認できず Agent に到達できる場合に interrupt を要求する。結果カーソルを短時間待つ |
| `shutdown` | Agent の finalize が成功し、正常なプロセス終了、SQLite 検査、spool 同期をすべて確認できたときだけ flush confirmed を記録する。確認が取れない場合も Provider の停止に進む |
| `stop` | 停止要求を記録してから Provider を呼ぶ。既に停止を観測できた場合は、その状態を照合して次へ進む |
| `verify` | 対象 Sandbox の停止・不在と Drive の解放をライブで確認する。Drive の名前・リージョンが一致し、`currentSessionId` と `currentSandboxName` が両方とも空で、read-write 接続もないときに解放済みとする |

作成・再開を要求していない Turn は、Sandbox が未使用であることを確認して、外部停止を省略できる。作成・再開の応答が不明な場合は対象が確定するまで照合を続ける。Drive そのものの不在や識別の不一致は要調査とする。

停止済みの固定名 Sandbox については、今回の Sandbox Session ID を作成元とする `created` Snapshot を確認する。待機の上限は「停止要求から 15 秒」「cleanup 開始に終了予算を足した時刻」「Turn 期限に終了予算を足した時刻」の最も早い時刻。今回の Snapshot が明示的に失敗した場合、または期限までに有効な Snapshot を確認できない場合は、次回の Sandbox 再作成を記録して終端確定へ進む。

公開終端の候補は最初に記録した実行結果を使う。Provider が Sandbox の寿命超過や異常終了を示したときは、それぞれ `runtime_lifetime_exceeded` または `runtime_crashed` を採用する。これらの上書き条件がなく、完了候補について flush と結果カーソルを確認できない場合は `journal_sync_failed` とする。prompt を送った可能性があり、確定カーソルを得られない場合は dirty と回収対象も記録する。

## 異常時

| 状況 | 動作 |
| --- | --- |
| 同じ Session の実行・準備が進行中 | 次の指示を拒否する。終了処理中は `RUNTIME_STOPPING` を返す |
| Queue の重複配送、外部操作の応答喪失 | 保存した要求の意図、lease、世代、ライブ状態を照合する |
| Drive の永続化・カーソルの確認が取れない | dirty を記録し、回収条件を満たすまで prompt を抑止する |
| 所有や停止・解放が確認できない | 処理を保留または blocked とし、次の Turn の開始を止める |
| 停滞した Turn・削除・保持期限超過の Sandbox | Reaper が候補を抽出し、worker 処理を再登録する |

期限の既定値、Reaper の動作と観測先は [運用仕様](operations.md) を参照する。
