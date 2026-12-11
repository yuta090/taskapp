# CRM 仕様（v1.0・設計確定・未実装）

> 2026-12-03 確定。設計は fable-architect（第 5 版）。この文書が CRM の正本で、実装はこの順番（4 章）で進める。

TaskApp に、Salesforce（以下 SF）の標準オブジェクトにそろえた営業機能（取引先・責任者・リード・商談・ToDo・行動）を作る。使い勝手の手本は社内の別プロジェクト Portal の営業画面（`/sales`）。見た目は TaskApp のデザインシステム、表示速度は TaskApp の基準に従う。

確定した前提（ユーザー回答）:

1. 契約組織が自社の営業に使う。TaskApp 自身の営業でも実際に使う。データは TaskApp の中に持つ。画面が Salesforce（以下 SF）の API を毎回読む形にはしない。SF とは、設定した space だけ「表と表の間でデータを写す」同期をする（10 番）。
2. 表の仕様を SF の標準オブジェクト・標準項目にそろえる。SF 形式で読み書きする MCP を別に用意する。標準に無いものはカスタム項目として扱う。
3. 段階は分けるが最終的に全部作る。
4. **スコープはプロジェクト（space）単位。読み書きできるのは、権限をチェックで付けた人だけ。相手先（client / vendor）は締め出す。**
5. **商談のフェーズは、Portal が今使っている SF の実際の値（日本語の 10 段）をそのまま初期値にする。**「受注後の手続き中」の扱いも Portal に合わせる。
6. **外の AI からの書き込みは許す。削除は CLI だけ。複数件をまとめて書き換える操作は当面 UI からだけ。** MCP と CLI は 1 件ずつ。
7. **チェックを付けられるのは、組織の owner / admin と、その space の admin（社内）。**
8. **取引先は営業用のプロジェクト 1 つにまとめて使う。そのうえで、複数のプロジェクトをまたいで顧客を見られるようにしたい。**
9. **リード状況と ToDo の状況は仮の値で始め、設定画面で直す。外からデータを入れる手段はまず CSV。**
10. **同期の相手は SF（kintone・Notion とは同期しない）。向きは設定で選ぶ: SF → TaskApp だけ / TaskApp → SF だけ / 双方向。**
11. **プロジェクトをまたぐ一覧は「読むだけ・自動で寄せる」で確定。**
12. **SF との同期の 3 点（2026-12-03 回答）: 書き出しと双方向では SF の管理者に外部 ID の項目 `TaskApp_Id__c` を作ってもらう。双方向で同じ項目が両方で変わったら既定は SF を残す（設定で逆にできる）。削除はどちらの向きにも伝えない。**

コードで裏を取った点:

- `app_is_space_internal(p_space, p_org)` は「space がその組織のもの・組織の社内メンバー・space の役割が client / vendor でない」を見る（`20260911143112_space_role_boundary.sql`）。space の役割が無い社内メンバーは editor 扱いで真になる
- `spaces (id, org_id)` には一意の索引がある（`spaces_id_org_unique`）。組み合わせ外部キーを張れる
- CLI/MCP の `authorize()` は `spaceId` が必須。操作の種別に `bulk` がすでにある（`packages/mcp-server/src/auth/authorize.ts`）。`mcp_authorize` の実行権は service_role だけ
- space の鍵は `userId` が空のものがあり得る（`AuthContext.userId: string | null`）
- プロジェクト設定のメニューは `settings/settingsNav.ts` に節ごとに並ぶ（メンバー・社内承認・APIキー など）
- Portal のフェーズの出典: `Portal の docs/estimation/07_default_values.md` の 3-1。受注後の手続き中の定数は `Portal の src/lib/sales/repo.ts` の `POST_WIN_OPEN_STAGES`
- `change_log_attach` の実行権は誰にも無く、migration から呼ぶ。`pg_trgm` は入っていない

---

## 1. 判断とその理由

### 1-1. スコープ: space 単位にし、鍵は「チェックの表」に置く

**決定: CRM の表はすべて space 単位（`space_id` と `org_id` の両方を持つ）。行を読めるか・書けるかは、space のメンバーかどうかでは決めない。`crm_space_access` に行がある人だけが通る。**

- space のメンバーであることは、CRM では何の権限にもならない。client / vendor を space に招待しても、チェックの表に行が無いので 1 行も見えない。既定が「見えない」なので、足し忘れが漏れにならない。
- 判定は二重にする。チェックの行があること**かつ** `app_is_space_internal` が真であること。あとで組織の役割や space の役割が client / vendor に変わった人は、行が残っていても即座に通らなくなる。
- チェックの表には、client / vendor を入れられないトリガーを付ける（service role の書き込みにも効く）。

過去の「社内限定の絞りの足し忘れ」を構造で防ぐ仕掛け（4 つ）:

| 仕掛け | 中身 |
|---|---|
| ポリシーは関数 3 つだけを通す | `crm_` で始まる表のポリシーに書いてよいのは `app_can_read_crm` / `app_can_write_crm` / `app_can_manage_crm` だけ。`app_is_space_member` などの既存の補助関数を直接書かない |
| 取り付けの関数 | `crm_attach(regclass, 削除の水準)` が、RLS の有効化・`revoke all`・標準の 4 ポリシー・mfa ポリシー・`change_log_attach` をまとめて行う。新しい表は 1 行呼ぶだけ。実行権は誰にも付けず migration から呼ぶ（`change_log_attach` と同じ形） |
| カタログの検査 | `supabase/tests/` に、`public.crm_%` の全表を `pg_catalog` から調べるテストを置く。RLS が有効／mfa の RESTRICTIVE ポリシーがある／PERMISSIVE ポリシーの式が上の 3 関数のどれかを含む／anon と public に権限が無い／`space_id`・`org_id` と `spaces (id, org_id)` への外部キーがある。1 つでも欠ければ落ちる。各 migration の末尾にも同じ確認の `do $$` を置く |
| service role の出入口を絞る | CRM の表を service role で触ってよいのは `packages/mcp-server` の CRM の道具と、SF との同期の実行（PR21〜PR23）だけ。ポータルの経路（`src/app/portal`・`src/app/api/portal`）とチャネルの経路に `crm_` の文字列が無いことを単体テストで確かめる |

1-1 で前に挙げた懸念への答え:

| 懸念 | 答え |
|---|---|
| 受注前の置き場が無い | 営業用のプロジェクトを 1 つ作り、そこで CRM を有効にする（例「営業」）。受注前の取引先・リード・商談はそこに置く。納品のプロジェクトとは別の space になる。相手先はこの space に招待しない（招待しても見えない） |
| 同じ会社が複数の space にまたがる | space が違えば別の行として持つ。SF で言えば別の組織に当たる。**space をまたぐ参照（外部キー）と行の移動は作らない**。外部キーはすべて `(親の id, space_id)` の組み合わせにし、DB で越えられなくする。またいで「見る」ことは 1-8 の形でできる |
| space 内の二重登録 | 取引先を作るとき、手元の全件と名前・フリガナ・電話を照合し、似た行があれば作成行の下に出す（止めはしない） |
| 営業の space から納品のプロジェクトへのつながり | PR19 で対応表 `crm_account_projects`（営業の space の取引先 → 同じ組織の別の space）を足す。リンクは CRM を読める人にだけ出す |
| space を移したくなったとき | 書き出しと取り込み（SF 形式）で移す。行の `space_id` は書き換えられない |
| 複数の営業チーム | チームごとに space を分ければ、見える範囲がそのまま分かれる |

- 却下した案（組織単位＋チェックの表）: ユーザーの「プロジェクト単位でないと困る」に合わない。
- 却下した案（space 単位で、space の社内メンバー全員に開く）: 「チェックを付けた人だけ」に合わず、足し忘れの型が再発する。
- 不可逆の度合いは高い。space 単位から組織単位へ戻すには、全行の名寄せが要る。

### 1-2. チェックの表と、読める人・書ける人

**決定: 表は `crm_space_access`（space × 人で 1 行）。行があれば読める。`can_write` が真なら書ける。チェックを付けられるのは、組織の owner / admin と、その space の admin（社内）。付ける人自身も、チェックが無ければ読めない。付ける権限と読み書きの権限は別物で、自分が持っていない「編集」も他人に付けられる。**

| 操作 | 許す人 | 判定 |
|---|---|---|
| 読む | チェック（見る）が付いた社内の人 | `app_can_read_crm(space_id, org_id)` |
| 追加・更新、責任者・活動・商談の責任者の役割の削除 | チェック（編集）が付いた社内の人 | `app_can_write_crm(space_id, org_id)` |
| 取引先・商談・リードの削除 | 付けられる人（下の 3 者）で、かつ編集のチェックがある人 | `app_can_manage_crm` かつ `app_can_write_crm` |
| チェックの付け外し、選択肢とカスタム項目の定義、SF との接続と同期の設定（編集のチェックも要る） | 組織の owner / admin、その space の admin（社内） | `app_can_manage_crm(space_id, org_id)` |
| 取引開始済みのリードの更新 | 誰も不可（変換の関数だけ） | `using (... and not is_converted)` |
| チェックの無い社内メンバー / client / vendor / anon | すべて不可 | 行が無い＋ grant 無し |

関数の中身（3 つとも SQL・stable・definer・`search_path = public`。実行権は authenticated と service_role）:

```sql
-- 読める: チェックの行がある ＋ 今も社内（space の役割が client / vendor でない）
app_can_read_crm(p_space, p_org) :=
  exists (select 1 from crm_space_access a
           where a.space_id = p_space and a.org_id = p_org and a.user_id = auth.uid())
  and app_is_space_internal(p_space, p_org)

-- 書ける: 上に加えて can_write
app_can_write_crm(p_space, p_org) :=
  exists (select 1 from crm_space_access a
           where a.space_id = p_space and a.org_id = p_org and a.user_id = auth.uid() and a.can_write)
  and app_is_space_internal(p_space, p_org)

-- チェックを付けられる: space がその組織のもの ＋（組織の owner / admin、または社内でその space の admin）
app_can_manage_crm(p_space, p_org) :=
  exists (select 1 from spaces s where s.id = p_space and s.org_id = p_org)
  and ( app_is_org_owner_or_admin(p_org)
        or ( app_is_org_internal(p_org)
             and app_space_role_of_caller(p_space) = 'admin' ) )
```

- 読むと書くを分ける理由: 列 1 つで済み、「金額は見るが触らない人」（経営・経理）を事故なく入れられる。鍵の read / write とも対応する。
- space の役割（admin / editor / viewer）は CRM の権限に使わない。space の viewer でも、編集のチェックがあれば書ける。権限の出どころを 1 か所にするため。
- 自分が持っていない「編集」を他人に付けられるようにした理由: 付けられる人は自分にも付けられるので、禁じても 1 手増えるだけで何も守れない。禁じると、最初の 1 人を誰も入れられなくなる。代わりに、付け外しはすべて `change_log` に残し、設定の節に「付けた人・日時」を出す。
- space の admin を含めたことの帰結: space の admin は、その気になれば自分にチェックを付けて営業データを見られる。**営業のプロジェクトでは、space の admin にする人 = 営業データを任せられる人**になる。設定の節の説明文にこれを書く。space の役割が admin でも、組織の役割が client の人は通らない（`app_is_org_internal` で落ちる）。組織の役割に admin はまだ無い。判定は既存の `app_is_org_owner_or_admin` をそのまま使うので、将来 admin を足すとその人も付けられる人に入る。
- 所有者（`owner_id` = SF の OwnerId）は表示と絞り込みに使うだけで、権限には使わない。「担当」の候補は、その space でチェックが付いている人。
- CRM を使い始める操作は `rpc_crm_enable_space(p_space)`（definer）。`app_can_manage_crm` と二要素認証を確かめ、選択肢の初期値を入れ、呼んだ本人に編集のチェックを付ける。2 回呼んでも同じ結果になる。
- チェックを付ける画面の置き場所: **プロジェクト設定に「営業」の節を足す**（`settings/CrmAccessSettings.tsx`。`settingsNav.ts` の「プロジェクト運用」の節、「メンバー」の下）。付けられる人にだけ出す。中身は「営業機能を使う」のボタン（未開始のとき）と、社内の人の一覧に「見る」「編集」の 2 つのチェック。client / vendor は一覧に出さない。チェックはその場で保存する。メンバー設定の表には混ぜない（space の役割と別物だと分かるようにする）。
- プランでの出し分けは RLS に入れない。`PLAN_FEATURES` に `crm` を足し、当面は全プランで真。段階公開の間は `src/lib/crm/access.ts` の許可リスト（環境変数の組織 ID）で、設定の「営業」の節そのものを隠す。

### 1-3. SF にそろえる範囲

**決定: 表と列は Postgres の流儀（`crm_` で始まる表名・snake_case の列）のまま、SF の標準オブジェクト・標準項目と 1 対 1 で対応させる。対応の正本は `src/lib/crm/sf/schema.ts`。SF 形式（`Account` / `StageName` など）を話すのは MCP・CLI・取り込み画面の出入口だけ。**

| 論点 | 決定 | 理由 |
|---|---|---|
| オブジェクト | Account / Contact / Lead / Opportunity / OpportunityContactRole / Task / Event の 7 つ。Task と Event は 1 つの表 `crm_activities` に持つ | 取引先の履歴が 1 クエリで時系列に並ぶ |
| 列名 | SF の標準項目名を snake_case にしたもの。別名を付けない | 対応表を機械的に保てる |
| 選択肢の値 | レコードには文字列の値（SF の API 名）を持つ。**値は Portal の SF の実際の値に合わせる。フェーズは日本語のまま**（`見積提出` など）。API 名と表示名が同じ値でも、表示は必ず表示名（label）を通す | Portal と同じ値なら、Portal の SF の書き出しをそのまま取り込める |
| 属性を持つ選択肢 | フェーズ・リード状況・ToDo の状況は space ごとの表（SF の `OpportunityStage` / `LeadStatus` / `TaskStatus` と同じ形）。レコードから `(space_id, 値)` の外部キーで参照する | フェーズには IsClosed / IsWon / 確度、リード状況には IsConverted、ToDo の状況には IsClosed が付く。値が日本語でも英語でも、判定は属性で行える。コードに値の文字列を埋めない |
| 受注後の手続き中 | フェーズの表に独自の列 `is_post_win` を持つ（SF 形式では `IsPostWin__c`）。初期値は `社内手続き` と `スケジュール調整` が真 | Portal は定数（フェーズ名の配列）で持つが、TaskApp はフェーズ名を space ごとに変えられるので、名前でなく属性で持つ |
| 新規の商談の既定 | フェーズの表に独自の列 `is_default` を持つ。初期値は `見積提出`。完了予定日の既定は作成日 + 30 日（Portal と同じ） | |
| その他の選択肢 | Industry / LeadSource / Type / Rating / Priority / 役割は、文字列の列＋コード上の定数（`src/lib/crm/picklists.ts`）。DB で値を縛らない | 知らない値は取り込み、そのまま表示する |
| 派生項目 | 商談の `is_closed` / `is_won` と活動の `is_closed` は、DB トリガーが選択肢の表から写す。`probability` と `forecast_category` は、フェーズを変えたときに既定値を入れる（その後の手直しは可） | 画面・CLI・MCP のどこから書いても食い違わない |
| ID | 主キーは uuid。SF 形式の `Id` には uuid を出す。取り込み元の SF の ID は `sf_id` 列（space 内で一意・空可） | 同じ ID で取り込みを繰り返しても二重にならない |
| 所有者 | `owner_id` = OwnerId。値は TaskApp のユーザー ID。取り込み時は SF のユーザー ID かメールとの対応表を受け、対応が無ければ空にして元の値を `custom_fields` に残す | |
| 関連先（WhoId / WhatId） | 多相キーにせず実列: `who_contact_id` / `who_lead_id`、`what_account_id` / `what_opportunity_id` | 多相キーは外部キーが張れない |
| 管理項目 | CreatedDate → `created_at`、CreatedById → `created_by`、LastModifiedDate → `updated_at`、LastModifiedById → `updated_by`。IsDeleted は常に false | 消した記録は `change_log` |
| カスタム項目 | 全表に `custom_fields jsonb` を最初から持つ。キーは SF の API 名。`__c` で終わるキーがカスタム項目、終わらないキーは「列にしていない標準項目」の控え。定義の表と画面は後の PR | 取り込みで値を捨てずに済む |
| TaskApp 独自の列 | フリガナ（`name_kana` など）とアーカイブ（`archived_at`）。SF 形式では `__c` を付けて出す | |
| 列にしない標準項目 | Shipping*、Mailing*、ReportsToId、Fax、Birthdate、RecordType、副担当（Portal の `SubOwner__c`）など。`custom_fields` に入る | 列の追加は後からできる |
| 必須 | SF と同じ: 取引先は Name、責任者とリードは LastName（リードは Company も）、商談は Name / StageName / CloseDate | |

### 1-4. その他の表の判断

| 論点 | 決定 | 理由 |
|---|---|---|
| ToDo と tasks | 別の表（`crm_activities`）。tasks と共用しない | tasks は `ball` と `client_scope` により相手先に見える。同じ space の中でも境界が違う |
| 活動の記録 | 完了済みの Task（`task_subtype` が Call / Email）として持つ | Portal と同じ形 |
| 取引先の履歴用の `account_id` | 活動に派生列として持ち、トリガーが関連先から入れる。商談・責任者の取引先を付け替えたら追従させる | SF の Task.AccountId と同じ |
| 商談と責任者 | `crm_opportunity_contact_roles`（多対多・役割・主は 1 件まで） | |
| リードの変換 | DB の関数 1 本で、取引先（新規か同じ space の既存）・責任者・商談（任意）を 1 トランザクションで作る。リードは消さず `is_converted` と作成先の ID を持つ | SF の convertLead と同じ結果 |
| 見積・請求 | つながない | 別に判断する |
| 通貨・副担当・課 | 入れない（円だけ。所有者は 1 人） | 要るならカスタム項目 |

### 1-5. 画面

| 論点 | 決定 |
|---|---|
| 入口 | LeftNav のプロジェクトのメニュー（タスク・会議・Wiki などの並び）に「営業」を足す。**自分にチェックが付いている space でだけ出す** |
| URL | `/[orgId]/project/[spaceId]/crm/{todos,opportunities,leads,accounts,contacts,search}`。`.../crm` は `todos` へ転送 |
| 詳細 | Inspector（400px）だけで始める。全画面の取引先ページは最後の PR の候補。URL `.../crm/accounts/[id]` を空けておく |
| 選択と絞り込み | URL のクエリに持つ（`?account=<id>&owner=me`）。`history` を直接書き換え、ルート遷移しない。履歴の積み方は `TasksPageClient.tsx` に合わせる |
| 編集 | 項目ごとのその場編集で即保存（変えた列だけ `update`）。保存ボタン・編集モードなし。「見る」だけの人には欄を読むだけで出す |
| 新規作成 | 一覧の上の常設の行に最小項目を打って Enter。直後に Inspector が開く。ID は画面で作る。商談はフェーズ `見積提出`・完了予定日は作成日 + 30 日で作る |
| 一覧の形 | 商談も Portal のカードにせず、TaskApp の行（`.row-h`）にする |
| 画面の言葉 | 取引先 / 取引先責任者（タブは「責任者」）/ リード / 商談 / ToDo / 行動（Event）/ フェーズ / 所有者は「担当」。「相手先」と混ぜない |

Portal の工夫の採否:

| 工夫 | 入れる PR | 補足 |
|---|---|---|
| 担当で絞り込む | PR1 から | 「自分 / 全員 / 担当者を選ぶ」。「自分が登録」「課」「副担当」は入れない |
| 商談の状況の見方 | PR3 | **Portal と同じ 5 つ**: 未完了すべて（既定）/ 受注前の進行中 / 受注後の手続き中 / 受注（直近 90 日に更新）/ 失注（同）。「受注後の手続き中」は `is_closed = false` かつフェーズの `is_post_win` が真 |
| 表示（すべて / 要対応のみ） | PR4 | |
| 抜け漏れの判定 | PR4・PR5 | **Portal と同じ**: 完了した商談は判定しない。受注後の手続き中は「期限切れの ToDo あり」だけ見る。それ以外は「期限切れの ToDo あり」「次の ToDo が未設定」「完了予定日を過ぎている」の 3 つ。リードは未着手 3 日超。純粋関数を `src/lib/crm/followUp.ts` に置き、引数にフェーズの属性を渡す |
| 関連リストから新規作成 | PR2 から | Inspector の関連の節の「＋」。親を引き継ぐ |
| フェーズの帯 | PR3 | 商談の Inspector 上部に有効なフェーズを並び順で出し、押すと変わる。10 段あるので、帯は折り返さず横スクロールにし、今のフェーズを見える位置へ寄せる |
| 期日で分けた ToDo | PR4 | 期限切れ / 今日 / 明日以降 / 期日なし。行から 1 クリックで完了。「今日」は `jstNow` で決める |
| リードの取引開始 | PR5 | Inspector 内のパネル |
| 横断検索 | PR9 | 2 文字以上・種類ごと上位 10 件 |
| アラーム・完了時の次の ToDo | PR15 | 既存の通知の経路（`delivery.ts`）に載せる |
| 並べ替え・一括操作・保存する見方 | PR17 | 一括操作は UI だけ |

### 1-6. 表示速度

件数の想定（1 space）: 取引先 〜5,000、責任者 〜10,000、未変換のリード 〜2,000、未完了の商談 〜500、未完了の ToDo 〜1,000。

| データ | 取り方 | キー |
|---|---|---|
| 自分のチェック | 自分の行を全 space 分。LeftNav の出し分けとページの門番に使う。永続キャッシュに載せる | `['crm','access','mine',orgId]` |
| space のチェックの一覧 | 担当の候補と設定画面に使う | `['crm','access',spaceId]` |
| 取引先 | `description` と `custom_fields` 以外を全件。1,000 件ずつ range（`collectRemainingPages` の型）。上限 5,000 件 | `['crm','accounts',spaceId,V]` |
| 責任者 | 同上。上限 10,000 件 | `['crm','contacts',spaceId,V]` |
| リード（未変換） | `is_converted = false` を全件。上限 5,000 件 | `['crm','leads',spaceId,'open',V]` |
| 選択肢の 3 表 | 全件。staleTime 30 分 | `['crm','picklists',spaceId]` |
| 商談（未完了） | `is_closed = false` を全件。受注前と受注後の手続き中は画面側で分ける | `['crm','opportunities',spaceId,'open',V]` |
| 商談（受注・失注） | `updated_at` が直近 90 日。「古いものも」で期間を広げて取り直す | `['crm','opportunities',spaceId,'closed',{days}]` |
| ToDo（未完了） | `is_closed = false` の Task を全件 | `['crm','activities',spaceId,'open',V]` |
| 完了・活動の履歴 | 親ごとに新しい順 50 件＋「もっと見る」 | `['crm','activities',spaceId,'history',{accountId}]` ほか |
| 1 件の詳細 | Inspector を開いたとき。一覧の行を先に描く | `['crm','account',spaceId,id]` ほか |
| 横断検索 | invoker の RPC。250ms 待ってから | `['crm','search',spaceId,q]` |

- **担当・状況・要対応・検索語はキーに入れない**。全件を持ち、画面側（`useMemo`）で絞る。
- マウント時のクエリは全部並列。`enabled` は URL の `spaceId` だけに依存させる。**自分のチェックの取得を待ってからデータを取りにいかない**（権限が無ければ RLS が 0 行を返すだけ。門番の表示は別に出す）。
- 抜け漏れのタイルと「次の ToDo」は、未完了の商談と未完了の ToDo から画面側で計算する。
- 一覧はすべて `@tanstack/react-virtual`。Inspector は `next/dynamic`（`ssr:false`）＋スケルトン。
- 行に出す取引先名は PostgREST の埋め込みで取る。**外部キー名を必ず書く**。担当者名は `useOrgMembers`。`profiles` を埋め込まない。
- 上限を超える space は、サーバー検索に切り替える（`useFiles` の 500 件超と同じ型）。作るのは PR6（取り込み画面と同じ PR）。
- Realtime は使わない。
- RLS の関数は行ごとに呼ばれる。`crm_space_access` は主キー `(space_id, user_id)` で引けるので、1 回の判定は索引 1 回で済む。クエリには必ず `space_id = ...` の条件を付け、判定する行を絞る。5,000 行を読む時間は page-perf-reviewer が PR1 で実測する。

### 1-7. 後から変えにくい判断・変えやすい判断

変えにくい（今回決め切った）:

1. space 単位にすること。space をまたぐ参照（外部キー・対応表・組織単位のマスタ）を作らないこと。またいで見るのは画面側だけ
2. 権限の出どころを `crm_space_access` の 1 表にし、ポリシーを 3 つの関数に寄せること
3. 子の表すべてに `space_id` と `org_id` を持たせ、親とは `(id, space_id)` の組み合わせ外部キーで結ぶこと
4. 表と列を SF の標準と 1 対 1 にすること（表名 `crm_accounts / crm_contacts / crm_leads / crm_opportunities / crm_opportunity_stages / crm_lead_statuses / crm_task_statuses / crm_opportunity_contact_roles / crm_activities`）
5. 選択肢を文字列の値で持ち、属性のある 3 つだけ space ごとの表にすること。判定は値でなく属性で行うこと
6. 主キーは uuid、SF の ID は `sf_id`
7. 活動を tasks と別の 1 つの表にし、関連先を実列で持つこと
8. 同期を「控えとの差を写す」1 つの仕組みにし、削除を伝えないこと。SF の接続を space ごとの CRM の表に持つこと
9. MCP と CLI に複数件の書き込みを出さないこと（出すのは後から足せる。出したものを引っ込めるのは難しい）
10. URL `/[orgId]/project/[spaceId]/crm/*`

変えやすい:

- 列の追加、その他の選択肢の space ごとの設定、通貨
- チェックを付けられる人の範囲（関数 1 つ）、読める人をさらに絞る（関数 2 つ）
- 「同じ会社」の寄せ方（画面側の純粋関数）
- 同期の対象・間隔・安全弁のしきい値・残す側の既定
- フェーズの初期値（新しく有効にする space から効く。既存の space は設定画面で直す）
- 全画面の詳細ページ、並べ替え、保存する見方、サーバー検索

### 1-8. プロジェクトをまたいで顧客を見る

**結論: できる。形は (c)「横断して見る画面だけを作り、自分にチェックがある space の分だけを集める」にする。同じ会社かどうかは、表でつながず、法人番号（無ければ正規化した取引先名）で画面側が寄せる。(a) は採らない。(b) は、手で結びたいという声が出るまで作らない。**

| 案 | 判定 | 理由 |
|---|---|---|
| (a) 組織単位の顧客マスタを各 space の取引先が参照する | 採らない | マスタの行（会社名・法人番号）を誰に見せるかという、2 つ目の境界が要る。CRM に触れる人全員に見せると、権限の無い space の顧客の存在が会社名で漏れる。絞ると、参照先が読めない取引先が生まれる。「space 単位・チェックを付けた人だけ」が崩れる |
| (b) space の取引先どうしを結ぶ対応表 | 今は作らない | 結びの行そのものが「向こうの space にこの会社がある」という情報になる。両側を読める人にだけ見せる・作らせるポリシーが要り、新しい境界の設計になる。(c) で足りなくなったら Fable に戻す |
| (c) 横断して見る画面だけ | **採る** | 新しい表もポリシーも要らない。RLS がそのまま効くので、片方の space にしか権限が無い人には、もう片方の行が 1 行も届かない。寄せる計算は、その人の手元に届いた行だけで行う |

形:

- URL は `/[orgId]/crm/accounts`（組織の階層。読むだけ）。入口は LeftNav の「事務所」の節の「顧客（横断）」。**チェックのある space が 2 つ以上ある人にだけ出す**。
- データは、space ごとの既存のキャッシュ（`['crm','accounts',spaceId,V]` など）を `useQueries` で並べて使う。横断用の新しいクエリも RPC も作らない。space の一覧は `['crm','access','mine',orgId]` から取る。
- 一覧は「会社」で 1 行にまとめる。寄せる鍵は、法人番号があれば法人番号、無ければ正規化した取引先名（全角半角・空白・「株式会社」などの位置をそろえる。純粋関数 `src/lib/crm/companyKey.ts`）。行を開くと、プロジェクトごとの取引先・未完了の商談・次の ToDo が並ぶ。押すと、そのプロジェクトの営業の画面で開く。
- 編集はしない。直すのは各プロジェクトの画面。
- 名前で寄せた行には「名前が同じ」と出し、法人番号で寄せた行と見分けられるようにする（別の会社が同名のことがある）。

漏れないことの根拠:

- 集めるのは、その人の RLS を通った行だけ。definer の関数・service role・ビューを使わない。
- 「ほかのプロジェクトにもこの会社があります」のような、読めない行の存在を示す表示・件数を出さない。
- 取引先を作るときの二重登録の警告（1-1）も、同じ space の中だけで照合する。ほかの space とは照合しない。

v1 の表に今のうちに入れておくもの:

- `crm_accounts.corporate_number`（法人番号・13 桁・空可）。PR1 で入れる。取り込みと画面で埋めていけば、あとで寄せる精度が上がる。
- 全表の `org_id`（入れてある）。
- ほかには要らない。対応表もマスタへの参照の列も、空けておかない。(b) を後で足すことになっても、列の追加で済む。

### 1-9. Salesforce との同期

**決定: space ごとに SF の組織 1 つとつなぎ、向き（取り込みだけ / 書き出しだけ / 双方向）を設定で選ぶ。どの向きも「前回そろえた中身（控え）との差だけを写す」1 つの仕組みで動かす。削除はどちらの向きにも伝えない。設定と確定は画面からだけ。**

データは TaskApp の表が持つ。画面・MCP・CLI は SF を読まない。SF を読むのは同期の実行だけ。

#### 接続と認証

| 論点 | 決定 | 理由 |
|---|---|---|
| つなぐ単位 | **space ごと**。1 つの space は SF の組織 1 つとだけつながる。同じ SF の組織を、同じ TaskApp の組織の 2 つの space につなぐことは断る | CRM の境界が space だから。2 つの space が同じ SF と双方向で動くと、行が増え続ける |
| 認証の方式 | OAuth 2.0 の認可コード（PKCE つき）＋リフレッシュトークン。TaskApp が 1 つの Connected App（External Client App）を持ち、利用者の SF の管理者が画面で承認する。本番・Sandbox・My Domain のログイン先を選べる | Portal の JWT Bearer（`src/lib/salesforce/jwt.ts`）は、SF 側で証明書の登録と利用者の事前承認が要る。自社の 1 組織向きで、契約組織ごとに頼む形に向かない。REST の呼び方・続きの取り方・composite は Portal の `client.ts` を手本にする |
| SF 側の利用者 | **連携専用の SF ユーザー**で承認してもらう（設定画面で勧める）。同期が読める・書ける範囲は、その SF ユーザーの権限で決まる | 個人のユーザーでつなぐと、その人の退職で止まる。権限も広すぎる |
| トークンの置き場所 | **CRM 専用の表 `crm_sf_connections`**（space ごとに 1 行）。持つのは `refresh_token_encrypted`・`instance_url`・SF の組織 ID・承認した SF ユーザー・つないだ人。アクセストークンは保存せず、実行のたびに取り直す | 下の「`integration_connections` に載せない理由」 |
| 暗号 | 既存の `encrypt_system_secret` / `decrypt_system_secret`（service_role だけ）。**平文の列は最初から作らない**。authenticated には秘密でない列だけを列指定で grant する | 7/23 の是正の終着点と同じ形で始める |
| 復号の失敗 | 「RPC の失敗（一時）→ 例外にして次回やり直す」「復号結果が空（恒久）→ 止めて再接続を求める」を分ける | 是正のときに出た型。一時の障害で同期を恒久停止にしない |
| 保存の書き方 | select → update / insert。upsert を使わない | 主キーが `space_id` なので upsert も通るが、既存の `saveOAuthConnection` の流儀に合わせ、型を 1 つにする |
| callback | state に「誰が・どの space に」を結び、戻ってきたときに本人のセッションと `app_can_manage_crm`・編集のチェックを確かめる。**つなぎ直しで SF の組織 ID が前と違えば断る**（切断してからやり直す） | GitHub の callback で持ち主を確かめていなかった穴と同じ型を作らない。別の組織へ向きが変わると、控えが全部ずれて大量の書き換えになる |
| 切断 | 行を消し、SF にトークンの取り消しを送る。`sf_id` と控えは残す（つなぎ直しで続きから動く） | |
| カタログ | ツール連携のカタログに「Salesforce」を 1 行足し、プロジェクト設定の「営業」の節へ案内する | 接続の実体はカタログ側に持たない |

`integration_connections` に載せない理由: 持ち主が user か org だけで、space の持ち主を表せない。読める人が組織の owner で、CRM の「付けられる人」と食い違う。一意キーが式つきで upsert できない。平文だった列が残っている。CRM の表なら、1-1 のカタログの検査の対象にもなる。

#### 同期の状態の持ち方

- `crm_sf_links`（space・オブジェクト・TaskApp の行 ID・SF の ID・**控え**・SF 側の最終更新時刻・エラー）。控えは「前回そろえたときの、対応づけた項目の値」を SF 形式で持つ。
- 行の `sf_id` はそのまま ID の対応の正本。参照（`AccountId` など）は 2-5 の解決（同じ space の `sf_id`）を使う。行に同期用の列は足さない。
- `crm_sf_sync_settings`（space ごと。向き・対象のオブジェクト・項目の対応・ぶつかったときに残す側・間隔・**確定した人と確定した設定の指紋**・状態）。
- `crm_sf_picklist_map`（選択肢の値の対応）、`crm_sf_user_map`（TaskApp の人 ↔ SF のユーザー）。
- `crm_sf_sync_runs`（実行ごとの件数・止まった理由）、`crm_sf_sync_conflicts`（ぶつかった項目と、残さなかった側の値）。
- どれも `crm_` の表として `crm_attach` を通す。読むのは CRM を読める人、書くのは同期の実行（service role）と設定の関数だけ。

#### 向きごとの動き

| 論点 | 取り込みだけ（SF → TaskApp） | 書き出しだけ（TaskApp → SF） | 双方向 |
|---|---|---|---|
| 位置づけ | SF が正。移行期用 | TaskApp が正。SF は写し | 両方で書く |
| 対象 | 取引先・責任者・リード・商談・商談の責任者の役割・ToDo・行動。オブジェクトごとに入り切りできる。親が切なら子も切 | 同じ | 同じ |
| 差分の候補 | SF の `SystemModstamp` がカーソルより新しい行（数分さかのぼって取り、順番は `SystemModstamp, Id`） | TaskApp の `updated_at` がカーソルより新しい行 | 両方 |
| 写すかどうか | 候補の行を控えと比べ、**対応づけた項目に差があるときだけ**書く | 同じ | 同じ |
| 対応づけた項目の編集 | SF とつながった行では、TaskApp の画面で読むだけにする（「Salesforce から同期」と出す） | TaskApp で自由に書ける。SF 側の手直しは検知しない（次に TaskApp で同じ項目を変えたときに上書きされる。設定画面に書く） | 両方で書ける |
| 新しい行 | SF の新しい行 → TaskApp に作る | TaskApp の新しい行 → SF に作る | 両方 |
| 削除 | **伝えない**。SF で消えた行は、TaskApp の行に「Salesforce で削除済み」と出すだけ（取引先はアーカイブを勧める） | **伝えない**。SF の行は消さない。`crm_sf_links` の行だけ消す | 伝えない |
| リードの変換 | SF で変換されたら、TaskApp の行も変換済みにする（作成先は `sf_id` で解決。同期の実行だけが変換の列を書ける） | SF の API では変換を書けない。TaskApp で変換すると、SF には取引先・責任者・商談が新しくでき、SF のリードは未変換のまま残る（制約として設定画面に書く） | **SF とつながったリードは、TaskApp の画面では変換させない**（「Salesforce で取引を開始してください」）。SF での変換が戻ってくる |
| 間隔 | 15 分ごと（既存の cron の並び）。画面の「今すぐ同期」もある。1 回の実行はオブジェクトごとに 2,000 行まで。残りは次回 | 同じ | 同じ |
| 親子の順番 | 取引先 → 責任者 → リード → 商談 → 役割 → 活動。親の ID が解決できない行は次回に回す | 同じ | 取り込みを先に、書き出しを後に |

双方向で同じ行が両方で変わったとき:

- 項目ごとに、控え・TaskApp の今の値・SF の今の値の 3 つを比べる。片方だけが変えた項目は、そのまま相手へ写す（行を丸ごと上書きしない）。
- **同じ項目を両方が変えたときは、設定の「残す側」に従う。既定は Salesforce**。残さなかった側の値は `crm_sf_sync_conflicts` に残し、設定画面で見られる。
- 時刻の新しさでは決めない（2 つのサーバーの時計と、SF の自動処理による更新で当てにならない）。

ループの防止:

- 書いた直後に、書いた値で控えを更新する。次の実行でその行が候補に挙がっても、控えと差が無いので何も書かない。両方の向きが同じ「控えとの差」で動くので、こちらの書き込みが SF の変更として戻ってきても止まる。
- 「最終更新者が連携ユーザーなら飛ばす」という判定は使わない。SF の自動処理（フローなど）がこちらの書き込みのあとに変えた値は、取り込むべき本物の変更だから。

選択肢の値の対応:

| 場面 | 決定 |
|---|---|
| 接続したとき | SF の `OpportunityStage` / `LeadStatus` / `TaskStatus` を読み、TaskApp の値と**名前が同じものを自動で結ぶ**。残りは設定画面で人が結ぶ |
| SF にあって TaskApp に無い値（取り込み） | 「TaskApp に足す」を選べる（SF の属性つきで足す）。足さない値を持つ行は取り込まず、件数を出す |
| TaskApp にあって SF に無い値（書き出し・双方向） | **SF の選択肢を API から足すことはしない**。SF のどの値に写すかを人が選ぶ。結んでいない値があるオブジェクトは、書き出しを確定できない。日本語 10 段のフェーズが SF に無い組織は、SF の管理者が同じ値を足すか、近い値に結ぶ |
| 結び方の決まり | 双方向は 1 対 1 だけ。完了・受注・取引開始済みの属性が食い違う結び方は断る（受注の商談が SF で未完了になるため） |
| ほかの選択肢（業種など） | 文字のまま写す。SF が値を断った行は、その行だけ失敗として記録する |
| 所有者 | `crm_sf_user_map` で写す。メールが同じ人を自動で結ぶ。結べない人は、取り込みでは担当を空にし、書き出しでは連携ユーザーを所有者にする |
| カスタム項目 | SF に同じ API 名の項目があり、設定で選んだものだけを写す |

#### 安全

「一括は画面からだけ」との整合: 同期は「画面で 1 回確定した一括を、同じ条件で繰り返す」もの。条件が変わるか、量が跳ねたら、画面に戻る。

| 仕掛け | 中身 |
|---|---|
| 設定できる人 | 付けられる人（`app_can_manage_crm`）で、編集のチェックもある人。プロジェクト設定の「営業」の節だけ。MCP と CLI からは、設定・開始・再開をさせない |
| 予行 → 確定 | 初回、**向きを変えたとき**、対象のオブジェクト・項目の対応・選択肢の対応・残す側を変えたとき、つなぎ直したとき。予行は「TaskApp に作る N・TaskApp を書き換える M・SF に作る P・SF を書き換える Q・ぶつかる R・写せない K」を出す。確定した人が許可者になり、確定した設定の指紋を残す。指紋が今の設定と違えば、実行は書かない |
| 量の安全弁 | 1 回の実行で、片方の側への書き込みが「つながっている行の 2 割か 100 件の多いほう」を超えたら、1 行も書かずに止めて許可者に知らせる。画面で予行を見て確定すると再開する |
| 許可の失効 | 実行のたびに、許可者に今もその space の編集のチェックがあり、社内であることを確かめる。無ければ止め、付けられる人に知らせる |
| SF への初回の書き出し | **名前では自動で結ばない**。`sf_id` の無い TaskApp の行は、SF に新しく作る。予行で、SF に同じ法人番号・同じ名前の取引先がある行を「重複の候補」として出し、行ごとに「結ぶ / 新しく作る / 送らない」を人が選ぶ |
| 初めて結ぶ行 | 控えが無いので、**相手の空の項目を埋めるだけ**にする。両方に値があって違う項目は書かず、予行に「ぶつかる」として出す（取り込みだけのときは SF の値で TaskApp を書き換える。件数を予行に出す） |
| 二重作成の防止 | 書き出しと双方向では、SF の各オブジェクトに外部 ID の項目 `TaskApp_Id__c`（一意）を作ってもらい、作成はその項目での upsert にする。送ったあと結果を受け取れずに落ちても、次回に同じ行が 2 つできない。**この項目が無いオブジェクトは、書き出しを有効にできない**（接続のときに SF の項目の一覧で確かめる）。取り込みだけなら SF 側の変更は要らない |
| SF で消さない | 同期は SF の行を消さない。対応に無いオブジェクト・項目に書かない |
| SF の API の上限 | 実行の前に残りの呼び出し回数を見て、残りが少なければその回を見送る |
| 向きを変えたとき | 控えは残す。変えた直後は止まり、予行に、止まっていた間に両側でたまった差が全部出る。取り込みだけ → 双方向なら、TaskApp 側で読むだけだった項目が書けるようになる |
| 記録 | 行の変更は `change_log` に **`connector`**（既存の経路の値。DB の許可リストを変えない）と許可者の ID で残る。`crm_` の表に `connector` で書くのは SF の同期だけなので、見分けがつく。実行ごとの件数は `crm_sf_sync_runs` |
| service role の出入口 | 同期の実行（`src/lib/crm/sf-sync/` と cron のルート 1 本）が、CRM の表を service role で触る 2 つ目の出入口になる。1-1 の単体テストの許可リストに足す |

- 派生列・変換の列・取り込みだけのときの読むだけの項目を、同期の実行は service role で書く。画面からは列の grant とポリシーで書けないまま。
- 「読むだけ」は画面の表示だけでなく、DB でも守る: 取り込みだけの space では、つながった行の対応づけた項目の更新をトリガーで断る（service role の同期の実行だけ通す。経路の値 `connector` で見分ける）。

---

## 2. 表の定義案と RLS

### 2-1. SF との対応（正本は `src/lib/crm/sf/schema.ts`）

| SF | 表 | 列にする標準項目（SF 名 → 列は snake_case） | 独自の列（SF 形式での名前） |
|---|---|---|---|
| Account | `crm_accounts` | Name, Type, Industry, Rating, Phone, Website, AccountNumber, AccountSource, AnnualRevenue, NumberOfEmployees, ParentId, BillingPostalCode, BillingState, BillingCity, BillingStreet, BillingCountry, Description, OwnerId | `name_kana`（NameKana__c）、`corporate_number`（CorporateNumber__c）、`archived_at`（ArchivedAt__c） |
| Contact | `crm_contacts` | LastName, FirstName, AccountId, Title, Department, Email, Phone, MobilePhone, LeadSource, Description, OwnerId。Name は生成列 | `last_name_kana` / `first_name_kana` |
| Lead | `crm_leads` | LastName, FirstName, Company, Title, Email, Phone, MobilePhone, Website, Status, LeadSource, Industry, Rating, AnnualRevenue, NumberOfEmployees, PostalCode, State, City, Street, Country, Description, OwnerId, IsConverted, ConvertedDate, ConvertedAccountId, ConvertedContactId, ConvertedOpportunityId | `last_name_kana` / `first_name_kana` / `company_kana` |
| Opportunity | `crm_opportunities` | Name, AccountId, StageName, Amount, CloseDate, Probability, ForecastCategoryName, Type, LeadSource, NextStep, Description, IsClosed, IsWon, OwnerId | なし |
| OpportunityStage | `crm_opportunity_stages` | ApiName, MasterLabel, SortOrder, IsActive, IsClosed, IsWon, DefaultProbability, ForecastCategoryName | `is_post_win`（IsPostWin__c）、`is_default`（IsDefault__c） |
| LeadStatus | `crm_lead_statuses` | ApiName, MasterLabel, SortOrder, IsDefault, IsConverted | なし |
| TaskStatus | `crm_task_statuses` | ApiName, MasterLabel, SortOrder, IsDefault, IsClosed | なし |
| OpportunityContactRole | `crm_opportunity_contact_roles` | OpportunityId, ContactId, Role, IsPrimary | なし |
| Task | `crm_activities`（`sobject='Task'`） | Subject, ActivityDate, Status, Priority, WhoId, WhatId, OwnerId, Description, TaskSubtype, CallType, IsClosed, CompletedDateTime, IsReminderSet, ReminderDateTime, AccountId | なし |
| Event | `crm_activities`（`sobject='Event'`） | Subject, StartDateTime, EndDateTime, IsAllDayEvent, Location, WhoId, WhatId, OwnerId, Description, AccountId | なし |

フェーズの初期値（出典: Portal の `07_default_values.md` 3-1。API 名と表示名は同じ日本語）:

| 並び | API 名 / 表示名 | 既定の確度 | is_closed | is_won | is_post_win | is_default |
|---|---|---|---|---|---|---|
| 1 | `対応待ち` | 20 | | | | |
| 2 | `調査` | 20 | | | | |
| 3 | `初回面談/電話` | 30 | | | | |
| 4 | `見積提出` | 50 | | | | 真 |
| 5 | `再提案` | 70 | | | | |
| 6 | `最終確認（内諾）` | 100 | | | | |
| 7 | `スケジュール調整` | 100 | | | 真 | |
| 8 | `社内手続き` | 100 | | | 真 | |
| 9 | `失注` | 0 | 真 | | | |
| 10 | `受注` | 100 | 真 | 真 | | |

- 10 段とも有効（`is_active = true`）。SF の英語の標準値（Prospecting など）は入れない。
- 売上予測分類（ForecastCategoryName）は出典に無い。仮に、未完了は `Pipeline`、`失注` は `Omitted`、`受注` は `Closed` を入れる。画面では当面使わない。Portal の SF の値が分かれば合わせる。
- `最終確認（内諾）` のかっこは全角。文字を 1 つも変えずに入れる（取り込みの照合に使う）。

その他の選択肢:

| 項目 | 値 |
|---|---|
| リード状況 | 仮の値で始める（SF から取らない）: `未対応`（既定）/ `対応中` / `取引開始済み`（IsConverted）/ `見送り`。PR13 の設定画面で直せる |
| ToDo の状況 | 仮の値で始める: `未着手`（既定）/ `進行中` / `完了`（IsClosed）/ `待機中` / `延期`。フェーズと同じく日本語にそろえる。PR13 の設定画面で直せる |
| Priority | `高` / `中`（既定）/ `低`。コード上の定数 |
| TaskSubtype / CallType | Task / Call / Email、Inbound / Outbound / Internal |
| 役割（Role） | Decision Maker / Economic Buyer / Evaluator / Executive Sponsor / Influencer / Technical Buyer / Business User / Other（表示名は日本語） |

値が後で変わっても、判定は属性（IsClosed など）で行うので、コードの直しは初期値の定数だけで済む。

### 2-2. DDL の骨格

細部（コメント・冪等の書き方・ロック）は migration-writer が既存の流儀に合わせる。ここは形だけを固定する。

```sql
-- PR1: チェックの表 ----------------------------------------------------
create table public.crm_space_access (
  space_id   uuid not null,
  org_id     uuid not null,
  user_id    uuid not null references auth.users(id) on delete cascade,
  can_write  boolean not null default false,
  granted_by uuid default auth.uid() references auth.users(id) on delete set null,
  granted_at timestamptz not null default now(),
  primary key (space_id, user_id),
  constraint crm_space_access_space_fkey foreign key (space_id, org_id)
    references public.spaces (id, org_id) on delete cascade
);
create index crm_space_access_user_idx on public.crm_space_access (user_id);
-- トリガー crm_space_access_internal_only（before insert / update of user_id, space_id）:
--   入れる人が「その組織の owner / admin / member」で、
--   かつ「その space の役割が client / vendor でない」ときだけ通す。service role にも効く。

-- データの表に共通の列（以下 <共通> と書く）
--   id            uuid primary key                 -- 画面・道具が作る
--   space_id      uuid not null
--   org_id        uuid not null
--   sf_id         text                             -- unique (space_id, sf_id) where sf_id is not null
--   custom_fields jsonb not null default '{}'      -- キーは SF の API 名
--   created_by    uuid default auth.uid() references auth.users(id) on delete set null
--   updated_by    uuid references auth.users(id) on delete set null   -- トリガーが入れる
--   created_at / updated_at timestamptz not null default now()
--   constraint <表>_space_fkey foreign key (space_id, org_id)
--     references public.spaces (id, org_id) on delete cascade
--   constraint <表>_id_space_key unique (id, space_id)
--   トリガー: space_id / org_id は update で変えられない（crm_touch の中で断る）

-- PR1 -------------------------------------------------------------
create table public.crm_accounts (
  <共通>,
  name                text not null check (char_length(name) between 1 and 255),
  name_kana           text,
  type text, industry text, rating text,
  phone               text,
  phone_digits        text generated always as (regexp_replace(coalesce(phone,''), '\D', '', 'g')) stored,
  website text, account_number text, account_source text,
  corporate_number    text check (corporate_number ~ '^[0-9]{13}$'),   -- 法人番号。SF 形式では CorporateNumber__c。1-8 の「同じ会社」の判定に使う
  annual_revenue      numeric(18,0),
  number_of_employees int,
  parent_id           uuid,
  billing_postal_code text, billing_state text, billing_city text, billing_street text, billing_country text,
  description         text not null default '' check (char_length(description) <= 32000),
  owner_id            uuid references auth.users(id) on delete set null,
  archived_at         timestamptz,
  constraint crm_accounts_parent_fkey foreign key (parent_id, space_id)
    references public.crm_accounts (id, space_id) on delete set null (parent_id)
);
create index crm_accounts_space_updated_idx on public.crm_accounts (space_id, updated_at desc);

-- PR2 -------------------------------------------------------------
create table public.crm_contacts (
  <共通>,
  account_id      uuid,                               -- SF どおり空可。画面は必ず入れる
  last_name       text not null check (char_length(last_name) between 1 and 80),
  first_name      text,
  name            text generated always as (last_name || coalesce(' ' || first_name, '')) stored,
  last_name_kana  text, first_name_kana text,
  title text, department text, email text, phone text, mobile_phone text,
  phone_digits    text generated always as
    (regexp_replace(coalesce(phone,'') || ' ' || coalesce(mobile_phone,''), '[^0-9 ]', '', 'g')) stored,
  lead_source text,
  description     text not null default '',
  owner_id        uuid references auth.users(id) on delete set null,
  constraint crm_contacts_account_fkey foreign key (account_id, space_id)
    references public.crm_accounts (id, space_id) on delete cascade
);
create index crm_contacts_space_idx   on public.crm_contacts (space_id);
create index crm_contacts_account_idx on public.crm_contacts (account_id);

-- PR3 -------------------------------------------------------------
create table public.crm_opportunity_stages (
  id uuid primary key default gen_random_uuid(),
  space_id uuid not null, org_id uuid not null,       -- spaces (id, org_id) への外部キー・cascade
  api_name text not null, label text not null, sort_order int not null,
  is_active   boolean not null default true,
  is_closed   boolean not null default false,
  is_won      boolean not null default false,
  is_post_win boolean not null default false,         -- 受注後の手続き中（未完了のまま売上は立っている）
  is_default  boolean not null default false,         -- 新規の商談の既定
  default_probability int not null check (default_probability between 0 and 100),
  forecast_category   text not null default 'Pipeline',
  constraint crm_opportunity_stages_space_api_key unique (space_id, api_name),
  constraint crm_opportunity_stages_won_is_closed check (is_closed or not is_won),
  constraint crm_opportunity_stages_post_win_open check (not (is_post_win and is_closed))
);
create unique index crm_opportunity_stages_one_default on public.crm_opportunity_stages (space_id) where is_default;

create table public.crm_opportunities (
  <共通>,
  account_id        uuid,
  name              text not null check (char_length(name) between 1 and 120),
  stage_name        text not null,
  amount            numeric(16,2),
  close_date        date not null,
  probability       int check (probability between 0 and 100),
  forecast_category text,
  is_closed         boolean not null default false,   -- トリガーがフェーズから写す
  is_won            boolean not null default false,   -- 同上
  type text, lead_source text, next_step text,
  description       text not null default '',
  owner_id          uuid references auth.users(id) on delete set null,
  -- 商談がある取引先は消せない。restrict ではなく既定の no action にする
  -- （space を消すときの連鎖削除が途中で止まらないように）
  constraint crm_opportunities_account_fkey foreign key (account_id, space_id)
    references public.crm_accounts (id, space_id),
  -- フェーズの API 名を変えたら商談も追従する
  constraint crm_opportunities_stage_fkey foreign key (space_id, stage_name)
    references public.crm_opportunity_stages (space_id, api_name) on update cascade
);
create index crm_opportunities_space_open_idx   on public.crm_opportunities (space_id, close_date) where not is_closed;
create index crm_opportunities_space_closed_idx on public.crm_opportunities (space_id, updated_at desc) where is_closed;
create index crm_opportunities_account_idx      on public.crm_opportunities (account_id);

-- PR4（Task。Event の列も最初から持つ。Event の画面は PR8）---------
create table public.crm_task_statuses (
  id uuid primary key default gen_random_uuid(),
  space_id uuid not null, org_id uuid not null,
  api_name text not null, label text not null, sort_order int not null,
  is_default boolean not null default false,
  is_closed  boolean not null default false,
  constraint crm_task_statuses_space_api_key unique (space_id, api_name)
);

create table public.crm_activities (
  <共通>,
  sobject             text not null check (sobject in ('Task','Event')),
  subject             text not null check (char_length(subject) between 1 and 255),
  description         text not null default '' check (char_length(description) <= 32000),
  owner_id            uuid references auth.users(id) on delete set null,   -- 割り当て先
  who_contact_id      uuid,
  who_lead_id         uuid,                          -- 外部キーは PR5 で足す
  what_account_id     uuid,
  what_opportunity_id uuid,
  account_id          uuid,                          -- 派生。トリガーが入れる
  -- Task
  activity_date       date,                          -- 期日
  status              text,
  priority            text,
  task_subtype        text,
  call_type           text,
  is_closed           boolean not null default false, -- トリガーが状況の表から写す（Event は常に false）
  completed_at        timestamptz,                    -- トリガーが入れる（CompletedDateTime）
  is_reminder_set     boolean not null default false,
  reminder_at         timestamptz,
  -- Event
  start_at timestamptz, end_at timestamptz, is_all_day boolean not null default false, location text,
  constraint crm_activities_one_who  check (who_contact_id is null or who_lead_id is null),
  constraint crm_activities_one_what check (what_account_id is null or what_opportunity_id is null),
  constraint crm_activities_task_has_status check (sobject <> 'Task'  or status is not null),
  constraint crm_activities_event_has_time  check (sobject <> 'Event' or (start_at is not null and end_at is not null)),
  constraint crm_activities_status_fkey foreign key (space_id, status)
    references public.crm_task_statuses (space_id, api_name) on update cascade,
  constraint crm_activities_who_contact_fkey foreign key (who_contact_id, space_id)
    references public.crm_contacts (id, space_id) on delete set null (who_contact_id),
  constraint crm_activities_what_account_fkey foreign key (what_account_id, space_id)
    references public.crm_accounts (id, space_id) on delete cascade,
  constraint crm_activities_what_opportunity_fkey foreign key (what_opportunity_id, space_id)
    references public.crm_opportunities (id, space_id) on delete cascade,
  constraint crm_activities_account_fkey foreign key (account_id, space_id)
    references public.crm_accounts (id, space_id) on delete cascade
);
create index crm_activities_open_idx    on public.crm_activities (space_id, activity_date) where sobject = 'Task' and not is_closed;
create index crm_activities_owner_idx   on public.crm_activities (owner_id) where sobject = 'Task' and not is_closed;  -- マイタスクへの合流用
create index crm_activities_account_idx on public.crm_activities (account_id, created_at desc);
create index crm_activities_opp_idx     on public.crm_activities (what_opportunity_id, created_at desc) where what_opportunity_id is not null;

-- PR5 -------------------------------------------------------------
create table public.crm_lead_statuses (
  id uuid primary key default gen_random_uuid(),
  space_id uuid not null, org_id uuid not null,
  api_name text not null, label text not null, sort_order int not null,
  is_default boolean not null default false,
  is_converted boolean not null default false,
  constraint crm_lead_statuses_space_api_key unique (space_id, api_name)
);

create table public.crm_leads (
  <共通>,
  last_name text not null, first_name text,
  name text generated always as (last_name || coalesce(' ' || first_name, '')) stored,
  last_name_kana text, first_name_kana text,
  company text not null, company_kana text,
  title text, email text, phone text, mobile_phone text,
  phone_digits text generated always as
    (regexp_replace(coalesce(phone,'') || ' ' || coalesce(mobile_phone,''), '[^0-9 ]', '', 'g')) stored,
  website text, status text not null, lead_source text, industry text, rating text,
  annual_revenue numeric(18,0), number_of_employees int,
  postal_code text, state text, city text, street text, country text,
  description text not null default '',
  owner_id uuid references auth.users(id) on delete set null,
  is_converted boolean not null default false,       -- 変換の関数だけが変える
  converted_date date,
  converted_account_id uuid, converted_contact_id uuid, converted_opportunity_id uuid,
  constraint crm_leads_status_fkey foreign key (space_id, status)
    references public.crm_lead_statuses (space_id, api_name) on update cascade
  -- converted_* の 3 つは (列, space_id) の組み合わせ外部キー・on delete set null (列)
);
create index crm_leads_space_open_idx on public.crm_leads (space_id, updated_at desc) where not is_converted;
-- 同じ PR で: crm_activities.who_lead_id に (who_lead_id, space_id) → crm_leads の外部キー（on delete cascade）

-- PR7 -------------------------------------------------------------
create table public.crm_opportunity_contact_roles (
  <共通>,
  opportunity_id uuid not null,
  contact_id     uuid not null,
  role           text,
  is_primary     boolean not null default false,
  constraint crm_ocr_unique unique (opportunity_id, contact_id),
  constraint crm_ocr_opportunity_fkey foreign key (opportunity_id, space_id)
    references public.crm_opportunities (id, space_id) on delete cascade,
  constraint crm_ocr_contact_fkey foreign key (contact_id, space_id)
    references public.crm_contacts (id, space_id) on delete cascade
);
create unique index crm_ocr_one_primary on public.crm_opportunity_contact_roles (opportunity_id) where is_primary;

-- 後の PR -----------------------------------------------------------
-- PR12 crm_custom_field_defs (space_id, org_id, sobject, api_name '..__c', label, data_type, picklist_values jsonb, sort_order)
-- PR17 crm_saved_views       (space_id, org_id, user_id, sobject, name, filters jsonb)
-- PR20 crm_sf_connections   (space_id pk, org_id, sf_org_id, instance_url, login_host, sf_user_id,
--                             refresh_token_encrypted, connected_by, connected_at, status)
--        unique (org_id, sf_org_id)。秘密の列は authenticated に grant しない
-- PR20 crm_sf_user_map      (space_id, org_id, user_id, sf_user_id)
-- PR21 crm_sf_sync_settings (space_id pk, org_id, direction in ('import','export','both'), objects jsonb, field_map jsonb,
--                             conflict_winner in ('salesforce','taskapp') default 'salesforce',
--                             approved_by, approved_at, approved_fingerprint, state, cursors jsonb)
-- PR21 crm_sf_links         (space_id, org_id, sobject, local_id, sf_id, base jsonb, sf_modstamp, sf_deleted, last_error,
--                             primary key (space_id, sobject, local_id), unique (space_id, sf_id))
-- PR21 crm_sf_picklist_map  (space_id, org_id, sobject, field, local_value, sf_value)
-- PR21 crm_sf_sync_runs     (space_id, org_id, started_at, direction, 件数, 止まった理由)
-- PR23 crm_sf_sync_conflicts(space_id, org_id, sobject, local_id, field, kept_side, lost_value, run_id)
-- PR19 crm_account_projects  (space_id, org_id, account_id, project_space_id)
--        account は (account_id, space_id)、project は (project_space_id, org_id) → spaces (id, org_id)
```

### 2-3. 関数とトリガー

| 名前 | 種類 | 中身 | 実行権 |
|---|---|---|---|
| `app_can_read_crm` / `app_can_write_crm` / `app_can_manage_crm` `(p_space, p_org)` | SQL・stable・definer | 1-2 のとおり | authenticated・service_role |
| `crm_attach(p_table regclass, p_delete text)` | invoker・migration 専用（実行権が誰にも無いので definer にしない） | RLS の有効化・`revoke all`・標準の 4 ポリシー・mfa ポリシー・`crm_touch` のトリガー・`change_log_attach`。`p_delete` は `'write'`（編集の人が消せる）か `'manage'`（付けられる人で、編集のチェックもある人だけ） | なし |
| `crm_assert_catalog()` | invoker・migration 専用 | 1-1 のカタログの検査。加えて `change_log` と `crm_touch` のトリガーがあること、authenticated に表単位の insert / update が無いこと（列の grant だけ）、`crm_` の表に依存するビューが無いこと。`crm_` の表を作る migration は末尾で必ず呼ぶ（Vitest で確かめる） | なし |
| `crm_touch()` | トリガー（全表・before update） | `updated_at` と `updated_by` を入れる。`updated_by` は auth.uid() → `change_log` と同じ実行者のヘッダー → 明示された値 の順。`space_id` / `org_id` の書き換えを断る | なし |
| `crm_space_access_internal_only()` | トリガー | client / vendor・組織の外の人をチェックの表に入れさせない | なし |
| `rpc_crm_enable_space(p_space)` | definer | `app_can_manage_crm` と `mfa_satisfied()` を確かめ、選択肢の初期値を `on conflict do nothing` で入れ、本人に編集のチェックを付ける。表が増える PR（PR3・PR4・PR5）で中身を足し、すでに有効な space には migration で初期値を足す | authenticated |
| `crm_opportunities_sync_stage()` | トリガー（before insert / update of stage_name） | フェーズの `is_closed` / `is_won` を写す。フェーズが変わったら `probability` と `forecast_category` に既定値を入れる（同じ更新で明示された値は残す） | なし |
| `crm_activities_derive()` | トリガー（before insert / update） | `account_id` を関連先から入れる。状況の `is_closed` を写し、閉じたら `completed_at` を入れ、戻したら空にする | なし |
| `crm_activities_follow_account()` | トリガー（商談・責任者の `account_id` の更新後） | ぶら下がる活動の `account_id` を直す | なし |
| `_crm_lead_convert_impl` / `rpc_crm_lead_convert` / `rpc_crm_lead_convert_as` | definer の三つ組（PR5） | リードの space で `app_can_write_crm` を確かめる。取引先（新規か同じ space の既存）・責任者・商談（任意）を作り、リードに `is_converted`・状況・作成先の ID・日付を入れ、リードの活動を責任者へ付け替える。変換済みは 22023 で断る | `rpc_` は authenticated、`_as` は service_role だけ |
| `rpc_crm_search(p_space, p_q)` | **invoker**（PR9） | 取引先・責任者・リード・商談を各 10 件。2 文字未満は空 | authenticated |
| `crm_authorize(p_key_id, p_user_id, p_space_id, p_action)` | definer（PR10） | 鍵に CRM の許可があり、鍵の本人（`p_user_id` が空なら不可）にその space のチェック（write なら `can_write`）があり、今も社内であること | service_role だけ |
| `rpc_crm_import(p_space, p_sobject, p_rows jsonb)` | **invoker**（PR6） | 取り込み画面からだけ呼ぶ。1 回 2,000 行まで・1 トランザクション。RLS と列の grant がそのまま効く | authenticated |

- どの関数も作った直後に `revoke all ... from public, anon, authenticated` をしてから、要る役割にだけ grant する。definer は `set search_path = public`。anon には何も付けない。
- 既存の表（`spaces`・`space_memberships`・`organizations`）にトリガーを付けない。役割が変わった人の締め出しは、判定のたびに `app_is_space_internal` を見ることで済ませる。

### 2-4. RLS・grant・change_log

データの表（`crm_attach` が作る形）:

```sql
alter table public.crm_xxx enable row level security;
revoke all on table public.crm_xxx from public, anon, authenticated;

create policy crm_xxx_select on public.crm_xxx for select to authenticated
  using (public.app_can_read_crm(space_id, org_id));
create policy crm_xxx_insert on public.crm_xxx for insert to authenticated
  with check (public.app_can_write_crm(space_id, org_id));
create policy crm_xxx_update on public.crm_xxx for update to authenticated
  using (public.app_can_write_crm(space_id, org_id)) with check (public.app_can_write_crm(space_id, org_id));
create policy crm_xxx_delete on public.crm_xxx for delete to authenticated
  using (public.app_can_write_crm(space_id, org_id)
         [and public.app_can_manage_crm(space_id, org_id)]);   -- 取引先・商談・リード

create policy mfa_required_when_enrolled on public.crm_xxx as restrictive for all to authenticated
  using ((select public.mfa_satisfied())) with check ((select public.mfa_satisfied()));

select public.change_log_attach('public.crm_xxx'::regclass);

-- 列の grant は表ごとに migration に書く（crm_attach の外）
grant select, delete on table public.crm_xxx to authenticated;
grant insert (<派生列と管理列を除く列>) on table public.crm_xxx to authenticated;
grant update (<id / space_id / org_id / created_* / updated_* / 派生列 / 変換の列 を除く列>) on table public.crm_xxx to authenticated;
```

チェックの表:

```sql
create policy crm_space_access_select on public.crm_space_access for select to authenticated
  using (public.app_can_read_crm(space_id, org_id)          -- 担当の候補を出すため
         or public.app_can_manage_crm(space_id, org_id));
-- 「自分の行」の枝は置かない。行が残ったまま client になった人・組織を外れた人に、
-- 営業機能の有無と自分のチェックを見せないため
create policy crm_space_access_write on public.crm_space_access for all to authenticated
  using (public.app_can_manage_crm(space_id, org_id))
  with check (public.app_can_manage_crm(space_id, org_id));
-- mfa ポリシー・change_log も付ける。authenticated に select / delete、insert は列単位（granted_by を除く）、update (can_write)
-- can_write を変えた update では granted_by / granted_at を入れ直す
```

- 派生列（`is_closed` / `is_won` / 活動の `account_id` / `completed_at` / `is_converted` / `converted_*`）は、列の grant で画面から書けなくする。
- `crm_leads` の update ポリシーは `using (app_can_write_crm(...) and not is_converted)`。
- 選択肢の 3 表は、authenticated に select だけ（`app_can_read_crm`）。書くのは `rpc_crm_enable_space` と、PR13 の設定用の関数（`app_can_manage_crm`）だけ。
- `app_can_read_crm` は definer で `crm_space_access` を読む。ポリシーが互いを読み合う形にならないことを PR1 で確かめる（`app_can_write_wiki_page` と同じ注意）。
- ビューは作らない。
- 責任者・リードの個人情報は `change_log` の控えに平文で残る。控えを読めるのは運営だけ。

### 2-5. SF 形式の出入口（MCP・CLI・取り込み画面）

- 変換の層は `src/lib/crm/sf/`。`schema.ts`（オブジェクト → 表、項目 → 列・型・選択肢・読み取り専用か）、`toSf.ts`、`fromSf.ts`（知らない項目は `custom_fields` へ）。React / Next.js に依存させない。MCP・CLI・取り込み画面が同じ層を使う。
- レコードの形は SF の REST と同じ: `{ "attributes": {"type":"Account"}, "Id": "...", "Name": "..." }`。日付は `YYYY-MM-DD`、日時は ISO 8601（UTC）。
- ID の決まり: `Id` と参照項目は、uuid ならそのまま、SF の 15 / 18 桁なら同じ space の `sf_id` として引く。書き出しの `Id` は uuid、元の SF の ID は `SfId__c`。
- `WhoId` / `WhatId` は参照先の種類を引いて実列に振り分ける。対応しない種類は `custom_fields` に元の値を残して関連なしで入れる。
- どの道具も `spaceId` が必須。

**「一括」の線引き（決定）: 1 回の呼び出しで 2 件以上の行を作る・書き換える・消す操作は、すべて「一括」とみなす。取り込み（複数件の `crm_upsert`・CSV）はこれに当たる。MCP と CLI には出さず、取り込み画面（UI）に置く。**

- 取り込みは、`sf_id` が同じ行を上書きする。つまり複数件の書き換えそのものになる。新規だけの取り込みも、間違えると数千行を 1 件ずつ消すことになるので同じ扱いにする。
- 読むほうは件数を絞らない（`crm_query` の書き出しは MCP・CLI で可）。
- リードの変換は 1 回で 3 行を作るが、1 件のリードに対する 1 つの操作なので 1 件と数える。

| 道具 | 中身 | CLI | 外の AI（リモート MCP） |
|---|---|---|---|
| `crm_describe` | オブジェクトと項目（SF 名・型・必須・選択肢・カスタムか）を返す | 出す | 出す |
| `crm_query` | オブジェクト・項目・条件（項目 / 演算子 / 値。SOQL は解釈しない）・並び・件数・続きの印 | 出す | 出す |
| `crm_upsert` | **レコード 1 件だけ**（配列を受けない）。`Id` があれば更新、無ければ作成。`sf_id` での照合も 1 件 | 出す | 出す |
| `crm_convert_lead` | リード 1 件。`rpc_crm_lead_convert_as` を呼ぶ | 出す | 出す |
| `crm_delete` 【破壊的】 | **ID 1 件だけ**。取引先・商談・リードは、付けられる人（`app_can_manage_crm` と同じ条件）の鍵だけ。既存の「予行 → 確定」の型（`mcp_dry_run_delete` / `mcp_confirm_delete` の流儀）に合わせる | 出す | 出さない |
| 取り込み（複数件） | 取り込み画面だけ（PR6）。ファイルを読む → 予行（新規 N 件・上書き M 件・失敗 K 件と理由を出す）→ 確定。`rpc_crm_import` を本人のセッションで呼ぶ | 出さない | 出さない |
| 一括の変更（担当・フェーズ） | 一覧の選択モードだけ（PR17） | 出さない | 出さない |

- 道具の引数の型に、レコードの配列・ID の配列を置かない。`authorize()` の操作種別 `bulk` は CRM の道具では使わない。これを単体テストで固定する（CRM の道具の入力スキーマに配列のレコードが無いこと）。
- 同じ道具を続けて呼べば複数件は書ける。止めるのは 1 回の呼び出しの大きさで、回数は鍵ごとの上限（1 分あたりの書き込み回数。値は PR11 で決める）で抑える。すべて `change_log` に経路と本人が残る。

**鍵と `authorize()` の扱い（PR10 の裁定の大半をここで決める）:**

| 論点 | 決定 |
|---|---|
| `authorize()` | **変えない**。space 単位になったので、既存の `authorize({ spaceId, action })` と `mcp_authorize` がそのまま第 1 層になる。組織単位の型（`assertInOrg`）は作らない |
| 第 2 層 | CRM の道具は `authorize()` のあとに必ず `assertCrmAccess(ctx, spaceId, 'read' \| 'write')` を呼ぶ。中身は DB の `crm_authorize`。`mcp_authorize` には手を入れない（md5 で定義を固定しているため、別の関数にする） |
| だれの権限か | 鍵の本人（`ctx.userId`）のチェックで決まる。**`userId` が空の鍵（古い space の鍵）は CRM を使えない**。「鍵を作り直してください」と返す |
| 鍵の種類 | space の鍵・組織の鍵・個人の鍵のどれでもよい。どれも「本人 × 指定の space」のチェックで決まる |
| 鍵ごとの許可 | **鍵に「営業データを扱う」の印を足す**（API キーの表に真偽の列 1 つ。既定は偽）。印の無い鍵は、本人にチェックがあっても CRM に届かない。タスク用に AI へ渡した既存の鍵が、黙って営業データを読み書きできるようにならない。印を付けられるのは、その space でチェックのある本人だけ |
| 行の照合 | 道具は対象の行を `space_id` 付きで引く（`assertInSpace`）。参照項目（`AccountId` など）も同じ space の行だけに解決する。DB の組み合わせ外部キーと二重 |
| 書き込みの経路 | service role（`createAdminClient({ channel })`）。`change_log` に `cli` / `mcp` と本人の ID を残す |
| 外の AI | 既存の `/api/mcp` の `REMOTE_TOOLS` に混ぜず、CRM 用の接続を分ける。出すのは `crm_describe` / `crm_query` / `crm_upsert` / `crm_convert_lead` の 4 本 |

PR10 の着手前に Fable に戻すのは、**リモート MCP の OAuth で「営業データを扱う」の許可をどう表すか**（許可範囲の名前・同意画面・接続の URL）の 1 点だけに縮める。finder が今の OAuth の実装を調べてから渡す。

---

## 3. 画面構成

### 3-1. ルートとファイル

```
src/app/(internal)/[orgId]/project/[spaceId]/crm/
  layout.tsx              見出し「営業」＋タブ（ToDo / 商談 / リード / 取引先 / 責任者）＋検索欄。
                          自分にチェックが無ければ「権限がありません（組織の管理者に依頼してください）」
  page.tsx                dashboard へ転送（3-9。それまでは todos）
  dashboard/page.tsx      → CrmDashboardClient（3-9）
  todos/page.tsx          → TodosClient
  opportunities/page.tsx  → OpportunitiesClient
  leads/page.tsx          → LeadsClient
  accounts/page.tsx       → AccountsClient
  contacts/page.tsx       → ContactsClient
  search/page.tsx         → SearchClient
src/app/(internal)/[orgId]/project/[spaceId]/settings/
  CrmAccessSettings.tsx   「営業」の節（使い始める・チェックの一覧）。PR12・PR13 で項目と選択肢の設定を足す
src/components/crm/       行・Inspector・関連の節・フェーズの帯・絞り込みの帯・その場編集の欄・変換のパネル
src/lib/crm/              followUp.ts / todoGroups.ts / picklists.ts / access.ts / queryKeys.ts / sf/*
src/lib/hooks/            useCrmAccess / useCrmAccounts / useCrmContacts / useCrmLeads / useCrmOpportunities / useCrmPicklists / useCrmActivities
```

- `page.tsx` から決まった名前以外を export しない（`build:local` を 1 回）。
- ページの門番は表示だけ。本体は RLS。
- フェーズの色は、値の文字列でなく属性から決める（未完了 = 並び順で濃淡 / 受注後の手続き中 / 受注 / 失注）。色はトークンだけ。

### 3-2. プロジェクト設定の「営業」の節（付けられる人だけ）

```
| 営業                                                           |
| このプロジェクトで営業機能（取引先・商談・リード）を使います。 |
| 見られるのは、下でチェックを付けた人だけです。                 |
| 相手先（クライアント・外注先）には表示されません。             |
|                                                                |
| メンバー            見る   編集                                |
| 田中（owner）       [x]    [x]                                 |
| 山田                [x]    [x]                                 |
| 佐藤                [x]    [ ]                                 |
| 鈴木                [ ]    [ ]                                 |
```

- 未開始のときは「営業機能を使い始める」のボタンだけを出す（`rpc_crm_enable_space`）。
- 一覧は、組織の社内メンバーのうち、この space の役割が client / vendor でない人。「編集」を付けると「見る」も付く。「見る」を外すと行を消す。
- チェックはその場で保存（楽観更新）。自分の「編集」を外すときだけ、ひとこと確かめる。

### 3-3. 取引先（一覧＋ Inspector）

```
+--------+--------------------------------------------------+----------------------+
| LeftNav| 営業                          [ 横断検索...    ] | 取引先  株式会社A   x |
| 240px  | ToDo | 商談 | リード | [取引先] | 責任者         +----------------------+
|        +--------------------------------------------------+ 基本情報             |
| 営業PJ | 担当: (自分)(全員)[担当者v]  [取引先を絞る...]  | 取引先名 [株式会社A] |
|  タスク| 128 件                    [ ] アーカイブも表示   | フリガナ [...]       |
|  会議  +--------------------------------------------------+ 電話 [...] 担当 [山田v]|
|  Wiki  | [+ 取引先名を入力して Enter                    ] | 種別 / 業種 / 住所   |
|  営業  | 取引先名      番号    電話         担当   更新   | 説明                 |
|  ...   | 株式会社A     0012    03-xxxx     山田   12/01  +----------------------+
|        | 株式会社B     0013    06-xxxx     佐藤   11/28  | 責任者 (3)       [+] |
|        | ...（仮想化）                                    |  田中 部長  tel mail |
|        |                                                  +----------------------+
|        |                                                  | 商談 (2)         [+] |
|        |                                                  |  基幹刷新 [見積提出] 300万|
|        |                                                  +----------------------+
|        |                                                  | ToDo・活動 (5)   [+] |
|        |                                                  |  ! 12/01 見積提示    |
+--------+--------------------------------------------------+----------------------+
```

- Inspector の関連の行を押すと、Inspector の中身がその商談・責任者に切り替わる。上に「← 株式会社A」を出す（`history.back()` に頼らない）。
- 一覧の検索は手元の全件に対して行う（名前・フリガナ・番号・電話）。

### 3-4. 商談

```
| ToDo | [商談] | リード | 取引先 | 責任者                                          |
| 担当: (自分)(全員)[担当者v]                                                       |
| 状況: (未完了すべて)(受注前の進行中)(受注後の手続き中)(受注)(失注)  表示: (すべて)(要対応のみ) |
| [期限切れの ToDo あり 3] [次の ToDo が未設定 5] [完了予定日を過ぎている 2]  42 件 / 合計 1,280万円 |
| [+ 商談名] [取引先を選ぶ v]  Enter                                                |
| 商談名        取引先      フェーズ      金額     完了予定  担当  次の ToDo     注意 |
| 基幹刷新      株式会社A   [見積提出]    300万   12/20    山田  12/05 見積提示      |
| 保守契約      株式会社B   [再提案]      60万    11/30    佐藤  -             [!][!]|
| 運用支援      株式会社C   [社内手続き]  120万   11/10    山田  -                   |  ← 受注後。期限切れ ToDo だけ見る
```

Inspector（商談）:

```
| 商談  基幹刷新                                         x |
| 株式会社A（押すと取引先へ）                               |
| < (対応待ち)(調査)(初回面談/電話)[見積提出](再提案)(最終確認（内諾）) ... > |  ← 横スクロール
|   ... (スケジュール調整)(社内手続き) | (失注)(受注)        |
| [! 次の ToDo が未設定]                                    |
| 金額 [3,000,000]  完了予定日 [12/20]  確度 [50]%  担当 [山田 v] |
| 種別 / 引き合い経緯 / 次のステップ / 説明                 |
| 責任者 (2) [+]   田中 部長 [決裁者] 主                    |  ← PR7
| ToDo (2) [+ ToDo] [+ 活動を記録]                          |
|  [ ] 12/05 見積提示  山田             （押すと完了）      |
| 完了・活動の記録 (4)  v                                   |
```

### 3-5. ToDo

```
| [ToDo] | 商談 | リード | 取引先 | 責任者                              |
| 対象: (自分)(全員)[担当者v]   状況: (未完了)(完了 30 日)                |
| [+ 件名] [関連先 v] [期日]  Enter                                      |
| 期限切れ（3 件）                                                       |
|  [ ] 見積提示        11/28  山田   基幹刷新 / 株式会社A                |
| 今日（2 件）                                                           |
| 明日以降（8 件）                                                       |
| 期日なし（1 件）                                                       |
```

- 行の四角を押すと、その場で完了（状況を `is_closed` の値に変える）。直後に「元に戻す」を出す。

### 3-6. リード

```
| ToDo | 商談 | [リード] | 取引先 | 責任者                              |
| 担当: (自分)(全員)[担当者v]  状況: (未対応)(対応中)(すべて)  [ ] 取引開始済みも |
| [+ 姓] [会社名]  Enter                                                 |
| 氏名       会社名       電話        状況      担当   作成日   注意     |
| 鈴木 一郎  株式会社C    03-xxxx    [未対応]   山田   11/29   [未着手3日]|
```

Inspector（リード）の「取引の開始」を押すと、Inspector の中でパネルが開く:

```
| 取引先: (o) 新しく作る [株式会社C]   ( ) 既存の取引先 [検索]  |
| [x] 商談を作る  商談名 [株式会社C-]   担当 [山田 v]          |
| [取引を開始] [やめる]                                       |
```

- これだけは確定の操作なのでボタンを置く。成功後は「取引先を開く」「商談を開く」を出し、リードは読むだけになる。

### 3-7. 取り込み（PR6・各一覧の右上のメニューから開く）

```
| 取り込み  対象 [取引先 v]  ファイル [accounts.csv]            |
| 列の対応: Name → 取引先名 / Phone → 電話 / Foo__c → カスタム項目として保存 |
| 予行の結果: 新規 120 件 / 上書き 8 件 / 取り込めない 2 件（理由を見る） |
| [取り込む] [やめる]                                          |
```

- 上書きがあるときは件数を強調し、確定の前に必ず予行を通す。編集のチェックがある人だけ使える。

### 3-8. モバイル（`md` 未満）

- 一覧は 2 行の行に畳む。Inspector は既存の全画面シート。ボタンの高さは `h-8` のまま。

### 3-9. ダッシュボード（2026-12-11 決定・未着手）

営業タブの先頭に「ダッシュボード」を足し、`crm/page.tsx` の転送先を `todos` から `dashboard` に変える。配置は ChatGPT 案（`.claude/handoffs/crm/dashboard/gpt.png`）をもとにする。プロジェクトの `dashboard/`（タスクのダッシュボード）とは別の画面で、そちらには何も足さない。

```
| [ダッシュボード] | ToDo | リード | 商談 | 取引先 | 責任者     [今月 v] [担当者 v] |
| 受注済み 12,400,000円 | 見込み 18,900,000円 | 要対応 16 件                   |
| フェーズ別の商談（横棒・件数と金額）   | 要対応の一覧（理由のバッジ付き） |
| 担当者別（件数・見込み額・期限切れ）   | AI に頼む（Pro）／今週の要約（Pro）|
```

| カード | 中身 | プラン |
|---|---|---|
| 数字 | 受注済み＝期間内に受注した商談の `amount` の合計。見込み＝期間内に `close_date` が来る未完了の商談の `amount × probability / 100` の合計。要対応＝`followUp.ts` で引っかかった件数 | 無料 |
| フェーズ別 | 未完了のフェーズごとの件数と金額。押すと商談タブをそのフェーズで絞って開く | 無料 |
| 要対応 | `followUp.ts` の 4 つの理由（期限切れの ToDo・次の ToDo が未設定・完了予定日超過・リード未着手 3 日）。行を押すと該当の Inspector を開く | 無料 |
| 担当者別 | `owner_id` ごとの未完了の商談数・見込み額・期限切れの ToDo 数 | 無料 |
| AI に頼む | 「今月 A 社の商談は？」のような問いから、AI が決まった集計の型（フェーズ別・担当者別・期間・取引先で絞る）を選び、カードを 1 枚作る。AI は SQL を書かない。集計は利用者のセッションで行い、RLS をそのまま通す | Pro |
| 今週の要約 | 止まっている商談 3 件と次の一手。週に 1 回作り、LINE・Slack にも送る（既存の通知の経路） | Pro |

- 目標達成率は出さない。目標を持つ表がまだ無い（入れるなら担当者ごとの月の目標の表を別に作る）。
- 期間は今月（既定）・今四半期・今年。担当者の既定は全員。
- Pro の判定は `PLAN_FEATURES` に `crm_ai` を足して行う。無料ではカードの場所に Pro の案内を出す（カードを隠さない）。
- 集計は手元で行う（`src/lib/crm/dashboard.ts`）。商談・未完了の ToDo・リードは各タブと同じ hook の全件（上限 10,000 件）を使うので、通信が増えず、タブとキャッシュを共有する。抜け漏れは `followUp.ts` をそのまま使い、商談タブのバッジと食い違わない。読める行は RLS で決まり、チェックの無い人は 0 になる。上限を超える space が出たら、そのときに RPC へ移す。
- 未完了の ToDo を読み終えるまで（または上限で打ち切られたとき）は、要対応の件数を出さない。
- 表示速度は 1-6 と同じ型（react-query の永続キャッシュ・先に手元のデータで描く）。

---

## 4. 段階計画（1 PR = 1 縦切り）

各 PR は、migration・hook・画面・テスト・`sf/schema.ts` の該当オブジェクトを 1 本にまとめる。ブランチは `feat/crm-<topic>`、worktree は `../wt/taskapp-crm-<topic>`、宛先は develop。本番へは migration を先に当てる。

| PR | 中身 | 終わりの条件 |
|---|---|---|
| PR0 仕様書 | `docs/spec/CRM_SPEC.md` と `docs/SPEC_INDEX.md` | 7 章の確認点に答えが入っている（この文書） |
| PR1 権限と取引先 | `crm_space_access`・関数 3 つ・`crm_attach`・`rpc_crm_enable_space`・カタログの検査・`crm_accounts`（`corporate_number` を含む）。設定の「営業」の節・LeftNav の入口・layout とタブ・取引先タブ・Inspector・許可リスト・`PLAN_FEATURES` の `crm` | チェックのある人だけ読み書きできる。チェックの無い社内メンバー / client / vendor / anon / 別組織 / 二要素認証が未確認の人は 0 行。付けられるのは組織の owner / admin と space の admin（社内）だけ。client をチェックの表に入れられない。一覧 5,000 件で引っかからない |
| PR2 責任者 | `crm_contacts`。責任者タブ・Inspector・取引先の「責任者」の節 | 別の space の取引先に責任者を付けると 23503 |
| PR3 商談 | `crm_opportunity_stages`（Portal の 10 段）・`crm_opportunities`・トリガー。商談タブ・状況の 5 つの見方・フェーズの帯・取引先の「商談」の節 | 新規の商談が `見積提出`・確度 50・完了予定日 30 日後で作られる。フェーズを変えると `is_closed` / `is_won` / 確度が追従する。商談のある取引先は消せない。space の削除は通る |
| PR4 ToDo・活動 | `crm_task_statuses`（仮の値）・`crm_activities`（Task）。ToDo タブ・Inspector の節・「活動を記録」・商談一覧のタイルとバッジ・「要対応のみ」 | `followUp.ts` の単体テスト（受注後の手続き中は期限切れ ToDo だけ・完了は判定なし・JST の日付境界） |
| PR5 リードと変換 | `crm_lead_statuses`（仮の値）・`crm_leads`・変換の関数の三つ組。リードタブ・取引の開始パネル・未着手 3 日の判定 | 変換が 1 トランザクション。二重に押しても 1 回だけ。変換済みは更新できない。別の space の取引先へは変換できない |
| **PR6 CSV の取り込みとサーバー検索** | `sf/fromSf.ts`・`rpc_crm_import`・各一覧のメニューの取り込み（SF の列名の CSV をそのまま読む。列名が違う CSV は列の対応を画面で選ぶ。予行 → 確定。編集のチェックがある人だけ）・上限を超えた space のサーバー検索と索引 | 同じファイルを 2 回入れても件数が増えない。失敗が 1 行でもあれば何も入らない。10,000 件の space で一覧と検索が使える。**TaskApp 自身の顧客マスタをここで入れる** |
| PR7 商談の責任者 | `crm_opportunity_contact_roles`。商談の Inspector の「責任者」の節 | 主は 1 件まで |
| PR8 行動（Event） | Event の作成・表示。履歴に混ぜて出す | Task と Event が時系列に並ぶ |
| PR9 横断検索 | `rpc_crm_search`・検索欄・`.../crm/search`（1 つの space の中の、種類をまたいだ検索） | invoker であること。別の space の行が出ないこと |
| PR10 SF 形式の MCP（読む） | `crm_authorize`・`assertCrmAccess`・鍵の「営業データを扱う」の印と API キー設定の欄・`sf/toSf.ts`・`crm_describe`・`crm_query`・CRM 用の接続・CLI の `crm describe` / `crm query` | **OAuth の許可の表し方だけ、着手前に Fable に戻す**。印の無い鍵・`userId` の無い鍵・チェックの無い人の鍵は拒否。往復で値が変わらない |
| PR11 SF 形式の MCP（書く・1 件ずつ） | `crm_upsert`（1 件）・`crm_convert_lead`・`crm_delete`（CLI だけ・1 件）・鍵ごとの回数の上限 | 道具の入力に配列のレコードが無い。「見る」だけの人の鍵で書けない。`change_log` に経路と本人が残る。リモートの一覧に `crm_delete` が無い |
| PR12 カスタム項目 | `crm_custom_field_defs`・設定画面・Inspector の「その他の項目」・`crm_describe` に反映 | 定義した `__c` の項目をその場編集できる |
| PR13 選択肢の設定 | フェーズ・リード状況・ToDo の状況の設定画面（名前・順番・有効・確度・受注後の手続き中・既定）。使用中の値の完了・受注・取引開始済みの属性は変えられない | API 名を変えると商談・リード・ToDo が追従する |
| PR14 書き出し | 一覧の「CSV で書き出す」（SF の列名）。ほかの space への引っ越しの手順を仕様書に書く | 書き出したファイルを別の space に取り込める |
| PR15 通知 | ToDo のアラーム・期日の通知・完了時の次の ToDo の提案。既存の通知の経路に載せる | 二重に送らない。チェックの無い人に届かない |
| PR16 マイタスクへの合流 | マイタスクに CRM の未完了 ToDo を出す（表示側で合わせる。tasks には入れない。キー `['crm','activities','mine',orgId]`） | チェックのある space の分だけ出る |
| PR17 一覧の強化 | 並べ替え・保存する見方（`crm_saved_views`）・一括操作（担当・フェーズ。UI だけ） | 一括操作は選択モード中だけ |
| **PR18 プロジェクトをまたいで顧客を見る** | `/[orgId]/crm/accounts`（読むだけ）・`companyKey.ts`・LeftNav の「顧客（横断）」。新しい表・ポリシー・RPC は無し（1-8） | space A にだけチェックがある人の画面と通信に、space B の行・件数・会社名が 1 つも現れない。definer と service role を使っていない |
| PR19 プロジェクトとの対応 | `crm_account_projects`・商談の Inspector の「プロジェクトを作る」・プロジェクト側から取引先へのリンク（CRM を読める人にだけ） | **ポリシーを触るなら Fable に戻す** |
| **PR20 SF との接続** | Connected App の設定・OAuth の開始と callback・`crm_sf_connections`・切断・設定の「営業」の節の「Salesforce」の欄・SF の項目と選択肢の読み取り・`crm_sf_user_map`・カタログの 1 行 | **着手前に Fable に戻す**。秘密の列を authenticated が読めない。別の人のセッションで callback を踏んでも保存されない。つなぎ直しで SF の組織が違えば断る。同じ SF の組織を 2 つの space につなげない |
| **PR21 取り込み（SF → TaskApp）** | `crm_sf_sync_settings`・`crm_sf_links`・`crm_sf_picklist_map`・`crm_sf_sync_runs`・差分の読み取り・控え・選択肢の対応の画面・予行と確定・安全弁・許可の失効・cron・「今すぐ同期」・読むだけの項目（画面とトリガー）。重ければ、取引先と責任者（21a）／リード・商談・役割・活動（21b）に割る | 同じ実行を 2 回流しても何も書かない。確定していない設定では書かない。しきい値を超える実行は 1 行も書かずに止まる。許可者のチェックを外すと次の実行が止まる。SF で消えた行が TaskApp で消えない。SF で変換したリードが変換済みになる |
| **PR22 書き出し（TaskApp → SF）** | `TaskApp_Id__c` の有無の確認・重複の候補の画面（結ぶ / 新しく作る / 送らない）・空の項目だけ埋める初回・SF への作成と更新（composite / sObject Collections）・SF の API の上限の確認 | **着手前に Fable に戻す**。検証は SF の Sandbox か Developer Edition で行う。初回の書き出しで、SF の値のある項目が 1 つも書き換わらない。送信の途中で落として流し直しても、SF に同じ行が 2 つできない。結んでいないフェーズがあると確定できない。SF の行を消す呼び出しがコードに無い |
| **PR23 双方向** | 3 つの値の比べ方（純粋関数 `src/lib/crm/sf-sync/merge.ts`）・`crm_sf_sync_conflicts` と画面・残す側の設定・向きの切り替え・SF とつながったリードの変換の制限 | **着手前に Fable に戻す**。片方だけが変えた項目は両方に残る。同じ項目を両方が変えたら、設定の側が残り、もう片方の値が記録に残る。こちらの書き込みが戻ってきても書かない（3 往復させて、書き込みが 0 になる）。向きを変えた直後は予行を確定するまで書かない |
| PR24 スマホアプリ | ToDo・商談・取引先を読む画面と ToDo の完了 | 古い版のアプリが壊れない |
| PR25 全画面の取引先ページ | `.../crm/accounts/[id]`。Inspector で狭いという声が出たら | |
| PR26 ダッシュボード（無料の 4 枚） | `src/lib/crm/dashboard.ts`（手元で集計）・営業タブの先頭の「ダッシュボード」・数字・フェーズ別・要対応・担当者別（3-9） | チェックの無い人は 0。期間と担当者で絞れる。カードから一覧・Inspector へ飛べる |
| PR27 AI に頼む・今週の要約（Pro） | `PLAN_FEATURES` の `crm_ai`・集計の型の一覧・AI が型を選ぶ道具・週の要約の cron と送信 | AI が SQL を書く経路が無い。無料では案内だけ出る。要約は二重に送らない |

- PR1〜PR5 の間、設定の「営業」の節は許可リストの組織（TaskApp 自身の組織とデモ組織）にしか出ない。有効にした space が無ければ、どの画面にも何も出ない。
- 外からデータを入れる手段の順番: 画面で 1 件ずつ（PR1 から）→ CSV（PR6）→ AI から 1 件ずつ（PR11）→ SF からの取り込み（PR21）。
- PR18 を PR16 より後に置く理由: 横断は「複数の space で使い始めてから」意味が出る。PR16 で、space をまたぐ読み方（自分のチェックの一覧から space を並べる）の型が先にできる。急ぐなら PR9 の直後へ前倒しできる（依存は PR1〜PR4 だけ）。
- 同期（PR20〜PR23）を後ろに置く理由: 項目の対応づけにカスタム項目（PR12）と選択肢の設定（PR13）、変換の層（PR6・PR10）を使う。SF から移ってくる組織が出て急ぐなら、PR20 と PR21 だけを PR13 の直後へ前倒しできる。PR22 と PR23 は、PR21 を本番で 2 週間ほど動かしてから着手する（控えと差分の取り方が正しいことを、書かれて困らない向きで先に確かめる）。
- 同期の検証には SF の環境が要る。PR20 の前に、Developer Edition か Sandbox を 1 つ用意する。

---

## 5. モデルの振り分け

進行役はメイン（Opus）。小さな 1 ファイルの直し・判断・仕様書と PR 本文はメインが持つ。

| 作業 | 担当 | 理由 |
|---|---|---|
| 所在探し（`app_space_role_of_caller` の実行権、`saveOAuthConnection` と `token-manager.ts` の今の形、既存の cron（`connector-import`）の認証と並び、ツール連携のカタログの定義、`updated_at` のトリガー関数、`TasksPageClient` の選択と履歴、`useFiles` の全件読み、その場編集に使える既存の欄、LeftNav のプロジェクトのメニュー、`settingsNav.ts` の出し分け、API キーの表と設定画面、リモート MCP の OAuth の実装、削除の「予行 → 確定」の型） | finder | 探すだけ |
| SF の標準項目の照合（2-1 の表の裏取り） | coder | 表を埋める作業。結果はメインが確かめる |
| 各 PR の migration | migration-writer | 形はこの設計書で固定済み。冪等・ロック・grant・検証 SQL を既存の流儀で書く |
| **PR1 の migration の確認** | **fable-architect（1 回）** | チェックの表・関数 3 つ・`crm_attach`・カタログの検査。以後の表がこの形を写す。渡すもの: migration 全文、役割ごとの検証結果 |
| **PR5 の変換の関数の確認** | **fable-architect（1 回）** | definer で複数の表に書く |
| その他の migration の確認 | code-reviewer | `crm_attach` を呼んでいること、カタログの検査が通ることを見る |
| RLS の検証 SQL（役割 × 操作の表を埋める）とその実行 | coder | 型の決まった繰り返し |
| hook・純粋関数・画面（TDD） | impl-runner | PR ごとに 1 回 |
| 一覧と Inspector の 2 つ目以降の横展開（責任者・リード） | coder | PR1 の取引先を型にして写す |
| `sf/schema.ts` の各オブジェクトの追記と往復のテスト | coder | 対応表どおりの量産 |
| MCP の道具・manifest・`dist` の作り直し（PR10・PR11） | impl-runner | 鍵の扱いは 2-5 で決めてある |
| 同期の実行・差分・控え・`merge.ts`（PR21〜PR23。TDD。SF の呼び出しは差し替えられる形にし、単体テストは偽の SF で回す） | impl-runner | Fable の裁定のあと。PR ごとに 1 回 |
| SF の Sandbox での通し確認（接続 → 予行 → 確定 → 実行 → 流し直し） | メイン（Opus） | 外の環境を触る。手順を読みながら判断が要る |
| テスト・lint・`build:local` の実行と結果の整理 | coder | 実行だけ |
| 差分のレビュー | code-reviewer | 毎 PR |
| ページ表示速度 | page-perf-reviewer | `src/app/**` を触る PR すべて。PR1 では RLS の関数つきで 5,000 行を読む時間も測る |
| 色・トークン・アイコン | design-system-checker | 画面を触る PR すべて |
| E2E（チェックを付ける → 取引先 → 商談 → ToDo の完了、リード → 取引の開始、チェックの無い人には入口が出ない） | impl-runner が書き、メインがメイン checkout から回す | PR5 のあと |

Fable に戻す場面:

1. PR1 の migration を出す前（1 回）。
2. PR5 の変換の関数を出す前（1 回）。
3. PR10 の着手前。リモート MCP の OAuth で「営業データを扱う」の許可をどう表すか、の 1 点だけ。API キー側と `authorize()` の扱いは 2-5 で決めた。
4. 読める人を担当者（`owner_id`）で絞るとき。チェックを付けられる人を広げるだけなら Opus で足りる。
5. space をまたぐ参照（取引先どうしを手で結ぶ対応表・組織単位のマスタ）や行の移動を足す話が出たとき。PR18 の横断の画面は、表もポリシーも足さないので Opus で足りる。相手先に CRM の一部を見せる話が出たとき。PR19 でポリシーを触ることになったとき。
6. MCP・CLI に複数件の書き込みを出す話が出たとき。
7. **PR20 の着手前**。渡すもの: Connected App の設定案、callback の流れ、`crm_sf_connections` と同期の表の migration 案。決めること: state の作り方、トークンの取り消し、鍵の入れ替えのときの扱い。
8. **PR22 の着手前**。渡すもの: PR21 を本番で動かした記録（実行の件数・止まった回数）、SF への書き込みの呼び出しの一覧。決めること: 初回の結び方の細部、落ちたときのやり直し、SF の検証規則で断られた行の扱い。
9. **PR23 の着手前**。渡すもの: `merge.ts` の仕様とテストの表。決めること: 親子で食い違う変更（取引先の付け替えなど）、SF での取引先の統合（マージ）の扱い。
10. 削除を伝えたい、SF の選択肢を API から足したい、SF 以外とも同期したい、という話が出たとき。

通知・取り込み画面・カスタム項目・設定画面は型があるので Opus で足りる。

---

## 6. 残るリスクと検証項目

リスク:

- 同じ会社が 2 つの space にあると、情報が別々に育つ。営業の space を 1 つにまとめる運用を、設定の「営業」の節の説明文で勧める。
- 付けられる人（組織の owner / admin・space の admin）は自分にチェックを付けられる。「この人たちにも見せない」はできない。営業のプロジェクトで space の admin を増やすと、営業データを見られる人が増える。
- space の admin は、既存のメンバー設定でほかの人を admin にできる。付けられる人の範囲が、CRM の外の操作で広がる。付け外しと役割の変更はどちらも `change_log` に残る。
- 横断の画面で、名前だけで寄せた行は別の会社のことがある。法人番号が入るまでは「名前が同じ」と出して見分ける。
- 同期は、画面の確定を 1 回通したあとはサーバーが書く。安全弁のしきい値より小さい誤りは止まらない。TaskApp 側は `change_log` から戻せるが、**SF 側に書いた値を TaskApp から戻す手段は無い**（SF の項目の履歴に頼る）。
- 書き出しと双方向は、SF 側に `TaskApp_Id__c` を作る作業が要る。SF の管理者の手が要るので、導入の敷居になる。
- SF の入力規則・必須のカスタム項目・重複ルールで、書き出しが行ごとに断られることがある。断られた行は記録して飛ばす。全部は通らない前提で画面に件数を出す。
- SF で取引先を統合（マージ）すると、負けた側は削除として見える。TaskApp には 2 行が残る。PR23 で扱いを決める。
- 書き出しだけの向きでは、SF 側の手直しと TaskApp の値が食い違ったままになる。TaskApp で変換したリードは SF で未変換のまま残る。
- リフレッシュトークンが漏れると、連携ユーザーの権限で SF を読み書きされる。暗号の鍵は環境変数だけに置く。連携専用ユーザーの権限を絞るよう、設定画面で勧める。
- SF の API の 1 日の上限を、同期が使い切るおそれがある。実行の前に残りを見る。
- フェーズの API 名が日本語で、全角のかっこを含む（`最終確認（内諾）`）。URL のクエリや CSV で文字が化けると照合に失敗する。値は必ず選択肢の表から引き、手で打たせない。
- Portal のフェーズは Portal の業種に合わせた値。ほかの契約組織には合わないことがある。PR13 の設定画面までは、初期値のまま使うことになる。
- リード状況・ToDo の状況・売上予測分類は仮の値。属性で判定するので、設定画面で値を変えてもコードは変わらない。
- 1 件ずつでも、続けて呼べば大量に書ける。鍵の印・回数の上限・`change_log` で抑える。完全には止めない。
- チェックの行は役割が変わっても消さない。client に下げた人を member に戻す・外した人を招待し直すと、前のチェックが付け直さずに生き返る。設定の「営業」の節で、今は社内でない人の行も付けられる人に見せ、消せるようにする。
- 付けられる人は `rpc_crm_enable_space` を通らずにチェックの行を直接入れられる。PR3 で選択肢の初期値を入れるときは、初期値入れを 1 つの関数に切り出し、有効化と migration の後追いの両方から呼ぶ（「行はあるが初期値が無い space」を作らない）。
- 取引先・責任者・リードの個人情報が、端末の IndexedDB の永続キャッシュに載る。ログアウト時に消えること、チェックを外された人の端末に残らないこと（次の取り直しで 0 行になり、キャッシュが空で上書きされること）を確かめる。
- RLS の判定が行ごとに走る。PR1 で実測し、遅ければ Fable に戻さず page-perf-reviewer の指摘で直す（クエリに `space_id` の条件を必ず付ける、など）。

検証（PR ごとに該当するものを回す）:

- 役割 × 操作の表。次の 9 者について select / insert / update / delete: 編集のチェックあり / 見るだけ / チェックの無い社内メンバー / チェックの無い組織の owner / space の client / space の vendor / 別組織の社内 / anon / 二要素認証を登録済みで未確認。通るのは最初の 2 者だけ（見るだけの人は select だけ）。
- チェックの行が残ったまま、組織の役割を client に変える・space の役割を client や vendor に変える → 即座に 0 行になる。
- client / vendor をチェックの表に入れようとすると、service role でも断られる。
- 付けられる人: 組織の owner / admin と、社内で space の役割が admin の人だけ。space の editor / viewer は、編集のチェックがあっても付けられない。space の役割が admin でも、組織の役割が client の人は付けられない。別の space の admin は付けられない。
- 付けられる人は、自分にチェックが無くても他人に「編集」を付けられる。付けただけでは本人は読めない。
- 横断の画面（PR18）: space A にだけチェックがある人で開き、通信の中身に space B の行・件数・会社名が無い。両方にチェックがある人では、同じ法人番号の取引先が 1 行にまとまる。片方のチェックを外すと、次の取り直しでその分が消える。
- 接続（PR20）: authenticated で `refresh_token_encrypted` を select すると permission denied。付けられない人・編集のチェックの無い人は接続を始められない。別の人のセッションで callback を踏んでも保存されない。復号の RPC の失敗では止まらず次回やり直し、復号結果が空なら止まる。
- 取り込み（PR21）: 確定していない設定・指紋の違う設定では書かない。同じ実行を 2 回流すと 2 回目の書き込みが 0。許可者のチェックを外す・その人を client に変える → 次の実行が止まる。しきい値を超える実行は 1 行も書かずに止まる。SF で消えた行が TaskApp で消えない。取り込みだけの space で、つながった行の対応づけた項目を画面からも PostgREST からも書けない。
- 書き出し（PR22）: 初回に SF の値のある項目が書き換わらない。途中で落として流し直しても SF に行が増えない。結んでいない選択肢があると確定できない。SF の行を消す呼び出しが無い。
- 双方向（PR23）: `merge.ts` の表（控え × TaskApp × SF の組み合わせ）が全部通る。往復を 3 回流して書き込みが 0 になる。向きを変えた直後は書かない。
- 同期の実行以外の経路（ポータル・チャネル・ほかの cron）に `crm_` が現れない。MCP と CLI の道具に、同期の設定・開始が無い。
- カタログの検査が、わざとポリシーを 1 つ欠いた `crm_` の表で落ちる（検査そのもののテスト）。
- 派生列（`is_closed` / `is_won` / `is_converted` / 活動の `account_id`）を画面から直接書けない。
- 商談のある取引先の削除は 23503。space の削除と組織の削除は通る。
- フェーズ: 初期値の 10 行が、並び・確度・完了・受注とも出典と一致する。`受注` に変えると `is_closed` / `is_won` と確度 100 が入り、戻すと元に戻る。`社内手続き` は未完了のまま「受注後の手続き中」に出る。
- 抜け漏れ: 受注後の手続き中の商談は、次の ToDo が無くても完了予定日を過ぎていても印が付かず、期限切れの ToDo があるときだけ付く。
- 変換: 失敗時に何も残らない。2 人が同時に押しても 1 回だけ。変換済みのリードは更新も再変換もできない。
- `rpc_crm_search` と `rpc_crm_import` が invoker で、別の space の行を読まない・書かない。`rpc_crm_enable_space` を 2 人が同時に呼んでも行が増えない。
- anon が実行できる CRM の関数が無い（`supabase/tests/allowlist/anon_definer_functions.txt` を増やさない）。
- MCP・CLI: 印の無い鍵 / `userId` の無い鍵 / チェックの無い人の鍵 / 見るだけの人の鍵での書き込み、がすべて拒否される。別の space の ID・`sf_id` を参照に渡しても解決されない。道具の入力スキーマに配列のレコードが無い。リモートの一覧に `crm_delete` が無い。
- ポータルとチャネルの経路のコードに `crm_` が現れない（単体テスト）。
- `change_log` に、画面からの変更が `app`、道具からの変更が `cli` / `mcp` と本人の ID で残る。チェックの付け外しも残る。
- SF 形式: 全オブジェクトで往復しても値が変わらない。日本語のフェーズ名がそのまま通る。知らない項目が `custom_fields` に入る。
- `scripts/verify-migrations-from-scratch.sh` が通る。
- 速度: 2 回目以降の表示でスピナーが出ない。タブの切り替えで通信が起きない。マウント時の直列が 1 段（自分のチェックの取得を待たない）。5,000 件の一覧でスクロールが引っかからない。
- 日付: UTC の環境（CI）で「今日」の境界のテストが通る。`toISOString()` を使っていない。
- スマホアプリ: 共有している既存の `src/lib` のファイルに手を入れていない。LeftNav に足す 1 行が、古い版のアプリに影響しない。

---

## 7. 確定した回答（2026-12-03）

1. SF 側の準備: 書き出しと双方向では、SF の各オブジェクトに外部 ID の項目 `TaskApp_Id__c` を SF の管理者に作ってもらう。取り込みだけなら要らない。
2. 双方向で同じ項目が両方で変わったとき: 既定は SF の値を残し、TaskApp の値は `crm_sf_sync_conflicts` に残す。設定で逆にできる。
3. 削除: どちらの向きにも伝えない。SF で消えた行は TaskApp に「Salesforce で削除済み」と出すだけ。TaskApp で消しても SF の行は残る。
