# Terraform 導入計画

更新日: 2026-12-26 ／ 設計: [terraform-design.md](terraform-design.md) ／ 手順: [Terraform 運用ガイド](../infra/terraform/README.md)

## 1. ゴールと完了条件

既存の Vercel 2 プロジェクト（Control Plane / Console）と Supabase 本番プロジェクトを Terraform 管理へ取り込み、Terraform Cloud のリモート state で運用できる状態にする。

完了条件:

- `infra/terraform/prod` から `terraform plan` / `terraform apply` を実行でき、state が Terraform Cloud の `cloud-opencode-prod` ワークスペースに保存される。
- Vercel の Control Plane / Console プロジェクトと Production 環境変数、Supabase のプロジェクトと管理対象設定が Terraform と一致し、通常の plan が「変更なし」になる。
- Terraform state、plan、ログ、リポジトリに秘密値が含まれない。
- 既存のルーティング、cron、Queue、認証、DB migration、RLS、アプリのデプロイ手順に回帰がない。
- 変更手順、import 手順、秘密値ローテーション、復旧手順が文書化され、`terraform fmt` / `validate` が CI で確認できる。

## 2. 前提と事前準備

実装を始める前に次を確定し、`infra/terraform/README.md` に記録する。認証情報そのものは文書へ書かない。

| 準備項目 | 確認内容 |
| --- | --- |
| Terraform Cloud | 組織 `hskksk`、プロジェクト `cloud-opencode`、ワークスペース `cloud-opencode-prod`、操作者の権限、Terraform 1.17.3 |
| ローカル CLI | Terraform 1.17.3、`terraform login` または `TF_TOKEN_app_terraform_io` |
| Vercel | team ID、Control Plane / Console のプロジェクト ID、`VERCEL_API_TOKEN` の必要権限 |
| Supabase | organization slug、本番プロジェクト ref、既存 DB パスワードの安全な取得方法、`SUPABASE_ACCESS_TOKEN` |
| 現状の棚卸し | Production の環境変数一覧、Supabase API 設定、network / SSL / pooler / storage の現状値。値は秘密情報として扱い、PR やログに出さない |
| 運用合意 | 初回は Production のみを対象とし、Preview 環境変数と Supabase API key は対象外とする |

事前に Terraform Cloud の UI または API でプロジェクトと workspace を作成する。共通ポリシー §4.2 の例外として CLI-driven workflow、Execution Mode `Local`、Terraform 1.17.3、Auto-apply 無効に設定する。操作者は [スタック専用の `.env`](../infra/terraform/README.md#初期化と検証) から接続先を渡し、PR の plan とマージ後の apply を CLI で行う。

## 3. タスク

### TF-00: Terraform Cloud とリポジトリの足場

- **内容**: ワークスペースの作成・権限確認、`infra/terraform/README.md` の作成、`.gitignore` と `.terraformignore` への state、plan、ローカル入力、override、資格情報の除外設定。`.terraform.lock.hcl` はコミット対象にする。
- **成果物**: Workspace、README、`.env.example`、`.gitignore`、`.terraformignore`
- **完了条件**: `terraform login` 後に空のルートから Terraform Cloud の state へ接続できる。認証情報や state が Git の管理対象外になっている。
- **依存**: なし

### TF-01: ルートモジュールの作成と静的検証

- **内容**: `infra/terraform/prod/` に `versions.tf`、`providers.tf`、`variables.tf`、`outputs.tf` を作成する。`versions.tf` に空の `cloud {}` を置く。Terraform と provider のバージョンを固定し、Vercel / Supabase provider の設定を環境変数から行う。非秘密の識別子（team ID、プロジェクト ref など）は変数にする。スタック単位の CI で `terraform fmt -check -recursive`、`terraform init -backend=false`、`terraform validate` を実行する。
- **成果物**: Terraform ルート、ロックファイル、CI の静的検証
- **完了条件**: ローカルと CI で、認証情報なしの fmt / init / validate が成功する。認証済みの CLI から実行する `terraform plan` はリソース未定義のため空の差分になる。
- **依存**: TF-00

### TF-02: Vercel Control Plane の import

- **内容**: `vercel_project.control_plane`、VCR の `cloud-opencode-runtime` リポジトリと Production の環境変数を import する。プロジェクト名、`root_directory = "apps/control-plane"`、Git 接続、framework などの現状値を一致させる。環境変数は秘密値を `value_wo` + `value_wo_version`、非秘密値を `value` に分ける。`SANDBOX_IMAGE` はリポジトリの `url` を参照し、イメージのビルドと push は GitHub Actions が行う。プロジェクトとリポジトリに `prevent_destroy = true` を付ける。
- **成果物**: `vercel_control_plane.tf`、`supabase_control_plane.tf`、`variables.tf`、import 記録。`SUPABASE_URL` は Vercel の Supabase Integration が供給する。Terraform は Pooler から `DATABASE_URL` を組み立て、既存の API キーを ephemeral リクエストで取得する。期限、保持期間、レート制限、モデル設定などの挙動は Control Plane の TypeScript 定数で管理する。
- **完了条件**: import 後の plan が「変更なし」または事前に合意した差分だけになり、destroy / replace がない。適用後にデプロイ、`/v1/health`、Queue consumer、outbox cron、Realtime と、Supabase の毎分 POST で起動する scoped Reaper の完了を確認する。
- **依存**: TF-01
- **主なコマンド例**:
  ```bash
  terraform import vercel_project.control_plane <project_id>
  terraform import -var-file=production.local.tfvars \
    vercel_project_environment_variable.sandbox_image \
    '<team_id>/<project_id>/<production_env_id>'
  terraform import \
    'vercel_project_environment_variable.control_plane_secret["DATABASE_URL"]' \
    'write-only:<team_id>/<project_id>/<env_var_id>'
  ```
  `SANDBOX_IMAGE` は初回だけ上記の CLI コマンドで取り込む。すでに旧アドレスで管理している場合は `moved` で引き継ぐ。ほかの既存リソースは通常 `imports.tf` を使い、plan で import ID と差分を確認する。秘密値は環境変数から渡す。

### TF-03: Vercel Console の import

- **内容**: `vercel_project.console` と Production の Console 環境変数を定義して import する。`root_directory = "apps/console"`、`framework = "nextjs"` を設定し、`AUTH_URL`、`AUTH_SECRET`、`AUTH_GITHUB_ID`、`AUTH_GITHUB_SECRET`、`CONSOLE_GITHUB_USER_IDS`、`CONSOLE_CONTROL_PLANE_URL`、`CONSOLE_CONTROL_PLANE_API_KEY` を管理対象にする。Preview 用の値は追加しない。
- **成果物**: `vercel_console.tf`、import 記録
- **完了条件**: plan に意図しない変更がなく、適用後に Production の Console がビルド・デプロイでき、ログインと Control Plane への接続を確認できる。既存の OAuth callback が変わっていない。
- **依存**: TF-01、TF-02（Control Plane URL の確認）

### TF-04: Supabase プロジェクトと設定の import

- **内容**: `supabase_project.prod` を既存 ref で import し、DB パスワードは `database_password_wo` + `database_password_wo_version` に ephemeral 変数で渡す。`supabase_settings.prod` を import し、設計で定めたカテゴリだけを管理する。`api` の公開スキーマに `control` が入らないことを確認し、SSL 強制を有効化する。`prevent_destroy = true` を付ける。
- **成果物**: `supabase.tf`、import 記録
- **完了条件**: plan でプロジェクトの replace / destroy や DB パスワード変更がない。適用後の State に秘密値がない。`supabase db advisors --linked --type security` が既存の 0 件を維持し、`supabase test db`（ローカル）とアプリの DB 接続が従来どおり成功する。`supabase/migrations/` と `supabase/config.toml` は変更しない。
- **依存**: TF-01
- **主なコマンド例**:
  ```bash
  terraform import supabase_project.prod <project_ref>
  terraform import supabase_settings.prod <project_ref>
  ```
  通常は `imports.tf` の import ブロックを使う。初回の version 登録は現行 DB パスワードの再送を伴うため、現行値を照合し、ローテーションを含まないことを確認してから適用する。

### TF-05: 秘密値の write-only 化とローテーション手順

- **内容**: Vercel の秘密環境変数と Supabase の DB パスワードを write-only / ephemeral 方式へ統一する。state に秘密値が入っていないことを確認する検査手順を追加し、`value_wo_version` / `database_password_wo_version` を増やして更新するローテーション手順を `docs/runbook.md` または `infra/terraform/README.md` に追記する。`docs/runbook.md` の環境変数・secret rotation の記述と矛盾しないようにする。
- **成果物**: write-only 設定、サーバー用の Cursor・Runtime 署名鍵の任意の自動生成、秘密値検査手順、ローテーション手順
- **完了条件**: 既知の秘密値が state と plan ファイルに含まれないことを、値を出力しない検査で確認できる。ローテーション手順に沿って 1 つの secret を更新できる（実際の値は文書に残さない）。
- **依存**: TF-02、TF-03、TF-04

### TF-06: Preview 環境と将来の環境（追加タスク）

- **内容**: 安定した Preview ブランチ URL と専用の GitHub OAuth App を決め、Preview 用の Console / Control Plane 環境変数を target と `git_branch` で管理する。staging を作る場合は Terraform Cloud に `cloud-opencode-staging` ワークスペースと `infra/terraform/staging/` を追加する。Supabase の Preview 用 branch を Terraform で作るかは、DB migration の適用方法と合わせて別途判断する。
- **成果物**: Preview 用リソース、必要なら staging ルート
- **完了条件**: Preview が Production の OAuth / API key / DB を参照せずに動作する。環境ごとに別の state と認証情報を使う。
- **依存**: TF-02、TF-03、TF-05
- **備考**: 初回導入の必須条件ではない。

### TF-07: 運用の堅牢化

- **内容**: PR での plan 共有、定期 drift 検出、Terraform Cloud の通知、provider 更新手順、障害時の復旧手順を整備する。Remote 実行へ移行する場合は、共通ポリシーに従って HCP Terraform の VCS 接続、speculative plan、追跡ブランチと Apply Method を設定し、手順を更新する。README と関連ドキュメントから設計・計画・手順へリンクする。
- **成果物**: 運用手順、CI / Terraform Cloud 設定、ドキュメント更新
- **完了条件**: 変更 PR で plan の確認方法が明確になり、drift を検出して修正する手順が文書化されている。認証情報の権限は最小限になっている。
- **依存**: TF-04、TF-05

## 4. 実施順序

| マイルストーン | タスク | 完了の目安 |
| --- | --- | --- |
| M0: 基盤 | TF-00、TF-01 | Terraform Cloud に接続でき、空のルートが CI で検証できる |
| M1: Vercel 取り込み | TF-02、TF-03 | 2 プロジェクトと Production 環境変数が Terraform 管理下に入る |
| M2: Supabase 取り込み | TF-04 | プロジェクトとプラットフォーム設定が Terraform 管理下に入る |
| M3: 運用準備 | TF-05、TF-07 | 秘密値が state になく、変更・復旧手順が整う |
| M4: 拡張（任意） | TF-06 | Preview / staging を環境ごとに分離できる |

TF-02 と TF-04 は独立して進められるが、Vercel の環境変数が Supabase の接続情報を参照するため、値を確定してから適用する。各マイルストーンで plan を確認し、問題があれば次へ進まずに設定を合わせる。

## 5. 検証チェックリスト

各タスクの適用前後に次を確認する。

- [ ] `terraform fmt -check -recursive` と `terraform validate` が成功する。
- [ ] `terraform state list` が想定したリソースだけを含み、既存リソースが重複していない。
- [ ] `terraform plan` に destroy / replace がなく、差分がレビュー済みの内容だけである。
- [ ] state と plan ファイルに既知の秘密値が含まれない（値を画面やログへ出さない検査で確認する）。
- [ ] Vercel のデプロイ、`/v1/health`、Console のログイン、Queue / outbox cron が動作し、scoped Reaper の `last_success_at` が進む。
- [ ] Supabase の `control` schema が Data API の公開スキーマに含まれておらず、security advisors が 0 件である。
- [ ] `supabase/migrations/` の適用履歴と `supabase test db` の結果に変化がない。
- [ ] 問題発生時に戻す手順（設定の revert、Terraform Cloud の state 履歴、Supabase のバックアップ）を確認している。

### 守ること

- 本番の `terraform apply` では `-auto-approve` を使わない。
- 秘密値を `terraform plan` / `apply` の引数や tfvars ファイルへ書かない。ephemeral 変数と環境変数を使う。
- `prevent_destroy` を外す変更は、対象と復旧手順を PR に明記してレビューを受ける。
- state ファイルを手動で編集したり、ローカル state に切り替えたりしない。
- Vercel の project 設定変更や Supabase の設定変更は、再デプロイや接続断を起こし得るため、変更前後の確認手順を決めてから適用する。

## 6. 未決事項

- Terraform Cloud workspace のメンバーと権限
- Console の Vercel プロジェクト ID / 名前、Vercel team の確定
- Supabase 本番プロジェクト ref、organization slug、DB パスワードの取得・保管方法
- provider の資格情報を HCP Terraform で扱えるようになった場合の VCS-driven／Remote 実行への移行
- Preview 用の安定 URL / OAuth App と Supabase branch の扱い
