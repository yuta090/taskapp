-- =============================================================================
-- CRM PR15（*_crm_todo_notify.sql）の挙動検証
-- 前提: run_crm_todo_notify.sh が migrations と crm_access_accounts_seed.sql を流し終えている。
-- 出力: PASS[label] / FAIL[label]（ハーネスが数える）。
-- 「今」は関数の引数 p_now で固定する（JST 2026-12-07 10:00 など）。
--
-- 担当者（S1・組織 O1）:
--   wr  member・S1 viewer・チェックあり        … 通知が出る
--   ro  member・S1 役割なし・チェックあり      … 通知が出る（役割なしは editor 扱い）
--   mem member・S1 editor・チェックなし        … 出ない
--   cl  client・S1 client・チェックあり（トリガーを止めて入れる食い違い） … 出ない
--   vd  client・S1 vendor・チェックあり（同上） … 出ない
-- =============================================================================
set client_min_messages = notice;

\set O1 'a1000000-0000-0000-0000-000000000001'
\set S1 'b1000000-0000-0000-0000-000000000001'
\set wr  'c1000000-0000-0000-0000-000000000001'
\set ro  'c1000000-0000-0000-0000-000000000002'
\set mem 'c1000000-0000-0000-0000-000000000003'
\set cl  'c1000000-0000-0000-0000-000000000005'
\set vd  'c1000000-0000-0000-0000-000000000006'

create schema if not exists test;
create or replace function test.check(p_label text, p_got text, p_want text)
returns void language plpgsql as $$
begin
  if p_got is not distinct from p_want then
    raise notice 'PASS[%]: %', p_label, coalesce(p_got, 'NULL');
  else
    raise notice 'FAIL[%]: got %, want %', p_label, coalesce(p_got, 'NULL'), coalesce(p_want, 'NULL');
  end if;
end $$;
-- 失敗は 'error:<SQLSTATE>' で返す（本 migration が無いときに止まらないように）
create or replace function test.q(p_sql text) returns text language plpgsql as $$
declare v text; s text;
begin
  execute p_sql into v;
  return coalesce(v, 'NULL');
exception when others then
  get stacked diagnostics s = returned_sqlstate;
  return 'error:' || s;
end $$;

-- 1) 準備: 状況・チェック・ToDo
insert into public.crm_task_statuses (space_id, org_id, api_name, label, sort_order, is_default, is_closed) values
  (:'S1', :'O1', 'Open', 'Open', 1, true, false),
  (:'S1', :'O1', 'Completed', 'Completed', 2, false, true)
on conflict do nothing;

insert into public.crm_space_access (space_id, org_id, user_id, can_write) values
  (:'S1', :'O1', :'wr', true),
  (:'S1', :'O1', :'ro', false)
on conflict do nothing;
-- client / vendor にチェックがある食い違い（トリガーで入らないので止めて入れる）
set session_replication_role = replica;
insert into public.crm_space_access (space_id, org_id, user_id, can_write) values
  (:'S1', :'O1', :'cl', false),
  (:'S1', :'O1', :'vd', false)
on conflict do nothing;
set session_replication_role = origin;

-- 今 = JST 2026-12-07 10:00（= 01:00 UTC）
insert into public.crm_activities (id, space_id, org_id, sobject, subject, owner_id, activity_date, status, is_reminder_set, reminder_at) values
  ('f1000000-0000-0000-0000-000000000001', :'S1', :'O1', 'Task', '期日 wr',        :'wr',  '2026-12-07', 'Open',      false, null),
  ('f1000000-0000-0000-0000-000000000002', :'S1', :'O1', 'Task', '期日 ro',        :'ro',  '2026-12-07', 'Open',      false, null),
  ('f1000000-0000-0000-0000-000000000003', :'S1', :'O1', 'Task', 'チェックなし',   :'mem', '2026-12-07', 'Open',      false, null),
  ('f1000000-0000-0000-0000-000000000004', :'S1', :'O1', 'Task', 'client',         :'cl',  '2026-12-07', 'Open',      false, null),
  ('f1000000-0000-0000-0000-000000000005', :'S1', :'O1', 'Task', 'vendor',         :'vd',  '2026-12-07', 'Open',      false, null),
  ('f1000000-0000-0000-0000-000000000006', :'S1', :'O1', 'Task', '閉じた',         :'wr',  '2026-12-07', 'Completed', false, null),
  ('f1000000-0000-0000-0000-000000000007', :'S1', :'O1', 'Task', 'アラーム未来',   :'wr',  '2026-12-07', 'Open',      true,  '2026-12-07 15:00+09'),
  ('f1000000-0000-0000-0000-000000000008', :'S1', :'O1', 'Task', 'アラーム到来',   :'wr',  '2026-12-08', 'Open',      true,  '2026-12-07 09:00+09'),
  ('f1000000-0000-0000-0000-000000000009', :'S1', :'O1', 'Task', 'アラーム古い',   :'wr',  null,         'Open',      true,  '2026-12-06 04:00+09'),
  ('f1000000-0000-0000-0000-00000000000a', :'S1', :'O1', 'Task', '期日きのう',     :'wr',  '2026-12-06', 'Open',      false, null),
  ('f1000000-0000-0000-0000-00000000000b', :'S1', :'O1', 'Task', '担当なし',       null,   '2026-12-07', 'Open',      false, null),
  ('f1000000-0000-0000-0000-00000000000c', :'S1', :'O1', 'Task', '閉じたアラーム', :'wr',  null,         'Completed', true,  '2026-12-07 09:30+09');
insert into public.crm_activities (id, space_id, org_id, sobject, subject, owner_id, activity_date, start_at, end_at) values
  ('f1000000-0000-0000-0000-00000000000d', :'S1', :'O1', 'Event', '予定', :'wr', '2026-12-07', '2026-12-07 09:00+09', '2026-12-07 09:30+09');

select test.check('setup_closed_derived',
  (select is_closed::text from public.crm_activities where id = 'f1000000-0000-0000-0000-000000000006'), 'true');

-- 2) 9:00 より前は期日の通知を出さない（アラームの窓にも入らない）
select test.check('before_9_zero', test.q($$select public.app_crm_notify_todos('2026-12-07 08:59+09')::text$$), '0');

-- 3) 10:00: 期日 wr・期日 ro・アラーム到来 の 3 件
select test.check('first_run_3', test.q($$select public.app_crm_notify_todos('2026-12-07 10:00+09')::text$$), '3');
select test.check('second_run_0', test.q($$select public.app_crm_notify_todos('2026-12-07 10:00+09')::text$$), '0');
select test.check('later_run_0',  test.q($$select public.app_crm_notify_todos('2026-12-07 10:05+09')::text$$), '0');
select test.check('rows_total_3', (select count(*)::text from public.notifications where type like 'crm_todo_%'), '3');

select test.check('due_wr', (select count(*)::text from public.notifications
  where to_user_id = :'wr' and type = 'crm_todo_due'
    and dedupe_key = 'crm_todo_due:f1000000-0000-0000-0000-000000000001:2026-12-07'), '1');
select test.check('due_ro_no_space_role', (select count(*)::text from public.notifications
  where to_user_id = :'ro' and type = 'crm_todo_due'), '1');
select test.check('none_unchecked',  (select count(*)::text from public.notifications where to_user_id = :'mem' and type like 'crm_todo_%'), '0');
select test.check('none_client',     (select count(*)::text from public.notifications where to_user_id = :'cl'  and type like 'crm_todo_%'), '0');
select test.check('none_vendor',     (select count(*)::text from public.notifications where to_user_id = :'vd'  and type like 'crm_todo_%'), '0');
select test.check('none_closed',     (select count(*)::text from public.notifications where dedupe_key like '%f1000000-0000-0000-0000-000000000006%'), '0');
select test.check('none_closed_alarm', (select count(*)::text from public.notifications where dedupe_key like '%f1000000-0000-0000-0000-00000000000c%'), '0');
select test.check('none_due_with_alarm', (select count(*)::text from public.notifications where dedupe_key like '%f1000000-0000-0000-0000-000000000007%'), '0');
select test.check('none_old_alarm',  (select count(*)::text from public.notifications where dedupe_key like '%f1000000-0000-0000-0000-000000000009%'), '0');
select test.check('none_past_due',   (select count(*)::text from public.notifications where dedupe_key like '%f1000000-0000-0000-0000-00000000000a%'), '0');
select test.check('none_event',      (select count(*)::text from public.notifications where dedupe_key like '%f1000000-0000-0000-0000-00000000000d%'), '0');

select test.check('reminder_row', (select
    (type = 'crm_todo_reminder' and channel = 'in_app' and org_id = :'O1' and space_id = :'S1' and to_user_id = :'wr'
     and dedupe_key = 'crm_todo_reminder:f1000000-0000-0000-0000-000000000008:'
                      || extract(epoch from timestamptz '2026-12-07 09:00+09')::bigint::text
     and payload->>'link' = '/a1000000-0000-0000-0000-000000000001/project/b1000000-0000-0000-0000-000000000001/crm/todos?todo=f1000000-0000-0000-0000-000000000008'
     and payload->>'subject' = 'アラーム到来'
     and payload->>'activity_date' = '2026-12-08'
     and (payload->>'reminder_at')::timestamptz = timestamptz '2026-12-07 09:00+09')::text
  from public.notifications where dedupe_key like 'crm_todo_reminder:f1000000-0000-0000-0000-000000000008:%'), 'true');
select test.check('due_payload_reminder_null', (select (payload ? 'reminder_at' and payload->'reminder_at' = 'null'::jsonb)::text
  from public.notifications where dedupe_key like 'crm_todo_due:f1000000-0000-0000-0000-000000000001:%'), 'true');

-- 4) アラームの時刻を変えると、新しい時刻でもう一度
update public.crm_activities set reminder_at = '2026-12-07 10:02+09' where id = 'f1000000-0000-0000-0000-000000000008';
select test.check('reminder_rescheduled_1', test.q($$select public.app_crm_notify_todos('2026-12-07 10:05+09')::text$$), '1');
-- 期日を変えると、新しい期日の当日にもう一度
update public.crm_activities set activity_date = '2026-12-08' where id = 'f1000000-0000-0000-0000-000000000001';
select test.check('due_moved_not_today', test.q($$select public.app_crm_notify_todos('2026-12-07 10:10+09')::text$$), '0');
-- 翌日 9:00 には、移した期日の分と、12-07 15:00 のアラーム（アラーム未来）の 2 件
select test.check('due_moved_next_day', test.q($$select public.app_crm_notify_todos('2026-12-08 09:00+09')::text$$), '2');
select test.check('due_moved_row', (select count(*)::text from public.notifications
  where dedupe_key = 'crm_todo_due:f1000000-0000-0000-0000-000000000001:2026-12-08'), '1');
select test.check('future_alarm_fired', (select count(*)::text from public.notifications
  where dedupe_key like 'crm_todo_reminder:f1000000-0000-0000-0000-000000000007:%'), '1');
-- アラームの 24 時間後ちょうどは出さない（窓は reminder_at > now - 24h）
insert into public.crm_activities (id, space_id, org_id, sobject, subject, owner_id, status, is_reminder_set, reminder_at) values
  ('f1000000-0000-0000-0000-00000000000e', :'S1', :'O1', 'Task', '24h ちょうど', :'wr', 'Open', true, '2026-12-07 09:00+09');
select test.check('alarm_24h_edge_0', test.q($$select public.app_crm_notify_todos('2026-12-08 09:00+09')::text$$), '0');

-- 4b) 受信者が通知を消しても、同じ通知を作り直さない（送った記録が残る）
delete from public.notifications where dedupe_key = 'crm_todo_due:f1000000-0000-0000-0000-000000000001:2026-12-08';
select test.check('deleted_not_recreated', test.q($$select public.app_crm_notify_todos('2026-12-08 09:10+09')::text$$), '0');
-- アラームがオンでも時刻が無い ToDo は、期日の通知を出す
insert into public.crm_activities (id, space_id, org_id, sobject, subject, owner_id, activity_date, status, is_reminder_set, reminder_at) values
  ('f1000000-0000-0000-0000-00000000000f', :'S1', :'O1', 'Task', '時刻なしアラーム', :'wr', '2026-12-08', 'Open', true, null);
select test.check('alarm_without_time_due', test.q($$select public.app_crm_notify_todos('2026-12-08 09:15+09')::text$$), '1');
select test.check('alarm_without_time_row', (select count(*)::text from public.notifications
  where dedupe_key = 'crm_todo_due:f1000000-0000-0000-0000-00000000000f:2026-12-08'), '1');
-- 組織は member・CRM のチェックあり・space だけ vendor の人には、アラームも期日も出さない（space 側の除外を単独で確かめる）
set session_replication_role = replica;
insert into public.space_memberships (space_id, user_id, role) values (:'S1', 'c1000000-0000-0000-0000-00000000000f', 'vendor') on conflict do nothing;
insert into public.crm_space_access (space_id, org_id, user_id, can_write) values (:'S1', :'O1', 'c1000000-0000-0000-0000-00000000000f', false) on conflict do nothing;
set session_replication_role = origin;
insert into public.crm_activities (id, space_id, org_id, sobject, subject, owner_id, activity_date, status, is_reminder_set, reminder_at) values
  ('f1000000-0000-0000-0000-000000000010', :'S1', :'O1', 'Task', 'space vendor 期日',     'c1000000-0000-0000-0000-00000000000f', '2026-12-08', 'Open', false, null),
  ('f1000000-0000-0000-0000-000000000011', :'S1', :'O1', 'Task', 'space vendor アラーム', 'c1000000-0000-0000-0000-00000000000f', null,         'Open', true,  '2026-12-08 09:00+09');
select test.check('space_vendor_none', test.q($$select public.app_crm_notify_todos('2026-12-08 09:20+09')::text$$), '0');
-- 2 日より古い送った記録は消える
select public.app_crm_notify_todos('2026-12-11 09:00+09');
select test.check('sent_pruned', (select count(*)::text from public.todo_notify_sent where created_at < '2026-12-09 09:00+09'), '0');

-- 5) 権限・cron・索引
select test.check('fn_anon',          coalesce(has_function_privilege('anon',          to_regprocedure('public.app_crm_notify_todos(timestamptz)'), 'execute')::text, 'missing'), 'false');
select test.check('fn_authenticated', coalesce(has_function_privilege('authenticated', to_regprocedure('public.app_crm_notify_todos(timestamptz)'), 'execute')::text, 'missing'), 'false');
select test.check('fn_service_role',  coalesce(has_function_privilege('service_role',  to_regprocedure('public.app_crm_notify_todos(timestamptz)'), 'execute')::text, 'missing'), 'true');
select test.check('fn_definer', (select prosecdef::text from pg_proc where oid = to_regprocedure('public.app_crm_notify_todos(timestamptz)')), 'true');
select test.check('fn_search_path', (select array_to_string(proconfig, ',') from pg_proc where oid = to_regprocedure('public.app_crm_notify_todos(timestamptz)')), 'search_path=public');
select test.check('cron_job', (select schedule || ' | ' || command from cron.job where jobname = 'crm-todo-notify'),
  '*/5 * * * * | select public.app_crm_notify_todos();');
select test.check('cron_job_once', (select count(*)::text from cron.job where jobname = 'crm-todo-notify'), '1');
select test.check('idx_reminder', (to_regclass('public.crm_activities_reminder_notify_idx') is not null)::text, 'true');
select test.check('sent_service_select', has_table_privilege('service_role', 'public.todo_notify_sent', 'select')::text, 'false');
select test.check('payload_message', (select payload->>'message' from public.notifications
  where dedupe_key like 'crm_todo_reminder:f1000000-0000-0000-0000-000000000008:%' limit 1), 'アラーム到来');
select test.check('sent_rls', (select relrowsecurity::text from pg_class where oid = 'public.todo_notify_sent'::regclass), 'true');
select test.check('sent_auth_select', has_table_privilege('authenticated', 'public.todo_notify_sent', 'select')::text, 'false');
select test.check('sent_anon_select', has_table_privilege('anon', 'public.todo_notify_sent', 'select')::text, 'false');
select test.check('sent_mfa_policy', (select count(*)::text from pg_policies where schemaname = 'public' and tablename = 'todo_notify_sent' and policyname = 'mfa_required_when_enrolled'), '1');
select test.check('idx_due',      (to_regclass('public.crm_activities_due_notify_idx') is not null)::text, 'true');

\echo CRM TODO NOTIFY CHECKS DONE
