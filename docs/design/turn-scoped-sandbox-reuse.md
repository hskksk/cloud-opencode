# Turn-scoped Sandbox の停止保持・再利用 設計メモ

Status: 提案（方針決定用）

[Turn-scoped Sandbox 再設計](turn-scoped-sandbox.md) ｜
[基本設計・詳細設計](turn-scoped-sandbox-design.md) ｜
[実装手順・移行・受け入れ試験](turn-scoped-sandbox-plan.md)

このメモは、現在の「Turn ごとに新しい非永続 Sandbox を作成して停止する」実装を、
「Session ごとに 1 つの永続 Sandbox を保持し、Turn ごとに停止・再開する」方式へ
変更するための設計方針を整理する。実装はまだ行っていない。

## 1. 背景と問題

### 1.1 現在の実装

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
- Sandbox の削除は Session の DELETE（および異常時の cleanup）だけで行う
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
   - 停止と Drive unmount を確認して terminal を確定する
4. 次の Turn:
   - 既存の Sandbox をライブ取得し、所有確認と Drive unmount を確認する
   - 同じ Sandbox を再開し、runtime-agent / OpenCode を起動する
   - 新しい generation / runtime token で認証し、prompt を送る
5. Session DELETE:
   - 共有している Sandbox を削除し、snapshot と Drive の不在を確認する

### 2.2 名前と所有確認

- 推奨: `managed_sessions` に固定の Sandbox 名（例: `sandbox_name`）を追加し、
  最初の Turn で一度だけ確定する。以降の `runtimes` 行は同じ `sandbox_name` を共有する
- 既存の `co-sbx-<runtimeId>` 名は generation ごとに変わるため再利用できない
- 既存の legacy 固定名 `co-sbx-<sessionId>` と衝突しないよう、scoped 用の固定名は
  別形式または column で管理する
- 所有確認は `managedBy` / `sessionId` を必須とし、`runtimeId` / `generation` は
  「現在の session がどの世代か」の照合用に更新する。同じ物理 Sandbox を複数 Turn で
  使うため、tag の世代が古いことを「別所有物」と判定しないようにする
- resume 時は current session ID が前世代の `sandboxSessionId` と異なる。
  `runtimes.sandbox_session_id` は Turn（resume session）ごとに更新し、
  監査用に過去行を残す

### 2.3 Provider の扱い

`RuntimeProvider` に「同じ名前の既存 Sandbox を再開して使う」操作を明示的に追加する。
既存の `createOnce` / `bootstrapExisting` を流用するか、`resumeOrCreate` のような
新しい操作にするかを実装時に決める。

- 作成時: `persistent: true` で `Sandbox.create`
- 再開時: `Sandbox.get({ name, resume: false })` で存在確認し、
  必要なら `resume: true`（または最初の操作で自動 resume）
- 再開後:
  - 所有 tags と networkPolicy を現世代向けに更新する
  - `/vol` に Drive が read-write で mount されていることを確認する
  - timeout を今回の Turn 用に更新する
  - runtime-agent を起動し、既存の bootstrap / OpenCode DB 検査 / recovery 経路を実行する
- `snapshot_not_found` などで再開できない場合:
  - Drive に Workspace / OpenCode DB があるため、同じ名前で新規 Sandbox を作り直して
    bootstrap し直すフォールバックを検討する
  - 自動再作成するか、いったん error にして cleanup するかは要決定
- snapshot は停止のたびに作られる。`snapshotExpiration` や保持数、Session DELETE 時の
  snapshot 削除をどう扱うかを決める

### 2.4 単一 read-write mount と停止確認

従来の不変条件は維持する。

- 前の Turn の Sandbox が停止し、Drive の read-write mount が外れていることを
  ライブ確認してから、次の Turn で同じ Sandbox を resume する
- 停止・解放確認前に次の Turn の prompt や bootstrap を始めない

## 3. 既存コンポーネントへの影響

### 3.1 DB / schema

- `managed_sessions.sandbox_name`（または同等の固定名）の追加を検討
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
  - verify で delete せず、stop と Drive unmount の確認だけを行う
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
- 停止済み Sandbox を保持し続けるため、放置 Session の Sandbox / snapshot を
  いつ回収するか（明示 DELETE のみか、TTL を設けるか）を決める
- owner quota が「実行中の Runtime」なのか「保持している Sandbox」なのかを整理する
  - 停止済み Sandbox を Session ごとに保持するため、quota の数え方を変える必要があるか確認する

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
- 停止ごとに自動 snapshot が作られるため、ストレージ課金と保持期間を設定する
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
2. 固定 Sandbox 名の保存と、`runtimes` / `turns` の世代管理を分離
3. scoped dispatch を「初回 create / 2 回目以降 resume + bootstrap」に変更
4. turn-finish の verify を stop のみに変更し、Session DELETE で共有 Sandbox を 1 回削除
5. Reaper / cleanup / quota を停止保持前提に更新
6. 2 Turn 以上の再利用、resume 失敗、snapshot 不在、同時 Turn、DELETE、実機での
   stop → resume をテストする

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

## 6. 決めること

- [ ] 固定 Sandbox 名を `managed_sessions` の新列にするか、Session ID からの決定的な名前（scoped 用 prefix）にするか
- [ ] 停止ごとの自動 snapshot の保持期間（`snapshotExpiration` / keep 数）
- [ ] `snapshot_not_found` 時の扱い（同じ名前で作り直すか、error / 手動復旧にするか）
- [ ] 放置 Session の停止済み Sandbox を TTL で回収するか、明示 DELETE のみにするか
- [ ] owner concurrent Runtime quota に停止済み Sandbox を含めるか
- [ ] 所有 tag の `runtimeId` / `generation` を毎 Turn 更新するか、`sessionId` + DB の current だけで判定するか
- [ ] Turn 終了後に Sandbox を stop する場合、停止確認と snapshot 完了のどちらを待つか
