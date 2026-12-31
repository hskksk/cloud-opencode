# Turn-scoped Sandbox 再利用の実装計画

> **設計履歴**。この文書は検討・実装当時の記録です。現在の動作と設定は [システム仕様](../design-doc.md) を参照してください。

[設計メモ](turn-scoped-sandbox-reuse.md)

1. Provider に scoped 用の永続 Sandbox 作成・再開・停止を追加する。停止中に次世代の設定を適用し、再開後に新しい Sandbox session と Drive の接続を照合する。legacy の停止動作は維持する。
2. 新しい scoped Runtime に Session 固定名を割り当てる。既存の起動要求時刻と、再開元の Sandbox session ID を外部呼び出し前に保存する。応答を失った worker は同じ名前・履歴・Drive を再取得し、確認済みの同じ起動だけを引き継ぐ。
3. Turn の verify で停止・Drive 解放・当該 session の snapshot を確認する。snapshot が失敗または確認期限を過ぎた場合は、再作成が必要なことを Runtime 履歴に記録し、確認済みの Turn 結果を公開する。
4. Session DELETE で履歴にある全ての物理 Sandbox を名前で重複排除して削除する。Reaper は Session ロック下で idle 回収を予約し、Sandbox と snapshot の不在確認後に予約を解除する。回収によって Drive や Turn 履歴を削除しない。
   同名削除の要求は Runtime 履歴に一度だけ記録する。応答が不明な場合は不在を再確認し、不在を確認できるまで予約を維持する。
5. SQL migration を先に適用してから Control Plane を更新する。進行中の旧 Turn は履歴に保存した世代固有名で完了させ、次の Turn から固定名を使う。旧 Sandbox は Session DELETE または Provider の保持期限で回収する。
   放置 Sandbox の回収間隔は `SCOPED_SANDBOX_IDLE_DELETE_MS` で設定し、既定値は 8 日とする。
6. fake と Vercel SDK の契約テスト、Postgres を使った Turn・削除・Reaper のテストを実行する。実機確認では、2 Turn が同じ名前と異なる Sandbox session ID を使うこと、stop 後に Drive が外れて snapshot が切り替わること、DELETE 後の不在を確認する。

## 受け入れ検証

- 型検査、lint、フォーマット、Vitest は、空の使い捨て PostgreSQL に migration を適用して `TEST_DATABASE_URL` を指定した `pnpm check` で実行する。
- Vercel 専用試験 Project では `pnpm scoped:acceptance G1 --test-environment` で、同名再開・設定反映・Drive 再接続・snapshot 更新を確認する。試験用認証情報の設定は [runbook](../runbook.md#g1-と-f01f11-の検証-cli) を参照する。
