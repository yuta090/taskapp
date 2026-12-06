-- =============================================================================
-- CRM PR12（*_crm_custom_fields.sql: カスタム項目の定義 crm_custom_field_defs）の挙動検証
-- 前提: run_crm_custom_fields.sh が migrations（RED=1 のときは本 migration を除く）と
--   crm_access_accounts_seed.sql（PR1 と同じ人物・組織・space）を流し終えている。
-- 出力: PASS[label] / FAIL[label]（ハーネスが数える）。
--   本 migration が無いときに途中で止まらないよう、新しい関数・表に触る文はすべて test.as / test.pg を通す
--   （失敗は 'error:<SQLSTATE>' の文字列で返る）。
--
-- 節:
--   1) 準備（チェック・CRM の行）
--   2) 作る（rpc_crm_custom_field_def_create）: 権限・二要素認証・API 名の形・予約名・重複・表示名・型・選択肢・上限・並び順
--   3) 読む（select だけ）: 読める人・別 space・表への直接の書き込み
--   4) 直す（rpc_crm_custom_field_def_update）: API 名と型は変えられない
--   5) 消す（rpc_crm_custom_field_def_delete）: 定義だけ消え、行の値は残る
--   6) 値の検査（crm_merge_custom_fields）: 型ごとの検査・null は消す・定義の無いキーは通す・本人の権限が効く
--   6b) 検査の関数・大文字小文字だけ違うキー・表の trigger・並べ替え
--   7) 表の制約・change_log・space の削除
--   8) 実行権・表の権限・カタログ
-- =============================================================================
set client_min_messages = notice;

\set O1 'a1000000-0000-0000-0000-000000000001'
\set O2 'a1000000-0000-0000-0000-000000000002'
\set S1 'b1000000-0000-0000-0000-000000000001'
\set S2 'b1000000-0000-0000-0000-000000000002'
\set S3 'b1000000-0000-0000-0000-000000000003'
\set wr    'c1000000-0000-0000-0000-000000000001'
\set ro    'c1000000-0000-0000-0000-000000000002'
\set mem   'c1000000-0000-0000-0000-000000000003'
\set own   'c1000000-0000-0000-0000-000000000004'
\set cl    'c1000000-0000-0000-0000-000000000005'
\set o2    'c1000000-0000-0000-0000-000000000007'
\set mfa   'c1000000-0000-0000-0000-000000000008'
\set sadm  'c1000000-0000-0000-0000-000000000009'
\set s2adm 'c1000000-0000-0000-0000-00000000000d'
\set madm  'c1000000-0000-0000-0000-00000000000e'
\set A1 '93100000-0000-0000-0000-000000000001'
\set A2 '93100000-0000-0000-0000-000000000002'
\set C1 '93200000-0000-0000-0000-000000000001'
\set L1 '93400000-0000-0000-0000-000000000001'
\set T1 '93500000-0000-0000-0000-000000000001'
\set NONE '93fffff0-0000-0000-0000-000000000000'

create schema if not exists test;

create or replace function test.check(p_label text, p_got text, p_want text)
returns void language plpgsql as $$
begin
  if p_got is not distinct from p_want then
    raise notice 'PASS[%]: %', p_label, coalesce(p_got, 'NULL');
  else
    raise notice 'FAIL[%]: got %, want %', p_label, coalesce(p_got, 'NULL'), coalesce(p_want, 'NULL');
  end if;
end $$;

create or replace function test.check(p_label text, p_got boolean, p_want text)
returns void language sql as $$ select test.check(p_label, p_got::text, p_want) $$;

-- 役割と利用者（と aal）を与えて SQL を1つ実行し、元に戻る。
--   select で始まる文は 1 行目の 1 列目を文字列で返す。それ以外は 'rows:<件数>'。失敗は 'error:<SQLSTATE>'。
create or replace function test.as(p_role text, p_uid text, p_sql text, p_aal text default 'aal1', p_headers text default null)
returns text language plpgsql as $$
declare
  v text;
  n bigint;
  v_state text;
begin
  begin
    perform set_config('request.jwt.claims',
      case when p_uid is null then json_build_object('role', p_role)::text
           else json_build_object('sub', p_uid, 'role', p_role, 'aal', p_aal)::text end, true);
    perform set_config('request.headers', coalesce(p_headers, ''), true);
    execute format('set local role %I', p_role);
    if p_sql ~* '^\s*select' then
      execute p_sql into v;
      execute 'reset role';
      return coalesce(v, 'NULL');
    else
      execute p_sql;
      get diagnostics n = row_count;
      execute 'reset role';
      return 'rows:' || n;
    end if;
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate;
    return 'error:' || v_state;
  end;
end $$;

-- 失敗したときのメッセージ（SQLERRM）を返す。成功したら 'ok'
create or replace function test.errmsg(p_role text, p_uid text, p_sql text)
returns text language plpgsql as $$
begin
  perform set_config('request.jwt.claims',
    case when p_uid is null then json_build_object('role', p_role)::text
         else json_build_object('sub', p_uid, 'role', p_role, 'aal', 'aal1')::text end, true);
  perform set_config('request.headers', '', true);
  execute format('set local role %I', p_role);
  execute p_sql;
  execute 'reset role';
  return 'ok';
exception when others then
  execute 'reset role';
  return sqlerrm;
end $$;

create or replace function test.pg(p_sql text) returns text language sql as $$
  select test.as('postgres', null, p_sql)
$$;

create or replace function test.col_priv(p_role text, p_table text, p_col text, p_priv text) returns text language sql as $$
  select coalesce((select has_column_privilege(p_role, to_regclass(p_table), p_col, p_priv)::text
                    where to_regclass(p_table) is not null), 'missing')
$$;
create or replace function test.tbl_priv(p_role text, p_table text, p_priv text) returns text language sql as $$
  select coalesce((select has_table_privilege(p_role, to_regclass(p_table), p_priv)::text
                    where to_regclass(p_table) is not null), 'missing')
$$;
create or replace function test.fn_priv(p_role text, p_sig text) returns text language sql as $$
  select coalesce((select has_function_privilege(p_role, to_regprocedure(p_sig), 'execute')::text
                    where to_regprocedure(p_sig) is not null), 'missing')
$$;
create or replace function test.fn_public(p_sig text) returns text language sql as $$
  select coalesce((select (p.proacl is not null and exists (select 1 from aclexplode(p.proacl) x where x.grantee = 0))::text
                     from pg_proc p where p.oid = to_regprocedure(p_sig)), 'missing')
$$;

-- 定義を作る（呼ぶ人・space・種類・API 名・表示名・型・選択肢）。戻りは 'ok' か error:<SQLSTATE>
create or replace function test.mk(p_uid text, p_space text, p_sobject text, p_api text, p_label text, p_type text, p_pick text default '[]', p_aal text default 'aal1')
returns text language sql as $$
  select test.as('authenticated', p_uid, format(
    'select (public.rpc_crm_custom_field_def_create(%L::uuid, %L, %L, %L, %L, %L::jsonb)).id::text', p_space, p_sobject, p_api, p_label, p_type, p_pick), p_aal)
$$;
-- 定義の id（postgres で引く）
create or replace function test.defid(p_space text, p_sobject text, p_api text) returns text language plpgsql as $$
declare v text;
begin
  if to_regclass('public.crm_custom_field_defs') is null then return 'none'; end if;
  execute 'select d.id::text from public.crm_custom_field_defs d where d.space_id = $1::uuid and d.sobject = $2 and lower(d.api_name) = lower($3)'
    into v using p_space, p_sobject, p_api;
  return coalesce(v, 'none');
end $$;
-- 値を 1 つ足す（authenticated か service_role）。戻りは 'ok' か error:<SQLSTATE>。行が無い・書けないときは 'NULL'
create or replace function test.setv(p_role text, p_uid text, p_obj text, p_id text, p_json text, p_remove text default null)
returns text language sql as $$
  select test.as(p_role, p_uid, format(
    'select case when public.crm_merge_custom_fields(%L::uuid, %L, %L::uuid, %L::jsonb, %s) is null then null else ''ok'' end',
    'b1000000-0000-0000-0000-000000000001', p_obj, p_id, p_json, coalesce(format('array[%L]', p_remove), 'null')))
$$;
create or replace function test.cf(p_table text, p_id text) returns text language sql as $$
  select test.pg(format('select custom_fields::text from public.%I where id = %L::uuid', p_table, p_id))
$$;
create or replace function test.last(p_table text, p_id text) returns public.change_log language sql as $$
  select * from public.change_log where table_name = p_table and row_pk ->> 'id' = p_id order by id desc limit 1
$$;

-- -----------------------------------------------------------------------------
-- 1) 準備
--   S1 を使い始める（sadm が呼ぶ）。チェック: sadm = 編集（space admin）／ wr = 編集／ ro = 見るだけ ／
--   mem・own・cl = チェックなし（own は組織 owner なので、チェックを付けられる人）
--   S2 の定義は s2adm（S2 の admin）が作る（S2 にはチェックを付けない）
-- -----------------------------------------------------------------------------
select test.check('setup_enable_s1', test.as('authenticated', :'sadm', 'select public.rpc_crm_enable_space(''b1000000-0000-0000-0000-000000000001'')::text'), '');
select test.check('setup_access', test.pg(format(
  'insert into public.crm_space_access (space_id, org_id, user_id, can_write) values (%L,%L,%L,true),(%L,%L,%L,false) on conflict do nothing',
  :'S1', :'O1', :'wr', :'S1', :'O1', :'ro')), 'rows:2');
select test.check('setup_account', test.pg(format(
  'insert into public.crm_accounts (id, space_id, org_id, name) values (%L,%L,%L,%L)', :'A1', :'S1', :'O1', '定義を持つ取引先')), 'rows:1');
select test.check('setup_contact', test.pg(format(
  'insert into public.crm_contacts (id, space_id, org_id, account_id, last_name) values (%L,%L,%L,%L,%L)', :'C1', :'S1', :'O1', :'A1', '責任者')), 'rows:1');
select test.check('setup_lead', test.pg(format(
  'insert into public.crm_leads (id, space_id, org_id, last_name, company) values (%L,%L,%L,%L,%L)', :'L1', :'S1', :'O1', '山田', 'リード商事')), 'rows:1');
select test.check('setup_task', test.pg(format(
  'insert into public.crm_activities (id, space_id, org_id, sobject, subject, status, what_account_id) values (%L,%L,%L,''Task'',%L,''未着手'',%L)',
  :'T1', :'S1', :'O1', '活動', :'A1')), 'rows:1');

-- -----------------------------------------------------------------------------
-- 2) 作る
-- -----------------------------------------------------------------------------
select test.check('cr_admin_ok', test.mk(:'sadm', :'S1', 'Account', 'Rank__c', 'ランク', 'text') ~ '^[0-9a-f-]{36}$' , 'true');
select test.check('cr_org_owner_without_check_ok', test.mk(:'own', :'S1', 'Account', 'Owner_Memo__c', 'メモ', 'textarea') ~ '^[0-9a-f-]{36}$', 'true');
select test.check('cr_writer_denied',   test.mk(:'wr',  :'S1', 'Account', 'X1__c', 'x', 'text'), 'error:42501');
select test.check('cr_reader_denied',   test.mk(:'ro',  :'S1', 'Account', 'X1__c', 'x', 'text'), 'error:42501');
select test.check('cr_member_denied',   test.mk(:'mem', :'S1', 'Account', 'X1__c', 'x', 'text'), 'error:42501');
select test.check('cr_client_denied',   test.mk(:'cl',  :'S1', 'Account', 'X1__c', 'x', 'text'), 'error:42501');
select test.check('cr_other_org_denied', test.mk(:'o2', :'S1', 'Account', 'X1__c', 'x', 'text'), 'error:42501');
select test.check('cr_other_space_admin_denied', test.mk(:'s2adm', :'S1', 'Account', 'X1__c', 'x', 'text'), 'error:42501');
select test.check('cr_unknown_space_denied', test.mk(:'sadm', :'NONE', 'Account', 'X1__c', 'x', 'text'), 'error:42501');
select test.check('cr_anon_denied', test.as('anon', null, format(
  'select (public.rpc_crm_custom_field_def_create(%L::uuid, ''Account'', ''X1__c'', ''x'', ''text'', ''[]''::jsonb)).id::text', :'S1')), 'error:42501');
select test.check('cr_no_user_denied', test.as('authenticated', null, format(
  'select (public.rpc_crm_custom_field_def_create(%L::uuid, ''Account'', ''X1__c'', ''x'', ''text'', ''[]''::jsonb)).id::text', :'S1')), 'error:42501');
-- 二要素認証を登録済みの人は、確認（aal2）が済んでいないと作れない
select test.check('cr_mfa_aal1_denied', test.mk(:'madm', :'S1', 'Account', 'Mfa1__c', 'x', 'text', '[]', 'aal1'), 'error:42501');
select test.check('cr_mfa_aal2_ok', test.mk(:'madm', :'S1', 'Account', 'Mfa1__c', 'x', 'text', '[]', 'aal2') ~ '^[0-9a-f-]{36}$', 'true');
select test.check('cr_nothing_written_when_denied', test.pg(format(
  'select count(*) from public.crm_custom_field_defs where space_id = %L and lower(api_name) = ''x1__c''', :'S1')), '0');
-- 戻りは行（id・api_name・並び順）
select test.check('cr_returns_row', test.as('authenticated', :'sadm', format(
  'select (r).api_name || ''/'' || (r).label || ''/'' || (r).data_type || ''/'' || (r).sobject from (select public.rpc_crm_custom_field_def_create(%L::uuid, ''Contact'', ''Dept__c'', ''部署'', ''text'', null) as r) q', :'S1')),
  'Dept__c/部署/text/Contact');
select test.check('cr_created_by', test.pg(format(
  'select created_by::text from public.crm_custom_field_defs where id = %L::uuid', test.defid(:'S1', 'Account', 'Rank__c'))), :'sadm');
select test.check('cr_org_from_space', test.pg(format(
  'select org_id::text from public.crm_custom_field_defs where id = %L::uuid', test.defid(:'S1', 'Account', 'Rank__c'))), :'O1');

-- 並び順: 同じ space・種類で 1, 2, ...（最後に足す）
select test.check('cr_sort_first',  test.pg(format('select sort_order::text from public.crm_custom_field_defs where id = %L::uuid', test.defid(:'S1', 'Account', 'Rank__c'))), '1');
select test.check('cr_sort_second', test.pg(format('select sort_order::text from public.crm_custom_field_defs where id = %L::uuid', test.defid(:'S1', 'Account', 'Owner_Memo__c'))), '2');
select test.check('cr_sort_per_sobject', test.pg(format('select sort_order::text from public.crm_custom_field_defs where id = %L::uuid', test.defid(:'S1', 'Contact', 'Dept__c'))), '1');

-- API 名の形
select test.check('nm_no_suffix',        test.mk(:'sadm', :'S1', 'Lead', 'Rank', 'x', 'text'), 'error:22023');
select test.check('nm_only_suffix',      test.mk(:'sadm', :'S1', 'Lead', '__c', 'x', 'text'), 'error:22023');
select test.check('nm_starts_digit',     test.mk(:'sadm', :'S1', 'Lead', '1Rank__c', 'x', 'text'), 'error:22023');
select test.check('nm_starts_underscore', test.mk(:'sadm', :'S1', 'Lead', '_Rank__c', 'x', 'text'), 'error:22023');
select test.check('nm_double_underscore_inside', test.mk(:'sadm', :'S1', 'Lead', 'Ra__nk__c', 'x', 'text'), 'error:22023');
select test.check('nm_trailing_underscore', test.mk(:'sadm', :'S1', 'Lead', 'Rank___c', 'x', 'text'), 'error:22023');
select test.check('nm_upper_suffix',     test.mk(:'sadm', :'S1', 'Lead', 'Rank__C', 'x', 'text'), 'error:22023');
select test.check('nm_space_inside',     test.mk(:'sadm', :'S1', 'Lead', 'Ra nk__c', 'x', 'text'), 'error:22023');
select test.check('nm_leading_space',    test.mk(:'sadm', :'S1', 'Lead', ' Rank__c', 'x', 'text'), 'error:22023');
select test.check('nm_japanese',         test.mk(:'sadm', :'S1', 'Lead', 'ランク__c', 'x', 'text'), 'error:22023');
select test.check('nm_null',             test.as('authenticated', :'sadm', format('select (public.rpc_crm_custom_field_def_create(%L::uuid, ''Lead'', null, ''x'', ''text'', null)).id::text', :'S1')), 'error:22023');
select test.check('nm_41_chars',  test.mk(:'sadm', :'S1', 'Lead', repeat('a', 38) || '__c', 'x', 'text'), 'error:22023');
select test.check('nm_40_chars_ok', test.mk(:'sadm', :'S1', 'Lead', repeat('a', 37) || '__c', 'x', 'text') ~ '^[0-9a-f-]{36}$', 'true');
select test.check('nm_single_letter_ok', test.mk(:'sadm', :'S1', 'Lead', 'A__c', 'x', 'text') ~ '^[0-9a-f-]{36}$', 'true');
select test.check('nm_single_underscores_ok', test.mk(:'sadm', :'S1', 'Lead', 'A_b_C1__c', 'x', 'text') ~ '^[0-9a-f-]{36}$', 'true');

-- 予約名（TaskApp が列に持つ __c の項目と SfId__c・TaskApp_Id__c）。大文字小文字を区別しない
select test.check('rs_name_kana',   test.mk(:'sadm', :'S1', 'Account', 'NameKana__c', 'x', 'text'), 'error:22023');
select test.check('rs_name_kana_lower', test.mk(:'sadm', :'S1', 'Account', 'namekana__c', 'x', 'text'), 'error:22023');
select test.check('rs_corporate',   test.mk(:'sadm', :'S1', 'Account', 'CorporateNumber__c', 'x', 'text'), 'error:22023');
select test.check('rs_archived',    test.mk(:'sadm', :'S1', 'Account', 'ARCHIVEDAT__c', 'x', 'text'), 'error:22023');
select test.check('rs_last_kana',   test.mk(:'sadm', :'S1', 'Contact', 'LastNameKana__c', 'x', 'text'), 'error:22023');
select test.check('rs_first_kana',  test.mk(:'sadm', :'S1', 'Lead', 'FirstNameKana__c', 'x', 'text'), 'error:22023');
select test.check('rs_company_kana', test.mk(:'sadm', :'S1', 'Lead', 'CompanyKana__c', 'x', 'text'), 'error:22023');
select test.check('rs_is_post_win', test.mk(:'sadm', :'S1', 'Task', 'IsPostWin__c', 'x', 'checkbox'), 'error:22023');
select test.check('rs_is_default',  test.mk(:'sadm', :'S1', 'Task', 'IsDefault__c', 'x', 'checkbox'), 'error:22023');
select test.check('rs_sf_id',       test.mk(:'sadm', :'S1', 'Account', 'SfId__c', 'x', 'text'), 'error:22023');
select test.check('rs_sf_id_lower', test.mk(:'sadm', :'S1', 'Account', 'sfid__c', 'x', 'text'), 'error:22023');
select test.check('rs_taskapp_id',  test.mk(:'sadm', :'S1', 'Account', 'TaskApp_Id__c', 'x', 'text'), 'error:22023');
select test.check('rs_not_reserved_prefix_ok', test.mk(:'sadm', :'S1', 'Account', 'NameKana2__c', 'x', 'text') ~ '^[0-9a-f-]{36}$', 'true');

-- 重複（space・種類・小文字の API 名）
select test.check('dup_same',  test.mk(:'sadm', :'S1', 'Account', 'Rank__c', '別のランク', 'text'), 'error:23505');
select test.check('dup_case',  test.mk(:'sadm', :'S1', 'Account', 'rank__c', '別のランク', 'text'), 'error:23505');
select test.check('dup_other_sobject_ok', test.mk(:'sadm', :'S1', 'Contact', 'Rank__c', 'ランク', 'text') ~ '^[0-9a-f-]{36}$', 'true');
select test.check('dup_other_space_ok', test.mk(:'s2adm', :'S2', 'Account', 'Rank__c', 'ランク', 'text') ~ '^[0-9a-f-]{36}$', 'true');

-- 表示名（trim して 1〜80 文字）
select test.check('lb_empty',   test.mk(:'sadm', :'S1', 'Task', 'Lb1__c', '', 'text'), 'error:22023');
select test.check('lb_spaces',  test.mk(:'sadm', :'S1', 'Task', 'Lb1__c', E'  　 ', 'text'), 'error:22023');
select test.check('lb_null',    test.as('authenticated', :'sadm', format('select (public.rpc_crm_custom_field_def_create(%L::uuid, ''Task'', ''Lb1__c'', null, ''text'', null)).id::text', :'S1')), 'error:22023');
select test.check('lb_81',      test.mk(:'sadm', :'S1', 'Task', 'Lb1__c', repeat('あ', 81), 'text'), 'error:22023');
select test.check('lb_80_ok',   test.mk(:'sadm', :'S1', 'Task', 'Lb2__c', repeat('あ', 80), 'text') ~ '^[0-9a-f-]{36}$', 'true');
select test.check('lb_trimmed', test.as('authenticated', :'sadm', format(
  'select (r).label from (select public.rpc_crm_custom_field_def_create(%L::uuid, ''Task'', ''Lb3__c'', %L, ''text'', null) as r) q', :'S1', '  前後の空白  ')), '前後の空白');

-- 種類と型
select test.check('ty_sobject_event',  test.mk(:'sadm', :'S1', 'Event', 'Ty1__c', 'x', 'text'), 'error:22023');
select test.check('ty_sobject_lower',  test.mk(:'sadm', :'S1', 'account', 'Ty1__c', 'x', 'text'), 'error:22023');
select test.check('ty_sobject_null',   test.as('authenticated', :'sadm', format('select (public.rpc_crm_custom_field_def_create(%L::uuid, null, ''Ty1__c'', ''x'', ''text'', null)).id::text', :'S1')), 'error:22023');
select test.check('ty_data_type_bad',  test.mk(:'sadm', :'S1', 'Account', 'Ty1__c', 'x', 'integer'), 'error:22023');
select test.check('ty_data_type_null', test.as('authenticated', :'sadm', format('select (public.rpc_crm_custom_field_def_create(%L::uuid, ''Account'', ''Ty1__c'', ''x'', null, null)).id::text', :'S1')), 'error:22023');
select test.check('ty_all_types_ok', (
  select count(*) filter (where test.mk(:'sadm', :'S1', 'Opportunity', 'Ty_' || t || '__c', t, case when t = 'picklist' then 'picklist' else t end,
                                        case when t = 'picklist' then '["a"]' else '[]' end) ~ '^[0-9a-f-]{36}$')::text
    from unnest(array['text','textarea','number','currency','percent','date','datetime','checkbox','picklist','email','phone','url']) t), '12');

-- 選択肢（picklist のとき 1〜200 個・重複なし・各 1〜255 文字・文字だけ。ほかの型では空）
select test.check('pk_required',   test.mk(:'sadm', :'S1', 'Account', 'Pk1__c', 'x', 'picklist', '[]'), 'error:22023');
select test.check('pk_null',       test.as('authenticated', :'sadm', format('select (public.rpc_crm_custom_field_def_create(%L::uuid, ''Account'', ''Pk1__c'', ''x'', ''picklist'', null)).id::text', :'S1')), 'error:22023');
select test.check('pk_not_array',  test.mk(:'sadm', :'S1', 'Account', 'Pk1__c', 'x', 'picklist', '{"a":1}'), 'error:22023');
select test.check('pk_not_string', test.mk(:'sadm', :'S1', 'Account', 'Pk1__c', 'x', 'picklist', '["a", 1]'), 'error:22023');
select test.check('pk_null_item',  test.mk(:'sadm', :'S1', 'Account', 'Pk1__c', 'x', 'picklist', '["a", null]'), 'error:22023');
select test.check('pk_empty_item', test.mk(:'sadm', :'S1', 'Account', 'Pk1__c', 'x', 'picklist', '["a", ""]'), 'error:22023');
select test.check('pk_blank_item', test.mk(:'sadm', :'S1', 'Account', 'Pk1__c', 'x', 'picklist', '["a", "  "]'), 'error:22023');
select test.check('pk_duplicate',  test.mk(:'sadm', :'S1', 'Account', 'Pk1__c', 'x', 'picklist', '["a", "b", "a"]'), 'error:22023');
select test.check('pk_duplicate_after_trim', test.mk(:'sadm', :'S1', 'Account', 'Pk1__c', 'x', 'picklist', '["a", " a "]'), 'error:22023');
select test.check('pk_256_chars',  test.mk(:'sadm', :'S1', 'Account', 'Pk1__c', 'x', 'picklist', jsonb_build_array(repeat('a', 256))::text), 'error:22023');
select test.check('pk_255_chars_ok', test.mk(:'sadm', :'S1', 'Account', 'Pk2__c', 'x', 'picklist', jsonb_build_array(repeat('a', 255))::text) ~ '^[0-9a-f-]{36}$', 'true');
select test.check('pk_201_items',  test.mk(:'sadm', :'S1', 'Account', 'Pk1__c', 'x', 'picklist', (select jsonb_agg('v' || g)::text from generate_series(1, 201) g)), 'error:22023');
select test.check('pk_200_items_ok', test.mk(:'sadm', :'S1', 'Account', 'Pk3__c', 'x', 'picklist', (select jsonb_agg('v' || g)::text from generate_series(1, 200) g)) ~ '^[0-9a-f-]{36}$', 'true');
select test.check('pk_values_not_for_text', test.mk(:'sadm', :'S1', 'Account', 'Pk1__c', 'x', 'text', '["a"]'), 'error:22023');
select test.check('pk_empty_array_for_text_ok', test.mk(:'sadm', :'S1', 'Account', 'Pk4__c', 'x', 'text', '[]') ~ '^[0-9a-f-]{36}$', 'true');
select test.check('pk_stored_trimmed_in_order', test.as('authenticated', :'sadm', format(
  'select (r).picklist_values::text from (select public.rpc_crm_custom_field_def_create(%L::uuid, ''Account'', ''Pk5__c'', ''x'', ''picklist'', %L::jsonb) as r) q', :'S1', '[" 見込み ", "商談中", "受注"]')),
  '["見込み", "商談中", "受注"]');
select test.check('pk_text_stored_empty', test.pg(format('select picklist_values::text from public.crm_custom_field_defs where id = %L::uuid',
  test.defid(:'S1', 'Account', 'Rank__c'))), '[]');

-- 1 つの space・種類あたり 100 個まで（Task は上で 2 つ作った）
select test.check('lim_fill', test.pg(format(
  'insert into public.crm_custom_field_defs (space_id, org_id, sobject, api_name, label, data_type, sort_order)
   select %L::uuid, %L::uuid, ''Lead'', ''Lim'' || g || ''__c'', ''上限'' || g, ''text'', 100 + g from generate_series(1, 100 - (select count(*) from public.crm_custom_field_defs where space_id = %L::uuid and sobject = ''Lead'')::int) g',
  :'S1', :'O1', :'S1')), 'rows:97');
select test.check('lim_count_100', test.pg(format('select count(*) from public.crm_custom_field_defs where space_id = %L::uuid and sobject = ''Lead''', :'S1')), '100');
select test.check('lim_101st_denied', test.mk(:'sadm', :'S1', 'Lead', 'Over__c', 'x', 'text'), 'error:22023');
select test.check('lim_other_sobject_ok', test.mk(:'sadm', :'S1', 'Task', 'Lim_ok__c', 'x', 'text') ~ '^[0-9a-f-]{36}$', 'true');
select test.check('lim_other_space_ok', test.mk(:'s2adm', :'S2', 'Lead', 'Over__c', 'x', 'text') ~ '^[0-9a-f-]{36}$', 'true');

-- -----------------------------------------------------------------------------
-- 3) 読む
-- -----------------------------------------------------------------------------
select test.check('rd_writer_sees_s1', test.as('authenticated', :'wr', format('select count(*) from public.crm_custom_field_defs where space_id = %L::uuid and sobject = ''Contact''', :'S1')), '2');
select test.check('rd_reader_sees_s1', test.as('authenticated', :'ro', format('select count(*) from public.crm_custom_field_defs where space_id = %L::uuid and sobject = ''Contact''', :'S1')), '2');
select test.check('rd_admin_without_check_sees_nothing', test.as('authenticated', :'own', 'select count(*) from public.crm_custom_field_defs'), '0');
select test.check('rd_member_without_check_sees_nothing', test.as('authenticated', :'mem', 'select count(*) from public.crm_custom_field_defs'), '0');
select test.check('rd_client_sees_nothing', test.as('authenticated', :'cl', 'select count(*) from public.crm_custom_field_defs'), '0');
select test.check('rd_other_org_sees_nothing', test.as('authenticated', :'o2', 'select count(*) from public.crm_custom_field_defs'), '0');
select test.check('rd_other_space_hidden', test.as('authenticated', :'wr', format('select count(*) from public.crm_custom_field_defs where space_id = %L::uuid', :'S2')), '0');
select test.check('rd_other_space_admin_without_check_hidden', test.as('authenticated', :'s2adm', 'select count(*) from public.crm_custom_field_defs'), '0');
select test.check('rd_anon_denied', test.as('anon', null, 'select count(*) from public.crm_custom_field_defs'), 'error:42501');
select test.check('rd_service_role_reads', test.as('service_role', null, format('select count(*) from public.crm_custom_field_defs where space_id = %L::uuid and sobject = ''Contact''', :'S1')), '2');

-- 表への直接の書き込みはできない（書くのは関数だけ）
select test.check('wr_insert_denied', test.as('authenticated', :'sadm', format(
  'insert into public.crm_custom_field_defs (space_id, org_id, sobject, api_name, label, data_type, sort_order) values (%L::uuid, %L::uuid, ''Account'', ''Direct__c'', ''x'', ''text'', 1)', :'S1', :'O1')), 'error:42501');
select test.check('wr_update_denied', test.as('authenticated', :'sadm', format(
  'update public.crm_custom_field_defs set label = ''書き換え'' where id = %L::uuid', test.defid(:'S1', 'Account', 'Rank__c'))), 'error:42501');
select test.check('wr_delete_denied', test.as('authenticated', :'sadm', format(
  'delete from public.crm_custom_field_defs where id = %L::uuid', test.defid(:'S1', 'Account', 'Rank__c'))), 'error:42501');
select test.check('wr_label_unchanged', test.pg(format('select label from public.crm_custom_field_defs where id = %L::uuid', test.defid(:'S1', 'Account', 'Rank__c'))), 'ランク');
select test.check('wr_service_role_cannot_write', test.as('service_role', null, format(
  'insert into public.crm_custom_field_defs (space_id, org_id, sobject, api_name, label, data_type, sort_order) values (%L::uuid, %L::uuid, ''Account'', ''Direct__c'', ''x'', ''text'', 1)', :'S1', :'O1')), 'error:42501');

-- -----------------------------------------------------------------------------
-- 4) 直す（表示名・選択肢・並び順だけ。API 名と型は変えられない）
-- -----------------------------------------------------------------------------
select test.check('up_setup_picklist', test.mk(:'sadm', :'S1', 'Account', 'Phase__c', 'フェーズ', 'picklist', '["a","b"]') ~ '^[0-9a-f-]{36}$', 'true');
select test.check('up_label', test.as('authenticated', :'sadm', format(
  'select (public.rpc_crm_custom_field_def_update(%L::uuid, %L, null, null)).label', test.defid(:'S1', 'Account', 'Rank__c'), '  顧客ランク ')), '顧客ランク');
select test.check('up_label_other_columns_unchanged', test.pg(format(
  'select api_name || ''/'' || data_type || ''/'' || sort_order from public.crm_custom_field_defs where id = %L::uuid', test.defid(:'S1', 'Account', 'Rank__c'))), 'Rank__c/text/1');
select test.check('up_updated_by', test.pg(format('select updated_by::text from public.crm_custom_field_defs where id = %L::uuid', test.defid(:'S1', 'Account', 'Rank__c'))), :'sadm');
select test.check('up_sort_order', test.as('authenticated', :'sadm', format(
  'select (public.rpc_crm_custom_field_def_update(%L::uuid, null, null, 7)).sort_order::text', test.defid(:'S1', 'Account', 'Rank__c'))), '7');
select test.check('up_sort_order_keeps_label', test.pg(format('select label from public.crm_custom_field_defs where id = %L::uuid', test.defid(:'S1', 'Account', 'Rank__c'))), '顧客ランク');
select test.check('up_picklist', test.as('authenticated', :'sadm', format(
  'select (public.rpc_crm_custom_field_def_update(%L::uuid, null, %L::jsonb, null)).picklist_values::text', test.defid(:'S1', 'Account', 'Phase__c'), '[" b ", "c", "d"]')), '["b", "c", "d"]');
select test.check('up_picklist_empty_denied', test.as('authenticated', :'sadm', format(
  'select (public.rpc_crm_custom_field_def_update(%L::uuid, null, ''[]''::jsonb, null)).id::text', test.defid(:'S1', 'Account', 'Phase__c'))), 'error:22023');
select test.check('up_picklist_duplicate_denied', test.as('authenticated', :'sadm', format(
  'select (public.rpc_crm_custom_field_def_update(%L::uuid, null, ''["a","a"]''::jsonb, null)).id::text', test.defid(:'S1', 'Account', 'Phase__c'))), 'error:22023');
select test.check('up_picklist_too_many_denied', test.as('authenticated', :'sadm', format(
  'select (public.rpc_crm_custom_field_def_update(%L::uuid, null, %L::jsonb, null)).id::text', test.defid(:'S1', 'Account', 'Phase__c'), (select jsonb_agg('v' || g)::text from generate_series(1, 201) g))), 'error:22023');
select test.check('up_picklist_unchanged_after_denied', test.pg(format('select picklist_values::text from public.crm_custom_field_defs where id = %L::uuid', test.defid(:'S1', 'Account', 'Phase__c'))), '["b", "c", "d"]');
select test.check('up_values_not_for_text', test.as('authenticated', :'sadm', format(
  'select (public.rpc_crm_custom_field_def_update(%L::uuid, null, ''["x"]''::jsonb, null)).id::text', test.defid(:'S1', 'Account', 'Rank__c'))), 'error:22023');
select test.check('up_empty_values_for_text_ok', test.as('authenticated', :'sadm', format(
  'select (public.rpc_crm_custom_field_def_update(%L::uuid, null, ''[]''::jsonb, null)).id::text', test.defid(:'S1', 'Account', 'Rank__c'))) ~ '^[0-9a-f-]{36}$', 'true');
select test.check('up_label_empty_denied', test.as('authenticated', :'sadm', format(
  'select (public.rpc_crm_custom_field_def_update(%L::uuid, '' '', null, null)).id::text', test.defid(:'S1', 'Account', 'Rank__c'))), 'error:22023');
select test.check('up_label_81_denied', test.as('authenticated', :'sadm', format(
  'select (public.rpc_crm_custom_field_def_update(%L::uuid, %L, null, null)).id::text', test.defid(:'S1', 'Account', 'Rank__c'), repeat('あ', 81))), 'error:22023');
select test.check('up_writer_denied', test.as('authenticated', :'wr', format(
  'select (public.rpc_crm_custom_field_def_update(%L::uuid, ''x'', null, null)).id::text', test.defid(:'S1', 'Account', 'Rank__c'))), 'error:42501');
select test.check('up_member_denied', test.as('authenticated', :'mem', format(
  'select (public.rpc_crm_custom_field_def_update(%L::uuid, ''x'', null, null)).id::text', test.defid(:'S1', 'Account', 'Rank__c'))), 'error:42501');
select test.check('up_other_space_admin_denied', test.as('authenticated', :'s2adm', format(
  'select (public.rpc_crm_custom_field_def_update(%L::uuid, ''x'', null, null)).id::text', test.defid(:'S1', 'Account', 'Rank__c'))), 'error:42501');
select test.check('up_unknown_id_denied', test.as('authenticated', :'sadm', format(
  'select (public.rpc_crm_custom_field_def_update(%L::uuid, ''x'', null, null)).id::text', :'NONE')), 'error:42501');
select test.check('up_anon_denied', test.as('anon', null, format(
  'select (public.rpc_crm_custom_field_def_update(%L::uuid, ''x'', null, null)).id::text', test.defid(:'S1', 'Account', 'Rank__c'))), 'error:42501');
select test.check('up_mfa_aal1_denied', test.as('authenticated', :'madm', format(
  'select (public.rpc_crm_custom_field_def_update(%L::uuid, ''x'', null, null)).id::text', test.defid(:'S1', 'Account', 'Rank__c'))), 'error:42501');
-- api_name と data_type を渡す口が無い
select test.check('up_no_api_name_arg', (
  select count(*)::text from pg_proc p where p.proname = 'rpc_crm_custom_field_def_update' and p.pronamespace = 'public'::regnamespace
     and (select count(*) from unnest(p.proargnames) n where n in ('p_api_name', 'p_data_type', 'p_sobject', 'p_space')) > 0), '0');
select test.check('up_still_same_name_and_type', test.pg(format(
  'select api_name || ''/'' || data_type from public.crm_custom_field_defs where id = %L::uuid', test.defid(:'S1', 'Account', 'Rank__c'))), 'Rank__c/text');

-- -----------------------------------------------------------------------------
-- 5) 消す（定義だけ。行の custom_fields の値は残る）
-- -----------------------------------------------------------------------------
select test.check('del_setup_value', test.pg(format(
  'update public.crm_accounts set custom_fields = ''{"Rank__c":"A","Other__c":"x"}''::jsonb where id = %L::uuid', :'A1')), 'rows:1');
select test.check('del_writer_denied', test.as('authenticated', :'wr', format(
  'select public.rpc_crm_custom_field_def_delete(%L::uuid)::text', test.defid(:'S1', 'Account', 'Rank__c'))), 'error:42501');
select test.check('del_member_denied', test.as('authenticated', :'mem', format(
  'select public.rpc_crm_custom_field_def_delete(%L::uuid)::text', test.defid(:'S1', 'Account', 'Rank__c'))), 'error:42501');
select test.check('del_other_space_admin_denied', test.as('authenticated', :'s2adm', format(
  'select public.rpc_crm_custom_field_def_delete(%L::uuid)::text', test.defid(:'S1', 'Account', 'Rank__c'))), 'error:42501');
select test.check('del_unknown_id_denied', test.as('authenticated', :'sadm', format(
  'select public.rpc_crm_custom_field_def_delete(%L::uuid)::text', :'NONE')), 'error:42501');
select test.check('del_anon_denied', test.as('anon', null, format(
  'select public.rpc_crm_custom_field_def_delete(%L::uuid)::text', test.defid(:'S1', 'Account', 'Rank__c'))), 'error:42501');
select test.check('del_mfa_aal1_denied', test.as('authenticated', :'madm', format(
  'select public.rpc_crm_custom_field_def_delete(%L::uuid)::text', test.defid(:'S1', 'Account', 'Rank__c'))), 'error:42501');
select test.check('del_still_there', test.pg(format('select count(*) from public.crm_custom_field_defs where id = %L::uuid', test.defid(:'S1', 'Account', 'Rank__c'))), '1');
select test.check('del_ok', test.as('authenticated', :'sadm', format(
  'select public.rpc_crm_custom_field_def_delete(%L::uuid)::text', test.defid(:'S1', 'Account', 'Rank__c'))), '');
select test.check('del_def_gone', test.defid(:'S1', 'Account', 'Rank__c'), 'none');
select test.check('del_values_stay', test.cf('crm_accounts', :'A1'), '{"Rank__c": "A", "Other__c": "x"}');
select test.check('del_again_denied', test.as('authenticated', :'sadm', format(
  'select public.rpc_crm_custom_field_def_delete(%L::uuid)::text', :'NONE')), 'error:42501');
-- 消したあとは同じ API 名を作り直せる（今の値はそのまま使える）
select test.check('del_recreate_ok', test.mk(:'sadm', :'S1', 'Account', 'Rank__c', 'ランク', 'text') ~ '^[0-9a-f-]{36}$', 'true');
-- 別の space の定義は消えていない
select test.check('del_other_space_untouched', test.pg(format('select count(*) from public.crm_custom_field_defs where space_id = %L::uuid and sobject = ''Account''', :'S2')), '1');

-- -----------------------------------------------------------------------------
-- 6) 値の検査（crm_merge_custom_fields）
--   定義のあるキーだけ型を確かめる。定義の無いキーは今までどおり通す。null は消す。
-- -----------------------------------------------------------------------------
select test.check('mv_defs_setup', (
  select count(*) filter (where test.mk(:'sadm', :'S1', 'Account', d.api, d.api, d.t, d.pk) ~ '^[0-9a-f-]{36}$')::text
    from (values ('Vtext__c','text','[]'), ('Vtextarea__c','textarea','[]'), ('Vnumber__c','number','[]'), ('Vcurrency__c','currency','[]'),
                 ('Vpercent__c','percent','[]'), ('Vdate__c','date','[]'), ('Vdatetime__c','datetime','[]'), ('Vcheckbox__c','checkbox','[]'),
                 ('Vpicklist__c','picklist','["A","B 社"]'), ('Vemail__c','email','[]'), ('Vphone__c','phone','[]'), ('Vurl__c','url','[]')) d(api, t, pk)), '12');

select test.check('mv_text_ok', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Vtext__c":"abc"}'), 'ok');
select test.check('mv_text_saved', test.pg(format('select custom_fields->>''Vtext__c'' from public.crm_accounts where id = %L::uuid', :'A1')), 'abc');
select test.check('mv_text_number_rejected', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Vtext__c":12}'), 'error:22023');
select test.check('mv_text_bool_rejected', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Vtext__c":true}'), 'error:22023');
select test.check('mv_text_object_rejected', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Vtext__c":{"a":1}}'), 'error:22023');
select test.check('mv_text_array_rejected', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Vtext__c":["a"]}'), 'error:22023');
select test.check('mv_text_255_ok', test.setv('authenticated', :'wr', 'Account', :'A1', jsonb_build_object('Vtext__c', repeat('あ', 255))::text), 'ok');
select test.check('mv_text_256_rejected', test.setv('authenticated', :'wr', 'Account', :'A1', jsonb_build_object('Vtext__c', repeat('あ', 256))::text), 'error:22023');
select test.check('mv_text_empty_ok', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Vtext__c":""}'), 'ok');
select test.check('mv_rejected_leaves_value', test.pg(format('select char_length(custom_fields->>''Vtext__c'')::text from public.crm_accounts where id = %L::uuid', :'A1')), '0');
select test.check('mv_textarea_32768_ok', test.setv('authenticated', :'wr', 'Account', :'A1', jsonb_build_object('Vtextarea__c', repeat('a', 32768))::text), 'ok');
select test.check('mv_textarea_32769_rejected', test.setv('authenticated', :'wr', 'Account', :'A1', jsonb_build_object('Vtextarea__c', repeat('a', 32769))::text), 'error:22023');
select test.check('mv_email_ok', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Vemail__c":"a@example.com"}'), 'ok');
select test.check('mv_email_number_rejected', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Vemail__c":1}'), 'error:22023');
select test.check('mv_phone_ok', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Vphone__c":"03-1234-5678"}'), 'ok');
select test.check('mv_phone_number_rejected', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Vphone__c":123}'), 'error:22023');
select test.check('mv_url_ok', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Vurl__c":"https://example.com/a?b=1"}'), 'ok');
select test.check('mv_url_bool_rejected', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Vurl__c":false}'), 'error:22023');
select test.check('mv_number_int_ok', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Vnumber__c":12}'), 'ok');
select test.check('mv_number_decimal_ok', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Vnumber__c":-12.5}'), 'ok');
select test.check('mv_number_string_rejected', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Vnumber__c":"12"}'), 'error:22023');
select test.check('mv_number_bool_rejected', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Vnumber__c":true}'), 'error:22023');
select test.check('mv_currency_ok', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Vcurrency__c":1500000}'), 'ok');
select test.check('mv_currency_string_rejected', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Vcurrency__c":"1500000"}'), 'error:22023');
select test.check('mv_percent_ok', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Vpercent__c":33.3}'), 'ok');
select test.check('mv_percent_string_rejected', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Vpercent__c":"33"}'), 'error:22023');
select test.check('mv_checkbox_true_ok', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Vcheckbox__c":true}'), 'ok');
select test.check('mv_checkbox_false_ok', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Vcheckbox__c":false}'), 'ok');
select test.check('mv_checkbox_string_rejected', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Vcheckbox__c":"true"}'), 'error:22023');
select test.check('mv_checkbox_number_rejected', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Vcheckbox__c":1}'), 'error:22023');
select test.check('mv_date_ok', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Vdate__c":"2026-10-05"}'), 'ok');
select test.check('mv_date_leap_ok', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Vdate__c":"2028-02-29"}'), 'ok');
select test.check('mv_date_not_real_rejected', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Vdate__c":"2026-02-30"}'), 'error:22023');
select test.check('mv_date_not_leap_rejected', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Vdate__c":"2026-02-29"}'), 'error:22023');
select test.check('mv_date_slash_rejected', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Vdate__c":"2026/10/05"}'), 'error:22023');
select test.check('mv_date_month13_rejected', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Vdate__c":"2026-13-01"}'), 'error:22023');
select test.check('mv_date_with_time_rejected', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Vdate__c":"2026-10-05T09:00:00Z"}'), 'error:22023');
select test.check('mv_date_word_rejected', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Vdate__c":"today"}'), 'error:22023');
select test.check('mv_date_number_rejected', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Vdate__c":20261005}'), 'error:22023');
select test.check('mv_datetime_offset_ok', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Vdatetime__c":"2026-10-05T09:00:00+09:00"}'), 'ok');
select test.check('mv_datetime_z_ok', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Vdatetime__c":"2026-10-05T00:00:00.000Z"}'), 'ok');
select test.check('mv_datetime_date_only_ok', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Vdatetime__c":"2026-10-05"}'), 'ok');
select test.check('mv_datetime_garbage_rejected', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Vdatetime__c":"あした"}'), 'error:22023');
select test.check('mv_datetime_now_rejected', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Vdatetime__c":"now"}'), 'error:22023');
select test.check('mv_datetime_infinity_rejected', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Vdatetime__c":"infinity"}'), 'error:22023');
select test.check('mv_datetime_bad_hour_rejected', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Vdatetime__c":"2026-10-05T25:00:00Z"}'), 'error:22023');
select test.check('mv_datetime_number_rejected', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Vdatetime__c":1790000000}'), 'error:22023');
select test.check('mv_picklist_ok', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Vpicklist__c":"B 社"}'), 'ok');
select test.check('mv_picklist_other_rejected', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Vpicklist__c":"C"}'), 'error:22023');
select test.check('mv_picklist_case_rejected', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Vpicklist__c":"a"}'), 'error:22023');
select test.check('mv_picklist_number_rejected', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Vpicklist__c":1}'), 'error:22023');
select test.check('mv_picklist_empty_rejected', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Vpicklist__c":""}'), 'error:22023');

-- メッセージに API 名と理由が入る（crm_upsert がそのまま返す）
select test.check('mv_message_has_api_name_and_reason', test.errmsg('authenticated', :'wr', format(
  'select public.crm_merge_custom_fields(%L::uuid, ''Account'', %L::uuid, ''{"Vnumber__c":"x"}''::jsonb, null)', :'S1', :'A1')),
  'custom_field_invalid: Vnumber__c: 数で渡してください');
select test.check('mv_message_picklist_lists_choices', test.errmsg('authenticated', :'wr', format(
  'select public.crm_merge_custom_fields(%L::uuid, ''Account'', %L::uuid, ''{"Vpicklist__c":"Z"}''::jsonb, null)', :'S1', :'A1')),
  'custom_field_invalid: Vpicklist__c: 選択肢（A / B 社）のどれかにしてください');
-- キーの大文字小文字が違っても、同じ定義で検査する
select test.check('mv_key_case_insensitive_rejected', test.setv('authenticated', :'wr', 'Account', :'A1', '{"vnumber__C":"x"}'), 'error:22023');
select test.check('mv_message_uses_def_api_name', test.errmsg('authenticated', :'wr', format(
  'select public.crm_merge_custom_fields(%L::uuid, ''Account'', %L::uuid, ''{"vnumber__C":"x"}''::jsonb, null)', :'S1', :'A1')),
  'custom_field_invalid: Vnumber__c: 数で渡してください');

-- 1 つでも外れたら、ほかのキーも書かれない
select test.check('mv_atomic_setup', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Vtext__c":"before"}'), 'ok');
select test.check('mv_atomic_rejected', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Vtext__c":"after","Vnumber__c":"x"}'), 'error:22023');
select test.check('mv_atomic_nothing_written', test.pg(format('select custom_fields->>''Vtext__c'' from public.crm_accounts where id = %L::uuid', :'A1')), 'before');

-- null は「消す」と同じ扱い。ほかの項目の値は残る
select test.check('mv_null_removes', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Vtext__c":null}'), 'ok');
select test.check('mv_null_removed_key', test.pg(format('select (custom_fields ? ''Vtext__c'')::text from public.crm_accounts where id = %L::uuid', :'A1')), 'false');
select test.check('mv_null_keeps_other_values', test.pg(format('select (custom_fields->>''Vnumber__c'') || ''/'' || (custom_fields->>''Other__c'') from public.crm_accounts where id = %L::uuid', :'A1')), '-12.5/x');
select test.check('mv_null_and_set_together', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Vnumber__c":null,"Vemail__c":"b@example.com"}'), 'ok');
select test.check('mv_null_and_set_result', test.pg(format('select ((custom_fields ? ''Vnumber__c'')::text) || ''/'' || (custom_fields->>''Vemail__c'') from public.crm_accounts where id = %L::uuid', :'A1')), 'false/b@example.com');
select test.check('mv_remove_list_still_works', test.setv('authenticated', :'wr', 'Account', :'A1', '{}', 'Vemail__c'), 'ok');
select test.check('mv_remove_list_removed', test.pg(format('select (custom_fields ? ''Vemail__c'')::text from public.crm_accounts where id = %L::uuid', :'A1')), 'false');

-- 定義の無いキーは今までどおり通す（取り込みとの互換）。型も自由
select test.check('mv_undefined_key_ok', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Free__c":{"a":[1,2]},"Free2__c":12,"plain":"x"}'), 'ok');
select test.check('mv_undefined_key_saved', test.pg(format('select custom_fields->>''Free2__c'' from public.crm_accounts where id = %L::uuid', :'A1')), '12');
select test.check('mv_undefined_null_ok', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Free2__c":null}'), 'ok');
-- 定義は種類ごと・space ごと。別の種類・別の space の定義は効かない
select test.check('mv_other_sobject_def_ignored', test.setv('authenticated', :'wr', 'Contact', :'C1', '{"Vnumber__c":"文字でよい"}'), 'ok');
select test.check('mv_contact_own_def_applies', test.mk(:'sadm', :'S1', 'Contact', 'Cnum__c', 'x', 'number') ~ '^[0-9a-f-]{36}$', 'true');
select test.check('mv_contact_own_def_rejects', test.setv('authenticated', :'wr', 'Contact', :'C1', '{"Cnum__c":"x"}'), 'error:22023');
select test.check('mv_contact_own_def_ok', test.setv('authenticated', :'wr', 'Contact', :'C1', '{"Cnum__c":3}'), 'ok');
select test.check('mv_s2_def_does_not_apply_in_s1', test.pg(format(
  'insert into public.crm_custom_field_defs (space_id, org_id, sobject, api_name, label, data_type, sort_order) values (%L::uuid, %L::uuid, ''Account'', ''S2only__c'', ''x'', ''number'', 50)', :'S2', :'O1')), 'rows:1');
select test.check('mv_s2_def_ignored', test.setv('authenticated', :'wr', 'Account', :'A1', '{"S2only__c":"文字"}'), 'ok');
-- Lead・Task にも効く
select test.check('mv_task_def_setup', test.mk(:'sadm', :'S1', 'Task', 'Tcb__c', 'x', 'checkbox') ~ '^[0-9a-f-]{36}$', 'true');
select test.check('mv_task_rejected', test.setv('authenticated', :'wr', 'Task', :'T1', '{"Tcb__c":"yes"}'), 'error:22023');
select test.check('mv_task_ok', test.setv('authenticated', :'wr', 'Task', :'T1', '{"Tcb__c":true}'), 'ok');
select test.check('mv_lead_ok', test.setv('authenticated', :'wr', 'Lead', :'L1', '{"Lim1__c":"abc"}'), 'ok');
select test.check('mv_lead_rejected', test.setv('authenticated', :'wr', 'Lead', :'L1', '{"Lim1__c":5}'), 'error:22023');

-- 本人のセッションで呼ぶ（invoker）: 見るだけの人・チェックの無い人は書けない（行が見つからない扱い＝ NULL）
select test.check('mv_reader_cannot_write', test.setv('authenticated', :'ro', 'Account', :'A1', '{"Vtext__c":"x"}'), 'NULL');
select test.check('mv_member_cannot_write', test.setv('authenticated', :'mem', 'Account', :'A1', '{"Vtext__c":"x"}'), 'NULL');
select test.check('mv_client_cannot_write', test.setv('authenticated', :'cl', 'Account', :'A1', '{"Vtext__c":"x"}'), 'NULL');
select test.check('mv_other_org_cannot_write', test.setv('authenticated', :'o2', 'Account', :'A1', '{"Vtext__c":"x"}'), 'NULL');
select test.check('mv_anon_denied', test.setv('anon', null, 'Account', :'A1', '{"Vtext__c":"x"}'), 'error:42501');
select test.check('mv_no_value_written_by_denied', test.pg(format('select (custom_fields ? ''Vtext__c'')::text from public.crm_accounts where id = %L::uuid', :'A1')), 'false');
-- 取引開始済みのリードは、今の条件のまま書けない
select test.check('mv_converted_lead_setup', test.as('service_role', null, format(
  'select (public.rpc_crm_lead_convert_as(%L::uuid, %L::uuid, null, null, false, null, null)->>''account_created'')', :'sadm', :'L1')), 'true');
select test.check('mv_converted_lead_not_writable', test.setv('authenticated', :'wr', 'Lead', :'L1', '{"Lim1__c":"def"}'), 'NULL');
-- service_role（MCP・CLI）にも同じ検査が効く
select test.check('mv_service_role_rejected', test.setv('service_role', null, 'Account', :'A1', '{"Vnumber__c":"x"}'), 'error:22023');
select test.check('mv_service_role_ok', test.setv('service_role', null, 'Account', :'A1', '{"Vnumber__c":7}'), 'ok');
select test.check('mv_service_role_null_removes', test.setv('service_role', null, 'Account', :'A1', '{"Vnumber__c":null}'), 'ok');
select test.check('mv_service_role_removed', test.pg(format('select (custom_fields ? ''Vnumber__c'')::text from public.crm_accounts where id = %L::uuid', :'A1')), 'false');
-- 引数の誤りは今までどおり 22023
select test.check('mv_unsupported_object', test.setv('service_role', null, 'Event', :'A1', '{"x":1}'), 'error:22023');
select test.check('mv_set_not_object', test.as('service_role', null, format(
  'select public.crm_merge_custom_fields(%L::uuid, ''Account'', %L::uuid, ''[1]''::jsonb, null)::text', :'S1', :'A1')), 'error:22023');
-- 同時に別の項目を書いても消えない（足し合わせは DB の中の 1 回の更新）
select test.check('mv_merge_keeps_other_keys_1', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Vtext__c":"t1"}'), 'ok');
select test.check('mv_merge_keeps_other_keys_2', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Vemail__c":"c@example.com"}'), 'ok');
select test.check('mv_merge_keeps_other_keys_result', test.pg(format('select (custom_fields->>''Vtext__c'') || ''/'' || (custom_fields->>''Vemail__c'') from public.crm_accounts where id = %L::uuid', :'A1')), 't1/c@example.com');

-- -----------------------------------------------------------------------------
-- 6b) 値の検査の関数（crm_check_custom_fields）・大文字小文字だけ違うキー・表の trigger・並べ替え
-- -----------------------------------------------------------------------------
create or replace function test.defids(p_space text, p_sobject text, p_rev boolean) returns text language plpgsql as $$
declare v text;
begin
  if to_regclass('public.crm_custom_field_defs') is null then return '{}'; end if;
  execute 'select ''{'' || coalesce(string_agg(id::text, '','' order by case when $3 then -sort_order else sort_order end, id), '''') || ''}'' from public.crm_custom_field_defs where space_id = $1::uuid and sobject = $2'
    into v using p_space, p_sobject, p_rev;
  return v;
end $$;
create or replace function test.reorder(p_uid text, p_space text, p_sobject text, p_ids text, p_aal text default 'aal1') returns text language sql as $$
  select test.as('authenticated', p_uid, format('select count(*)::text from public.rpc_crm_custom_field_def_reorder(%L::uuid, %L, %L::uuid[])', p_space, p_sobject, p_ids), p_aal)
$$;
create or replace function test.chk(p_role text, p_uid text, p_set text, p_sobject text default 'Account') returns text language sql as $$
  select test.as(p_role, p_uid, format('select public.crm_check_custom_fields(%L::uuid, %L, %L::jsonb)::text', 'b1000000-0000-0000-0000-000000000001', p_sobject, p_set))
$$;

-- 検査だけの関数: 何も書かない。外れは 22023
select test.check('ck6_ok', test.chk('authenticated', :'wr', '{"Vnumber__c":5}'), '');
select test.check('ck6_string_rejected', test.chk('authenticated', :'wr', '{"Vnumber__c":"x"}'), 'error:22023');
select test.check('ck6_case_rejected', test.chk('authenticated', :'wr', '{"vnumber__C":"x"}'), 'error:22023');
select test.check('ck6_null_skipped', test.chk('authenticated', :'wr', '{"Vnumber__c":null}'), '');
select test.check('ck6_undefined_ok', test.chk('authenticated', :'wr', '{"Nothing__c":{"a":1}}'), '');
select test.check('ck6_empty_ok', test.chk('authenticated', :'wr', '{}'), '');
select test.check('ck6_set_null_ok', test.as('authenticated', :'wr', format('select public.crm_check_custom_fields(%L::uuid, ''Account'', null)::text', :'S1')), '');
select test.check('ck6_set_array_quiet', test.chk('authenticated', :'wr', '[1]'), '');
select test.check('ck6_service_role_rejected', test.chk('service_role', null, '{"Vnumber__c":"x"}'), 'error:22023');
select test.check('ck6_service_role_ok', test.chk('service_role', null, '{"Vnumber__c":1}'), '');
select test.check('ck6_other_sobject_ignored', test.chk('service_role', null, '{"Vnumber__c":"x"}', 'Contact'), '');
select test.check('ck6_atomic_any_bad', test.chk('service_role', null, '{"Vtext__c":"ok","Vnumber__c":"x"}'), 'error:22023');
select test.check('ck6_message', test.errmsg('service_role', null, format(
  'select public.crm_check_custom_fields(%L::uuid, ''Account'', ''{"vnumber__C":"x"}''::jsonb)', :'S1')),
  'custom_field_invalid: Vnumber__c: 数で渡してください');
select test.check('ck6_priv_authenticated', test.fn_priv('authenticated', 'public.crm_check_custom_fields(uuid,text,jsonb)'), 'true');
select test.check('ck6_priv_service_role', test.fn_priv('service_role', 'public.crm_check_custom_fields(uuid,text,jsonb)'), 'true');
select test.check('ck6_priv_anon', test.fn_priv('anon', 'public.crm_check_custom_fields(uuid,text,jsonb)'), 'false');
select test.check('ck6_priv_public', test.fn_public('public.crm_check_custom_fields(uuid,text,jsonb)'), 'false');
select test.check('ck6_not_definer', (select p.prosecdef::text from pg_proc p where p.oid = to_regprocedure('public.crm_check_custom_fields(uuid,text,jsonb)')), 'false');

-- 大文字小文字だけ違うキー: 定義の名前 1 つにそろえる
select test.check('case_setup', test.pg(format($q$update public.crm_accounts set custom_fields = '{"Vtext__c":"old1","vtext__C":"old2","VTEXT__C":"old3","Free__c":"keep"}'::jsonb where id = %L::uuid$q$, :'A1')), 'rows:1');
select test.check('case_set_one_key', test.setv('authenticated', :'wr', 'Account', :'A1', '{"vTEXT__c":"new"}'), 'ok');
select test.check('case_set_result', test.pg(format($q$select (select string_agg(e.key || '=' || e.value, ',' order by e.key) from jsonb_each_text(custom_fields) e where lower(e.key) = 'vtext__c') from public.crm_accounts where id = %L::uuid$q$, :'A1')), 'Vtext__c=new');
select test.check('case_set_keeps_others', test.pg(format($q$select custom_fields->>'Free__c' from public.crm_accounts where id = %L::uuid$q$, :'A1')), 'keep');
select test.check('case_set_under_def_name', test.setv('authenticated', :'wr', 'Account', :'A1', '{"vnumber__C":3}'), 'ok');
select test.check('case_def_name_saved', test.pg(format($q$select (custom_fields ? 'Vnumber__c')::text || '/' || (custom_fields ? 'vnumber__C')::text from public.crm_accounts where id = %L::uuid$q$, :'A1')), 'true/false');
select test.check('case_remove_setup', test.pg(format($q$update public.crm_accounts set custom_fields = custom_fields || '{"vtext__C":"o2","VTEXT__C":"o3"}'::jsonb where id = %L::uuid$q$, :'A1')), 'rows:1');
select test.check('case_remove_all_variants', test.setv('authenticated', :'wr', 'Account', :'A1', '{}', 'VTEXT__c'), 'ok');
select test.check('case_remove_result', test.pg(format($q$select count(*)::text from public.crm_accounts a, jsonb_object_keys(a.custom_fields) k where a.id = %L::uuid and lower(k) = 'vtext__c'$q$, :'A1')), '0');
select test.check('case_remove_keeps_others', test.pg(format($q$select (custom_fields ? 'Free__c')::text || '/' || (custom_fields ? 'Vnumber__c')::text from public.crm_accounts where id = %L::uuid$q$, :'A1')), 'true/true');
select test.check('case_null_removes_all_variants_setup', test.pg(format($q$update public.crm_accounts set custom_fields = custom_fields || '{"Vtext__c":"a","vtext__C":"b"}'::jsonb where id = %L::uuid$q$, :'A1')), 'rows:1');
select test.check('case_null_removes_all_variants', test.setv('authenticated', :'wr', 'Account', :'A1', '{"VTEXT__C":null}'), 'ok');
select test.check('case_null_result', test.pg(format($q$select count(*)::text from public.crm_accounts a, jsonb_object_keys(a.custom_fields) k where a.id = %L::uuid and lower(k) = 'vtext__c'$q$, :'A1')), '0');
-- 消す→書くの順に 1 回の更新で行う。同じキーを両方に渡したら、書いたほうが残る（検査は表の trigger が行う）
select test.check('case_set_after_remove', test.setv('authenticated', :'wr', 'Account', :'A1', '{"Vtext__c":"x"}', 'vtext__C'), 'ok');
select test.check('case_set_after_remove_result', test.pg(format($q$select (select string_agg(e.key || '=' || e.value, ',' order by e.key) from jsonb_each_text(custom_fields) e where lower(e.key) = 'vtext__c') from public.crm_accounts where id = %L::uuid$q$, :'A1')), 'Vtext__c=x');
select test.check('case_undefined_key_exact', test.setv('authenticated', :'wr', 'Account', :'A1', '{"free2__C":1,"Free2__c":2}'), 'ok');
select test.check('case_undefined_remove_exact', test.setv('authenticated', :'wr', 'Account', :'A1', '{}', 'Free2__c'), 'ok');
select test.check('case_undefined_remove_result', test.pg(format($q$select (custom_fields ? 'free2__C')::text || '/' || (custom_fields ? 'Free2__c')::text from public.crm_accounts a where a.id = %L::uuid$q$, :'A1')), 'true/false');

-- 表の trigger（直接の書き込み・取り込み・MCP の作成でも、定義のあるキーの型を確かめる。変えたキーだけ）
\set A3 '93100000-0000-0000-0000-000000000003'
select test.check('tg_setup', test.pg(format('insert into public.crm_accounts (id, space_id, org_id, name, custom_fields) values (%L,%L,%L,%L,%L::jsonb)', :'A3', :'S1', :'O1', 'trigger の取引先', '{"Vnumber__c":1}')), 'rows:1');
select test.check('tg_update_rejected', test.pg(format($q$update public.crm_accounts set custom_fields = '{"Vnumber__c":"x"}'::jsonb where id = %L::uuid$q$, :'A3')), 'error:22023');
select test.check('tg_update_rejected_unchanged', test.pg(format($q$select (custom_fields->>'Vnumber__c') from public.crm_accounts where id = %L::uuid$q$, :'A3')), '1');
select test.check('tg_update_ok', test.pg(format($q$update public.crm_accounts set custom_fields = '{"Vnumber__c":5,"Nodef__c":{"a":1}}'::jsonb where id = %L::uuid$q$, :'A3')), 'rows:1');
select test.check('tg_update_case_key_rejected', test.pg(format($q$update public.crm_accounts set custom_fields = '{"VNUMBER__C":"x"}'::jsonb where id = %L::uuid$q$, :'A3')), 'error:22023');
select test.check('tg_update_null_value_ok', test.pg(format($q$update public.crm_accounts set custom_fields = '{"Vnumber__c":null}'::jsonb where id = %L::uuid$q$, :'A3')), 'rows:1');
select test.check('tg_other_column_not_checked', test.pg(format($q$update public.crm_accounts set name = '名前だけ変える' where id = %L::uuid$q$, :'A3')), 'rows:1');
-- 定義を後から作ると、前から入っている外れた値が残る。変えていないキーは通し、変えたキーは確かめる
select test.check('tg_legacy_setup', test.pg(format($q$update public.crm_accounts set custom_fields = '{"Late__c":"abc"}'::jsonb where id = %L::uuid$q$, :'A3')), 'rows:1');
select test.check('tg_legacy_def', test.mk(:'sadm', :'S1', 'Account', 'Late__c', '後から', 'number') ~ '^[0-9a-f-]{36}$', 'true');
select test.check('tg_legacy_unchanged_passes', test.pg(format($q$update public.crm_accounts set custom_fields = '{"Late__c":"abc","Other__c":1}'::jsonb where id = %L::uuid$q$, :'A3')), 'rows:1');
select test.check('tg_legacy_same_assignment_passes', test.pg(format('update public.crm_accounts set custom_fields = custom_fields where id = %L::uuid', :'A3')), 'rows:1');
select test.check('tg_legacy_changed_rejected', test.pg(format($q$update public.crm_accounts set custom_fields = '{"Late__c":"xyz"}'::jsonb where id = %L::uuid$q$, :'A3')), 'error:22023');
select test.check('tg_legacy_fixed_ok', test.pg(format($q$update public.crm_accounts set custom_fields = '{"Late__c":9}'::jsonb where id = %L::uuid$q$, :'A3')), 'rows:1');
select test.check('tg_legacy_merge_other_key_ok', test.pg(format($q$update public.crm_accounts set custom_fields = '{"Late__c":"abc"}'::jsonb where id = %L::uuid$q$, :'A3')), 'error:22023');
-- 追加（INSERT）はすべてのキーを確かめる
select test.check('tg_insert_account_rejected', test.pg(format('insert into public.crm_accounts (id, space_id, org_id, name, custom_fields) values (%L,%L,%L,%L,%L::jsonb)', '93100000-0000-0000-0000-0000000000a1', :'S1', :'O1', 'x', '{"Vnumber__c":"x"}')), 'error:22023');
select test.check('tg_insert_account_ok', test.pg(format('insert into public.crm_accounts (id, space_id, org_id, name, custom_fields) values (%L,%L,%L,%L,%L::jsonb)', '93100000-0000-0000-0000-0000000000a2', :'S1', :'O1', 'x', '{"Vnumber__c":3,"Free__c":"s"}')), 'rows:1');
select test.check('tg_insert_contact_rejected', test.pg(format('insert into public.crm_contacts (id, space_id, org_id, account_id, last_name, custom_fields) values (%L,%L,%L,%L,%L,%L::jsonb)', '93200000-0000-0000-0000-0000000000a1', :'S1', :'O1', :'A1', 'x', '{"Cnum__c":"x"}')), 'error:22023');
select test.check('tg_insert_contact_ok', test.pg(format('insert into public.crm_contacts (id, space_id, org_id, account_id, last_name, custom_fields) values (%L,%L,%L,%L,%L,%L::jsonb)', '93200000-0000-0000-0000-0000000000a2', :'S1', :'O1', :'A1', 'x', '{"Cnum__c":4}')), 'rows:1');
select test.check('tg_insert_opportunity_rejected', test.pg(format('insert into public.crm_opportunities (id, space_id, org_id, account_id, name, custom_fields) values (%L,%L,%L,%L,%L,%L::jsonb)', '93300000-0000-0000-0000-0000000000a1', :'S1', :'O1', :'A1', 'x', '{"Ty_number__c":"x"}')), 'error:22023');
select test.check('tg_insert_opportunity_ok', test.pg(format('insert into public.crm_opportunities (id, space_id, org_id, account_id, name, custom_fields) values (%L,%L,%L,%L,%L,%L::jsonb)', '93300000-0000-0000-0000-0000000000a2', :'S1', :'O1', :'A1', 'x', '{"Ty_number__c":4}')), 'rows:1');
select test.check('tg_update_opportunity_rejected', test.pg(format($q$update public.crm_opportunities set custom_fields = '{"Ty_number__c":"x"}'::jsonb where id = %L::uuid$q$, '93300000-0000-0000-0000-0000000000a2')), 'error:22023');
select test.check('tg_insert_lead_rejected', test.pg(format('insert into public.crm_leads (id, space_id, org_id, last_name, company, custom_fields) values (%L,%L,%L,%L,%L,%L::jsonb)', '93400000-0000-0000-0000-0000000000a1', :'S1', :'O1', 'x', 'x', '{"Lim1__c":5}')), 'error:22023');
select test.check('tg_insert_lead_ok', test.pg(format('insert into public.crm_leads (id, space_id, org_id, last_name, company, custom_fields) values (%L,%L,%L,%L,%L,%L::jsonb)', '93400000-0000-0000-0000-0000000000a2', :'S1', :'O1', 'x', 'x', '{"Lim1__c":"s"}')), 'rows:1');
select test.check('tg_update_lead_rejected', test.pg(format($q$update public.crm_leads set custom_fields = '{"Lim1__c":5}'::jsonb where id = %L::uuid$q$, '93400000-0000-0000-0000-0000000000a2')), 'error:22023');
select test.check('tg_insert_task_rejected', test.pg(format('insert into public.crm_activities (id, space_id, org_id, sobject, subject, status, what_account_id, custom_fields) values (%L,%L,%L,''Task'',%L,''未着手'',%L,%L::jsonb)', '93500000-0000-0000-0000-0000000000a1', :'S1', :'O1', 'x', :'A1', '{"Tcb__c":"yes"}')), 'error:22023');
select test.check('tg_insert_task_ok', test.pg(format('insert into public.crm_activities (id, space_id, org_id, sobject, subject, status, what_account_id, custom_fields) values (%L,%L,%L,''Task'',%L,''未着手'',%L,%L::jsonb)', '93500000-0000-0000-0000-0000000000a2', :'S1', :'O1', 'x', :'A1', '{"Tcb__c":true}')), 'rows:1');
select test.check('tg_update_task_rejected', test.pg(format($q$update public.crm_activities set custom_fields = '{"Tcb__c":"yes"}'::jsonb where id = %L::uuid$q$, '93500000-0000-0000-0000-0000000000a2')), 'error:22023');
-- 本人の権限で直接書いても同じ（表への書き込みの権限があるときだけ）
select test.check('tg_set_by_function_still_ok', test.setv('authenticated', :'wr', 'Account', :'A3', '{"Late__c":2}'), 'ok');
select test.check('tg_triggers', (select coalesce(string_agg(c.relname, ',' order by c.relname), '') from pg_trigger g join pg_class c on c.oid = g.tgrelid
   where g.tgname = 'crm_custom_fields_guard' and not g.tgisinternal), 'crm_accounts,crm_activities,crm_contacts,crm_leads,crm_opportunities');
select test.check('tg_function_not_callable', test.fn_priv('authenticated', 'public.crm_custom_fields_guard()'), 'false');
select test.check('tg_function_service_role', test.fn_priv('service_role', 'public.crm_custom_fields_guard()'), 'false');
select test.check('tg_function_public', test.fn_public('public.crm_custom_fields_guard()'), 'false');
select test.check('tg_before_row_events', (select coalesce(string_agg(distinct (g.tgtype & 2)::text || '/' || (g.tgtype & 1)::text || '/' || (g.tgtype & 4)::text || '/' || (g.tgtype & 16)::text, ','), '') from pg_trigger g
   where g.tgname = 'crm_custom_fields_guard' and not g.tgisinternal), '2/1/4/16');

-- -----------------------------------------------------------------------------
-- 6c) 表の trigger に一本化した正規化と検査（形・綴りのそろえ・null で消す・配列と入れ子）
-- -----------------------------------------------------------------------------
create or replace function test.cfk(p_id text) returns text language sql as $$
  select test.pg(format($q$select coalesce((select string_agg(e.key || '=' || e.value::text, ',' order by e.key) from jsonb_each(a.custom_fields) e), '') from public.crm_accounts a where a.id = %L::uuid$q$, p_id))
$$;
\set A4 '93100000-0000-0000-0000-000000000004'
select test.check('t6c_setup', test.pg(format('insert into public.crm_accounts (id, space_id, org_id, name) values (%L,%L,%L,%L)', :'A4', :'S1', :'O1', '正規化の取引先')), 'rows:1');
-- a) 形: オブジェクト以外は 22023（書く前に）
select test.check('t6c_shape_array', test.pg(format($q$update public.crm_accounts set custom_fields = '[1]'::jsonb where id = %L::uuid$q$, :'A4')), 'error:22023');
select test.check('t6c_shape_scalar', test.pg(format($q$update public.crm_accounts set custom_fields = '"x"'::jsonb where id = %L::uuid$q$, :'A4')), 'error:22023');
select test.check('t6c_shape_json_null', test.pg(format($q$update public.crm_accounts set custom_fields = 'null'::jsonb where id = %L::uuid$q$, :'A4')), 'error:22023');
select test.check('t6c_shape_sql_null', test.pg(format('update public.crm_accounts set custom_fields = null where id = %L::uuid', :'A4')), 'error:22023');
select test.check('t6c_shape_insert_array', test.pg(format('insert into public.crm_accounts (id, space_id, org_id, name, custom_fields) values (%L,%L,%L,%L,%L::jsonb)', '93100000-0000-0000-0000-0000000000b1', :'S1', :'O1', 'x', '[1]')), 'error:22023');
select test.check('t6c_shape_nothing_written', test.cfk(:'A4'), '');
-- b・c) 変えたキーだけ。定義の名前と綴りだけ違うキーは定義の名前に寄せ、今回書いた値が残る
select test.check('t6c_case_seed', test.pg(format($q$update public.crm_accounts set custom_fields = '{"Vtext__c":"old"}'::jsonb where id = %L::uuid$q$, :'A4')), 'rows:1');
select test.check('t6c_case_merge_wins', test.pg(format($q$update public.crm_accounts set custom_fields = custom_fields || '{"vtext__C":"new"}'::jsonb where id = %L::uuid$q$, :'A4')), 'rows:1');
select test.check('t6c_case_merge_result', test.cfk(:'A4'), 'Vtext__c="new"');
select test.check('t6c_case_other_spelling_removed', test.pg(format($q$update public.crm_accounts set custom_fields = custom_fields || '{"VTEXT__c":"w2"}'::jsonb where id = %L::uuid$q$, :'A4')), 'rows:1');
select test.check('t6c_case_other_spelling_result', test.cfk(:'A4'), 'Vtext__c="w2"');
-- 古い別綴りが残っていても、同じ定義のキーを書いたら全部 1 つにする
select test.check('t6c_case_legacy_seed', test.pg(format($q$update public.crm_accounts set custom_fields = '{"Vtext__c":"a","vtext__C":"b"}'::jsonb where id = %L::uuid$q$, :'A4')), 'rows:1');
select test.check('t6c_case_legacy_one_key', test.pg(format($q$select count(*)::text from public.crm_accounts a, jsonb_object_keys(a.custom_fields) k where a.id = %L::uuid and lower(k) = 'vtext__c'$q$, :'A4')), '1');
select test.check('t6c_case_type_checked', test.pg(format($q$update public.crm_accounts set custom_fields = custom_fields || '{"VNUMBER__c":"x"}'::jsonb where id = %L::uuid$q$, :'A4')), 'error:22023');
select test.check('t6c_case_type_ok_moves', test.pg(format($q$update public.crm_accounts set custom_fields = '{"vnumber__C":5}'::jsonb where id = %L::uuid$q$, :'A4')), 'rows:1');
select test.check('t6c_case_type_ok_result', test.cfk(:'A4'), 'Vnumber__c=5');
-- d) null は消す（定義のあるキーも、無いキーも。別綴りも全部）
select test.check('t6c_null_seed', test.pg(format($q$update public.crm_accounts set custom_fields = '{"Vnumber__c":5,"Free__c":"f","Vtext__c":"t"}'::jsonb where id = %L::uuid$q$, :'A4')), 'rows:1');
select test.check('t6c_null_deletes_defined', test.pg(format($q$update public.crm_accounts set custom_fields = custom_fields || '{"vnumber__C":null}'::jsonb where id = %L::uuid$q$, :'A4')), 'rows:1');
select test.check('t6c_null_deletes_defined_result', test.cfk(:'A4'), 'Free__c="f",Vtext__c="t"');
select test.check('t6c_null_deletes_undefined', test.pg(format($q$update public.crm_accounts set custom_fields = custom_fields || '{"Free__c":null}'::jsonb where id = %L::uuid$q$, :'A4')), 'rows:1');
select test.check('t6c_null_deletes_undefined_result', test.cfk(:'A4'), 'Vtext__c="t"');
select test.check('t6c_null_insert_dropped', test.pg(format('insert into public.crm_accounts (id, space_id, org_id, name, custom_fields) values (%L,%L,%L,%L,%L::jsonb)', '93100000-0000-0000-0000-0000000000b2', :'S1', :'O1', 'x', '{"Vtext__c":null,"Free__c":null,"Keep__c":1}')), 'rows:1');
select test.check('t6c_null_insert_result', test.cfk('93100000-0000-0000-0000-0000000000b2'), 'Keep__c=1');
-- e) 定義のあるキーに配列・入れ子は通さない（定義の無いキーは今までどおり）
select test.check('t6c_array_text_rejected', test.pg(format($q$update public.crm_accounts set custom_fields = custom_fields || '{"Vtext__c":["a"]}'::jsonb where id = %L::uuid$q$, :'A4')), 'error:22023');
select test.check('t6c_object_number_rejected', test.pg(format($q$update public.crm_accounts set custom_fields = custom_fields || '{"Vnumber__c":{"a":1}}'::jsonb where id = %L::uuid$q$, :'A4')), 'error:22023');
select test.check('t6c_array_checkbox_rejected', test.pg(format($q$update public.crm_accounts set custom_fields = custom_fields || '{"Vcheckbox__c":[true]}'::jsonb where id = %L::uuid$q$, :'A4')), 'error:22023');
select test.check('t6c_array_picklist_rejected', test.pg(format($q$update public.crm_accounts set custom_fields = custom_fields || '{"Vpicklist__c":["A"]}'::jsonb where id = %L::uuid$q$, :'A4')), 'error:22023');
select test.check('t6c_array_date_rejected', test.pg(format($q$update public.crm_accounts set custom_fields = custom_fields || '{"Vdate__c":["2026-10-05"]}'::jsonb where id = %L::uuid$q$, :'A4')), 'error:22023');
select test.check('t6c_undefined_nested_ok', test.pg(format($q$update public.crm_accounts set custom_fields = custom_fields || '{"Nest__c":{"a":[1]}}'::jsonb where id = %L::uuid$q$, :'A4')), 'rows:1');
select test.check('t6c_rejected_nothing_changed', test.cfk(:'A4'), 'Nest__c={"a": [1]},Vtext__c="t"');
-- 活動: Event は検査しない。Task に変えたとき、中身を全部確かめる
select test.check('t6c_event_insert', test.pg(format($q$insert into public.crm_activities (id, space_id, org_id, sobject, subject, start_at, end_at, custom_fields) values (%L,%L,%L,'Event',%L, now(), now() + interval '1 hour', '{"Tcb__c":"yes"}'::jsonb)$q$,
  '93500000-0000-0000-0000-0000000000e1', :'S1', :'O1', '予定')), 'rows:1');
select test.check('t6c_event_to_task_rejected', test.pg($q$update public.crm_activities set sobject = 'Task', status = '未着手' where id = '93500000-0000-0000-0000-0000000000e1'::uuid$q$), 'error:22023');
select test.check('t6c_event_still_event', test.pg($q$select sobject from public.crm_activities where id = '93500000-0000-0000-0000-0000000000e1'::uuid$q$), 'Event');
select test.check('t6c_event_fix_then_task', test.pg($q$update public.crm_activities set sobject = 'Task', status = '未着手', custom_fields = '{"Tcb__c":true}'::jsonb where id = '93500000-0000-0000-0000-0000000000e1'::uuid$q$), 'rows:1');
select test.check('t6c_task_array_rejected', test.pg($q$update public.crm_activities set custom_fields = '{"Tcb__c":[true]}'::jsonb where id = '93500000-0000-0000-0000-0000000000e1'::uuid$q$), 'error:22023');
select test.check('t6c_task_null_deletes', test.pg($q$update public.crm_activities set custom_fields = custom_fields || '{"Tcb__c":null}'::jsonb where id = '93500000-0000-0000-0000-0000000000e1'::uuid$q$), 'rows:1');
select test.check('t6c_task_null_result', test.pg($q$select custom_fields::text from public.crm_activities where id = '93500000-0000-0000-0000-0000000000e1'::uuid$q$), '{}');
-- merge: 消す→書くを 1 回で。検査は trigger（merge 自身は検査の関数を呼ばない）
select test.check('t6c_merge_remove_then_set', test.setv('authenticated', :'wr', 'Account', :'A4', '{"Vtext__c":"m"}', 'Vtext__c'), 'ok');
select test.check('t6c_merge_remove_then_set_result', test.cfk(:'A4'), 'Nest__c={"a": [1]},Vtext__c="m"');
select test.check('t6c_merge_trigger_rejects', test.setv('authenticated', :'wr', 'Account', :'A4', '{"Vtext__c":["m"]}'), 'error:22023');
select test.check('t6c_merge_set_null_deletes', test.setv('authenticated', :'wr', 'Account', :'A4', '{"Vtext__c":null,"Nest__c":null}'), 'ok');
select test.check('t6c_merge_set_null_result', test.cfk(:'A4'), '');
select test.check('t6c_merge_set_scalar_shape', test.as('service_role', null, format('select public.crm_merge_custom_fields(%L::uuid, ''Account'', %L::uuid, ''"x"''::jsonb, null)::text', :'S1', :'A4')), 'error:22023');
-- 綴りの違う同じ名前のキーが、もともと両方入っている行（trigger を止めて入れる）。同じ JSON を保存しても 1 つにそろう
select test.check('t6c_dup_seed_off', test.pg('alter table public.crm_accounts disable trigger crm_custom_fields_guard'), 'rows:0');
select test.check('t6c_dup_seed', test.pg(format($q$update public.crm_accounts set custom_fields = '{"Vtext__c":"100","vtext__c":"200"}'::jsonb where id = %L::uuid$q$, :'A4')), 'rows:1');
select test.check('t6c_dup_seed_on', test.pg('alter table public.crm_accounts enable trigger crm_custom_fields_guard'), 'rows:0');
select test.check('t6c_dup_seed_two_keys', test.cfk(:'A4'), 'vtext__c="200",Vtext__c="100"');
select test.check('t6c_dup_merge_same_json', test.setv('authenticated', :'wr', 'Account', :'A4', '{"vtext__c":"200"}'), 'ok');
select test.check('t6c_dup_merge_same_json_result', test.cfk(:'A4'), 'Vtext__c="200"');
-- 同じ呼び出しで綴り違いを 2 つ渡したら、定義の名前のキーが残る。型の検査は定義の名前でされる
select test.check('t6c_dup_set_both', test.setv('authenticated', :'wr', 'Account', :'A4', '{"vtext__c":"lower","Vtext__c":"exact"}'), 'ok');
select test.check('t6c_dup_set_both_result', test.cfk(:'A4'), 'Vtext__c="exact"');
select test.check('t6c_dup_set_type_checked', test.setv('authenticated', :'wr', 'Account', :'A4', '{"vnumber__c":"x"}'), 'error:22023');
select test.check('t6c_dup_set_other_keys_kept', test.setv('authenticated', :'wr', 'Account', :'A4', '{"vnumber__c":3,"Keep__c":"k"}'), 'ok');
select test.check('t6c_dup_set_other_keys_result', test.cfk(:'A4'), 'Keep__c="k",Vnumber__c=3,Vtext__c="exact"');
select test.check('t6c_dup_set_null_deletes_all_spellings', test.setv('authenticated', :'wr', 'Account', :'A4', '{"vtext__c":null}'), 'ok');
select test.check('t6c_dup_set_null_result', test.cfk(:'A4'), 'Keep__c="k",Vnumber__c=3');
-- 活動: Event → Task に変えるとき、custom_fields が変わっていなくても形（オブジェクト）を確かめる
select test.check('t6c_ev2_off', test.pg('alter table public.crm_activities disable trigger crm_custom_fields_guard'), 'rows:0');
select test.check('t6c_ev2_insert', test.pg(format($q$insert into public.crm_activities (id, space_id, org_id, sobject, subject, start_at, end_at, custom_fields) values (%L,%L,%L,'Event',%L, now(), now() + interval '1 hour', '[1]'::jsonb)$q$,
  '93500000-0000-0000-0000-0000000000e2', :'S1', :'O1', '形が不正な予定')), 'rows:1');
select test.check('t6c_ev2_on', test.pg('alter table public.crm_activities enable trigger crm_custom_fields_guard'), 'rows:0');
select test.check('t6c_ev2_other_column_ok', test.pg($q$update public.crm_activities set subject = '形が不正な予定 2' where id = '93500000-0000-0000-0000-0000000000e2'::uuid$q$), 'rows:1');
select test.check('t6c_ev2_to_task_shape_rejected', test.pg($q$update public.crm_activities set sobject = 'Task', status = '未着手' where id = '93500000-0000-0000-0000-0000000000e2'::uuid$q$), 'error:22023');
select test.check('t6c_ev2_still_event', test.pg($q$select sobject from public.crm_activities where id = '93500000-0000-0000-0000-0000000000e2'::uuid$q$), 'Event');

-- -----------------------------------------------------------------------------
-- 6d) crm_update_record（標準の列と独自の項目を 1 回の呼び出しで書く）
-- -----------------------------------------------------------------------------
create or replace function test.upd(p_role text, p_uid text, p_obj text, p_id text, p_std text, p_set text, p_remove text default null)
returns text language sql as $$
  select test.as(p_role, p_uid, format(
    'select case when public.crm_update_record(%L::uuid, %L, %L::uuid, %L::jsonb, %L::jsonb, %s) is null then null else ''ok'' end',
    'b1000000-0000-0000-0000-000000000001', p_obj, p_id, p_std, p_set, case when p_remove is null then 'null' else format('array[%L]', p_remove) end))
$$;
create or replace function test.accname(p_id text) returns text language sql as $$
  select test.pg(format('select name from public.crm_accounts where id = %L::uuid', p_id))
$$;
select test.check('ur_setup_name', test.pg(format($q$update public.crm_accounts set name = '更新前', phone = '03', custom_fields = '{"Vtext__c":"before"}'::jsonb where id = %L::uuid$q$, :'A4')), 'rows:1');
select test.check('ur_ok', test.upd('authenticated', :'wr', 'Account', :'A4', '{"name":"更新後","phone":null}', '{"Vtext__c":"after","Free__c":1}'), 'ok');
select test.check('ur_ok_name', test.accname(:'A4'), '更新後');
select test.check('ur_ok_phone_null', test.pg(format('select coalesce(phone, ''NULL'') from public.crm_accounts where id = %L::uuid', :'A4')), 'NULL');
select test.check('ur_ok_custom', test.cfk(:'A4'), 'Free__c=1,Vtext__c="after"');
select test.check('ur_returns_row', test.as('authenticated', :'wr', format('select (public.crm_update_record(%L::uuid, ''Account'', %L::uuid, ''{"name":"戻り値"}'', ''{}'', null)->>''name'')', :'S1', :'A4')), '戻り値');
select test.check('ur_std_only', test.upd('authenticated', :'wr', 'Account', :'A4', '{"name":"標準だけ"}', '{}'), 'ok');
select test.check('ur_std_only_keeps_custom', test.cfk(:'A4'), 'Free__c=1,Vtext__c="after"');
select test.check('ur_custom_only', test.upd('authenticated', :'wr', 'Account', :'A4', '{}', '{"Vtext__c":"c"}'), 'ok');
select test.check('ur_custom_only_keeps_name', test.accname(:'A4'), '標準だけ');
select test.check('ur_remove', test.upd('authenticated', :'wr', 'Account', :'A4', '{}', '{}', 'Free__c'), 'ok');
select test.check('ur_remove_result', test.cfk(:'A4'), 'Vtext__c="c"');
select test.check('ur_remove_then_set', test.upd('authenticated', :'wr', 'Account', :'A4', '{}', '{"Vtext__c":"d"}', 'vtext__C'), 'ok');
select test.check('ur_remove_then_set_result', test.cfk(:'A4'), 'Vtext__c="d"');
-- 全部か無しか: 標準の列と型違いの独自項目を一緒に送ると、どちらも書かれない
select test.check('ur_atomic_rejected', test.upd('authenticated', :'wr', 'Account', :'A4', '{"name":"書かれない","phone":"99"}', '{"Vnumber__c":"x"}'), 'error:22023');
select test.check('ur_atomic_name_untouched', test.accname(:'A4'), '標準だけ');
select test.check('ur_atomic_custom_untouched', test.cfk(:'A4'), 'Vtext__c="d"');
select test.check('ur_atomic_array_rejected', test.upd('authenticated', :'wr', 'Account', :'A4', '{"name":"書かれない"}', '{"Vtext__c":["x"]}'), 'error:22023');
select test.check('ur_atomic_array_name_untouched', test.accname(:'A4'), '標準だけ');
-- 標準の列に不備があるときも、独自の項目は書かれない
select test.check('ur_atomic_std_error', test.upd('authenticated', :'wr', 'Account', :'A4', '{"name":null}', '{"Vtext__c":"書かれない"}'), 'error:23502');
select test.check('ur_atomic_std_error_custom_untouched', test.cfk(:'A4'), 'Vtext__c="d"');
-- 書ける列の許可リスト
select test.check('ur_deny_id', test.upd('authenticated', :'wr', 'Account', :'A4', format('{"id":"%s"}', :'A1'), '{}'), 'error:22023');
select test.check('ur_deny_space_id', test.upd('authenticated', :'wr', 'Account', :'A4', format('{"space_id":"%s"}', :'S2'), '{}'), 'error:22023');
select test.check('ur_deny_org_id', test.upd('authenticated', :'wr', 'Account', :'A4', format('{"org_id":"%s"}', :'O2'), '{}'), 'error:22023');
select test.check('ur_deny_created_at', test.upd('authenticated', :'wr', 'Account', :'A4', '{"created_at":"2020-01-01T00:00:00Z"}', '{}'), 'error:22023');
select test.check('ur_deny_created_by', test.upd('authenticated', :'wr', 'Account', :'A4', format('{"created_by":"%s"}', :'wr'), '{}'), 'error:22023');
select test.check('ur_deny_updated_at', test.upd('authenticated', :'wr', 'Account', :'A4', '{"updated_at":"2020-01-01T00:00:00Z"}', '{}'), 'error:22023');
select test.check('ur_deny_custom_fields', test.upd('authenticated', :'wr', 'Account', :'A4', '{"custom_fields":{"Vtext__c":"x"}}', '{}'), 'error:22023');
select test.check('ur_deny_unknown', test.upd('authenticated', :'wr', 'Account', :'A4', '{"nope":1}', '{}'), 'error:22023');
select test.check('ur_deny_quote_injection', test.upd('authenticated', :'wr', 'Account', :'A4', '{"name\" = 1, \"id":1}', '{}'), 'error:22023');
select test.check('ur_deny_other_table_column', test.upd('authenticated', :'wr', 'Account', :'A4', '{"last_name":"x"}', '{}'), 'error:22023');
select test.check('ur_deny_nothing_changed', test.accname(:'A4'), '標準だけ');
select test.check('ur_empty_rejected', test.upd('authenticated', :'wr', 'Account', :'A4', '{}', '{}'), 'error:22023');
select test.check('ur_std_not_object', test.upd('authenticated', :'wr', 'Account', :'A4', '[1]', '{}'), 'error:22023');
select test.check('ur_set_not_object', test.upd('authenticated', :'wr', 'Account', :'A4', '{"name":"x"}', '[1]'), 'error:22023');
select test.check('ur_unsupported_object', test.upd('authenticated', :'wr', 'Event', :'A4', '{"name":"x"}', '{}'), 'error:22023');
select test.check('ur_bad_value_type', test.upd('authenticated', :'wr', 'Opportunity', '93300000-0000-0000-0000-0000000000a2', '{"amount":"x"}', '{}'), 'error:22P02');
-- 種類ごとの許可リストと条件
select test.check('ur_contact_ok', test.upd('authenticated', :'wr', 'Contact', :'C1', '{"title":"部長"}', '{"Cnum__c":9}'), 'ok');
select test.check('ur_contact_atomic', test.upd('authenticated', :'wr', 'Contact', :'C1', '{"title":"課長"}', '{"Cnum__c":"x"}'), 'error:22023');
select test.check('ur_contact_atomic_title', test.pg(format('select title from public.crm_contacts where id = %L::uuid', :'C1')), '部長');
select test.check('ur_opportunity_ok', test.upd('authenticated', :'wr', 'Opportunity', '93300000-0000-0000-0000-0000000000a2', '{"next_step":"見積"}', '{"Ty_number__c":8}'), 'ok');
select test.check('ur_opportunity_atomic', test.upd('authenticated', :'wr', 'Opportunity', '93300000-0000-0000-0000-0000000000a2', '{"next_step":"書かれない"}', '{"Ty_number__c":"x"}'), 'error:22023');
select test.check('ur_opportunity_atomic_value', test.pg($q$select next_step from public.crm_opportunities where id = '93300000-0000-0000-0000-0000000000a2'::uuid$q$), '見積');
select test.check('ur_opportunity_deny_is_closed', test.upd('authenticated', :'wr', 'Opportunity', '93300000-0000-0000-0000-0000000000a2', '{"is_closed":true}', '{}'), 'error:22023');
select test.check('ur_lead_ok', test.upd('authenticated', :'wr', 'Lead', '93400000-0000-0000-0000-0000000000a2', '{"company":"新社名"}', '{"Lim1__c":"z"}'), 'ok');
select test.check('ur_lead_deny_is_converted', test.upd('authenticated', :'wr', 'Lead', '93400000-0000-0000-0000-0000000000a2', '{"is_converted":true}', '{}'), 'error:22023');
select test.check('ur_lead_atomic', test.upd('authenticated', :'wr', 'Lead', '93400000-0000-0000-0000-0000000000a2', '{"company":"書かれない"}', '{"Lim1__c":5}'), 'error:22023');
select test.check('ur_lead_atomic_value', test.pg($q$select company from public.crm_leads where id = '93400000-0000-0000-0000-0000000000a2'::uuid$q$), '新社名');
select test.check('ur_lead_converted_not_writable', test.upd('authenticated', :'wr', 'Lead', :'L1', '{"company":"x"}', '{}'), 'NULL');
select test.check('ur_task_ok', test.upd('authenticated', :'wr', 'Task', '93500000-0000-0000-0000-0000000000a2', '{"subject":"件名変更"}', '{"Tcb__c":false}'), 'ok');
select test.check('ur_task_deny_sobject', test.upd('authenticated', :'wr', 'Task', '93500000-0000-0000-0000-0000000000a2', '{"sobject":"Event"}', '{}'), 'error:22023');
select test.check('ur_task_atomic', test.upd('authenticated', :'wr', 'Task', '93500000-0000-0000-0000-0000000000a2', '{"subject":"書かれない"}', '{"Tcb__c":"yes"}'), 'error:22023');
select test.check('ur_task_atomic_value', test.pg($q$select subject from public.crm_activities where id = '93500000-0000-0000-0000-0000000000a2'::uuid$q$), '件名変更');
-- 権限（invoker）: 書けない人は行が見つからない扱い
select test.check('ur_reader_null', test.upd('authenticated', :'ro', 'Account', :'A4', '{"name":"x"}', '{}'), 'NULL');
select test.check('ur_member_null', test.upd('authenticated', :'mem', 'Account', :'A4', '{"name":"x"}', '{}'), 'NULL');
select test.check('ur_client_null', test.upd('authenticated', :'cl', 'Account', :'A4', '{"name":"x"}', '{}'), 'NULL');
select test.check('ur_other_org_null', test.upd('authenticated', :'o2', 'Account', :'A4', '{"name":"x"}', '{}'), 'NULL');
select test.check('ur_other_space_null', test.as('authenticated', :'wr', format('select case when public.crm_update_record(%L::uuid, ''Account'', %L::uuid, ''{"name":"x"}'', ''{}'', null) is null then null else ''ok'' end', :'S2', :'A4')), 'NULL');
select test.check('ur_anon_denied', test.upd('anon', null, 'Account', :'A4', '{"name":"x"}', '{}'), 'error:42501');
select test.check('ur_denied_nothing_changed', test.accname(:'A4'), '標準だけ');
select test.check('ur_service_role_ok', test.upd('service_role', null, 'Account', :'A4', '{"name":"MCP"}', '{"Vtext__c":"s"}'), 'ok');
select test.check('ur_service_role_atomic', test.upd('service_role', null, 'Account', :'A4', '{"name":"書かれない"}', '{"Vnumber__c":"x"}'), 'error:22023');
select test.check('ur_service_role_atomic_value', test.accname(:'A4'), 'MCP');
select test.check('ur_message_custom_field', test.errmsg('service_role', null, format(
  'select public.crm_update_record(%L::uuid, ''Account'', %L::uuid, ''{"name":"x"}'', ''{"Vnumber__c":"x"}'', null)', :'S1', :'A4')),
  'custom_field_invalid: Vnumber__c: 数で渡してください');
select test.check('ur_priv_authenticated', test.fn_priv('authenticated', 'public.crm_update_record(uuid,text,uuid,jsonb,jsonb,text[])'), 'true');
select test.check('ur_priv_service_role', test.fn_priv('service_role', 'public.crm_update_record(uuid,text,uuid,jsonb,jsonb,text[])'), 'true');
select test.check('ur_priv_anon', test.fn_priv('anon', 'public.crm_update_record(uuid,text,uuid,jsonb,jsonb,text[])'), 'false');
select test.check('ur_priv_public', test.fn_public('public.crm_update_record(uuid,text,uuid,jsonb,jsonb,text[])'), 'false');
select test.check('ur_not_definer', (select p.prosecdef::text from pg_proc p where p.oid = to_regprocedure('public.crm_update_record(uuid,text,uuid,jsonb,jsonb,text[])')), 'false');
select test.check('ur_search_path', (select p.proconfig::text from pg_proc p where p.oid = to_regprocedure('public.crm_update_record(uuid,text,uuid,jsonb,jsonb,text[])')), '{"search_path=pg_catalog, public"}');
-- 綴りの違う同じ名前のキーが両方入っている行へ、同じ JSON を保存しても 1 つにそろう（crm_update_record 経由）
select test.check('t6c_dup_seed_again_off', test.pg('alter table public.crm_accounts disable trigger crm_custom_fields_guard'), 'rows:0');
select test.check('t6c_dup_seed_again', test.pg(format($q$update public.crm_accounts set custom_fields = '{"Vtext__c":"100","vtext__c":"200"}'::jsonb where id = %L::uuid$q$, :'A4')), 'rows:1');
select test.check('t6c_dup_seed_again_on', test.pg('alter table public.crm_accounts enable trigger crm_custom_fields_guard'), 'rows:0');
select test.check('t6c_dup_update_record', test.upd('authenticated', :'wr', 'Account', :'A4', '{}', '{"vtext__c":"200"}'), 'ok');
select test.check('t6c_dup_update_record_result', test.cfk(:'A4'), 'Vtext__c="200"');

-- 並べ替え（rpc_crm_custom_field_def_reorder）: 渡した順に sort_order を 1, 2, ... にする。その space・種類の id を 1 回ずつ全部
select test.defids(:'S1', 'Contact', false) as cfwd \gset
select test.defids(:'S1', 'Contact', true) as crev \gset
select test.defids(:'S1', 'Account', false) as afwd \gset
select ((:'cfwd'::uuid[])[2:])::text as cshort \gset
select ((:'cfwd'::uuid[]) || '93fffff0-0000-0000-0000-000000000000'::uuid)::text as cextra \gset
select (array[(:'cfwd'::uuid[])[1], (:'cfwd'::uuid[])[1]] || (:'cfwd'::uuid[])[2:])::text as cdup \gset
select test.defids(:'S2', 'Account', false) as s2ids \gset
select test.check('rd_ids_shape', (:'cfwd' ~ '^\{[0-9a-f-]{36}(,[0-9a-f-]{36})+\}$')::text, 'true');
select test.check('rd_denied_writer',   test.reorder(:'wr',   :'S1', 'Contact', :'crev'), 'error:42501');
select test.check('rd_denied_reader',   test.reorder(:'ro',   :'S1', 'Contact', :'crev'), 'error:42501');
select test.check('rd_denied_member',   test.reorder(:'mem',  :'S1', 'Contact', :'crev'), 'error:42501');
select test.check('rd_denied_client',   test.reorder(:'cl',   :'S1', 'Contact', :'crev'), 'error:42501');
select test.check('rd_denied_other_org', test.reorder(:'o2',  :'S1', 'Contact', :'crev'), 'error:42501');
select test.check('rd_denied_other_space_admin', test.reorder(:'s2adm', :'S1', 'Contact', :'crev'), 'error:42501');
select test.check('rd_denied_unknown_space', test.reorder(:'sadm', :'NONE', 'Contact', :'crev'), 'error:42501');
select test.check('rd_denied_anon', test.as('anon', null, format('select count(*)::text from public.rpc_crm_custom_field_def_reorder(%L::uuid, ''Contact'', %L::uuid[])', :'S1', :'crev')), 'error:42501');
select test.check('rd_denied_no_user', test.as('authenticated', null, format('select count(*)::text from public.rpc_crm_custom_field_def_reorder(%L::uuid, ''Contact'', %L::uuid[])', :'S1', :'crev')), 'error:42501');
select test.check('rd_denied_mfa_aal1', test.reorder(:'madm', :'S1', 'Contact', :'crev', 'aal1'), 'error:42501');
select test.check('rd_denied_nothing_changed', test.defids(:'S1', 'Contact', false), :'cfwd');
select test.check('rd_bad_sobject', test.reorder(:'sadm', :'S1', 'Event', :'cfwd'), 'error:22023');
select test.check('rd_null_ids', test.as('authenticated', :'sadm', format('select count(*)::text from public.rpc_crm_custom_field_def_reorder(%L::uuid, ''Contact'', null)', :'S1')), 'error:22023');
select test.check('rd_missing_id', test.reorder(:'sadm', :'S1', 'Contact', :'cshort'), 'error:22023');
select test.check('rd_unknown_id', test.reorder(:'sadm', :'S1', 'Contact', :'cextra'), 'error:22023');
select test.check('rd_duplicate_id', test.reorder(:'sadm', :'S1', 'Contact', :'cdup'), 'error:22023');
select test.check('rd_other_space_ids', test.reorder(:'sadm', :'S1', 'Contact', :'s2ids'), 'error:22023');
select test.check('rd_other_sobject_ids', test.reorder(:'sadm', :'S1', 'Contact', :'afwd'), 'error:22023');
select test.check('rd_rejected_nothing_changed', test.defids(:'S1', 'Contact', false), :'cfwd');
select test.check('rd_ok_returns_all', test.reorder(:'sadm', :'S1', 'Contact', :'crev'),
  test.pg(format('select count(*) from public.crm_custom_field_defs where space_id = %L::uuid and sobject = ''Contact''', :'S1')));
select test.check('rd_order_reversed', test.defids(:'S1', 'Contact', false), :'crev');
select test.check('rd_sort_order_consecutive', test.pg(format(
  'select (min(sort_order) = 1 and max(sort_order) = count(*) and count(distinct sort_order) = count(*))::text from public.crm_custom_field_defs where space_id = %L::uuid and sobject = ''Contact''', :'S1')), 'true');
select test.check('rd_returns_in_new_order', test.as('authenticated', :'sadm', format(
  'select (string_agg(id::text, '','' order by sort_order) = array_to_string(%L::uuid[], '',''))::text from public.rpc_crm_custom_field_def_reorder(%L::uuid, ''Contact'', %L::uuid[])', :'cfwd', :'S1', :'cfwd')), 'true');
select test.check('rd_back_to_original', test.defids(:'S1', 'Contact', false), :'cfwd');
select test.check('rd_other_sobject_untouched', test.defids(:'S1', 'Account', false), :'afwd');
select test.check('rd_mfa_aal2_ok', test.reorder(:'madm', :'S1', 'Contact', :'cfwd', 'aal2'),
  test.pg(format('select count(*) from public.crm_custom_field_defs where space_id = %L::uuid and sobject = ''Contact''', :'S1')));
select test.check('rd_priv_authenticated', test.fn_priv('authenticated', 'public.rpc_crm_custom_field_def_reorder(uuid,text,uuid[])'), 'true');
select test.check('rd_priv_anon', test.fn_priv('anon', 'public.rpc_crm_custom_field_def_reorder(uuid,text,uuid[])'), 'false');
select test.check('rd_priv_service_role', test.fn_priv('service_role', 'public.rpc_crm_custom_field_def_reorder(uuid,text,uuid[])'), 'false');
select test.check('rd_priv_public', test.fn_public('public.rpc_crm_custom_field_def_reorder(uuid,text,uuid[])'), 'false');


-- -----------------------------------------------------------------------------
-- 7) 表の制約・change_log・space の削除
-- -----------------------------------------------------------------------------
\set ins 'insert into public.crm_custom_field_defs (space_id, org_id, sobject, api_name, label, data_type, picklist_values, sort_order) values (%L::uuid, %L::uuid, %L, %L, %L, %L, %L::jsonb, 1)'
select test.check('ck_valid_direct', test.pg(format(:'ins', :'S1', :'O1', 'Account', 'Direct1__c', 'x', 'text', '[]')), 'rows:1');
select test.check('ck_name_format',  test.pg(format(:'ins', :'S1', :'O1', 'Account', 'Direct2', 'x', 'text', '[]')), 'error:23514');
select test.check('ck_name_double_underscore', test.pg(format(:'ins', :'S1', :'O1', 'Account', 'Di__rect2__c', 'x', 'text', '[]')), 'error:23514');
select test.check('ck_name_trailing_underscore', test.pg(format(:'ins', :'S1', :'O1', 'Account', 'Direct2___c', 'x', 'text', '[]')), 'error:23514');
select test.check('ck_name_41', test.pg(format(:'ins', :'S1', :'O1', 'Account', repeat('a', 38) || '__c', 'x', 'text', '[]')), 'error:23514');
select test.check('ck_name_reserved', test.pg(format(:'ins', :'S1', :'O1', 'Account', 'NameKana__c', 'x', 'text', '[]')), 'error:23514');
select test.check('ck_name_reserved_case', test.pg(format(:'ins', :'S1', :'O1', 'Account', 'sfId__c', 'x', 'text', '[]')), 'error:23514');
select test.check('ck_name_unique_lower', test.pg(format(:'ins', :'S1', :'O1', 'Account', 'DIRECT1__c', 'x', 'text', '[]')), 'error:23505');
select test.check('ck_sobject', test.pg(format(:'ins', :'S1', :'O1', 'Event', 'Direct3__c', 'x', 'text', '[]')), 'error:23514');
select test.check('ck_data_type', test.pg(format(:'ins', :'S1', :'O1', 'Account', 'Direct3__c', 'x', 'int', '[]')), 'error:23514');
select test.check('ck_label_untrimmed', test.pg(format(:'ins', :'S1', :'O1', 'Account', 'Direct3__c', ' x ', 'text', '[]')), 'error:23514');
select test.check('ck_label_empty', test.pg(format(:'ins', :'S1', :'O1', 'Account', 'Direct3__c', '', 'text', '[]')), 'error:23514');
select test.check('ck_label_81', test.pg(format(:'ins', :'S1', :'O1', 'Account', 'Direct3__c', repeat('a', 81), 'text', '[]')), 'error:23514');
select test.check('ck_picklist_not_array', test.pg(format(:'ins', :'S1', :'O1', 'Account', 'Direct3__c', 'x', 'picklist', '{"a":1}')), 'error:23514');
select test.check('ck_picklist_empty', test.pg(format(:'ins', :'S1', :'O1', 'Account', 'Direct3__c', 'x', 'picklist', '[]')), 'error:23514');
select test.check('ck_picklist_201', test.pg(format(:'ins', :'S1', :'O1', 'Account', 'Direct3__c', 'x', 'picklist', (select jsonb_agg('v' || g)::text from generate_series(1, 201) g))), 'error:23514');
select test.check('ck_text_with_values', test.pg(format(:'ins', :'S1', :'O1', 'Account', 'Direct3__c', 'x', 'text', '["a"]')), 'error:23514');
select test.check('ck_space_org_mismatch', test.pg(format(:'ins', :'S1', :'O2', 'Account', 'Direct3__c', 'x', 'text', '[]')), 'error:23503');
select test.check('ck_space_unknown', test.pg(format(:'ins', :'NONE', :'O1', 'Account', 'Direct3__c', 'x', 'text', '[]')), 'error:23503');
select test.check('ck_space_id_immutable', test.pg(format(
  'update public.crm_custom_field_defs set space_id = %L::uuid, org_id = %L::uuid where id = %L::uuid', :'S3', :'O2', test.defid(:'S1', 'Account', 'Direct1__c'))), 'error:42501');

-- change_log に作ったこと・直したこと・消したことが残る
select test.check('log_create', (select c.op || '/' || coalesce(c.actor_user_id::text, '') from test.last('crm_custom_field_defs', test.defid(:'S1', 'Account', 'Rank__c')) c), 'I/' || :'sadm');
select test.check('log_update', (
  select test.as('authenticated', :'sadm', format('select (public.rpc_crm_custom_field_def_update(%L::uuid, ''更新後'', null, null)).label', test.defid(:'S1', 'Account', 'Rank__c')))), '更新後');
select test.check('log_update_row', (select c.op || '/' || coalesce(c.actor_user_id::text, '') from test.last('crm_custom_field_defs', test.defid(:'S1', 'Account', 'Rank__c')) c), 'U/' || :'sadm');
select test.check('log_delete_setup', test.as('authenticated', :'sadm', format('select public.rpc_crm_custom_field_def_delete(%L::uuid)::text', test.defid(:'S1', 'Account', 'Direct1__c'))), '');

-- space を消すと定義も消える（組織ごと別の space を作って確かめる）
select test.check('sp_setup', test.pg(format($q$
  insert into public.organizations (id, name) values (%1$L, '消す組織');
  insert into public.spaces (id, org_id, type, name) values (%2$L, %1$L, 'project', '消す営業');
  insert into public.crm_custom_field_defs (space_id, org_id, sobject, api_name, label, data_type, sort_order)
    values (%2$L, %1$L, 'Account', 'Gone__c', '消える', 'text', 1)
  $q$, 'a1000000-0000-0000-0000-000000000009', 'b1000000-0000-0000-0000-000000000009')), 'rows:1');
select test.check('sp_delete', test.pg(format('delete from public.spaces where id = %L', 'b1000000-0000-0000-0000-000000000009')), 'rows:1');
select test.check('sp_defs_gone', test.pg(format('select count(*) from public.crm_custom_field_defs where space_id = %L', 'b1000000-0000-0000-0000-000000000009')), '0');
select test.check('sp_org_delete', test.pg(format('delete from public.organizations where id = %L', 'a1000000-0000-0000-0000-000000000009')), 'rows:1');

-- -----------------------------------------------------------------------------
-- 8) 実行権・表の権限・カタログ
-- -----------------------------------------------------------------------------
\set cr 'public.rpc_crm_custom_field_def_create(uuid,text,text,text,text,jsonb)'
\set up 'public.rpc_crm_custom_field_def_update(uuid,text,jsonb,integer)'
\set de 'public.rpc_crm_custom_field_def_delete(uuid)'
\set mg 'public.crm_merge_custom_fields(uuid,text,uuid,jsonb,text[])'
select test.check('fp_create_authenticated', test.fn_priv('authenticated', :'cr'), 'true');
select test.check('fp_create_anon',          test.fn_priv('anon', :'cr'), 'false');
select test.check('fp_create_service_role',  test.fn_priv('service_role', :'cr'), 'false');
select test.check('fp_create_public',        test.fn_public(:'cr'), 'false');
select test.check('fp_update_authenticated', test.fn_priv('authenticated', :'up'), 'true');
select test.check('fp_update_anon',          test.fn_priv('anon', :'up'), 'false');
select test.check('fp_update_service_role',  test.fn_priv('service_role', :'up'), 'false');
select test.check('fp_update_public',        test.fn_public(:'up'), 'false');
select test.check('fp_delete_authenticated', test.fn_priv('authenticated', :'de'), 'true');
select test.check('fp_delete_anon',          test.fn_priv('anon', :'de'), 'false');
select test.check('fp_delete_service_role',  test.fn_priv('service_role', :'de'), 'false');
select test.check('fp_delete_public',        test.fn_public(:'de'), 'false');
select test.check('fp_merge_authenticated',  test.fn_priv('authenticated', :'mg'), 'true');
select test.check('fp_merge_service_role',   test.fn_priv('service_role', :'mg'), 'true');
select test.check('fp_merge_anon',           test.fn_priv('anon', :'mg'), 'false');
select test.check('fp_merge_public',         test.fn_public(:'mg'), 'false');
select test.check('fp_helper_authenticated', test.fn_priv('authenticated', 'public.crm_custom_picklist_normalize(text,jsonb)'), 'false');
select test.check('fp_helper_service_role',  test.fn_priv('service_role', 'public.crm_custom_picklist_normalize(text,jsonb)'), 'false');
select test.check('fp_helper_public',        test.fn_public('public.crm_custom_picklist_normalize(text,jsonb)'), 'false');
select test.check('fp_shapes', (
  select string_agg(format('%s:%s:%s', p.proname, p.prosecdef, coalesce(array_to_string(p.proconfig, ';'), '')), ',' order by p.proname)
    from pg_proc p where p.pronamespace = 'public'::regnamespace
     and p.proname in ('rpc_crm_custom_field_def_create', 'rpc_crm_custom_field_def_update', 'rpc_crm_custom_field_def_delete', 'rpc_crm_custom_field_def_reorder',
                       'crm_merge_custom_fields', 'crm_check_custom_fields', 'crm_custom_fields_guard')),
  'crm_check_custom_fields:f:search_path=pg_catalog, public,crm_custom_fields_guard:f:search_path=pg_catalog, public,crm_merge_custom_fields:f:search_path=public,'
  || 'rpc_crm_custom_field_def_create:t:search_path=pg_catalog, pg_temp,rpc_crm_custom_field_def_delete:t:search_path=pg_catalog, pg_temp,'
  || 'rpc_crm_custom_field_def_reorder:t:search_path=pg_catalog, pg_temp,rpc_crm_custom_field_def_update:t:search_path=pg_catalog, pg_temp');
select test.check('fp_single_overload', (
  select count(*)::text from pg_proc p where p.pronamespace = 'public'::regnamespace
     and p.proname in ('rpc_crm_custom_field_def_create', 'rpc_crm_custom_field_def_update', 'rpc_crm_custom_field_def_delete', 'rpc_crm_custom_field_def_reorder',
                       'crm_merge_custom_fields', 'crm_check_custom_fields', 'crm_custom_fields_guard')), '7');

select test.check('tp_select',  test.tbl_priv('authenticated', 'public.crm_custom_field_defs', 'select'), 'true');
select test.check('tp_no_insert', test.tbl_priv('authenticated', 'public.crm_custom_field_defs', 'insert'), 'false');
select test.check('tp_no_update', test.tbl_priv('authenticated', 'public.crm_custom_field_defs', 'update'), 'false');
select test.check('tp_no_delete', test.tbl_priv('authenticated', 'public.crm_custom_field_defs', 'delete'), 'false');
select test.check('tp_no_column_insert', (
  select coalesce(string_agg(a.attname, ',' order by a.attname), '') from pg_attribute a
   where a.attrelid = to_regclass('public.crm_custom_field_defs') and a.attnum > 0 and not a.attisdropped
     and (has_column_privilege('authenticated', a.attrelid, a.attname, 'insert') or has_column_privilege('authenticated', a.attrelid, a.attname, 'update'))), '');
select test.check('tp_anon_none', (select coalesce(has_any_column_privilege('anon', to_regclass('public.crm_custom_field_defs'), 'select,insert,update')::text, 'missing')), 'false');
select test.check('tp_service_role_select', test.tbl_priv('service_role', 'public.crm_custom_field_defs', 'select'), 'true');
select test.check('tp_service_role_no_insert', test.tbl_priv('service_role', 'public.crm_custom_field_defs', 'insert'), 'false');

select test.check('cat_policies', (select coalesce(string_agg(policyname || '/' || permissive || '/' || cmd, ',' order by policyname), '')
  from pg_policies where tablename = 'crm_custom_field_defs' and (cmd = 'SELECT' or permissive = 'RESTRICTIVE')),
  'crm_custom_field_defs_select/PERMISSIVE/SELECT,mfa_required_when_enrolled/RESTRICTIVE/ALL');
select test.check('cat_select_policy_read', (select (pg_get_expr(polqual, polrelid) like '%app_can_read_crm%')::text
  from pg_policy where polrelid = to_regclass('public.crm_custom_field_defs') and polname = 'crm_custom_field_defs_select'), 'true');
select test.check('cat_assert_fn_ok', test.pg('select public.crm_assert_catalog()::text'), '');
select test.check('cat_rls', (select relrowsecurity::text from pg_class where oid = to_regclass('public.crm_custom_field_defs')), 'true');
select test.check('cat_change_log_trigger', (select count(*)::text from pg_trigger g join pg_proc f on f.oid = g.tgfoid
  where g.tgrelid = to_regclass('public.crm_custom_field_defs') and not g.tgisinternal and f.proname in ('change_log_capture', 'crm_touch')), '2');
select test.check('cat_unique_index', (select (indisunique)::text from pg_index where indexrelid = to_regclass('public.crm_cfd_space_sobject_api_key')), 'true');

\echo CRM CUSTOM FIELDS CHECKS DONE
