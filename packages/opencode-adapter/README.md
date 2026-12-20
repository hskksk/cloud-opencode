# `@cloud-opencode/opencode-adapter`

固定版 `@opencode/client` **2.6.4** と OpenCode V2 HTTP API だけを使う薄い Adapter です。
OpenCode V1 API（`role` / `parts` / `properties` 等）は使いません。

## 主なインターフェース

```ts
import {
  OpenCodeV2Adapter,
  createOpenCodeServeSpec,
  buildOpenCodeBasicAuthHeader,
} from '@cloud-opencode/opencode-adapter';

const serve = createOpenCodeServeSpec({ password: process.env.OPENCODE_PASSWORD! });
// serve.command / serve.args / serve.env.OPENCODE_PASSWORD / serve.expectedVersion === '2.6.4'

const adapter = new OpenCodeV2Adapter({
  baseUrl: serve.baseUrl,
  password: process.env.OPENCODE_PASSWORD!,
  defaultDirectory: '/vol/workspace',
  allowedAgents: ['build'],
  allowedModels: ['opencode-go/glm-5'],
  expectedServerVersion: '2.6.4',
});
```

- `getServerInfo()`: `GET /api/info`。Basic auth と固定 version を検証。
- `createSession()` / `ensureSession()` / `getSession()` / `verifySession()`:
  CP 払い出しの `id` で冪等作成。再開時は GET で `projectID` / `location.directory` を検証し、
  不一致は `OPENCODE_SESSION_MISMATCH`。
- `switchAgent()` / `switchModel()` / `listAgents()` / `listModels()` / `assertModelAvailable()`:
  prompt 前にエージェント・モデルを切替。allowlist と catalog で検証。
- `prompt()`: `POST /api/session/{id}/prompt`。`id` = `opencodeUserMessageId`、
  `metadata.managedTurnId` = Turn ID。応答は inbox item であり Turn 完了ではない。
- `interrupt()`: `POST /api/session/{id}/interrupt` の `interrupted` をそのまま返す。
  終端判定・inbox 照会は呼び出し側で行う。
- `listMessages()`: `GET /api/session/{id}/message` を OpenCode cursor で取得し、
  V2 user / assistant message を canonical `{ id, type, content, time }` に変換。
  非会話メッセージは除外し、`files` / `agent` / `model` / `finish` / `error` 等は保持。
- `listInbox()` / `cancelInboxItem()`: interrupt 確認・reconcile 用。
- `subscribeEvents()`: `GET /api/event` の live AsyncIterable。先頭に `server.connected`。
  reconnect / replay はしないため、切断時は `readDurableLog()` と messages で再同期する。
- `streamDurableLog()` / `readDurableLog()`: `/api/experimental/session/{id}/log`。
  `readDurableLog()` は `log.synced` の watermark まで読み、欠落・逆行を失敗として扱う。
- `createTurnCorrelator()`: `TurnEventCorrelator` を生成。

## `TurnEventCorrelator` の契約

```ts
const correlator = adapter.createTurnCorrelator({
  sessionId,
  turnId,
  opencodeUserMessageId,
  startCursor, // Turn 開始前に保存した durable cursor
});

const result = correlator.ingest(event);
if (result.accepted) {
  // 生 event は runtime-agent が events.ndjson へ保存する
}

// prompt HTTP 応答 + CP の prompt-accepted commit 後に開く
correlator.markPromptAccepted();
const releasable = correlator.drainReleasableEvents();
```

- `session.inbox.enqueued` / `delivered` の `inboxID === opencodeUserMessageId` で入力を相関。
  `metadata.managedTurnId` は相関に使わない。
- delivered 以後かつ `startCursor` 以後の最初の `session.execution.started` で実行を相関。
- 旧 Turn の event、他 Session、開始 cursor 以前、重複 event ID、終端後 event は受理しない。
- `session.step.failed` / `session.step.ended` / `session.tool.failed` / `session.idle` では終端しない。
- `session.execution.succeeded` / `failed` / `interrupted` で terminal。終端 event が Turn の末尾。
- 受理した event は `markPromptAccepted()` まで `drainReleasableEvents()` から返らない。
  これにより prompt 応答前に届いた execution event を保持し、`turn.started` より先に公開しない。
- `getAssistantMessageIds()` が複数の assistant message ID を重複なく返す。
- `getLastDurableCursor()` は受理した最後の durable cursor。log の最終 cursor は
  `readDurableLog().cursor`（`log.synced` watermark）を使う。

## 固定 version とテスト

- `@opencode/client`: `2.6.4`
- OpenCode CLI / server: `2.6.4`（`FIXED_OPENCODE_VERSION`）
- test 実行: `pnpm exec vitest run --config packages/opencode-adapter/vitest.config.ts`
- 型検査: `pnpm exec tsc -b packages/opencode-adapter/tsconfig.json`

## 統合時の注意

- `OpenCodeV2Adapter` は `packages/contracts` に依存しない package 内型で公開している。
  共通 contracts と接続する際は `OpenCodeV2Event` / `CanonicalMessage` /
  `TurnEventCorrelator` の戻り値を境界で写像する。
- `prompt()` は HTTP 結果不明時に別 message ID を作らない。同じ `userMessageId` で
  runtime-agent が照会・再試行する前提。
- `subscribeEvents()` の live 接続は揮発性。切断・overflow 時は
  `readDurableLog()` / `listMessages()` で補完する。
- `expectedServerVersion` の既定値は `2.6.4`。異なる server を許可する場合だけ `null` を明示する。
