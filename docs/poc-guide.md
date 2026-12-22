# PoC 実環境検証ガイド（T11）

本書は `scripts/verify-poc.ts` を使って、`docs/design/operations.md` §21 の PoC-1〜PoC-4 と §23 の残リスクを、実環境で再現可能に検証するための手順書です。

- 対象 CLI: `scripts/verify-poc.ts`（`pnpm poc:verify` で実行。Node.js 24 系。リポジトリの `engines` は `>=24 <25`）
- 既定モード: **dry-run / preflight**（ネットワーク接続なし）
- 実接続: `--execute` を明示した場合のみ。**本番環境では絶対に実行しないでください。**
- 本書の作業は **検証用の Vercel プロジェクト / Supabase プロジェクト / OpenCode Go / GitHub テストリポジトリ** を前提にしています。

> **重要な注意（未検証範囲）**
> このリポジトリ作業では credential が提供されていないため、Vercel Sandbox / Vercel Drive / OpenCode Go / GitHub / Supabase remote への実接続は行っていません。実行確認済みなのは、credential なし環境での `--help`、`--dry-run`、`--require-credentials`、`--execute`（不足 credential で exit 3）、`--self-test`、ESLint、Prettier、一時的な `tsc` 型検査です。実環境の結果は必ず運用者が記録し、未実施項目を「合格」と記録しないでください。

## 0. クイックスタート

リポジトリ root で実行します。すべて `tsx` 経由なので `node --experimental-strip-types` を手打ちする必要はありません。

```bash
# 1. 環境確認（secret の値は表示せず、存在・形式・接続のみ確認）
pnpm poc preflight

# 2. API キー発行（平文 apiKey は一度だけ表示。secret manager に保存する）
pnpm poc key create --owner owner_poc_verify --name "PoC Verify Owner" --json

# 3. credential なしの preflight / self-test
pnpm poc:verify --self-test
pnpm poc:verify --dry-run --json --out poc-preflight.json

# 4. 最小 live 接続（Session 作成なし・課金なし）
export POC_API_KEY='co_...' CONTROL_PLANE_URL='http://127.0.0.1:3000'
pnpm poc:verify --execute --stage poc1 --json --out poc-live-basic.json

# 5. 破棄可能 Session で Turn / SSE / 冪等性まで検証（Sandbox / OpenCode Go の課金あり）
pnpm poc:verify --execute --stage all --create-test-session --run-turn \
  --repository-url https://github.com/<owner>/<private-test-repo> \
  --wait-ms 180000 --cleanup-wait-ms 60000 --json --out poc-live-turn.json

# 6. 状態調査（手打ち SQL の代わり）
pnpm poc db check --session ses_...
pnpm poc db operations --session ses_...
pnpm poc db outbox

# 7. 後片付け（Session 削除 + API キー revoke + 残存行の確認）
pnpm poc cleanup --session ses_... --key-id key_...
```

| コマンド | 用途 |
| --- | --- |
| `pnpm poc preflight` | 必須 env・Control Plane health・DB schema の確認 |
| `pnpm poc key ...` | API キーの create / rotate / revoke / list（`scripts/manage-api-key.ts` に委譲） |
| `pnpm poc db ...` | `control` schema の読み取り専用ビュー（check / sessions / turns / runtimes / operations / outbox / events / keys） |
| `pnpm poc cleanup ...` | Session の DELETE、tombstone 確認、残存 operation / runtime / volume 行の表示 |
| `pnpm poc:verify ...` | PoC 本体（`scripts/verify-poc.ts`）。詳細は §3 |

`pnpm poc` と `pnpm poc:verify` は `--json` に対応しています。secret の値はどのコマンドも出力しません。

## 1. 実行前の前提

### 1.1 環境・アカウント

| 項目 | 前提 |
| --- | --- |
| Node.js | 24 系を推奨（リポジトリの `.node-version` は 24）。`pnpm poc:verify --help` が動くこと。 |
| Control Plane | 検証用デプロイまたはローカルの Control Plane が起動しており、`GET /v1/health` が `{"status":"ok"}` を返すこと。 |
| Vercel | 検証専用のプロジェクト / チーム。Sandbox・Drive・Snapshot を利用できるプラン。既定 region は `hnd1`（`--region` / `SANDBOX_REGION` で上書き可能）。本番プロジェクトを共有しないこと。 |
| Supabase | ローカル（`supabase start`）または検証専用プロジェクト。`DATABASE_URL`・`DIRECT_DATABASE_URL`・`SUPABASE_URL`・`SUPABASE_SECRET_KEY` を Control Plane に設定。migration 適用済みであること。 |
| OpenCode Go | 検証用の `OPENCODE_GO_API_KEY` を用意し、Control Plane（Vercel secret）にのみ設定する。Sandbox に実キーを渡さない。5 時間・週・月の利用上限を確認する。 |
| GitHub | public リポジトリと、**検証専用の private リポジトリ** を用意する。private 用は read-only の fine-grained token（対象リポジトリ限定・最短期限）を使用し、検証後に revoke する。 |
| ブランチ / ref | default branch と、明示的な commit / branch ref の両方を検証できるよう、テスト用 repo に小さな commit を用意する。 |
| 端末 | `POC_API_KEY` などはシェル履歴に残さないよう secret manager や `read -s` で環境に注入する。 |

### 1.2 実キーを置く場所

- `OPENCODE_GO_API_KEY`、`GITHUB_TOKEN`、`SUPABASE_SECRET_KEY`、`API_KEY_PEPPER`、`RUNTIME_TOKEN_SECRET`、`DATABASE_URL` などは **Control Plane 側の secret** に置きます。
- Runtime / Sandbox には、非秘密の version / model / Control Plane URL、当該 generation の短命 Runtime token、OpenCode の loopback password のみを渡します。実キーを Sandbox の env・file・process に置かないでください。
- CLI が直接必要とするのは `POC_API_KEY`（公開 API 用 Bearer token）と Control Plane URL だけです。`OPENCODE_GO_API_KEY` と `GITHUB_TOKEN` は `--require-credentials` と manual 項目の前提確認のために **存在チェックのみ** 行い、CLI が値を使用して外部 API を呼ぶことはありません。

### 1.3 料金・上限に関する警告

- **Sandbox は割当中（idle 中を含む）も課金対象** です。`IDLE_TIMEOUT_MS` や `SANDBOX_TIMEOUT_MS` を長くしたまま放置しないでください。
- **Snapshot は Sandbox を削除しても残る別リソース** であり、保持期限まで課金され得ます。Drive も Sandbox 削除だけでは消えません。
- Drive / Snapshot / Sandbox / DB / Realtime / Functions / Queue / OpenCode Go の利用量と料金は、検証後に管理画面・請求・利用上限画面で必ず確認してください。`verify-poc.ts` は料金を自動取得しません。`--measurements` に渡された値だけを集計し、未入力の料金を推測で埋めません。
- **OpenCode Go には 5 時間・週・月の利用上限** があります。`--run-turn` は実際に推論を 1 Turn 実行するため、消費と課金が発生します。連続実行を避け、使用量を記録してください。
- 本番環境・本番データ・本番 API キーでは実行禁止です。`--execute` は既定で loopback URL 以外を拒否します。リモートの検証環境へ実行する場合だけ `--allow-remote` を明示し、対象が隔離された検証環境であることを確認してください。

## 2. API キーの bootstrap 手順

公開 API キーは wire 形式 `co_<prefix>_<secret>` です。サーバは `key_prefix` で行を引き、`HMAC-SHA-256(API_KEY_PEPPER, secret)` を `key_hash` と照合します。平文キーは保存されません。既存の運用実装は `scripts/manage-api-key.ts` の `runManageApiKeyCli`（`create` / `rotate` / `revoke` / `list`）です。同等の手順を手動で行う場合は、次のように検証用 DB の **直接接続（`DIRECT_DATABASE_URL` または Supabase SQL Editor）** で実行します。アプリ用ロールではなく管理者権限で行ってください。

1. API キーは `pnpm poc key` で発行します（内部で `scripts/manage-api-key.ts` を実行）。`DIRECT_DATABASE_URL` と Control Plane と同じ `API_KEY_PEPPER` が必要です。

   ```bash
   export DIRECT_DATABASE_URL='postgresql://...'   # 直接接続（Pooler 不可）
   export API_KEY_PEPPER='...'                     # Control Plane と同じ値

   pnpm poc key create --owner owner_poc_verify --name "PoC Verify Owner" --json
   # => {"action":"create","apiKey":"co_...","keyId":"key_...","keyPrefix":"...","ownerId":"...","expiresAt":null}
   ```

   `--expires-at 2027-01-01T00:00:00Z` で有効期限を短くできます。owner が存在しない場合は `--name` が必須です。

2. 出力された `apiKey` は secret manager に保存します（画面・ログ・リポジトリに残さない）。`keyId` や prefix は以降の revoke / 調査で使います。`keyHash` は CLI が DB にだけ保存し、表示しません。

   > 手動で行う場合の代替: `control.owners` へ owner を insert し、`API_KEY_PEPPER` から HMAC を計算して `control.api_keys (id, owner_id, key_prefix, key_hash, expires_at)` を insert します。SQL を手打ちするより `pnpm poc key create` を推奨します（hash の計算ミスや secret の画面残留を防げます）。

3. 検証端末では API キーを環境変数 `POC_API_KEY` に設定します。CLI に渡す場合は `--api-key` より `POC_API_KEY` を推奨します（プロセス一覧やシェル履歴に残りにくい）。

   ```bash
   export POC_API_KEY='co_...'      # secret manager から注入。履歴に残さない
   export CONTROL_PLANE_URL='http://127.0.0.1:3000'
   ```

4. 必要なら Control Plane 側に次の検証用設定を入れます（値は一例。本番値を流用しない）。`OPENCODE_VERSION` は固定し、`OPENCODE_DEFAULT_MODEL` / `OPENCODE_ALLOWED_MODELS` は許可する model のみにします。

   ```dotenv
   SANDBOX_REGION=hnd1
   OPENCODE_VERSION=2.6.4
   OPENCODE_DEFAULT_MODEL=opencode-go/<model-id>
   OPENCODE_ALLOWED_MODELS=opencode-go/<model-id>
   OPENCODE_GO_API_KEY=<secret>
   GITHUB_TOKEN=<read-only test repo token>
   GITHUB_ALLOWED_REPOSITORIES=<owner>/<private-test-repo>
   JOURNAL_TTL_HOURS=24
   IDEMPOTENCY_TTL_HOURS=48
   IDLE_TIMEOUT_MS=600000
   TURN_TIMEOUT_MS=3600000
   MAX_CONCURRENT_RUNTIMES_PER_OWNER=1
   ```

5. キーを revoke する場合は `pnpm poc key revoke --key-id <keyId>` を使用します。検証用 owner を削除する場合は、参照する session / api key が残っていないことを確認してから行います。

## 3. CLI の使い方

### 3.1 基本コマンド

```bash
# ヘルプ
pnpm poc:verify --help

# 純粋関数の自己テスト（ネットワークなし）
pnpm poc:verify --self-test

# 資格情報なしの preflight / dry-run（既定モード・ネットワークなし）
pnpm poc:verify --dry-run

# 不足 credential を厳格に検査（不足時は exit 3）
pnpm poc:verify --require-credentials

# ステージ選択 + JSON 出力 + レポート保存
pnpm poc:verify \
  --dry-run --stage poc1,poc4 --json --out /path/to/report.json

# ローカル Control Plane に対する最小の実接続
pnpm poc:verify \
  --execute --base-url http://127.0.0.1:3000 --stage poc1,poc2 --json --out /path/to/live-report.json

# 破棄可能なテスト Session を作成して Turn / SSE / 冪等性まで検証（課金あり）
pnpm poc:verify \
  --execute --create-test-session --run-turn \
  --repository-url https://github.com/<owner>/<private-test-repo> --repository-ref <commit-or-branch> \
  --wait-ms 180000 --cleanup-wait-ms 60000 --json --out /path/to/live-report.json
```

- `--stage` / `--only` は `all` または `poc1,poc2,poc3,poc4` のカンマ区切りです。`common.*` チェックは常に含まれます。
- `--base-url` は `CONTROL_PLANE_URL`、`--api-key` は `POC_API_KEY` にフォールバックします。API キーは `co_<prefix>_<secret>` 形式のみ受け付けます。
- `--execute` と `--dry-run` / `--preflight` は併用できません。`--live` は `--execute` の別名です。
- `--session-id <ses_...>` を指定すると、CLI が作成していない既存 Session を検査します。この場合、**CLI は Session を削除しません**。`--create-test-session` とは併用できません。
- `--run-turn` は `--session-id` または `--create-test-session` と併用します。`--prompt` で送信文を変更できます（既定: `Reply with the single word OK.`）。
- `--keep-resources` を指定すると、CLI が作成したテスト Session を削除せず、手動 cleanup 対象としてレポートに残します。
- `--allow-remote` は loopback 以外の検証用 base URL に対してのみ明示的に `--execute` を許可します。本番 URL には使わないでください。

### 3.2 終了コード

| exit | 意味 |
| --- | --- |
| `0` | preflight 成功かつ実行したチェックに失敗なし（dry-run ではネットワーク未使用のまま成功）。manual / skipped は失敗扱いにしない。 |
| `1` | 検証チェック失敗、設定不正（不正な API キー形式・URL・measurements ファイルなど）、実行時エラー、cleanup 失敗、レポート書き込み失敗。 |
| `2` | 引数の使い方エラー（不明な option、`--execute` と `--dry-run` の併用、loopback 外への `--allow-remote` なし実行など）。 |
| `3` | `--require-credentials` または `--execute` で必須 credential が不足（preflight は失敗扱いだがネットワークには接続しない）。 |

### 3.3 秘密情報の扱い

- 環境変数は存在・形式のみを検査し、値は stdout / JSON / `--out` ファイル / エラーメッセージに出しません。
- `POC_API_KEY`・`OPENCODE_GO_API_KEY`・`GITHUB_TOKEN`・`API_KEY_PEPPER`・`RUNTIME_TOKEN_SECRET`・`SUPABASE_SECRET_KEY`・`DATABASE_URL` などの既知 secret 値、Bearer token、`co_...`、`ghp_...`、`github_pat_...`、`sk-...`、JWT、Postgres URL は出力前に redact されます。
- それでもレポートファイルには Session ID・ターン ID・計測値・エラーコードが残るため、共有範囲に注意し、検証後は不要なら削除してください。

### 3.4 preflight の必須範囲

`--execute` または `--require-credentials` では、次が必須です。

- `CONTROL_PLANE_URL` または `--base-url`
- `POC_API_KEY` または `--api-key`（形式 `co_<prefix>_<secret>`）
- `--require-credentials` の場合はさらに `OPENCODE_GO_API_KEY` と `GITHUB_TOKEN` の存在

`DATABASE_URL`・`DIRECT_DATABASE_URL`・`SUPABASE_URL`・`SUPABASE_SECRET_KEY`・`API_KEY_PEPPER`・`RUNTIME_TOKEN_SECRET`・Vercel token などはレポートに存在有無を表示しますが、この CLI の接続必須条件には含めません（サーバ側の設定項目）。

## 4. 計測ファイル（PoC-4 用）

`--measurements <file>` に、実測したレイテンシ配列とリソース利用量・料金を JSON で渡します。`poc4.latency-stats` などのファイル集計チェックは dry-run でも評価されます。値を捏造せず、実測できたものだけを入れてください。

```json
{
  "schemaVersion": 1,
  "samples": {
    "coldStartMs": [1],
    "warmStartMs": [1],
    "gitCloneMs": [1],
    "stopMs": [1],
    "resumeMs": [1],
    "eventLatencyMs": [1],
    "reconnectMs": [1],
    "turnDurationMs": [1],
    "apiRequestMs": [1]
  },
  "resources": {
    "drive": { "usage": { "note": "replace-with-measured-usage" } },
    "snapshot": { "usage": { "note": "replace-with-measured-usage" } },
    "sandbox": { "usage": { "note": "replace-with-measured-usage" } },
    "db": { "usage": { "note": "replace-with-measured-usage" } },
    "realtime": { "usage": { "note": "replace-with-measured-usage" } },
    "opencodeGo": { "usage": { "note": "replace-with-measured-usage" } }
  },
  "notes": "形式確認用のダミー値。実測値に置き換えること。costUsd は実測できたサービスのみ追加する。"
}
```

> 注意: 上の JSON の数値はスキーマ確認用のダミーであり、実測結果ではありません。そのまま結果として使用しないでください。実測したレイテンシと、実際の利用量・最新の料金表に基づく料金へ置き換えてください。ダミーの `costUsd: 0` を入れると料金チェックが通ってしまうため、料金は実測できるまで省略してください。

- 必須の 7 指標: `coldStartMs`, `warmStartMs`, `gitCloneMs`, `stopMs`, `resumeMs`, `eventLatencyMs`, `reconnectMs`。`turnDurationMs` と `apiRequestMs` は任意の追加指標です。
- p50 は nearest-rank（`ceil(0.5 * n)` 番目）、p95 は `ceil(0.95 * n)` 番目、max は最大値です。サンプル数が少ない場合の p95 は参考値であり、統計的には各指標 20 サンプル以上を目標にしてください。
- `costUsd` は 6 サービスすべてが揃ったときだけ `poc4.cost-estimate` が pass になります。未入力の料金は `null` / 「未計測」として扱われ、CLI が推測値で埋めることはありません。料金表・通貨・税・為替・無料枠の扱いは運用者が最新の一次情報で確認してください。
- `live` 実行では、公開 SSE から `eventLatencyMs`（`turn.accepted` 受信から後続 journal event 受信までの経過 ms）と `reconnectMs`（再接続リクエスト開始から最初の再開イベント受信まで）、および補助的に `apiRequestMs` が追加されます。`coldStartMs` や `gitCloneMs` などはサーバ側テレメトリ／ログから実測してファイルに追記してください。公開 API だけでは内部の ingest commit 遅延を分離できないため、この値は近似です。

### 4.1 MVP 値の決定手順

1. まず `--measurements` に実測 7 指標と 6 サービスの利用量を入れ、`--dry-run --stage poc4 --json --out ...` で `p50/p95/max` を確認します。全指標が揃うと `mvpRecommendations.status` が `provisional` になります。
2. SLO は暫定式 `ceil(p95 * 1.5)` を出発点にします。実測のばらつき・リトライ・ユーザー体感を確認し、必要なら手動で引き上げ／引き下げて `docs/design/operations.md` に記録します。この式は最終合意ではありません。
3. `idleTimeoutMs`（初期 600,000 ms）は、`resumeMs` の p95 と Sandbox の idle 課金、warm start の成功率を比較して決定します。`turnTimeoutMs`（初期 3,600,000 ms）は `turnDurationMs` の分布と最大 Runtime 寿命から決定します。短くする場合は失敗 Turn の再実行コストも考慮します。
4. event batch（初期 25 ms / 100 events / 256 KiB）は、イベント遅延と Postgres 書き込み量（`journal-cost-index` の実測）を見て調整します。DB 書き込みが支配的なら batch を大きく、遅延が支配的なら小さくします。
5. quota（初期 `MAX_CONCURRENT_RUNTIMES_PER_OWNER=1`）は、Sandbox の同時起動数・メモリ・課金上限と、owner ごとの同時利用要件から決定します。
6. 決定した値と根拠を本書の結果テンプレートへ記録し、変更した環境変数を検証環境へ反映します。

## 5. PoC 別の確認項目・合格基準

表の「自動」は `--execute` で CLI が HTTP/SSE により自動判定するもの、「ファイル」は `--measurements` の内容で判定するもの、「手動」は CLI が判定せず `manual` として残すものです。手動項目は証跡（ログ・スクリーンショット・コマンド出力の要約）を結果記録へ添付し、CLI の pass と混同しないでください。

### 5.1 共通（全 PoC の前提）

| check ID | 種別 | 合格基準 |
| --- | --- | --- |
| `common.health` | 自動 | 認証なし `GET /v1/health` が 200 かつ `status=ok`。 |
| `common.auth-required` | 自動 | 認証なし `GET /v1/sessions` が 401 かつ problem code `UNAUTHORIZED`。 |
| `common.authenticated-read` | 自動 | `POC_API_KEY` で `GET /v1/sessions` が 200、`items` が配列。 |
| `common.session-access` | 自動 | `--create-test-session` で 201 と `ses_...` を取得、または `--session-id` で 200 を取得。 |
| `common.live-runner` | 自動 | live suite が例外で中断せず完了し、cleanup が試行された。個別チェックの fail は別途集計される。 |

### 5.2 PoC-1: Runtime / Volume / OpenCode の垂直検証

| check ID | 種別 | 確認内容・合格基準 |
| --- | --- | --- |
| `poc1.volume-binding` | 自動 | Session の `volume.provider` が `vercel_drive` で、volume id が存在する。 |
| `poc1.opencode-session` | 自動（`--run-turn` 必要） | completed Turn 後に `GET /v1/sessions/:id` の `opencodeSessionId` が非空。 |
| `poc1.history-read` | 自動（`--run-turn` 必要） | `GET /v1/sessions/:id/messages` が 200 で 1 件以上の履歴を返す。 |
| `poc1.drive-layout` | 手動 | Runtime 内で `/vol`、`/vol/.runtime-agent/meta.json`、`/vol/workspace`、`opencode debug paths` を確認。必須データが Volume 外にないこと。 |
| `poc1.sqlite-durability` | 手動 | 正常停止と強制停止／crash を比較し、OpenCode SQLite の WAL・lock・fsync・整合化の実挙動を記録。破損時は復旧手順も記録。 |
| `poc1.stop-resume` | 自動（`--create-test-session --run-turn` 必要） | 終端 Turn 後に Runtime を stop → journal 再購読 → start し、同じ `opencodeSessionId` と 1 件以上の履歴が残る。 |
| `poc1.github-clone` | 手動（`GITHUB_TOKEN` 必要） | public repo と検証用 private repo を default branch および明示 ref で clone できる。clone 成否と時間を記録。 |
| `poc1.credential-isolation` | 手動（provider credential 必要） | Sandbox の env / process / file / egress を検査し、実 credential が存在しない。brokered credential または proxy のみ。 |
| `poc1.opencode-go-inference` | 手動（`OPENCODE_GO_API_KEY` 必要） | 許可 model list を確認し、OpenCode Go で 1 Turn 推論が成功。使用 model と latency を記録。 |
| `poc1.opencode-go-usage-limit` | 手動（`OPENCODE_GO_API_KEY` 必要） | 利用上限／quota エラーを auth・transient・model・server error と区別して記録。CLI の分類関数は self-test 済み。 |
| `poc1.snapshot-loss-restore` | 手動 | Snapshot を削除／期限切れにした後、Drive から Runtime が復元し、同じ OpenCode Session / workspace を参照できる。 |
| `poc1.opencode-v2-contract` | 手動 | 固定した OpenCode V2 fixture / contract test が passing。CLI version を契約試験なしに上げない。 |
| `poc1.git-submodule-lfs` | 手動 | submodule / LFS / clone 後の Git 操作が対象外であること、または追加設計の必要性を記録。 |
| `poc1.tool-policy` | 手動 | form/question、外部 MCP、任意 package install の拒否／制限と許可 domain・tool を確認。 |

**PoC-1 合格基準（まとめ）**: private GitHub repo を clone し OpenCode Go で 1 Turn が完了する。停止・再開後も同一 OpenCode Session / 履歴 / workspace を参照できる。Volume 外に必須データがなく、Sandbox 内に実 credential がない。brokering と SQLite 実挙動が記録されている。自動チェックだけでは不十分なため、手動項目の証跡が必須です。

### 5.3 PoC-2: Turn・journal・再接続

| check ID | 種別 | 確認内容・合格基準 |
| --- | --- | --- |
| `poc2.turn-sse-terminal` | 自動（`--run-turn` 必要） | `POST /messages` の `Accept: text/event-stream` が `turn.accepted` で始まり、終端イベントをちょうど 1 回返し、`GET /turns/:id` の終端 status と一致する。 |
| `poc2.sse-reconnect` | 自動（`--run-turn` 必要） | accepted 直後にストリームを切断し、途中でも再接続して `Last-Event-ID` で継続。統合した公開 seq が `0..lastSeq` で重複・欠番なし、`turn.lastSeq` と一致。 |
| `poc2.terminal-cursor` | 自動（`--run-turn` 必要） | 終端後に `Last-Event-ID: lastSeq-1` で再接続すると、seq `lastSeq` の終端イベントだけが返る。 |
| `poc2.runtime-stopped-journal` | 自動（`--create-test-session --run-turn` 必要） | CLI 作成 Session で Runtime を stop し、`stopped` 待機後に journal 全体が 200・連続 seq で再購読できる。 |
| `poc2.stream-continue` | 自動（観測時のみ） | `stream.continue` が SSE id なし、有効な `afterSeq`、単調非減少、かつ `afterSeq` が最後に配信した journal seq と一致する。観測できない場合は skip（偽の pass にしない）。 |
| `poc2.journal-ttl-410` | 手動 | `JOURNAL_TTL_HOURS` を短くした検証環境または TTL 経過後、期限切れ journal が 410 `JOURNAL_EXPIRED` になる。 |
| `poc2.agent-restart-reconnect` | 手動 | Turn 中に runtime-agent を再起動（または spool 再接続を強制）し、`Last-Event-ID` で再接続後に公開 seq の重複・欠番がなく終端が 1 回だけになる。 |
| `poc2.function-interruption` | 手動 | Function を中断させても、同じ Turn が Runtime 側で継続し、単一の終端に収束する。 |
| `poc2.event-overflow-resync` | 手動 | `/api/event` の overflow、spool 再送、durable log 再同期、検出時の `journal_sync_failed` を実証する（§23 #5）。 |
| `poc2.journal-cost-index` | 手動 | 全 event 保存の DB 書き込み量・index サイズ・料金を計測し、batch / delta coalescing / partition の必要性を判断する（§23 #7）。 |
| `poc2.realtime-fallback` | 手動 | Realtime 切断時に DB polling が 2 秒以内に補完し、event 欠落がない（§23 #8）。 |

**PoC-2 合格基準（まとめ）**: accepted 直後・delta 途中・終端直前・agent 再起動後の切断で、保持範囲内に重複 seq / 欠番がない。Runtime 停止中も同じ journal を再購読でき、期限切れは必ず 410。Function 中断後も同じ Turn が継続する。CLI の live 再接続は公開 SSE と journal cursor を使う自動検証であり、実際のネットワーク断・agent 再起動・TTL 経過は手動または fault injection で補完してください。

### 5.4 PoC-3: ライフサイクルと故障試験

| check ID | 種別 | 確認内容・合格基準 |
| --- | --- | --- |
| `poc3.idempotency-replay` | 自動（`--run-turn` 必要） | 完了 Turn と同じ本文・同じ `Idempotency-Key` で再送すると 202 で同じ Turn ID が返る。新規 Turn ができた場合は fail（可能なら abort を試みる）。 |
| `poc3.tombstone-cleanup` | 自動（`--create-test-session` 必要） | CLI 作成 Session の DELETE 後、GET が 200 かつ `phase=deleting`（既定。tombstone は `REAPER_TOMBSTONE_RETENTION_MS`（既定 30 日）保持後に Reaper が物理削除）または 404（保持期間経過済み）になる。`deleting` 以外の phase や想定外 status は fail。 |
| `poc3.abort-complete-race` | 手動 | abort と完了を競合させ、単一終端・重複 event なし・正しい cleanup に収束する。 |
| `poc3.send-stop-race` | 手動 | 送信と Runtime stop を競合させ、409 `SESSION_BUSY` / `RUNTIME_STOPPING` の挙動と orphan Turn 不在を確認。 |
| `poc3.delete-start-reaper-race` | 手動 | delete / start / Reaper を競合させ、`deleting` 不変・状態収束・orphan resource 不在を確認。 |
| `poc3.callback-faults` | 手動 | callback の欠落・重複・遅延を注入し、二重終端・状態巻き戻りがないことを確認。 |
| `poc3.queue-duplication` | 手動 | Queue 再配信で operation の冪等性が保たれ、状態遷移が一度だけ起きることを確認。 |
| `poc3.sandbox-crash` | 手動 | Turn 中に Sandbox を kill し、`runtime_crashed` / failed 終端・回復状態・二重 prompt なしを確認。 |
| `poc3.prompt-result-unknown` | 手動 | prompt 結果不明時に、別 message ID の二重送信をせず、reconciliation が収束することを確認。 |
| `poc3.operation-unknown-reconcile` | 手動 | provider 副作用後の operation 不明を注入し、reconcile が冪等に収束することを確認（§23 #9）。 |
| `poc3.forced-delete-cleanup` | 手動 | 強制削除後に Vercel / Queue 側で Sandbox・Snapshot・Drive・operation が残っていないことを確認。 |
| `poc3.owner-isolation` | 手動 | 別 owner の API キーで read / update / delete / events が拒否され、データが混在しないことを確認。 |

**PoC-3 合格基準（まとめ）**: Idempotency 再送で Turn が一意。abort/complete、send/stop、delete/start/Reaper の競合で状態が収束する。callback 欠落・重複・遅延、Queue 重複、Sandbox crash で二重終端や状態巻き戻りがない。prompt 結果不明時に盲目的な二重送信をしない。強制削除後に外部 resource と課金対象が残らない。CLI の自動チェックは冪等再送と API 上の deleting tombstone 確認のみで、外部 resource の完全な不在確認は手動です。

### 5.5 PoC-4: 性能・料金計測

| check ID | 種別 | 確認内容・合格基準 |
| --- | --- | --- |
| `poc4.latency-stats` | ファイル（live 計測も合算） | 必須 7 指標すべてに 1 件以上の実測があり、`p50` / `p95` / `max` が算出される。 |
| `poc4.resource-usage` | ファイル | Drive / Snapshot / Sandbox / DB / Realtime / OpenCode Go の 6 サービスすべてに usage がある。 |
| `poc4.cost-estimate` | ファイル | 6 サービスすべてに `costUsd` があり、合計既知コストと不足サービス一覧が算出される。未入力は未計測扱い。 |
| `poc4.mvp-recommendations` | ファイル | 必須 7 指標と 6 サービスの usage が揃い、`mvpRecommendations` が `provisional` として生成される。 |
| `poc4.manual-provider-billing` | 手動（`OPENCODE_GO_API_KEY` 必要） | 最新の Vercel / Supabase / OpenCode Go の料金表・請求・利用上限と実測値を突合する。 |

**PoC-4 合格基準（まとめ）**: cold / warm start、clone、停止、再開、event 遅延、再接続時間の `p50/p95/max` を取得し、Drive / Snapshot / Sandbox / DB / Realtime / OpenCode Go の利用量と料金を記録。idle timeout、Turn timeout、batch、SLO、quota の推奨値を根拠付きで確定する。CLI はファイル入力の集計と暫定 SLO 式のみを提供し、実測値や料金を自動収集・捏造しません。

## 6. 実行手順（推奨フロー）

1. **環境準備**: 検証用 Control Plane / Supabase / Vercel / OpenCode Go / GitHub テスト repo を用意し、§2 で API キーを発行する。環境変数は secret manager から注入する。
2. **資格情報なし preflight**（安全確認）:

   ```bash
   pnpm poc:verify --dry-run --json --out poc-preflight.json
   pnpm poc:verify --self-test
   ```

   `preflight.ok=true`、exit 0、出力に secret がないことを確認します。credential がある環境では `--require-credentials` で必須 env の不足を確認します。

3. **最小 live 接続**（課金を伴わない read 系のみ）:

   ```bash
   export POC_API_KEY='...'
   export CONTROL_PLANE_URL='http://127.0.0.1:3000'
   pnpm poc:verify \
     --execute --stage poc1 --json --out poc-live-basic.json
   ```

   まず `common.*` と read 系のみで接続・認証を確認します。`--create-test-session` を付けない場合、Session 依存の自動チェックは skip になります。`--execute` と `--dry-run` / `--preflight` は併用できません（exit 2）。

4. **破棄可能 Session で Turn / SSE / 冪等性を検証**（**Sandbox・OpenCode Go の課金と利用上限に注意**）:

   ```bash
   pnpm poc:verify \
     --execute --stage all --create-test-session --run-turn \
     --repository-url https://github.com/<owner>/<private-test-repo> \
     --wait-ms 180000 --cleanup-wait-ms 60000 \
     --json --out poc-live-turn.json
   ```

   この実行は Session 作成、Turn 実行、SSE 再接続、冪等再送、Runtime stop、journal 再読、DELETE と 404 poll を行います。失敗時も cleanup を試み、結果を `cleanup` と `warnings` に残します。`--keep-resources` を付けた場合は自動削除しません。

5. **手動項目を実施**し、各 PoC 表の合格基準に対する証跡を集める。特に §23 の残リスクは CLI が pass にできないため、個別に結果を記録する。
6. **PoC-4 計測**: `--measurements` に実測 JSON を用意して再実行する（dry-run でもファイル集計可）。

   ```bash
   pnpm poc:verify \
     --dry-run --stage poc4 --measurements ./poc4-measurements.json \
     --json --out poc4-report.json
   ```

7. **結果記録と cleanup**（§7、§8）。レポートの `summary` が `fail=0` でも、manual / skipped が残っていれば、その項目を未検証として明記します。

## 7. 実施後の cleanup

1. **CLI 作成 Session の削除確認**: レポートの `cleanup.steps` と `cleanup.resources` を確認する。`--keep-resources` や cleanup 失敗時は `pnpm poc cleanup` で手動 DELETE する。GET が 404 になるか、200 かつ `phase=deleting`（tombstone）であることを確認する。tombstone は既定で `REAPER_TOMBSTONE_RETENTION_MS`（30 日）保持され、Reaper が後から物理削除する。すぐに 404 にしたい検証環境では `REAPER_TOMBSTONE_RETENTION_MS=0` を設定し、Reaper の cron 周期（毎分 + jitter）以上待つ。

   ```bash
   export POC_API_KEY='co_...' CONTROL_PLANE_URL='http://127.0.0.1:3000'
   pnpm poc cleanup --session ses_... --key-id key_...
   ```

   `cleanup` は DELETE を送り、`phase=deleting` または 404 を待ち、残存する operation / outbox / runtime / volume / turn 行を表示します。`--wait-ms` で待ち時間を変更できます。残った外部リソース（Sandbox / Snapshot / Drive）は次項以降で手動確認します。

2. **Vercel 側の課金対象**: 検証プロジェクトの Sandbox・Snapshot・Drive が残っていないこと、Sandbox が停止／削除済みであることを管理画面で確認する。Snapshot と Drive は Sandbox 削除だけでは消えないため、保持期限・削除状態を個別に確認する。Queue / Workflow / Functions の残実行や課金も確認する。
3. **API キーの revoke**: `pnpm poc key revoke --key-id <keyId>` を実行する（`cleanup --key-id` でも同時に revoke できる）。検証専用 owner を削除する場合は参照が残っていないことを確認してから行う。
4. **GitHub token の revoke**: fine-grained token を GitHub 設定から revoke し、検証用 private repo の権限・webhook・collaborator を確認する。テスト repo を残す場合は token が無効であることを再確認する。
5. **OpenCode Go / Supabase / Vercel の利用量確認**: OpenCode Go の利用上限（5 時間・週・月）と請求、Supabase の DB 使用量・ログ、Vercel の請求を確認し、PoC-4 の料金表へ記録する。不要な検証プロジェクト・DB は削除する。ローカル Supabase は `supabase stop` で停止する。
6. **ローカル秘密情報の後始末**: シェルの `POC_API_KEY` などを unset し、一時ファイル `.env`・出力レポートの扱いを確認する。レポートには secret は redact されているが、Session ID や計測値など内部情報が含まれるため、不要なら削除する。CI のログ・artifact にも注意する。
7. **cleanup 失敗時**: レポートの `cleanup.steps` の `failed` と `warnings` を確認し、手動で外部リソースを削除する。`cleanupFailed` がある限り CLI は exit 1 を返すため、成功扱いにしない。

## 8. §23 残リスクの扱い

| # | 残リスク | 検証方法・対応 check ID | この CLI での状態 |
| --- | --- | --- | --- |
| 1 | Drive 上 OpenCode DB の SQLite WAL / lock / fsync / crash consistency | 正常停止・強制停止を比較（`poc1.sqlite-durability`）。必要なら停止時の DB 整合化を追加。 | 手動。CLI は API metadata しか見ない。 |
| 2 | OpenCode Go credential brokering と provider 有効化 | model list・1 Turn 推論・usage limit を検証（`poc1.opencode-go-inference` / `poc1.opencode-go-usage-limit`）。不成立なら設計レビューへ戻す。 | 手動。CLI は env の存在とエラー分類関数の self-test のみ。 |
| 3 | GitHub private clone の credential brokering | public / private、default branch / commit ref を検証（`poc1.github-clone`、`poc1.credential-isolation`）。 | 手動。`--create-test-session` で source を渡せるが clone 結果は Runtime 側で確認。 |
| 4 | OpenCode V2 API 変更 | CLI / client / fixture を固定し、契約試験なしに upgrade しない（`poc1.opencode-v2-contract`）。 | 手動（CI 契約試験）。 |
| 5 | `/api/event` の overflow と volatile event 欠落 | 高速受信、spool、durable log 再同期、検出時 `journal_sync_failed` を実証（`poc2.event-overflow-resync`）。 | 手動。 |
| 6 | 1 Turn の最大時間と Runtime 上限 | 初版 60 分制限、延長・expiring webhook・timeout を実測（`poc4.latency-stats`、`turnDurationMs`）。 | 実測は手動、集計は CLI ファイル入力。 |
| 7 | 全 event の Postgres 保存料金・性能 | batch / index を実測し、必要なら protocol version を上げて delta coalescing / partition を導入（`poc2.journal-cost-index`）。 | 手動。 |
| 8 | Realtime の遅延・切断 | DB を正とし 2 秒 fallback を維持・検証（`poc2.realtime-fallback`）。 | 手動。 |
| 9 | Queue / Provider の結果不明 | operation / generation / describe / reconcile で冪等収束を実証（`poc3.operation-unknown-reconcile`、`poc3.prompt-result-unknown`）。 | 手動。 |
| 10 | コストと起動時間の目標値 | PoC-4 で p50 / p95 / max と料金を実測して SLO を確定（`poc4.*`、`poc4.manual-provider-billing`）。 | 集計は CLI、実測・料金確認は手動。 |
| 11 | Git submodule / LFS、clone 後の Git 操作 | 初版対象外。追加要件なら network・credential・権限を設計（`poc1.git-submodule-lfs`）。 | 手動。 |
| 12 | form / question、外部 MCP、任意 package install | 初版 deny / domain 指定。利用実績を見て許可範囲を見直す（`poc1.tool-policy`）。 | 手動。 |

## 9. 結果記録テンプレート

検証ごとにコピーして記入してください。数値を捏造せず、未実施は「未検証」、時刻・単位・料金の基準日を明記します。

```markdown
# PoC 検証結果（YYYY-MM-DD）

## 環境・実行情報
- 実施者:
- リポジトリ commit:
- CLI version / 実行コマンド:
- Node.js version:
- Control Plane URL / region: （本番でないことを確認: Yes/No）
- Vercel project / plan:
- Supabase: local / 検証プロジェクト（名称）:
- OpenCode version / default model / allowed models:
- GitHub テスト repo / ref / token 種別（read-only, 期限, 実施後 revoke: Yes/No）:
- 実行モード: dry-run / execute（`--create-test-session` / `--run-turn` / `--keep-resources` の有無）
- レポートファイル: （secret 非含有を確認: Yes/No）
- exit code / summary（total / pass / fail / skipped / manual）:

## チェック結果サマリ
| check ID | status (pass/fail/skipped/manual) | 証跡・備考 |
| --- | --- | --- |
| common.health | | |
| common.auth-required | | |
| common.authenticated-read | | |
| common.session-access | | |
| poc1.*（自動・手動） | | |
| poc2.*（自動・手動） | | |
| poc3.*（自動・手動） | | |
| poc4.*（自動・手動） | | |

- fail 項目と原因:
- skipped 項目と理由（credential 不足・`--run-turn` 未指定・観測されず など）:
- manual 項目の実施状況と証跡:

## レイテンシ実測（ms）
| 指標 | n | min | p50 | p95 | max | 暫定 SLO（ceil(p95*1.5)） | 最終 SLO / 備考 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| coldStartMs | | | | | | | |
| warmStartMs | | | | | | | |
| gitCloneMs | | | | | | | |
| stopMs | | | | | | | |
| resumeMs | | | | | | | |
| eventLatencyMs | | | | | | | |
| reconnectMs | | | | | | | |
| turnDurationMs（任意） | | | | | | | |
| apiRequestMs（任意） | | | | | | | |

- 測定方法・サンプル数・外れ値の扱い:
- 公開 SSE 由来の近似値か、サーバ側メトリクスか:

## 利用量・料金（USD / 基準日 YYYY-MM-DD）
| サービス | 利用量（内容・期間） | 実測/見積 costUsd | 料金表・請求との突合 | 備考 |
| --- | --- | --- | --- | --- |
| Drive | | | | 保持期間・削除確認 |
| Snapshot | | | | Sandbox 削除後の残存確認 |
| Sandbox | | | | idle 中課金・実行時間 |
| DB（Supabase） | | | | 書き込み・容量・index |
| Realtime | | | | 接続数・メッセージ数 |
| OpenCode Go | | | | 5 時間 / 週 / 月上限 |

- 合計既知コスト / 未計測サービス:
- 料金の一次情報 URL・確認日:

## MVP 推奨値（決定版）
| 項目 | 初期値 | 推奨値 | 根拠（実測値・料金・リスク） | 決定者 / 承認 |
| --- | --- | --- | --- | --- |
| idle timeout (`IDLE_TIMEOUT_MS`) | 600000 | | | |
| Turn timeout (`TURN_TIMEOUT_MS`) | 3600000 | | | |
| agent event batch（interval / events / bytes） | 25ms / 100 / 256KiB | | | |
| SLO（cold / warm / clone / event / reconnect / stop / resume） | 暫定式 | | | |
| quota (`MAX_CONCURRENT_RUNTIMES_PER_OWNER`) | 1 | | | |
| journal TTL / idempotency TTL | 24h / 48h | | | |

## Cleanup 結果
- cleanup.attempted / completed / skippedByFlag:
- cleanup.steps（completed / failed / skipped）:
- 手動追加 cleanup（`cleanup.manualRequired`）と結果:
- CLI 作成 Session の 404 確認:
- Sandbox / Snapshot / Drive / Queue 残存確認:
- API キー revoke / GitHub token revoke 確認:
- 最終請求・利用上限確認:

## 未検証・残課題
- 未実施の自動チェックと理由:
- 未実施の手動チェックと残リスク（§23 #）:
- 次回実施までのフォローアップ:
```


