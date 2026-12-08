# Salesforce 接続の運用

プロジェクト設定の「営業」から、space ごとに Salesforce の組織を 1 つつなぐ。トークンは `crm_sf_connections` に暗号化して置き、暗号・復号・更新・取り消しは `src/lib/crm/sf/tokenStore.ts` だけがする。設計の経緯は PR20 の裁定（`.claude/handoffs/crm/pr20-sf-connection-decision.md`）にある。

## 接続アプリの設定

Salesforce 側の External Client App（または Connected App）は、次のとおりに作る。

- OAuth の範囲は `api` と `refresh_token` の 2 つだけにする
- コールバック URL は `https://<アプリのドメイン>/api/crm/salesforce/callback` を 1 つだけ登録する
- 「Web サーバーフローで secret を要求」「更新トークンフローで secret を要求」「PKCE を要求」を有効にする
- **Refresh Token Rotation は必須（新規の External Client App は外せない）**。更新のたびに新しい refresh token が返り、使い終わった古いものを再利用すると最新のものまで失効する。TaskApp は差し替えを保存し、同じ接続の更新を 1 本に絞る（更新の前に 30 秒の「借り」を取り、取れなければ今回は見送る）
- **PKCE も必須**。TaskApp は常に PKCE（S256）を付けて認可を始める
- **30 日使わないと refresh token が切れる**（アイドル期限）。切れた接続は「つなぎ直す」が出る
- 本番と develop は接続アプリを分ける。本番の client secret を develop・preview の環境変数に置かない
- **配布**: Local の External Client App は、作った Salesforce 組織でしか使えない。お客様の組織でつなぐには、Packageable にしてパッケージで配布する（具体の手順は Developer Edition 2 つでの実機確認のあとで書く）

## 環境変数

| 名前 | 中身 |
|---|---|
| `SF_CLIENT_ID` | 接続アプリのコンシューマー鍵 |
| `SF_CLIENT_SECRET` | 接続アプリのコンシューマーの秘密 |
| `SF_REDIRECT_URI` | 上で登録したコールバック URL と同じ値。リクエストの Host からは作らない |
| `OAUTH_STATE_SECRET` | state の署名の鍵（ほかの連携と共用）。SF の接続は `GOOGLE_STATE_SECRET` を使わない |
| `SYSTEM_ENCRYPTION_KEY` | トークンの暗号の鍵（ほかの連携と共用） |

4 つ目までのどれかが空だと、開始・callback・切断は `not_configured` で止まる。

## 鍵か DB が漏れたとき

`SYSTEM_ENCRYPTION_KEY` か、`crm_sf_connections` の中身が漏れたと分かったら、次の順で進める。順番を入れ替えない。

1. **接続アプリの client secret を入れ替える。** 更新トークンを使うには secret が要るので、盗まれたトークンはここで使えなくなる。新しい secret を `SF_CLIENT_SECRET` に入れて再デプロイする
2. **全行のトークンを取り消し、`needs_reauth` にする。** service role で全行を読み、1 行ずつ `revokeSfToken` を送ってから `status` を `needs_reauth` に変える。取り消しに失敗した行は控えておき、その組織の管理者に Salesforce 側での取り消しを頼む。この作業のスクリプトはまだ無い
3. **`SYSTEM_ENCRYPTION_KEY` を入れ替える。** ほかの連携のトークンも同じ鍵なので、そちらの手順もあわせて確かめる。SF のトークンは再暗号化せず、再接続で作り直す
4. **利用者に再接続を頼む。** プロジェクト設定の「営業」に「Salesforce につなぎ直してください」が出るので、つないだ人と付けられる人に連絡する

鍵に版を付けるときは、暗号文の先頭に `v2:` を付ける。接頭辞の無い暗号文は v1 として読めるので、列の追加も移し替えも要らない。
