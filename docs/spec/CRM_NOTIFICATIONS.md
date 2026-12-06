# CRM の ToDo の通知（PR15）

CRM の ToDo（`crm_activities` の `sobject='Task'`）について、担当者に 2 種類の通知を出す。あわせて、ToDo を完了したときに次の ToDo を作るよう画面で提案する。通知は既存のアプリ内通知（`notifications`）に入れ、プッシュとメールは `delivery.ts` の判定に任せる。

## 通知の種類

| type | いつ | 誰に | 1 件の単位（dedupe_key） |
|---|---|---|---|
| `crm_todo_reminder` | アラームの時刻（`reminder_at`）が来たとき | 担当者（`owner_id`） | `crm_todo_reminder:<活動 id>:<reminder_at の epoch 秒>` |
| `crm_todo_due` | 期日（`activity_date`）の当日、JST 9:00 以降 | 担当者 | `crm_todo_due:<活動 id>:<activity_date>` |

- アラームを付けた ToDo（`is_reminder_set=true` で `reminder_at` がある）には、期日の通知を出さない。アラームが期日の通知の代わりになる。アラームがオンでも時刻が無いもの（取り込みで入りうる）は、アラーム無しとして期日の通知を出す。
- アラームの時刻を変えると、新しい時刻でもう一度通知する（dedupe_key に時刻が入るため）。同じ時刻のままなら二度と出さない。受信者が通知を消しても作り直さない。
- 期日を変えると、新しい期日の当日にもう一度通知する。

## 通知しない条件

送る時点で、次のどれかに当たれば作らない。

- ToDo が閉じている（`is_closed`）、または Event である。
- 担当者がいない。
- 担当者に、その space の CRM のチェック（`crm_space_access` の行）が無い。
- 担当者が、その組織で社内でない、またはその space で client・vendor である（`app_can_read_crm` と同じ判定を、`auth.uid()` でなく担当者で行う）。
- アラームの時刻が 24 時間以上前（機能を入れた直後に、過去のアラームがまとめて鳴らないようにする）。
- 期日の通知は当日だけ出す。過ぎた期日の分はさかのぼって出さない。

## 作り方

- pg_cron が 5 分ごとに `app_crm_notify_todos()`（security definer）を呼び、SQL で `notifications` に直接 INSERT する。送った記録を `crm_todo_notify_sent`（関数だけが読み書きする表）に残し、記録に新しく入った分だけ通知を作る。`notifications` の unique は行が消えると効かないため。記録は 2 日で消す。HTTP のルートと vault は使わない。
- プッシュは既存のトリガー（`notifications_push_dispatch`）が送る。メールは `delivery.ts` の判定どおり、まとめに入る。
- `payload` には `link`（`/<orgId>/project/<spaceId>/crm/todos?todo=<活動 id>`）・`subject`・`activity_date`・`reminder_at` を入れる。受信トレイの「開く」は `payload.link` を使う。
- `channel` は `in_app` だけ。

## 配信の区分

- 2 種類とも `PUSH_ONLY`（既存の `due_date_reminder` と同じ）。静かな時間帯・1 日の上限は既存の判定に従う。
- まとめのカテゴリは `task_assigned`（`due_date_reminder` と同じ。受信設定「担当タスク」で止められる）。

## 画面

- ToDo の詳細（`ActivityInspector`）に「アラーム」の欄を足す。オンにすると、既定の時刻は期日の 9:00（JST）。期日が無ければ明日の 9:00。時刻は変えられる。
- ToDo を作るときの `is_reminder_set:false` 固定はそのまま（作ったあと詳細で付ける）。
- ToDo を完了にしたとき、同じ関連先（商談・リード・取引先）に未完了の ToDo がほかに無ければ、「次の ToDo を作る」を出す。押すと、関連先と相手を引き継いだ新しい ToDo の作成を始める。自動では作らない。

## 限界

- 5 分ごとに見るので、アラームは最大 5 分ほど遅れる。
- 通知を作ったあとで担当者のチェックが外れても、作った通知は残る（本文は ToDo の件名と期日だけ）。
