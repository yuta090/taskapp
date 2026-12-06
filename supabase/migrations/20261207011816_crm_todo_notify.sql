-- =============================================================================
-- CRM PR15: ToDo の通知（アラーム・期日）
-- 仕様の正本: docs/spec/CRM_NOTIFICATIONS.md
--
-- 中身:
--   節 1: 探すための部分索引 2 本（アラーム・期日）
--   節 1b: 送った記録の表 todo_notify_sent（受信者が通知を消しても、同じ通知を作り直さないため）
--   節 2: public.app_crm_notify_todos(p_now) … 送った記録に入れた行だけ notifications に INSERT
--   節 3: pg_cron に 5 分ごとで登録（ジョブ名 crm-todo-notify。HTTP・vault は使わない）
--
-- 担当者の権限は app_can_read_crm と同じ判定を、auth.uid() でなく owner_id で行う（節 2 の中に直書き）:
--   crm_space_access に (space, org, owner) の行がある
--   ＋ space がその組織のもの（app_is_space_internal）
--   ＋ 組織の役割が owner / admin / member（app_is_org_internal）
--   ＋ space の役割が client / vendor でない。役割の行が無ければ editor 扱い（app_space_role_of_caller の coalesce）
--   補助関数を別に作らないのは、「任意の人の権限を答える関数」を増やさないため。
--
-- 引数 p_now は確かめるための差し替え口（既定 now()）。実行権は service_role と postgres だけなので、
--   ログイン中の利用者からは呼べない。cron は引数なしで呼ぶ。
--
-- アラームが「オン」でも時刻（reminder_at）が無い ToDo は、アラーム無しとして期日の通知を出す（取り込みでこの形が入りうる）。
--
-- 既存への影響: 既存の表・列・トリガー・ポリシーは変えない（新しい表 1 つ・索引 2 本・関数 1 本・cron 1 件を足すだけ）。
--   通知の行はトリガー notifications_push_dispatch（after insert・in_app）でプッシュが飛ぶ。
--   on conflict do nothing で入らなかった行ではトリガーは動かない。
--   type 'crm_todo_reminder'・'crm_todo_due' の配信区分は src/lib/notifications/delivery.ts 側で足す（本 migration の外）。
--
-- 適用: アプリ稼働中に当ててよい。create index は数百ミリ秒ほど crm_activities の書き込みを待たせる（表は小さい）。
--
-- ロールバック（どれも可逆。不可逆なのは「すでに作られた通知の行」だけで、消すなら type で消す）:
--   do $$ begin if exists (select 1 from cron.job where jobname = 'crm-todo-notify') then
--     perform cron.unschedule('crm-todo-notify'); end if; end $$;
--   drop function if exists public.app_crm_notify_todos(timestamptz);
--   drop index if exists public.crm_activities_reminder_notify_idx;
--   drop index if exists public.crm_activities_due_notify_idx;
--   drop table if exists public.todo_notify_sent;
--   （作った通知も消すなら）delete from public.notifications where type in ('crm_todo_reminder', 'crm_todo_due');
-- =============================================================================


-- =============================================================================
-- 節 1: 索引
--   既存の crm_activities_open_idx は (space_id, activity_date) で、全 space をまたいで期日で引く形に向かない。
--   crm_activities_owner_idx は owner_id だけ。どちらも 5 分ごとの全件の走査を避けられないので、専用の部分索引を足す。
-- =============================================================================

-- アラーム: 時刻が来た未完了の ToDo
create index if not exists crm_activities_reminder_notify_idx
  on public.crm_activities (reminder_at)
  where sobject = 'Task' and not is_closed and is_reminder_set;

-- 期日: 未完了の ToDo を期日で（アラームの有無は時刻の有無と合わせて関数の中で見る）
create index if not exists crm_activities_due_notify_idx
  on public.crm_activities (activity_date)
  where sobject = 'Task' and not is_closed;


-- =============================================================================
-- 節 1b: 送った記録
--   notifications の unique は行が残っている間しか効かない。受信者は自分宛ての通知を消せるので、
--   消したあとの 5 分後に同じ通知がまた作られてしまう。送ったことをこの表に残し、ここに入った行だけ通知を作る。
--   名前を crm_ で始めないのは、CRM の表の型（space ごとの RLS・crm_attach）に当たらないため（space を持たない記録だけの表）。
--   payload.message に件名を入れるのは、新しい種類を知らない古い版のスマホアプリでも本文に件名が出るようにするため。
--   関数（security definer）だけが読み書きする。利用者からは見えない（ポリシー無し＋権限を外す）。
--   2 日より古い行は関数が消す（アラームは 24 時間、期日は当日しか見ないので、それより古い記録は要らない）。
-- =============================================================================

create table if not exists public.todo_notify_sent (
  to_user_id uuid        not null,
  dedupe_key text        not null,
  created_at timestamptz not null default now(),
  primary key (to_user_id, dedupe_key)
);

create index if not exists todo_notify_sent_created_idx on public.todo_notify_sent (created_at);

alter table public.todo_notify_sent enable row level security;
revoke all on table public.todo_notify_sent from public, anon, authenticated, service_role;

-- 全 RLS 表に付ける二要素認証の RESTRICTIVE ポリシー（scripts/verify-migrations-from-scratch.sh が確かめる）
drop policy if exists mfa_required_when_enrolled on public.todo_notify_sent;
create policy mfa_required_when_enrolled on public.todo_notify_sent as restrictive for all to authenticated
  using ((select public.mfa_satisfied())) with check ((select public.mfa_satisfied()));

comment on table public.todo_notify_sent is
  'CRM の ToDo の通知を送った記録。受信者が通知を消しても作り直さないため。app_crm_notify_todos だけが読み書きする';


-- =============================================================================
-- 節 2: 通知を作る関数
-- =============================================================================

create or replace function public.app_crm_notify_todos(p_now timestamptz default now())
  returns int
  language plpgsql
  volatile
  security definer
  set search_path = public
as $$
declare
  v_jst   timestamp := p_now at time zone 'Asia/Tokyo';
  v_today date      := (p_now at time zone 'Asia/Tokyo')::date;
  v_rem   int := 0;
  v_due   int := 0;
begin
  -- アラーム: 時刻が来ていて、24 時間より前ではないもの
  with cand as (
    select a.id, a.org_id, a.space_id, a.owner_id, a.subject, a.activity_date, a.reminder_at
      from public.crm_activities a
     where a.sobject = 'Task'
       and not a.is_closed
       and a.is_reminder_set
       and a.owner_id is not null
       and a.reminder_at is not null
       and a.reminder_at <= p_now
       and a.reminder_at >  p_now - interval '24 hours'
  ), ok as (
    select c.*, 'crm_todo_reminder:' || c.id::text || ':' || extract(epoch from c.reminder_at)::bigint::text as k
      from cand c
     where exists (select 1 from public.crm_space_access x
                    where x.space_id = c.space_id and x.org_id = c.org_id and x.user_id = c.owner_id)
       and exists (select 1 from public.spaces s where s.id = c.space_id and s.org_id = c.org_id)
       and exists (select 1 from public.org_memberships m
                    where m.org_id = c.org_id and m.user_id = c.owner_id and m.role in ('owner', 'admin', 'member'))
       and coalesce((select sm.role from public.space_memberships sm
                      where sm.space_id = c.space_id and sm.user_id = c.owner_id), 'editor')
           not in ('client', 'vendor')
  ), sent as (
    insert into public.todo_notify_sent (to_user_id, dedupe_key, created_at)
    select owner_id, k, p_now from ok
    on conflict (to_user_id, dedupe_key) do nothing
    returning to_user_id, dedupe_key
  ), ins as (
    insert into public.notifications (org_id, space_id, to_user_id, channel, type, dedupe_key, payload)
    select c.org_id, c.space_id, c.owner_id, 'in_app', 'crm_todo_reminder', c.k,
           jsonb_build_object(
             'link', '/' || c.org_id::text || '/project/' || c.space_id::text || '/crm/todos?todo=' || c.id::text,
             'subject', c.subject,
             'message', coalesce(c.subject, ''),
             'activity_date', to_char(c.activity_date, 'YYYY-MM-DD'),
             'reminder_at', c.reminder_at)
      from ok c
      join sent t on t.to_user_id = c.owner_id and t.dedupe_key = c.k
    on conflict (to_user_id, channel, dedupe_key) do nothing
    returning 1
  )
  select count(*) into v_rem from ins;

  -- 期日: JST の今日が期日で、JST の 9:00 を過ぎたもの（時刻つきのアラームは除く。過ぎた期日はさかのぼらない）
  if v_jst::time >= time '09:00' then
    with cand as (
      select a.id, a.org_id, a.space_id, a.owner_id, a.subject, a.activity_date, a.reminder_at
        from public.crm_activities a
       where a.sobject = 'Task'
         and not a.is_closed
         and not (a.is_reminder_set and a.reminder_at is not null)
         and a.owner_id is not null
         and a.activity_date = v_today
    ), ok as (
      select c.*, 'crm_todo_due:' || c.id::text || ':' || to_char(c.activity_date, 'YYYY-MM-DD') as k
        from cand c
       where exists (select 1 from public.crm_space_access x
                      where x.space_id = c.space_id and x.org_id = c.org_id and x.user_id = c.owner_id)
         and exists (select 1 from public.spaces s where s.id = c.space_id and s.org_id = c.org_id)
         and exists (select 1 from public.org_memberships m
                      where m.org_id = c.org_id and m.user_id = c.owner_id and m.role in ('owner', 'admin', 'member'))
         and coalesce((select sm.role from public.space_memberships sm
                        where sm.space_id = c.space_id and sm.user_id = c.owner_id), 'editor')
             not in ('client', 'vendor')
    ), sent as (
      insert into public.todo_notify_sent (to_user_id, dedupe_key, created_at)
      select owner_id, k, p_now from ok
      on conflict (to_user_id, dedupe_key) do nothing
      returning to_user_id, dedupe_key
    ), ins as (
      insert into public.notifications (org_id, space_id, to_user_id, channel, type, dedupe_key, payload)
      select c.org_id, c.space_id, c.owner_id, 'in_app', 'crm_todo_due', c.k,
             jsonb_build_object(
               'link', '/' || c.org_id::text || '/project/' || c.space_id::text || '/crm/todos?todo=' || c.id::text,
               'subject', c.subject,
               'message', coalesce(c.subject, ''),
               'activity_date', to_char(c.activity_date, 'YYYY-MM-DD'),
               'reminder_at', c.reminder_at)
        from ok c
        join sent t on t.to_user_id = c.owner_id and t.dedupe_key = c.k
      on conflict (to_user_id, channel, dedupe_key) do nothing
      returning 1
    )
    select count(*) into v_due from ins;
  end if;

  -- 古い送った記録を消す（アラームは 24 時間、期日は当日しか見ないので 2 日で十分）
  delete from public.todo_notify_sent where created_at < p_now - interval '2 days';

  return v_rem + v_due;
end;
$$;

comment on function public.app_crm_notify_todos(timestamptz) is
  'CRM の ToDo の通知（crm_todo_reminder・crm_todo_due）を notifications に入れる。pg_cron が 5 分ごとに呼ぶ。返り値は作った件数。'
  ' 担当者の権限は app_can_read_crm と同じ判定を owner_id で行う。p_now は確かめるための差し替え口';

-- 実行権: cron（postgres）とサーバー（service_role）だけ
revoke all on function public.app_crm_notify_todos(timestamptz) from public, anon, authenticated;
grant execute on function public.app_crm_notify_todos(timestamptz) to service_role;
grant execute on function public.app_crm_notify_todos(timestamptz) to postgres;


-- =============================================================================
-- 節 3: pg_cron（cron.job に無いときだけ登録。pg_cron が無い環境では何もしない）
-- =============================================================================

do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    if not exists (select 1 from cron.job where jobname = 'crm-todo-notify') then
      perform cron.schedule('crm-todo-notify', '*/5 * * * *', $cron$select public.app_crm_notify_todos();$cron$);
    end if;
  end if;
end $$;
