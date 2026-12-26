# 開発計画: PoC → MVP

更新日: 2026-12-19 ／ 対象設計: [詳細設計書](design-doc.md) v0.2

## 1. 実施方針

- 詳細設計の §1〜24 を実装可能な作業単位へ分割し、PoC の垂直検証を優先する
- 各タスクは、実装だけでなく unit / integration / contract test とドキュメント更新を完了条件に含める
- 並行作業ではファイル担当を分け、共有ファイルの編集競合を避ける
- OpenCode CLI、`@opencode/client`、Vercel / Supabase 関連 package は version を固定し、lockfile を commit する
- 実機 credential が必要な試験は、mock / fake が通ってから実行する
- Git commit / push はユーザーが明示したタイミングで行う

## 2. マイルストーン

| Milestone | 内容 | 対応タスク |
| --- | --- | --- |
| M0: Foundation | 開発基盤、契約、domain、DB、OpenCode Adapter | T00〜T05 |
| M1: Runtime vertical slice | Drive / Sandbox、runtime-agent、OpenCode Go、Git clone | T06〜T07、T11の一部 |
| M2: Turn / journal / SSE | Control Plane、Queue、Event Ingest、再接続 | T08〜T09 |
| M3: Lifecycle / recovery | abort / stop / delete / Reaper、故障試験、計測 | T10〜T11 |
| M4: MVP | 認証運用、quota、監視、CI、runbook | T12 |

## 3. タスク一覧

### T00: TypeScript workspace の基盤

- **成果物**: `package.json`、pnpm workspace、共通 tsconfig、Vitest、formatter / linter、`.gitignore`、`.env.example`、開発用 README
- **内容**: Node.js 24.x、TypeScript、Hono、Drizzle、テスト実行、型検査の共通設定。アプリと package の naming / import 規則を決める
- **完了条件**: 空の各 package を解決でき、root から型検査・テスト・format 検査が実行できる
- **依存**: なし

### T01: contracts / ID / SSE schema

- **成果物**: `packages/contracts`
- **内容**: 外部・内部 ID、API DTO、OpenCode V2 envelope、SSE event、内部 callback、Problem、cursor、Runtime generation、agentSeq / public seq の型と validation
- **完了条件**: OpenAPI と代表 fixture が一致し、`stream.continue` の例外、Turn 終端、message / event union を検証できる
- **依存**: T00

### T02: domain 状態機械

- **成果物**: `packages/domain`
- **内容**: Volume / Runtime / Turn の状態、Session phase 導出、dispatch_state、abort / complete、send / stop、delete / callback の遷移規則
- **完了条件**: 状態遷移表の全ケース、recovery_required、終端不変条件を unit test で確認できる
- **依存**: T00、T01

### T03: Supabase schema / migration / RLS

- **成果物**: `supabase/migrations`、`supabase/tests`、local Supabase 設定
- **内容**: private `control` schema、全 table、FK / CHECK / UNIQUE / index、RLS、認証前の API key prefix / runtimeId policy、worker / dispatcher role
- **完了条件**: local DB へ migration を適用でき、owner 分離、active Turn 制約、FK、TTL 対象を SQL integration test で確認できる
- **依存**: T00

### T04: DB package / repositories / JournalWriter

- **成果物**: `packages/db`
- **内容**: Drizzle schema、postgres.js 接続、owner 設定、Session / Turn repository、Idempotency、outbox、operation lease、共通 JournalWriter、quarantine reconciliation
- **完了条件**: Turn 受理と終端の transaction、agentSeq dedupe / gap、公開 seq、Queue outbox、lock 順を local Supabase で並列試験できる
- **依存**: T01、T02、T03

### T05: OpenCode V2 Adapter

- **成果物**: `packages/opencode-adapter`
- **内容**: 固定版 client、session / model / prompt / interrupt / messages / event、message 変換、inboxID + durable cursor 相関、OpenCode mock と fixture
- **完了条件**: prompt 応答前の execution event、旧 Turn の event 混在、複数 assistant message、interrupt、durable log 再読を contract test で確認できる
- **依存**: T00。T01 完了後は共通 contracts を利用する

### T06: Vercel Runtime / Volume Provider

- **成果物**: `packages/runtime-provider`、`runtime-image/Dockerfile`
- **内容**: Drive / Sandbox Adapter、fake、ensureRunning、stop / delete、generation、timeout 延長、custom image と Drive による再構築、旧 snapshot の非同期削除確認
- **完了条件**: fake の全ライフサイクル試験に合格し、実環境で Drive mount・停止・再開・削除確認を実行できる
- **依存**: T00、T01

### T07: runtime-agent

- **成果物**: `apps/runtime-agent`
- **内容**: Hono 内部 API、OpenCode process 管理、Git clone、spool / ack / resend、prompt-accepted、heartbeat / idle、二段階 shutdown、quarantine drain
- **完了条件**: agent 再起動、prompt 結果不明、abort 競合、spool 再送、cursor 確定を mock OpenCode / fake Provider で確認できる
- **依存**: T01、T04、T05、T06

### T08: Control Plane / Session API / operation worker

- **成果物**: `apps/control-plane` の Session API、Queue consumer、outbox dispatcher
- **内容**: API key 認証、Session CRUD、idempotency、operation / Queue publish、pre-warm、履歴取得、owner quota
- **完了条件**: API contract test、Function 中断、publish 重複、worker lease、owner 分離を確認できる
- **依存**: T01、T02、T04、T06

### T09: Turn execution / Event Ingest / SSE Relay

- **成果物**: messages / turns API、internal callback、Event Ingest、SSE Relay、Realtime 通知
- **内容**: Turn 受理、prompt dispatch、公開 seq 採番、terminal transaction、DB catch-up、stream.continue、TTL / 410
- **完了条件**: accepted 直後・delta 途中・終端直前・agent 再起動後の切断再接続で、重複・欠番なく再購読できる
- **依存**: T07、T08

### T10: abort / stop / delete / Reaper / fault injection

- **成果物**: 全ライフサイクル操作、Schedules、Reaper、故障試験
- **内容**: dispatching 中 abort、完了競合、二段階 shutdown、非同期 Snapshot 削除、停滞 operation、generation / recovery_required
- **完了条件**: 二重 Turn、二重終端、状態巻き戻り、旧 execution、孤立 Runtime / Drive / Snapshot が残らない
- **依存**: T09

### T11: 実環境 PoC と計測

- **成果物**: `scripts/verify-poc.ts`、計測結果、実環境設定、PoC レポート
- **内容**: OpenCode Go、GitHub private clone、credential brokering、SQLite / Drive、Snapshot 喪失、cold / warm start、料金、再接続
- **完了条件**: 設計 §21 の PoC-1〜4 と §23 の未検証事項を実機で確認し、MVP の timeout / SLO / quota を決める
- **依存**: M1 から順次実施。最終評価は T10 完了後

### T12: MVP hardening

- **成果物**: API key 運用、rate limit / quota、監視 / alert、CI、backup / restore、`docs/runbook.md`
- **内容**: secret rotation、ログ masking、DB advisors、定期実環境試験、運用復旧、コスト上限
- **完了条件**: 設計の MVP 完了条件をすべて満たす
- **依存**: T10、T11

## 4. 並行開発の順序

| Wave | 並行タスク | 統合後に進めるタスク |
| --- | --- | --- |
| A | T00 + T01 + T02、T03、T05 | 型・schema・OpenCode fixture を統合 |
| B | T04、T06 | DB と Provider fake を統合 |
| C | T07、T08 | runtime-agent と Control Plane を接続 |
| D | T09、T11の技術検証 | 垂直 Turn / SSE / 実機検証を統合 |
| E | T10、T11の故障・計測 | 全ライフサイクルと復旧を検証 |
| F | T12 | MVP 完成 |

## 5. 進行記録

| 日付 | 状態 | 内容 |
| --- | --- | --- |
| 2026-12-19 | 進行中 | Wave A を開始。TypeScript 基盤 / contracts / domain、Supabase schema、OpenCode Adapter に分割 |
| 2026-12-19 | Wave A 一部完了 | T00〜T02、T05 が完了。workspace 統合後の 358 tests が通過。T06 を開始 |
| 2026-12-19 | Wave A / B 進行中 | T03 が完了（82 assertions、security advisors 0件）。T04 を開始 |
| 2026-12-19 | Wave B 一部完了 | T06 が完了。runtime-provider を統合し、397 tests が通過 |
| 2026-12-19 | Wave C 並行開始 | runtime-agent はDB非依存のため、T04と並行してT07を開始 |
| 2026-12-19 | Wave B 完了 / C 進行中 | T04が完了し、DBを統合。400 tests通過、DB integration 9件は実環境で確認済み。T08を開始 |
| 2026-12-19 | Wave C 一部完了 | T07が完了し、runtime-agentを統合。425 testsが通過 |
| 2026-12-19 | Wave C 完了 / D 進行中 | T08が完了し、Control Planeを統合。438 testsが通過。T09を開始 |
| 2026-12-19 | Wave D 進行中 | T09が完了。全体で442 testsが通過。履歴routeの実接続を追加しつつ、T10を開始 |
| 2026-12-19 | 実接続を補強 | runtime-agentの履歴routeをT09 readerへ接続。runtime-agent 31 testsが通過 |
| 2026-12-19 | Wave D 完了 / E 進行中 | T10が完了。全check通過、448 tests通過。Reaper用RLSを追加修正しつつ、T11のPoCハーネスを開始 |
| 2026-12-19 | Wave E / F 並行中 | サブエージェントを無料モデルへ切替。T10 Reaper RLS、T11 PoCハーネス、T12 MVP hardening を並行実施 |
| 2026-12-19 | Wave E / F 完了 | T10 Reaper RLS（pgTAP 100 assertions）、T11 PoCハーネス（`scripts/verify-poc.ts` self-test 7/7・dry-run）、T12 MVP hardening（rate limit / log masking / API key 運用CLI / ops-alerts / CI / runbook）を統合。全check通過、466 tests通過（DB integrationは db 12 / control-plane 73） |
| 2026-12-20 | T11 レビュー反映 | subq-savant-1.4-free のレビュー指摘を修正。tombstone 自動チェックを設計（既定30日保持）に合わせ、ガイドのパス・保持期間・ダミー料金を修正。`scripts/verify-poc.ts` の ESLint / Prettier / 単体 tsc と root 全check（466 tests）が通過 |
