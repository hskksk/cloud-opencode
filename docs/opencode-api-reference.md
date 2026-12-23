# OpenCode V2 API の参照方法

OpenCode と通信するコードを書く・レビューするときの参照先とルールをまとめます。
対象は `packages/opencode-adapter`、`apps/runtime-agent`、`apps/control-plane` の
internal callback / Reaper です。

## 1. 2 つの OpenAPI を混同しない

| 仕様 | 場所 | 対象 |
| --- | --- | --- |
| 自分たちの公開 API | [`docs/openapi.yaml`](openapi.yaml) | Control Plane がクライアントへ公開する `/v1/*` |
| OpenCode V2 API | OpenCode リポジトリの `packages/protocol/openapi.json` | runtime-agent が `opencode serve` と話す API |

`docs/openapi.yaml` は OpenCode の仕様ではありません。

## 2. OpenCode V2 API 仕様の入手

- OpenCode の v2 ブランチ: <https://github.com/anomalyco/opencode/tree/v2>
- 仕様ファイル: `packages/protocol/openapi.json`（OpenAPI 3.1）
- 生成元: `packages/protocol/script/generate-openapi.ts`。`@opencode/client` SDK と
  `opencode api` CLI もこの protocol から生成されます。
- endpoint の監査一覧: `V2_HTTP_API_AUDIT.md`

手順:

```bash
git clone --depth 1 --branch v2 https://github.com/anomalyco/opencode.git opencode-v2
# 固定している @opencode/client / CLI の version に対応する tag / commit を checkout する
cd opencode-v2
# 仕様を確認
jq '.paths | keys[]' packages/protocol/openapi.json
```

**必ず固定版に対応する tag / commit を使い**、v2 ブランチの先頭（将来の版）を
そのまま根拠にしないでください。このリポジトリの固定値は:

- `@opencode/client` / `@opencode/protocol` / `@opencode/schema`: `packages/opencode-adapter/package.json`
- OpenCode CLI / server: `packages/opencode-adapter/src/auth.ts` の `FIXED_OPENCODE_VERSION`

## 3. 開発ルール

1. OpenCode API を呼ぶのは `packages/opencode-adapter` だけにする。runtime-agent や
   Control Plane から直接 `@opencode/client` を import しない。
2. 固定版の spec に存在する endpoint だけを使う。experimental / internal endpoint を
   使う場合は adapter 内に閉じ、理由と fallback をコメントとテストに残す。
3. `@opencode/client` / CLI を上げるときは、旧版と新版の spec を diff し、
   adapter の契約テストと runtime-agent のテストを更新する。spec の差分を確認せずに
   上げない。
4. レスポンスは必ず実行時に検証する（adapter の `isRecord` / schema チェック）。
   spec にない field を無条件に信頼しない。
5. `opencode serve` を起動するテストでは、バージョン不一致を明示する
   （`expectedServerVersion` / `OPENCODE_VERSION`）。異なる version での結果は
   互換性確認として扱い、PoC の正式記録にしない。
6. 実サーバーのログを調べるときは `OPENCODE_PRINT_LOGS=1` と `OPENCODE_LOG_LEVEL` を使う
   （`scripts/dev-turn-e2e.ts --opencode-print-logs`）。

## 4. 参考: ローカル調査

OpenCode のソースを調査するときは、リポジトリ外の一時ディレクトリへ clone します
（リポジトリに vendor しない）。例:
`/private/var/folders/.../T/opencode/research/opencode-v2`。

## 5. Credential の参照元（v2 ソースで確認）

| 対象 | 正しい入り口 | 根拠 |
| --- | --- | --- |
| `opencode/*` provider | `OPENCODE_API_KEY` env、`opencode auth login opencode`、または provider 設定の `apiKey` | `packages/core/src/plugin/provider/opencode.ts` |
| `opencode-go/*` provider | `opencode-go` integration の key を auth ストアへ（`opencode auth login opencode-go`） | `packages/cli/src/commands/handlers/auth/` |
| その他の provider | `opencode auth login` か各 provider の env 名（例 `GOOGLE_VERTEX_API_KEY`） | `packages/core/src/plugin/provider/*.ts` |

- `OPENCODE_GO_API_KEY` という env は OpenCode v2 には存在しません（grep で 0 件）。
  このリポジトリの Control Plane 設定名とは別物です。
- `opencode` provider はキーがない場合、`cost.input > 0` のモデルを無効化し、無料モデルだけを残します
  （無料枠の上限エラーの原因）。
- `opencode auth login` は integration 一覧の前に `model.default` を呼び、モデル endpoint を
  plugin 初期化の readiness boundary として使っています
  （`packages/cli/src/commands/handlers/auth/shared.ts`）。

## 6. ローカル調査の結果

モデル解決の例: `packages/core/src/session/runner/model.ts` の `SessionRunnerModel.resolve`
は、provider/model カタログが非同期に構築される間は選択したモデルを
`ModelUnavailableError`（`provider.no-route`）にできます。

### イベント順序（2.6.7 で確認）

OpenCode 2.6.7 は `session.execution.started` を `session.inbox.delivered` より先に
emit することがあります（2.6.4 の fixture は delivered → started の順）。
`TurnEventCorrelator` はどちらの順序も受け付け、`execution.started` で `executing` に
遷移します（`packages/opencode-adapter/src/correlation.ts`）。

### カタログ準備のタイミング（調査メモ）

- カタログは plugin supervisor の activation が provider 定義を登録して更新される
  （`packages/core/src/plugin/supervisor.ts`）。
- `GET /api/model` などのハンドラは `awaitPlugins`（`Plugin.awaitActivation`）を待つが、
  この latch は初期状態が open で、activation 開始後にだけ close される
  （`packages/core/src/plugin.ts`、`packages/server/src/location.ts`）。そのため
  activation 開始前のリクエストは空の一覧を即座に返し得る。
- 特定の API 呼び出しが activation を「誘発」するのではなく、起動時の activation と
  リクエストの race である。runtime-agent は catalog を poll しつつ、軽量な
  session 取得で plugin 依存の処理を挟んで待つ（`OPENCODE_MODEL_CATALOG_WAIT_MS`）。
