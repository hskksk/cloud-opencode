# セッションの登録設定

Console の「登録設定」から Environment と GitHub リポジトリをそれぞれ保存できる。新しいセッションでは登録済みの組み合わせを選ぶ。Environment の省略時はデプロイの既定設定を使う。GitHub リポジトリの省略時は空のワークスペースを作る。GitHub URL の直接指定も使える。

| 登録 | 保存する項目 |
| --- | --- |
| Environment | 名前、追加で許可するドメイン、非機密の環境変数、任意の vCPU 数と Sandbox 実行時間 |
| リポジトリ | 名前、GitHub HTTPS URL、任意のブランチ・タグ・コミット。ref を省略すると clone 時点の既定ブランチを使う |

## 登録とセッション作成

- `GET /v1/environments` と `GET /v1/repositories` は API キーのオーナーの登録一覧を返す。
- 登録の上限はオーナーごとに Environment とリポジトリ各 100 件。上限に達すると新規登録は `409 PRESET_LIMIT_REACHED` を返す。登録済み ID の編集と削除はできる。
- `PUT` の ID にはクライアントが生成した UUID を使う。同じオーナーの同じ ID で再送すると同じ登録が置き換わる。複数タブから編集した場合は最後に反映された内容が保存される。`DELETE` は一覧から削除する。どちらも Drive や Sandbox の作成を伴わない。
- `POST /v1/sessions` には `environmentId` と `repositoryId` を任意で指定できる。ID と対応する直接指定（`network` または `source`）を同時に送ると 400 を返す。参照先がオーナーの一覧に存在しない場合は `PRESET_NOT_FOUND` を返す。
- リポジトリの登録時と新規セッションの作成時に `GITHUB_ALLOWED_REPOSITORIES` を照合する。private repository の資格情報はデプロイの GitHub 連携が担当する。既存セッションを再開するときは許可リストを再照合しない。アクセス取り消しは[運用手順](../runbook.md#登録リポジトリのアクセス取り消し)に従う。
- セッション作成のトランザクションで Environment 全体、登録名、clone URL と ref を保存する。登録の編集・削除が影響するのは今後作成するセッション。既存セッションの再開と、同じ Idempotency-Key による作成リクエストの再送では元の設定を参照する。

## Runtime への適用

- Environment を指定した Sandbox は Control Plane のホスト、`opencode.ai`、clone に必要な `github.com`、Environment の追加ドメインだけを許可する。追加ドメインは完全なホスト名で指定する。資格情報の設定はデプロイが担当する。従来のセッションは既存のネットワーク動作を引き継ぐ。
- vCPU 数は 1〜4、Sandbox 実行時間は 1〜30 分で指定できる。省略時はそれぞれ Vercel と Control Plane の既定値を使う。停止中の Sandbox は保存済みの設定で再開し、Snapshot 消失時はセッションの設定から再作成する。
- 登録した非機密の環境変数は OpenCode とそのワークスペースコマンドに渡す。予約名、改行、NUL を含む値は拒否する。変数の内容はオーナーの登録 API とデモのブラウザー内ストレージから読み取れるため、シークレットはこのフォームに入力しない。
- デモではブラウザー内に登録を保存し、Control Plane を起動せずに登録、編集、削除、セッション作成を操作できる。

[OpenAPI](../openapi.yaml) · [Issue #25](https://github.com/hskksk/cloud-opencode/issues/25)
