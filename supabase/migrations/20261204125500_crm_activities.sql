-- =============================================================================
-- CRM PR4: ToDo・活動（SF の Task と Event）crm_activities と、ToDo の状況の表 crm_task_statuses
--
-- 仕様: docs/spec/CRM_SPEC.md の 2-1（Task / Event / TaskStatus の行）・2-2（PR4）・2-3・2-4、
--   .claude/handoffs/crm/crm-design.md の「その他の選択肢」（ToDo の状況の初期値）。
--   PR1（20261203130323_crm_access_accounts.sql）の crm_attach・判定の関数 3 つ・crm_touch・crm_assert_catalog を使う。
--   読む・書く人は取引先と同じ（crm_space_access にチェックがあり、今も社内であること）。
--   活動の削除は「編集のチェックの人」でよい（責任者と同じ）→ crm_attach(…, 'write')。
--   tasks（相手先に見える）とは別の表。関連先は実列で持ち、別の space の関連先は付けられない（23503）。
--   状況の表は読むだけ（設定画面は PR13）。authenticated には select しか付けない。
--
-- 節:
--   0) ロック（2 回目以降の適用で、既にある表を先に押さえる。初回は表が無いので何もしない）
--   1) crm_task_statuses（ToDo の状況の表・列・索引）
--   2) crm_activities（活動の表・列・索引）
--   3) 派生列のトリガー（crm_activity_account・crm_activities_derive）
--   4) 取引先の付け替えへの追従（crm_activities_follow_account）
--   5) 取り付け（crm_attach）と列の grant
--   6) crm_seed_task_statuses（状況の初期値 5 つ）と rpc_crm_enable_space への足し込み
--   7) すでに CRM を有効にした space への状況の後追い投入
--   8) カタログの確認（crm_assert_catalog）
--
-- 冪等: create table / index は if not exists、関数は create or replace、取り付けと grant は付け直す。
--   状況の投入は on conflict do nothing（手で直した値を上書きしない）。何度流しても同じ形になる。
--
-- 当て方: 新しい表を作り、既存の CRM の表（crm_opportunities・crm_contacts）にトリガーを 1 つずつ付ける。
--   外部キーを張るとき spaces・crm_accounts・crm_contacts・crm_opportunities を短い間ロックし（share row exclusive。
--   読むのは止めない）、トリガーを付けるときも同じ強さのロックを先に押さえる。
--   rpc_crm_enable_space は create or replace で中身を置き換える（実行権は同じ形に付け直す）。
--
-- 依存: 20261203130323（crm_accounts・crm_attach・crm_assert_catalog・rpc_crm_enable_space）・
--   20261204114954（crm_contacts）・20261204121500（crm_opportunities・crm_seed_opportunity_stages）。
--
-- 不可逆な点: 適用そのものは既存の行を変えない（有効な space に状況の初期値が入るだけ）。
--   ロールバックで表を消すと ToDo・活動は戻らない（change_log の控えは残る）。
-- ロールバックは末尾の「ロールバック」節。
-- =============================================================================


-- =============================================================================
-- 節 0: ロック（既にある表だけ。取り付け・トリガーを付け直す前に押さえる。待つのは 3 秒まで）
--   作り直す表は access exclusive。トリガーを足すだけの表は、create trigger と同じ share row exclusive。
-- =============================================================================

do $$
declare
  v_name text;
begin
  set local lock_timeout = '3s';
  foreach v_name in array array['crm_task_statuses', 'crm_activities'] loop
    if to_regclass('public.' || v_name) is not null then
      execute format('lock table public.%I in access exclusive mode', v_name);
    end if;
  end loop;
  foreach v_name in array array['crm_opportunities', 'crm_contacts'] loop
    if to_regclass('public.' || v_name) is not null then
      execute format('lock table public.%I in share row exclusive mode', v_name);
    end if;
  end loop;
end $$;


-- =============================================================================
-- 節 1: ToDo の状況の表（SF の TaskStatus。space ごと）
--   活動の is_closed は、ここの属性を写す。値の文字列（日本語）を判定に使わない。
--   is_default: 状況を渡さない ToDo の既定（space に 1 つ）。
--   created_* / updated_* は crm_attach が要る列。名前（api_name）を変えたら活動が追従する（活動側の on update cascade）。
-- =============================================================================

create table if not exists public.crm_task_statuses (
  id          uuid primary key default gen_random_uuid(),
  space_id    uuid not null,
  org_id      uuid not null,
  created_by  uuid default auth.uid() references auth.users (id) on delete set null,
  updated_by  uuid references auth.users (id) on delete set null,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  api_name    text not null check (char_length(api_name) between 1 and 80),
  label       text not null check (char_length(label) between 1 and 80),
  sort_order  int not null,
  is_default  boolean not null default false,
  is_closed   boolean not null default false,
  constraint crm_task_statuses_space_fkey foreign key (space_id, org_id)
    references public.spaces (id, org_id) on delete cascade,
  constraint crm_task_statuses_space_api_key unique (space_id, api_name)
);

-- 既定の状況は、space に 1 つだけ
create unique index if not exists crm_task_statuses_one_default
  on public.crm_task_statuses (space_id) where is_default;

comment on table public.crm_task_statuses is
  'CRM の ToDo の状況（SF の TaskStatus）。space ごと。読めるのは活動と同じ人。書くのは service_role だけ（設定画面は PR13）';


-- =============================================================================
-- 節 2: 活動（SF の Task と Event。1 つの表に持つ。Event の画面は PR8）
--   <共通> の列: id・space_id・org_id・sf_id・custom_fields・created_by・updated_by・created_at・updated_at
--   関連先: who = 責任者かリード（どちらか 1 つ）、what = 取引先か商談（どちらか 1 つ）。実列で持つ。
--     責任者を消したら who だけ空になる（活動は残る）。取引先・商談を消したら活動も消える。
--     who_lead_id の外部キーは PR5（crm_leads を作る PR）で足す。それまで画面からは書かせない（grant に入れない）。
--   account_id は派生列（トリガーが関連先から入れる。取引先の履歴を 1 クエリで引くため）。
--   Task は status が要る（作るとき空なら space の既定の状況）。Event は開始・終了が要る。
--   is_closed・completed_at は派生列（トリガーが状況の表から写す。Event は常に未完了）。
-- =============================================================================

create table if not exists public.crm_activities (
  id                  uuid primary key default gen_random_uuid(),
  space_id            uuid not null,
  org_id              uuid not null,
  sf_id               text,
  custom_fields       jsonb not null default '{}'::jsonb,
  created_by          uuid default auth.uid() references auth.users (id) on delete set null,
  updated_by          uuid references auth.users (id) on delete set null,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  sobject             text not null check (sobject in ('Task', 'Event')),
  subject             text not null check (char_length(subject) between 1 and 255),
  description         text not null default '' check (char_length(description) <= 32000),
  owner_id            uuid references auth.users (id) on delete set null,
  who_contact_id      uuid,
  who_lead_id         uuid,
  what_account_id     uuid,
  what_opportunity_id uuid,
  account_id          uuid,
  -- Task
  activity_date       date,
  status              text,
  priority            text,
  task_subtype        text,
  call_type           text,
  is_closed           boolean not null default false,
  completed_at        timestamptz,
  is_reminder_set     boolean not null default false,
  reminder_at         timestamptz,
  -- Event
  start_at            timestamptz,
  end_at              timestamptz,
  is_all_day          boolean not null default false,
  location            text,
  constraint crm_activities_space_fkey foreign key (space_id, org_id)
    references public.spaces (id, org_id) on delete cascade,
  constraint crm_activities_one_who  check (who_contact_id is null or who_lead_id is null),
  constraint crm_activities_one_what check (what_account_id is null or what_opportunity_id is null),
  constraint crm_activities_task_has_status check (sobject <> 'Task' or status is not null),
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

-- 一覧（未完了の ToDo を期日順に）・マイタスクへの合流・取引先の履歴・商談の履歴
create index if not exists crm_activities_open_idx
  on public.crm_activities (space_id, activity_date) where sobject = 'Task' and not is_closed;
create index if not exists crm_activities_owner_idx
  on public.crm_activities (owner_id) where sobject = 'Task' and not is_closed;
create index if not exists crm_activities_account_idx
  on public.crm_activities (account_id, created_at desc);
create index if not exists crm_activities_opp_idx
  on public.crm_activities (what_opportunity_id, created_at desc) where what_opportunity_id is not null;
-- 取引先・責任者を消したときの cascade / set null と、Inspector の「活動」で探すため
create index if not exists crm_activities_what_account_idx
  on public.crm_activities (what_account_id) where what_account_id is not null;
create index if not exists crm_activities_who_contact_idx
  on public.crm_activities (who_contact_id) where who_contact_id is not null;
-- 状況の名前を変えたときの追従（on update cascade）と、状況を消すときの使用中の確認のため
create index if not exists crm_activities_status_idx
  on public.crm_activities (space_id, status) where status is not null;
create unique index if not exists crm_activities_space_sf_id_key
  on public.crm_activities (space_id, sf_id) where sf_id is not null;

comment on table public.crm_activities is
  'CRM の活動（SF の Task と Event）。space 単位。読み書きは crm_space_access のチェックの人だけ（app_can_read_crm / app_can_write_crm）。削除は編集のチェックの人';


-- =============================================================================
-- 節 3: 派生列のトリガー
--   crm_activity_account: 関連先から取引先を決める（取引先 → 商談の取引先 → 責任者の取引先の順。商談が付いていれば商談の取引先だけを見て、
--     空でも責任者の取引先へは戻さない。同じ space だけ見る）。
--     トリガー 2 つ（derive・follow）の共通の計算。実行権は誰にも付けない（definer の中から呼ぶ）。
--   crm_activities_derive（before insert or update）:
--     - account_id を入れる。責任者を外しただけで他に関連先が無いときは、いまの取引先を残す
--       （責任者を消したときの set null で、取引先の履歴から活動が消えないように）。
--     - Task を作るとき status が空なら space の既定の状況を入れる。
--     - is_closed を状況の表から写す（Event は常に false）。閉じたら completed_at を入れ、戻したら空にする。
--     - 画面から書けない派生列を service role・管理者が直接書いても、食い違ったままにならない。
--   definer: 派生列は authenticated に列の grant が無いので、書き込みはこの関数の中でだけ行う。
-- =============================================================================

create or replace function public.crm_activity_account(p_space uuid, p_what_account uuid, p_what_opportunity uuid, p_who_contact uuid)
  returns uuid
  language sql
  stable
  set search_path = public
as $$
  select case
    when p_what_account is not null then p_what_account
    -- 商談が付いていれば商談の取引先だけを見る（空なら空）。責任者の取引先へ戻すと、取引先を外した商談の ToDo が
    -- 責任者の取引先を消したときに cascade で巻き込まれて消える
    when p_what_opportunity is not null then
      (select o.account_id from public.crm_opportunities o where o.id = p_what_opportunity and o.space_id = p_space)
    else
      (select c.account_id from public.crm_contacts c where c.id = p_who_contact and c.space_id = p_space)
  end
$$;

comment on function public.crm_activity_account(uuid, uuid, uuid, uuid) is
  '活動の取引先（派生列 account_id）の計算: 取引先 → 商談の取引先（商談があれば空でも責任者へ戻さない）→ 責任者の取引先。トリガー専用（実行権なし）';

revoke all on function public.crm_activity_account(uuid, uuid, uuid, uuid) from public, anon, authenticated, service_role;

create or replace function public.crm_activities_derive()
  returns trigger
  language plpgsql
  security definer
  set search_path = public
as $$
declare
  v_account uuid;
  v_closed  boolean := false;
begin
  v_account := public.crm_activity_account(new.space_id, new.what_account_id, new.what_opportunity_id, new.who_contact_id);
  if v_account is null and tg_op = 'UPDATE'
     and old.who_contact_id is not null and new.who_contact_id is null
     and new.what_account_id is null and new.what_opportunity_id is null then
    v_account := old.account_id;
  end if;
  new.account_id := v_account;

  if new.sobject = 'Task' then
    if tg_op = 'INSERT' and new.status is null then
      select s.api_name into new.status
        from public.crm_task_statuses s
       where s.space_id = new.space_id and s.is_default
       limit 1;
    end if;
    if new.status is not null then
      select s.is_closed into v_closed
        from public.crm_task_statuses s
       where s.space_id = new.space_id and s.api_name = new.status;
      v_closed := coalesce(v_closed, false);
    end if;
  end if;

  new.is_closed := v_closed;
  if v_closed then
    new.completed_at := coalesce(new.completed_at, now());
  else
    new.completed_at := null;
  end if;

  return new;
end;
$$;

comment on function public.crm_activities_derive() is
  'トリガー（crm_activities・before insert or update）: account_id を関連先から、is_closed・completed_at を状況の表から入れる。Task の既定の状況も入れる';

revoke all on function public.crm_activities_derive() from public, anon, authenticated, service_role;

create or replace trigger crm_activities_derive
  before insert or update on public.crm_activities
  for each row execute function public.crm_activities_derive();

-- ロールバック（節 3）: drop trigger if exists crm_activities_derive on public.crm_activities;
--   drop function if exists public.crm_activities_derive();
--   drop function if exists public.crm_activity_account(uuid, uuid, uuid, uuid);


-- =============================================================================
-- 節 4: 商談・責任者の取引先を付け替えたら、ぶら下がる活動の取引先も直す（after update）
--   商談: what が商談の活動。責任者: who が責任者の活動。食い違う行だけ更新する（updated_at を無駄に動かさない）。
--   definer: 派生列 account_id は authenticated に列の grant が無い。直すのは同じ space の活動だけ。
-- =============================================================================

create or replace function public.crm_activities_follow_account()
  returns trigger
  language plpgsql
  security definer
  set search_path = public
as $$
begin
  if tg_table_name = 'crm_opportunities' then
    update public.crm_activities a
       set account_id = public.crm_activity_account(a.space_id, a.what_account_id, a.what_opportunity_id, a.who_contact_id)
     where a.space_id = new.space_id
       and a.what_opportunity_id = new.id
       and a.account_id is distinct from public.crm_activity_account(a.space_id, a.what_account_id, a.what_opportunity_id, a.who_contact_id);
  else
    update public.crm_activities a
       set account_id = public.crm_activity_account(a.space_id, a.what_account_id, a.what_opportunity_id, a.who_contact_id)
     where a.space_id = new.space_id
       and a.who_contact_id = new.id
       and a.account_id is distinct from public.crm_activity_account(a.space_id, a.what_account_id, a.what_opportunity_id, a.who_contact_id);
  end if;
  return null;
end;
$$;

comment on function public.crm_activities_follow_account() is
  'トリガー（crm_opportunities・crm_contacts の account_id の更新後）: ぶら下がる活動の account_id を直す';

revoke all on function public.crm_activities_follow_account() from public, anon, authenticated, service_role;

create or replace trigger crm_activities_follow_account
  after update of account_id on public.crm_opportunities
  for each row when (old.account_id is distinct from new.account_id)
  execute function public.crm_activities_follow_account();

create or replace trigger crm_activities_follow_account
  after update of account_id on public.crm_contacts
  for each row when (old.account_id is distinct from new.account_id)
  execute function public.crm_activities_follow_account();

-- ロールバック（節 4）: drop trigger if exists crm_activities_follow_account on public.crm_opportunities;
--   drop trigger if exists crm_activities_follow_account on public.crm_contacts;
--   drop function if exists public.crm_activities_follow_account();


-- =============================================================================
-- 節 5: 取り付けと列の grant
--   活動の削除は 'write'（編集のチェックの人が消せる）。状況の表は 'manage'（delete のポリシーだけ。
--   table の grant は select しか付けないので、画面からは消せない）。
--   派生列（account_id・is_closed・completed_at）と管理列（created_* / updated_*）は insert / update の grant に入れない。
--   who_lead_id は PR5 の外部キーが付くまで grant に入れない（存在しないリードを指せないように）。
--   sobject は insert だけでなく update にも入れる（設計書のとおり。形の制約が Task / Event の不整合を断る）。
-- =============================================================================

select public.crm_attach('public.crm_task_statuses'::regclass, 'manage');

grant select on table public.crm_task_statuses to authenticated;
grant select, insert, update, delete on table public.crm_task_statuses to service_role;

select public.crm_attach('public.crm_activities'::regclass, 'write');

grant select, delete on table public.crm_activities to authenticated;
grant insert (
  id, space_id, org_id, sf_id, custom_fields,
  sobject, subject, description, owner_id,
  who_contact_id, what_account_id, what_opportunity_id,
  activity_date, status, priority, task_subtype, call_type, is_reminder_set, reminder_at,
  start_at, end_at, is_all_day, location
) on table public.crm_activities to authenticated;
grant update (
  sf_id, custom_fields,
  sobject, subject, description, owner_id,
  who_contact_id, what_account_id, what_opportunity_id,
  activity_date, status, priority, task_subtype, call_type, is_reminder_set, reminder_at,
  start_at, end_at, is_all_day, location
) on table public.crm_activities to authenticated;
grant select, insert, update, delete on table public.crm_activities to service_role;

-- ロールバック（節 5）: drop table if exists public.crm_activities; drop table if exists public.crm_task_statuses;


-- =============================================================================
-- 節 6: ToDo の状況の初期値（5 つ）と、rpc_crm_enable_space への足し込み
--   出典: crm-design.md の「その他の選択肢」。API 名と表示名は同じ日本語。仮の値（設定画面は PR13）。
--   on conflict do nothing: 2 回目以降・手で直した space は上書きしない。
--   definer: authenticated には状況の表の書き込み権が無いので、投入は definer の中でだけ行う。実行権は誰にも付けない
--   （rpc_crm_enable_space と、この migration の後追い投入だけが呼ぶ）。
-- =============================================================================

create or replace function public.crm_seed_task_statuses(p_space uuid, p_org uuid)
  returns void
  language plpgsql
  security definer
  set search_path = public
as $$
begin
  insert into public.crm_task_statuses (space_id, org_id, api_name, label, sort_order, is_default, is_closed)
  select p_space, p_org, v.api_name, v.api_name, v.sort_order, v.is_default, v.is_closed
    from (values
      (1, '未着手', false, true),
      (2, '進行中', false, false),
      (3, '完了',   true,  false),
      (4, '待機中', false, false),
      (5, '延期',   false, false)
    ) as v (sort_order, api_name, is_closed, is_default)
  on conflict do nothing;
end;
$$;

comment on function public.crm_seed_task_statuses(uuid, uuid) is
  'migration と rpc_crm_enable_space 専用: space に ToDo の状況の初期値 5 つを入れる。既にあれば上書きしない';

revoke all on function public.crm_seed_task_statuses(uuid, uuid) from public, anon, authenticated, service_role;

-- rpc_crm_enable_space: PR3 の中身に、状況の投入を足す（空の space にも、何度呼んでも同じ結果）
create or replace function public.rpc_crm_enable_space(p_space uuid)
  returns void
  language plpgsql
  security definer
  set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_org uuid;
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;

  select s.org_id into v_org from public.spaces s where s.id = p_space;

  if v_org is null or public.app_can_manage_crm(p_space, v_org) is not true then
    raise exception 'forbidden' using errcode = '42501';
  end if;

  if public.mfa_satisfied() is not true then
    raise exception 'mfa required' using errcode = '42501';
  end if;

  insert into public.crm_space_access as a (space_id, org_id, user_id, can_write, granted_by)
  values (p_space, v_org, v_uid, true, v_uid)
  on conflict (space_id, user_id) do update
    set can_write = true, granted_by = excluded.granted_by, granted_at = now()
    where not a.can_write;

  -- 選択肢の初期値（PR3: 商談のフェーズ、PR4: ToDo の状況。PR5 でリード状況をここに足す）
  perform public.crm_seed_opportunity_stages(p_space, v_org);
  perform public.crm_seed_task_statuses(p_space, v_org);
end;
$$;

comment on function public.rpc_crm_enable_space(uuid) is
  'CRM を使い始める（付けられる人・二要素認証済み）。呼んだ本人に編集のチェックを付け、選択肢の初期値（商談のフェーズ・ToDo の状況）を入れる。冪等';

revoke all on function public.rpc_crm_enable_space(uuid) from public, anon, authenticated, service_role;
grant execute on function public.rpc_crm_enable_space(uuid) to authenticated;

-- ロールバック（節 6）: rpc_crm_enable_space は 20261204121500_crm_opportunities.sql の定義（状況の投入なし）に戻し、
--   drop function if exists public.crm_seed_task_statuses(uuid, uuid);


-- =============================================================================
-- 節 7: すでに CRM を有効にした space への状況の後追い投入
--   チェックの行がある space（PR1〜PR3 の時点で有効にした space）に、状況の初期値を入れる。on conflict do nothing。
-- =============================================================================

do $$
declare
  r record;
begin
  for r in select distinct a.space_id, a.org_id from public.crm_space_access a loop
    perform public.crm_seed_task_statuses(r.space_id, r.org_id);
  end loop;
end $$;


-- =============================================================================
-- 節 8: カタログの確認（public.crm_% の全表。1 つでも欠ければ migration ごと止める）
-- =============================================================================

select public.crm_assert_catalog();


-- =============================================================================
-- ロールバック（表を消すと ToDo・活動・状況の手直しは戻らない。change_log の控えは残る）
--   drop trigger if exists crm_activities_follow_account on public.crm_opportunities;
--   drop trigger if exists crm_activities_follow_account on public.crm_contacts;
--   drop table if exists public.crm_activities;
--   drop table if exists public.crm_task_statuses;
--   drop function if exists public.crm_activities_derive();
--   drop function if exists public.crm_activities_follow_account();
--   drop function if exists public.crm_activity_account(uuid, uuid, uuid, uuid);
--   drop function if exists public.crm_seed_task_statuses(uuid, uuid);
--   rpc_crm_enable_space は 20261204121500_crm_opportunities.sql の定義で create or replace し直す
-- =============================================================================
