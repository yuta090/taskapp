-- =============================================================================
-- CRM PR12: カスタム項目の定義 crm_custom_field_defs（SF の「カスタム項目」の定義）と、値の検査
--
-- 仕様: .claude/handoffs/crm/crm-design.md（PR12）。
--   各行の custom_fields（jsonb）に入れる独自の項目に、「API 名・表示名・型・選択肢・並び」を定義できるようにする。
--   定義は space・種類（Account / Contact / Opportunity / Lead / Task）ごと。1 つの space・種類で 100 個まで。
--   定義の作成・変更・削除は「付けられる人」（app_can_manage_crm）だけ。二要素認証を登録済みの人は確認済みであること。
--   画面（authenticated）は表を読むだけ（RLS は app_can_read_crm）。書くのは下の 3 つの関数だけ（definer）。
--   定義を消しても各行の custom_fields の値は消さない（定義が無いキーは「定義の無い項目」として読み取りで残る）。
--   型は作ったあと変えられない（API 名も同じ）。変えられるのは表示名・選択肢・並びだけ。
--
-- 節:
--   0) ロック（2 回目以降の適用で既にある表と、trigger を付ける 5 つの CRM の表を先に押さえる）
--   1) 選択肢の関数（crm_custom_picklist_valid / crm_custom_picklist_normalize）
--   2) crm_custom_field_defs（列・制約・索引）
--   3) 取り付け（crm_attach）と grant
--   4) 書く関数 4 つ（rpc_crm_custom_field_def_create / update / delete / reorder）
--   5) 値の検査の関数 crm_check_custom_fields・crm_merge_custom_fields の差し替え・5 つの CRM の表の trigger・MCP の更新 crm_update_record
--   6) カタログの確認（crm_assert_catalog）
--
-- 予約名（作れない API 名。大文字小文字を区別しない）: TaskApp が列に持つ __c の項目
--   （src/lib/crm/sf/schema.ts・packages/mcp-server/src/lib/crmSf.ts にある __c 全部）に、SfId__c・TaskApp_Id__c と
--   IsPostWin__c・IsDefault__c を足したもの。src/__tests__/lib/crm/customFields.test.ts が「schema.ts の __c は全部ここにある」ことを確かめる。
--
-- 冪等: create table / index は if not exists、関数は create or replace、取り付けと grant は付け直す。
--
-- 当て方: 新しい表を作り、crm_merge_custom_fields（PR11）を差し替える。差し替えは同じ引数・同じ戻りで、
--   実行権に authenticated が増える（検査が増えるだけで、今の呼び方は変わらない）。外部キーを張るとき spaces を短い間ロックする。
--   取引先・取引先責任者・商談・リード・活動に trigger を付けるので、その間（数秒）この 5 つの表への書き込みを止める
--   （share row exclusive。待つのは 3 秒まで。取れなければ migration ごと失敗するので、時間をおいて流し直す）。
--
-- 依存: 20261203130323_crm_access_accounts.sql（crm_attach・判定の関数・crm_assert_catalog）・
--   20261206160000_crm_mcp_write.sql（crm_merge_custom_fields）。
--
-- 不可逆な点: 適用そのものは既存の行を変えない。ロールバックで表を消すと定義は戻らない（change_log の控えは残る）。
--   crm_merge_custom_fields を PR11 の版に戻すと、値の検査が無くなる。
-- ロールバックは末尾の「ロールバック」節。
-- =============================================================================


-- =============================================================================
-- 節 0: ロック（既にある表だけ。待つのは 3 秒まで）
-- =============================================================================

do $$
declare
  v_name text;
begin
  set local lock_timeout = '3s';
  foreach v_name in array array['crm_custom_field_defs'] loop
    if to_regclass('public.' || v_name) is not null then
      execute format('lock table public.%I in access exclusive mode', v_name);
    end if;
  end loop;
  -- 節 5 の trigger を付ける 5 つの表。付ける間の書き込みを止める（読むだけは止めない）
  foreach v_name in array array['crm_accounts', 'crm_contacts', 'crm_opportunities', 'crm_leads', 'crm_activities'] loop
    execute format('lock table public.%I in share row exclusive mode', v_name);
  end loop;
end $$;


-- =============================================================================
-- 節 1: 選択肢の関数
--   crm_custom_picklist_valid: 保存してよい形か。選択リスト = 文字の配列で 1〜200 個・前後の空白なし・各 1〜255 文字・重複なし。
--     ほかの型は空の配列だけ。表の check 制約から呼ぶ。
--   crm_custom_picklist_normalize: 利用者が渡した選択肢を保存する形（各項目の前後の空白を除く）に直し、外れていれば 22023。
--   どちらも道具。実行権は誰にも付けない（check 制約と definer の関数の中からだけ呼ばれる）。
-- =============================================================================

create or replace function public.crm_custom_picklist_valid(p_type text, p_values jsonb)
  returns boolean
  language sql
  immutable
  set search_path = pg_catalog, public
as $$
  select case
    when p_values is null or jsonb_typeof(p_values) <> 'array' then false
    when p_type is distinct from 'picklist' then jsonb_array_length(p_values) = 0
    when jsonb_array_length(p_values) not between 1 and 200 then false
    else
      not exists (
        select 1 from jsonb_array_elements(p_values) e
         where jsonb_typeof(e) <> 'string'
            or char_length(e #>> '{}') not between 1 and 255
            or (e #>> '{}') <> btrim(e #>> '{}', E' \t\r\n　')
      )
      and (select count(distinct (e #>> '{}')) from jsonb_array_elements(p_values) e) = jsonb_array_length(p_values)
  end
$$;

comment on function public.crm_custom_picklist_valid(text, jsonb) is
  'カスタム項目の選択肢が保存してよい形か（check 制約用）。選択リスト=1〜200 個・重複なし・各 1〜255 文字、ほかの型は空の配列だけ';

revoke all on function public.crm_custom_picklist_valid(text, jsonb) from public, anon, authenticated, service_role;

create or replace function public.crm_custom_picklist_normalize(p_type text, p_values jsonb)
  returns jsonb
  language plpgsql
  immutable
  set search_path = pg_catalog, public
as $$
declare
  v_out jsonb;
begin
  if p_type is distinct from 'picklist' then
    if p_values is null or p_values = '[]'::jsonb then
      return '[]'::jsonb;
    end if;
    raise exception 'custom_field_def: 選択肢は、型が選択リストの項目にだけ付けられます' using errcode = '22023';
  end if;

  if p_values is null or jsonb_typeof(p_values) <> 'array' then
    raise exception 'custom_field_def: 選択肢は文字の配列で渡してください' using errcode = '22023';
  end if;
  if exists (select 1 from jsonb_array_elements(p_values) e where jsonb_typeof(e) <> 'string') then
    raise exception 'custom_field_def: 選択肢は文字だけです' using errcode = '22023';
  end if;

  select coalesce(jsonb_agg(to_jsonb(btrim(t.e #>> '{}', E' \t\r\n　')) order by t.ord), '[]'::jsonb)
    into v_out
    from jsonb_array_elements(p_values) with ordinality as t(e, ord);

  if not public.crm_custom_picklist_valid('picklist', v_out) then
    raise exception 'custom_field_def: 選択肢は 1〜200 個で、重複なし・各 1〜255 文字にしてください' using errcode = '22023';
  end if;
  return v_out;
end;
$$;

comment on function public.crm_custom_picklist_normalize(text, jsonb) is
  'カスタム項目の選択肢を保存する形（前後の空白を除いた文字の配列）に直す。外れていれば 22023';

revoke all on function public.crm_custom_picklist_normalize(text, jsonb) from public, anon, authenticated, service_role;

-- ロールバック（節 1）:
--   drop function if exists public.crm_custom_picklist_normalize(text, jsonb);
--   drop function if exists public.crm_custom_picklist_valid(text, jsonb);


-- =============================================================================
-- 節 2: カスタム項目の定義
--   <共通> の列のうち sf_id・custom_fields は持たない（定義そのものは SF に出さない）。
--   api_name: 英字で始まり、英数字と単独の _ だけ、最後が __c。全部で 40 文字まで（SF と同じ）。__ は最後の __c の 1 回だけ。
--   unique (space_id, sobject, lower(api_name))。1 つの space・種類で 100 個までは作る関数が数える。
-- =============================================================================

create table if not exists public.crm_custom_field_defs (
  id              uuid primary key default gen_random_uuid(),
  space_id        uuid not null,
  org_id          uuid not null,
  created_by      uuid default auth.uid() references auth.users (id) on delete set null,
  updated_by      uuid references auth.users (id) on delete set null,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  sobject         text not null,
  api_name        text not null,
  label           text not null,
  data_type       text not null,
  picklist_values jsonb not null default '[]'::jsonb,
  sort_order      integer not null default 0,
  constraint crm_cfd_space_fkey foreign key (space_id, org_id)
    references public.spaces (id, org_id) on delete cascade,
  constraint crm_cfd_sobject_check
    check (sobject in ('Account', 'Contact', 'Opportunity', 'Lead', 'Task')),
  constraint crm_cfd_api_name_check
    check (api_name ~ '^[A-Za-z]([A-Za-z0-9]|_[A-Za-z0-9])*__c$' and char_length(api_name) <= 40),
  constraint crm_cfd_api_name_reserved
    check (lower(api_name) <> all (array[
      'namekana__c', 'corporatenumber__c', 'archivedat__c', 'lastnamekana__c', 'firstnamekana__c',
      'companykana__c', 'ispostwin__c', 'isdefault__c', 'sfid__c', 'taskapp_id__c'])),
  constraint crm_cfd_label_check
    check (label = btrim(label, E' \t\r\n　') and char_length(label) between 1 and 80),
  constraint crm_cfd_data_type_check
    check (data_type in ('text', 'textarea', 'number', 'currency', 'percent', 'date', 'datetime',
                         'checkbox', 'picklist', 'email', 'phone', 'url')),
  constraint crm_cfd_picklist_check
    check (public.crm_custom_picklist_valid(data_type, picklist_values))
);

create unique index if not exists crm_cfd_space_sobject_api_key
  on public.crm_custom_field_defs (space_id, sobject, lower(api_name));

comment on table public.crm_custom_field_defs is
  'CRM のカスタム項目の定義（SF の「カスタム項目」）。space・種類ごと。読むのは app_can_read_crm、書くのは rpc_crm_custom_field_def_* だけ（付けられる人）';


-- =============================================================================
-- 節 3: 取り付けと grant
--   表への書き込みは付けない（authenticated は select だけ）。service_role も読むだけ（MCP の crm_describe・値の検査）。
--   crm_attach は insert / update / delete のポリシーも作るが、grant が無いので使えない（関数は definer で書く）。
-- =============================================================================

select public.crm_attach('public.crm_custom_field_defs'::regclass, 'manage');

revoke all on table public.crm_custom_field_defs from service_role;
grant select on table public.crm_custom_field_defs to authenticated;
grant select on table public.crm_custom_field_defs to service_role;

-- ロールバック（節 2・3）: drop table if exists public.crm_custom_field_defs;（ポリシー・トリガー・権限も消える）


-- =============================================================================
-- 節 4: 書く関数 4 つ（definer）
--   共通: 未ログインは 42501 → 付けられる人でなければ 42501（行が無い・別の space も同じ 42501。存在を教えない）→
--   二要素認証が未確認なら 42501。そのあとで中身を確かめ、外れていれば 22023（メッセージは custom_field_def: で始まる）。
--   実行権は authenticated だけ（先に全員から外す）。search_path は pg_catalog, pg_temp だけ（呼ぶ物はすべて public. を付ける）。
-- =============================================================================

create or replace function public.rpc_crm_custom_field_def_create(
  p_space uuid,
  p_sobject text,
  p_api_name text,
  p_label text,
  p_data_type text,
  p_picklist_values jsonb default null
)
  returns public.crm_custom_field_defs
  language plpgsql
  security definer
  set search_path = pg_catalog, pg_temp
as $$
declare
  v_uid   uuid := auth.uid();
  v_org   uuid;
  v_label text;
  v_pick  jsonb;
  v_next  integer;
  v_row   public.crm_custom_field_defs;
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

  if p_sobject is null or p_sobject not in ('Account', 'Contact', 'Opportunity', 'Lead', 'Task') then
    raise exception 'custom_field_def: 種類は Account / Contact / Opportunity / Lead / Task のどれかです' using errcode = '22023';
  end if;
  if p_api_name is null or p_api_name !~ '^[A-Za-z]([A-Za-z0-9]|_[A-Za-z0-9])*__c$' or char_length(p_api_name) > 40 then
    raise exception 'custom_field_def: API 名は英字で始まり、英数字と _ だけで、最後を __c にしてください（40 文字まで。__ は最後の __c だけ）'
      using errcode = '22023';
  end if;
  if lower(p_api_name) = any (array[
      'namekana__c', 'corporatenumber__c', 'archivedat__c', 'lastnamekana__c', 'firstnamekana__c',
      'companykana__c', 'ispostwin__c', 'isdefault__c', 'sfid__c', 'taskapp_id__c']) then
    raise exception 'custom_field_def: % は TaskApp が使っている名前なので使えません', p_api_name using errcode = '22023';
  end if;
  v_label := btrim(p_label, E' \t\r\n　');
  if v_label is null or char_length(v_label) not between 1 and 80 then
    raise exception 'custom_field_def: 表示名は 1〜80 文字にしてください' using errcode = '22023';
  end if;
  if p_data_type is null or p_data_type not in ('text', 'textarea', 'number', 'currency', 'percent', 'date', 'datetime',
                                                'checkbox', 'picklist', 'email', 'phone', 'url') then
    raise exception 'custom_field_def: 型が正しくありません' using errcode = '22023';
  end if;
  v_pick := public.crm_custom_picklist_normalize(p_data_type, p_picklist_values);

  -- 同じ space・種類を同時に作っても、数え間違い・並び順の重なりが出ないように順番に並べる
  perform pg_advisory_xact_lock(hashtextextended('crm_custom_field_defs:' || p_space::text || ':' || p_sobject, 0));

  select coalesce(max(d.sort_order), 0) + 1 into v_next
    from public.crm_custom_field_defs d where d.space_id = p_space and d.sobject = p_sobject;
  if (select count(*) from public.crm_custom_field_defs d where d.space_id = p_space and d.sobject = p_sobject) >= 100 then
    raise exception 'custom_field_def: 1 つの種類に作れるカスタム項目は 100 個までです' using errcode = '22023';
  end if;
  if exists (select 1 from public.crm_custom_field_defs d
              where d.space_id = p_space and d.sobject = p_sobject and lower(d.api_name) = lower(p_api_name)) then
    raise exception 'custom_field_def: % は既にあります', p_api_name using errcode = '23505';
  end if;

  insert into public.crm_custom_field_defs (space_id, org_id, created_by, sobject, api_name, label, data_type, picklist_values, sort_order)
  values (p_space, v_org, v_uid, p_sobject, p_api_name, v_label, p_data_type, v_pick, v_next)
  returning * into v_row;
  return v_row;
end;
$$;

comment on function public.rpc_crm_custom_field_def_create(uuid, text, text, text, text, jsonb) is
  'カスタム項目の定義を作る（付けられる人・二要素認証済み）。API 名は英数字と _ で最後が __c・予約名は不可・space と種類ごとに 100 個まで。重複は 23505、中身の誤りは 22023';

revoke all on function public.rpc_crm_custom_field_def_create(uuid, text, text, text, text, jsonb) from public, anon, authenticated, service_role;
grant execute on function public.rpc_crm_custom_field_def_create(uuid, text, text, text, text, jsonb) to authenticated;


create or replace function public.rpc_crm_custom_field_def_update(
  p_id uuid,
  p_label text default null,
  p_picklist_values jsonb default null,
  p_sort_order integer default null
)
  returns public.crm_custom_field_defs
  language plpgsql
  security definer
  set search_path = pg_catalog, pg_temp
as $$
declare
  v_uid   uuid := auth.uid();
  v_def   public.crm_custom_field_defs;
  v_label text;
  v_pick  jsonb;
  v_row   public.crm_custom_field_defs;
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;

  select * into v_def from public.crm_custom_field_defs d where d.id = p_id;
  if not found or public.app_can_manage_crm(v_def.space_id, v_def.org_id) is not true then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if public.mfa_satisfied() is not true then
    raise exception 'mfa required' using errcode = '42501';
  end if;

  if p_label is not null then
    v_label := btrim(p_label, E' \t\r\n　');
    if char_length(v_label) not between 1 and 80 then
      raise exception 'custom_field_def: 表示名は 1〜80 文字にしてください' using errcode = '22023';
    end if;
  end if;
  if p_picklist_values is not null then
    v_pick := public.crm_custom_picklist_normalize(v_def.data_type, p_picklist_values);
  end if;

  update public.crm_custom_field_defs d
     set label = coalesce(v_label, d.label),
         picklist_values = coalesce(v_pick, d.picklist_values),
         sort_order = coalesce(p_sort_order, d.sort_order)
   where d.id = p_id
  returning * into v_row;
  return v_row;
end;
$$;

comment on function public.rpc_crm_custom_field_def_update(uuid, text, jsonb, integer) is
  'カスタム項目の定義を直す（付けられる人・二要素認証済み）。直せるのは表示名・選択肢・並びだけ（API 名と型は変えられない）。渡さない（null）項目はそのまま';

revoke all on function public.rpc_crm_custom_field_def_update(uuid, text, jsonb, integer) from public, anon, authenticated, service_role;
grant execute on function public.rpc_crm_custom_field_def_update(uuid, text, jsonb, integer) to authenticated;


create or replace function public.rpc_crm_custom_field_def_delete(p_id uuid)
  returns void
  language plpgsql
  security definer
  set search_path = pg_catalog, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_def public.crm_custom_field_defs;
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;

  select * into v_def from public.crm_custom_field_defs d where d.id = p_id;
  if not found or public.app_can_manage_crm(v_def.space_id, v_def.org_id) is not true then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if public.mfa_satisfied() is not true then
    raise exception 'mfa required' using errcode = '42501';
  end if;

  -- 消すのは定義だけ。各行の custom_fields に入っている値には触らない
  delete from public.crm_custom_field_defs d where d.id = p_id;
end;
$$;

comment on function public.rpc_crm_custom_field_def_delete(uuid) is
  'カスタム項目の定義を消す（付けられる人・二要素認証済み）。各行の custom_fields の値は残す';

revoke all on function public.rpc_crm_custom_field_def_delete(uuid) from public, anon, authenticated, service_role;
grant execute on function public.rpc_crm_custom_field_def_delete(uuid) to authenticated;


create or replace function public.rpc_crm_custom_field_def_reorder(p_space uuid, p_sobject text, p_ids uuid[])
  returns setof public.crm_custom_field_defs
  language plpgsql
  security definer
  set search_path = pg_catalog, pg_temp
as $$
declare
  v_uid   uuid := auth.uid();
  v_org   uuid;
  v_cur   uuid[];
  v_given uuid[];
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

  if p_sobject is null or p_sobject not in ('Account', 'Contact', 'Opportunity', 'Lead', 'Task') then
    raise exception 'custom_field_def: 種類は Account / Contact / Opportunity / Lead / Task のどれかです' using errcode = '22023';
  end if;
  if p_ids is null then
    raise exception 'custom_field_def: 並べ替える項目の id を渡してください' using errcode = '22023';
  end if;

  -- 作る関数と同じ鍵で順番に並べる（作る・並べ替えが重なっても番号が重ならない）
  perform pg_advisory_xact_lock(hashtextextended('crm_custom_field_defs:' || p_space::text || ':' || p_sobject, 0));

  -- その space・種類の定義を 1 回ずつ全部渡したときだけ並べ替える（足りない・多い・重複・別の space の id は 22023）
  select array_agg(d.id order by d.id) into v_cur
    from public.crm_custom_field_defs d where d.space_id = p_space and d.sobject = p_sobject;
  select array_agg(x order by x) into v_given from unnest(p_ids) x;
  if v_cur is distinct from v_given then
    raise exception 'custom_field_def: 並べ替えには、この種類のカスタム項目を 1 つずつ全部渡してください' using errcode = '22023';
  end if;

  return query
    with moved as (
      update public.crm_custom_field_defs d
         set sort_order = t.ord::integer
        from unnest(p_ids) with ordinality as t(id, ord)
       where d.id = t.id and d.space_id = p_space and d.sobject = p_sobject
      returning d.*
    )
    select m.* from moved m order by m.sort_order;
end;
$$;

comment on function public.rpc_crm_custom_field_def_reorder(uuid, text, uuid[]) is
  'カスタム項目の並びを 1 回で入れ替える（付けられる人・二要素認証済み）。その space・種類の id を 1 回ずつ全部、並べたい順に渡す。外れは 22023。並べ替えた定義を新しい順で返す';

revoke all on function public.rpc_crm_custom_field_def_reorder(uuid, text, uuid[]) from public, anon, authenticated, service_role;
grant execute on function public.rpc_crm_custom_field_def_reorder(uuid, text, uuid[]) to authenticated;

-- ロールバック（節 4）:
--   drop function if exists public.rpc_crm_custom_field_def_reorder(uuid, text, uuid[]);
--   drop function if exists public.rpc_crm_custom_field_def_delete(uuid);
--   drop function if exists public.rpc_crm_custom_field_def_update(uuid, text, jsonb, integer);
--   drop function if exists public.rpc_crm_custom_field_def_create(uuid, text, text, text, text, jsonb);


-- =============================================================================
-- 節 5: 値の検査の関数 crm_check_custom_fields・足し合わせ crm_merge_custom_fields・表の trigger・MCP の更新 crm_update_record
--   crm_check_custom_fields(p_space, p_object, p_set): 同じ space・種類に定義があるキーの型を確かめる。外れていれば 22023
--     （メッセージは custom_field_invalid: <API 名>: <理由>）。何も書かない。JSON の null は「消す」なので検査しない。
--     定義の無いキーは何でも通す（取り込み・CLI との互換）。キーは大文字小文字を区別せず定義に合わせる。
--     p_set が null か JSON の object でないときは何もしない（形の誤りは呼ぶ側が見る）。invoker（定義は本人の権限で読む）。
--   型の規則（画面の src/lib/crm/customFields.ts と同じ）:
--     text / email / phone = 文字 255 まで・url = 2048 まで・textarea = 32768 まで・picklist = 選択肢のどれか・
--     number / currency / percent = 数・checkbox = true / false・date = 実在する YYYY-MM-DD の文字・
--     datetime = 日時として読める文字（now など日時でない言葉は不可。日付だけも可）。
--   crm_merge_custom_fields: PR11 の版（service_role だけ）を差し替える。同じ引数・同じ戻り・invoker。
--     消すを先に当ててから足す（同じキーなら足す側が残る）。定義のあるキーを消すときは、大文字小文字だけ違う古いキーも全部消す。
--     検査と綴りの正規化は、表の trigger に任せる（ここでは二重に検査しない）。足し合わせは今までどおり DB の中の 1 回の UPDATE。
--   crm_custom_fields_guard: 5 つの CRM の表（取引先・取引先責任者・商談・リード・活動）の trigger。画面・MCP・CSV 取り込み・
--     直接の書き込みのどれでも、同じ処理を通す。insert と update of custom_fields（活動は sobject の変更も）で動く。
--     a) custom_fields が JSON の object でなければ 22023（更新で値が変わっていないときは通す）
--     b) 今回変えたキーを求める（追加はすべて。活動の sobject が変わったときもすべて）
--     c) 変えたキーのうち定義と大文字小文字だけ違うものは、値を定義の API 名のキーへ移し、ほかの綴りのキーを全部消す（今回の値が勝つ）
--     d) 変えたキーの値が JSON の null なら、そのキーを消す（null = 削除）
--     e) 整えたあと、変えたキーのうち定義のあるものを crm_check_custom_fields で確かめる（外れは 22023。配列・入れ子の値も外れ）
--     定義の無いキーは通す。変えていないキーは、定義を後から作ったために外れている値でも通す（同じ行の別の項目を直せなくなるのを防ぐ）。
--   crm_update_record: MCP crm_upsert の更新。標準の列（許可リストの列だけ・pg_attribute で確かめて format('%I')・値は jsonb_populate_record）と
--     独自の項目（足す・消す）を 1 回の呼び出しで書く。独自の項目が外れたら標準の列も書かない。invoker。
--   実行権: 検査・足し合わせ・crm_update_record は authenticated（本人の権限と RLS・列の grant がそのまま効く）と service_role。trigger の関数は誰にも付けない。
-- =============================================================================

create or replace function public.crm_check_custom_fields(p_space uuid, p_object text, p_set jsonb)
  returns void
  language plpgsql
  stable
  security invoker
  set search_path = pg_catalog, public
as $$
declare
  v_key    text;
  v_val    jsonb;
  v_def    public.crm_custom_field_defs;
  v_text   text;
  v_reason text;
begin
  if p_set is null or jsonb_typeof(p_set) <> 'object' then
    return;
  end if;

  for v_key, v_val in select e.key, e.value from jsonb_each(p_set) e loop
    select d.* into v_def from public.crm_custom_field_defs d
     where d.space_id = p_space and d.sobject = p_object and lower(d.api_name) = lower(v_key);
    if not found or jsonb_typeof(v_val) = 'null' then
      continue;
    end if;

    v_reason := null;
    if v_def.data_type in ('text', 'textarea', 'email', 'phone', 'url', 'picklist', 'date', 'datetime') then
      if jsonb_typeof(v_val) <> 'string' then
        v_reason := '文字で渡してください';
      else
        v_text := v_val #>> '{}';
        if v_def.data_type = 'text' and char_length(v_text) > 255 then
          v_reason := '255 文字までです';
        elsif v_def.data_type in ('email', 'phone') and char_length(v_text) > 255 then
          v_reason := '255 文字までです';
        elsif v_def.data_type = 'url' and char_length(v_text) > 2048 then
          v_reason := '2048 文字までです';
        elsif v_def.data_type = 'textarea' and char_length(v_text) > 32768 then
          v_reason := '32768 文字までです';
        elsif v_def.data_type = 'picklist' and not (v_def.picklist_values @> to_jsonb(v_text)) then
          v_reason := '選択肢（' || (select string_agg(x #>> '{}', ' / ' order by o)
                                      from jsonb_array_elements(v_def.picklist_values) with ordinality as t(x, o))
                      || '）のどれかにしてください';
        elsif v_def.data_type = 'date'
              and not (v_text ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' and pg_input_is_valid(v_text, 'date')) then
          v_reason := 'YYYY-MM-DD の実在する日付で渡してください';
        elsif v_def.data_type = 'datetime'
              and not (v_text ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}([T ][0-9]{2}:[0-9]{2}(:[0-9]{2}(\.[0-9]+)?)?(Z|[+-][0-9]{2}(:?[0-9]{2})?)?)?$'
                       and pg_input_is_valid(v_text, 'timestamptz')) then
          v_reason := '日時（例 2026-10-05T09:00:00+09:00）で渡してください';
        end if;
      end if;
    elsif v_def.data_type in ('number', 'currency', 'percent') then
      if jsonb_typeof(v_val) <> 'number' then v_reason := '数で渡してください'; end if;
    elsif v_def.data_type = 'checkbox' then
      if jsonb_typeof(v_val) <> 'boolean' then v_reason := 'true か false で渡してください'; end if;
    end if;

    if v_reason is not null then
      raise exception 'custom_field_invalid: %: %', v_def.api_name, v_reason using errcode = '22023';
    end if;
  end loop;
end;
$$;

comment on function public.crm_check_custom_fields(uuid, text, jsonb) is
  '独自の項目の値が定義の型に合うか確かめる（何も書かない）。定義のあるキーだけ見て、外れは 22023（custom_field_invalid: <API 名>: <理由>）。null は見ない。authenticated（本人の権限）と service_role';

revoke all on function public.crm_check_custom_fields(uuid, text, jsonb) from public, anon, authenticated, service_role;
grant execute on function public.crm_check_custom_fields(uuid, text, jsonb) to authenticated, service_role;


create or replace function public.crm_merge_custom_fields(
  p_space uuid, p_object text, p_id uuid, p_set jsonb, p_remove text[]
)
  returns jsonb
  language plpgsql
  volatile
  security invoker
  set search_path = public
as $$
declare
  v_table text;
  v_extra text := '';
  v_row   jsonb;
  v_drop  text[] := array[]::text[];   -- 消す定義のあるキー（小文字。綴りの違う古いキーも全部消す）
  v_gone  text[] := array[]::text[];   -- 消すと渡した定義の無いキー（綴りどおり）
  v_key   text;
  v_val   jsonb;
  v_set   jsonb := '{}'::jsonb;        -- 足すキー（定義のあるキーは定義の API 名にそろえたもの）
  v_def   public.crm_custom_field_defs;
begin
  if p_space is null or p_id is null then
    raise exception 'crm_merge_custom_fields: space and id are required' using errcode = '22023';
  end if;
  if p_set is not null and jsonb_typeof(p_set) <> 'object' then
    raise exception 'crm_merge_custom_fields: set must be a json object' using errcode = '22023';
  end if;

  v_table := case p_object
    when 'Account' then 'crm_accounts'
    when 'Contact' then 'crm_contacts'
    when 'Opportunity' then 'crm_opportunities'
    when 'Lead' then 'crm_leads'
    when 'Task' then 'crm_activities'
    else null end;
  if v_table is null then
    raise exception 'crm_merge_custom_fields: unsupported object %', p_object using errcode = '22023';
  end if;
  if p_object = 'Task' then v_extra := ' and t.sobject = ''Task'''; end if;
  if p_object = 'Lead' then v_extra := ' and not t.is_converted'; end if;

  foreach v_key in array coalesce(p_remove, array[]::text[]) loop
    select d.* into v_def from public.crm_custom_field_defs d
     where d.space_id = p_space and d.sobject = p_object and lower(d.api_name) = lower(v_key);
    if found then
      v_drop := v_drop || lower(v_def.api_name);
    else
      v_gone := v_gone || v_key;
    end if;
  end loop;

  -- 足すキーのうち定義のあるものは、定義の API 名にそろえ、行にある綴り違いのキーを先に全部消す
  -- （綴り違いが両方入っている行へ同じ JSON を書いても、trigger が「変わっていない」と見て飛ばさないように）。
  -- 同じ呼び出しに綴り違いが並んだら、定義の API 名のキーが残る
  for v_key, v_val in
    select e.key, e.value from jsonb_each(coalesce(p_set, '{}'::jsonb)) e
     order by coalesce((select d.api_name = e.key from public.crm_custom_field_defs d
                         where d.space_id = p_space and d.sobject = p_object and lower(d.api_name) = lower(e.key)), false),
              e.key
  loop
    select d.* into v_def from public.crm_custom_field_defs d
     where d.space_id = p_space and d.sobject = p_object and lower(d.api_name) = lower(v_key);
    if found then
      v_drop := v_drop || lower(v_def.api_name);
      v_set := v_set || jsonb_build_object(v_def.api_name, v_val);
    else
      v_set := v_set || jsonb_build_object(v_key, v_val);
    end if;
  end loop;

  -- 消すを先に当て、そのあと足す（同じキーなら足す側が残る）。型の検査・null を消す扱いは、表の trigger（crm_custom_fields_guard）が行う
  execute format(
    'update public.%I t set custom_fields = ((coalesce((select jsonb_object_agg(e.key, e.value)
                                                         from jsonb_each(coalesce(t.custom_fields, ''{}''::jsonb)) e
                                                        where lower(e.key) <> all ($1)), ''{}''::jsonb) - $2) || $3)
      where t.id = $4 and t.space_id = $5%s returning to_jsonb(t)', v_table, v_extra)
    into v_row using v_drop, v_gone, v_set, p_id, p_space;
  return v_row;
end;
$$;

comment on function public.crm_merge_custom_fields(uuid, text, uuid, jsonb, text[]) is
  '独自の項目を今の値に足す・消す（DB の中の 1 回の UPDATE）。消すを先に当ててから足す。足すキーのうち定義のあるものは定義の API 名にそろえ、行にある綴り違いのキーも消す（両方入っている行へ同じ JSON を書いても 1 つにそろう）。型の検査・null を消す扱いは表の trigger（crm_custom_fields_guard）が行い、外れは 22023（custom_field_invalid）で何も書かない。定義のあるキーを消すときは大文字小文字だけ違うキーも消す。同じ space の行だけ。更新後の行を返し、無ければ null。authenticated（本人の権限）と service_role';

revoke all on function public.crm_merge_custom_fields(uuid, text, uuid, jsonb, text[]) from public, anon, authenticated, service_role;
grant execute on function public.crm_merge_custom_fields(uuid, text, uuid, jsonb, text[]) to authenticated, service_role;


create or replace function public.crm_custom_fields_guard()
  returns trigger
  language plpgsql
  security invoker
  set search_path = pg_catalog, public
as $$
declare
  v_object  text;
  v_all     boolean := false;
  v_changed jsonb;
  v_out     jsonb;
  v_check   jsonb := '{}'::jsonb;
  v_key     text;
  v_val     jsonb;
  v_def     public.crm_custom_field_defs;
begin
  -- JSON のオブジェクトでなければ断る。ただし、更新で値が変わっていなければ通す（ほかの列の更新を止めない）
  -- （活動の種類 sobject が変わるときは、値が同じでも通さない。Event から Task になると、中身を Task として確かめるため）
  if new.custom_fields is null or jsonb_typeof(new.custom_fields) <> 'object' then
    if tg_op = 'UPDATE' then
      if new.custom_fields is not distinct from old.custom_fields then
        v_all := false;   -- v_all を「種類が変わった」の印に使う（sobject の列は活動の表にしか無いので、式の外で見る）
        if tg_table_name = 'crm_activities' then
          v_all := old.sobject is distinct from new.sobject;
        end if;
        if not v_all then
          return new;
        end if;
      end if;
    end if;
    raise exception 'custom_fields must be a json object' using errcode = '22023';
  end if;

  v_object := case tg_table_name
    when 'crm_accounts' then 'Account'
    when 'crm_contacts' then 'Contact'
    when 'crm_opportunities' then 'Opportunity'
    when 'crm_leads' then 'Lead'
    when 'crm_activities' then 'Task'
    else null end;
  if v_object is null then
    return new;
  end if;
  -- 活動は Task だけ（Event は定義の種類に無い）。sobject の列は活動の表にしか無いので、式の外で見る
  if tg_table_name = 'crm_activities' then
    if new.sobject is distinct from 'Task' then
      return new;
    end if;
  end if;

  -- 今回変えたキー。追加はすべて。古い値が object でないとき・活動の種類（sobject）が変わったときもすべて
  if tg_op = 'INSERT' then
    v_all := true;
  else
    if old.custom_fields is null or jsonb_typeof(old.custom_fields) <> 'object' then
      v_all := true;
    end if;
    if tg_table_name = 'crm_activities' then
      if old.sobject is distinct from new.sobject then
        v_all := true;
      end if;
    end if;
  end if;

  if v_all then
    v_changed := new.custom_fields;
  else
    select coalesce(jsonb_object_agg(e.key, e.value), '{}'::jsonb) into v_changed
      from jsonb_each(new.custom_fields) e
     where (old.custom_fields -> e.key) is distinct from e.value;
  end if;
  if v_changed = '{}'::jsonb then
    return new;
  end if;

  v_out := new.custom_fields;
  -- 定義の名前のキーを最後に当てる（綴りだけ違うキーと同時に書いたときは、定義の名前のキーが残る）
  for v_key, v_val in
    select e.key, e.value from jsonb_each(v_changed) e
     order by coalesce((select d.api_name = e.key from public.crm_custom_field_defs d
                         where d.space_id = new.space_id and d.sobject = v_object and lower(d.api_name) = lower(e.key)), false),
              e.key
  loop
    select d.* into v_def from public.crm_custom_field_defs d
     where d.space_id = new.space_id and d.sobject = v_object and lower(d.api_name) = lower(v_key);

    if not found then
      -- 定義の無いキーは通す。null は「消す」
      if jsonb_typeof(v_val) = 'null' then
        v_out := v_out - v_key;
      end if;
      continue;
    end if;

    -- 定義のあるキーは、綴りの違うキーを全部消し、今回の値を定義の名前で入れる（null なら消すだけ）
    v_out := coalesce((select jsonb_object_agg(e.key, e.value) from jsonb_each(v_out) e
                        where lower(e.key) <> lower(v_def.api_name)), '{}'::jsonb);
    if jsonb_typeof(v_val) = 'null' then
      v_check := v_check - v_def.api_name;
    else
      v_out := v_out || jsonb_build_object(v_def.api_name, v_val);
      v_check := v_check || jsonb_build_object(v_def.api_name, v_val);
    end if;
  end loop;

  if v_check <> '{}'::jsonb then
    perform public.crm_check_custom_fields(new.space_id, v_object, v_check);
  end if;
  new.custom_fields := v_out;
  return new;
end;
$$;

comment on function public.crm_custom_fields_guard() is
  'CRM の表の trigger 用。今回変えた custom_fields のキーを整える（定義のあるキーは綴りを定義の API 名にそろえ、ほかの綴りを消す。null は消す）。そのうえで定義の型に合うか確かめ、外れは 22023。custom_fields が JSON の object でなければ 22023（変わっていない更新は通す）';

revoke all on function public.crm_custom_fields_guard() from public, anon, authenticated, service_role;

create or replace trigger crm_custom_fields_guard before insert or update of custom_fields on public.crm_accounts
  for each row execute function public.crm_custom_fields_guard();
create or replace trigger crm_custom_fields_guard before insert or update of custom_fields on public.crm_contacts
  for each row execute function public.crm_custom_fields_guard();
create or replace trigger crm_custom_fields_guard before insert or update of custom_fields on public.crm_opportunities
  for each row execute function public.crm_custom_fields_guard();
create or replace trigger crm_custom_fields_guard before insert or update of custom_fields on public.crm_leads
  for each row execute function public.crm_custom_fields_guard();
-- 活動は、Event から Task へ変わったとき（sobject の変更）も、中の custom_fields を確かめ直す
create or replace trigger crm_custom_fields_guard before insert or update of custom_fields, sobject on public.crm_activities
  for each row execute function public.crm_custom_fields_guard();


create or replace function public.crm_update_record(
  p_space uuid, p_object text, p_id uuid, p_std jsonb, p_set jsonb, p_remove text[]
)
  returns jsonb
  language plpgsql
  volatile
  security invoker
  set search_path = pg_catalog, public
as $$
declare
  v_table   text;
  v_allowed text[];
  v_extra   text := '';
  v_sets    text := '';
  v_key     text;
  v_row     jsonb;
  v_custom  boolean;
begin
  if p_space is null or p_id is null then
    raise exception 'crm_update_record: space and id are required' using errcode = '22023';
  end if;
  if (p_std is not null and jsonb_typeof(p_std) <> 'object') or (p_set is not null and jsonb_typeof(p_set) <> 'object') then
    raise exception 'crm_update_record: std and set must be json objects' using errcode = '22023';
  end if;

  -- 書ける列は、表ごとの許可リスト（MCP の crm_upsert が書かせている列）だけ
  case p_object
    when 'Account' then
      v_table := 'crm_accounts';
      v_allowed := array['name', 'name_kana', 'phone', 'owner_id', 'type', 'industry', 'rating', 'corporate_number', 'website',
        'account_number', 'account_source', 'annual_revenue', 'number_of_employees', 'parent_id', 'billing_postal_code',
        'billing_state', 'billing_city', 'billing_street', 'billing_country', 'description', 'archived_at', 'sf_id'];
    when 'Contact' then
      v_table := 'crm_contacts';
      v_allowed := array['last_name', 'first_name', 'last_name_kana', 'first_name_kana', 'account_id', 'title', 'department',
        'email', 'phone', 'mobile_phone', 'owner_id', 'lead_source', 'description', 'sf_id'];
    when 'Opportunity' then
      v_table := 'crm_opportunities';
      v_allowed := array['name', 'account_id', 'stage_name', 'amount', 'close_date', 'probability', 'forecast_category',
        'owner_id', 'type', 'lead_source', 'next_step', 'description', 'sf_id'];
    when 'Lead' then
      v_table := 'crm_leads';
      v_allowed := array['last_name', 'first_name', 'last_name_kana', 'first_name_kana', 'company', 'company_kana', 'title',
        'email', 'phone', 'mobile_phone', 'website', 'status', 'owner_id', 'lead_source', 'industry', 'rating', 'annual_revenue',
        'number_of_employees', 'postal_code', 'state', 'city', 'street', 'country', 'description', 'sf_id'];
      v_extra := ' and not t.is_converted';
    when 'Task' then
      v_table := 'crm_activities';
      v_allowed := array['subject', 'activity_date', 'status', 'priority', 'owner_id', 'what_opportunity_id', 'what_account_id',
        'who_contact_id', 'who_lead_id', 'description', 'task_subtype', 'call_type', 'is_reminder_set', 'reminder_at', 'sf_id'];
      v_extra := ' and t.sobject = ''Task''';
    else
      raise exception 'crm_update_record: unsupported object %', p_object using errcode = '22023';
  end case;

  -- 列の名前は、許可リストにあり、表に実在するものだけを format('%I') で組み立てる。値は jsonb_populate_record に渡す（文字としては埋め込まない）
  for v_key in select k from jsonb_object_keys(coalesce(p_std, '{}'::jsonb)) k order by k loop
    if not (v_key = any (v_allowed)) then
      raise exception 'crm_update_record: column % is not writable', v_key using errcode = '22023';
    end if;
    if not exists (select 1 from pg_attribute a
                    where a.attrelid = ('public.' || v_table)::regclass and a.attname = v_key
                      and a.attnum > 0 and not a.attisdropped) then
      raise exception 'crm_update_record: column % does not exist', v_key using errcode = '22023';
    end if;
    v_sets := v_sets || case when v_sets = '' then '' else ', ' end || format('%I = r.%I', v_key, v_key);
  end loop;

  v_custom := coalesce(p_set, '{}'::jsonb) <> '{}'::jsonb or coalesce(cardinality(p_remove), 0) > 0;
  if v_sets = '' and not v_custom then
    raise exception 'crm_update_record: nothing to update' using errcode = '22023';
  end if;

  -- 列と独自の項目を、この 1 回の呼び出し（1 つのトランザクション）の中で書く。あとの更新が外れたら、前の更新もろとも戻る
  if v_sets <> '' then
    execute format(
      'update public.%I t set %s from jsonb_populate_record(null::public.%I, $1) r
        where t.id = $2 and t.space_id = $3%s returning to_jsonb(t)', v_table, v_sets, v_table, v_extra)
      into v_row using p_std, p_id, p_space;
    if v_row is null then
      return null;
    end if;
  end if;
  if v_custom then
    v_row := public.crm_merge_custom_fields(p_space, p_object, p_id, p_set, p_remove);
  end if;
  return v_row;
end;
$$;

comment on function public.crm_update_record(uuid, text, uuid, jsonb, jsonb, text[]) is
  'MCP crm_upsert の更新。標準の列（p_std。表ごとの許可リストの列だけ）と独自の項目（p_set・p_remove）を 1 回の呼び出しで書く。独自の項目が外れたら標準の列も書かない。同じ space の行だけ。更新後の行を返し、無ければ null。authenticated（本人の権限）と service_role';

revoke all on function public.crm_update_record(uuid, text, uuid, jsonb, jsonb, text[]) from public, anon, authenticated, service_role;
grant execute on function public.crm_update_record(uuid, text, uuid, jsonb, jsonb, text[]) to authenticated, service_role;

-- ロールバック（節 5）:
--   drop trigger if exists crm_custom_fields_guard on public.crm_accounts;（contacts・opportunities・leads・activities も同じ）
--   drop function if exists public.crm_custom_fields_guard();
--   crm_merge_custom_fields は 20261206160000_crm_mcp_write.sql の節 4 の create or replace と revoke / grant（service_role だけ）を流し直す。
--   drop function if exists public.crm_check_custom_fields(uuid, text, jsonb);
--   drop function if exists public.crm_update_record(uuid, text, uuid, jsonb, jsonb, text[]);


-- =============================================================================
-- 節 6: カタログの確認（public.crm_% の全表。1 つでも欠ければ migration ごと止める）
-- =============================================================================

select public.crm_assert_catalog();


-- =============================================================================
-- ロールバック（表を消すと定義は戻らない。各行の custom_fields の値は残る）
--   drop table if exists public.crm_custom_field_defs;
--   節 1・4・5 の関数のロールバックも流す
-- =============================================================================
