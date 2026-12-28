# OpenCode・Runtime・Git / secret 設計

[設計書トップ](../design-doc.md) ｜ [前: イベント・SSE](event-streaming.md) ｜ [次: ライフサイクル](lifecycle.md)

## 11. OpenCode V2 Adapter

OpenCode V2 API の仕様の参照先と開発ルールは [opencode-api-reference.md](../opencode-api-reference.md) を参照する。

### 11.1 セッション作成

初回 Turn の DB transaction で `opencodeSessionId` を払い出す。agent はその ID を指定して `POST /api/session` を呼ぶ。

主な項目は次のとおりである。

- `id`: CP が払い出した OpenCode Session ID
- `title`: ManagedSession title
- `agent`: 許可リスト内の agent
- `model`: `{providerID,id,variant?}`。公開 API の `provider/model` 表記を Adapter で分解する
- `location.directory`: `/vol/workspace`
- `permissions`: 自動承認と初版の deny rule

同じ ID の作成は冪等に扱う。作成結果が不明なら別 ID で再作成せず、同じ ID の照会と再試行を行う。再開時は `GET /api/session/{id}` と location を確認し、想定外の project / directory なら `OPENCODE_SESSION_MISMATCH` として復旧を止める。

### 11.2 Model / agent の変更

Turn 単位の変更は prompt body に混ぜず、prompt 前に次を呼ぶ。

- `POST /api/session/{id}/agent`
- `POST /api/session/{id}/model`

許可された provider / model / agent のみ受け付ける。OpenCode Go の model ID は `opencode-go/<model-id>` とし、利用可能な model は起動時の server config / catalog で検証する。特定 model ID を設計上の固定値にはしない。

### 11.3 Prompt と結果不明の処理

`POST /api/session/{id}/prompt` に次を送る。

- `id`: CP が発行した `opencodeUserMessageId`
- `text`: Turn の入力
- `metadata.managedTurnId`: Turn ID

prompt API の応答は inbox へ登録された user message であり、Turn 完了ではない。worker が agent command を開始する前に `dispatch_state=queued→dispatching` とし、agent は Drive に prompt intent を保存してから呼び出す。応答を確認した agent は CP の `prompt-accepted` callback を呼ぶ。CP は Session → Turn を lock して条件付きで処理する。

- **pending**: `dispatch_state=accepted`、`status=running` にし、共通 JournalWriter で `turn.started` を追加して event 送信を許可する
- **aborting**: status は `aborting` のまま `dispatch_state=accepted` にし、`turn.started` だけを追加する。既存 abort operation があればそれを、なければ新しい interrupt operation を必ず登録し、応答 `action=interrupt` を返す。abort 要求を running へ巻き戻さない
- **終端済み**: `turn.started` を追加せず `action=drain_only` を返し、quarantine drain へ移す

agent は `continue / interrupt` の commit を確認してから、先に spool へ届いていた execution event を含む batch を送信する。`drain_only` では通常 batch を送らず quarantine で処理する。これにより公開 event が `turn.started` より先に現れず、dispatching 中の abort も消失しない。

HTTP 結果が不明な場合は、別 message ID で再送しない。`dispatch_state=reconciling` と `reconcile_deadline`（既定 5 分）を設定し、inbox / messages / active execution / agent spool を照会する。受理の証拠があれば `prompt-accepted` と同じ手順で `running` にしてから event を drain する。同じ ID・同じ内容の冪等性が固定版 API で保証され、未送信と確認できた場合だけ同じ ID で再送する。

確認できない場合は operation を `needs_attention` とし、公開 Turn は `pending` のまま自動再送しない。手動 reconcile で期限を明示延長しない限り、復旧期限または Turn timeout の早い方で、遅延 prompt を実行しないよう旧 Runtime を停止し、[§9.6](event-streaming.md) の quarantine drain で cursor を確定してから `failed(internal_error)`、failure detail `prompt_dispatch_unknown` で終端にする。cursorを確定できない場合も Turn は失敗にできるが、`opencode_session_state=recovery_required` で次の prompt を拒否する。pending が無期限に active Turn を占有する状態を作らない。

### 11.4 Abort

- `POST /api/session/{id}/interrupt` を呼ぶ
- HTTP `interrupted: true` だけで終了としない
- `session.execution.interrupted` を受け、reason と自前 abort operation を照合して `aborted` にする
- `shutdown / superseded / inactivity` を一律にユーザーの abort とみなさない
- `interrupted: false` では、inbox、active execution、保存した durable cursorを照会する。未配送の入力を固定版 API で取消でき、active execution がなく、後から実行されないことを確認できた場合だけ `aborted` にする。すでに終端ならその結果を使う。確認できない場合は `aborting` のまま reconcile し、確認期限後は旧 Runtime を停止してから `failed(internal_error)`（detail `abort_confirmation_timeout`）として遅延実行を防ぐ

### 11.5 履歴

- `GET /api/session/{id}/message` を使い、OpenCode の cursor で取得する
- V2 の message union に合わせ、`id`、`type`、`content`、`time` を中心とした公開 schema に変換する
- user message の `text / files`、assistant message の `content`、agent / model / finish / error などの差を保持する
- V1 的な `role / parts / properties` を前提にしない
- prompt 直後の inbox item が履歴にまだ現れない場合があるため、Turn の `inputText` と `opencodeUserMessageId` を別に保持する

### 11.6 Event と終端

| OpenCode event | ManagedTurn の処理 |
| --- | --- |
| `session.execution.succeeded` | `completed` |
| `session.execution.failed` | `failed`。構造化 error を保存し、秘密情報を masking する |
| `session.execution.interrupted` | abort operation と照合して `aborted` |
| `session.step.failed` / `session.step.ended` | event として中継するが Turn は継続 |
| `session.tool.failed` | agent が継続できるため Turn は継続 |
| SSE 切断 | Turn 状態は変更せず、spool / durable log で再同期 |
| `session.idle` | 補助情報にのみ使い、成功判定には使わない |

これらの終端判定には [§9.2](event-streaming.md) の inboxID・durable cursorによる Turn 相関が前提である。sessionID の一致だけで終端を現在 Turn に適用しない。1 Turn は複数の model step / assistant message を含み得るため、`opencodeUserMessageId` と `opencodeAssistantMessageIds[]` を分ける。

## 12. RuntimeProvider / VolumeProvider

```ts
interface VolumeProvider {
  create(input: CreateVolumeInput): Promise<VolumeRef>;
  describe(ref: VolumeRef): Promise<VolumeStatus>;
  delete(ref: VolumeRef): Promise<void>; // Idempotent. Not-found is success.
}

interface RuntimeProvider {
  ensureRunning(input: EnsureRuntimeInput): Promise<RuntimeHandle>;
  describe(ref: RuntimeRef): Promise<RuntimeStatus>;
  extendTimeout(ref: RuntimeRef, ms: number): Promise<void>;
  stop(ref: RuntimeRef): Promise<void>; // Idempotent.
  delete(ref: RuntimeRef): Promise<void>; // Idempotent deletion, including orphan snapshots.
  confirmDeleted(ref: RuntimeRef): Promise<boolean>; // Sandbox and snapshots are both absent.
}
```

Provider は DB を更新しない。呼び出し結果を Worker が `runtimes` / `volumes` / operation に反映する。

### 12.1 ensureRunning

1. 現在 generation の operation であることを確認する
2. Drive の状態と region を確認する
3. 旧 Runtime の read-write mount が残っていないことを確認する
4. 同一 generation の Sandbox が稼働中なら再利用する。停止済みの Sandbox が残っていれば、Drive のアンマウントと所有者タグを確認して削除する
5. `SANDBOX_IMAGE` から `persistent: false` で Sandbox を作成し、既存 Drive を `/vol` に mount する。新しい `currentSession()` と `domain(port)` を取得する
6. runtime-agent を detached に起動する
7. Runtime token、CP callback URL、固定 OpenCode version、model 設定を渡す
8. agent `/internal/health` と OpenCode readiness を確認する
9. ready より前に新しい Turn / Relay へ成功を通知しない

起動時は Drive と `meta.json` を確認し、Volume が空の新規作成と、既存 Volume の復旧を区別する。旧設定で作成された persistent Sandbox は停止時に削除し、次回起動でイメージから再作成する。

### 12.2 stop / delete

stop は次の順で行う。

1. 新規 dispatch を Session / Runtime の状態と generation で拒否する
2. `shutdown/prepare` を送り、agent HTTP server を維持したまま OpenCode event spool の CP ack を待つ。pending / reconciling / 終端済みの Turn は prompt-accepted を待たず quarantine drain を選ぶ
3. 残る event は `events?afterAgentSeq` で drain する。公開 journal に追加できない event は [§9.6](event-streaming.md) の reconcile API で処理し、cursorの確定を優先する
4. 通常 ack または quarantine の cursor確定が完了したら `shutdown/finalize` を呼び、OpenCode と agent を停止する
5. Sandbox Session を停止する
6. Provider 上の停止を確認し、Runtime を `stopped`、Session の `current_runtime_id` を NULL にする transaction を commit する

prepare / drain が期限内に完了しない場合は agent を強制停止しても Drive 上の spool を削除せず、次の復旧 Runtime で drain する。停止済みを装って event を破棄しない。

delete は stop に加え、Sandbox を `deleteOrphanSnapshots: true` で削除する。旧バージョンで作成された snapshot の削除は非同期で完了し得るため、worker / Reaper が Sandbox と旧 snapshot の双方の不在を describe / list で確認するまで削除 operation を完了にしない。read-write mount が外れたことと snapshot 削除を確認してから Drive を削除する。Provider の 404 は冪等な削除成功として扱うが、list の一時失敗は不在とみなさない。

### 12.3 Timeout 延長

- Runtime heartbeat は active Turn と lease を CP に通知する
- CP は busy 中、SSE 接続の有無に関係なく `extendTimeout()` を行う
- Lifecycle webhook の `sandbox.session.expiring` を延長の補助に使う
- 初版の Turn timeout は 60 分、Runtime の最大 24 時間より十分小さくする
- 延長不能、または上限に達した場合は Turn を `failed(runtime_lifetime_exceeded)` とし、Volume と会話は残す

## 13. GitHub clone と network / secret 設計

### 13.1 Session source

`POST /sessions` は次を受け付ける。

```json
{
  "source": {
    "type": "git",
    "url": "https://github.com/owner/repository.git",
    "ref": "optional-branch-tag-or-commit"
  }
}
```

- host は `github.com` だけを許可し、userinfo 付き URL、別 host への手動 redirect、local file、IP address を拒否する
- server 側の owner 別許可リストと照合し、GitHub token でアクセス可能な任意 repository の clone を API 利用者へ開放しない。初版は `GITHUB_ALLOWED_REPOSITORIES` で `owner/repository` を制限する
- `ref` 省略時は default branch とする
- clone は初回 Runtime 起動時に行い、`/vol/workspace` が未初期化の場合だけ実行する。同じ Drive 上の `/vol/.runtime-agent/tmp/workspace-<operationId>` に clone し、成功を確認して `/vol/workspace` へ rename してから完了 metadata を確定する
- clone 完了前に `meta.json` の状態を `cloning`、成功後に `ready` とする。中断した staging directory は同じ operation の retry で削除し、完了 marker のない `/vol/workspace` は自動削除せず `needs_attention` とする
- 失敗した Turn は `failed(repository_clone_failed)` とし、同じ source で retry する。remote URL や log に token を書かず、branch / tag / commit ref は shell 文字列ではなく引数配列で扱う
- 初版は submodule と Git LFS を保証しない。必要になった場合は追加の egress host と認証範囲を別途設計する
- clone 後の fetch / pull / push は初版の認証保証外とする。エージェントによる Workspace 内のファイル編集は可能とする

### 13.2 Credential brokering

GitHub token と OpenCode Go API キーは Vercel の secret 環境変数に置き、Sandbox の network policy が egress request の `Authorization` header に注入する。Sandbox 内の command から実キーを読めないようにする。Control Plane は `OPENCODE_GO_API_KEY` を OpenCode の `OPENCODE_API_KEY` としても使う。token 注入は domain 全体には行わず、GitHub は対象 repository の `info/refs` / `git-upload-pack` だけに一致する anchored path regex、OpenCode は `opencode.ai` の `/inference/openai/`（OpenCode Models）と `/inference/go/`（OpenCode Go）の path prefix に `Authorization` header を注入する。OpenCode の rule には trailing 403 を置き、非対象 path が credential なしで素通しになることを防ぐ。GitHub の `github.com` は認証なしの通常通信を許可し、`GITHUB_ALLOWED_REPOSITORIES` に含まれる repository の Git smart-HTTP endpoint にだけ read-only token を `Basic`（`x-access-token:<token>`）で注入する。各 Session の rule には、その owner と `*` の許可 repository だけを渡す。

| 通信 | 認証方式 | Sandbox 内の値 |
| --- | --- | --- |
| OpenCode → OpenCode Models / OpenCode Go | `opencode.ai/inference/{openai,go}/` への credential brokering | provider 有効化用の非秘密 placeholder (`OPENCODE_API_KEY`) のみ。実キーは置かない |
| agent → GitHub clone | `github.com` への read-only token brokering | token なし |
| agent → CP callback | Runtime 固有 Bearer token | 当該 generation だけの scoped token |
| agent → OpenCode | loopback Basic | 当該 process のみの random password |
| CP → Supabase | DB connection string / Supabase secret | Sandbox には渡さない |

実装は `packages/runtime-provider/src/vercel-runtime-provider.ts` の `buildVercelNetworkPolicy` と `VercelSandboxBackend.create` が `Sandbox.create({ networkPolicy })` に渡す。Control Plane は `OPENCODE_GO_API_KEY` がある場合、runtime-agent 向けに `OPENCODE_API_KEY=brokered-by-egress` を placeholder として渡し、runtime-agent はそれを `opencode serve` の子プロセスへ渡す。実キーは Control Plane の Vercel secret にだけ存在する。GitHub は `GITHUB_TOKEN` を network policy にだけ渡し、Session の `buildEnsureRuntimeInput` が owner と `*` の `GITHUB_ALLOWED_REPOSITORIES` から `githubAllowedRepositories` を組み立てる。credential brokering が成立しない場合は一時的な server 側注入へ fallback せず、設計をレビューしてから扱いを決める。

GitHub REST API では `GH_TOKEN=brokered-by-egress` を非秘密の placeholder として OpenCode に渡し、許可リポジトリの `/repos/{owner}/{repo}` 配下への GET にだけ実トークンを注入する。パスは英数字・ハイフン・アンダースコアのセグメントに限定し、未一致の API パスは 403 とする。GraphQL は Control Plane の中継に転送し、Vercel の Sandbox OIDC と Sandbox 名に結び付けた署名付き許可リストを検証する。`gh` 2.45 / 2.46 の Issue 一覧、PR 一覧、番号指定 PR 詳細と PR 作成に用いる既知の問い合わせだけを許可し、その他は拒否する。CLI のバージョン・オプションによっては非対応の問い合わせになるため、利用するバージョンで実機検証する。

Git push は既定で無効。`GITHUB_ALLOW_PUSH=true` で許可リポジトリの `git-receive-pack` にもトークンを注入する。PR 作成も既定で無効であり、`GITHUB_ALLOW_PR_CREATE=true` で有効になる。PR 作成時は repository node ID を GitHub で解決して許可リストと照合し、同一リポジトリ内の head のみを許可する。両方とも実際の書き込みにはトークン側の権限も必要。対応する作成操作は `gh pr create --head <branch> --base <base> --title <title> --body <body>` の基本形であり、ラベル・レビュアー等の追加 mutation や別フォークを head にする PR は未対応。中継には Control Plane の `VERCEL_PROJECT_ID` が必要。

GitHub token は必要 repository への内容 read に限定し、許可リストと network path matcher の両方で対象を制限する。OpenCode Go は Workspace の API キー / service account を使い、選択した Go plan がその key 種別を cover すること、利用上限、privacy 設定を確認する。clone 完了後に GitHub transform を削除する live policy 更新は、更新が live / saved で非原子的な点を検証したうえで MVP の追加 hardening とする。初版は対象 repository 以外には token を注入しない rule を必須とし、clone 後の fetch / pull の認証は保証しない。

Vercel / Supabase を東京に配置しても、LLM 側の処理 region・model 別の保持期間まで東京になるとは限らないため、OpenCode Go の model 別 privacy / retention を別のデータ所在条件として確認する。

### 13.3 Egress policy

既定は allow-all ではなく、次の最小 allowlist とする。

- CP の callback domain
- `opencode.ai` の必要 endpoint
- `github.com`
- Session 作成時に明示された追加 domain

追加 domain には credential transform を付けず、任意の secret を送らない。package registry を使う Workspace は `network.domains` で必要な exact hostname を指定する。公開 API では wildcard domain を受け付けず、domain fronting 対策が必要な credential 対象では Host header も固定する。

OpenCode には、自動承認と併せて次の制約を設定する。

- `question` を deny
- Workspace 外 directory への tool アクセスを hard deny
- credential path、`.env`、SSH key 等の読み取りを hard deny
- 不要な MCP / plugin を読み込まない
- managed `policies` を使い、session の wildcard allow で上書きできない安全側の制約にする
