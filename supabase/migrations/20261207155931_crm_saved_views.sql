-- =============================================================================
-- CRM PR17 その 3: 保存する見方 crm_saved_views（一覧の絞り込み・並べ方に名前を付けて残す）
--
-- 仕様: .claude/handoffs/crm/crm-design.md（PR17）。
--   一覧（取引先・取引先責任者・リード・商談・ToDo）の URL のクエリ（担当・並べ方・状況など）を、
--   名前を付けて自分用に残す。見方は本人だけのもの（ほかの人には見せない・書かせない）。
--   読めるのも書けるのも「その space の CRM を読める人」（app_can_read_crm）の、自分の行だけ。
--   見るだけのチェックの人も、自分の見方は作れる（データは書き換えないため）。
--   1 人・1 space・1 種類につき 30 件まで。名前は同じ人・space・種類の中で重ねない（大文字小文字は区別しない）。
--   filters は「URL のクエリのキー → 値」の文字列だけの object。キーは英小文字と _ で 20 文字まで・10 個まで・
--   値は 200 文字まで。どのキーを使うかは画面が決める（DB は形だけ見る）。
--
-- 節:
--   0) ロック（2 回目以降の適用で既にある表だけ）
--   1) filters の形の検査の関数 crm_saved_view_filters_valid
--   2) crm_saved_views（列・制約・索引）
--   3) RLS・ポリシー・トリガー（crm_touch・件数の上限）・change_log・grant
--   4) カタログの確認（crm_assert_catalog）
--
-- crm_attach は使わない: 標準のポリシーは「space の CRM を読める・書ける人なら誰の行でも」になり、
--   本人だけの見方に合わない。RLS・mfa・crm_touch・change_log はここで同じ形に付ける。
--
-- 冪等: create table / index は if not exists、関数は create or replace、ポリシーは drop してから作り直す。
--
-- 当て方: 新しい表を作るだけ。既存の表の行は変えない。外部キーを張るとき spaces と auth.users を短い間ロックする。
--
-- 依存: 20261203130323_crm_access_accounts.sql（app_can_read_crm・crm_touch・crm_assert_catalog）・
--   change_log_attach（全変更の記録）。
--
-- 不可逆な点: なし（表を消すと保存した見方は戻らない。change_log の控えは残る）。
-- ロールバックは末尾の「ロールバック」節。
-- =============================================================================


-- =============================================================================
-- 節 0: ロック（既にある表だけ。待つのは 3 秒まで）
-- =============================================================================

do $$
begin
  set local lock_timeout = '3s';
  if to_regclass('public.crm_saved_views') is not null then
    execute 'lock table public.crm_saved_views in access exclusive mode';
  end if;
end $$;


-- =============================================================================
-- 節 1: filters の形の検査
--   文字列だけの object。キーは ^[a-z][a-z_]{0,19}$・10 個まで・値は 200 文字まで。
--   表の check 制約から呼ぶ道具。check 制約は書いた人の権限で関数を呼ぶので、authenticated に実行権を付ける
--   （形を見るだけで、表も何も読まない）。
-- =============================================================================

create or replace function public.crm_saved_view_filters_valid(p_filters jsonb)
  returns boolean
  language sql
  immutable
  set search_path = pg_catalog, public
as $$
  select case
    when p_filters is null or jsonb_typeof(p_filters) <> 'object' then false
    else
      (select count(*) from jsonb_object_keys(p_filters)) <= 10
      and not exists (
        select 1 from jsonb_each(p_filters) e
         where e.key !~ '^[a-z][a-z_]{0,19}$'
            or jsonb_typeof(e.value) <> 'string'
            or char_length(e.value #>> '{}') > 200
      )
  end
$$;

comment on function public.crm_saved_view_filters_valid(jsonb) is
  '道具（check 制約）: 保存する見方の filters が「文字列だけの object・キー 10 個まで・値 200 文字まで」か';

revoke all on function public.crm_saved_view_filters_valid(jsonb) from public, anon, authenticated, service_role;
grant execute on function public.crm_saved_view_filters_valid(jsonb) to authenticated;


-- =============================================================================
-- 節 2: crm_saved_views
--   user_id は入れた人（auth.uid()）。画面からは書けない（列の grant に入れない）。人が消えたら見方も消す。
--   unique (space_id, user_id, sobject, lower(name))。
-- =============================================================================

create table if not exists public.crm_saved_views (
  id          uuid primary key default gen_random_uuid(),
  space_id    uuid not null,
  org_id      uuid not null,
  user_id     uuid not null default auth.uid() references auth.users (id) on delete cascade,
  updated_by  uuid references auth.users (id) on delete set null,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  sobject     text not null,
  name        text not null,
  filters     jsonb not null default '{}'::jsonb,
  constraint crm_saved_views_space_fkey foreign key (space_id, org_id)
    references public.spaces (id, org_id) on delete cascade,
  constraint crm_saved_views_sobject_check
    check (sobject in ('Account', 'Contact', 'Opportunity', 'Lead', 'Task')),
  constraint crm_saved_views_name_check
    check (name = btrim(name, E' \t\r\n　') and char_length(name) between 1 and 40),
  constraint crm_saved_views_filters_check
    check (public.crm_saved_view_filters_valid(filters))
);

create unique index if not exists crm_saved_views_user_name_key
  on public.crm_saved_views (space_id, user_id, sobject, lower(name));

comment on table public.crm_saved_views is
  'CRM の一覧の保存する見方（本人だけ）。filters は URL のクエリ。読み書きは自分の行で、その space の CRM を読める人だけ';


-- =============================================================================
-- 節 3: RLS・ポリシー・トリガー・change_log・grant
--   ポリシーは 4 つとも「自分の行」かつ app_can_read_crm。チェックを外された人・相手先になった人は、
--   行が残っても読めず書けない。
--   件数の上限は before insert のトリガー（同じ人・space・種類を advisory lock でそろえてから数える）。
-- =============================================================================

alter table public.crm_saved_views enable row level security;
revoke all on table public.crm_saved_views from public, anon, authenticated, service_role;

drop policy if exists crm_saved_views_select on public.crm_saved_views;
create policy crm_saved_views_select on public.crm_saved_views for select to authenticated
  using (user_id = (select auth.uid()) and public.app_can_read_crm(space_id, org_id));

drop policy if exists crm_saved_views_insert on public.crm_saved_views;
create policy crm_saved_views_insert on public.crm_saved_views for insert to authenticated
  with check (user_id = (select auth.uid()) and public.app_can_read_crm(space_id, org_id));

drop policy if exists crm_saved_views_update on public.crm_saved_views;
create policy crm_saved_views_update on public.crm_saved_views for update to authenticated
  using (user_id = (select auth.uid()) and public.app_can_read_crm(space_id, org_id))
  with check (user_id = (select auth.uid()) and public.app_can_read_crm(space_id, org_id));

drop policy if exists crm_saved_views_delete on public.crm_saved_views;
create policy crm_saved_views_delete on public.crm_saved_views for delete to authenticated
  using (user_id = (select auth.uid()) and public.app_can_read_crm(space_id, org_id));

drop policy if exists mfa_required_when_enrolled on public.crm_saved_views;
create policy mfa_required_when_enrolled on public.crm_saved_views as restrictive for all to authenticated
  using ((select public.mfa_satisfied())) with check ((select public.mfa_satisfied()));

create or replace trigger crm_touch before update on public.crm_saved_views
  for each row execute function public.crm_touch();

-- 件数の上限（1 人・1 space・1 種類で 30 件）。definer で数える（RLS で見えない自分の行も数に入れる）
create or replace function public.crm_saved_views_limit()
  returns trigger
  language plpgsql
  security definer
  set search_path = pg_catalog, public
as $$
begin
  perform pg_advisory_xact_lock(hashtextextended(
    'crm_saved_views:' || new.space_id::text || ':' || coalesce(new.user_id::text, '') || ':' || new.sobject, 0));
  if (select count(*) from public.crm_saved_views v
       where v.space_id = new.space_id and v.user_id = new.user_id and v.sobject = new.sobject) >= 30 then
    raise exception 'crm_saved_views: at most 30 views per user, space and object'
      using errcode = '54000';
  end if;
  return new;
end;
$$;

comment on function public.crm_saved_views_limit() is
  'トリガー（crm_saved_views・before insert）: 1 人・1 space・1 種類で 30 件まで（54000）';

revoke all on function public.crm_saved_views_limit() from public, anon, authenticated, service_role;

create or replace trigger crm_saved_views_limit before insert on public.crm_saved_views
  for each row execute function public.crm_saved_views_limit();

-- change_log は付ける（crm_assert_catalog が crm_ の表すべてに求める）。読めるのは運営（service_role）だけで、
--   運営は取引先・取引先責任者の行そのものも記録から読める。「本人だけ」は同じ組織のほかの利用者に見せないという意味
select public.change_log_attach('public.crm_saved_views'::regclass);

grant select, delete on table public.crm_saved_views to authenticated;
grant insert (space_id, org_id, sobject, name, filters) on table public.crm_saved_views to authenticated;
grant update (name, filters) on table public.crm_saved_views to authenticated;

-- ロールバック（節 2・3）: drop table if exists public.crm_saved_views;（ポリシー・トリガー・権限も消える）
--   drop function if exists public.crm_saved_views_limit();


-- =============================================================================
-- 節 4: カタログの確認
-- =============================================================================

select public.crm_assert_catalog();


-- =============================================================================
-- ロールバック（この順に流す）
--   drop table if exists public.crm_saved_views;
--   drop function if exists public.crm_saved_views_limit();
--   drop function if exists public.crm_saved_view_filters_valid(jsonb);
-- =============================================================================
