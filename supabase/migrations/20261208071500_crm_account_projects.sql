-- =============================================================================
-- CRM PR19: 取引先と納品プロジェクトの対応 crm_account_projects
--
-- 仕様: docs/spec/CRM_SPEC.md の 2-1（営業の space から納品のプロジェクトへのつながり）・PR19 の行。
--   営業の space（CRM を有効にした space）の取引先を、同じ組織の別の space（納品のプロジェクト）に結ぶ。
--   PR1（20261203130323_crm_access_accounts.sql）の crm_attach・判定の関数 3 つ・crm_touch・crm_assert_catalog を使う。
--   読む・書く人は取引先と同じ（crm_space_access にチェックがあり、今も社内であること）。ポリシーは crm_attach の標準のまま。
--   外すこと（削除）は「編集のチェックの人」でよい（crm_attach(…, 'write')）。結び直しは消して作る（update の権限は付けない）。
--   結ぶ先のプロジェクトは、結ぶ人が社内メンバーであること（トリガー crm_account_projects_guard）。
--   営業の space・取引先・プロジェクトは組み合わせ外部キーで同じ組織・同じ space に縛る。別組織の space は付けられない（23503）。
--
-- 節:
--   0) ロック（2 回目以降の適用で、既にある表を先に押さえる。初回は表が無いので何もしない）
--   1) crm_account_projects（列・外部キー・索引）
--   2) 取り付け（crm_attach）と列の grant
--   3) 結ぶ人の確認（トリガー crm_account_projects_guard）
--   4) カタログの確認（crm_assert_catalog）
--
-- 冪等: create table / index は if not exists、取り付けと grant は付け直す。何度流しても同じ形になる。
--
-- 当て方: 新しい表だけを作る。既存の表にはトリガーを付けない。外部キーを張るとき spaces・crm_accounts を
--   短い間ロックする（share row exclusive。読むのは止めない）。
--
-- 依存: 20261203130323_crm_access_accounts.sql（crm_attach・crm_assert_catalog・crm_accounts）・
--   20260911143112_space_role_boundary.sql（app_is_space_internal）。
--
-- 不可逆な点: 適用そのものは既存の行を変えない。ロールバックで表を消すと取引先とプロジェクトの結びは戻らない（change_log の控えは残る）。
--   取引先・営業の space・プロジェクトのどれかを消すと、その結びも一緒に消える（on delete cascade）。
-- ロールバックは末尾の「ロールバック」節。
-- =============================================================================


-- =============================================================================
-- 節 0: ロック（既にある表だけ。取り付けのトリガーを付け直す前に押さえる。待つのは 3 秒まで）
-- =============================================================================

do $$
declare
  v_name text;
begin
  set local lock_timeout = '3s';
  foreach v_name in array array['crm_account_projects'] loop
    if to_regclass('public.' || v_name) is not null then
      execute format('lock table public.%I in access exclusive mode', v_name);
    end if;
  end loop;
end $$;


-- =============================================================================
-- 節 1: 取引先とプロジェクトの対応
--   space_id・org_id は営業の space（取引先のある space）。project_space_id は同じ組織の納品プロジェクト。
--   sf_id・custom_fields は持たない（SF には無い、この製品だけの結び）。
--   同じ取引先に同じプロジェクトは 1 回だけ（unique）。自分の space は結べない（check）。
-- =============================================================================

create table if not exists public.crm_account_projects (
  id                uuid primary key default gen_random_uuid(),
  space_id          uuid not null,
  org_id            uuid not null,
  account_id        uuid not null,
  project_space_id  uuid not null,
  created_by        uuid default auth.uid() references auth.users (id) on delete set null,
  updated_by        uuid references auth.users (id) on delete set null,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  constraint crm_account_projects_space_fkey foreign key (space_id, org_id)
    references public.spaces (id, org_id) on delete cascade,
  -- 取引先は同じ space の中だけ。別の space の取引先を付けると 23503。取引先を消したら結びも消える
  constraint crm_account_projects_account_fkey foreign key (account_id, space_id)
    references public.crm_accounts (id, space_id) on delete cascade,
  -- プロジェクトは同じ組織の space だけ。別の組織の space を付けると 23503。プロジェクトを消したら結びも消える
  constraint crm_account_projects_project_fkey foreign key (project_space_id, org_id)
    references public.spaces (id, org_id) on delete cascade,
  constraint crm_account_projects_unique unique (account_id, project_space_id),
  constraint crm_account_projects_not_self check (project_space_id <> space_id)
);

-- プロジェクト側から取引先を探すため（LeftNav は組織単位で読む）と、プロジェクトを消したときの cascade
create index if not exists crm_account_projects_org_project_idx
  on public.crm_account_projects (org_id, project_space_id);
create index if not exists crm_account_projects_project_idx
  on public.crm_account_projects (project_space_id);

comment on table public.crm_account_projects is
  'CRM の取引先と納品プロジェクトの対応。営業の space（space_id）の取引先を、同じ組織の別の space（project_space_id）に結ぶ。読み書きは crm_space_access のチェックの人だけ（app_can_read_crm / app_can_write_crm）。結ぶ先は結ぶ人が社内メンバーであること';


-- =============================================================================
-- 節 2: 取り付けと列の grant
--   削除は 'write'（編集のチェックの人が外せる）。管理列（created_* / updated_*）は insert の grant に入れない。
--   結び直しは消して作るので、update は列も付けない。
-- =============================================================================

select public.crm_attach('public.crm_account_projects'::regclass, 'write');

grant select, delete on table public.crm_account_projects to authenticated;
grant insert (
  id, space_id, org_id, account_id, project_space_id
) on table public.crm_account_projects to authenticated;
grant select, insert, update, delete on table public.crm_account_projects to service_role;

-- ロールバック（節 1・2）: drop table if exists public.crm_account_projects;（ポリシー・トリガー・権限も消える）


-- =============================================================================
-- 節 3: 結ぶ人の確認（before insert）
--   ログイン中の利用者は、結ぶ先のプロジェクトに所属していて（app_is_space_member。space_memberships の行がある）、
--   かつ社内メンバーであること（app_is_space_internal）。app_is_space_internal だけだと、所属行の無い組織メンバーも
--   editor 扱いで通ってしまうため、所属も確かめる。どちらかを満たさないプロジェクトへは結べない（42501）。
--   auth.uid() が空（service role・migration）は通す。
--   invoker: 2 つとも authenticated に実行権がある（20260911143112_space_role_boundary.sql・20260912063951_definer_anon_execute.sql）。
--   この関数自体は誰にも実行権を付けない（crm_touch と同じ。トリガーとして呼ばれるだけ）。
-- =============================================================================

create or replace function public.crm_account_projects_guard()
  returns trigger
  language plpgsql
  security invoker
  set search_path = public
as $$
begin
  if auth.uid() is not null
     and not (
       coalesce(public.app_is_space_member(new.project_space_id), false)
       and coalesce(public.app_is_space_internal(new.project_space_id, new.org_id), false)
     ) then
    raise exception 'crm_account_projects: the project space is not one you belong to as an internal member'
      using errcode = '42501';
  end if;
  return new;
end;
$$;

comment on function public.crm_account_projects_guard() is
  'トリガー（crm_account_projects・before insert）: ログイン中の利用者が、結ぶ先のプロジェクトに所属している（app_is_space_member）社内メンバー（app_is_space_internal）でなければ 42501 で断る（auth.uid() が空の service role・migration は通す）';

revoke all on function public.crm_account_projects_guard() from public, anon, authenticated, service_role;

create or replace trigger crm_account_projects_guard
  before insert on public.crm_account_projects
  for each row execute function public.crm_account_projects_guard();

-- ロールバック（節 3）: drop trigger if exists crm_account_projects_guard on public.crm_account_projects;
--   drop function if exists public.crm_account_projects_guard();


-- =============================================================================
-- 節 4: カタログの確認（public.crm_% の全表。1 つでも欠ければ migration ごと止める）
-- =============================================================================

select public.crm_assert_catalog();


-- =============================================================================
-- ロールバック（表を消すと取引先とプロジェクトの結びは戻らない）
--   drop table if exists public.crm_account_projects;
--   drop function if exists public.crm_account_projects_guard();
-- =============================================================================
