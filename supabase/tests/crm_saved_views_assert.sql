-- =============================================================================
-- CRM PR17 その 3（*_crm_saved_views.sql: crm_saved_views）の挙動検証
-- 前提: run_crm_saved_views.sh が migrations（RED=1 のときは本 migration を除く）と crm_access_accounts_seed.sql を流し終えている。
-- 出力: PASS[label] / FAIL[label]。利用者として動かす文はすべて test.as を通す（失敗は 'error:<SQLSTATE>'）。
--
-- 節:
--   1) 準備（チェックの行・CRM の有効化）
--   2) 作れる人・作れない人（編集・見るだけ・チェックなし・相手先・別 space・anon・二要素認証）
--   3) 本人だけ（ほかの人の見方は読めず・変えられず・消せない。user_id は入れられない・変えられない）
--   4) 値の形（名前・種類・filters・同じ名前）
--   5) 件数の上限（30 件）
--   6) チェックを外された人は自分の見方も読めない
--   7) 権限・カタログ
-- =============================================================================
set client_min_messages = notice;

\set O1 'a1000000-0000-0000-0000-000000000001'
\set O2 'a1000000-0000-0000-0000-000000000002'
\set S1 'b1000000-0000-0000-0000-000000000001'
\set S2 'b1000000-0000-0000-0000-000000000002'
\set wr   'c1000000-0000-0000-0000-000000000001'
\set ro   'c1000000-0000-0000-0000-000000000002'
\set mem  'c1000000-0000-0000-0000-000000000003'
\set cl   'c1000000-0000-0000-0000-000000000005'
\set mfa  'c1000000-0000-0000-0000-000000000008'
\set sadm 'c1000000-0000-0000-0000-000000000009'
\set s2adm 'c1000000-0000-0000-0000-00000000000d'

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

-- 役割と利用者（と aal）を与えて SQL を1つ実行し、元に戻る。
--   select で始まる文は 1 行目の 1 列目を文字列で返す。それ以外は 'rows:<件数>'。失敗は 'error:<SQLSTATE>'。
create or replace function test.as(p_role text, p_uid text, p_sql text, p_aal text default 'aal1')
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

create or replace function test.pg(p_sql text) returns text language sql as $$
  select test.as('postgres', null, p_sql)
$$;

-- 見方を 1 つ入れる（利用者として）
create or replace function test.ins(p_uid text, p_sobject text, p_name text, p_filters text default '{}',
                                    p_space text default 'b1000000-0000-0000-0000-000000000001',
                                    p_org text default 'a1000000-0000-0000-0000-000000000001',
                                    p_aal text default 'aal1')
returns text language sql as $$
  select test.as('authenticated', p_uid, format(
    'insert into public.crm_saved_views (space_id, org_id, sobject, name, filters) values (%L, %L, %L, %L, %L::jsonb)',
    p_space, p_org, p_sobject, p_name, p_filters), p_aal)
$$;

create or replace function test.col_priv(p_role text, p_col text, p_priv text) returns text language sql as $$
  select coalesce((select has_column_privilege(p_role, to_regclass('public.crm_saved_views'), p_col, p_priv)::text
                    where to_regclass('public.crm_saved_views') is not null), 'missing')
$$;
create or replace function test.tbl_priv(p_role text, p_priv text) returns text language sql as $$
  select coalesce((select has_table_privilege(p_role, to_regclass('public.crm_saved_views'), p_priv)::text
                    where to_regclass('public.crm_saved_views') is not null), 'missing')
$$;


-- =============================================================================
-- 1) 準備
-- =============================================================================
select test.check('setup_access_rows', test.pg(format(
  'insert into public.crm_space_access (space_id, org_id, user_id, can_write) values (%L,%L,%L,true),(%L,%L,%L,false),(%L,%L,%L,true)',
  :'S1', :'O1', :'wr', :'S1', :'O1', :'ro', :'S1', :'O1', :'mfa')), 'rows:3');
select test.check('setup_enable_s1', test.as('authenticated', :'sadm', 'select public.rpc_crm_enable_space(''b1000000-0000-0000-0000-000000000001'')::text'), '');
select test.check('setup_enable_s2', test.as('authenticated', :'s2adm', 'select public.rpc_crm_enable_space(''b1000000-0000-0000-0000-000000000002'')::text'), '');


-- =============================================================================
-- 2) 作れる人・作れない人
-- =============================================================================
select test.check('insert_writer', test.ins(:'wr', 'Account', '自分の担当', '{"owner":"me","sort":"name.asc"}'), 'rows:1');
select test.check('insert_reader', test.ins(:'ro', 'Account', '見るだけの人の見方', '{}'), 'rows:1');
select test.check('insert_user_id_is_self', test.as('authenticated', :'wr',
  'select user_id::text from public.crm_saved_views where name = ''自分の担当'''), :'wr');
select test.check('insert_no_access_member', test.ins(:'mem', 'Account', 'x'), 'error:42501');
select test.check('insert_client', test.ins(:'cl', 'Account', 'x'), 'error:42501');
select test.check('insert_other_space', test.ins(:'wr', 'Account', 'x', '{}', :'S2', :'O1'), 'error:42501');
select test.check('insert_org_mismatch', left(test.ins(:'wr', 'Account', 'x', '{}', :'S1', :'O2'), 6), 'error:');
select test.check('insert_anon', test.as('anon', null,
  format('insert into public.crm_saved_views (space_id, org_id, sobject, name) values (%L, %L, ''Account'', ''x'')', :'S1', :'O1')), 'error:42501');
select test.check('insert_mfa_aal1', test.ins(:'mfa', 'Account', 'x', '{}', :'S1', :'O1', 'aal1'), 'error:42501');
select test.check('insert_mfa_aal2', test.ins(:'mfa', 'Account', 'x', '{}', :'S1', :'O1', 'aal2'), 'rows:1');


-- =============================================================================
-- 3) 本人だけ
-- =============================================================================
select test.check('select_only_own_wr', test.as('authenticated', :'wr', 'select count(*)::text from public.crm_saved_views'), '1');
select test.check('select_only_own_ro', test.as('authenticated', :'ro', 'select count(*)::text from public.crm_saved_views'), '1');
select test.check('update_other_users_view', test.as('authenticated', :'wr',
  'update public.crm_saved_views set name = ''横取り'' where name = ''見るだけの人の見方'''), 'rows:0');
select test.check('delete_other_users_view', test.as('authenticated', :'wr',
  'delete from public.crm_saved_views where name = ''見るだけの人の見方'''), 'rows:0');
select test.check('other_users_view_kept', test.pg(
  'select name from public.crm_saved_views where name = ''見るだけの人の見方'''), '見るだけの人の見方');
select test.check('insert_with_user_id', test.as('authenticated', :'wr', format(
  'insert into public.crm_saved_views (space_id, org_id, user_id, sobject, name) values (%L, %L, %L, ''Account'', ''なりすまし'')',
  :'S1', :'O1', :'ro')), 'error:42501');
select test.check('update_user_id', test.as('authenticated', :'wr', format(
  'update public.crm_saved_views set user_id = %L where name = ''自分の担当''', :'ro')), 'error:42501');
select test.check('update_space_id', test.as('authenticated', :'wr', format(
  'update public.crm_saved_views set space_id = %L where name = ''自分の担当''', :'S2')), 'error:42501');
select test.check('update_sobject', test.as('authenticated', :'wr',
  'update public.crm_saved_views set sobject = ''Lead'' where name = ''自分の担当'''), 'error:42501');
select test.check('update_own_name_filters', test.as('authenticated', :'wr',
  'update public.crm_saved_views set name = ''自分の担当（名前順）'', filters = ''{"owner":"me"}'' where name = ''自分の担当'''), 'rows:1');
select test.check('update_sets_updated_by', test.pg(
  'select updated_by::text from public.crm_saved_views where name = ''自分の担当（名前順）'''), :'wr');
select test.check('delete_own', test.as('authenticated', :'ro',
  'delete from public.crm_saved_views where name = ''見るだけの人の見方'''), 'rows:1');


-- =============================================================================
-- 4) 値の形
-- =============================================================================
select test.check('name_blank', test.ins(:'wr', 'Account', ''), 'error:23514');
select test.check('name_padded', test.ins(:'wr', 'Account', ' 前に空白'), 'error:23514');
select test.check('name_zenkaku_padded', test.ins(:'wr', 'Account', '後ろに全角空白　'), 'error:23514');
select test.check('name_41_chars', test.ins(:'wr', 'Account', repeat('あ', 41)), 'error:23514');
select test.check('name_40_chars', test.ins(:'wr', 'Account', repeat('あ', 40)), 'rows:1');
select test.check('name_duplicate_case', test.ins(:'wr', 'Contact', 'Hot'), 'rows:1');
select test.check('name_duplicate_case_2', test.ins(:'wr', 'Contact', 'HOT'), 'error:23505');
select test.check('name_same_other_sobject', test.ins(:'wr', 'Lead', 'Hot'), 'rows:1');
select test.check('name_same_other_user', test.ins(:'ro', 'Contact', 'Hot'), 'rows:1');
select test.check('sobject_unknown', test.ins(:'wr', 'Case', 'x'), 'error:23514');
select test.check('sobject_lower', test.ins(:'wr', 'account', 'x'), 'error:23514');
select test.check('filters_array', test.ins(:'wr', 'Account', 'f1', '[]'), 'error:23514');
select test.check('filters_number_value', test.ins(:'wr', 'Account', 'f2', '{"owner":1}'), 'error:23514');
select test.check('filters_nested', test.ins(:'wr', 'Account', 'f3', '{"owner":{"a":"b"}}'), 'error:23514');
select test.check('filters_upper_key', test.ins(:'wr', 'Account', 'f4', '{"Owner":"me"}'), 'error:23514');
select test.check('filters_long_key', test.ins(:'wr', 'Account', 'f5', '{"abcdefghijklmnopqrstu":"x"}'), 'error:23514');
select test.check('filters_11_keys', test.ins(:'wr', 'Account', 'f6',
  '{"a":"1","b":"1","c":"1","d":"1","e":"1","f":"1","g":"1","h":"1","i":"1","j":"1","k":"1"}'), 'error:23514');
select test.check('filters_10_keys', test.ins(:'wr', 'Account', 'f7',
  '{"a":"1","b":"1","c":"1","d":"1","e":"1","f":"1","g":"1","h":"1","i":"1","j":"1"}'), 'rows:1');
select test.check('filters_value_201', test.ins(:'wr', 'Account', 'f8', format('{"owner":"%s"}', repeat('x', 201))), 'error:23514');
select test.check('filters_value_200', test.ins(:'wr', 'Account', 'f9', format('{"owner":"%s"}', repeat('x', 200))), 'rows:1');
select test.check('filters_null', test.as('authenticated', :'wr', format(
  'insert into public.crm_saved_views (space_id, org_id, sobject, name, filters) values (%L, %L, ''Account'', ''f10'', null)',
  :'S1', :'O1')), 'error:23502');
select test.check('filters_update_bad', test.as('authenticated', :'wr',
  'update public.crm_saved_views set filters = ''{"owner":true}'' where name = ''f7'''), 'error:23514');


-- =============================================================================
-- 5) 件数の上限（Opportunity で 30 件まで。ほかの種類・ほかの人は別に数える）
-- =============================================================================
select test.check('limit_fill_30', test.as('authenticated', :'wr', format(
  'insert into public.crm_saved_views (space_id, org_id, sobject, name) select %L, %L, ''Opportunity'', ''v'' || g from generate_series(1, 30) g',
  :'S1', :'O1')), 'rows:30');
select test.check('limit_31st', test.ins(:'wr', 'Opportunity', 'v31'), 'error:54000');
select test.check('limit_other_sobject', test.ins(:'wr', 'Task', 't1'), 'rows:1');
select test.check('limit_other_user', test.ins(:'ro', 'Opportunity', 'v1'), 'rows:1');
select test.check('limit_after_delete', test.as('authenticated', :'wr',
  'delete from public.crm_saved_views where sobject = ''Opportunity'' and name = ''v1'''), 'rows:1');
select test.check('limit_room_again', test.ins(:'wr', 'Opportunity', 'v31'), 'rows:1');


-- =============================================================================
-- 6) チェックを外された人は、自分の見方も読めず書けない（行は残る）
-- =============================================================================
select test.check('revoke_access_ro', test.pg(format(
  'delete from public.crm_space_access where space_id = %L and user_id = %L', :'S1', :'ro')), 'rows:1');
select test.check('revoked_cannot_read', test.as('authenticated', :'ro', 'select count(*)::text from public.crm_saved_views'), '0');
select test.check('revoked_cannot_insert', test.ins(:'ro', 'Account', 'あとから'), 'error:42501');
select test.check('revoked_rows_kept', test.pg(format(
  'select count(*)::text from public.crm_saved_views where user_id = %L', :'ro')), '2');


-- =============================================================================
-- 7) 権限・カタログ
-- =============================================================================
select test.check('priv_anon_select', test.tbl_priv('anon', 'select'), 'false');
select test.check('priv_auth_select', test.tbl_priv('authenticated', 'select'), 'true');
select test.check('priv_auth_delete', test.tbl_priv('authenticated', 'delete'), 'true');
select test.check('priv_auth_truncate', test.tbl_priv('authenticated', 'truncate'), 'false');
select test.check('priv_insert_name', test.col_priv('authenticated', 'name', 'insert'), 'true');
select test.check('priv_insert_user_id', test.col_priv('authenticated', 'user_id', 'insert'), 'false');
select test.check('priv_insert_updated_by', test.col_priv('authenticated', 'updated_by', 'insert'), 'false');
select test.check('priv_update_filters', test.col_priv('authenticated', 'filters', 'update'), 'true');
select test.check('priv_update_org_id', test.col_priv('authenticated', 'org_id', 'update'), 'false');
select test.check('priv_service_role_none', test.tbl_priv('service_role', 'select'), 'false');
select test.check('fn_limit_not_callable', test.pg(
  'select has_function_privilege(''authenticated'', ''public.crm_saved_views_limit()'', ''execute'')::text'), 'false');
-- check 制約が書いた人の権限で呼ぶので authenticated には要る。anon には付けない
select test.check('fn_filters_authenticated', test.pg(
  'select has_function_privilege(''authenticated'', ''public.crm_saved_view_filters_valid(jsonb)'', ''execute'')::text'), 'true');
select test.check('fn_filters_anon', test.pg(
  'select has_function_privilege(''anon'', ''public.crm_saved_view_filters_valid(jsonb)'', ''execute'')::text'), 'false');
select test.check('catalog_ok', test.pg('select public.crm_assert_catalog()::text'), '');
select test.check('change_log_trigger', test.pg(
  'select exists (select 1 from pg_trigger g join pg_proc f on f.oid = g.tgfoid where g.tgrelid = ''public.crm_saved_views''::regclass and f.proname = ''change_log_capture'')::text'), 'true');

select 'CRM SAVED VIEWS CHECKS DONE';
