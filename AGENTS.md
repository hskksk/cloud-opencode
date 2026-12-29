# AGENTS.md

設計ドキュメントは `docs/` を参照する。

## コミットと PR タイトル

`.github/workflows/lint-pr.yml`（[hskksk/gh-actions](https://github.com/hskksk/gh-actions) の reusable workflow）が、**PR タイトルとブランチ上の各コミット**を [Conventional Commits](https://www.conventionalcommits.org/) で検証する（lint-pr を入れている他の管理リポと同じ方針）。

- 形式: `type(optional-scope): subject`（例: `docs: clarify OpenAPI schema`、`ci: add lint-pr workflow`）
- よく使う type: `feat`, `fix`, `docs`, `refactor`, `chore`, `ci`
- PR タイトルも同じ規約にする

## Sandbox の GitHub 認証

Sandbox で `gh` が有効な場合、`GH_TOKEN` はダミー値です。`api.github.com` 宛てのリクエストは egress の network policy で実際の認証情報に置き換えられるため、通常どおり `gh` を利用できます。実トークンは Sandbox 内には渡されません。API で使える権限は実トークンに依存します。
