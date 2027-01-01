# Cloud OpenCode Console

Control Plane のセッションを単一オーナーで利用する Next.js アプリです。

## デモモード

Console は既定でデモモードで開きます。Preview と Production のどちらでも、
GitHub OAuth や Control Plane の設定なしで、会話・セッション作成・送信・中断を試せます。
操作結果は同じブラウザータブで再読み込みしても引き継がれます。
デモ中の API リクエストは [`src/mock/`](src/mock/) が処理します。

実 API に接続する場合は、以下の GitHub OAuth と Control Plane の設定に加え、
デプロイ先の Console に `CONSOLE_MODE=live` を設定して再デプロイします。
`CONSOLE_MODE=demo` を指定すると明示的にデモで起動します。

## ローカル起動

Node.js 24 と pnpm 11 を使います。`apps/console/.env.local` にルートの
[.env.example](../../.env.example) の Console 設定を入力し、ルートで
`pnpm install --frozen-lockfile` と `pnpm dev:console` を実行します。

- GitHub OAuth App の callback URL は `${AUTH_URL}/api/auth/callback/github`。
- `AUTH_SECRET` は十分な長さのランダム値（例 `openssl rand -base64 32`）。
- `CONSOLE_GITHUB_USER_IDS` は許可する GitHub アカウントの数値 ID をカンマ区切りで指定します。
- Control Plane URL と API キーは Console サーバーに設定します。API キーには Console のオーナーに発行したものを使います。
  ローカルで同時起動する場合は、Console に `CONSOLE_MODE=live` を設定します。Control Plane の環境変数を設定してから
  `PORT=8787 pnpm dev:control-plane` を実行します。
- ホスト環境の `AUTH_URL` と Control Plane URL には HTTPS を使います。ローカルではループバック HTTP を使えます。

ログイン後、同一オリジンの `GET /api/control/health` と `GET /api/control/sessions` で接続を確認できます。

## Console の CI と Preview

CI は `pnpm check` に加えて Console の production build と Chromium の E2E を実行します。
E2E は、別プロセスの合成 Control Plane とテスト用の認証 Cookie を使う通常経路と、
OAuth と Control Plane を設定せずに開くデモ経路を検証します。
ローカルでは次の手順で再現できます。

```sh
pnpm --filter @cloud-opencode/console build
pnpm --filter @cloud-opencode/console exec playwright install chromium
pnpm --filter @cloud-opencode/console test:e2e
```

既存の Chromium を使う場合は `CONSOLE_CHROMIUM_EXECUTABLE` に実行ファイルのパスを指定します。

### Vercel の設定

1. リポジトリを Console 専用の Vercel プロジェクトに接続します。Root Directory は `apps/console`、
   Framework Preset は Next.js、Node.js Version は 24.x です。
   モノレポの `packages/contracts` とルートの lockfile がビルドから参照できる設定にします。
2. Preview に安定した HTTPS のブランチ URL を割り当て、そのオリジンを `AUTH_URL` に設定します。
   Preview はその URL で開き、GitHub OAuth App の callback URL を
   `${AUTH_URL}/api/auth/callback/github` に合わせます。Production 用の OAuth App と設定は別にします。
3. Preview に `AUTH_SECRET`、`AUTH_GITHUB_ID`、`AUTH_GITHUB_SECRET`、
   `CONSOLE_MODE=live`、`CONSOLE_GITHUB_USER_IDS`、`CONSOLE_CONTROL_PLANE_URL`、`CONSOLE_CONTROL_PLANE_API_KEY` を設定し、
   検証専用のオーナーと API キーを指定します。GitHub OAuth の許可対象と同じ利用者だけが
   Console からそのオーナーのセッションを操作できます。
4. ログイン後に health と一覧を開き、作成 → 指示 → 接続断と復帰 → 終了処理
   → 保存履歴の自動表示 → 削除を検証します。長い Turn でネットワークログを確認し、
   SSE の切断後に `Last-Event-ID` から続くことを確認します。
   Console の中継は最大 55 秒、Vercel Function の `maxDuration` は 60 秒です。
   Control Plane 側の期限も含めた実測は対象の Preview で行います。

PR は下から順に確認します。下の PR を squash merge した場合は、次のブランチを
マージ済みのベースへ載せ替え、PR のベースを付け替えてから差分を確認します。
