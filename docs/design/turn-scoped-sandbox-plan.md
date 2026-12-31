# Turn-scoped Sandbox 実装手順・移行・受け入れ試験

> **設計履歴**。この文書は検討・実装当時の記録です。現在の動作と設定は [システム仕様](../design-doc.md) を参照してください。

[要件 T-01〜T-13](turn-scoped-sandbox.md) ｜ [基本設計・詳細設計](turn-scoped-sandbox-design.md)

この文書は後続 PR の作業指示。現時点で下の変更・実機試験は行っていない。
各節の「設計 §」は上の基本設計・詳細設計を指す。

| 担当範囲 | 手順 | その段階で確認できること |
| --- | --- | --- |
| 期限・状態・DB | S01〜S05 | 新旧データを共存させ、一回だけ作成権を取得できる |
| Provider と agent | S06〜S09 | 世代を区別して起動し、serve を停止して検査できる |
| journal・実行・削除 | S10〜S14 | 起動から停止までの正常系と異常系が fake で通る |
| 履歴・監視・利用側 | S15〜S18 | 履歴参照で起動せず、タイムアウトと未処理操作を回収できる |
| リリース | S19〜S20 | [移行手順](#移行手順と切り戻し)、[実機試験](#g1-vercel-drive-実機試験)、[受け入れ試験](#受け入れ試験の一覧)を満たす |

## 進め方

1. **S01 から番号順に、未完了の 1 節だけを実装する。** 前節までのテストが通ることが前提。
   G1 は検証環境で別に実施できる。失敗しても fake での実装は進められるが、本番切替はしない。
2. 各節の「確認」にある失敗ケースを先にテストにする。既存テストの期待値を一括置換しない。
   旧経路は M2 まで動かし、新経路を選ぶテストだけ明示的に `scoped` を指定する。
   先行する関数は直接テストし、呼び出し元の切替は指定の節で行う。
3. 変更前に `git status --short` と該当シンボルの `rg` を実行する。下記の相対パスは
   CP = `apps/control-plane`、Agent = `apps/runtime-agent`、DB = `packages/db`、
   Provider = `packages/runtime-provider`、Console = `apps/console`。各々のソースは `src/`、
   試験は `test/` 配下。新しい名前は提案。既に同等の関数があれば一本化する。
4. 各節で `pnpm typecheck` と指定の検査を実行し、差分を `git diff --check` で確認する。
   引き継ぎには「完了した S 番号、変更ファイル、実行コマンド、成功件数と skip、未検証理由、次の番号」を残す。
   DB の必要な試験が skip なら DB 検証済みとしない。commit と PR タイトルは Conventional Commits。

### 検査コマンド

リポジトリ直下、Node 24、pnpm 11.25.0、`pnpm install --frozen-lockfile` 後に実行する。
**DB 試験は表を TRUNCATE する。** [CI の db job](../../.github/workflows/ci.yml) と同じ使い捨ての
Supabase Postgres だけを用い、実データのある DB に接続しない。明示した `TEST_DATABASE_URL` を使う。
テストヘルパーは未設定時に `DATABASE_URL` にフォールバックするため、事前に後者を unset する。

| 記号 | 実行するコマンド |
| --- | --- |
| U | `pnpm exec vitest run packages/domain/test packages/contracts/test` |
| P | `pnpm exec vitest run packages/runtime-provider/test` |
| A | `pnpm --filter @cloud-opencode/runtime-agent test` |
| D | `pnpm --filter @cloud-opencode/db test` |
| C | `pnpm --filter @cloud-opencode/control-plane test` |
| Q | `supabase test db --db-url "$TEST_DATABASE_URL"` |
| L | `pnpm exec vitest run scripts/` |
| W | `pnpm exec vitest run apps/console/test` と `pnpm --filter @cloud-opencode/console test:e2e` |
| 全体 | `pnpm check`、`pnpm --filter @cloud-opencode/console build`、W、別途 DB 付きで Q → D → C |

空の試験 DB への migration 適用例。既存 DB の upgrade 試験では適用済みのファイルを再実行しない。

```bash
set -euo pipefail
unset DATABASE_URL
: "${TEST_DATABASE_URL:?使い捨ての試験 DB を指定}"
for file in supabase/migrations/*.sql; do
  psql "$TEST_DATABASE_URL" -v ON_ERROR_STOP=1 -f "$file"
done
supabase test db --db-url "$TEST_DATABASE_URL"
pnpm --filter @cloud-opencode/db test
pnpm --filter @cloud-opencode/control-plane test
```

W の前に CI と同じ `pnpm --filter @cloud-opencode/console exec playwright install --with-deps chromium`
を実行する。D と C は同じ DB の表を初期化するので順に実行する。DB なしの全体検査では
`DATABASE_URL` と `TEST_DATABASE_URL` を両方とも unset してから `pnpm check` を実行する。

### 共通の試験データ

`CP/test/helpers.ts` の `makeTestConfig`、`createFakeProviders`、`FakeQueuePublisher`、
`CP/test/t09-support.ts`、`Agent/test/support/harness.ts` を使う。
owner A に Session S と T、owner B に U、S の Drive V、旧世代 R7 と次世代 R8 を用意する。
時刻は固定し、外部呼出しを promise で止めて別 transaction を通し、その後に解放する。
sleep の長さで競合を再現しない。Provider の記録は対象名、generation、時刻、呼出し種別だけにする。

## 実装ステップ

### S01　期限と移行設定を一箇所に集める

- 対象は CP `config.ts`、`container.ts`、`test/helpers.ts`、`.env.example`。設計 §6。
- `parseTurnLimits` と `computeDeadline` を純粋関数にする。既定は 1500000 / 1800000。
  新規設定 `SANDBOX_MODE=legacy|scoped` は移行中 legacy 既定。scoped の config は手組みでも検証する。
  legacy の既存 env は切替まで受け入れ、scoped の不正値は worker 起動前に拒否する。
- 確認 C。`unit.test.ts` に未指定、同値、逆転、0、小数、短縮 25000 / 30000、
  実効期限が短い例を追加。再計算で期限が延びないこと。まだ worker の処理は変えない。

### S02　CP の状態と競合規則を純粋関数にする

- `packages/domain/src/session.ts`、`turn.ts`、`index.ts` と対応する test。設計 §1、§4。
- scoped 用の入力、`deriveScopedPhase`、`evaluateScopedSend`、`chooseTerminal` を追加する。
  dispatch_state と cleanup_step を混ぜない。未割当 queued と予約済み queued の abort を分ける。
- 確認 U。表の各行を 1 ケースにし、deleting + blocked、dirty + pending 照合、
  timeout + interrupted、正常終了記録後の abort を追加。入力型に Runtime.state を含めない。

### S03　M1 で schema を拡張する

- 新規 `supabase/migrations/<新しい時刻>_expand_turn_scoped.sql` と DB `schema.ts`。設計 §2、§4。
- 既存ファイルを書き換えず、追加列、`failure_count`、複合 FK、CHECK、部分 UNIQUE、
  due index を追加。generation は既存最大から初期化する。worker の列単位 UPDATE grant を追加。
  `volumes` の作成記録 3 列もここで追加。要求 ID と時刻は両方 NULL または両方あり、
  未要求なら結果も NULL、要求時は `provider_ref` 必須、結果は設計 §2 の値に制限する。旧行の NULL は M2 で扱う。
  旧 Runtime の列、index と旧 RLS は残す。履歴用の表・権限追加は S15。
- 確認 Q・D。`03_constraints_and_lifecycle.test.sql` に別 Session の recovery 参照拒否、
  旧 Turn 2 件が同じ Runtime を参照するデータ、scoped の重複割当拒否を追加。
  空 DB と旧データありの両方を通し、旧版が追加列を指定せず INSERT できること。

### S04　予約・送信・解放の DB 操作を分ける

- DB `runtime.ts`、`turn.ts`、`session.ts`、`locks.ts`、CP `services/quota.ts`。設計 §2〜3。
- `acceptTurnInTransaction` の scoped 分岐に S02 の判定を入れる。旧 runtime 参照と
  state を使う SQL 条件も外す。`reserveTurnRuntime(tx,target)` で current が空のときだけ
  quota、世代、対応を更新。`claimCreate / claimBootstrap` は対象が一意に一致するときだけ時刻を設定する。
  M1 中の新行は旧 state に互換用固定値 `stopped` を明示し、scoped 側で読まない。
- 確認 D・C。`integration.test.ts` と `t09.integration.test.ts` で同じ key の再送は 1 Turn、
  異なる key の競合は片方 409、S と T が quota 1 を争うと予約 1 件、
  R7 の遅延結果が R8 に影響しないこと。実 Provider は呼ばない。

### S05　operation の重複・lease 失効に耐える

- DB `operations.ts`、CP `workers/lease.ts`、`workers/operation-worker.ts`、
  `workers/handlers/types.ts`、`functions/queue-consumer.ts`、`outbox/publisher.ts`。設計 §2、§4。
- dedupe key 付き enqueue、claim ごとの一意な lease_owner、attempt 一致の完了・再投入、
  通常待機用の outcome を追加。待機で failure_count を増やさず、例外・lease 失効は加算。
  失敗上限の transaction から業務上の後処理を呼べるようにする。後処理本体は S10・S13。
- 確認 Q・D・C。`worker.integration.test.ts` で並行 enqueue、commit 後 publish 失敗、
  lease 失効と同 Worker への再配達、5 回を超える正常待機を試す。operation と outbox は 1 対 1。

### S06　Provider のライブ観測と本人確認を実装する

- Provider `types.ts`、`core.ts`、`lifecycle.ts`、`vercel-runtime-provider.ts`、
  `vercel-volume-provider.ts`、`fake.ts`。設計 §3。
- 4 tags と session ID、停止理由を返す API、Drive との照合関数を追加する。
  `resume:false` を固定し、stop / delete 直前の内部 get でも完全一致を要求する。
  旧世代より大きい generation を渡せば任意の古い個体を止められる実装を残さない。
- 確認 P。`vercel-runtime.test.ts` と fake で全 status、404、5xx、stopReason、
  snapshot 一覧失敗、接続先の片方だけ NULL、所有タグ欠落を試す。不一致時の stop / delete は 0 回。

### S07　create と bootstrap を切り離す

- Provider `core.ts`、`bootstrap.ts`、`readiness.ts`、`fake.ts`、CP `services/runtime-bootstrap.ts`。
- S06 の API で設計 §3 の `createOnce` と `bootstrapExisting` を実装する。生成した名前を
  DB から必ず受け取り、scoped で旧名 fallback を禁止。単発 probe を用意する。
  既存の image、mount、モデル制限、token と password の渡し方、egress 設定を維持する。
- 確認 P・C。create 成功直後の通信断、既存停止個体、bootstrap 後の応答喪失を再現。
  stop 済みの再作成なし。ヘルスだけ成功でも ready にしない。`runtime-bootstrap.unit.test.ts` で
  実鍵が Sandbox 環境変数に入らないこと。

### S08　agent の単一 Turn と期限を実装する

- `packages/contracts/src/internal.ts`、Agent `config.ts`、`api-schemas.ts`、`cp/client.ts`、
  `services/runtime-agent.ts`、`journal/turn-state.ts`、Provider `bootstrap.ts`。設計 §3、§6。
- scoped の bootstrap に `turnId / deadlineAt / recovery 指示` を追加する。
  `reserveTurn` は指定 ID だけを一度受ける。timer と外部 interrupt を同じ処理に集める。
  deadline 後は未送信の prompt を拒否し、実行中なら V2 interrupt と timeout callback を行う。
  scoped では idle と heartbeat timer を開始しない。
- 中断と prepare を `turnStartMutex` で記録する。準備後、同じ mutex 内で中断・prepare・期限と
  送信開始を一括判定する。`promptSent:false` を返せるのは未送信の記録が確定した場合だけ。
- 確認 U・A・P。`api-lifecycle.test.ts` と `turn-events.test.ts` に二つ目の Turn、
  同じ command の再送、期限直前の完了、期限時の二重 interrupt、CP 遮断を追加。
  `waitForModelCatalog` を Promise で止め、abort・DELETE 由来の interrupt、prepare、期限到来を
  それぞれ先に処理してから待機を解く。全ケースで `adapter.prompt` と prompt-accepted は 0 回。
  逆順では prompt の応答を保留したまま interrupt が進み、送信は 1 回だけになること。

### S09　SQLite 検査と終了応答を実装する

- Agent 新規 `opencode/database.ts`、`main.ts`、`opencode/process.ts`、`drive.ts`、
  `routes/internal.ts`、`services/runtime-agent.ts`、CP `t10/runtime-agent-client.ts`。設計 §5。
- DB パスと検査関数を共通化。`start()` の process 起動前に dirty 検査を入れる。
  `prepareShutdown` と `finalizeShutdown` を分け、後者の応答を型検査する。
  同一 finalize の再要求で二重 close しない。実行中の DB に別 CLI で接続しない。
- 確認 A・C。temporary directory の SQLite で WAL、破損、容量不足の例外、kill、
  flush ACK 喪失を試す。`process-clone.test.ts` で検査終了後だけ serve を起動し、
  既存 Workspace を再 clone しないこと。**ローカル成功で G1 を代替しない。**

### S10　最終 batch と公開 terminal を分離する

- DB `journal.ts`、`turn.ts`、`reconciliation.ts`、Agent `services/runtime-agent.ts`、
  CP `t09/internal-ingest.ts`。設計 §4A、§4C。
- scoped の `requestFinish` と `finalizeScopedTurn` を作る。候補保存時に finish を enqueue し、
  最終確定時だけ TTL、cursor、active 解放を行う。S05 の上限処理からも同じ関数を呼ぶ。
  agent の最終 ACK は候補保存の意味へ変更。旧 submit 経路は M2 まで維持する。
- 確認 D・A・C。`spool-resend.test.ts` に ACK 消失、DB 試験に最終 batch 再送、
  欠番、cursor 不一致、verify transaction rollback を入れる。A の直後は terminal 0 件で active あり、
  C の再実行後も terminal は 1 件。未保存 seq を ACK しない。

### S11　旧 Turn の非公開回収を実装する

- Agent `journal/turn-state.ts`、`journal/session-state.ts`、`services/runtime-agent.ts`、
  `cp/client.ts`、CP `t09/routes.ts`、`t09/internal-ingest.ts`、DB `reconciliation.ts`、
  `packages/contracts/src/internal.ts`、Provider `bootstrap.ts`、CP `services/runtime-bootstrap.ts`。設計 §5。
- 起動時の旧 context を通常送信から隔離する。`recovery-complete` の検証・CAS と応答を実装。
  許可される pending の例外を DB と domain の両方で確認する。
- dirty なら旧対象なしでも `expectedCursor` を渡し、agent と CP の双方で V2 log の
  `observedCursor` と照合する。`endCursor` が NULL でも検査する。
  回収不能時は理由を認証済み callback で CP に渡し、S10 の起動失敗と `recovery_required` にする。
- 確認 U・A・P・D・C。`quarantine.test.ts` で設計 §5 末尾の seq 7 → 9 を再現。
  旧対象なし、CP 47、SQLite 検査成功、同一 Session の `log.synced.seq=42` を用意する。
  prompt 0 回、dirty 維持、CP 47 のまま `recovery_required` を確認する。seq 省略時も拒否し、
  47 まで到達した場合は回収 commit 後だけ送信を許す。
  旧 token、別 aggregate、cursor 後退、二重 callback、commit 後切断、複数未解決では誤って prompt を送らない。

### S12　dispatch を接続する

- CP `t09/turn-dispatch.ts`、`t09/internal-ingest.ts`、`t09/reconcile.ts`、
  `services/runtime-bootstrap.ts`、DB `turn.ts`。設計 §3。
- S06 で事前確認 → S04 で予約 → S06 で再確認 → S04 で作成権を取得 → S07 で起動する。
  作成権消費後の retry は照合のみ。readiness と S11 の成功後だけ `/internal/turns` を呼ぶ。
  prompt-accepted では Runtime の state を更新しない。失敗時の直接 terminal 書込みを S10 に置換する。
- 確認 C。`t09.integration.test.ts` で create 前後の worker 消失、同一 dispatch 並行配送、
  response 不明から inbox で確認できる例とできない例を試す。create と prompt の回数はそれぞれ最大 1。

### S13　interrupt、finish、orphan cleanup を接続する

- CP `t10/handlers/turn-interrupt.ts`、`turn-reconcile.ts`（同階層）、
  新規 `t10/handlers/turn-finish.ts`、`t10/handlers/sandbox-cleanup.ts`、
  `t10/runtime-shutdown.ts`、`t10/turn-lifecycle.ts`、`t10/lifecycle-api.ts`、
  `t09/routes.ts`、`t10/runtime-agent-client.ts`、`container.ts`。設計 §4、§6。
- agent client の endpoint は DB 行から分離し、S06 の検証後に解決した値を引数で渡す。
  `t10/handlers/support.ts` の current への fallback で別 Turn に接続しない。
- `t10/runtime-agent-client.ts` と interrupt handler で S08 の未送信応答を検証し、対象一致なら
  V2 の実行終了を待たず finish へ進む。応答のフィールド欠落を false とみなさない。
- timeout callback、abort、失敗を S10 に集約。drain → shutdown → stop → verify ごとに
  保存済み step から再開する。`forceStopRuntime` が current を先に外す経路を通さない。
  S05 の上限で blocked にする。両 handler を登録し、未登録エラーをテストする。
- 確認 C。`t10.integration.test.ts` で各 step の直後に worker を落として再配達。
  25 秒で interrupt、30 秒未満で stop、Drive 解放待ちの再送信 409、強制終了で dirty、
  R7 の cleanup が R8 を止めないこと。確認用時計は DB の設定時刻と揃える。

### S14　DELETE と GC を全世代対応にする

- CP `services/session-delete.ts`、`t10/handlers/session-delete.ts`、`t10/reaper.ts`、
  `workers/handlers/volume-provision.ts`、DB `session.ts`、`packages/domain/src/volume.ts`。設計 §6。
- provision 前に S03 の要求記録を CAS で保存。`provisioning → deleting` を許し、作成結果の
  判定を provision、delete、GC で共有する。要求済みなら `deleting_at` による早期 return より先に
  照合の担当を決める。未確定のまま旧 operation が取り消されても delete が照合を引き継ぐ。
- DELETE は abort と finish を再利用。現在の `latestRuntimeForSession` だけを見て削除を終えない。
  旧固定名と各世代名を列挙。削除済みの不存在、作成中、snapshot 確認失敗を分ける。
  tombstone からの物理削除で recovery FK も解除する。
- 確認 U・C・D。`volume.test.ts` で作成中の削除と遅延成功による ready 復帰の拒否を確認する。
  provision 中、create 応答待ち、running、verify、blocked、dirty それぞれに
  DELETE を 2 回投げる。Drive 削除前の停止と snapshot 確認、削除後 404、
  保持期限前後の GC、古い dispatch での再作成 0 回を確認。
  `worker.integration.test.ts` で F11 の順に fake create を保留し、旧 lease の応答を捨てても
  新 worker が同じ Drive を発見・削除することを確認する。create は計 1 回、ready への逆戻りは 0 回。

### S15　履歴 GET から Sandbox 起動を取り除く

- 新規 migration、DB `schema.ts`、新規 `message-cache.ts` と `index.ts`、
  CP `services/history-service.ts`、`t09/history-reader.ts`、`t10/handlers/turn-finish.ts`、
  `services/session-delete.ts`、`t10/reaper.ts`。設計 §7。
- owner RLS と TTL を含む cache の書込み、完全取得の公開、送信時の無効化、削除時の消去を実装。
  scoped では `ensureRuntimeForHistoryRead` を呼ばない。Agent の `listSessionMessages` で
  起動未完了・終了済みを空の履歴として cache しないよう、scoped では取得不能を返す。503 の ProblemCode はこの段階で
  `packages/contracts/src/errors.ts` と `docs/openapi.yaml` に同時追加する。
- 確認 Q・U・D・C。`01_schema_security.test.sql` の表一覧と FORCE RLS 件数も更新する。
  `history.integration.test.ts` で空、asc/desc、期限切れ、部分取得、owner 違い、削除競合、
  停止中 GET 連打を検証。GET 起因の create、bootstrap、Drive mount は全て 0。

### S16　Reaper の抽出条件と RLS を一緒に切り替える準備をする

- CP `t10/reaper.ts`、`queue/types.ts`、DB `operations.ts`、Provider の list adapter、
  新規 migration と `supabase/tests/05_reaper_worker_rls.test.sql`。設計 §6。
- scoped 専用の時刻 GUC と policy を追加し、旧 policy は M2 の切替まで旧 GUC に限定する。
  due Session、lease、未送信と送信済み停滞、孤児、dirty、削除、TTL を bounded batch で処理。
  走査位置は専用の worker 用 1 行（例 `control.reaper_scan`、cursor と更新時刻のみ）に保存し、
  FORCE RLS と worker 限定 grant、`01_schema_security.test.sql` の期待値も追加する。
  逆引きは app の `lookupRuntimeForAuth` で取得した対応と実 tags を検証し owner scope で処理する。
- 確認 Q・C。GUC なし、owner 設定あり、期限前の他 owner が横断抽出されないこと。
  51 件目の孤児、Webhook なしの起動失敗、古い Queue key が重複排除される場合、Reaper 2 回同時実行を試す。

### S17　Cron の認証と観測を追加する

- CP `functions/reaper-cron.ts`、`config.ts`、`.env.example`、`scripts/ops-alerts.ts`、
  `docs/runbook.md`。設計 §6 の Vault、pg_cron、pg_net の設定、停止、鍵更新を記載する。
- Auth 検査を Queue send より前に実装。期限超過、blocked、dirty 滞留、未処理 outbox、
  last successful Reaper run を測る。S16 の管理行に最終成功時刻を追加し、部分失敗を成功に数えない。
  本番の scheduled job 作成は M2 まで行わない。
- 確認 C。`t12.integration.test.ts` と単体テストで 401 / 405 / 503 / 202、
  同じ分の GET と POST が実質 1 件、次分に再実行、secret のログ混入なしを検証する。

### S18　公開 API とクライアントを移行する

次の a → b → c を個別 commit にする。先に読み手を更新する。

1. **a　契約（U）**　`packages/contracts/src/public-api.ts`、`errors.ts`、
   `test/fixtures/fixtures.json`、`test/openapi-compat.test.ts` と `docs/openapi.yaml` に
   移行期間中の旧・新 Session を別 schema として定義。410 と 503 の例を追加。
   旧 schema は `runtime` 必須で `idle` を含め、新 schema は両方を除く。検証結果から形式を
   判別し、共通の新規送信判定に渡す。Session 作成など旧 response_body の replay は
   保存した resource ID と認証済み owner から新 DTO に再投影し、新しいリソースを作らない。
2. **b　利用側（W・L）**　Console `features/sessions/{lifecycle,presentation}.ts`、
   `features/sessions/{session-actions,session-view}.tsx`、`features/chat`、`server/routes.ts`、
   `mock`、`test/e2e` を更新。`scripts/poc-cli.ts`、`poc-turn-stream.ts`、
   `poc-{start,send,ensure-state}.test.ts`、`verify-poc.ts`、`dev-turn-e2e.ts` の
   旧操作と直接 SQL を更新。`session-view.tsx` と `features/chat/composer.tsx` で、
   新規送信は旧形式なら stopped / idle、新形式なら stopped のみにする。active 中の新規送信禁止と
   同一キーの再送を維持する。履歴 503、停止中の再接続と F12 をテストする。
   `test/e2e/fixture.ts` で旧 CP の履歴 GET 後と Turn 終了後の ready / idle を再現し、
   `session-client.spec.ts` でそれぞれの直後に送信が成功することを確認する。
3. **c　CP（C・U）**　`http/app.ts`、`t10/routes.ts`、`services/session-dto.ts`、
   `services/runtime-service.ts`、DB `session.ts` に scoped の契約を接続。
   API、worker、Reaper が同じ mode のときだけ有効化する。新旧とも既存 Session を開けること、
   一覧 100 件で Provider 0 回、廃止 route で side effect 0 回を確認する。

### S19　切替リハーサルと本番切替

- 下記 G1 と F01〜F12 の結果を残す。`pnpm dev:turn-e2e` は新規予約から 2 Turn を
  通し、旧 ready 行を直接 INSERT して起動を省略しない。使い捨て DB を指定して
  `TEST_DATABASE_URL` を設定して `pnpm dev:turn-e2e` を実行する。
- 全体検査、旧データからの M1 → M2、切替直前と直後のロールバック演習を行う。
  実施結果に対象 SHA、schema、image digest、所要時間、未確認件数を記載する。
  実装 PR と本番操作は分け、本番操作は下記の条件を確認できる運用者が行う。

### S20　互換経路の撤去

- M3 の条件成立後に旧 Runtime 状態機械、pre-warm、idle、heartbeat、手動停止、
  旧 callback、legacy mode、旧 RLS と列を削除。CP `container.ts` の登録、旧 handler、
  Agent の設定、DB の schema、fixtures、script、env、OpenAPI を同じ変更で揃える。
  `apps/control-plane/README.md`、`docs/design-doc.md`、`docs/design/{data-model,runtime,lifecycle,event-streaming,operations}.md`、
  `docs/console-design.md`、`docs/poc-guide.md`、README と runbook も更新する。
- 確認は全体と次の検索。残してよいのは移行履歴、廃止確認の試験、別用途の用語だけ。
  OpenCode の readiness、Volume ready、SSE keepalive、operation lease は削除しない。

```bash
rg -n 'runtimes\.state|runtime\.state|heartbeat_at|idle_deadline|idleTimeoutMs|transitionRuntime|evaluateIdleStop|runtime/(start|stop|ensure-state)' apps packages scripts .env.example
rg -n 'ensureRunning|extendTimeout|sandboxNameForSession|forceStopRuntime|runtime\.(start|stop)\b' apps packages scripts
```

## 移行手順と切り戻し

**同じ Drive を新旧 worker に扱わせない。** 設定は環境単位。旧版と新版が同じ Queue を消費する
ローリング切替は避ける。リハーサルは別 DB・別 Queue・試験用 Drive で実施する。

### M1　追加のみ（S03〜S18）

- 実データを含まない試験用の旧形式 fixture に、未利用 Session、同一 Runtime を共有した完了 Turn、
  active、旧固定名、未処理 outbox、未解決 reconciliation、削除中を含める。
- 不整合の事前検査は下記。1 行でも出たら対象を調べ、別 Session に付け替えない。
  旧 runtime_id あり・generation 欠落は同一 Session の対応からのみ補完する。
  逆に generation しかない場合は同一 Session の一意な履歴を検証してから補完する。
  旧ファイルを編集せず、新しい migration で backfill と制約検証を行う。
- 旧経路で回帰試験。異常時は旧アプリを維持し、新列は残す。実データの DROP はしない。

```sql
SELECT t.id, t.session_id, t.runtime_id, t.runtime_generation
FROM control.turns t
LEFT JOIN control.runtimes r ON (r.id, r.session_id) = (t.runtime_id, t.session_id)
WHERE (t.runtime_id IS NULL) <> (t.runtime_generation IS NULL)
   OR (t.runtime_id IS NOT NULL AND r.generation IS DISTINCT FROM t.runtime_generation);

SELECT turn_id, count(*)
FROM control.turn_events
WHERE type IN ('turn.completed','turn.failed','turn.aborted')
GROUP BY turn_id HAVING count(*) > 1;
```

### M2　書込みを止めて切替（S19）

1. 更新済みの読み手を先に配布。旧版の新規 Session 変更、message、pre-warm、起動を伴う履歴 GET を遮断。
   既存 Turn の SSE、callback、abort、内部 shutdown は維持する。
2. 旧 worker で実行中の処理を完了または中断し、残る Runtime を停止する。
   旧名、タグ、Sandbox session ID、Drive の両接続項目をライブ確認し、snapshot も清掃する。
   未解決の削除、作成、照合、needs_attention は個別に解決する。下の集計で残件があれば切り替えない。
3. 旧 Cron、consumer を停止し、実行中 Function の終了を確認。遅延配達は旧 Queue に隔離する。
   新 topic 使用時は `QUEUE_TOPIC` と `vercel.json` の trigger を同時に更新する。
   旧 operation の再通知が来ても完了済みは claim できないことを確認する。
4. DB と Drive の復元可能なバックアップと対応一覧を確保。Session lock 下で
   `next_generation = greatest(next_generation, 過去最大 + 1)` を再計算。停止確認済み pointer だけを解除。
   旧 Volume の要求記録が NULL でも未送信と推定しない。既存の provision operation と
   ライブ確認で作成済みの行は要求 ID、要求時刻（旧 operation の作成時刻で代用）、固定名と
   `created` を補完する。削除済みは削除証拠を検証し、作成の成否が不明な行が残れば切替を止める。
   旧会話は flush の証拠が乏しいため DB 作成済みなら dirty とする。
   既存の `recovery_required` は明示的に解除しない。履歴未取得時の 503 を告知する。
5. 同じリリースの CP、agent image、worker を scoped で起動し、期限 env と Cron secret を設定。
   Supabase の毎分トリガーを有効化する。旧経路で新しい scoped 行を処理できないことを確認。
   テスト owner だけで 2 Turn、abort、DELETE、履歴、Cron POST → Queue 消費を確認してから受付を再開する。

```sql
SELECT 'active' AS check_name, count(*) FROM control.turns WHERE status IN ('pending','running','aborting')
UNION ALL SELECT 'old_runtime', count(*) FROM control.runtimes WHERE state <> 'stopped'
UNION ALL SELECT 'operations', count(*) FROM control.operations WHERE state IN ('queued','running','needs_attention')
UNION ALL SELECT 'outbox', count(*) FROM control.outbox_events WHERE published_at IS NULL
UNION ALL SELECT 'reconcile', count(*) FROM control.turn_reconciliations WHERE state <> 'complete'
UNION ALL SELECT 'volume', count(*) FROM control.volumes WHERE state IN ('provisioning','deleting')
UNION ALL SELECT 'provision_unknown', count(*) FROM control.volumes
WHERE provision_requested_at IS NOT NULL AND provision_result IS NULL;
```

**切り戻し**　初回 scoped 書込み前は新 Cron と consumer を止め、旧 topic、env、image、アプリに戻せる。
書込み後はまず受付を再停止し、scoped worker で清掃を完了させる。旧版には dirty と recovery の扱いがない。
未解決の予約・cursor・dirty があれば旧版を起動せず、scoped 対応の直前の正常版へ戻すか前方修正する。
旧版に戻す必要がある場合は全 scoped 対象の停止と unmount、旧版が読める Drive 形式、
current なし、旧 state の整合、generation 再利用なしを検証する。DB だけを古い時点に巻き戻さない。

### M3　縮退（S20）

切替後、少なくとも idempotency TTL（既定 48 時間）と旧 Queue の最大再配達期間の長い方を経過し、
旧 callback・旧 API 利用・旧 pending が 0、G1 と障害試験が合格してから実施する。
旧 Reaper policy と依存 index を先に外し、`runtimes` の `state / heartbeat_at / idle_deadline /
agent_endpoint / agent_started_at / lease_owner / lease_expires_at / last_error` を削除する。
`execution_mode` は旧共有履歴を識別するため残し、新規既定を scoped にする。
破壊的 migration 後は旧版へ直接戻さず、追加 migration と対応リリースで修正する。

## G1 Vercel Drive 実機試験

対象は専用の試験 Project・Drive、固定 image と OpenCode 2.6.7。合成データだけを使う。
実行ごとに時刻、region、SDK 版、image digest、sandboxSessionId、generation、検査結果と
stop から両接続項目が NULL になるまでの秒数を記録する。秘密やメッセージ本文を記録しない。

| 操作 | 観測と合格条件 |
| --- | --- |
| serve を止めた試験用 DB で WAL を有効化し、プロセス A が `BEGIN IMMEDIATE` 中に B も書込みを試す | 競合を検出でき、A の COMMIT 後に B が再開できる。`-wal / -shm` と POSIX lock を観測 |
| 連番を transaction で書き fsync、正常終了して別 Sandbox で検査 | commit 済み連番が全て残る。checkpoint と再 open の整合性検査が成功 |
| WAL と rollback journal のそれぞれで commit 前後に書込みプロセスを強制終了。別ケースで Sandbox も外部停止 | 未 commit は不可視。確認済み commit の消失なし。hot journal を SQLite が回収し、破損時は prompt 0 回で Error |
| 試験専用の空 Drive で 2 件目の read-write mount を試し、停止直後も接続先を反復取得 | 同時書込み不可。stop の応答と実際の切断の時差を測定し、切断前の CP create が 0 回 |
| 同じ Drive の実 OpenCode で 2 Turn。1 回は 25 分まで継続、別に 30 分の強制終了も注入 | 正常時は 25 分で interrupt、30 分前に unmount。強制終了時は失敗・dirty・次回検査。Session ID、Workspace、履歴が継続 |
| Cron の認証失敗、Queue 失敗、連続 2 分の未応答を注入 | 認証失敗時の send は 0、失敗を検知し、復旧後は次の minute bucket で消費される |

各条件を複数回反復し、観測最大値と失敗件数を保存する。二重 mount、確定データ消失、lock 無効、
未検査の prompt、正常系の 30 分超過が 1 件でもあれば切替不可。
SQLite の要件を満たせないときは書込み方式を再設計し、検査を省く回避策は採らない。

## 受け入れ試験の一覧

| ID / 要件 | 注入・操作 | 観測する結果 |
| --- | --- | --- |
| F01 / T-01,02 | 1 Session で正常、LLM 失敗、中断、正常の順に送信。モデル準備中にも中断 | 毎回別の Sandbox session と generation。同一 Drive、会話 ID、Workspace。準備中の中断は prompt 0 回。毎回停止 |
| F02 / T-03,04 | 一覧と単体 GET、旧 state を矛盾した値に設定 | Provider 0 回。phase は CP の行だけで同じ。起動・停止判断時はライブ取得あり |
| F03 / T-05,09 | stop 成功でも Drive 接続中、404 と Provider timeout を交互に返す | 解放前の次世代 create は 0。解放後に一度だけ許可 |
| F04 / T-06,07,13 | fake clock で 25 秒 / 30 秒、Reaper を 1 回飛ばす | agent が期限に interrupt。30 秒未満で停止。逆転設定は起動失敗 |
| F05 / T-08 | Sandbox timeout、外部停止、agent kill を別々に注入 | timeout と crash を区別。flush 不明なら dirty、旧 terminal は 1 件。旧対象なしでも CP 47 に対して Drive 42 なら prompt 0 回、確定値を維持 |
| F06 / T-09 | create の応答喪失、lease 奪取、R7 callback を R8 稼働中に再送 | 同じ Turn の create と prompt は最大 1。R8 の停止、旧 event 混入なし |
| F07 / T-10 | 旧 API、履歴 GET、SSE 切断、長時間の無通信 | 起動も idle stop も発生しない。M3 後に旧 state 参照なし |
| F08 / T-11 | orphan、停止中断、publish 失敗、期限切れ lease、dirty を同時に投入 | 同じ操作の並走なし。所有確認済みだけ回収。不明なら blocked、dirty 単独で新規 mount なし |
| F09 / T-12 | Webhook 無効で F01〜F08。導入時は偽署名、重複、逆順、未知 ID、異なる expiresAt | 無効でも全件合格。導入時は偽署名 401、未知は無視、該当世代の照合だけを登録 |
| F10 / journal | 最終 ACK 消失、欠番、DB commit 失敗、Last-Event-ID 再接続、TTL 経過 | public seq は 0 から連続、terminal は最後に一つ。期限後 410。非公開回収で追記なし |
| F11 / DELETE | 各 phase で削除、snapshot 一覧失敗。Drive 作成要求送信 → lease 失効 → queued → DELETE → 一時 404 → 遅延成功 | 一時 404 では deleted・GC 不可。遅延作成された Drive を照合・削除し再取得 404 後だけ deleted。再作成なし。owner B に A の情報が見えない |
| F12 / 移行 | 旧共有履歴、途中の Turn、旧 idempotency key、未移行 Console。更新済み Console と旧 CP で履歴 GET → 送信 → 完了 → 再送信を先行配布時と切り戻し時に E2E で実行 | M2 条件未達なら切替停止。旧 idle で 2 回とも別の新規 Turn を受理し、同一 key の再試行は二重作成なし。新形式は stopped のみ送信可 |

### 2 Turn 後の照合例

試験 DB で S の実 ID を psql の `sid` 変数に設定し、TTL 内に確認する。
正常 2 件では各行の `terminal_count=1`、`event_count=last_seq+1`、`terminal_seq=last_seq`、
2 行の Sandbox session ID が異なることを確認する。さらに Provider の履歴で A の解放後に B の
create が始まったことを確認する。SQL だけでは mount の解放を証明できない。

```sql
SELECT t.id, t.status, t.last_seq, r.generation, r.sandbox_session_id,
       count(e.seq) AS event_count,
       count(*) FILTER (WHERE e.type IN ('turn.completed','turn.failed','turn.aborted')) AS terminal_count,
       max(e.seq) FILTER (WHERE e.type IN ('turn.completed','turn.failed','turn.aborted')) AS terminal_seq
FROM control.turns t
LEFT JOIN control.runtimes r ON (r.id, r.session_id) = (t.runtime_id, t.session_id)
LEFT JOIN control.turn_events e ON e.turn_id = t.id
WHERE t.session_id = :'sid' AND t.execution_mode = 'scoped'
GROUP BY t.id, r.generation, r.sandbox_session_id
ORDER BY t.created_at;
```
