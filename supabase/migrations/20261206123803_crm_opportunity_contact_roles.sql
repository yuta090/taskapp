-- =============================================================================
-- CRM PR7: 商談の責任者 crm_opportunity_contact_roles（SF の OpportunityContactRole）
--
-- 仕様: docs/spec/CRM_SPEC.md の 2-1（OpportunityContactRole の行）・2-2（PR7）・2-4。
--   PR1（20261203130323_crm_access_accounts.sql）の crm_attach・判定の関数 3 つ・crm_touch・crm_assert_catalog を使う。
--   読む・書く人は取引先と同じ（crm_space_access にチェックがあり、今も社内であること）。
--   外すこと（削除）は「編集のチェックの人」でよい（商談・取引先・リードの削除は付けられる人だけ）→ crm_attach(…, 'write')。
--   商談・責任者との結びは (列, space_id) の組み合わせ外部キー。別の space の商談・責任者は付けられない（23503）。
--   主（is_primary）は 1 つの商談に 1 件まで（部分一意索引）。付け替えは「先に今の主を false → 新しい行を true」の順。
--   role は SF の API 値（Decision Maker など）を保存する。check 制約は付けない（SF の取り込みで別の値が来うるため）。
--
-- 節:
--   0) ロック（2 回目以降の適用で、既にある表を先に押さえる。初回は表が無いので何もしない）
--   1) crm_opportunity_contact_roles（列・索引）
--   2) 取り付け（crm_attach）と列の grant
--   3) カタログの確認（crm_assert_catalog）
--
-- 冪等: create table / index は if not exists、取り付けと grant は付け直す。何度流しても同じ形になる。
--
-- 当て方: 新しい表だけを作る。既存の表にはトリガーを付けない。外部キーを張るとき spaces・crm_opportunities・
--   crm_contacts を短い間ロックする（share row exclusive。読むのは止めない）。
--
-- 依存: 20261203130323_crm_access_accounts.sql（crm_attach・crm_assert_catalog）・
--   20261204114954_crm_contacts.sql（crm_contacts）・20261204121500_crm_opportunities.sql（crm_opportunities）。
--
-- 不可逆な点: 適用そのものは既存の行を変えない。ロールバックで表を消すと商談の責任者の結びは戻らない（change_log の控えは残る）。
--   商談または責任者を消すと、その結びも一緒に消える（on delete cascade。SF の OpportunityContactRole と同じ子の扱い）。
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
  foreach v_name in array array['crm_opportunity_contact_roles'] loop
    if to_regclass('public.' || v_name) is not null then
      execute format('lock table public.%I in access exclusive mode', v_name);
    end if;
  end loop;
end $$;


-- =============================================================================
-- 節 1: 商談の責任者（SF の OpportunityContactRole）
--   <共通> の列: id・space_id・org_id・sf_id・custom_fields・created_by・updated_by・created_at・updated_at
--   opportunity_id・contact_id は必須で、同じ space の商談・責任者だけ（組み合わせ外部キー）。
--   同じ商談に同じ責任者は 1 回だけ（unique）。主は 1 商談に 1 件まで。
-- =============================================================================

create table if not exists public.crm_opportunity_contact_roles (
  id              uuid primary key default gen_random_uuid(),
  space_id        uuid not null,
  org_id          uuid not null,
  sf_id           text,
  custom_fields   jsonb not null default '{}'::jsonb,
  created_by      uuid default auth.uid() references auth.users (id) on delete set null,
  updated_by      uuid references auth.users (id) on delete set null,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  opportunity_id  uuid not null,
  contact_id      uuid not null,
  role            text,
  is_primary      boolean not null default false,
  constraint crm_ocr_space_fkey foreign key (space_id, org_id)
    references public.spaces (id, org_id) on delete cascade,
  constraint crm_ocr_id_space_key unique (id, space_id),
  constraint crm_ocr_unique unique (opportunity_id, contact_id),
  -- 商談・責任者は同じ space の中だけ。別の space のものを付けると 23503。どちらかを消したら結びも消える
  constraint crm_ocr_opportunity_fkey foreign key (opportunity_id, space_id)
    references public.crm_opportunities (id, space_id) on delete cascade,
  constraint crm_ocr_contact_fkey foreign key (contact_id, space_id)
    references public.crm_contacts (id, space_id) on delete cascade
);

-- 主は 1 つの商談に 1 件まで（2 件目を true にすると 23505）
create unique index if not exists crm_ocr_one_primary
  on public.crm_opportunity_contact_roles (opportunity_id) where is_primary;
-- 責任者を消したときの cascade と、責任者の Inspector から探すため（商談側は unique (opportunity_id, contact_id) が効く）
create index if not exists crm_ocr_contact_idx on public.crm_opportunity_contact_roles (contact_id);
create unique index if not exists crm_ocr_space_sf_id_key
  on public.crm_opportunity_contact_roles (space_id, sf_id) where sf_id is not null;

comment on table public.crm_opportunity_contact_roles is
  'CRM の商談の責任者（SF の OpportunityContactRole）。space 単位。読み書きは crm_space_access のチェックの人だけ（app_can_read_crm / app_can_write_crm）';


-- =============================================================================
-- 節 2: 取り付けと列の grant
--   削除は 'write'（編集のチェックの人が外せる）。管理列（created_* / updated_*）は insert / update の grant に入れない。
--   商談・責任者の付け替えはできない（外して付け直す）ので opportunity_id・contact_id は update の grant に入れない。
-- =============================================================================

select public.crm_attach('public.crm_opportunity_contact_roles'::regclass, 'write');

grant select, delete on table public.crm_opportunity_contact_roles to authenticated;
grant insert (
  id, space_id, org_id, sf_id, custom_fields,
  opportunity_id, contact_id, role, is_primary
) on table public.crm_opportunity_contact_roles to authenticated;
grant update (
  sf_id, custom_fields, role, is_primary
) on table public.crm_opportunity_contact_roles to authenticated;
grant select, insert, update, delete on table public.crm_opportunity_contact_roles to service_role;

-- ロールバック（節 1・2）: drop table if exists public.crm_opportunity_contact_roles;（ポリシー・トリガー・権限も消える）


-- =============================================================================
-- 節 3: カタログの確認（public.crm_% の全表。1 つでも欠ければ migration ごと止める）
-- =============================================================================

select public.crm_assert_catalog();


-- =============================================================================
-- ロールバック（表を消すと商談の責任者の結びは戻らない）
--   drop table if exists public.crm_opportunity_contact_roles;
-- =============================================================================
