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
--   0) ロック（2 回目以降の適用で、既にある表を先に押さえる）
--   1) 選択肢の関数（crm_custom_picklist_valid / crm_custom_picklist_normalize）
--   2) crm_custom_field_defs（列・制約・索引）
--   3) 取り付け（crm_attach）と grant
--   4) 書く関数 3 つ（rpc_crm_custom_field_def_create / update / delete）
--   5) crm_merge_custom_fields を値の検査つきに差し替える（画面・CLI・MCP が使う）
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
-- 節 4: 書く関数 3 つ（definer）
--   共通: 未ログインは 42501 → 付けられる人でなければ 42501（行が無い・別の space も同じ 42501。存在を教えない）→
--   二要素認証が未確認なら 42501。そのあとで中身を確かめ、外れていれば 22023（メッセージは custom_field_def: で始まる）。
--   実行権は authenticated だけ（先に全員から外す）。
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
  set search_path = public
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
  set search_path = public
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
  set search_path = public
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

-- ロールバック（節 4）:
--   drop function if exists public.rpc_crm_custom_field_def_delete(uuid);
--   drop function if exists public.rpc_crm_custom_field_def_update(uuid, text, jsonb, integer);
--   drop function if exists public.rpc_crm_custom_field_def_create(uuid, text, text, text, text, jsonb);


-- =============================================================================
-- 節 5: crm_merge_custom_fields（値の検査つき）
--   PR11 の版（service_role だけ）を差し替える。同じ引数・同じ戻り・invoker。足し合わせは今までどおり DB の中の 1 回の UPDATE。
--   追加: 同じ space・種類に定義があるキーは、型を確かめる。外れていれば 22023（メッセージは
--     custom_field_invalid: <API 名>: <理由>）で、何も書かない。JSON の null は「消す」と同じ。
--     定義の無いキーは今までどおり何でも通す（取り込み・CLI との互換）。キーの大文字小文字は定義の API 名に合わせて保存する。
--   型の規則（画面の src/lib/crm/customFields.ts と同じ）:
--     text / email / phone = 文字 255 まで・url = 2048 まで・textarea = 32768 まで・picklist = 選択肢のどれか・
--     number / currency / percent = 数・checkbox = true / false・date = 実在する YYYY-MM-DD の文字・
--     datetime = 日時として読める文字（now など日時でない言葉は不可。日付だけも可）。
--   実行権: authenticated（画面。本人の権限と RLS・列の grant がそのまま効く。取引開始済みのリードは書けない）と service_role。
-- =============================================================================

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
  v_table  text;
  v_extra  text := '';
  v_row    jsonb;
  v_new    jsonb := '{}'::jsonb;
  v_remove text[] := coalesce(p_remove, array[]::text[]);
  v_key    text;
  v_val    jsonb;
  v_def    public.crm_custom_field_defs;
  v_text   text;
  v_reason text;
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

  for v_key, v_val in select e.key, e.value from jsonb_each(coalesce(p_set, '{}'::jsonb)) e loop
    select d.* into v_def from public.crm_custom_field_defs d
     where d.space_id = p_space and d.sobject = p_object and lower(d.api_name) = lower(v_key);

    if not found then
      v_new := v_new || jsonb_build_object(v_key, v_val);
      continue;
    end if;

    if jsonb_typeof(v_val) = 'null' then
      v_remove := v_remove || v_def.api_name;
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

    v_new := v_new || jsonb_build_object(v_def.api_name, v_val);
  end loop;

  execute format(
    'update public.%I t set custom_fields = (coalesce(t.custom_fields, ''{}''::jsonb) || $1) - $2
      where t.id = $3 and t.space_id = $4%s returning to_jsonb(t)', v_table, v_extra)
    into v_row using v_new, v_remove, p_id, p_space;
  return v_row;
end;
$$;

comment on function public.crm_merge_custom_fields(uuid, text, uuid, jsonb, text[]) is
  '独自の項目を今の値に足す・消す（DB の中の 1 回の UPDATE）。定義のあるキーは型を確かめ、外れは 22023（custom_field_invalid）。null は消す。同じ space の行だけ。更新後の行を返し、無ければ null。authenticated（本人の権限）と service_role';

revoke all on function public.crm_merge_custom_fields(uuid, text, uuid, jsonb, text[]) from public, anon, authenticated, service_role;
grant execute on function public.crm_merge_custom_fields(uuid, text, uuid, jsonb, text[]) to authenticated, service_role;

-- ロールバック（節 5）: 20261206160000_crm_mcp_write.sql の節 4 の create or replace と revoke / grant（service_role だけ）を流し直す。


-- =============================================================================
-- 節 6: カタログの確認（public.crm_% の全表。1 つでも欠ければ migration ごと止める）
-- =============================================================================

select public.crm_assert_catalog();


-- =============================================================================
-- ロールバック（表を消すと定義は戻らない。各行の custom_fields の値は残る）
--   drop table if exists public.crm_custom_field_defs;
--   節 1・4・5 の関数のロールバックも流す
-- =============================================================================
