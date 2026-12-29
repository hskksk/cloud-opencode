# Cloud OpenCode システム仕様

Cloud OpenCode は、GitHub リポジトリを作業対象にできる OpenCode セッションを提供する。公開 HTTP 契約は [OpenAPI](openapi.yaml)、設定と障害対応の手順は [運用ランブック](runbook.md) に記載する。

## 仕様の構成

| 章 | 内容 |
| --- | --- |
| [ライフサイクルと API](design/lifecycle.md) | Session 作成、Turn 実行・中断、履歴、削除、回収 |
| [Sandbox・OpenCode・Git](design/runtime.md) | Sandbox の作成・再開・停止、Drive の所有確認、認証情報の扱い |
| [データモデルと状態](design/data-model.md) | DB の責務、公開 phase、冪等性、世代と lease |
| [イベントと SSE](design/event-streaming.md) | Journal、内部 callback、終端確定、再接続 |
| [設定・運用・検証](design/operations.md) | 既定値、Reaper、監視、回帰試験と実機試験 |
| [Console](console-design.md) | 画面、認証、Control Plane 中継とクライアントの状態 |

## 実行単位

- **Session** は、所有者、会話、Drive、Workspace の単位。作成時に Drive をプロビジョニングする。
- **Turn** は、指示一件の実行単位。同じ Session では同時に一件を受理する。実行経路は turn-scoped に統一されている。
- **Runtime** は、一件の Turn に対する予約と実行の記録。Turn ごとに新しい generation と Sandbox Session ID を使う。
- **Sandbox** は、Session にひもづく固定名の Vercel リソース。正常終了後は停止状態で保持し、次の Turn で再開できる。Sandbox の作成・再作成と、Turn ごとの Runtime 予約は別の操作である。

## コンポーネント

| コンポーネント | 責務 |
| --- | --- |
| Console / PoC CLI | Session と Turn の操作、結果の表示、SSE の再購読 |
| Control Plane | API 認証・認可、Turn 受付、状態の公開、Journal と Queue 制御 |
| Supabase Postgres | リソースの所有者、実行予約、冪等性、操作、イベント、履歴キャッシュ |
| Vercel Queue / worker / Reaper | 非同期処理、再配達、外部操作の照合、期限切れリソースの回収 |
| Vercel Sandbox / Drive | 実行環境と、Turn をまたぐ作業ファイル・OpenCode DB |
| Runtime Agent / OpenCode | 予約された Turn の実行、イベント転送、終了時の永続化と回収証跡 |

Control Plane は予約と公開状態を管理する。外部操作の前には Vercel のライブ状態で Sandbox の所有情報と Drive の接続を照合する。公開終端は停止と Drive の解放を確認してから確定する。

## 設計履歴

要件検討、移行、Sandbox 再利用の設計経緯は [設計履歴一覧](design/turn-scoped-sandbox.md) から辿れる。現在の動作と運用には上記の仕様各章を参照する。
