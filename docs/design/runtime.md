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

## Drive と Workspace

Agent は `/vol` 配下に Workspace と OpenCode の永続データを置く。Workspace の既定位置は `/vol/workspace`。clone 元が設定されていれば最初の実行で clone し、後続 Turn は同じ Workspace を使う。

Drive の read-write マウントは同時に一つ。再開・再作成・削除は、Session と Runtime の識別子、generation、ライブ接続先を照合して行う。未確認の停止結果や古い callback を根拠に、次の世代へ Drive を渡さない。

## OpenCode の実行と期限

Runtime Agent は予約された Turn、実行期限、世代付き認証情報を受け取る。送信する prompt は対応する OpenCode Session とユーザーメッセージ ID に結び付ける。応答を失った場合は、保存済みの相関情報とイベントを照合する。

既定は Turn 25 分、Sandbox 30 分。Control Plane は Vercel の実際の expiry が短い場合に期限を短縮し、Agent は期限に到達した Turn を中断する。停止・解放に必要な時間は Sandbox の上限内に確保する。DB が dirty の場合は SQLite と durable cursor の整合を検査してから prompt に進む。

## GitHub と認証情報

作成時に指定する GitHub URL は owner ごとのリポジトリ許可リストで検証する。Control Plane は Sandbox の egress 設定で、許可済みの GitHub と OpenCode の通信を構成する。broker を使う場合、Sandbox 側に渡すのはプレースホルダーで、実トークンは Control Plane と egress 側で扱う。ブラウザと公開 API 応答に broker の秘密値を含めない。

関連実装は [Runtime Provider](../../packages/runtime-provider/src)、[bootstrap 設定](../../apps/control-plane/src/services/runtime-bootstrap.ts)、[Agent の Drive パス](../../apps/runtime-agent/src/paths.ts) を参照する。
