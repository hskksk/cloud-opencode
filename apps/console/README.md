# Cloud OpenCode Console

Control Plane のセッションを単一オーナーで利用する Next.js アプリです。

## ローカル起動

Node.js 24 と pnpm 11 を使います。`apps/console/.env.local` にルートの
[.env.example](../../.env.example) の Console 設定を入力し、ルートで
`pnpm install --frozen-lockfile` と `pnpm dev:console` を実行します。

- GitHub OAuth App の callback URL は `${AUTH_URL}/api/auth/callback/github`。
- `AUTH_SECRET` は十分な長さのランダム値（例 `openssl rand -base64 32`）。
- `CONSOLE_GITHUB_USER_IDS` は許可する GitHub アカウントの数値 ID をカンマ区切りで指定します。
- Control Plane URL と API キーは Console サーバーに設定します。API キーには Console のオーナーに発行したものを使います。
- ホスト環境の `AUTH_URL` と Control Plane URL には HTTPS を使います。ローカルではループバック HTTP を使えます。

ログイン後、同一オリジンの `GET /api/control/health` と `GET /api/control/sessions` で接続を確認できます。
