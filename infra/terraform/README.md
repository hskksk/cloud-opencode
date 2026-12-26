# 本番インフラの Terraform 運用

設計と導入順序は [Terraform 設計](../../docs/terraform-design.md) と
[Terraform 導入計画](../../docs/terraform-plan.md) を参照してください。

## 事前準備

| 確認先        | 確認・設定する内容                                                                                                                                                                                                               |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| HCP Terraform | 組織内のプロジェクト `cloud-opencode` に workspace `cloud-opencode-prod` を作成し、Execution Mode を **Local** に設定する。CLI-driven で使い、操作者に workspace の state 読み取り・更新・ロックの権限を付ける                   |
| CLI           | Terraform 1.11 以上。CI は 1.11.4。`terraform login` または `TF_TOKEN_app_terraform_io` で認証する                                                                                                                               |
| Vercel        | 対象 team ID と両プロジェクトの ID、Git / ビルド設定、Production 環境変数の ID・対象・機密区分を確認する。`VERCEL_API_TOKEN` は対象 team にスコープし、作業に必要な project / environment variable の権限を持たせる              |
| Supabase      | 本番の project ref、組織 slug、リージョン、API 設定と SSL 強制の現状を確認する。`SUPABASE_ACCESS_TOKEN` は本番プロジェクトを操作できる権限を持つアカウントのものを使う。既存 DB パスワードは運用者の secret manager から取得する |

Vercel の `cloud-opencode-control-plane` / `cloud-opencode-console` と、Supabase の
`cloud-opencode`（`ap-northeast-1`）が取り込み候補です。初回作業時に対象 ID と設定を照合してください。
HCP Terraform の組織名は `TF_CLOUD_ORGANIZATION`、Vercel team ID は `TF_VAR_vercel_team_id`
または非秘密の tfvars で指定します。provider のトークンは操作者の環境変数に設定します。

## 初期化と検証

リポジトリルートから実行します。CI の静的検証にはサービスの認証情報は不要です。

```sh
terraform -chdir=infra/terraform fmt -check -recursive
terraform -chdir=infra/terraform/prod init -backend=false -input=false -lockfile=readonly
terraform -chdir=infra/terraform/prod validate
```

本番作業では `TF_CLOUD_ORGANIZATION` と HCP Terraform の認証を用意し、
`TF_WORKSPACE` を unset してから `terraform -chdir=infra/terraform/prod init` を実行します。
接続先が `cloud-opencode-prod` であることを確認してください。state とロックは HCP Terraform で管理し、
`.terraform.lock.hcl` を Git にコミットします。トークン、Terraform state、保存した plan は Git に含めません。
