-- =============================================================================
-- CRM PR2: 責任者（取引先責任者。SF の Contact）crm_contacts
--
-- 仕様: docs/spec/CRM_SPEC.md の 2-1（Contact の行）・2-2（PR2）・2-4。
--   PR1（20261203130323_crm_access_accounts.sql）の crm_attach・判定の関数 3 つ・crm_touch・crm_assert_catalog を使う。
--   読む・書く人は取引先と同じ（crm_space_access にチェックがあり、今も社内であること）。
--   責任者の削除は「編集のチェックの人」でよい（取引先・商談・リードの削除は付けられる人だけ）→ crm_attach(…, 'write')。
--   取引先との結びは (account_id, space_id) の組み合わせ外部キー。別の space の取引先は付けられない（23503）。
--
-- 節:
--   0) ロック（2 回目以降の適用で、既にある表を先に押さえる。初回は表が無いので何もしない）
--   1) crm_contacts（列・索引）
--   2) 取り付け（crm_attach）と列の grant
--   3) カタログの確認（crm_assert_catalog）
--
-- 冪等: create table / index は if not exists、取り付けと grant は付け直す。何度流しても同じ形になる。
--
-- 当て方: 新しい表だけを作る。既存の表にはトリガーを付けない。外部キーを張るとき spaces と crm_accounts を
--   短い間ロックする（share row exclusive。読むのは止めない）。
--
-- 依存: 20261203130323_crm_access_accounts.sql（crm_accounts・crm_attach・crm_assert_catalog）。
--
-- 不可逆な点: 適用そのものは既存の行を変えない。ロールバックで表を消すと責任者は戻らない（change_log の控えは残る）。
--   取引先を消すと、その取引先の責任者も一緒に消える（on delete cascade。SF の Contact と同じ親子の扱い）。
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
  foreach v_name in array array['crm_contacts'] loop
    if to_regclass('public.' || v_name) is not null then
      execute format('lock table public.%I in access exclusive mode', v_name);
    end if;
  end loop;
end $$;


-- =============================================================================
-- 節 1: 責任者（SF の Contact）
--   <共通> の列: id・space_id・org_id・sf_id・custom_fields・created_by・updated_by・created_at・updated_at
--   account_id は SF どおり空可（画面は必ず入れる）。入れるなら同じ space の取引先だけ（組み合わせ外部キー）。
--   name は生成列（SF の Name）。phone_digits は電話・携帯の数字だけ（検索用。半角空白で 2 つを区切る）。
-- =============================================================================

create table if not exists public.crm_contacts (
  id              uuid primary key default gen_random_uuid(),
  space_id        uuid not null,
  org_id          uuid not null,
  sf_id           text,
  custom_fields   jsonb not null default '{}'::jsonb,
  created_by      uuid default auth.uid() references auth.users (id) on delete set null,
  updated_by      uuid references auth.users (id) on delete set null,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  account_id      uuid,
  last_name       text not null check (char_length(last_name) between 1 and 80),
  first_name      text,
  name            text generated always as (last_name || coalesce(' ' || first_name, '')) stored,
  last_name_kana  text,
  first_name_kana text,
  title           text,
  department      text,
  email           text,
  phone           text,
  mobile_phone    text,
  phone_digits    text generated always as
    (regexp_replace(coalesce(phone, '') || ' ' || coalesce(mobile_phone, ''), '[^0-9 ]', '', 'g')) stored,
  lead_source     text,
  description     text not null default '' check (char_length(description) <= 32000),
  owner_id        uuid references auth.users (id) on delete set null,
  constraint crm_contacts_space_fkey foreign key (space_id, org_id)
    references public.spaces (id, org_id) on delete cascade,
  constraint crm_contacts_id_space_key unique (id, space_id),
  -- 取引先は同じ space の中だけ。別の space の取引先を付けると 23503。取引先を消したら責任者も消える
  constraint crm_contacts_account_fkey foreign key (account_id, space_id)
    references public.crm_accounts (id, space_id) on delete cascade
);

create index if not exists crm_contacts_space_updated_idx on public.crm_contacts (space_id, updated_at desc);
-- 取引先を消したときの cascade と、取引先の Inspector の「責任者」で探すため
create index if not exists crm_contacts_account_idx on public.crm_contacts (account_id) where account_id is not null;
create unique index if not exists crm_contacts_space_sf_id_key on public.crm_contacts (space_id, sf_id) where sf_id is not null;

comment on table public.crm_contacts is
  'CRM の責任者（SF の Contact）。space 単位。読み書きは crm_space_access のチェックの人だけ（app_can_read_crm / app_can_write_crm）';


-- =============================================================================
-- 節 2: 取り付けと列の grant
--   削除は 'write'（編集のチェックの人が消せる）。派生列（name・phone_digits）と管理列
--   （created_* / updated_*）は insert / update の grant に入れない。
-- =============================================================================

select public.crm_attach('public.crm_contacts'::regclass, 'write');

grant select, delete on table public.crm_contacts to authenticated;
grant insert (
  id, space_id, org_id, sf_id, custom_fields,
  account_id, last_name, first_name, last_name_kana, first_name_kana,
  title, department, email, phone, mobile_phone, lead_source,
  description, owner_id
) on table public.crm_contacts to authenticated;
grant update (
  sf_id, custom_fields,
  account_id, last_name, first_name, last_name_kana, first_name_kana,
  title, department, email, phone, mobile_phone, lead_source,
  description, owner_id
) on table public.crm_contacts to authenticated;
grant select, insert, update, delete on table public.crm_contacts to service_role;

-- ロールバック（節 1・2）: drop table if exists public.crm_contacts;（ポリシー・トリガー・権限も消える）


-- =============================================================================
-- 節 3: カタログの確認（public.crm_% の全表。1 つでも欠ければ migration ごと止める）
-- =============================================================================

select public.crm_assert_catalog();


-- =============================================================================
-- ロールバック（表を消すと責任者の行は戻らない）
--   drop table if exists public.crm_contacts;
-- =============================================================================
