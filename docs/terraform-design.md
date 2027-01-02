# Terraform によるインフラ管理設計

更新日: 2026-12-26 ／ 対象: `apps/control-plane`、`apps/console`、`supabase/` の本番インフラ ／ 導入計画: [terraform-plan.md](terraform-plan.md) ／ 手順: [Terraform 運用ガイド](../infra/terraform/README.md)

## 1. 目的と範囲

Vercel の 2 アプリ（Control Plane / Console）と Supabase プロジェクトの設定を Terraform で宣言的に管理し、Terraform Cloud（HCP Terraform）で state を一元管理する。手作業による設定変更や環境ごとの差分を減らし、変更内容をレビュー可能にする。
共通の判断基準は [Terraform インフラ管理ポリシー](https://github.com/hskksk/hskksk-infrastructure/blob/main/docs/terraform-policy.md) に従う。

### 1.1 Terraform で管理するもの

| 対象 | 主なリソース | 内容 |
| --- | --- | --- |
| Vercel Control Plane | `vercel_project`、`vercel_project_environment_variable` | プロジェクト設定、本番環境の環境変数 |
| Sandbox のイメージリポジトリ | `vercel_vcr_repository` | 既存の `cloud-opencode-runtime` の取り込みと `SANDBOX_IMAGE` の参照先 |
| Vercel Console | `vercel_project`、`vercel_project_environment_variable` | プロジェクト設定、本番環境の環境変数 |
| Vercel 共通 | 必要に応じて project domain / deployment protection | ドメイン、Preview 保護などのプロジェクト付帯設定 |
| Supabase | `supabase_project`、`supabase_settings` | プロジェクトのメタデータ、API / database / network / pooler / storage などのプラットフォーム設定、SSL 強制 |

Preview 環境の環境変数は、安定した Preview URL と OAuth callback が決まってから別タスクで追加する。初回導入では Production を正とする。

### 1.2 Terraform で管理しないもの

| 対象 | 管理方法 | 理由 |
| --- | --- | --- |
| アプリケーションコードとビルド設定 | リポジトリのコード、`package.json`、`vercel.json` | ルーティング、Queue trigger、outbox の Vercel cron は `apps/control-plane/vercel.json` を正とする |
| Sandbox イメージの内容とタグ | GitHub Actions の `Runtime image` workflow | ビルドと push をアプリの変更に合わせて行う |
| Supabase の schema、role、RLS、policy、index、制約 | `supabase/migrations/*.sql` と Supabase CLI | アプリのリリースと migration 履歴で管理する。Terraform から DDL を実行しない |
| ローカル Supabase 設定とテスト | `supabase/config.toml`、`supabase/tests/` | 開発環境の設定であり、本番 API とは独立している |
| Supabase API key の作成・失効 | Supabase Dashboard / CLI（初回導入では手動） | secret の state 混入とローテーション手順を避ける。必要になれば write-only 対応後に追加する |
| scoped Reaper のスケジュールと Vault | Supabase `pg_cron` / `pg_net` / Vault | 毎分 POST と Vault の値は [runbook](runbook.md#scoped-reaper-の毎分実行) に従う。Vercel の `REAPER_CRON_SECRET` は write-only で管理する |
| セッションごとの Sandbox / Drive / Queue | アプリが実行時に作成 | 実行時に増減するデータプレーンであり、永続化された `control` schema の状態が正である |
| GitHub Actions の secret / 変数 | GitHub リポジトリ設定 | 認証情報を Terraform state へ持ち込まない |

## 2. 管理境界と原則

1. **既存リソースは作成せず import する。** 本番の Vercel プロジェクトと Supabase プロジェクトはすでに存在する。Terraform は取り込み後に設定差分だけを管理し、`lifecycle { prevent_destroy = true }` を付ける。replace は適用しない。意図した削除は対象と復旧手順を PR でレビューする。
2. **1 つの設定項目に 1 つの管理元を置く。** Vercel の環境変数は `vercel_project` のインライン `environment` ではなく、個別の `vercel_project_environment_variable` だけを使用する。Terraform が管理しない環境変数はダッシュボードに残し、Terraform から削除しない。
3. **秘密情報をリポジトリと state に置かない。** 秘密になり得る値は Terraform の write-only 引数と ephemeral 変数で渡す。write-only に対応しない項目は Terraform で管理せず、外部の secret 管理下に置く。
4. **データベースのスキーマとプラットフォーム設定を分離する。** Terraform は Supabase のプロジェクトとAPI 設定だけを扱い、`supabase/migrations/` の適用順序や履歴には干渉しない。
5. **手動変更と Terraform の drift を検出する。** ダッシュボードでの変更は次の plan で差分として確認し、恒久的な変更ならコードに取り込む。秘密情報として hash しか返らない設定は drift 検出できないため、Terraform 管理対象から外す。

## 3. Terraform Cloud の構成

### 3.1 ワークスペース

| 項目 | 値 |
| --- | --- |
| Terraform Cloud 組織 | `hskksk` |
| Terraform Cloud プロジェクト | `cloud-opencode`（新規に作成） |
| ワークスペース | `cloud-opencode-prod` |
| 実行方式 | CLI-driven（実行はローカル、state はリモート保存） |
| Execution Mode | Local |
| Terraform バージョン | 1.17.3（CLI と CI も同じバージョン） |
| Auto-apply | 無効 |
| state のロック | Terraform Cloud の自動ロック |
| state のバックアップ | Terraform Cloud の state 履歴 |

共通ポリシーの既定では VCS-driven workflow と Remote 実行を使い、PR の speculative plan と追跡ブランチのマージ後の run を HCP Terraform で実行する。このスタックは §4.2 の Local 実行の例外を使う。Vercel / Supabase の API token は操作者の環境変数で渡すため、操作者が CLI で PR の plan を作り、マージ後に確認した plan を手動で apply する。Terraform Cloud では state、ロック、履歴を管理する。

### 3.2 設定例

`infra/terraform/prod/versions.tf` に空の `cloud {}` を置く。接続先は `TF_CLOUD_ORGANIZATION`、`TF_CLOUD_PROJECT`、`TF_WORKSPACE` で渡す。HCP Terraform の UI または API で既存 workspace を確認し、スタック専用の `.env` を読み込んでから `terraform init` する。

```hcl
terraform {
  required_version = "= 1.17.3"

  cloud {}
}
```

操作者は `terraform login` または `TF_TOKEN_app_terraform_io` で認証する。CI では `terraform fmt -check -recursive`、`terraform init -backend=false`、`terraform validate` を認証なしで実行する。操作手順は [Terraform 運用ガイド](../infra/terraform/README.md#初期化と検証) に記載する。

### 3.3 環境とディレクトリ

初回は本番環境だけなので、環境ごとに独立したルートモジュールを置く。モジュール抽出は staging など 2 つ目の環境を作るときに検討し、最初から過剰に抽象化しない。

```text
infra/terraform/
  README.md                 # 認証、Terraform Cloud 接続、plan / apply 手順
  prod/
    versions.tf             # required_version、cloud、required_providers
    providers.tf            # vercel / supabase provider、team 設定
    .env.example            # HCP Terraform の接続先キー
    .terraformignore        # Remote 実行のアップロード除外
    variables.tf            # 入力値と ephemeral 変数
    vercel_control_plane.tf
    vercel_console.tf
    supabase.tf
    outputs.tf              # 秘密値を含まない出力だけ
    imports.tf              # import ブロック（または CLI import の記録）
```

- `.terraform.lock.hcl` は Linux と macOS のハッシュを含めてコミットする。state、plan、tfvars、override、資格情報は `.gitignore` と `.terraformignore` で除外する。
- provider のバージョンは `required_providers` で固定し、採用時に検証したバージョンを使う。Vercel provider は write-only 環境変数と `sensitive` の明示に対応するバージョン、Supabase provider は `database_password_wo` と `supabase_settings` に対応するバージョンを前提とする。
- state をローカルへコピーしない。調査で `terraform state pull` を使う場合も、秘密値が含まれ得る出力をログやチャットへ出さない。

## 4. Vercel の管理設計

### 4.1 プロジェクト設定

| プロジェクト | `root_directory` | `framework` | Git 接続 |
| --- | --- | --- | --- |
| Control Plane | `apps/control-plane` | Next.js 以外（未指定） | `hskksk/cloud-opencode`、production branch は `main` |
| Console | `apps/console` | `nextjs` | `hskksk/cloud-opencode`、production branch は `main` |

プロジェクトは既存のものを import し、実際の設定と一致させてから管理する。`git_repository` を Terraform に書くと既存の Git 連携を再設定する可能性があるため、import 直後に plan で差分を確認する。provider が対応していない設定（Node.js バージョンなど、provider schema にない項目）は Terraform で無理に扱わず、ダッシュボード側の設定として残す。

`apps/control-plane/vercel.json` の rewrite、`experimentalTriggers`、outbox cron はリポジトリを正とする。Reaper は Supabase の毎分 POST から Queue に登録される。Vercel のプロジェクト設定を Terraform から変更すると再デプロイや再リンクが起こり得るため、適用は低トラフィックの時間帯に行い、適用後に health、Queue、outbox cron と Reaper の完了を確認する。

### 4.2 環境変数の管理

環境変数は `vercel_project_environment_variable` を 1 変数ずつ定義する。`target` はまず `["production"]` とし、Preview 用は後から別リソースで追加する。同じキーで `target` が重複するリソースを作ると設定が競合するため、Production と Preview で値が違う場合は target を分けて定義する。

- **秘密値**: `sensitive = true` とし、`value_wo` + `value_wo_version` を使う。外部から必要な値は `ephemeral = true` の Terraform 変数で渡す。Supabase の API キーは Management API の ephemeral リクエストから取得する。`value_wo_version` は state に残るため、ローテーション時にインクリメントして適用する。
- **非秘密の設定値**: `value` と `sensitive = false` を使う。値は Git の対象外のスタック専用 tfvars または環境変数で渡す。
- **import**: 既存の sensitive な環境変数は import 後に値が `null` になる。`write-only:` プレフィックス付きの ID で import し、初回 apply 前に現在の値を正しい ephemeral 変数へ設定する。初回 apply では値が一致していても更新が発生し得るため、値を取り違えないよう事前に照合する。

#### Control Plane の環境変数

`docs/runbook.md` §1.1 と `.env.example` を正とする。Terraform 管理対象は次のとおり。

- **秘密値**: `DATABASE_URL`、`SUPABASE_SECRET_KEY`、`API_KEY_PEPPER`、`API_KEY_PEPPER_PREVIOUS`（ローテーション期間のみ）、`CURSOR_SIGNING_SECRET`、`RUNTIME_TOKEN_SECRET`、`OPENCODE_GO_API_KEY`、`GITHUB_TOKEN`、`REAPER_CRON_SECRET`
- **非秘密の設定値**: `SANDBOX_IMAGE`（VCR リポジトリの `url` から構成する）
- **管理しない値**: `SUPABASE_URL`（Vercel の Supabase Integration が供給する）、`CONTROL_PLANE_URL`（Vercel の system environment variable から自動導出する）、Vercel が自動設定する変数

`SUPABASE_URL` をすでに取り込んでいた場合は、Vercel の値を残して state から外す。`DATABASE_URL` は Supabase provider の `supabase_pooler` で得た Transaction Pooler と、既存のアプリ用 LOGIN ロールから組み立てる。`SUPABASE_SECRET_KEY` は既存キーの UUID を指定して取得する。`supabase_apikey` と `supabase_apikeys` はキーの実値を state に保存するため、発行・失効は Supabase で行い、キーの取得には ephemeral リクエストを使う。

`vercel_project_environment_variable.sandbox_image` は `vercel_vcr_repository.sandbox.url` に `:latest` を付けた値を Production に設定する。未取り込みの既存の `SANDBOX_IMAGE` は一度 `terraform import` で取り込む。旧 Terraform アドレスは `moved` で引き継ぐ。リポジトリには `prevent_destroy = true` を付け、イメージの公開は GitHub Actions が担う。[Runtime image workflow](../.github/workflows/runtime-image.yml)

Sandbox リージョンは Control Plane の TypeScript 定数 `kix1` とし、`GITHUB_ALLOWED_REPOSITORIES` は Vercel で管理する。旧 `control_plane_config` の変数は Vercel の設定を保持して state から外す。

`CURSOR_SIGNING_SECRET` と `RUNTIME_TOKEN_SECRET` は `generate = true` のときに ephemeral `random_password` で個別に生成し、Vercel へ write-only で渡す。既存の値は初回取り込みで維持し、生成方式への切り替えは `version` を進めて行う。ローカル CLI の API キー発行では現行の `API_KEY_PEPPER` を使う。現行の pepper とローテーション中の旧 pepper は引き続き ephemeral 入力で渡す。

Turn の期限（25 分）、Sandbox の期限（30 分）と停止後の保持期間（8 日）、TTL、rate limit、quota、worker、relay、Reaper とモデル設定は [Control Plane の TypeScript 定数](../apps/control-plane/src/config.ts) を正とする。既定モデルは `opencode/big-pickle` とし、空の許可リストで追加のモデル制限をかけない。OpenCode のバージョンは Runtime image と共有する。取り込み済みの旧環境変数は Vercel 上の値を残して state から外す。引き続き管理する変数は `moved` で state を引き継ぐ。

#### Console の環境変数

`apps/console/README.md` と `.env.example` を正とする。本番の GitHub OAuth App と Control Plane API key を使う。

- **秘密値**: `AUTH_SECRET`、`AUTH_GITHUB_SECRET`、`CONSOLE_CONTROL_PLANE_API_KEY`
- **非秘密の設定値**: `AUTH_URL`、`AUTH_GITHUB_ID`、`CONSOLE_GITHUB_USER_IDS`、`CONSOLE_CONTROL_PLANE_URL`
- **Preview 用**: Preview 専用の OAuth App、安定した Preview URL、検証専用の Control Plane API key を使う。Production の値と混ぜない。`FORCE_CONSOLE_MOCK` はコード側のフラグであり、Terraform の環境変数としては管理しない。

### 4.3 ドメインと保護設定

カスタムドメインや deployment protection を設定する場合は、`vercel_project_domain`、`vercel_project_deployment_protection` などの専用リソースで管理する。プロジェクト本体と保護設定を同じ `vercel_project` に混在させると競合しやすいため、プロバイダの案内に合わせてどちらかに一本化する。初回導入では既存設定を import し、変更が必要な項目だけを管理する。

## 5. Supabase の管理設計

### 5.1 プロジェクト

`supabase_project` を既存の本番プロジェクト ref で import する。新規プロジェクトを作る場合だけ、設計 D-20 に従って東京リージョン（`ap-northeast-1`）を指定する。既存プロジェクトのリージョン、組織、名前は変更しない。

データベースのパスワードは `database_password`（state に平文保存）ではなく、`database_password_wo` と `database_password_wo_version` を使い、ephemeral 変数から渡す。既存プロジェクトの import 時は現在のパスワードを設定して適用する。初回の version 登録では provider が設定値を API に再送する。現行パスワードを安全に照合し、ローテーションを含まないことを確認してから適用する。プロジェクトには `prevent_destroy = true` を付ける。

### 5.2 設定カテゴリ

`supabase_settings` はカテゴリごとに JSON を丸ごと API へ送る。import の plan では全カテゴリを読み込み、適用後はコードに記載したカテゴリを管理する。事前に API が返す設定に秘密値がないことを照合する。初回導入では次の範囲にする。

| カテゴリ | 管理方針 | 注意点 |
| --- | --- | --- |
| API（`api`） | 管理する | 公開スキーマ（`db_schema` など）に `control` を**絶対に含めない**。現状の公開スキーマと検索パスを基準にし、変更はセキュリティレビューとセットにする |
| Database（`database`） | 必要な項目だけ管理する | statement timeout などプラットフォーム設定のみ。テーブル、role、RLS、index は `supabase/migrations/` で管理する |
| Network（`network`） | 最小限にする | 固定 egress IP がない環境では IP 制限を無理に有効化しない。`supabase_settings.ssl_enforcement` で SSL 強制を有効化する |
| Pooler（`pooler`） | 必要になったら管理する | Supavisor の transaction mode とアプリの `prepare: false` の前提を崩さない |
| Storage（`storage`） | 使用する項目だけ管理する | アプリが Storage を使わない間は不要な変更を加えない |
| Auth（`auth`） | 原則管理しない | アプリの認証は NextAuth と独自 API key で、Supabase Auth を使っていない。SMTP / OAuth secret は API が hash を返し drift を検出できないため Terraform で扱わない。管理する場合はカテゴリ全体の現状値を取り込み、secret 項目を除外する |

`supabase_settings.auth` のように secret を hash で返す項目は、Terraform が以前の state の値を保持するため、ダッシュボード側の変更を検出できない。秘密情報を含むカテゴリは部分管理せず、ダッシュボード管理とする。

### 5.3 境界の維持

- `supabase/migrations/` と `supabase/tests/` は従来どおり versioned SQL と pgTAP で管理し、Terraform から migration を実行しない。
- `supabase/config.toml` の `[api].schemas` に `control` を追加しない既存の方針を、Terraform の `supabase_settings.api` にも適用する。plan のレビューで `db_schema` に `control` が入っていないことを確認する。
- `control_plane_app` / `control_plane_worker` / `control_plane_dispatcher` の role と GRANT、RLS、policy は migration で作成する。Terraform はロールや GRANT を作らない。
- Supabase の API key は初回導入では Terraform 管理にしない。Vercel の環境変数へ渡す値は Supabase Dashboard / CLI で発行・ローテーションし、Terraform には秘密値として渡す。

## 6. 秘密情報と認証情報の扱い

### 6.1 操作者の認証情報

| 認証情報 | 用途 | 置き場所 |
| --- | --- | --- |
| `TF_TOKEN_app_terraform_io` または `terraform login` の credentials | Terraform Cloud への CLI 接続 | 操作者のローカル環境 |
| `VERCEL_API_TOKEN` | Vercel provider | 操作者の環境変数 |
| `vercel_team_id`（Terraform 変数） | Vercel の team 指定 | 非秘密。tfvars または `TF_VAR_vercel_team_id` |
| `SUPABASE_ACCESS_TOKEN` | Supabase provider | 操作者の環境変数 |
| `TF_CLOUD_ORGANIZATION` / `TF_CLOUD_PROJECT` / `TF_WORKSPACE` | HCP Terraform への CLI 接続先 | Git の対象外のスタック専用 `.env` |

資格情報は secret manager または上記の認証経路から渡す。Local 実行の非秘密入力には Git の対象外の tfvars または `TF_VAR_*` を使う。

### 6.2 Terraform が扱う秘密値

- Vercel 環境変数の秘密値は `value_wo` に渡し、`sensitive = true` を付ける。入力は `ephemeral = true` の変数とし、値は `TF_VAR_*` 環境変数などからプロセス内だけに渡す。
- Supabase の DB パスワードは `database_password_wo` に渡す。
- write-only の値は plan ファイルと state に保存されない。更新の検知は `value_wo_version` / `database_password_wo_version` で行うため、値のローテーション時は実際の値とバージョン番号を同時に更新する。
- write-only に対応しない秘密値（Supabase Auth の SMTP / OAuth secret など）は Terraform 管理外とし、ダッシュボード側で管理する。
- 秘密値を含む plan や state を PR コメント、CI ログ、チャットへ出さない。`terraform output` には秘密値を出さず、必要な出力はプロジェクト ID や URL などの非秘密値に限定する。

## 7. 変更・適用フロー

1. ブランチで `infra/terraform/` を変更し、`terraform fmt -check -recursive` と `terraform validate` を通す。
2. Terraform Cloud のリモート state に対して `terraform plan` を実行する。plan がレビューした操作だけを含むことを確認する。replace がある場合は適用を止める。
3. PR に plan の要約（秘密値を除く）と検証結果を記載し、レビューを受ける。
4. `main` にマージ後、操作者が同じコードから `terraform apply` を実行する。本番では `-auto-approve` を使わず、plan の内容を確認してから適用する。
5. 適用後に Vercel のデプロイ状態、`/v1/health`、Console のログイン / 表示、Queue / cron、Supabase の security advisors とアプリの DB 接続を確認する。

### 7.1 初期導入

既存リソースの import は、plan が「変更なし」または意図した差分だけになるまで繰り返す。destroy / replace が出た場合は適用せず、設定を合わせる。手順の詳細は [terraform-plan.md](terraform-plan.md) に記載する。

### 7.2 ロールバックと復旧

- 通常のロールバックは、設定を戻したコミットを `main` に入れて再度 `terraform apply` する。
- Terraform Cloud の state 履歴からのロールバックは最終手段とし、適用済みの実リソースとの差分を確認してから行う。
- Supabase の破壊的変更やプロジェクト削除は、バックアップ / PITR と復旧手順を確認してから行う。`prevent_destroy` は通常運用での誤削除を防ぐための保険であり、解除にはレビューを必須とする。

## 8. リスクと未確定事項

| リスク | 影響 | 対応 |
| --- | --- | --- |
| 既存 Vercel / Supabase 設定とコードの不一致 | import 後の初回 plan で思わぬ更新や再デプロイが発生し得る | 1 リソースずつ import し、plan を確認してから適用する。destroy / replace を含む場合は停止する |
| 既存 Supabase プロジェクトのパスワード変更 | DB 接続が切れる | import 時は現在のパスワードを `database_password_wo` に設定し、plan で変更がないことを確認する |
| sensitive な Vercel 環境変数の import 値が null | 初回 apply で値が上書きされる可能性がある | 現在の値を安全な経路で用意し、`write-only:` 付き import と `value_wo_version` を使う。照合できるまで適用しない |
| `supabase_settings` のカテゴリ全体更新 | 管理外の項目が既定値へ戻る可能性がある | import で取得した現状値と意味のあるカテゴリだけを管理し、plan の差分を精査する |
| Terraform Cloud の接続先の誤り | init できない、または誤った state に接続する | スタック専用の `.env` を読み込み、`terraform workspace show` と HCP Terraform の接続先を確認する |
| Terraform バージョンの不一致 | init が失敗する | workspace・CI・操作者の CLI を 1.17.3 に揃える |
| Preview 環境の設定差分 | Preview で本番用 OAuth / API key を使ってしまう | 初回は Production のみ管理し、Preview は安定 URL と専用資格情報が決まってから別タスクで追加する |
| provider の仕様変更や破壊的更新 | plan / apply が失敗する、または意図しない置換が起きる | `.terraform.lock.hcl` をコミットし、provider 更新は専用 PR で plan を確認する |

未確定事項:

- Terraform Cloud workspace のアクセスメンバーと権限
- Vercel の team ID、Console プロジェクトの ID / 名前
- Supabase の organization slug、本番プロジェクト ref、既存 DB パスワードの取得手順
- provider の資格情報を HCP Terraform で扱えるようになった場合の VCS-driven／Remote 実行への移行
- Supabase API key と Preview 用環境変数を Terraform 管理へ広げるかどうか

## 9. 参考資料

- [Terraform Cloud の cloud ブロック設定](https://developer.hashicorp.com/terraform/cli/cloud/settings)
- [Terraform の cloud ブロックと環境変数](https://developer.hashicorp.com/terraform/language/block/terraform)
- [Terraform write-only arguments](https://developer.hashicorp.com/terraform/plugin/framework/resources/write-only-arguments)
- [Vercel Terraform provider](https://github.com/vercel/terraform-provider-vercel)
- [Supabase Terraform provider](https://github.com/supabase/terraform-provider-supabase)
- [Supabase Terraform provider: supabase_project](https://github.com/supabase/terraform-provider-supabase/blob/main/docs/resources/project.md)
- [Supabase Terraform provider: supabase_settings](https://github.com/supabase/terraform-provider-supabase/blob/main/docs/resources/settings.md)
