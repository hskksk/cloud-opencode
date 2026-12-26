# cloud-opencode

OpenCode を使い捨ての実行エンジンとして扱うセッション管理 API の PoC / MVP 実装です。設計は
[docs/design-doc.md](docs/design-doc.md)、公開契約は [docs/openapi.yaml](docs/openapi.yaml)、作業分割は
[docs/development-plan.md](docs/development-plan.md) を参照してください。Vercel / Supabase の
インフラ管理は [docs/terraform-design.md](docs/terraform-design.md) と
[docs/terraform-plan.md](docs/terraform-plan.md) を参照してください。

このリポジトリの T00〜T02 は次の基盤を提供します。

| ディレクトリ                 | パッケージ                  | 内容                                                                                              |
| ---------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------- |
| `packages/contracts`         | `@cloud-opencode/contracts` | ID、公開 API DTO、OpenCode V2 envelope、SSE、内部 callback、Problem、cursor の型と Zod validation |
| `packages/domain`            | `@cloud-opencode/domain`    | Volume / Runtime / Turn の状態機械、Session phase 導出、操作・callback・復旧の純粋な規則          |
| `supabase/`                  | -                           | T03 以降で実装する Supabase schema / migration                                                    |
| `packages/opencode-adapter/` | -                           | T05 以降で実装する OpenCode V2 Adapter                                                            |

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
- `src/internal.ts`: Runtime generation、`agentSeq`、公開 `seq`、ready / heartbeat / prompt-accepted /
  events batch / idle の内部 callback DTO、連続 `agentSeq` の検証、terminal event が batch 末尾である
  ことの検査ヘルパー

## packages/domain

DB や SDK に依存しない純粋関数です。状態遷移は `{ ok: true, state }` または
`{ ok: false, code, state }` を返し、Turn は副作用の種類（`cancel_dispatch_operation`,
`register_interrupt_operation`, `append_event` など）を `effects` として返します。

- `volume.ts`: `provisioning / ready / error / deleting / deleted`。Drive の自動期限切れ状態は持たない
- `runtime.ts`: `starting / ready / busy / error / stopping / stopped` と停止理由
  （idle / manual / delete / cancel / recovery）ごとの遷移
- `turn.ts`: 公開 status（`pending / running / aborting / completed / failed / aborted`）と内部
  `dispatch_state`（`queued / dispatching / accepted / reconciling`）、終端不変条件。
  - `queued` の abort だけが即 `aborted`
  - `dispatching / reconciling` の abort は `aborting` にして reconcile 結果を待つ
  - prompt-accepted は pending を `running`、aborting を維持して interrupt を要求、終端済みは
    `turn.started` を追加せず `drain_only` を返す
  - success / failure / interrupt の終端 CAS は最初の終端を維持し、以後の event で上書きしない
  - `shutdown / superseded / inactivity` 等、自前 abort operation と一致しない interrupt は
    `ABORT_OPERATION_MISMATCH` として終端しない
- `session.ts`:
  - `deriveSessionPhase` は §8.4 の優先順（deleting → provisioning → error → starting → busy →
    stopping → idle → stopped）
  - send / start / stop / update / delete / abort の可否と拒否 code
  - deleting 中は現行 generation の callback を通しつつ `preserveDeleting = true`、generation は進めない
  - 古い generation の callback を fencing し、idle 停止条件を判定する
- `recovery.ts`: `opencode_session_state`（`uninitialized / creating / ready / recovery_required`）、
  `turn_reconciliations`（`pending / draining / complete / error`）、quarantine drain の結果。
  cursor 未確定時は Turn を failed / aborted にしても `recovery_required` を維持し新規 prompt を拒否する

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
typecheck / lint / format / unit test と、Postgres service container での migration・
pgTAP・DB integration test を実行します。

## 本番インフラ

Vercel と Supabase の Production 設定の取り込み・変更手順は
[Terraform 運用ガイド](infra/terraform/README.md) を参照してください。
