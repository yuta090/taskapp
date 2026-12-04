-- =============================================================================
-- CRM PR5: リード（SF の Lead）crm_leads と、リード状況の表 crm_lead_statuses、リードの変換（取引の開始）
--
-- 仕様: docs/spec/CRM_SPEC.md の 2-1（Lead / LeadStatus の行）・2-2（PR5）・2-3・2-4、
--   .claude/handoffs/crm/crm-design.md の 1-2（権限表）・1-4（リードの変換）・「その他の選択肢」（リード状況の初期値）・
--   2-3（_crm_lead_convert_impl の三つ組）。
--   PR1（20261203130323_crm_access_accounts.sql）の crm_attach・判定の関数 3 つ・crm_touch・crm_assert_catalog を使う。
--   読む・書く人は取引先と同じ（crm_space_access にチェックがあり、今も社内であること）。
--   リードの削除は取引先・商談と同じ「付けられる人で、編集のチェックもある人」だけ → crm_attach(…, 'manage')。
--   取引開始済み（is_converted）のリードは、画面からは更新できない（update のポリシーに not is_converted）。
--   変換の列（is_converted・converted_*）は列の grant に入れない。書くのは変換の関数だけ。
--   リード状況の表は読むだけ（設定画面は PR13）。authenticated には select しか付けない。
--
-- 節:
--   0) ロック（2 回目以降の適用で、既にある表を先に押さえる。初回は表が無いので何もしない）
--   1) crm_lead_statuses（リード状況の表・列・索引）
--   2) crm_leads（リードの表・列・索引）
--   3) crm_leads_sync_status（既定の状況・状況と is_converted の食い違いを断るトリガー）
--   4) 取り付け（crm_attach）・update のポリシーの差し替え・列の grant
--   5) crm_activities.who_lead_id の外部キーと列の grant
--   6) crm_seed_lead_statuses（状況の初期値 4 つ）と rpc_crm_enable_space への足し込み
--   7) すでに CRM を有効にした space への状況の後追い投入
--   8) 変換の三つ組（_actor_can_write_crm・_crm_lead_convert_impl・rpc_crm_lead_convert・rpc_crm_lead_convert_as）
--   9) カタログの確認（crm_assert_catalog）
--
-- 冪等: create table / index は if not exists、関数は create or replace、取り付けと grant は付け直す。
--   外部キーの追加は pg_constraint を見てから。状況の投入は on conflict do nothing（手で直した値を上書きしない）。
--   何度流しても同じ形になる。
--
-- 当て方: 新しい表を 2 つ作り、既存の crm_activities に外部キー 1 つと列の grant を足す。
--   crm_activities を share row exclusive で押さえる（読むのは止めない。外部キーの検証は既存の行を 1 回なめる）。
--   既存の活動に who_lead_id が入った行があると（画面からは書けなかったので本来 0 行）、外部キーの追加で止まる。
--   rpc_crm_enable_space は create or replace で中身を置き換える（実行権は同じ形に付け直す）。
--
-- 依存: 20261203130323（crm_accounts・crm_attach・crm_assert_catalog・rpc_crm_enable_space）・
--   20261204114954（crm_contacts）・20261204121500（crm_opportunities・crm_seed_opportunity_stages）・
--   20261204125500（crm_activities・crm_seed_task_statuses）・20260926133744（_actor_is_space_internal）。
--
-- 不可逆な点: 適用そのものは既存の行を変えない（有効な space にリード状況の初期値が入るだけ）。
--   変換は取引先・責任者・商談を作り、活動の who / what を付け替える。ロールバックで関数を消しても、作った行と
--   付け替えは戻らない。表を消すとリード・状況の手直しは戻らない（change_log の控えは残る）。
-- ロールバックは末尾の「ロールバック」節。
-- =============================================================================


-- =============================================================================
-- 節 0: ロック（既にある表だけ。待つのは 3 秒まで）
--   作り直す表は access exclusive。外部キーと grant を足すだけの crm_activities は share row exclusive。
-- =============================================================================

do $$
declare
  v_name text;
begin
  set local lock_timeout = '3s';
  foreach v_name in array array['crm_lead_statuses', 'crm_leads'] loop
    if to_regclass('public.' || v_name) is not null then
      execute format('lock table public.%I in access exclusive mode', v_name);
    end if;
  end loop;
  lock table public.crm_activities in share row exclusive mode;
end $$;


-- =============================================================================
-- 節 1: リード状況の表（SF の LeadStatus。space ごと）
--   is_converted: 取引開始済み（変換の関数がこの状況を入れる）。is_default: 新規のリードの既定（space に 1 つ）。
--   名前（api_name）を変えたらリードが追従する（リード側の on update cascade）。
-- =============================================================================

create table if not exists public.crm_lead_statuses (
  id           uuid primary key default gen_random_uuid(),
  space_id     uuid not null,
  org_id       uuid not null,
  created_by   uuid default auth.uid() references auth.users (id) on delete set null,
  updated_by   uuid references auth.users (id) on delete set null,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  api_name     text not null check (char_length(api_name) between 1 and 80),
  label        text not null check (char_length(label) between 1 and 80),
  sort_order   int not null,
  is_default   boolean not null default false,
  is_converted boolean not null default false,
  constraint crm_lead_statuses_space_fkey foreign key (space_id, org_id)
    references public.spaces (id, org_id) on delete cascade,
  constraint crm_lead_statuses_space_api_key unique (space_id, api_name)
);

-- 既定の状況は、space に 1 つだけ
create unique index if not exists crm_lead_statuses_one_default
  on public.crm_lead_statuses (space_id) where is_default;

comment on table public.crm_lead_statuses is
  'CRM のリード状況（SF の LeadStatus）。space ごと。読めるのはリードと同じ人。書くのは service_role だけ（設定画面は PR13）';


-- =============================================================================
-- 節 2: リード（SF の Lead）
--   <共通> の列: id・space_id・org_id・sf_id・custom_fields・created_by・updated_by・created_at・updated_at
--   name・phone_digits は生成列（責任者と同じ形）。status は状況の表の api_name（渡さなければ既定。トリガー）。
--   変換の列（is_converted・converted_date・converted_*）は変換の関数だけが書く。
--   converted_* は同じ space の行だけを指す（組み合わせ外部キー）。指した先を消したら、その列だけ空にする。
-- =============================================================================

create table if not exists public.crm_leads (
  id                       uuid primary key default gen_random_uuid(),
  space_id                 uuid not null,
  org_id                   uuid not null,
  sf_id                    text,
  custom_fields            jsonb not null default '{}'::jsonb,
  created_by               uuid default auth.uid() references auth.users (id) on delete set null,
  updated_by               uuid references auth.users (id) on delete set null,
  created_at               timestamptz not null default now(),
  updated_at               timestamptz not null default now(),
  last_name                text not null check (char_length(last_name) between 1 and 80),
  first_name               text,
  name                     text generated always as (last_name || coalesce(' ' || first_name, '')) stored,
  last_name_kana           text,
  first_name_kana          text,
  company                  text not null check (char_length(company) between 1 and 255),
  company_kana             text,
  title                    text,
  email                    text,
  phone                    text,
  mobile_phone             text,
  phone_digits             text generated always as
    (regexp_replace(coalesce(phone, '') || ' ' || coalesce(mobile_phone, ''), '[^0-9 ]', '', 'g')) stored,
  website                  text,
  status                   text not null,
  lead_source              text,
  industry                 text,
  rating                   text,
  annual_revenue           numeric(18, 0),
  number_of_employees      int,
  postal_code              text,
  state                    text,
  city                     text,
  street                   text,
  country                  text,
  description              text not null default '' check (char_length(description) <= 32000),
  owner_id                 uuid references auth.users (id) on delete set null,
  is_converted             boolean not null default false,
  converted_date           date,
  converted_account_id     uuid,
  converted_contact_id     uuid,
  converted_opportunity_id uuid,
  constraint crm_leads_space_fkey foreign key (space_id, org_id)
    references public.spaces (id, org_id) on delete cascade,
  constraint crm_leads_id_space_key unique (id, space_id),
  constraint crm_leads_status_fkey foreign key (space_id, status)
    references public.crm_lead_statuses (space_id, api_name) on update cascade,
  constraint crm_leads_converted_account_fkey foreign key (converted_account_id, space_id)
    references public.crm_accounts (id, space_id) on delete set null (converted_account_id),
  constraint crm_leads_converted_contact_fkey foreign key (converted_contact_id, space_id)
    references public.crm_contacts (id, space_id) on delete set null (converted_contact_id),
  constraint crm_leads_converted_opportunity_fkey foreign key (converted_opportunity_id, space_id)
    references public.crm_opportunities (id, space_id) on delete set null (converted_opportunity_id)
);

-- 一覧（未変換を更新順に）
create index if not exists crm_leads_space_open_idx
  on public.crm_leads (space_id, updated_at desc) where not is_converted;
-- 状況の名前を変えたときの追従（on update cascade）と、状況を消すときの使用中の確認のため
create index if not exists crm_leads_status_idx
  on public.crm_leads (space_id, status);
-- 変換先を消したときの set null で探すため
create index if not exists crm_leads_converted_account_idx
  on public.crm_leads (converted_account_id) where converted_account_id is not null;
create index if not exists crm_leads_converted_contact_idx
  on public.crm_leads (converted_contact_id) where converted_contact_id is not null;
create index if not exists crm_leads_converted_opportunity_idx
  on public.crm_leads (converted_opportunity_id) where converted_opportunity_id is not null;
create unique index if not exists crm_leads_space_sf_id_key
  on public.crm_leads (space_id, sf_id) where sf_id is not null;

comment on table public.crm_leads is
  'CRM のリード（SF の Lead）。space 単位。読み書きは crm_space_access のチェックの人だけ（app_can_read_crm / app_can_write_crm）。削除は付けられる人だけ。取引開始済みは変換の関数の外から更新できない';


-- =============================================================================
-- 節 3: 状況のトリガー（before insert or update of status, is_converted）
--   - 作るとき status が空なら、space の既定の状況を入れる。
--   - 状況の is_converted とリードの is_converted が食い違えば 22023 で断る
--     （取引開始済みの状況を手で付ける・変換済みを未変換の状況へ戻す、を変換の関数の外でさせない。service role も同じ）。
--   - 状況が見つからないときは何もしない（知らない名前は外部キーが 23503 で断る）。
--   definer: service role・取り込みからも同じ判定にするため、状況の表は呼んだ人の権限によらず読む。実行権は誰にも付けない。
-- =============================================================================

create or replace function public.crm_leads_sync_status()
  returns trigger
  language plpgsql
  security definer
  set search_path = public
as $$
declare
  v_converted boolean;
begin
  if tg_op = 'INSERT' and new.status is null then
    select s.api_name into new.status
      from public.crm_lead_statuses s
     where s.space_id = new.space_id and s.is_default
     limit 1;
  end if;

  if new.status is not null then
    select s.is_converted into v_converted
      from public.crm_lead_statuses s
     where s.space_id = new.space_id and s.api_name = new.status;
    if found and v_converted is distinct from new.is_converted then
      raise exception 'crm_leads: status % does not match is_converted (%)', new.status, new.is_converted
        using errcode = '22023';
    end if;
  end if;

  return new;
end;
$$;

comment on function public.crm_leads_sync_status() is
  'トリガー（crm_leads・before insert or update of status, is_converted）: 既定の状況を入れ、状況と is_converted の食い違いを 22023 で断る';

revoke all on function public.crm_leads_sync_status() from public, anon, authenticated, service_role;

create or replace trigger crm_leads_sync_status
  before insert or update of status, is_converted on public.crm_leads
  for each row execute function public.crm_leads_sync_status();

-- ロールバック（節 3）: drop trigger if exists crm_leads_sync_status on public.crm_leads;
--   drop function if exists public.crm_leads_sync_status();


-- =============================================================================
-- 節 4: 取り付け・update のポリシーの差し替え・列の grant
--   リードの削除は 'manage'。状況の表も 'manage'（delete のポリシーだけ。table の grant は select しか付けない）。
--   update のポリシーは crm_attach が作る形に「not is_converted」を足す（with check は書けるかだけ。
--   is_converted は列の grant が無いので、画面からは変えられない）。crm_attach を流し直すたびに差し替える。
--   派生列（name・phone_digits）・変換の列・管理列（created_* / updated_*）は insert / update の grant に入れない。
-- =============================================================================

select public.crm_attach('public.crm_lead_statuses'::regclass, 'manage');

grant select on table public.crm_lead_statuses to authenticated;
grant select, insert, update, delete on table public.crm_lead_statuses to service_role;

select public.crm_attach('public.crm_leads'::regclass, 'manage');

drop policy if exists crm_leads_update on public.crm_leads;
create policy crm_leads_update on public.crm_leads for update to authenticated
  using (public.app_can_write_crm(space_id, org_id) and not is_converted)
  with check (public.app_can_write_crm(space_id, org_id));

grant select, delete on table public.crm_leads to authenticated;
grant insert (
  id, space_id, org_id, sf_id, custom_fields,
  last_name, first_name, last_name_kana, first_name_kana, company, company_kana,
  title, email, phone, mobile_phone, website, status, lead_source, industry, rating,
  annual_revenue, number_of_employees, postal_code, state, city, street, country,
  description, owner_id
) on table public.crm_leads to authenticated;
grant update (
  sf_id, custom_fields,
  last_name, first_name, last_name_kana, first_name_kana, company, company_kana,
  title, email, phone, mobile_phone, website, status, lead_source, industry, rating,
  annual_revenue, number_of_employees, postal_code, state, city, street, country,
  description, owner_id
) on table public.crm_leads to authenticated;
grant select, insert, update, delete on table public.crm_leads to service_role;

-- ロールバック（節 1・2・4）: drop table if exists public.crm_leads; drop table if exists public.crm_lead_statuses;


-- =============================================================================
-- 節 5: 活動の who にリードを付けられるようにする
--   (who_lead_id, space_id) → crm_leads (id, space_id)。リードを消したら活動も消える（設計書どおり on delete cascade）。
--   PR4 で外していた who_lead_id の列の grant を、insert / update に足す。
--   派生列 account_id は、リードだけが付いた活動では空のまま（リードは取引先を持たない）。変換で what に取引先が入る。
-- =============================================================================

do $$
begin
  if not exists (select 1 from pg_constraint
                  where conrelid = 'public.crm_activities'::regclass and conname = 'crm_activities_who_lead_fkey') then
    alter table public.crm_activities
      add constraint crm_activities_who_lead_fkey foreign key (who_lead_id, space_id)
      references public.crm_leads (id, space_id) on delete cascade;
  end if;
end $$;

-- リードを消したときの cascade と、変換での付け替えで探すため
create index if not exists crm_activities_who_lead_idx
  on public.crm_activities (who_lead_id) where who_lead_id is not null;

grant insert (who_lead_id), update (who_lead_id) on table public.crm_activities to authenticated;

-- 変換済みのリードには活動を付けさせない（画面・service role・取り込みとも 22023）。
--   リードを for share で読むので、変換の途中（リードを for update で押さえている間）に足した活動は、変換の完了を待ってから断られる。
--   ロックなしの確認では、待ったあとに古い行を見て通ってしまう。who_lead_id を変えたときだけ見る（空にするのは変換の付け替え）。
--   definer: for share には update の権限が要り、RLS の update のポリシー（not is_converted）にも阻まれるため。実行権は誰にも付けない。
create or replace function public.crm_activities_lead_open()
  returns trigger
  language plpgsql
  security definer
  set search_path = public
as $$
declare
  v_converted boolean;
begin
  if new.who_lead_id is null
     or (tg_op = 'UPDATE' and new.who_lead_id is not distinct from old.who_lead_id) then
    return new;
  end if;
  select l.is_converted into v_converted
    from public.crm_leads l
   where l.id = new.who_lead_id and l.space_id = new.space_id
     for share;
  if coalesce(v_converted, false) then
    raise exception 'lead already converted' using errcode = '22023';
  end if;
  return new;
end;
$$;

comment on function public.crm_activities_lead_open() is
  'トリガー（crm_activities・before insert or update of who_lead_id）: 変換済みのリードに活動を付けようとしたら 22023。リードを for share で読み、変換と競合したら完了を待つ';

revoke all on function public.crm_activities_lead_open() from public, anon, authenticated, service_role;

create or replace trigger crm_activities_lead_open
  before insert or update of who_lead_id on public.crm_activities
  for each row execute function public.crm_activities_lead_open();

-- ロールバック（節 5）: drop trigger if exists crm_activities_lead_open on public.crm_activities;
--   drop function if exists public.crm_activities_lead_open();
--   revoke insert (who_lead_id), update (who_lead_id) on table public.crm_activities from authenticated;
--   drop index if exists public.crm_activities_who_lead_idx;
--   alter table public.crm_activities drop constraint if exists crm_activities_who_lead_fkey;


-- =============================================================================
-- 節 6: リード状況の初期値（4 つ）と、rpc_crm_enable_space への足し込み
--   出典: crm-design.md の「その他の選択肢」。API 名と表示名は同じ日本語。仮の値（設定画面は PR13）。
--   on conflict do nothing: 2 回目以降・手で直した space は上書きしない。
--   definer: authenticated には状況の表の書き込み権が無いので、投入は definer の中でだけ行う。実行権は誰にも付けない。
-- =============================================================================

create or replace function public.crm_seed_lead_statuses(p_space uuid, p_org uuid)
  returns void
  language plpgsql
  security definer
  set search_path = public
as $$
begin
  insert into public.crm_lead_statuses (space_id, org_id, api_name, label, sort_order, is_default, is_converted)
  select p_space, p_org, v.api_name, v.api_name, v.sort_order, v.is_default, v.is_converted
    from (values
      (1, '未対応',       false, true),
      (2, '対応中',       false, false),
      (3, '取引開始済み', true,  false),
      (4, '見送り',       false, false)
    ) as v (sort_order, api_name, is_converted, is_default)
  on conflict do nothing;
end;
$$;

comment on function public.crm_seed_lead_statuses(uuid, uuid) is
  'migration と rpc_crm_enable_space 専用: space にリード状況の初期値 4 つを入れる。既にあれば上書きしない';

revoke all on function public.crm_seed_lead_statuses(uuid, uuid) from public, anon, authenticated, service_role;

-- rpc_crm_enable_space: PR4 の中身に、リード状況の投入を足す（空の space にも、何度呼んでも同じ結果）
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

  -- 選択肢の初期値（PR3: 商談のフェーズ、PR4: ToDo の状況、PR5: リード状況）
  perform public.crm_seed_opportunity_stages(p_space, v_org);
  perform public.crm_seed_task_statuses(p_space, v_org);
  perform public.crm_seed_lead_statuses(p_space, v_org);
end;
$$;

comment on function public.rpc_crm_enable_space(uuid) is
  'CRM を使い始める（付けられる人・二要素認証済み）。呼んだ本人に編集のチェックを付け、選択肢の初期値（商談のフェーズ・ToDo の状況・リード状況）を入れる。冪等';

revoke all on function public.rpc_crm_enable_space(uuid) from public, anon, authenticated, service_role;
grant execute on function public.rpc_crm_enable_space(uuid) to authenticated;

-- ロールバック（節 6）: rpc_crm_enable_space は 20261204125500_crm_activities.sql の定義（リード状況の投入なし）に戻し、
--   drop function if exists public.crm_seed_lead_statuses(uuid, uuid);


-- =============================================================================
-- 節 7: すでに CRM を有効にした space へのリード状況の後追い投入（on conflict do nothing）
-- =============================================================================

do $$
declare
  r record;
begin
  for r in select distinct a.space_id, a.org_id from public.crm_space_access a loop
    perform public.crm_seed_lead_statuses(r.space_id, r.org_id);
  end loop;
end $$;


-- =============================================================================
-- 節 8: リードの変換（取引の開始）。definer の三つ組（20260926133744_doc_vote_cast_as.sql と同じ形）
--   _actor_can_write_crm(p_actor, space, org) … app_can_write_crm と同じ判定を p_actor で（_as が使う）
--   _crm_lead_convert_impl(p_actor, …)        … 本体。判定は呼び出し元が済ませている前提。実行権なし
--   rpc_crm_lead_convert(…)                    … 画面用。auth.uid()・app_can_write_crm・mfa_satisfied。authenticated だけ
--   rpc_crm_lead_convert_as(p_actor, …)        … 道具用（CLI / MCP）。_actor_can_write_crm。service_role だけ
--     二要素認証は、既存の _as と同じく道具経由では確かめない（鍵の側で縛る。PR10 の crm_authorize）。
--
--   引数: p_lead（リード）・p_account_id（既存の取引先。null なら新規）・p_account_name（新規の名前。null ならリードの会社名）・
--     p_create_opportunity（商談も作るか。既定は作る＝SF と同じ）・p_opportunity_name（null なら取引先の名前）・
--     p_owner_id（作る 3 行の所有者。null ならリードの所有者、それも空なら実行者。指定するなら、その space にチェックがある人）
--   返り値（jsonb）: account_id・contact_id・opportunity_id（作らなければ null）・account_created（新規の取引先を作ったか）
--
--   本体がすること（1 トランザクション。どこかで失敗したら何も残らない）:
--     1) リードを for update で取る（同時に 2 回押すと、後の呼び出しは先が終わるまで待ち、変換済みを見て 22023）
--     2) 変換済みなら 22023。既存の取引先が同じ space に無ければ 23503（別の space・別の組織・存在しない、を区別しない）
--     3) 所有者の確認（指定したのにチェックが無ければ 22023）
--     4) 取引先（新規なら作る）→ 責任者 → 商談（任意。フェーズ・確度・完了予定日は PR3 の既定に任せる）
--     5) リードに is_converted・取引開始済みの状況・変換日（JST の今日）・作成先の ID を入れる
--     6) リードの活動（who_lead_id）を責任者へ付け替える。what が空なら取引先を入れる（one_who の制約のため who_lead_id は空にする）
-- =============================================================================

create or replace function public._actor_can_write_crm(p_actor uuid, p_space uuid, p_org uuid)
  returns boolean
  language sql
  stable
  security definer
  set search_path = public
as $$
  -- app_can_write_crm(p_space, p_org) と同じ判定を、呼んだ人（auth.uid()）ではなく p_actor で行う
  select p_actor is not null
     and exists (
           select 1 from public.crm_space_access a
            where a.space_id = p_space and a.org_id = p_org and a.user_id = p_actor and a.can_write
         )
     and public._actor_is_space_internal(p_actor, p_space, p_org);
$$;

comment on function public._actor_can_write_crm(uuid, uuid, uuid) is
  'app_can_write_crm と同じ判定を p_actor で行う（rpc_crm_lead_convert_as が使う）。外からは呼べない';

revoke all on function public._actor_can_write_crm(uuid, uuid, uuid) from public, anon, authenticated, service_role;


create or replace function public._crm_lead_convert_impl(
  p_actor uuid,
  p_lead uuid,
  p_account_id uuid,
  p_account_name text,
  p_create_opportunity boolean,
  p_opportunity_name text,
  p_owner_id uuid
)
  returns jsonb
  language plpgsql
  security definer
  set search_path = public
as $$
declare
  v_lead        public.crm_leads%rowtype;
  v_owner       uuid;
  v_account     uuid;
  v_account_nm  text;
  v_created     boolean := false;
  v_contact     uuid;
  v_opportunity uuid;
  v_status      text;
begin
  -- 「変換してよいか」は呼び出し元（rpc_crm_lead_convert / rpc_crm_lead_convert_as）が確かめ済み
  select * into v_lead from public.crm_leads l where l.id = p_lead for update;
  if not found then
    raise exception 'lead not found' using errcode = 'P0002';
  end if;

  if v_lead.is_converted then
    raise exception 'lead already converted' using errcode = '22023';
  end if;

  select s.api_name into v_status
    from public.crm_lead_statuses s
   where s.space_id = v_lead.space_id and s.is_converted
   order by s.sort_order, s.api_name
   limit 1;
  if v_status is null then
    raise exception 'no converted lead status in this space' using errcode = '22023';
  end if;

  if p_owner_id is not null
     and not exists (select 1 from public.crm_space_access a
                      where a.space_id = v_lead.space_id and a.org_id = v_lead.org_id and a.user_id = p_owner_id
                        and public._actor_is_space_internal(p_owner_id, v_lead.space_id, v_lead.org_id)) then
    raise exception 'owner has no crm access in this space' using errcode = '22023';
  end if;
  v_owner := coalesce(p_owner_id, v_lead.owner_id, p_actor);

  -- 取引先: 既存（同じ space だけ）か新規
  if p_account_id is not null then
    select a.id, a.name into v_account, v_account_nm
      from public.crm_accounts a
     where a.id = p_account_id and a.space_id = v_lead.space_id;
    if v_account is null then
      raise exception 'account not found in this space' using errcode = '23503';
    end if;
  else
    v_account_nm := left(coalesce(nullif(btrim(p_account_name), ''), v_lead.company), 255);
    insert into public.crm_accounts (
      space_id, org_id, created_by, name, name_kana, industry, rating, phone, website, account_source,
      annual_revenue, number_of_employees,
      billing_postal_code, billing_state, billing_city, billing_street, billing_country, owner_id
    ) values (
      v_lead.space_id, v_lead.org_id, p_actor, v_account_nm,
      case when nullif(btrim(p_account_name), '') is null then v_lead.company_kana end,
      v_lead.industry, v_lead.rating, v_lead.phone, v_lead.website, v_lead.lead_source,
      v_lead.annual_revenue, v_lead.number_of_employees,
      v_lead.postal_code, v_lead.state, v_lead.city, v_lead.street, v_lead.country, v_owner
    )
    returning id into v_account;
    v_created := true;
  end if;

  -- 責任者
  insert into public.crm_contacts (
    space_id, org_id, created_by, account_id, last_name, first_name, last_name_kana, first_name_kana,
    title, email, phone, mobile_phone, lead_source, description, owner_id
  ) values (
    v_lead.space_id, v_lead.org_id, p_actor, v_account, v_lead.last_name, v_lead.first_name,
    v_lead.last_name_kana, v_lead.first_name_kana, v_lead.title, v_lead.email, v_lead.phone, v_lead.mobile_phone,
    v_lead.lead_source, v_lead.description, v_owner
  )
  returning id into v_contact;

  -- 商談（任意）。stage_name・close_date・確度は PR3 の既定（既定のフェーズ・作成日 + 30 日）に任せる
  if coalesce(p_create_opportunity, true) then
    insert into public.crm_opportunities (space_id, org_id, created_by, account_id, name, lead_source, owner_id)
    values (v_lead.space_id, v_lead.org_id, p_actor, v_account,
            left(coalesce(nullif(btrim(p_opportunity_name), ''), v_account_nm), 120), v_lead.lead_source, v_owner)
    returning id into v_opportunity;
  end if;

  -- リード
  update public.crm_leads
     set is_converted = true,
         status = v_status,
         converted_date = (now() at time zone 'Asia/Tokyo')::date,
         converted_account_id = v_account,
         converted_contact_id = v_contact,
         converted_opportunity_id = v_opportunity,
         updated_by = p_actor
   where id = v_lead.id;

  -- リードの活動を責任者へ（what が空なら取引先へ）
  update public.crm_activities t
     set who_lead_id = null,
         who_contact_id = v_contact,
         what_account_id = case when t.what_account_id is null and t.what_opportunity_id is null
                                then v_account else t.what_account_id end,
         updated_by = p_actor
   where t.space_id = v_lead.space_id and t.who_lead_id = v_lead.id;

  return jsonb_build_object(
    'account_id', v_account,
    'contact_id', v_contact,
    'opportunity_id', v_opportunity,
    'account_created', v_created
  );
end;
$$;

comment on function public._crm_lead_convert_impl(uuid, uuid, uuid, text, boolean, text, uuid) is
  'rpc_crm_lead_convert / rpc_crm_lead_convert_as の本体（取引先・責任者・商談を作り、リードを取引開始済みにし、活動を付け替える）。判定は呼び出し元。外からは呼べない';

revoke all on function public._crm_lead_convert_impl(uuid, uuid, uuid, text, boolean, text, uuid) from public, anon, authenticated, service_role;


-- 画面用
create or replace function public.rpc_crm_lead_convert(
  p_lead uuid,
  p_account_id uuid default null,
  p_account_name text default null,
  p_create_opportunity boolean default true,
  p_opportunity_name text default null,
  p_owner_id uuid default null
)
  returns jsonb
  language plpgsql
  security definer
  set search_path = public
as $$
declare
  v_uid   uuid := auth.uid();
  v_space uuid;
  v_org   uuid;
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;

  -- リードが無いことと、書けないことを区別しない（別の space のリードの有無を漏らさない）
  select l.space_id, l.org_id into v_space, v_org from public.crm_leads l where l.id = p_lead;
  if v_space is null or public.app_can_write_crm(v_space, v_org) is not true then
    raise exception 'forbidden' using errcode = '42501';
  end if;

  if public.mfa_satisfied() is not true then
    raise exception 'mfa required' using errcode = '42501';
  end if;

  return public._crm_lead_convert_impl(v_uid, p_lead, p_account_id, p_account_name,
                                       p_create_opportunity, p_opportunity_name, p_owner_id);
end;
$$;

comment on function public.rpc_crm_lead_convert(uuid, uuid, text, boolean, text, uuid) is
  'リードを変換する（取引の開始。SF の convertLead）。編集のチェックがある人・二要素認証済み。変換済みは 22023、別の space の取引先は 23503';

revoke all on function public.rpc_crm_lead_convert(uuid, uuid, text, boolean, text, uuid) from public, anon, authenticated, service_role;
grant execute on function public.rpc_crm_lead_convert(uuid, uuid, text, boolean, text, uuid) to authenticated;


-- 道具用（CLI / MCP。鍵に紐づく利用者を実行者に）
create or replace function public.rpc_crm_lead_convert_as(
  p_actor uuid,
  p_lead uuid,
  p_account_id uuid default null,
  p_account_name text default null,
  p_create_opportunity boolean default true,
  p_opportunity_name text default null,
  p_owner_id uuid default null
)
  returns jsonb
  language plpgsql
  security definer
  set search_path = public
as $$
declare
  v_space uuid;
  v_org   uuid;
begin
  select l.space_id, l.org_id into v_space, v_org from public.crm_leads l where l.id = p_lead;
  if p_actor is null or v_space is null or not public._actor_can_write_crm(p_actor, v_space, v_org) then
    raise exception 'forbidden' using errcode = '42501';
  end if;

  return public._crm_lead_convert_impl(p_actor, p_lead, p_account_id, p_account_name,
                                       p_create_opportunity, p_opportunity_name, p_owner_id);
end;
$$;

comment on function public.rpc_crm_lead_convert_as(uuid, uuid, uuid, text, boolean, text, uuid) is
  'rpc_crm_lead_convert の道具用（service_role だけ）。p_actor に編集のチェックがあり、今も社内であること';

revoke all on function public.rpc_crm_lead_convert_as(uuid, uuid, uuid, text, boolean, text, uuid) from public, anon, authenticated, service_role;
grant execute on function public.rpc_crm_lead_convert_as(uuid, uuid, uuid, text, boolean, text, uuid) to service_role;

-- ロールバック（節 8）:
--   drop function if exists public.rpc_crm_lead_convert_as(uuid, uuid, uuid, text, boolean, text, uuid);
--   drop function if exists public.rpc_crm_lead_convert(uuid, uuid, text, boolean, text, uuid);
--   drop function if exists public._crm_lead_convert_impl(uuid, uuid, uuid, text, boolean, text, uuid);
--   drop function if exists public._actor_can_write_crm(uuid, uuid, uuid);


-- =============================================================================
-- 節 9: カタログの確認（public.crm_% の全表。1 つでも欠ければ migration ごと止める）
-- =============================================================================

-- PR1 の crm_assert_catalog に、活動の who_lead_id の列の grant の確認を 1 つ足して置き換える。
--   PR4（20261204125500）だけを流し直すと、PR4 の列の grant の付け直しで who_lead_id が外れる。
--   PR4 の最後でもこの関数が呼ばれるので、そこで止まって気づける。それ以外の確認は PR1 と同じ。
create or replace function public.crm_assert_catalog()
  returns void
  language plpgsql
  set search_path = pg_catalog, public
as $$
declare
  v_bad text;
begin
  with t as (
    select c.oid, c.relname, c.relrowsecurity, c.relacl
      from pg_class c
     where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p') and c.relname like 'crm\_%'
  ), pol_fn as (
    select p.oid as pol_oid, f.proname
      from pg_policy p
      join pg_depend d on d.classid = 'pg_policy'::regclass and d.objid = p.oid and d.refclassid = 'pg_proc'::regclass
      join pg_proc f on f.oid = d.refobjid and f.pronamespace = 'public'::regnamespace
     where p.polpermissive
  ), bad as (
    select t.relname || ':RLS が無効' as v from t where not t.relrowsecurity
    union all
    select t.relname || ':mfa_required_when_enrolled が無い' from t
     where not exists (
       select 1 from pg_policy p
        where p.polrelid = t.oid and p.polname = 'mfa_required_when_enrolled' and not p.polpermissive and p.polcmd = '*'
          and pg_get_expr(p.polqual, p.polrelid) like '%mfa_satisfied()%'
          and pg_get_expr(p.polwithcheck, p.polrelid) like '%mfa_satisfied()%')
    union all
    select t.relname || ':ポリシー ' || p.polname || ' が 3 関数だけで判定していない' from t join pg_policy p on p.polrelid = t.oid
     where p.polpermissive
       and (not exists (select 1 from pol_fn x where x.pol_oid = p.oid
                         and x.proname in ('app_can_read_crm', 'app_can_write_crm', 'app_can_manage_crm'))
            or exists (select 1 from pol_fn x where x.pol_oid = p.oid
                         and x.proname not in ('app_can_read_crm', 'app_can_write_crm', 'app_can_manage_crm')))
    union all
    select t.relname || ':anon か PUBLIC に権限がある' from t
     where exists (select 1 from aclexplode(t.relacl) a where a.grantee in (0, 'anon'::regrole))
        or exists (select 1 from pg_attribute at, aclexplode(at.attacl) x
                    where at.attrelid = t.oid and at.attnum > 0 and not at.attisdropped
                      and x.grantee in (0, 'anon'::regrole))
    union all
    select t.relname || ':spaces (id, org_id) への外部キーが無い' from t
     where not exists (
       select 1 from pg_constraint k
        where k.conrelid = t.oid and k.contype = 'f' and k.confrelid = 'public.spaces'::regclass
          and k.conkey = array[(select attnum from pg_attribute where attrelid = t.oid and attname = 'space_id'),
                               (select attnum from pg_attribute where attrelid = t.oid and attname = 'org_id')]::int2[]
          and k.confkey = array[(select attnum from pg_attribute where attrelid = 'public.spaces'::regclass and attname = 'id'),
                                (select attnum from pg_attribute where attrelid = 'public.spaces'::regclass and attname = 'org_id')]::int2[])
    union all
    select t.relname || ':change_log_capture のトリガーが無い' from t
     where not exists (select 1 from pg_trigger g join pg_proc f on f.oid = g.tgfoid
                        where g.tgrelid = t.oid and not g.tgisinternal and f.proname = 'change_log_capture'
                          and f.pronamespace = 'public'::regnamespace)
    union all
    select t.relname || ':crm_touch のトリガーが無い' from t
     where t.relname <> 'crm_space_access'
       and not exists (select 1 from pg_trigger g join pg_proc f on f.oid = g.tgfoid
                        where g.tgrelid = t.oid and not g.tgisinternal and f.proname = 'crm_touch'
                          and f.pronamespace = 'public'::regnamespace)
    union all
    select t.relname || ':authenticated に表単位の insert / update がある（列の grant にする）' from t
     where has_table_privilege('authenticated', t.oid, 'insert') or has_table_privilege('authenticated', t.oid, 'update')
    union all
    select t.relname || ':この表を読むビュー・マテビューがある（RLS を素通りしうる）' from t
     where exists (select 1 from pg_depend d join pg_rewrite r on r.oid = d.objid
                    where d.classid = 'pg_rewrite'::regclass and d.refclassid = 'pg_class'::regclass
                      and d.refobjid = t.oid and r.ev_class <> t.oid)
    union all
    select 'crm_activities:who_lead_id の列の grant（insert / update）が authenticated に無い（PR4 だけ流し直した？ PR5 も流す）'
     where exists (select 1 from pg_constraint k
                    where k.conrelid = to_regclass('public.crm_activities') and k.conname = 'crm_activities_who_lead_fkey')
       and not (has_column_privilege('authenticated', 'public.crm_activities', 'who_lead_id', 'insert')
                and has_column_privilege('authenticated', 'public.crm_activities', 'who_lead_id', 'update'))
  )
  select string_agg(v, ', ' order by v) into v_bad from bad;

  if v_bad is not null then
    raise exception 'crm catalog check: %', v_bad;
  end if;
end;
$$;

comment on function public.crm_assert_catalog() is
  'migration 専用: public.crm_% の全表の RLS・mfa・ポリシーの関数・権限・外部キー・トリガー・ビューと、活動の who_lead_id の列の grant を確かめ、欠けがあれば例外';

revoke all on function public.crm_assert_catalog() from public, anon, authenticated, service_role;

select public.crm_assert_catalog();


-- =============================================================================
-- ロールバック（表を消すとリード・状況の手直しは戻らない。変換で作った取引先・責任者・商談と活動の付け替えも戻らない。
--   change_log の控えは残る）
--   drop function if exists public.rpc_crm_lead_convert_as(uuid, uuid, uuid, text, boolean, text, uuid);
--   drop function if exists public.rpc_crm_lead_convert(uuid, uuid, text, boolean, text, uuid);
--   drop function if exists public._crm_lead_convert_impl(uuid, uuid, uuid, text, boolean, text, uuid);
--   drop function if exists public._actor_can_write_crm(uuid, uuid, uuid);
--   drop trigger if exists crm_activities_lead_open on public.crm_activities;
--   drop function if exists public.crm_activities_lead_open();
--   crm_assert_catalog は 20261203130323_crm_access_accounts.sql の定義で create or replace し直す
--   revoke insert (who_lead_id), update (who_lead_id) on table public.crm_activities from authenticated;
--   alter table public.crm_activities drop constraint if exists crm_activities_who_lead_fkey;
--   drop index if exists public.crm_activities_who_lead_idx;
--   drop table if exists public.crm_leads;
--   drop table if exists public.crm_lead_statuses;
--   drop function if exists public.crm_leads_sync_status();
--   drop function if exists public.crm_seed_lead_statuses(uuid, uuid);
--   rpc_crm_enable_space は 20261204125500_crm_activities.sql の定義で create or replace し直す
-- =============================================================================
