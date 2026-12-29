# cloud-opencode

Cloud OpenCode は Vercel Sandbox と Drive 上で OpenCode の Turn を実行するセッション管理 API です。
現在の仕様は [システム仕様](docs/design-doc.md)、公開契約は [OpenAPI](docs/openapi.yaml)、運用手順は
[ランブック](docs/runbook.md) を参照してください。開発の経緯は
[開発計画](docs/development-plan.md) に記録しています。Vercel / Supabase の
インフラ管理は [docs/terraform-design.md](docs/terraform-design.md) と
[docs/terraform-plan.md](docs/terraform-plan.md) を参照してください。

| ディレクトリ         | 内容                                                             |
| -------------------- | ---------------------------------------------------------------- |
| `apps/control-plane` | 公開 API、非同期 worker、SSE Relay、Reaper                       |
| `apps/runtime-agent` | Turn の実行、OpenCode 管理、イベントと Drive の永続化            |
| `apps/console`       | セッションと会話の Web クライアント                              |
| `packages/`          | 共有契約、状態判定、DB アクセス、OpenCode と Vercel のアダプター |
| `supabase/`          | DB migrations と権限・制約テスト                                 |

## 前提環境

- Node.js 24.x（`.nvmrc` / `.node-version` は `24`。`package.json` の `engines` で `>=24.0.0 <25.0.0`）
- pnpm 11.25.0（`packageManager` で固定。corepack 利用可）
- 依存 package はすべて exact version で固定し、`pnpm-lock.yaml` をコミット対象にする

## セットアップとコマンド

```bash
pnpm install
pnpm typecheck    # tsc -b（packages/contracts, packages/domain）
pnpm test         # Vitest の projects 実行
pnpm lint         # ESLint flat config
pnpm format       # Prettier check
pnpm check        # typecheck + lint + format + test
pnpm dev:control-plane  # Control Plane をローカル Node サーバーとして起動（fake providers）
```

`pnpm format:write` で自動整形できます。`.env.example` は
[docs/design/operations.md](docs/design/operations.md) §18 の環境変数名に対応しています。

`pnpm dev:control-plane` は Vercel を使わず、`apps/control-plane/src/dev-server.ts` を
`tsx` で起動します（Sandbox / Drive / Queue は fake、DB は `DATABASE_URL` の local Postgres）。
詳細は [apps/control-plane/README.md](apps/control-plane/README.md) を参照してください。

### 新しい package / app を追加するとき

PoC では共有 package の `exports` を TypeScript source (`./src/index.ts`) に向けています。ビルド成果物を
挟まず Vitest とアプリの bundler から直接解決するため、`dist/` をテスト対象に含めないでください。

- パッケージ名は `@cloud-opencode/<name>`（`packages/<name>`）、アプリ名は `@cloud-opencode/<app>`
  （`apps/<app>`）とする
- 相対 import は NodeNext に合わせて `.js` 拡張子を付ける（例: `./turn.js`）
- `verbatimModuleSyntax` 有効のため型 import は `import type` を使う
- Node の type stripping でも扱えるよう、TS の `enum` / `namespace` / parameter properties は使わない
- 追加 package の `tsconfig.json` をルート `tsconfig.json` の `references` に、テスト project を
  `vitest.config.ts` の `projects` に追加する
- コード内コメントは英語、README 等のドキュメントは日本語で書く

## packages/contracts

[docs/openapi.yaml](docs/openapi.yaml) と矛盾しないことを `test/openapi-compat.test.ts` で検査します
（OpenAPI を YAML parse し、代表 fixture を Ajv と Zod の双方で検証、enum / pattern / required /
`additionalProperties` の一致を確認）。

- `src/ids.ts`: `ses_`, `trn_`, `rtm_`, `vol_`, `msg_`, `op_`, `key_` の接頭辞付き ID と validation。
  時刻ソート可能な ULID 互換の生成関数、CP の再試行で同じ値になる `deriveEventId`。
  OpenCode の event ID / session ID は別 namespace として扱い、ManagedSession ID と流用しない
- `src/public-api.ts`: Session / Volume / Runtime / Turn / Message / 一覧 / Problem / SSE の DTO。
  `Message` は OpenCode V2 の `content` / `time` を中心とした user / assistant の union。
  `SseEvent` は `stream.continue` だけ `seq: null` を許し、それ以外は非負整数の `seq` を必須にする。
  終端 event は status / reason の組み合わせも検査する
- `src/sse.ts`: `serializeSseEvent`。`stream.continue` と keep-alive コメントには `id:` を付けない
- `src/opencode.ts`: OpenCode V2 envelope `{id, created, type, durable?, location?, data}`、
  prompt request、実行終端 event の分類（`session.execution.succeeded / failed / interrupted` のみ）
- `src/errors.ts`: OpenAPI の `ProblemCode` と RFC 9457 Problem、内部 callback 用の内部 code
- `src/cursor.ts`:
  - 一覧用の署名付き opaque cursor（HMAC-SHA-256、Sessions / Turns / Messages ごとの scope と
    filter / sort / sessionId を payload に含み、改変・別 scope を `INVALID_CURSOR` にする）
  - journal 用の `Last-Event-ID` 優先解決と、`after` / `earliestSeq` / `lastSeq` から
    `INVALID_CURSOR` / `JOURNAL_EXPIRED` を判定する純粋関数
- `src/internal.ts`: Agent の内部 callback、イベントバッチと世代の検証。

## packages/domain

DB や SDK に依存しない状態判定と遷移規則を提供します。公開 Session phase と送信可否は
`session.ts`、Turn の状態・実行結果は `turn.ts`、Drive と回収の状態は `volume.ts` と
`recovery.ts` を参照してください。[データモデルと状態仕様](docs/design/data-model.md)

## セッションクライアント

`apps/console` は Control Plane に接続する Web クライアントです。
起動、GitHub OAuth、Vercel Preview の設定については [Console の README](apps/console/README.md) を参照してください。

## テスト

- `packages/contracts/test/openapi-compat.test.ts`: OpenAPI との契約検査と代表 fixture 検証
- `packages/contracts/test/contracts.test.ts`: ID、SSE、OpenCode V2、内部 callback、cursor、DTO の境界値
- `packages/domain/test/*.test.ts`: 状態遷移表の全組み合わせ、phase 導出表、操作競合、
  `recovery_required`、終端不変条件の table-driven test

## 運用（T12）

MVP hardening の運用手順は [docs/runbook.md](docs/runbook.md) にまとめています。API key の
発行・rotation・失効は `scripts/manage-api-key.ts`、監視 alert は `scripts/ops-alerts.ts`
を使います（`DIRECT_DATABASE_URL` が必要）。CI は `.github/workflows/ci.yml` で
typecheck / lint / format / unit test と、一時 PostgreSQL での migration・
pgTAP・DB integration test を実行します。
