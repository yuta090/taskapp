-- =============================================================================
-- CRM PR1: チェックの表（crm_space_access）・判定の関数 3 つ・取り付けの関数・取引先（crm_accounts）
--
-- 仕様: docs/spec/CRM_SPEC.md の 1-1・1-2・2-2（PR1）・2-3・2-4。
--   CRM の表は space 単位。行を読める・書けるかは space のメンバーかどうかでは決めず、crm_space_access に
--   行があるか（can_write が真なら書ける）と、今も社内か（app_is_space_internal）の二重で決める。
--   付けられる人は、組織の owner / admin と、社内でその space の admin。付ける権限と読み書きの権限は別物。
--
-- 節:
--   0) ロック（2 回目以降の適用で、既にある CRM の表を先に押さえる。初回は表が無いので何もしない）
--   1) チェックの表 crm_space_access と、client / vendor・組織の外の人を入れさせないトリガー
--   2) 判定の関数 app_can_read_crm / app_can_write_crm / app_can_manage_crm
--   3) crm_touch（updated_at / updated_by を入れ、space_id / org_id の書き換えを断る）
--   4) crm_attach（RLS・revoke・標準の 4 ポリシー・mfa のポリシー・crm_touch・change_log をまとめて付ける）
--   5) チェックの表のポリシー・grant・change_log・付け直したときの granted_by / granted_at
--   6) 取引先 crm_accounts と列の grant
--   7) rpc_crm_enable_space（CRM を使い始める。呼んだ本人に編集のチェックを付ける）
--   8) crm_assert_catalog（public.crm_% の全表を確かめる関数）と、末尾での呼び出し
--
-- 冪等: create table / index は if not exists、関数は create or replace、ポリシーは drop if exists → create、
--   トリガーは create or replace、grant は revoke all のあとに付け直す。何度流しても同じ形になる。
--
-- 当て方: 新しい表だけを作る。既存の表（spaces・space_memberships・organizations）にはトリガーを付けない。
--   外部キーを張るとき spaces を短い間ロックする（share row exclusive。読むのは止めない）。
--
-- 依存: 20260703_001_rls_helpers.sql（app_is_org_internal）・20260721215120_org_due_reminders_toggle.sql
--   （app_is_org_owner_or_admin）・20260911143112_space_role_boundary.sql（app_space_role_of_caller・
--   app_is_space_internal）・20260907142526_mfa_rls_enforcement.sql（mfa_satisfied）・
--   20260926091821_change_log.sql（change_log_attach）。spaces (id, org_id) の一意索引 spaces_id_org_unique。
--
-- 不可逆な点: 適用そのものは既存の行を変えない。ただしロールバックで表を消すと、それまでに入れた
--   チェックと取引先は戻らない（change_log の控えは残る）。
-- ロールバックは末尾の「ロールバック」節。
-- =============================================================================


-- =============================================================================
-- 節 0: ロック（既にある CRM の表だけ。トリガーを付け直す前に押さえる。待つのは 3 秒まで）
-- =============================================================================

do $$
declare
  v_name text;
begin
  set local lock_timeout = '3s';
  foreach v_name in array array['crm_space_access', 'crm_accounts'] loop
    if to_regclass('public.' || v_name) is not null then
      execute format('lock table public.%I in access exclusive mode', v_name);
    end if;
  end loop;
end $$;


-- =============================================================================
-- 節 1: チェックの表（space × 人で 1 行。行があれば読める。can_write が真なら書ける）
-- =============================================================================

create table if not exists public.crm_space_access (
  space_id   uuid not null,
  org_id     uuid not null,
  user_id    uuid not null references auth.users (id) on delete cascade,
  can_write  boolean not null default false,
  granted_by uuid default auth.uid() references auth.users (id) on delete set null,
  granted_at timestamptz not null default now(),
  primary key (space_id, user_id),
  constraint crm_space_access_space_fkey foreign key (space_id, org_id)
    references public.spaces (id, org_id) on delete cascade
);

create index if not exists crm_space_access_user_idx on public.crm_space_access (user_id);

comment on table public.crm_space_access is
  'CRM のチェックの表（space × 人）。行があれば読める・can_write が真なら書ける。付けられるのは app_can_manage_crm の人だけ。client / vendor・組織の外の人は入れられない（トリガー）';

-- 入れる人が「その組織の owner / admin / member」で、かつ「その space の役割が client / vendor でない」ときだけ通す。
--   トリガーなので service role の書き込みにも効く。RLS を通らずに memberships を読むため definer。
create or replace function public.crm_space_access_internal_only()
  returns trigger
  language plpgsql
  security definer
  set search_path = public
as $$
begin
  if not exists (
    select 1 from public.org_memberships m
     where m.org_id = new.org_id and m.user_id = new.user_id and m.role in ('owner', 'admin', 'member')
  ) then
    raise exception 'crm_space_access: user % is not an internal member of organization %', new.user_id, new.org_id
      using errcode = '42501';
  end if;

  if exists (
    select 1 from public.space_memberships s
     where s.space_id = new.space_id and s.user_id = new.user_id and s.role in ('client', 'vendor')
  ) then
    raise exception 'crm_space_access: user % has a client / vendor role in space %', new.user_id, new.space_id
      using errcode = '42501';
  end if;

  return new;
end;
$$;

comment on function public.crm_space_access_internal_only() is
  'トリガー: CRM のチェックの表に client / vendor・組織の外の人を入れさせない（service role にも効く）';

-- トリガー専用。直接は実行させない（トリガーとしての実行には実行権は要らない）
revoke all on function public.crm_space_access_internal_only() from public, anon, authenticated, service_role;

create or replace trigger crm_space_access_internal_only
  before insert or update of user_id, space_id, org_id on public.crm_space_access
  for each row
  execute function public.crm_space_access_internal_only();

-- ロールバック（節 1。節 5〜7 を戻したあと）:
--   drop trigger if exists crm_space_access_internal_only on public.crm_space_access;
--   drop function if exists public.crm_space_access_internal_only();
--   drop table if exists public.crm_space_access;


-- =============================================================================
-- 節 2: 判定の関数（SQL・stable・definer・search_path = public）
--   definer で crm_space_access を RLS を通らずに読む。crm_space_access のポリシーがこれらを呼んでも、
--   ポリシーが互いを読み合う形（infinite recursion detected in policy）にならない。
--   CRM の表のポリシーに書いてよいのはこの 3 つだけ（節 8 の確認で縛る）。
-- =============================================================================

-- 読める: チェックの行がある ＋ 今も社内（space の役割が client / vendor でない）
create or replace function public.app_can_read_crm(p_space uuid, p_org uuid)
  returns boolean
  language sql
  stable
  security definer
  set search_path = public
as $$
  select exists (
           select 1 from public.crm_space_access a
            where a.space_id = p_space and a.org_id = p_org and a.user_id = auth.uid()
         )
     and public.app_is_space_internal(p_space, p_org);
$$;

-- 書ける: 上に加えて can_write
create or replace function public.app_can_write_crm(p_space uuid, p_org uuid)
  returns boolean
  language sql
  stable
  security definer
  set search_path = public
as $$
  select exists (
           select 1 from public.crm_space_access a
            where a.space_id = p_space and a.org_id = p_org and a.user_id = auth.uid() and a.can_write
         )
     and public.app_is_space_internal(p_space, p_org);
$$;

-- チェックを付けられる: space がその組織のもの ＋（組織の owner / admin、または社内でその space の admin）
--   付けられることは読み書きの権限を含まない（自分にもチェックが要る）
create or replace function public.app_can_manage_crm(p_space uuid, p_org uuid)
  returns boolean
  language sql
  stable
  security definer
  set search_path = public
as $$
  select exists (select 1 from public.spaces s where s.id = p_space and s.org_id = p_org)
     and ( public.app_is_org_owner_or_admin(p_org)
           or ( public.app_is_org_internal(p_org)
                -- 役割が無いと NULL が返る。NULL のまま返すと呼び手の `not ...` が素通りするので、必ず真偽にする
                and coalesce(public.app_space_role_of_caller(p_space) = 'admin', false) ) );
$$;

comment on function public.app_can_read_crm(uuid, uuid) is
  'RLS補助（CRM）: その space の CRM を読めるか（crm_space_access に行がある ＋ app_is_space_internal）';
comment on function public.app_can_write_crm(uuid, uuid) is
  'RLS補助（CRM）: その space の CRM に書けるか（crm_space_access の can_write ＋ app_is_space_internal）';
comment on function public.app_can_manage_crm(uuid, uuid) is
  'RLS補助（CRM）: その space の CRM のチェックを付けられるか（組織の owner / admin、または社内でその space の admin）。読み書きの権限は含まない';

revoke all on function public.app_can_read_crm(uuid, uuid) from public, anon, authenticated;
revoke all on function public.app_can_write_crm(uuid, uuid) from public, anon, authenticated;
revoke all on function public.app_can_manage_crm(uuid, uuid) from public, anon, authenticated;
grant execute on function public.app_can_read_crm(uuid, uuid) to authenticated, service_role;
grant execute on function public.app_can_write_crm(uuid, uuid) to authenticated, service_role;
grant execute on function public.app_can_manage_crm(uuid, uuid) to authenticated, service_role;

-- ロールバック（節 2。節 5〜7 のポリシーと RPC を外したあと）:
--   drop function if exists public.app_can_manage_crm(uuid, uuid);
--   drop function if exists public.app_can_write_crm(uuid, uuid);
--   drop function if exists public.app_can_read_crm(uuid, uuid);


-- =============================================================================
-- 節 3: crm_touch（CRM のデータの表の before update）
--   updated_at を今にし、updated_by に更新した人を入れる。優先順位は (1) auth.uid() (2) サーバーが付ける
--   x-agentpm-actor-id ヘッダー (3) 同じ更新で updated_by を明示した値 (4) 空（前の人のままにしない）。
--   ログイン中の利用者は (1) で決まるので、ヘッダーを偽っても本人になる。
--   space_id / org_id の書き換えは断る（space を移すときは書き出しと取り込みで行う）。
-- =============================================================================

create or replace function public.crm_touch()
  returns trigger
  language plpgsql
  set search_path = pg_catalog, public
as $$
declare
  v_actor uuid;
  v_setting text;
  v_headers jsonb;
begin
  if new.space_id is distinct from old.space_id or new.org_id is distinct from old.org_id then
    raise exception '%: space_id / org_id cannot be changed', tg_table_name
      using errcode = '42501';
  end if;

  -- 書いた人: (1) auth.uid() (2) request.headers の x-agentpm-actor-id（service role のサーバー書き込み。
  --   change_log_capture と同じ出どころ。uuid として正しいときだけ） (3) 同じ更新で列を明示したときの値 (4) 空
  v_actor := auth.uid();
  if v_actor is null then
    v_setting := nullif(current_setting('request.headers', true), '');
    if v_setting is not null and pg_input_is_valid(v_setting, 'jsonb') then
      v_headers := v_setting::jsonb;
      if jsonb_typeof(v_headers) = 'object' then
        v_setting := v_headers ->> 'x-agentpm-actor-id';
        if v_setting is not null and pg_input_is_valid(v_setting, 'uuid') then v_actor := v_setting::uuid; end if;
      end if;
    end if;
  end if;

  new.updated_at := now();
  new.updated_by := coalesce(
    v_actor,
    case when new.updated_by is distinct from old.updated_by then new.updated_by end
  );
  return new;
end;
$$;

comment on function public.crm_touch() is
  'トリガー（CRM のデータの表・before update）: updated_at / updated_by を入れ、space_id / org_id の書き換えを断る';

revoke all on function public.crm_touch() from public, anon, authenticated, service_role;

-- ロールバック（節 3。crm_touch のトリガーを外したあと）: drop function if exists public.crm_touch();


-- =============================================================================
-- 節 4: crm_attach（CRM のデータの表に、RLS・権限・ポリシー・トリガー・控えをまとめて付ける）
--   p_delete: 'write'  … 編集のチェックの人が消せる（責任者・活動・商談の責任者の役割）
--             'manage' … 付けられる人で、かつ編集のチェックの人だけが消せる（取引先・商談・リード）
--   列の grant は表ごとに migration に書く（ここでは revoke all だけ）。
--   change_log_attach と同じ形: invoker・migration（postgres）からだけ呼ぶ。実行権は誰にも付けない。
-- =============================================================================

create or replace function public.crm_attach(p_table regclass, p_delete text)
  returns void
  language plpgsql
  set search_path = pg_catalog, public
as $$
declare
  v_name text;
  v_delete_using text;
begin
  select c.relname into v_name
    from pg_class c
   where c.oid = p_table and c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p');

  if v_name is null or v_name not like 'crm\_%' then
    raise exception 'crm_attach: % is not a public crm_ table', p_table using errcode = '22023';
  end if;

  if exists (
    select 1 from unnest(array['space_id', 'org_id', 'updated_at', 'updated_by']) as c(col)
     where not exists (select 1 from pg_attribute a
                        where a.attrelid = p_table and a.attname = c.col and a.attnum > 0 and not a.attisdropped)
  ) then
    raise exception 'crm_attach: % must have space_id, org_id, updated_at and updated_by', p_table using errcode = '22023';
  end if;

  if p_delete = 'write' then
    v_delete_using := 'public.app_can_write_crm(space_id, org_id)';
  elsif p_delete = 'manage' then
    v_delete_using := 'public.app_can_write_crm(space_id, org_id) and public.app_can_manage_crm(space_id, org_id)';
  else
    raise exception 'crm_attach: p_delete must be write or manage (got %)', p_delete using errcode = '22023';
  end if;

  execute format('alter table %s enable row level security', p_table);
  execute format('revoke all on table %s from public, anon, authenticated', p_table);

  execute format('drop policy if exists %I on %s', v_name || '_select', p_table);
  execute format('create policy %I on %s for select to authenticated using (public.app_can_read_crm(space_id, org_id))',
                 v_name || '_select', p_table);

  execute format('drop policy if exists %I on %s', v_name || '_insert', p_table);
  execute format('create policy %I on %s for insert to authenticated with check (public.app_can_write_crm(space_id, org_id))',
                 v_name || '_insert', p_table);

  execute format('drop policy if exists %I on %s', v_name || '_update', p_table);
  execute format('create policy %I on %s for update to authenticated using (public.app_can_write_crm(space_id, org_id)) with check (public.app_can_write_crm(space_id, org_id))',
                 v_name || '_update', p_table);

  execute format('drop policy if exists %I on %s', v_name || '_delete', p_table);
  execute format('create policy %I on %s for delete to authenticated using (%s)',
                 v_name || '_delete', p_table, v_delete_using);

  execute format('drop policy if exists mfa_required_when_enrolled on %s', p_table);
  execute format('create policy mfa_required_when_enrolled on %s as restrictive for all to authenticated using ((select public.mfa_satisfied())) with check ((select public.mfa_satisfied()))',
                 p_table);

  execute format('create or replace trigger crm_touch before update on %s for each row execute function public.crm_touch()',
                 p_table);

  perform public.change_log_attach(p_table);
end;
$$;

comment on function public.crm_attach(regclass, text) is
  'migration 専用: CRM のデータの表に RLS・revoke all・標準の 4 ポリシー・mfa のポリシー・crm_touch・change_log を付ける。p_delete は write か manage';

revoke all on function public.crm_attach(regclass, text) from public, anon, authenticated, service_role;

-- ロールバック（節 4）: drop function if exists public.crm_attach(regclass, text);


-- =============================================================================
-- 節 5: チェックの表のポリシー・grant・change_log
--   読む: CRM を読める人（担当の候補を出すため）・付けられる人。「自分の行」だけでは見せない
--     （行が残ったまま client になった人・組織を抜けた人に、チェックの存在を見せない）
--   書く: 付けられる人だけ（insert / update / delete）
--   authenticated には select / delete と、insert（space_id・org_id・user_id・can_write）・update（can_write）だけ。
--   granted_by / granted_at は既定値で入り、利用者は書けない。
-- =============================================================================

alter table public.crm_space_access enable row level security;
revoke all on table public.crm_space_access from public, anon, authenticated;

drop policy if exists crm_space_access_select on public.crm_space_access;
create policy crm_space_access_select on public.crm_space_access for select to authenticated
  using (public.app_can_read_crm(space_id, org_id)
         or public.app_can_manage_crm(space_id, org_id));

drop policy if exists crm_space_access_write on public.crm_space_access;
create policy crm_space_access_write on public.crm_space_access for all to authenticated
  using (public.app_can_manage_crm(space_id, org_id))
  with check (public.app_can_manage_crm(space_id, org_id));

drop policy if exists mfa_required_when_enrolled on public.crm_space_access;
create policy mfa_required_when_enrolled on public.crm_space_access as restrictive for all to authenticated
  using ((select public.mfa_satisfied())) with check ((select public.mfa_satisfied()));

grant select, delete on table public.crm_space_access to authenticated;
grant insert (space_id, org_id, user_id, can_write) on table public.crm_space_access to authenticated;
grant update (can_write) on table public.crm_space_access to authenticated;
grant select, insert, update, delete on table public.crm_space_access to service_role;

select public.change_log_attach('public.crm_space_access'::regclass);

-- can_write を変えたら、付けた人と日時を入れ直す（付けた人の優先順位は crm_touch の updated_by と同じ）
create or replace function public.crm_space_access_regrant()
  returns trigger
  language plpgsql
  set search_path = pg_catalog, public
as $$
declare
  v_actor uuid;
  v_setting text;
  v_headers jsonb;
begin
  if new.can_write is not distinct from old.can_write then
    return new;
  end if;

  -- 書いた人: (1) auth.uid() (2) request.headers の x-agentpm-actor-id（service role のサーバー書き込み。
  --   change_log_capture と同じ出どころ。uuid として正しいときだけ） (3) 同じ更新で列を明示したときの値 (4) 空
  v_actor := auth.uid();
  if v_actor is null then
    v_setting := nullif(current_setting('request.headers', true), '');
    if v_setting is not null and pg_input_is_valid(v_setting, 'jsonb') then
      v_headers := v_setting::jsonb;
      if jsonb_typeof(v_headers) = 'object' then
        v_setting := v_headers ->> 'x-agentpm-actor-id';
        if v_setting is not null and pg_input_is_valid(v_setting, 'uuid') then v_actor := v_setting::uuid; end if;
      end if;
    end if;
  end if;

  new.granted_by := coalesce(
    v_actor,
    case when new.granted_by is distinct from old.granted_by then new.granted_by end
  );
  new.granted_at := now();
  return new;
end;
$$;

comment on function public.crm_space_access_regrant() is
  'トリガー（crm_space_access・before update of can_write）: 値が変わったら granted_by / granted_at を入れ直す';

revoke all on function public.crm_space_access_regrant() from public, anon, authenticated, service_role;

create or replace trigger crm_space_access_regrant
  before update of can_write on public.crm_space_access
  for each row
  execute function public.crm_space_access_regrant();

-- ロールバック（節 5）: 節 1 の drop table でポリシー・トリガー・権限も消える


-- =============================================================================
-- 節 6: 取引先（SF の Account）
--   <共通> の列: id・space_id・org_id・sf_id・custom_fields・created_by・updated_by・created_at・updated_at
--   親の取引先は同じ space の中だけ（(parent_id, space_id) の組み合わせ外部キー）。
-- =============================================================================

create table if not exists public.crm_accounts (
  id                  uuid primary key default gen_random_uuid(),
  space_id            uuid not null,
  org_id              uuid not null,
  sf_id               text,
  custom_fields       jsonb not null default '{}'::jsonb,
  created_by          uuid default auth.uid() references auth.users (id) on delete set null,
  updated_by          uuid references auth.users (id) on delete set null,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  name                text not null check (char_length(name) between 1 and 255),
  name_kana           text,
  type                text,
  industry            text,
  rating              text,
  phone               text,
  phone_digits        text generated always as (regexp_replace(coalesce(phone, ''), '\D', '', 'g')) stored,
  website             text,
  account_number      text,
  account_source      text,
  corporate_number    text check (corporate_number ~ '^[0-9]{13}$'),  -- 法人番号。SF 形式では CorporateNumber__c
  annual_revenue      numeric(18, 0),
  number_of_employees int,
  parent_id           uuid,
  billing_postal_code text,
  billing_state       text,
  billing_city        text,
  billing_street      text,
  billing_country     text,
  description         text not null default '' check (char_length(description) <= 32000),
  owner_id            uuid references auth.users (id) on delete set null,
  archived_at         timestamptz,
  constraint crm_accounts_space_fkey foreign key (space_id, org_id)
    references public.spaces (id, org_id) on delete cascade,
  constraint crm_accounts_id_space_key unique (id, space_id),
  constraint crm_accounts_parent_not_self check (parent_id <> id),
  constraint crm_accounts_parent_fkey foreign key (parent_id, space_id)
    references public.crm_accounts (id, space_id) on delete set null (parent_id)
);

create index if not exists crm_accounts_space_updated_idx on public.crm_accounts (space_id, updated_at desc);
create unique index if not exists crm_accounts_space_sf_id_key on public.crm_accounts (space_id, sf_id) where sf_id is not null;
-- 親を消したときの set null で子を探すため
create index if not exists crm_accounts_parent_idx on public.crm_accounts (parent_id) where parent_id is not null;

comment on table public.crm_accounts is
  'CRM の取引先（SF の Account）。space 単位。読み書きは crm_space_access のチェックの人だけ（app_can_read_crm / app_can_write_crm）';

select public.crm_attach('public.crm_accounts'::regclass, 'manage');

grant select, delete on table public.crm_accounts to authenticated;
grant insert (
  id, space_id, org_id, sf_id, custom_fields,
  name, name_kana, type, industry, rating, phone, website, account_number, account_source, corporate_number,
  annual_revenue, number_of_employees, parent_id,
  billing_postal_code, billing_state, billing_city, billing_street, billing_country,
  description, owner_id, archived_at
) on table public.crm_accounts to authenticated;
grant update (
  sf_id, custom_fields,
  name, name_kana, type, industry, rating, phone, website, account_number, account_source, corporate_number,
  annual_revenue, number_of_employees, parent_id,
  billing_postal_code, billing_state, billing_city, billing_street, billing_country,
  description, owner_id, archived_at
) on table public.crm_accounts to authenticated;
grant select, insert, update, delete on table public.crm_accounts to service_role;

-- ロールバック（節 6）: drop table if exists public.crm_accounts;（ポリシー・トリガー・権限も消える）


-- =============================================================================
-- 節 7: rpc_crm_enable_space（CRM を使い始める）
--   付けられる人（app_can_manage_crm）で、二要素認証を満たしている人だけ。呼んだ本人に編集のチェックを付ける。
--   2 回呼んでも同じ結果（主キーの on conflict。同時に呼んでも行は 1 つ）。見るだけのチェックだったら編集に上げる。
--   選択肢の初期値（フェーズ・リード状況・ToDo の状況）は、その表を作る PR（PR3・PR4・PR5）でここに足す。
--   space の有無と権限の無さは同じ 42501 で返す（ほかの組織の space の有無を漏らさない）。
-- =============================================================================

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
end;
$$;

comment on function public.rpc_crm_enable_space(uuid) is
  'CRM を使い始める（付けられる人・二要素認証済み）。呼んだ本人に編集のチェックを付ける。冪等';

revoke all on function public.rpc_crm_enable_space(uuid) from public, anon, authenticated, service_role;
grant execute on function public.rpc_crm_enable_space(uuid) to authenticated;

-- ロールバック（節 7）: drop function if exists public.rpc_crm_enable_space(uuid);


-- =============================================================================
-- 節 8: crm_assert_catalog（public.crm_% の全表を確かめる。1 つでも欠ければ止める）
--   CRM の表を足す migration は、末尾で `select public.crm_assert_catalog();` を呼ぶ
--   （src/__tests__/lib/crm/migrations-catalog.test.ts が CI で確かめる）。
--   確かめること:
--     RLS が有効／mfa_required_when_enrolled の RESTRICTIVE ポリシー（for all・using と with check に mfa_satisfied()）がある／
--     PERMISSIVE ポリシーが 3 関数のどれかを呼び、それ以外の public の関数を呼ばない／anon と PUBLIC に表・列の権限が無い／
--     (space_id, org_id) → spaces (id, org_id) の外部キーがある／change_log_capture のトリガーがある／
--     crm_touch のトリガーがある（crm_space_access を除く）／authenticated に表単位の insert / update が無い／
--     この表を読むビュー・マテビューが無い。
--   invoker・migration（postgres）からだけ呼ぶ。実行権は誰にも付けない。
-- =============================================================================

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
  )
  select string_agg(v, ', ' order by v) into v_bad from bad;

  if v_bad is not null then
    raise exception 'crm catalog check: %', v_bad;
  end if;
end;
$$;

comment on function public.crm_assert_catalog() is
  'migration 専用: public.crm_% の全表の RLS・mfa・ポリシーの関数・権限・外部キー・トリガー・ビューを確かめ、欠けがあれば例外';

revoke all on function public.crm_assert_catalog() from public, anon, authenticated, service_role;

select public.crm_assert_catalog();

-- ロールバック（節 8）: drop function if exists public.crm_assert_catalog();


-- =============================================================================
-- ロールバック（この順に流す。表を消すとチェックと取引先の行は戻らない）
--   drop function if exists public.rpc_crm_enable_space(uuid);
--   drop table if exists public.crm_accounts;
--   drop table if exists public.crm_space_access;
--   drop function if exists public.crm_assert_catalog();
--   drop function if exists public.crm_space_access_regrant();
--   drop function if exists public.crm_attach(regclass, text);
--   drop function if exists public.crm_touch();
--   drop function if exists public.crm_space_access_internal_only();
--   drop function if exists public.app_can_manage_crm(uuid, uuid);
--   drop function if exists public.app_can_write_crm(uuid, uuid);
--   drop function if exists public.app_can_read_crm(uuid, uuid);
-- =============================================================================
