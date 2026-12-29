# PoC 実環境検証ガイド（T11）

本書は `scripts/verify-poc.ts` と `scripts/poc-cli.ts` を使って、`docs/design/operations.md` §21 の PoC-1〜PoC-4 と §23 の残リスクを再現可能に検証するための手順書です。

- 検証 CLI: `pnpm poc:verify ...`（`scripts/verify-poc.ts`）
- 運用 CLI: `pnpm poc ...`（`scripts/poc-cli.ts`。health / preflight / key 管理 / DB 調査 / Sandbox シェル / cleanup）
- 既定モード: **dry-run / preflight**（ネットワーク接続なし）
- 実接続: `--execute` を明示した場合のみ。**本番環境では絶対に実行しないでください。**
- Node.js 24 系（リポジトリの `engines` は `>=24 <25`）

> **重要な注意（未検証範囲）**
> このリポジトリ作業では credential が提供されていないため、Vercel Sandbox / Vercel Drive / OpenCode Go / GitHub / Supabase remote への実接続は行っていません。実行確認済みなのは、credential なし環境での `--help`、`--dry-run`、`--require-credentials`、`--execute`（不足 credential で exit 3）、`--self-test`、ESLint、Prettier、型検査、およびローカル Postgres + mock OpenCode での Turn 疎通（`pnpm dev:turn-e2e`）です。実環境の結果は必ず運用者が記録し、未実施項目を「合格」と記録しないでください。

## 0. どちらの構成を選ぶか

| | A. ローカル（+ Supabase local） | B. Vercel + Supabase remote |
| --- | --- | --- |
| 用途 | 開発・ロジック検証・RLS / migration の確認・mock Turn の疎通 | 実際の Sandbox / Drive / OpenCode Go / GitHub を含む PoC 本番 |
| 外部サービス | なし（Postgres はローカル） | Vercel Sandbox / Drive / Queue、Supabase、OpenCode Go、GitHub |
| 実 Turn | mock OpenCode まで（実推論は不可） | 可能（credential と課金が必要） |
| 料金 | なし | Sandbox / Snapshot / Drive / OpenCode Go が課金対象 |
| 所要 | 数分 | 準備 30 分〜 + 実行・記録 |

両方を同じリポジトリで行えます。まず A でロジックと CLI を確認し、B で実機検証するのがおすすめです。

## 1. 共通の注意

### 1.1 料金・上限に関する警告

- **Sandbox は割当中（idle 中を含む）も課金対象**です。`IDLE_TIMEOUT_MS` や `SANDBOX_TIMEOUT_MS` を長くしたまま放置しないでください。
- **Snapshot は Sandbox を削除しても残る別リソース**であり、保持期限まで課金され得ます。Drive も Sandbox 削除だけでは消えません。
- Drive / Snapshot / Sandbox / DB / Realtime / Functions / Queue / OpenCode Go の利用量と料金は、検証後に管理画面・請求・利用上限画面で必ず確認してください。`verify-poc.ts` は料金を自動取得しません。`--measurements` に渡された値だけを集計し、未入力の料金を推測で埋めません。
- **OpenCode Go には 5 時間・週・月の利用上限**があります。`--run-turn` は実際に推論を 1 Turn 実行するため、消費と課金が発生します。連続実行を避け、使用量を記録してください。
- 本番環境・本番データ・本番 API キーでは実行禁止です。`--execute` は既定で loopback URL 以外を拒否します。リモートの検証環境へ実行する場合だけ `--allow-remote` を明示し、対象が隔離された検証環境であることを確認してください。

### 1.2 秘密情報の扱い

- 環境変数は存在・形式のみを検査し、値は stdout / JSON / `--out` ファイル / エラーメッセージに出しません。
- `POC_API_KEY`・`OPENCODE_GO_API_KEY`・`GITHUB_TOKEN`・`API_KEY_PEPPER`・`RUNTIME_TOKEN_SECRET`・`SUPABASE_SECRET_KEY`・`DATABASE_URL` などの既知 secret 値、Bearer token、`co_...`、`ghp_...`、`github_pat_...`、`sk-...`、JWT、Postgres URL は出力前に redact されます。
- それでもレポートファイルには Session ID・ターン ID・計測値・エラーコードが残るため、共有範囲に注意し、検証後は不要なら削除してください。
- 平文の API キーは発行時に一度だけ表示されます。secret manager に保存し、チャット・PR・ログへ貼らないでください。

### 1.3 CLI の基本と終了コード

```bash
# ヘルプ
pnpm poc help
pnpm poc:verify --help

# 純粋関数の自己テスト（ネットワークなし）
pnpm poc:verify --self-test

# 資格情報なしの preflight / dry-run（既定モード・ネットワークなし）
pnpm poc:verify --dry-run

# ステージ選択 + JSON 出力 + レポート保存
pnpm poc:verify --dry-run --stage poc1,poc4 --json --out /path/to/report.json
```

| exit | 意味 |
| --- | --- |
| `0` | preflight 成功かつ実行したチェックに失敗なし（dry-run ではネットワーク未使用のまま成功）。manual / skipped は失敗扱いにしない。 |
| `1` | 検証チェック失敗、設定不正（不正な API キー形式・URL・measurements ファイルなど）、実行時エラー、cleanup 失敗、レポート書き込み失敗。 |
| `2` | 引数の使い方エラー（不明な option、`--execute` と `--dry-run` の併用、loopback 外への `--allow-remote` なし実行など）。 |
| `3` | `--require-credentials` または `--execute` で必須 credential が不足（preflight は失敗扱いだがネットワークには接続しない）。 |

`--stage` / `--only` は `all` または `poc1,poc2,poc3,poc4` のカンマ区切りです。`common.*` チェックは常に含まれます。`--base-url` は `CONTROL_PLANE_URL`、`--api-key` は `POC_API_KEY` にフォールバックします。

### 1.4 preflight の必須範囲

`--execute` または `--require-credentials` では、次が必須です。

- `CONTROL_PLANE_URL` または `--base-url`
- `POC_API_KEY` または `--api-key`（形式 `co_<prefix>_<secret>`）
- `--require-credentials` の場合はさらに `OPENCODE_GO_API_KEY` と `GITHUB_TOKEN` の存在

`DATABASE_URL`・`DIRECT_DATABASE_URL`・`SUPABASE_URL`・`SUPABASE_SECRET_KEY`・`API_KEY_PEPPER`・`RUNTIME_TOKEN_SECRET`・Vercel token などはレポートに存在有無を表示しますが、この CLI の接続必須条件には含めません（サーバ側の設定項目）。

---

# A. ローカル（+ Supabase local）で完結する場合

Vercel / OpenCode Go / GitHub の実 credential を使わず、ローカル Postgres と mock で検証します。

## A.1 環境構築手順

必要なもの: Node.js 24 系、pnpm 11.25.0、Docker（Supabase local 用）、Supabase CLI。

```bash
# 1. 依存関係
pnpm install

# 2. Supabase local を起動（Postgres は既定で 127.0.0.1:54322）
supabase start

# 3. migration / RLS / seed を適用（supabase/migrations を順に適用）
supabase db reset

# 4. （任意）pgTAP を実行
supabase test db

# 5. Control Plane dev サーバーを起動（別ターミナル）
pnpm dev:control-plane
# => http://127.0.0.1:3000（fake Sandbox / Drive / Queue、実 Postgres）
```

補足:

- `supabase start` が既存プロジェクトとポート衝突する場合は、そのプロジェクトを停止するか `supabase/config.toml` のポートを変えてください。
- dev サーバーは Vercel の代わりに fake provider を使うため、Sandbox / Drive / Queue の実 API は呼びません。
- mock OpenCode 込みの Turn 1 周は次で確認できます（実 OpenCode CLI も Vercel も不要）。ローカル API（dev サーバー）起動 → Session 作成 → 指示 → Turn 終端 → journal 確認 → `DELETE /v1/sessions/:id` でクローズまでを 1 コマンドで実行します。

  ```bash
  DATABASE_URL='postgresql://postgres:postgres@127.0.0.1:54322/postgres' pnpm dev:turn-e2e
  # => PASS local turn e2e
  ```

- 実 OpenCode CLI まで動かすには CLI 2.6.7 と `opencode auth login` 済みの credential が必要です（下の 3b を参照）。mock では推論は行いません。

## A.2 環境変数・secret 設定手順

dev サーバーは起動時に `.env.local` / `.env` を自動で読み込みます（export 済みの値を上書きしません）。`.env.local` はリポジトリ root に置けば、`pnpm dev:control-plane`（cwd は `apps/control-plane`）でも読み込まれます。dev サーバーは cwd から上へ `pnpm-workspace.yaml` を探し、見つかった workspace root の env ファイルも読みます（cwd に近いファイルが優先）。

```dotenv
# .env.local（ローカル完結用の例）
DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:54322/postgres
DIRECT_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:54322/postgres

# Control Plane とキー発行 CLI で同じ値を使う
API_KEY_PEPPER=local-dev-pepper
RUNTIME_TOKEN_SECRET=local-dev-runtime-token-secret
CURSOR_SIGNING_SECRET=local-dev-cursor-secret

CONTROL_PLANE_URL=http://127.0.0.1:3000
SANDBOX_REGION=hnd1
OPENCODE_VERSION=2.6.7
LOG_LEVEL=info

# 任意（Control Plane 側の設定。brokering を試す場合のみ）
# OPENCODE_GO_API_KEY=
# GITHUB_TOKEN=
# GITHUB_ALLOWED_REPOSITORIES=*:<owner>/<repo>
```

1. dev サーバーを `.env.local` を置いて起動し直す（`pnpm poc` も同じ `.env.local` / `.env` を読みます。`pnpm poc:verify` は読みません）。
2. `pnpm poc:verify` を同じ端末で使う場合は環境変数を export する。

   ```bash
   set -a; source .env.local; set +a
   ```

3. API キーを発行する（平文 `apiKey` は一度だけ表示）。

   ```bash
   pnpm poc key create --owner own_local --name "Local PoC" --json
   # => {"action":"create","apiKey":"co_...","keyId":"key_...",...}
   ```

4. 平文キーを secret manager（macOS Keychain 等）か `.env.local` に保存し、`POC_API_KEY` として export する。

   ```bash
   export POC_API_KEY='co_...'
   ```

5. 状態確認:

   ```bash
   pnpm poc preflight
   pnpm poc key list --owner own_local
   pnpm poc db sessions --owner own_local
   ```

## A.3 PoC 検証手順

```bash
# 1. credential なしの preflight / self-test
pnpm poc:verify --self-test
pnpm poc:verify --dry-run --json --out poc-preflight.json

# 2. ローカル Control Plane への live 接続（loopback なので --allow-remote 不要）
pnpm poc:verify --execute --base-url http://127.0.0.1:3000 --stage poc1 \
  --json --out poc-live-basic.json

# 3. mock OpenCode での Turn 疎通（実推論なし）
DATABASE_URL='postgresql://postgres:postgres@127.0.0.1:54322/postgres' pnpm dev:turn-e2e

# 3b. 実 OpenCode CLI での Turn 疎通（実推論・課金・利用上限あり）
#    ローカルの opencode 設定 / 認証を HOME 経由で使い、DB だけ一時 Drive に隔離する
#    Session 作成 → 指示 → Turn 終端 → journal 確認 → DELETE でクローズまで実行
#    ローカル auth ストアは一時 DB へ自動 import する
#    （export は一時ファイルに書き、import 後に即削除。値は表示しない）
#    送信した指示と応答テキスト（user: / assistant:）も表示する
#    --opencode-print-logs で opencode serve のログを画面へ流す（--opencode-log <file> で保存も可）
#    --opencode-print-events で runtime-agent が受けた OpenCode イベントを表示
DATABASE_URL='postgresql://postgres:postgres@127.0.0.1:54322/postgres' \
  pnpm exec tsx scripts/dev-turn-e2e.ts --opencode real --model <provider>/<model> \
  --opencode-print-logs --opencode-print-events
```

実 OpenCode モードの前提:

- `opencode` CLI が PATH にあり、`--model`（または既定モデル）がそのアカウントで利用できること。リポジトリの固定 version は 2.6.7 で、異なる version では警告が出ます（互換性は best-effort）。
- 実際に推論が走り、OpenCode Go / provider の利用上限と料金を消費します。
- ローカル設定の MCP サーバー / plugin も読み込まれるため、起動が遅くなったり認証エラーが出たりします。検証用の最小設定を使うのがおすすめです。
- 認証・設定は実 HOME から読み、OpenCode DB は一時 Drive 内に作られます（終了時に削除）。
- `--opencode-print-logs` は `opencode serve` のログ（既定 debug）を画面へ流します。`--opencode-log <file>` と併用するとファイルにも保存します。ログには prompt や provider の詳細が含まれ得るため共有しないでください。
- `--opencode-print-events` は runtime-agent が `/api/event` から受信した OpenCode イベント（`session.inbox.*` / `session.execution.*` など）を画面へ流します。OpenCode のサーバーログには session イベントが出ないため、Turn のイベント列を確認するときはこちらを使います。
- ローカル OpenCode が固定版と異なる場合（例: 2.4.3）、Turn が `Model unavailable`（`provider.no-route`）で失敗することがあります。これは OpenCode 側のモデル解決の問題で、リポジトリの対応版は 2.6.7 です。`pnpm opencode:demo` で同じモデルの切り分けができます。
- **credential の入り口は provider ごとに違います**（OpenCode v2 のソースで確認）:
  - `opencode/*` モデル: `OPENCODE_API_KEY` env（または `opencode auth login opencode`）。キーがないと有料モデルが無効化され、無料モデルだけが残ります。
  - `opencode-go/*` モデル: `opencode-go` integration の credential として auth ストアに保存する（`opencode auth login opencode-go`）。`OPENCODE_GO_API_KEY` env は OpenCode には読まれません。
  - その他の provider: `opencode auth login` か各 provider の env キー。
- 本番の Control Plane では `OPENCODE_GO_API_KEY` / `GITHUB_TOKEN` を egress brokering 元として使い、Sandbox の OpenCode には渡しません。
- **ローカルで OpenCode Go を検証する手順（確定）**:
  1. `opencode auth login opencode-go` で認証する
  2. `--opencode real` で実行する（ローカル auth ストアを一時 DB へ自動 import します）
- **Sandbox 側**: 実トークンは置かず、Control Plane が `OPENCODE_GO_API_KEY` を `OPENCODE_API_KEY` の placeholder (`brokered-by-egress`) として渡し、Vercel の egress firewall が `opencode.ai` の `/inference/openai/` と `/inference/go/` に対する `Authorization: Bearer` header に実キーを注入します。GitHub は `github.com` を常に許可し、`GITHUB_ALLOWED_REPOSITORIES` に含まれる repository の `info/refs` / `git-upload-pack` / `git-receive-pack` に `GITHUB_TOKEN` を `Authorization: Basic` header で注入します。許可 repository がある owner には `api.github.com` へも token を注入し、`gh` に placeholder を渡します。API の対象は owner 別許可リストではなく token の権限で決まります。provider の有効化と実機での brokering 成立は PoC-1 で確認します（設計 §13.2）。

```bash
# 4. PoC-4 の集計（実測値を用意できた場合）
pnpm poc:verify --dry-run --stage poc4 --measurements ./poc4-measurements.json \
  --json --out poc4-report.json

# 5. 後片付け
pnpm poc cleanup --session ses_... --key-id key_...
# API の DELETE が 404 / 401 でも DB 行が残る場合は --purge-rows を付ける
# （API キーの owner が異なる / Session が既に消えているケース）
pnpm poc cleanup --session ses_... --purge-rows
```

ローカルで**できない**こと（B で実施）:

- 実 Vercel Sandbox / Drive / Snapshot / Queue の挙動
- OpenCode Go の実推論と利用上限
- GitHub private repo の実 clone
- 実 Turn のレイテンシ・料金計測（PoC-4 の実測値）

`--execute --create-test-session --run-turn` はローカルの fake provider では Turn まで到達しないため、Turn の疎通は `pnpm dev:turn-e2e` を使ってください。

---

# B. Vercel + Supabase remote を使う場合

検証専用の Vercel プロジェクト / Supabase プロジェクト / OpenCode Go / GitHub テスト repo を使います。**本番プロジェクト・本番データ・本番キーを共有しないでください。**

> **Vercel に何をデプロイするか（結論）**
> PoC（B.3 の `pnpm poc:verify` / `pnpm poc` による検証）で必要なのは **Control Plane（`apps/control-plane`）だけ**です。PoC CLI は Control Plane の公開 API に直接接続するため、Console は不要です。
> Console（`apps/console`）はブラウザ UI で動作を確認したい場合にだけ、Control Plane とは別の Vercel プロジェクトとして追加します（任意。B.4.3）。詳細な設定は B.4 を参照してください。

## B.1 環境構築手順

1. **Supabase（検証専用プロジェクト）**
   - プロジェクトを作成し、`DIRECT_DATABASE_URL`（direct / session 接続）を取得して export する。
   - migration を適用する。`supabase/migrations/` の migration は Supabase CLI で remote にも適用できる（適用履歴は `supabase_migrations.schema_migrations` に記録される）。

     ```bash
     export DIRECT_DATABASE_URL='postgresql://...'   # direct / session 接続（Pooler 不可）

     # 先に適用対象を確認してから適用する
     supabase db push --db-url "$DIRECT_DATABASE_URL" --dry-run
     supabase db push --db-url "$DIRECT_DATABASE_URL"
     ```

     `supabase link --project-ref <ref>` 済みなら `supabase db push --linked` でもよい（Supabase CLI の version によっては `--linked` の代わりに `--remote`。リポジトリの固定版は 2.122.0）。`--db-url` を使う場合、パスワードの特殊文字は URL エンコードする。
     既存プロジェクトへ `psql` で適用済みの場合は migration history が空なので、そのまま `db push` すると再適用を試みる。検証用の新規プロジェクトで実行するか、`supabase migration repair` で適用済み version を記録してから使う。
   - security advisor が 0 件であることを確認する（`supabase db advisors --db-url "$DIRECT_DATABASE_URL" --type security`）。
   - `supabase/config.toml` の `[api].schemas` に `control` を追加しない。

2. **Vercel（検証専用プロジェクト。PoC 必須なのは Control Plane のみ）**
   - Control Plane 用の Vercel プロジェクトを作成し、リポジトリを link する（`vercel link`）。Root Directory は `apps/control-plane`、Framework Preset は Other（Node Functions）、Node.js Version は 24.x（B.4.2）。
   - `apps/console` は PoC では不要。Console の UI も確認する場合だけ、別プロジェクトとして追加する（B.4.3）。
   - [運用手順](runbook.md#12-runtime-イメージの公開と切り替え)に従って Sandbox の custom image を公開する。
   - B.2 の環境変数を設定する（`vercel env add <NAME> production`）。
   - デプロイする（`vercel deploy` / PR 経由の preview）。
   - `apps/control-plane/vercel.json` の cron / queue 設定が反映されていることを確認する。

3. **OpenCode Go / GitHub**
   - OpenCode Go の検証用 API キーを用意する。
   - public テスト repo と、検証専用の private repo を用意する。private 用は read-only の fine-grained token（対象 repo 限定・最短期限）を使い、検証後に revoke する。
   - default branch と明示 ref（commit / branch）の両方を試せるようにする。

4. **Control Plane の疎通確認**

   ```bash
   export CONTROL_PLANE_URL='https://<your-vercel-url>'
   pnpm poc health --allow-remote
   # => ok: HTTP 200, status=ok
   ```

   API キー発行前でも `health` は実行できます。API キー発行後の総合確認は B.2.4 の `pnpm poc preflight --allow-remote` を使います。

## B.2 環境変数・secret 設定手順

### B.2.1 Vercel プロジェクトの環境変数（Control Plane 側）

`vercel env add <NAME> production` かダッシュボードで設定し、再デプロイします。詳細は `docs/runbook.md` §1.1 を参照してください。

| 変数 | 例 | 用途 |
| --- | --- | --- |
| `DATABASE_URL` | Supabase Supavisor Transaction Pooler | アプリ接続 |
| `DIRECT_DATABASE_URL` | Supabase direct / session 接続 | migration・運用 CLI（Vercel  Function では通常不要） |
| `API_KEY_PEPPER` | 十分長いランダム値 | API キー HMAC |
| `API_KEY_PEPPER_PREVIOUS` | 旧 pepper（rotation 中のみ） | 旧キーの受け入れ |
| `RUNTIME_TOKEN_SECRET` | 十分長いランダム値 | Runtime token HMAC |
| `CURSOR_SIGNING_SECRET` | `API_KEY_PEPPER` と別のランダム値 | 一覧 cursor 署名 |
| `SUPABASE_URL` / `SUPABASE_SECRET_KEY` | Supabase の URL / secret key | Realtime Broadcast（任意） |
| `OPENCODE_GO_API_KEY` | OpenCode Go のキー | egress brokering 元（Sandbox へ渡さない） |
| `GITHUB_TOKEN` | 必要な repository / 操作に限定した fine-grained token | Git と GitHub API の brokering 元 |
| `GITHUB_ALLOWED_REPOSITORIES` | `*:owner/repo` または `ownerId:owner/repo` | clone 許可リスト |
| `SANDBOX_IMAGE` | VCR のタグまたは digest 付き参照 | 新規 Sandbox の custom image |
| `SANDBOX_REGION` | `hnd1` | Sandbox region |
| `OPENCODE_VERSION` | `2.6.7` | 固定 version |
| `OPENCODE_DEFAULT_MODEL` / `OPENCODE_ALLOWED_MODELS` | `opencode-go/<model-id>` | 許可モデル |
| `IDLE_TIMEOUT_MS` / `TURN_TIMEOUT_MS` | `600000` / `3600000` | 初期タイムアウト |
| `MAX_CONCURRENT_RUNTIMES_PER_OWNER` | `1` | owner quota |

secret は Vercel の Environment Variables（必要なら Sensitive）に入れ、PR・ログ・チャットへ出さないでください。

`CONTROL_PLANE_URL` は Control Plane の環境変数として設定しません。Runtime callback 用の URL は Vercel の system environment variable（Production は `VERCEL_PROJECT_PRODUCTION_URL`、Preview は `VERCEL_URL`）から自動導出されます。検証端末で `pnpm poc` が接続先として使う `CONTROL_PLANE_URL` とは別物です。

### B.2.2 検証端末の環境変数

```bash
export CONTROL_PLANE_URL='https://<your-vercel-url>'
export POC_API_KEY='co_...'          # B.2.3 で発行
export DIRECT_DATABASE_URL='postgresql://...'  # direct / session 接続（Pooler 不可）
export API_KEY_PEPPER='...'          # Vercel に設定したのと同じ値（B.2.3 で使用）
export OPENCODE_GO_API_KEY='...'     # 存在チェック用（CLI は値を使わない）
export GITHUB_TOKEN='...'            # 存在チェック用
```

`--api-key` より `POC_API_KEY`、`--base-url` より `CONTROL_PLANE_URL` を推奨します（プロセス一覧や履歴に残りにくい）。`pnpm poc` は `.env.local` / `.env` も読み込みます（`pnpm poc:verify` は読みません）。

### B.2.3 API キーの発行

検証用 Supabase の **direct 接続** と、Vercel に設定したのと同じ `API_KEY_PEPPER` を使います（B.2.2 で export 済みならそのまま実行できます）。

```bash
export DIRECT_DATABASE_URL='postgresql://...'
export API_KEY_PEPPER='...'   # Vercel と同じ値

pnpm poc key create --owner owner_poc_verify --name "PoC Verify Owner" --json
```

- 出力の `apiKey` は secret manager に保存し、`POC_API_KEY` として export する。
- 有効期限を短くする場合は `--expires-at 2027-01-01T00:00:00Z` を付ける。
- `pnpm poc key list --owner owner_poc_verify` で `keyId` / prefix / 有効期限 / revoke 状態を確認できる。
- 検証後は `pnpm poc key revoke --key-id <keyId>` で revoke する。

### B.2.4 環境確認

```bash
pnpm poc preflight --allow-remote
```

必須 env、optional な Vercel / Supabase / OpenCode 設定 env の有無、Control Plane health、`control` schema の存在を確認します（secret の値は表示されません）。remote へは `--allow-remote` を付けた場合だけ接続します。スキーマ不足時は B.1 の `supabase db push` で migration を適用してから再実行してください。

## B.3 PoC 検証手順

### Turn を送らずに Runtime を起動する

`CONTROL_PLANE_URL` と `POC_API_KEY` を設定してから実行します。手元でデバッグするために
Session を作成し、Drive の準備と Runtime の起動完了を待ちます。

```bash
# 新しい Session を作成して起動
pnpm poc start --allow-remote

# 既存 Session を起動
pnpm poc start --allow-remote --session ses_...

# GitHub のリポジトリを指定して新しい Session を作成
pnpm poc start --allow-remote --repository-url https://github.com/owner/repo --repository-ref main
```

出力に Session ID と Sandbox Session ID が表示されます。`--wait-ms` で待ち時間を変更でき、
`--json` で結果を JSON にできます。作成した Session は調査後に
`pnpm poc delete --allow-remote --session ses_...` で削除します。

新規 Session の ID を受け取った後に起動が失敗すると、`start` はその Session の削除を自動で依頼します。
Sandbox と Drive は Control Plane が非同期で回収します。削除依頼に失敗した場合は、表示された
`poc delete` コマンドで再試行できます。`start --session ses_...` は既存 Session と Drive を保持します。

`Owner concurrent Runtime quota exceeded` は同じ owner の同時起動枠（既定は 1）に達したときに
表示されます。その owner の不要な Runtime を停止し、停止完了後に起動を再試行します。

### Sandbox と Runtime の状態を照合する

```bash
pnpm poc ensure-state --allow-remote --session ses_...
```

Vercel 上の Sandbox と DB の Runtime を確認し、Sandbox の停止を確認できた場合は
同じ Runtime を `stopped` に更新します。Drive と会話は保持されます。
遷移中は `--wait-ms` の時間まで待ちます（既定 15000 ms）。実行中の Turn や異なる Sandbox が
ある場合は `blocked`、待ち時間内に遷移が終わらない場合は `pending` を返し、終了コードは 1 です。
`--json` で結果を取得できます。`stopped` から起動する場合は同じ Session ID で `poc start` を実行します。

### メッセージを送り、調査後に Session を削除する

```bash
# 起動時に表示された Session ID を指定
pnpm poc send --allow-remote --session ses_... --text '短く自己紹介してください'

# 調査が終わったら削除を依頼
pnpm poc delete --allow-remote --session ses_...
```

`send` はアシスタントのテキストを SSE で表示し、切断後は最後に受信した位置から
再接続します。`--wait-ms` で待ち時間を変更できます（既定 1800000 ms、最大 3600000 ms）。
OpenCode の reasoning イベント（`session.reasoning.delta` など）も受信し、`<thinking>` /
`</thinking>` で囲んで表示します（`--json` では出力しません）。
スクリプトから使う場合は
`pnpm --silent poc send ... --json` で、Turn の終端で状態と応答テキストを JSON に出力できます。
Turn が失敗・中断した場合は終了コード 1 になります。
`send` 中に Ctrl-C（SIGINT）すると、実行中の Turn に対して `POST /v1/sessions/{id}/abort` を送って
終了コード 130 で終了します。2 回目の Ctrl-C は即時終了します。
POST `/messages` の応答前に切断された場合に備え、未確定の `Idempotency-Key` を
`$POC_CLI_STATE_DIR`（既定は `$XDG_STATE_HOME` または `~/.local/state` 配下の
`cloud-opencode/poc-cli/send-attempts/<sessionId>.json`）に保存し、同じ入力の再実行では
同じキーを再利用して Turn の二重作成を防ぎます。Turn が受理されたか、サーバーから明確な
エラー応答があった場合は削除されます。
`--model provider/model` でその Turn のモデルを指定できます。プロバイダーからエラーの HTTP
ステータスや再試行までの時間が返された場合は、標準エラーに表示します。
`Model unavailable (provider.no-route)` は OpenCode がそのモデルの推論先を解決できなかった状態です。
`delete` は Control Plane が削除を受理した時点で終了します。Sandbox と Drive の削除は非同期です。

### 自動検証を実行する

```bash
# 1. credential なしの preflight / self-test
pnpm poc:verify --self-test
pnpm poc:verify --dry-run --json --out poc-preflight.json

# 2. リモート検証環境への最小 live 接続（read 系のみ・課金なし）
pnpm poc:verify --execute --allow-remote --stage poc1 \
  --json --out poc-live-basic.json

# 3. 破棄可能 Session で Turn / SSE / 冪等性 / stop / delete を検証（課金あり）
pnpm poc:verify --execute --allow-remote --stage all \
  --create-test-session --run-turn \
  --repository-url https://github.com/<owner>/<private-test-repo> \
  --repository-ref <commit-or-branch> \
  --wait-ms 180000 --cleanup-wait-ms 60000 \
  --json --out poc-live-turn.json

# 4. 手動項目の証跡を集める（C.1 の表）
pnpm poc db sessions --owner owner_poc_verify
pnpm poc db check --session ses_...

# 5. PoC-4 計測（C.2 の JSON を用意して集計）
pnpm poc:verify --dry-run --stage poc4 --measurements ./poc4-measurements.json \
  --json --out poc4-report.json

# 6. cleanup（remote の Control Plane には --allow-remote を付ける）
pnpm poc cleanup --allow-remote --session ses_... --key-id key_...
# API の DELETE が 404 / 401 でも DB 行が残る場合は --purge-rows を付ける
# （API キーの owner が異なる / Session が既に消えているケース）
pnpm poc cleanup --allow-remote --session ses_... --purge-rows
```

`--create-test-session` を付けない場合、Session 依存の自動チェックは skip になります。`--keep-resources` を付けると CLI は Session を削除しません（手動 cleanup 対象としてレポートに残ります）。

### 稼働中の Sandbox にシェルで接続する

ローカルで Vercel の [Sandbox CLI](https://vercel.com/docs/sandbox/sdk/cli) を用意し、対象の
Control Plane プロジェクトにアクセスできるアカウントでログインします。セッション ID は
PoC レポートの `common.session-access` で確認できます。

```bash
npm install -g sandbox
sandbox login
pnpm poc shell --session ses_... \
  --project cloud-opencode-control-plane --scope hskksk-6496s-projects
```

シェルは稼働中の Sandbox の `/vol` から始まります。リポジトリ初期化後の作業ディレクトリは
`/vol/workspace` です。`exit` で切断でき、接続時に Sandbox のタイムアウトは延長しません。
停止中なら Control Plane から Runtime を起動し、CLI の自動 cleanup で削除済みなら別の
検証用セッションを使います。

## B.4 Vercel デプロイ設定（PoC は Control Plane のみ / Console は任意）

PoC で必須なのは **Control Plane プロジェクト（`apps/control-plane`）1 つだけ**です。Console はブラウザ UI で確認したい場合に追加する任意のプロジェクトで、PoC の CLI 検証には不要です。

Console もデプロイする場合は、Console と Control Plane を**別々の Vercel プロジェクト**にデプロイします。1 プロジェクトに同居させると、ビルド設定・cron / Queue・Function 構成が衝突します。

### B.4.1 プロジェクト構成

| プロジェクト | Root Directory | Framework | 役割 | PoC での要否 |
| --- | --- | --- | --- | --- |
| Control Plane | `apps/control-plane` | Other（Node Functions） | 公開 API、Queue consumer、outbox dispatch、Reaper cron | **必須** |
| Console | `apps/console` | Next.js | ブラウザ UI。Control Plane API をサーバー側で中継 | 任意（UI 確認時のみ） |

Vercel の **Build & Development Settings** は次の値にします（コマンドは Root Directory が `apps/...` の状態で実行される前提）。

| 設定 | Control Plane | Console |
| --- | --- | --- |
| Framework Preset | `Other` | `Next.js` |
| Root Directory | `apps/control-plane` | `apps/console` |
| Install Command | 空欄（自動検出。明示するなら `pnpm install --filter @cloud-opencode/control-plane...`） | 空欄（自動検出。明示するなら `pnpm install --filter @cloud-opencode/console...`） |
| Build Command | 空欄（ビルド手順なし。`api/` の Functions は Vercel がビルドする。`Override` して空にするか、未設定のままにする） | `pnpm build`（`next build --webpack` を実行。`--webpack` 付きの package script を使うため既定の `next build` に任せない） |
| Output Directory | 空欄（既定。`public` はないので `.`。`dist` はローカルの `tsc` 出力なので指定しない） | 空欄（Next.js の既定 `.next`） |
| Development Command | `pnpm dev`（`tsx src/dev-server.ts`） | `pnpm dev`（`next dev --webpack`） |

両プロジェクト共通:

- **Node.js Version は 24.x**（`engines` が `>=24 <25`。22 では失敗する）。
- モノレポの install はリポジトリ root で行われる。`pnpm-workspace.yaml`・ルート `pnpm-lock.yaml`・`packages/contracts` がビルドから参照できること。Console は `@cloud-opencode/contracts` を `transpilePackages` するため、Root Directory 外のファイルを含める設定（Include source files outside of the Root Directory）が必要。
- 両プロジェクトが同じリポジトリを監視するため、**Ignored Build Step** を設定して関係ない変更でビルドしない（例: Console は `git diff --quiet HEAD^ HEAD -- apps/console packages/contracts`、Control Plane は `apps/control-plane packages`）。設定しないと、Console の変更で Control Plane も再デプロイされる。
- 環境変数を変更したら必ず Redeploy する。
- `NEXT_PUBLIC_*` には secret を置かない（ブラウザに露出する）。

### B.4.2 Control Plane プロジェクト（PoC 必須）

- Framework Preset は `Other`。Build Command は空欄（ビルド不要）、Output Directory は既定のまま、Install Command は空欄（自動検出）にする。`Development Command` は `pnpm dev`（`vercel dev` では使われるが、cron / Queue / Sandbox はエミュレートされない）。
- `apps/control-plane/vercel.json` の `functions.experimentalTriggers`（Queue `control-operations`）と `crons`（`/api/outbox/dispatch`・`/api/cron/reaper` を日次 `0 0 * * *`）は、**このプロジェクトだけ**に適用される。Console プロジェクトには置かない。
- Vercel Hobby は cron が 1 日 1 回までのため、PoC の検証環境では cron を日次にしている。その結果、outbox 再送と Reaper の自動回復は 1 日 1 回まで遅延する（依存する検証は C.1 で Pending 扱い）。Pro プランで検証する場合は `vercel.json` の schedule を `* * * * *` に戻す。Queue / Sandbox もプラン要件がある（Sandbox は有料）。検証用プランで確認する。
- Function の region は Sandbox の region（既定 `hnd1`）と近づける。Console も同じ region が望ましい。
- Vercel Sandbox / Drive / Snapshot / Queue を使うのは Control Plane だけ。OIDC token は Vercel 上で自動付与される。
- `SUPABASE_SECRET_KEY`・`API_KEY_PEPPER`・`RUNTIME_TOKEN_SECRET`・`OPENCODE_GO_API_KEY`・`GITHUB_TOKEN` は**このプロジェクトだけ**に設定する。Console には渡さない。
- `DATABASE_URL` は Supabase の Transaction Pooler、`DIRECT_DATABASE_URL` は migration / 運用 CLI 用の direct 接続（Function では通常不要）。Pooler 利用時も `packages/db` が `prepare: false` で接続する。

### B.4.3 Console プロジェクト（任意・UI 確認時のみ）

- Framework Preset は Next.js。Root Directory は `apps/console`。Build Command は `pnpm build`（`next build --webpack`）、Output Directory は空欄（`.next`）、Install Command は空欄（自動検出）、Development Command は `pnpm dev`（`next dev --webpack`）にする。`apps/console/README.md` の Vercel 設定も参照する。
- 環境変数:

  | 変数 | 内容 |
  | --- | --- |
  | `AUTH_URL` | Console の公開 URL（`https://...`、パス・末尾スラッシュなし）。割り当てた URL と完全一致させる |
  | `AUTH_SECRET` | NextAuth の暗号化鍵（`openssl rand -base64 32`） |
  | `AUTH_GITHUB_ID` / `AUTH_GITHUB_SECRET` | GitHub OAuth App。callback は `${AUTH_URL}/api/auth/callback/github` |
  | `CONSOLE_GITHUB_USER_IDS` | ログインを許可する GitHub の数値 user ID（カンマ区切り） |
  | `CONSOLE_CONTROL_PLANE_URL` | Control Plane の URL（検証環境） |
  | `CONSOLE_CONTROL_PLANE_API_KEY` | Console が使う owner の公開 API キー |

- Console は Control Plane を**サーバー側で中継**する（`/api/control/*`）ため、ブラウザから Control Plane への CORS 設定は不要。中継の `maxDuration` は 60 秒、SSE は最大 55 秒で切れる。Control Plane 側の期限と合わせて実測する。
- Preview はデプロイごとに URL が変わる。`AUTH_URL` を固定するため、Preview に安定したブランチ URL を割り当てる。GitHub OAuth App の callback URL も同じ URL に合わせる（Production 用と Preview 用は別 App にする）。
- Vercel の Deployment Protection を有効にすると OAuth callback や Console の URL も保護される場合がある。Preview の保護設定と `AUTH_URL` を確認する。
- Production / Preview / Development で環境変数を分け、Preview が誤って本番 Control Plane を指さないようにする。

### B.4.4 デプロイ順

1. Supabase プロジェクトへ migration を適用（B.1）。
2. Control Plane プロジェクトの環境変数を設定してデプロイし、`GET /v1/health` を確認（B.2.4 の `pnpm poc preflight --allow-remote` でも確認可）。
3. 検証用 API キーを発行する（B.2.3）。**ここまでで PoC（B.3 の検証）を実行できます。** Console を使わない場合は 4〜6 を飛ばして 7 へ進んでください。
4. （Console を出す場合のみ）Console 用の owner / キーも用意する（`pnpm poc key create`）。
5. （Console を出す場合のみ）Console プロジェクトに `CONSOLE_CONTROL_PLANE_URL` と `CONSOLE_CONTROL_PLANE_API_KEY` を設定してデプロイ。
6. （Console を出す場合のみ）GitHub OAuth App の callback URL を確定 URL に設定し、Console にログインして health / sessions を確認。
7. PoC 実行後は B.3 の検証、`pnpm poc cleanup`、Vercel 管理画面での Sandbox / Snapshot / Drive 残存確認を行う。

`vercel dev` は Functions をローカルでエミュレートするが、cron・Queue・Sandbox / Drive はエミュレートしない。それらを含む検証はデプロイした検証環境で行う。

---

# C. 共通: 検証項目と結果の扱い

## C.1 PoC 別の確認項目・合格基準

表の「自動」は `--execute` で CLI が HTTP/SSE により自動判定するもの、「ファイル」は `--measurements` の内容で判定するもの、「手動」は CLI が判定せず `manual` として残すものです。手動項目は証跡（ログ・スクリーンショット・コマンド出力の要約）を結果記録へ添付し、CLI の pass と混同しないでください。

> **Hobby 日次 cron での Pending 項目**
> 検証環境の Vercel は Hobby のため、`apps/control-plane/vercel.json` の cron を日次（`0 0 * * *`）にしている。outbox 再送（`/api/outbox/dispatch`・Reaper の stale outbox 再投入）と Reaper の毎分自動回復に依存する PoC-2 / PoC-3 の項目は未実施（**Pending**）として記録する。Pro プランへ上げるか、エンドポイントを手動実行して検証した場合は Pending を解除する。

### C.1.1 共通（全 PoC の前提）

| check ID | 種別 | 合格基準 |
| --- | --- | --- |
| `common.health` | 自動 | 認証なし `GET /v1/health` が 200 かつ `status=ok`。 |
| `common.auth-required` | 自動 | 認証なし `GET /v1/sessions` が 401 かつ problem code `UNAUTHORIZED`。 |
| `common.authenticated-read` | 自動 | `POC_API_KEY` で `GET /v1/sessions` が 200、`items` が配列。 |
| `common.session-access` | 自動 | `--create-test-session` で 201 と `ses_...` を取得、または `--session-id` で 200 を取得。 |
| `common.live-runner` | 自動 | live suite が例外で中断せず完了し、cleanup が試行された。個別チェックの fail は別途集計される。 |

### C.1.2 PoC-1: Runtime / Volume / OpenCode の垂直検証

| check ID | 種別 | 確認内容・合格基準 |
| --- | --- | --- |
| `poc1.volume-binding` | 自動 | Session の `volume.provider` が `vercel_drive` で、volume id が存在する。 |
| `poc1.opencode-session` | 自動（`--run-turn` 必要） | completed Turn 後に `GET /v1/sessions/:id` の `opencodeSessionId` が非空。 |
| `poc1.history-read` | 自動（`--run-turn` 必要） | `GET /v1/sessions/:id/messages` が 200 で 1 件以上の履歴を返す。 |
| `poc1.stop-resume` | 自動（`--create-test-session --run-turn` 必要） | 終端 Turn 後に Runtime を stop → journal 再購読 → start し、同じ `opencodeSessionId` と 1 件以上の履歴が残る。 |
| `poc1.drive-layout` | 手動 | Runtime 内で `/vol`、`/vol/.runtime-agent/meta.json`、`/vol/workspace`、`opencode debug paths` を確認。必須データが Volume 外にないこと。 |
| `poc1.sqlite-durability` | 手動 | 正常停止と強制停止／crash を比較し、OpenCode SQLite の WAL・lock・fsync・整合化の実挙動を記録。破損時は復旧手順も記録。 |
| `poc1.github-clone` | 手動（`GITHUB_TOKEN` 必要） | public repo と検証用 private repo を default branch および明示 ref で clone できる。clone 成否と時間を記録。 |
| `poc1.credential-isolation` | 手動（provider credential 必要） | Sandbox の env / process / file / egress を検査し、実 credential が存在しない。brokered credential または proxy のみ。 |
| `poc1.opencode-go-inference` | 手動（`OPENCODE_GO_API_KEY` 必要） | 許可 model list を確認し、OpenCode Go で 1 Turn 推論が成功。使用 model と latency を記録。 |
| `poc1.opencode-go-usage-limit` | 手動（`OPENCODE_GO_API_KEY` 必要） | 利用上限／quota エラーを auth・transient・model・server error と区別して記録。CLI の分類関数は self-test 済み。 |
| `poc1.image-drive-restore` | 手動 | 停止後に custom image から Sandbox を再作成し、同じ Drive の OpenCode Session / workspace を参照できる。 |
| `poc1.opencode-v2-contract` | 手動 | 固定した OpenCode V2 fixture / contract test が passing。CLI version を契約試験なしに上げない。 |
| `poc1.git-submodule-lfs` | 手動 | submodule / LFS / clone 後の Git 操作が対象外であること、または追加設計の必要性を記録。 |
| `poc1.tool-policy` | 手動 | form/question、外部 MCP、任意 package install の拒否／制限と許可 domain・tool を確認。 |

**PoC-1 合格基準（まとめ）**: private GitHub repo を clone し OpenCode Go で 1 Turn が完了する。停止・再開後も同一 OpenCode Session / 履歴 / workspace を参照できる。Volume 外に必須データがなく、Sandbox 内に実 credential がない。brokering と SQLite 実挙動が記録されている。自動チェックだけでは不十分なため、手動項目の証跡が必須です。

### C.1.3 PoC-2: Turn・journal・再接続

| check ID | 種別 | 確認内容・合格基準 |
| --- | --- | --- |
| `poc2.turn-sse-terminal` | 自動（`--run-turn` 必要） | `POST /messages` の `Accept: text/event-stream` が `turn.accepted` で始まり、終端イベントをちょうど 1 回返し、`GET /turns/:id` の終端 status と一致する。 |
| `poc2.sse-reconnect` | 自動（`--run-turn` 必要） | accepted 直後にストリームを切断し、途中でも再接続して `Last-Event-ID` で継続。統合した公開 seq が `0..lastSeq` で重複・欠番なし、`turn.lastSeq` と一致。 |
| `poc2.terminal-cursor` | 自動（`--run-turn` 必要） | 終端後に `Last-Event-ID: lastSeq-1` で再接続すると、seq `lastSeq` の終端イベントだけが返る。 |
| `poc2.runtime-stopped-journal` | 自動（`--create-test-session --run-turn` 必要） | CLI 作成 Session で Runtime を stop し、`stopped` 待機後に journal 全体が 200・連続 seq で再購読できる。 |
| `poc2.stream-continue` | 自動（観測時のみ） | `stream.continue` が SSE id なし、有効な `afterSeq`、単調非減少、かつ `afterSeq` が最後に配信した journal seq と一致する。観測できない場合は skip（偽の pass にしない）。 |
| `poc2.journal-ttl-410` | 手動 | `JOURNAL_TTL_HOURS` を短くした検証環境または TTL 経過後、期限切れ journal が 410 `JOURNAL_EXPIRED` になる。 |
| `poc2.agent-restart-reconnect` | 手動 | Turn 中に runtime-agent を再起動（または spool 再接続を強制）し、`Last-Event-ID` で再接続後に公開 seq の重複・欠番がなく終端が 1 回だけになる。 |
| `poc2.function-interruption` | 手動（**Pending**: Hobby 日次 cron のため未実施） | Function を中断させても、同じ Turn が Runtime 側で継続し、単一の終端に収束する。outbox 再送 / Reaper の lease 回復に依存する。 |
| `poc2.event-overflow-resync` | 手動 | `/api/event` の overflow、spool 再送、durable log 再同期、検出時の `journal_sync_failed` を実証する（§23 #5）。 |
| `poc2.journal-cost-index` | 手動 | 全 event 保存の DB 書き込み量・index サイズ・料金を計測し、batch / delta coalescing / partition の必要性を判断する（§23 #7）。 |
| `poc2.realtime-fallback` | 手動 | Realtime 切断時に DB polling が 2 秒以内に補完し、event 欠落がない（§23 #8）。 |

**PoC-2 合格基準（まとめ）**: accepted 直後・delta 途中・終端直前・agent 再起動後の切断で、保持範囲内に重複 seq / 欠番がない。Runtime 停止中も同じ journal を再購読でき、期限切れは必ず 410。Function 中断後も同じ Turn が継続する。CLI の live 再接続は公開 SSE と journal cursor を使う自動検証であり、実際のネットワーク断・agent 再起動・TTL 経過は手動または fault injection で補完してください。

**PoC-2 Pending（Hobby 日次 cron）**: outbox 未 publish / stale outbox の再送（`/api/outbox/dispatch`・Reaper）と、Function 中断後の lease / Turn 回復（`poc2.function-interruption`）は毎分 cron 前提のため未実施（Pending）。Pro プランまたは手動実行で検証する。

### C.1.4 PoC-3: ライフサイクルと故障試験

| check ID | 種別 | 確認内容・合格基準 |
| --- | --- | --- |
| `poc3.idempotency-replay` | 自動（`--run-turn` 必要） | 完了 Turn と同じ本文・同じ `Idempotency-Key` で再送すると 202 で同じ Turn ID が返る。新規 Turn ができた場合は fail（可能なら abort を試みる）。 |
| `poc3.tombstone-cleanup` | 自動（`--create-test-session` 必要） | CLI 作成 Session の DELETE 後、GET が 200 かつ `phase=deleting`（既定。tombstone は `REAPER_TOMBSTONE_RETENTION_MS`（既定 30 日）保持後に Reaper が物理削除）または 404（保持期間経過済み）になる。`deleting` 以外の phase や想定外 status は fail。 |
| `poc3.abort-complete-race` | 手動 | abort と完了を競合させ、単一終端・重複 event なし・正しい cleanup に収束する。 |
| `poc3.send-stop-race` | 手動 | 送信と Runtime stop を競合させ、409 `SESSION_BUSY` / `RUNTIME_STOPPING` の挙動と orphan Turn 不在を確認。 |
| `poc3.delete-start-reaper-race` | 手動（**Pending**: Hobby 日次 cron のため未実施） | delete / start / Reaper を競合させ、`deleting` 不変・状態収束・orphan resource 不在を確認。 |
| `poc3.callback-faults` | 手動 | callback の欠落・重複・遅延を注入し、二重終端・状態巻き戻りがないことを確認。 |
| `poc3.queue-duplication` | 手動 | Queue 再配信で operation の冪等性が保たれ、状態遷移が一度だけ起きることを確認。 |
| `poc3.sandbox-crash` | 手動（**Pending**: Hobby 日次 cron のため未実施） | Turn 中に Sandbox を kill し、`runtime_crashed` / failed 終端・回復状態・二重 prompt なしを確認。Reaper の heartbeat 監視に依存する。 |
| `poc3.prompt-result-unknown` | 手動（**Pending**: Hobby 日次 cron のため未実施） | prompt 結果不明時に、別 message ID の二重送信をせず、reconciliation が収束することを確認。Reaper の reconcile deadline 処理に依存する。 |
| `poc3.operation-unknown-reconcile` | 手動（**Pending**: Hobby 日次 cron のため未実施） | provider 副作用後の operation 不明を注入し、reconcile が冪等に収束することを確認（§23 #9）。Reaper の stale operation / lease 回復に依存する。 |
| `poc3.forced-delete-cleanup` | 手動（**Pending**: Hobby 日次 cron のため未実施） | 強制削除後に Vercel / Queue 側で Sandbox・Snapshot・Drive・operation が残っていないことを確認。Reaper の停滞 delete 再登録に依存する。 |
| `poc3.owner-isolation` | 手動 | 別 owner の API キーで read / update / delete / events が拒否され、データが混在しないことを確認。 |

**PoC-3 合格基準（まとめ）**: Idempotency 再送で Turn が一意。abort/complete、send/stop、delete/start/Reaper の競合で状態が収束する。callback 欠落・重複・遅延、Queue 重複、Sandbox crash で二重終端や状態巻き戻りがない。prompt 結果不明時に盲目的な二重送信をしない。強制削除後に外部 resource と課金対象が残らない。CLI の自動チェックは冪等再送と API 上の deleting tombstone 確認のみで、外部 resource の完全な不在確認は手動です。

**PoC-3 Pending（Hobby 日次 cron）**: Reaper の定期回復 / stale delete 再登録に依存する `poc3.delete-start-reaper-race`・`poc3.sandbox-crash`・`poc3.prompt-result-unknown`・`poc3.operation-unknown-reconcile`・`poc3.forced-delete-cleanup` は未実施（Pending）。Pro プランまたは手動実行で検証する。

### C.1.5 PoC-4: 性能・料金計測

| check ID | 種別 | 確認内容・合格基準 |
| --- | --- | --- |
| `poc4.latency-stats` | ファイル（live 計測も合算） | 必須 7 指標すべてに 1 件以上の実測があり、`p50` / `p95` / `max` が算出される。 |
| `poc4.resource-usage` | ファイル | Drive / Snapshot / Sandbox / DB / Realtime / OpenCode Go の 6 サービスすべてに usage がある。 |
| `poc4.cost-estimate` | ファイル | 6 サービスすべてに `costUsd` があり、合計既知コストと不足サービス一覧が算出される。未入力は未計測扱い。 |
| `poc4.mvp-recommendations` | ファイル | 必須 7 指標と 6 サービスの usage が揃い、`mvpRecommendations` が `provisional` として生成される。 |
| `poc4.manual-provider-billing` | 手動（`OPENCODE_GO_API_KEY` 必要） | 最新の Vercel / Supabase / OpenCode Go の料金表・請求・利用上限と実測値を突合する。 |

**PoC-4 合格基準（まとめ）**: cold / warm start、clone、停止、再開、event 遅延、再接続時間の `p50/p95/max` を取得し、Drive / Snapshot / Sandbox / DB / Realtime / OpenCode Go の利用量と料金を記録。idle timeout、Turn timeout、batch、SLO、quota の推奨値を根拠付きで確定する。CLI はファイル入力の集計と暫定 SLO 式のみを提供し、実測値や料金を自動収集・捏造しません。

## C.2 計測ファイル（PoC-4 用）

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

## C.3 MVP 値の決定手順

1. まず `--measurements` に実測 7 指標と 6 サービスの利用量を入れ、`--dry-run --stage poc4 --json --out ...` で `p50/p95/max` を確認します。全指標が揃うと `mvpRecommendations.status` が `provisional` になります。
2. SLO は暫定式 `ceil(p95 * 1.5)` を出発点にします。実測のばらつき・リトライ・ユーザー体感を確認し、必要なら手動で引き上げ／引き下げて `docs/design/operations.md` に記録します。この式は最終合意ではありません。
3. `idleTimeoutMs`（初期 600,000 ms）は、`resumeMs` の p95 と Sandbox の idle 課金、warm start の成功率を比較して決定します。`turnTimeoutMs`（初期 3,600,000 ms）は `turnDurationMs` の分布と最大 Runtime 寿命から決定します。短くする場合は失敗 Turn の再実行コストも考慮します。
4. event batch（初期 25 ms / 100 events / 256 KiB）は、イベント遅延と Postgres 書き込み量（`journal-cost-index` の実測）を見て調整します。DB 書き込みが支配的なら batch を大きく、遅延が支配的なら小さくします。
5. quota（初期 `MAX_CONCURRENT_RUNTIMES_PER_OWNER=1`）は、Sandbox の同時起動数・メモリ・課金上限と、owner ごとの同時利用要件から求めます。
6. 決定した値と根拠を C.5 のテンプレートへ記録し、変更した環境変数を検証環境へ反映します。

## C.4 §23 残リスクの扱い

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

## C.5 結果記録テンプレート

検証ごとにコピーして記入してください。数値を捏造せず、未実施は「未検証」、時刻・単位・料金の基準日を明記します。

```markdown
# PoC 検証結果（YYYY-MM-DD）

## 環境・実行情報
- 実施者:
- 構成: ローカル完結 / Vercel + Supabase remote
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
