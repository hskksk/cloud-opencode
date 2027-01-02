# 本番インフラの Terraform 運用

設計と導入順序は [Terraform 設計](../../docs/terraform-design.md) と
[Terraform 導入計画](../../docs/terraform-plan.md) を参照してください。
運用は [共通の Terraform インフラ管理ポリシー](https://github.com/hskksk/hskksk-infrastructure/blob/main/docs/terraform-policy.md) に従います。

## 事前準備

| 確認先        | 確認・設定する内容                                                                                                                                                                                                                                                        |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| HCP Terraform | 組織 `hskksk` のプロジェクト `cloud-opencode` に workspace `cloud-opencode-prod` を UI または API で事前作成する。CLI-driven workflow、Execution Mode **Local**、Terraform **1.17.3**、Auto-apply 無効に設定し、操作者に state の読み取り・更新・ロック権限を付ける       |
| CLI           | Terraform 1.17.3。`terraform login` または `TF_TOKEN_app_terraform_io` で認証する                                                                                                                                                                                         |
| Vercel        | 対象 team ID と両プロジェクトの ID、Git / ビルド設定、Production 環境変数の ID・対象・機密区分を確認する。`VERCEL_API_TOKEN` は対象 team にスコープし、作業に必要な project / environment variable の権限を持たせる                                                       |
| Supabase      | 本番の project ref、組織 slug、リージョン、API 設定と SSL 強制の現状を確認する。アプリの API キーを取得する場合は `TF_VAR_supabase_access_token`、Supabase provider のみで使う場合は `SUPABASE_ACCESS_TOKEN` で認証する。既存 DB パスワードは secret manager から取得する |

Vercel の `cloud-opencode-control-plane` / `cloud-opencode-console` と、Supabase の
`cloud-opencode`（`ap-northeast-1`）が取り込み候補です。初回作業時に対象 ID と設定を照合してください。
共通ポリシーの既定は VCS-driven workflow と Remote 実行です。このスタックは §4.2 の例外を使います。
Vercel と Supabase の provider トークンを操作者の環境変数で渡すため、workspace は CLI-driven、
Execution Mode は Local に設定します。操作者が PR で CLI から plan を確認し、マージ後に手動で apply します。
HCP Terraform は state、ロック、履歴を管理します。

非秘密のスタック入力は Git の対象外の `prod/production.local.tfvars` または `TF_VAR_*` で渡します。
秘密値は secret manager から ephemeral `TF_VAR_*` へ注入します。組織、project、workspace の設定は
HCP Terraform 側で管理します。

## 初期化と検証

`infra/terraform/prod` で専用のシェルを開き、[`.env.example`](prod/.env.example) を `.env` にコピーします。
`TF_CLOUD_ORGANIZATION` に `hskksk`、`TF_CLOUD_PROJECT` に `cloud-opencode`、`TF_WORKSPACE` に
`cloud-opencode-prod` を設定します。このスタックのシェルでだけ `.env` を読み込みます。

```sh
set -a
. ./.env
set +a
terraform init -input=false -lockfile=readonly
terraform workspace show
```

初期化の接続先と workspace が上記の値と一致することを plan・apply の前に確認します。
state とロックは HCP Terraform で管理します。`.terraform.lock.hcl` は Git にコミットし、
`.env`、入力用 tfvars、override、資格情報、state、保存 plan は `.gitignore` と `.terraformignore` で除外します。

[Production Terraform CI](../../.github/workflows/terraform-prod.yml) は対象スタックの変更で、次の静的検証を
認証情報なしで実行します。`-backend=false` で backend を初期化せず、provider のインストールと構成の検証を行います。
ローカルでも同じスタックのディレクトリから実行できます。

```sh
terraform fmt -check -recursive
terraform init -backend=false -input=false -lockfile=readonly
terraform validate
```

## Vercel の取り込み

`prod/imports.tf` の import ブロックは plan で既存 ID と差分を確認してから apply します。
Control Plane の `control_plane_project_id` は Vercel の Project Settings で確認します。
`control_plane_config` に Production の非秘密値と既存 ID、`control_plane_secrets` に
秘密変数の名前・既存 ID・バージョンを設定します。非秘密の入力値は `SANDBOX_REGION` と
`GITHUB_ALLOWED_REPOSITORIES` です。リージョンは既存の Drive の配置に合わせます。

`SUPABASE_URL` は [Vercel の Supabase Integration](https://supabase.com/docs/guides/integrations/vercel-marketplace) から供給します。
Control Plane の Production に対象 Supabase プロジェクトの `SUPABASE_URL` が設定されていることを確認します。

同じキーに対して **Production のみ**が対象のエントリを選んでください。複数環境で共有する
エントリは、既存の各 target と値を保って Vercel 側で分離し、分離後の ID を使います。
秘密の設定が Vercel で Sensitive として登録されていることを確認します。
Provider は Sensitive 区分が変わると置換するため、既存の型が異なる場合は、取り込み前に
Vercel 側で移行を計画します。キー、ID、区分、target を照合する際は値を出力しません。

例（`prod/production.local.tfvars` に非秘密値だけを記録）

```hcl
vercel_team_id                  = "team_example"
control_plane_project_id        = "prj_example"
supabase_project_ref            = "abcdefghijklmnopqrst"
control_plane_database_username = "control_plane_app_login"

control_plane_config = {
  SANDBOX_REGION = { value = "hnd1", import_id = "configEnvironmentId" }
}

control_plane_secrets = {
  DATABASE_URL = { import_id = "databaseUrlEnvironmentId", version = 1 }
  SUPABASE_SECRET_KEY = {
    import_id       = "supabaseKeyEnvironmentId"
    version         = 1
    supabase_key_id = "22222222-2222-4222-8222-222222222222"
  }
  GITHUB_TOKEN = { import_id = "githubTokenEnvironmentId", version = 1 }
}
```

`DATABASE_URL` は Supabase provider が取得する Transaction Pooler の接続先と、既存のアプリ用 LOGIN
ロール名・`TF_VAR_control_plane_database_password` のパスワードから組み立てます。Supabase プロジェクトの
管理者パスワードは流用しません。`SUPABASE_SECRET_KEY` は `supabase_key_id` で指定した既存の `sb_secret_` キーを
Management API から一時的に取得します。この経路では `TF_VAR_supabase_access_token` で認証します。同じトークンを
Supabase provider にも渡すため、`SUPABASE_ACCESS_TOKEN` への二重設定は不要です。Terraform のデバッグログは無効にします。
取得したキーと組み立てた URL は Vercel の write-only 属性に渡します。

`TF_VAR_control_plane_secret_values` には `GITHUB_TOKEN`、`OPENCODE_GO_API_KEY`、既存の署名鍵など、残りの
管理対象キーだけを secret manager から JSON オブジェクトで注入します。試行中の構成から移行する場合は、
この JSON から `DATABASE_URL` と `SUPABASE_SECRET_KEY` を外し、アプリ用パスワードとキーの UUID を設定します。
既存の Vercel 変数は `write-only:<team_id>/<project_id>/<env_id>` 形式で取り込みます。初回の version 設定で
値を再送するため、既存の LOGIN ロール、パスワード、API キーの UUID を使います。
既存エントリの `import_id` は初回の取り込みに使います。対象が state に入った後は、map のキーと設定を維持したまま
`import_id` を外せます。state で未管理の既存エントリを取り込む際は、Vercel の ID を指定します。
`CONTROL_PLANE_URL` と Vercel system 変数は個別に登録しません。

`CURSOR_SIGNING_SECRET` と `RUNTIME_TOKEN_SECRET` は、`control_plane_secrets` で `generate = true` を指定すると
Terraform が別々に生成します。新設時の定義は次のとおりです。自動生成するキーは `TF_VAR_control_plane_secret_values`
から省きます。Vercel には `value_wo` で渡し、plan や state には値を保存しません。

```hcl
control_plane_secrets = {
  CURSOR_SIGNING_SECRET = { generate = true }
  RUNTIME_TOKEN_SECRET  = { generate = true }
}
```

既存のキーを取り込むときは `generate` を省略し、現行値を渡します。生成方式への切り替えは別の変更としてレビューし、
既存のキーの設定に `generate = true` を追加して `version` を増やします。以後も `version` を増やした
ときに新しい値を書き込みます。Cursor の署名鍵を変えると発行済み cursor は無効になります。Runtime の署名鍵を変える
前に稼働中の Runtime を停止します。生成済みの値は Vercel や Terraform から取り出せないため、復旧時は新しい値へ
ローテーションします。切り替えと再デプロイは [runbook の Secret rotation](../../docs/runbook.md#8-secret-rotation) に従います。

Turn の期限 25 分、Sandbox の期限 30 分、停止後の保持 8 日、TTL、制限値とモデル設定は
[Control Plane の TypeScript 定数](../../apps/control-plane/src/config.ts) で管理します。
Vercel の標準ログレベルは `info`、OpenCode のバージョンは Runtime image と共通の固定値です。

旧構成を試した場合は、`control_plane_config` の入力から `SUPABASE_URL` と定数化したキーを外してください。
取り込み済みのキーは `removed` の `destroy = false` で state から外し、Vercel の値を維持します。
plan では `SUPABASE_URL` が管理解除として表示され、Vercel の変数に削除・置換がないことを確認します。
定数化したキーは、新しいデプロイの確認後に Vercel 側で整理できます。

`REAPER_CRON_SECRET` は `control_plane_secrets` に登録します。値は同じ secret manager の値を Vercel 用の
ephemeral map と Supabase Vault の `reaper_cron_secret` に供給します。毎分の POST と Vault の設定は
[scoped Reaper の運用手順](../../docs/runbook.md#scoped-reaper-の毎分実行) に従います。

差分に再作成、意図しないプロジェクト設定変更、Git の再リンク、別環境の target 削除があれば適用せず、
取り込み対象と既存設定を照合します。適用後は Control Plane を再デプロイし、`/v1/health`、
Queue consumer、Vercel の outbox cron、Realtime の購読を確認します。Reaper は Supabase からの POST が
202 を返し、Queue 処理後に `control.reaper_scan.last_success_at` が更新されることを確認します。

### Vercel Images のリポジトリ

Control Plane の既存の `cloud-opencode-runtime` を `vercel_vcr_repository.sandbox` に import します。
非公開として定義し、plan で公開範囲の変更やリポジトリの作成・置換・削除がないことを確認します。
Terraform はリポジトリの `url` と `:latest` から `SANDBOX_IMAGE` を組み立て、`sandbox_image` として出力します。
旧構成から移行する場合は、`control_plane_config` から `SANDBOX_IMAGE` の項目を外します。
旧アドレスですでに取り込んでいる場合は、plan/apply で `moved` が同じ Vercel 変数の state を引き継ぎます。

Vercel に既存の `SANDBOX_IMAGE` があり、まだ state に入っていない場合は、初回に `terraform import` を実行します。
Production と Preview で共有している場合は、取り込み前にそれぞれの対象と値を保って分離し、Production 専用の ID を使います。

```sh
terraform import -var-file=production.local.tfvars \
  vercel_project_environment_variable.sandbox_image \
  '<team_id>/<control_plane_project_id>/<production_env_id>'
```

import 後は通常の plan で既存の変数が使われることを確認します。

イメージのビルド、push、タグは GitHub Actions の [Runtime image workflow](../../.github/workflows/runtime-image.yml) が担います。
新しく作成する Sandbox は `:latest` を参照するため、イメージ更新ごとの Terraform apply は不要です。

### Console の取り込み

Console も同じ手順で `console_project_id`、`console_config`、`console_secrets` と
`TF_VAR_console_secret_values` を設定します。`AUTH_URL` と `CONSOLE_CONTROL_PLANE_URL` は
既存の本番 HTTPS URL、`AUTH_GITHUB_ID` は本番 OAuth App の ID を使います。
GitHub OAuth callback `${AUTH_URL}/api/auth/callback/github` が変わらないことを確認します。
`FORCE_CONSOLE_MOCK` は Console のコード側で管理します。

適用後は Console の Production ビルドとデプロイを確認します。実データモードでは
GitHub ログインと `/api/control/health`、セッション一覧で Control Plane への接続を確認します。
デモモードのデプロイでは既存のデモ動作を確認し、OAuth と実接続の確認は実データモードで行います。

## Supabase の取り込み

Project Settings で `supabase_project_ref`、`supabase_project_name`、
`supabase_organization_slug` と `supabase_region` を照合します。既存の PostgREST 設定を
`supabase_api`（`schemas`、`extra_search_path`、`max_rows`、必要なら `db_pool`）に記録します。
`control` は Data API の公開スキーマと検索パスの両方から除外します。
`supabase_project.prod` と `supabase_settings.prod` は同じ project ref で import します。
Control Plane の Transaction Pooler と API キー取得先は、取り込んだ `supabase_project.prod.id` を参照します。

`TF_VAR_supabase_database_password` に現行の DB パスワードを注入し、運用中の接続で現行値を確認します。
Import 直後の version は state に存在せず、初回 apply は provider が**既存と同じパスワードを再送**します。
値を確認できない場合は作業を止めます。リソースの置換やローテーションを含まない plan を確認し、
初回の version 登録と設定変更をレビューします。

Settings の import は一時的に API から全カテゴリを読み込みます。Auth の SMTP / OAuth / webhook など、
API が返し得る設定に秘密値がないことを作業前に確認します。初回の API 差分には管理する項目への絞り込みが現れます。
以後は API と SSL 強制を管理します。DB パラメータ、ネットワーク制限、Supavisor、Storage、Auth、API keys は
ダッシュボードで管理します。初回の SSL 強制が `false` から `true` になる場合は DB 再起動を伴うため、
先にアプリの transaction pooler、migration の direct / session 接続、運用クライアントでそれぞれ TLS を確認し、
メンテナンス時間に実施します。

適用後は `supabase db advisors --linked --type security` が 0 件、ローカルの `supabase test db` が成功、
アプリの DB 接続と既存 migration 履歴に異常がないことを確認します。

## 変更・適用・drift 検出

1. [入力変数](prod/variables.tf) を基に、初回は既存の Production 設定を棚卸しします。プロジェクト ID、
   変数の import ID、非秘密値、ローテーションバージョンをスタックの `production.local.tfvars` に記録します。
   管理対象の全キーを照合し、未設定の任意キーを省きます。レビュー済みの入力値は操作者間で安全に共有します。
2. PR で静的検証を通し、更新対象と運用影響を確認します。Terraform Cloud は Local execution のため、
   Production の資格情報を持つ操作者が PR のコードで plan を実行します。
3. `prod` の専用シェルで接続先を確認し、以下の順で plan を検査します。Shell の `xtrace`、Terraform の `TF_LOG*` と
   `TF_CLI_ARGS*` で設定するデバッグ・追加オプションは解除します。plan は権限を絞った一時ディレクトリに置き、
   state はリモートから検査プロセスのメモリへ読み込みます。

   ```sh
   umask 077
   plan_dir=$(mktemp -d)
   trap 'rm -f "$plan_dir/prod.tfplan"; rmdir "$plan_dir"' EXIT
   plan="$plan_dir/prod.tfplan"

   terraform plan -input=false -lock-timeout=5m \
     -var-file=production.local.tfvars -out="$plan" >/dev/null
   python3 ../check-plan.py "$plan"
   ```

   検査は保存 plan と JSON に既知の秘密値がないこと、および Production 専用の Vercel 対象と操作を確認します。
   旧値なども検査する場合は運用者の secret manager から `TF_AUDIT_EXTRA_SECRETS` を JSON 文字列配列で注入します。
   検査の対象は注入した既知値です。初回は provider が読み込む設定の棚卸しも行います。
   新規 Vercel 変数の作成を承認済みなら `--allow-create 'vercel_project_environment_variable.control_plane_secret["REAPER_CRON_SECRET"]'`
   のように該当アドレスを許可します。置換は適用しません。

4. 検査後に手元で `terraform show "$plan"` を確認します。
   PR にはリソースアドレス、操作、設定項目、ヘルスチェック計画の要約を記載します。
   plan 本体、JSON、state、Terraform の生ログは添付しません。
5. マージ後に `main` から同じ入力で plan と検査をやり直します。運用者が保守時間と差分を
   承認した時点で、手動で次のコマンドを実行します。保存 plan の apply には Terraform の確認プロンプトがないため、
   このコマンドの実行が承認操作です。書き込み時にも同じ ephemeral 値を環境に注入します。

   ```sh
   terraform apply -input=false -lock-timeout=5m "$plan"
   python3 ../check-plan.py --state
   terraform state list
   ```

6. Vercel / Supabase の適用後チェックを行い、同じ入力で refresh 付きの通常 plan が「変更なし」になることを確認します。
   作業後はシェルを終了して一時 plan を削除し、操作者の環境から秘密値を除去します。

週次と手動変更の直後に同じ plan を実行し、HCP Terraform の workspace に state の更新通知を構成します。
ダッシュボードで意図した変更はレビューした上でコードに反映し、その他の drift は差分をレビューして Terraform で戻します。
write-only 値の drift は取得できないため、Vercel / Supabase の監査履歴と secret manager のバージョンも照合します。
スタック変更時に静的 CI を実行し、Production の plan は操作者が確認します。

## 秘密値のローテーション

Production の既存リソースを取り込むため、Vercel プロジェクトの環境変数と Supabase の DB パスワードは
共通ポリシー §3 の write-only 属性で管理します。アプリで使う Supabase API キーは Management API から一時的に取得し、
パスワード、発行元が別のトークン、既存の署名鍵などは secret manager から ephemeral 入力で渡します。
GitHub Actions の資格情報、Supabase Vault、Supabase API key の発行・失効は各サービスの手順で管理します。

- Vercel では対象キーの `version` を増やします。外部から供給するキーは ephemeral map に新しい値を注入し、
  ほかの管理キーには現行値を渡します。レビュー済みの plan を適用し、対象アプリを再デプロイして疎通と state を確認します。
  発行・猶予・失効の順序は [runbook の Secret rotation](../../docs/runbook.md#8-secret-rotation) に従います。
- `generate = true` の署名鍵は、対象キーの `version` を増やすと Terraform が新しい値を書き込みます。
  Runtime 署名鍵を更新する前に、稼働中の Runtime を停止します。
- `SUPABASE_SECRET_KEY` は Supabase で新しいキーを発行し、`supabase_key_id` と `version` を更新します。
  Realtime の疎通を確認してから旧キーを失効させます。既存設定が legacy `service_role` の場合はこの順序で `sb_secret_` に移行します。
- Control Plane の LOGIN ロールのパスワードを更新するときは、`TF_VAR_control_plane_database_password` と
  `DATABASE_URL` の `version` を更新します。Supabase のプロジェクト DB パスワードの変更とは別に実施します。
- `API_KEY_PEPPER` と `API_KEY_PEPPER_PREVIOUS` は [runbook §2.2](../../docs/runbook.md#22-ローテーション) に沿って
  同時に切り替えます。rehash が完了したら previous の定義と ephemeral 値を外し、検査時に
  `--allow-pepper-removal` を指定して単独の削除を確認してから適用・再デプロイします。
- `REAPER_CRON_SECRET` の変更前に Supabase のスケジュールを停止します。Vercel の `version` を増やし、
  ephemeral map と Vault を同じ新しい値で更新します。Control Plane の再デプロイ後、認証済み POST の 202 を
  確認してスケジュールを再開し、`control.reaper_scan.last_success_at` が進むことを確認します。
- Supabase は `supabase_database_password_version` を増やして `TF_VAR_supabase_database_password` に新しい値を渡します。
  パスワードを使用する接続を棚卸しし、メンテナンス時間に Supabase と運用端末・CI の接続情報を更新し、TLS での疎通を確認します。
- 旧値に戻す場合もバージョンを増やし、復旧用の値または Supabase のキー UUID を指定します。
  旧資格情報は復旧期間を終えてから失効します。

## 復旧と provider 更新

- 適用が途中で止まった場合は HCP Terraform の state 履歴と Vercel / Supabase の実設定を照合します。
  実行が終わり HCP Terraform がロックを解放した後、古い plan を破棄し、最新の state から plan を作り直します。
- 設定の復旧は `main` で前方修正し、同じ plan・レビュー・適用の順で行います。Terraform Cloud の state 履歴の復元は
  state 自体が壊れた場合の最終手段です。復元前に対象のリソース ID と実環境の差分を確認し、復元後は refresh 付き plan を確認します。
  DB のデータ復旧は [runbook の Backup / PITR](../../docs/runbook.md#62-supabase-backup--pitr) に従います。
- Provider 更新は専用 PR で `versions.tf` と `.terraform.lock.hcl` を更新します。import の挙動、write-only の schema、
  管理対象外の settings に影響がないかを確認し、次のコマンドでロックを再生成して静的検証と本番 plan を通します。

  ```sh
  terraform providers lock \
    -platform=linux_amd64 -platform=linux_arm64 -platform=darwin_amd64 -platform=darwin_arm64
  ```
