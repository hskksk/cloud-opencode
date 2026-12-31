# Sandbox・OpenCode・Git 仕様

[システム仕様](../design-doc.md) · [ライフサイクル](lifecycle.md)

## Sandbox と Runtime の対応

Session に固定名の永続 Sandbox を割り当てる。Turn を受理するたび Runtime generation を予約し、Vercel の新しい Sandbox Session ID と関連付ける。名前と Sandbox Session ID は別の識別子である。Agent と OpenCode プロセスは実行セッションごとに起動する。

| 操作 | 条件と結果 |
| --- | --- |
| 作成 | 利用できる Sandbox がなければ、所有タグ、Drive マウント、固定イメージ、ネットワーク設定を指定して作成する |
| 再開 | 停止中の Sandbox について、所有と前の Drive 解放を確認する。再開前に現在の Turn に対応する timeout、タグ、ネットワーク設定を反映する |
| 停止 | Agent の終了処理と永続化の証跡を得た後に停止する。ライブ状態で停止と Drive の解放を確認する |
| 再作成 | Snapshot が使えない場合などは、旧リソースの安全な回収を確認して固定名で作り直す。Drive 上の Workspace と会話は引き続き使う |
| 削除 | Session 削除、回収または停止後の保持期限により削除し、Snapshot の不在まで確認する |

永続 Sandbox には Snapshot の有効期限 7 日、最新 1 件の保持を設定する。停止後の Sandbox を削除する Reaper の既定値は 8 日。Snapshot と Drive は別のリソースであり、保持期限による Sandbox 削除では Drive を保持する。

## 次の Turn での作成・再開判定

予約した Runtime と Drive を照合したうえで、次の順序で判定する。Vercel の状態取得には再開を伴わない操作を用いる。

| 観測結果 | 次の操作 |
| --- | --- |
| Drive が解放済みで、固定名の Sandbox が存在しない | 前回の Sandbox が記録されている場合は、その Sandbox と関連 Snapshot の削除を確認してから作成する |
| Sandbox の識別が前回の記録と一致し、停止済み。前回の Runtime に再作成・削除要求がなく、有効な `created` Snapshot の作成元が前回の Sandbox Session ID と一致する | 前回の Sandbox Session ID を記録した上で再開する。期限付き Snapshot は期限内であることも確認する |
| 所有確認済みの Sandbox が `stopped` / `failed` / `aborted` で、再開条件を満たさない | 削除を要求し、不在を確認した後に固定名で作る |
| Sandbox の所有や前回の実行 ID が一致しない | `runtime_start_failed` として終了処理に進める |
| Sandbox がまだ終了状態にない、または Drive の解放を証明できない | 待機して再観測する |

作成・再開を呼ぶ前に `create_requested_at` を記録する。再開時は `resume_from_sandbox_session_id` も記録する。応答を失った場合はこれらの記録を保持し、次の配送で観測する。前回の停止済みセッションが見えていても、再開未実行の証明にはならない。Provider が明示的に再開を拒否した場合に限り、予約が引き続き一致することを確認して要求の記録を解除できる。Snapshot 不在による拒否なら前世代に再作成が必要と記録する。

作成または再開後に、実行中の Sandbox Session ID、所有タグ、リージョン、`/vol` の read-write マウント、実際の expiry を照合する。再開でタグ更新が必要な場合は、実行 ID の確認後に更新する。Drive のライブ接続先が同じ Sandbox 名と Sandbox Session ID を指すことを確認し、bootstrap の意図を登録してから Agent を起動する。Agent の status で Turn ID、generation、readiness、OpenCode の固定版、回収状態の一致を確認する。

prompt 送信の直前に `queued → dispatching` を確定し、開始カーソルを記録する。送信結果が不明になった場合は `reconciling` に進めて callback を待ち、同じ Turn の prompt を送り直さない。照合期限は Turn の期限と dispatch 開始からの `PROMPT_RECONCILE_TIMEOUT_MS` の早い方。期限まで確定できなければ終了処理に進む。

## Drive と Workspace

Agent は `/vol` 配下に Workspace と OpenCode の永続データを置く。Workspace の既定位置は `/vol/workspace`。clone 元が設定されていれば最初の実行で clone し、後続 Turn は同じ Workspace を使う。

Drive の read-write マウントは同時に一つ。再開・再作成・削除は、Session と Runtime の識別子、generation、ライブ接続先を照合して行う。未確認の停止結果や古い callback を根拠に、次の世代へ Drive を渡さない。

## OpenCode の実行と期限

Runtime Agent は予約された Turn、実行期限、世代付き認証情報を受け取る。送信する prompt は対応する OpenCode Session とユーザーメッセージ ID に結び付ける。応答を失った場合は、保存済みの相関情報とイベントを照合する。

既定は Turn 25 分、Sandbox 30 分。Turn 期限の起点は Turn 受付時刻で、起動と待機もこの予算に含まれる。Agent は期限に到達した Turn を中断する。

```text
reserve    = sandboxTimeout - turnTimeout
deadlineAt = min(turnCreatedAt + turnTimeout, sandboxExpiresAt - reserve, previousDeadlineAt)
stopBy     = min(deadlineAt + reserve, sandboxExpiresAt)
```

未観測の expiry と未設定の前回期限は最小値の候補から除く。Sandbox が起動したら観測した expiry で期限を再計算する。期限の短縮はできるが、既に保存した期限は延長しない。DB が dirty の場合は SQLite と durable cursor の整合を検査し、Control Plane が回収証跡を受理してから prompt に進む。

## GitHub と認証情報

作成時に指定する GitHub URL は owner ごとのリポジトリ許可リストで検証する。Control Plane は Sandbox の egress 設定で、許可済みの GitHub と OpenCode の通信を構成する。broker を使う場合、Sandbox 側に渡すのはプレースホルダーで、実トークンは Control Plane と egress 側で扱う。ブラウザと公開 API 応答に broker の秘密値を含めない。

関連実装は [Runtime Provider](../../packages/runtime-provider/src)、[bootstrap 設定](../../apps/control-plane/src/services/runtime-bootstrap.ts)、[Agent の Drive パス](../../apps/runtime-agent/src/paths.ts) を参照する。
