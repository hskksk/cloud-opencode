# Turn-scoped Sandbox の停止保持・再利用 設計メモ

> **設計履歴**。この文書は検討・実装当時の記録です。現在の動作と設定は [システム仕様](../design-doc.md) を参照してください。

Status: 実装済み（Vercel 実環境での受け入れ検証前）

[Turn-scoped Sandbox 再設計](turn-scoped-sandbox.md) ｜
[基本設計・詳細設計](turn-scoped-sandbox-design.md) ｜
[実装手順・移行・受け入れ試験](turn-scoped-sandbox-plan.md) ｜
[停止保持・再利用の実装計画](turn-scoped-sandbox-reuse-plan.md)

このメモは、「Turn ごとに新しい非永続 Sandbox を作成して停止する」実装を、
「Session ごとに 1 つの永続 Sandbox を保持し、Turn ごとに停止・再開する」方式へ
変更するための設計方針を整理する。

## 1. 背景と問題

### 1.1 変更前の実装

- turn-scoped では 1 Turn ごとに `runtimes` 行を作り、generation 固有の名前
  `co-sbx-<runtimeId>` で Sandbox を `persistent: false` で作成する
- Turn 終了時は `stop` を呼んで停止を確認するが、実装ではその後 delete していない
  （[設計書 §4](turn-scoped-sandbox-design.md) の verify は delete 前提になっており、実装と乖離している）
- Vercel の非永続 Sandbox は停止後に再開できず、停止状態の Sandbox は
  14 日間の inactivity 経過までプロジェクトに残る
- 次の Turn は新しい Sandbox を作成するため、停止済み Sandbox が Session と Turn の数だけ増える
- 毎 Turn、Sandbox の作成から runtime-agent / OpenCode の起動までやり直すため、起動待ちが発生する

参考: Vercel Sandbox の永続化仕様では、`persistent: false` の Sandbox は停止後に
resume できず、`persistent: true`（既定）の Sandbox は停止時に自動 snapshot を取り、
次の session で同じ名前の Sandbox を再開できる。

### 1.2 目指す方針

- **1 ManagedSession = 1 永続 Sandbox** とし、Turn 終了時は Sandbox を停止するだけにする
- 次の Turn では同じ Sandbox を再開して使う。Turn ごとに新しい Sandbox を作らない
- Sandbox の削除は Session の DELETE、異常時の cleanup、放置 Session の TTL 回収で行う
- Drive（`/vol`）と OpenCode の状態は従来どおり Turn をまたいで再利用する
- `opencode serve` と runtime-agent のプロセスは停止で消えるため、Turn ごとに再起動する

## 2. 提案するライフサイクル

### 2.1 通常の Turn サイクル

1. Session 作成時は Drive のみを作成する（Sandbox はまだ作らない）
2. 最初の Turn:
   - Sandbox が存在しなければ固定名で `persistent: true` で作成する
   - Drive を `/vol` に read-write mount し、runtime-agent / OpenCode を起動する
3. Turn 終了:
   - 従来どおり interrupt / drain / agent finalize / flush 確認を行う
   - Sandbox は **stop のみ**（delete しない）
   - `stop()` の完了、live 取得での `stopped` と Drive unmount、返却 snapshot の
     `created` と current snapshot への反映を確認して terminal を確定する
4. 次の Turn:
   - 既存の Sandbox をライブ取得し、所有確認と Drive unmount を確認する
   - 同じ Sandbox を再開し、runtime-agent / OpenCode を起動する
   - 所有 tags と networkPolicy / timeout を今回の世代向けに更新する
   - 新しい generation / runtime token で認証し、prompt を送る
   - `snapshot_not_found` の場合は同じ名前で Sandbox を作り直して bootstrap する
5. Session DELETE:
   - 共有している Sandbox を削除し、snapshot と Drive の不在を確認する

### 2.2 名前と所有確認

- 固定 Sandbox 名は **Session ID から決定的に生成する**。DB に列は追加しない
  - scoped 用 prefix を使い、例: `co-sbx-scoped-<sessionId>`
  - legacy の `co-sbx-<sessionId>` と旧 scoped の `co-sbx-<runtimeId>` とは衝突させない
  - 1 Session = 1 Sandbox なので、名前から一意に引ける
- 所有権の判定は **`managedBy` + `sessionId` tag と DB の current 世代**を正とする
  - `runtimeId` / `generation` tag は観測・Reaper 用として毎 Turn 更新する
  - `runtimeId` / `generation` tag が古いことを「別所有物」と判定しない
- resume 時は current session ID が前世代の `sandboxSessionId` と異なる。
  `runtimes.sandbox_session_id` は Turn（resume session）ごとに更新し、
  監査用に過去行を残す

### 2.3 Provider の扱い

`RuntimeProvider` に「同じ名前の既存 Sandbox を再開して使う」操作を明示的に追加する。
既存の `createOnce` / `bootstrapExisting` を流用するか、`resumeOrCreate` のような
新しい操作にするかを実装時に決める。

- 作成時: `persistent: true`、`snapshotExpiration: 7日`、
  `keepLastSnapshots: { count: 1, deleteEvicted: true }` で `Sandbox.create`
  - Vercel Sandbox は persistent の場合 stop 時に自動 snapshot を取る。
    persistent のまま snapshot 作成を無効化する API はないため、最新 1 個だけ保持して
    ストレージを増やさない
- **scoped の stop は legacy の削除経路から分ける**
  - 現行の `VercelSandboxHandle.stop()` は `persistent: true` の Sandbox を
    `delete` するため、そのまま使うと初回 Turn 終了で共有 Sandbox が消える
  - Provider に scoped 用の停止操作（例: `stopPreservingSnapshot` / `stopScoped`）を追加し、
    `Sandbox.stop()` のみを呼んで snapshot metadata を返す
  - legacy の `persistent: true` を削除する既存動作は維持し、legacy / scoped 両方の
    テストを追加する
- 再開時:
  - **resume 前に** 停止中の Sandbox へ `Sandbox.update({ timeout, networkPolicy, tags })` を適用する。
    起動済み session への update では timeout の短縮が効かないため、設定変更後の上限を
    次の session に反映してから resume する
  - `Sandbox.get({ name, resume: false })` で存在確認し、必要なら `resume: true`
    （または最初の操作で自動 resume）
  - `expiresAt` を live 取得して今回の Turn の期限計算・`deadline_at` と整合するか確認する。
    期待より長ければ `extendTimeout` に頼らず、設定時点で `timeout` を正しく反映する
- 再開後:
  - 所有 tags（`runtimeId` / `generation` を含む）と networkPolicy を現世代向けに更新・確認する
  - `/vol` に Drive が read-write で mount されていることを確認する
  - runtime-agent を起動し、既存の bootstrap / OpenCode DB 検査 / recovery 経路を実行する
- `snapshot_not_found` などで再開できない場合:
  - **同じ名前で Sandbox を作り直して bootstrap する**
  - Drive に Workspace / OpenCode DB があるため、Workspace や会話データは失われない
- 停止は `stop()` の完了、live 取得で session が `stopped` かつ Drive unmount 済み、
  snapshot が `created` で current snapshot に反映されていることを確認して terminal を確定する
  - snapshot 作成だけが失敗した場合は Turn の実行結果は完了としつつ、
    Sandbox を「次回再作成が必要」として次 Turn で作り直す

### 2.4 単一 read-write mount と停止確認

従来の不変条件は維持する。

- 前の Turn の Sandbox が停止し、Drive の read-write mount が外れていることを
  ライブ確認してから、次の Turn で同じ Sandbox を resume する
- 停止・解放確認前に次の Turn の prompt や bootstrap を始めない

### 2.5 応答喪失時の照合

外部 API の副作用後に応答だけを失った場合に備え、要求前に意図を DB に残し、
再配達・DELETE・Reaper からライブ状態で照合できるようにする。

- **resume の応答喪失**
  - resume を呼ぶ前に、今回の対象 runtime / turn と前世代の `sandbox_session_id`、
    要求時刻を永続化する（例: `turns.resume_requested_at` など）
  - 応答喪失後の再配達や DELETE では、ライブ取得した Sandbox の session history と
    Drive の `currentSessionId` / `currentSandboxName` を照合する
  - Vercel 側で新しい session が既に作成され、Drive がその session に接続済みなら、
    同じ対象の継続として新しい `sandbox_session_id` を保存して続行する
  - 所有タグが前世代のままでも、`managedBy` + `sessionId` が一致し、要求した Turn の
    resume であることを確認できれば所有違反として `needs_attention` にしない。
    tags はその後現世代へ更新する
  - 新 session の作成有無を確認できない、または別 session と区別できない場合は
    新規 resume / create を重ねず、cleanup 側でライブ照合して収束させる
- **stop の応答喪失**
  - stop 要求時刻と停止対象の `sandbox_session_id` は既存の `stop_requested_at` /
    `sandbox_session_id` で保持する
  - 再配達時に session が既に `stopped` で stop の戻り値（snapshot metadata）がなくても、
    Sandbox の current snapshot が持つ `sourceSessionId` が今回停止した
    `sandbox_session_id` と一致するかで今回の snapshot を照合する
  - 停止と Drive 解放は確認できたが、snapshot を期限までに確認できない場合は、
    Turn の結果を確定し、Sandbox を次回再作成対象として次 Turn で同じ名前から作り直す

## 3. 既存コンポーネントへの影響

### 3.1 DB / schema

- 固定 Sandbox 名は Session ID から決定的に生成するため、`managed_sessions` への列追加は不要
- `runtimes` は Turn ごとの対応履歴として維持しつつ、複数行が同じ `sandbox_name` を共有する
  - `sandbox_name` は一意制約にしない（現在も `(provider, sandbox_name)` の非一意 index）
- `turns.runtime_id / runtime_generation` の関係、`managed_sessions.current_runtime_id` は
  従来どおり世代管理に使う
- 既存の leader/fencing 条件（`runtimeId` / `generation` / `currentRuntimeId` の一致）は
  物理 Sandbox の同一性と世代の同一性を分けて扱う必要がある
  - 物理 Sandbox の同一性: `sessionId` + 固定 `sandboxName` + `managedBy` tag
  - 論理世代の同一性: `runtimeId` + `generation` + runtime token

### 3.2 dispatch / turn-finish

- `t09/scoped-dispatch.ts`:
  - 既存の固定 Sandbox が存在すれば create ではなく resume / bootstrap に進む
  - 初回のみ create の作成権 CAS を使う。既存 Sandbox の再開は世代の予約と
    所有確認の CAS で制御する
  - `createRequestedAt` / `bootstrapRequestedAt` の意味を
    「物理作成」と「今回の Turn での起動」に分けるか、再開用の claim を追加する
- `t10/handlers/turn-finish.ts`:
  - verify で delete せず、stop、Drive unmount、snapshot の利用可能確認だけを行う
  - 停止済みの Sandbox は Session の共有資源として残す
  - 起動失敗・未使用 Turn・異常終了時の扱いを「Sandbox を削除する」ではなく
    「次回再開できる状態にする / 必要なら作り直す」に変更する
- `apps/control-plane/t10/handlers/scoped-session-delete.ts`:
  - 共有 Sandbox 名を重複なく 1 回だけ削除し、snapshot と Drive の削除を確認する
  - 過去の `runtimes` 行ごとに削除を繰り返さない

### 3.3 Reaper / cleanup / quota

- `t10/scoped-reaper.ts` の orphan 検出は「DB に存在しない Sandbox」を対象にし、
  Session が所有する停止済み Sandbox を orphan として削除しない
- Session が存在しない・deleting の Sandbox だけを cleanup 対象にする
- 放置 Session の停止済み Sandbox は **`last_activity_at` から 8 日**
  （snapshot expiration 7 日 + 1 日の猶予）で Reaper が削除する
  - `snapshotExpiration` を過ぎた snapshot は削除され、Sandbox は resume 不能になるため
    その後始末として削除する
  - 設定値は `SCOPED_SANDBOX_IDLE_DELETE_MS` 等で既定 8 日を持つ
  - 実行中 Turn、cleanup 中、DELETE 中の Session は対象外
  - 削除は `deleteOrphanSnapshots: true` で行い、snapshot も含めて不在を確認する
- **TTL 削除と次の Turn の予約を排他にする**
  - Reaper が idle と判定してから Vercel の削除 API を呼ぶまでに、新しい Turn が
    同じ固定名で resume / create を始められると、Session ID と所有タグは同じままなので
    古い削除要求が新しい Turn の Sandbox に届く
  - TTL 削除は Turn 受理と同じ Session ロックの下で削除状態（`cleanup_step` 等）を先に
    記録してから operation を登録する。削除状態にある Session は新規 Turn を
    受理せず（`RUNTIME_STOPPING` 等）、Sandbox と snapshot の不在確認が終わるまで
    同名での resume / create を待たせる
  - Turn 受理が先にロックを取った場合は Reaper の TTL 削除をスキップする
  - cleanup 完了後に Session を停止状態へ戻し、次の Turn は同じ固定名で作り直せる
- owner concurrent Runtime quota は **同時に動いている Runtime 数**の制限のままとし、
  停止済み Sandbox は含めない
  - 停止済み Sandbox はユーザーに見えない内部リソースであり、`currentRuntimeId` を
    持たない Session は数えない
  - Session 総数や Sandbox 総数の上限は設けない（必要になったら別 quota として設計する）

### 3.4 runtime-agent / OpenCode

- 停止でプロセスは消えるため、Turn ごとに runtime-agent と `opencode serve` を起動し直す
- Drive 上の OpenCode DB / Session / Workspace を引き続き使う
- 再開ごとに runtime token / generation が変わるため、bootstrap と権限検証は
  毎 Turn 実行する
- rootfs は persistent snapshot で保持されるため、ツールやキャッシュは残る一方で、
  秘密情報や不要ファイルを残さない運用を確認する

### 3.5 セキュリティ / コスト

- Sandbox 内の実 credential を置かない方針は維持する（egress brokering のみ）
- persistent snapshot には rootfs の内容が残るため、agent が作ったファイルや
  一時ファイルの扱いを確認する
- 停止ごとに自動 snapshot が作られる。`snapshotExpiration: 7日`、
  `keepLastSnapshots: { count: 1, deleteEvicted: true }` で最新 1 個だけ保持する
  - 実測ではこのイメージの snapshot は約 247 MiB で、次の stop で旧 snapshot が削除された
  - Hobby の Snapshot Storage 15 GB に対して約 60 Session 分に相当する
- 再開時に networkPolicy / tags / timeout を今回の設定へ更新する

## 4. 移行

- `SANDBOX_MODE=legacy` は変更しない
- 既存の scoped Session が持つ generation 固有の非永続 Sandbox は resume できないため、
  次の Turn から新しい固定名 Sandbox を使うか、既存の stopped Sandbox を一度削除する
- PoC / 検証環境では既存テスト Session を削除してから切り替えるのが単純
- 本番相当の既存データがある場合は、固定名への移行と旧 Sandbox の掃除を migration /
  cleanup operation で行う

## 5. 実装ステップ案

1. Provider に永続 Sandbox の作成・resume・所有確認・snapshot 削除を追加し、fake / Vercel のテストを追加
   - scoped の stop が `Sandbox.stop()` のみで legacy の persistent delete を呼ばないことを両モードでテストする
2. scoped 用の決定的な固定 Sandbox 名と、`runtimes` / `turns` の世代管理を分離する
   - resume 前に timeout / networkPolicy / tags を更新し、resume 後の `expiresAt` を確認する
3. scoped dispatch を「初回 create / 2 回目以降 resume + bootstrap / `snapshot_not_found` 時は同一名で再作成」に変更する
   - resume 要求を外部呼出し前に永続化し、応答喪失時に session history と Drive の接続先で照合する
4. turn-finish の verify を stop + snapshot 確認に変更し、Session DELETE で共有 Sandbox を 1 回削除する
   - stop 応答喪失時は current snapshot の `sourceSessionId` で照合し、確認不能でも結果確定と次回再作成に進める
5. Reaper に `last_activity_at` から 8 日の停止済み Sandbox 回収を追加し、
   orphan cleanup / quota を停止保持前提に更新する
   - TTL 削除は Session ロック下で cleanup 状態を予約し、不在確認まで同名 resume / create を止める
6. 2 Turn 以上の再利用、resume 応答喪失、stop 応答喪失、snapshot 不在、TTL と Turn の競合、
   同時 Turn、DELETE、実機での stop → resume をテストする

## 5.5 実測: 停止保持と再開のレイテンシ（2026-12-28）

`vcr.vercel.com/hskksk-6496s-projects/cloud-opencode-control-plane/cloud-opencode-runtime:latest` を
`kix1` で使い、Vercel Sandbox CLI 5.4.1 で 1 つの persistent Sandbox を
`keepLastSnapshots: { count: 1, deleteEvicted: true }`、`snapshotExpiration: 7d` で
create → stop → resume → exec → stop → resume → exec → stop した結果。
時間は CLI 起動・API 待ちを含むローカル wall-clock。

| ステップ | 内容 | 時間 |
| --- | --- | --- |
| 1a | persistent Sandbox 作成（2 vCPU / 4 GB） | 4.30 s |
| 1b | 初回 stop（snapshot 作成込み） | 4.41 s |
| 2a | resume + 接続（停止後の最初の `sandbox exec ... true`） | 2.43 s |
| 2b | コマンド実行（起動済み session に対する `node -e`） | 1.84 s |
| 2c | stop（snapshot 作成込み） | 5.66 s |
| 3a | 再度 resume + 接続（`sandbox exec ... true`） | 2.76 s |
| 3b | コマンド実行（`node -e`） | 2.03 s |
| 3c | stop（snapshot 作成込み） | 5.65 s |

観測結果:

- snapshot サイズはこのイメージで毎回約 **247 MiB**。`keepLastSnapshots: { count: 1, deleteEvicted: true }`
  により、次の stop で新しい snapshot ができると古い snapshot は即座に `deleted` になった
- 2 回目・3 回目の session はそれぞれ約 5.3 s / 5.5 s で、resume とコマンド実行を含む短時間で完了した
- CLI の単純な list 呼び出しも約 0.9〜1.1 s かかるため、上記には CLI プロセス起動の固定費が含まれる
- Hobby の Snapshot Storage 15 GB に対して 247 MiB/snapshot なら、`count: 1` で最大約 60 Session 分に相当する
- 実験後の Sandbox は `sandbox remove --delete-orphan-snapshots` で削除し、snapshot も削除された

## 6. 決定事項

- 固定 Sandbox 名は Session ID からの決定的な名前とし、scoped 用 prefix
  （`co-sbx-scoped-<sessionId>`）を使う。`managed_sessions` への列追加は不要
- 所有権は `managedBy` + `sessionId` tag と DB の current 世代で判定し、
  `runtimeId` / `generation` tag は毎 Turn 更新する。tag の世代が古いことを別所有物とみなさない
- persistent Sandbox の snapshot は `snapshotExpiration: 7日`、
  `keepLastSnapshots: { count: 1, deleteEvicted: true }` で最新 1 個だけ保持する
- `snapshot_not_found` 時は同じ名前で Sandbox を作り直して bootstrap する
- 放置 Session の停止済み Sandbox は `last_activity_at` から 8 日後に Reaper が削除する
  （snapshot expiration 7 日 + 1 日の猶予、snapshot も削除）
- owner concurrent Runtime quota は同時に動いている Runtime 数だけを数え、
  停止済み Sandbox は含めない。Session 総数・Sandbox 総数の上限は設けない
- Turn 終了時は stop 完了、session の `stopped` と Drive unmount、snapshot の `created` /
  current snapshot 反映の両方を待ってから terminal を確定する
  - stop 応答喪失時は current snapshot の `sourceSessionId` で今回の停止を照合する
  - snapshot 作成だけが失敗・未確認の場合は Turn 結果は完了とし、次 Turn で同一名で作り直す
- scoped の停止は legacy の persistent Sandbox 削除経路と分け、`Sandbox.stop()` のみを呼ぶ
- resume 前に timeout / networkPolicy / tags を更新し、resume 後の `expiresAt` を確認する
- resume 要求は外部呼出し前に永続化し、応答喪失時に session history と Drive 接続先で照合する
- TTL 削除は Turn 受理と同じ Session ロックで予約し、Sandbox と snapshot の不在確認まで
  同名での resume / create を止める
