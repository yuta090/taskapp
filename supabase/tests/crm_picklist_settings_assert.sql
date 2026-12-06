-- =============================================================================
-- CRM PR13（*_crm_picklist_settings.sql: 選択肢の設定 = フェーズ・リード状況・ToDo の状況の書き込み）の挙動検証
-- 前提: run_crm_picklist_settings.sh が migrations（RED=1 のときは本 migration を除く）と
--   crm_access_accounts_seed.sql（PR1 と同じ人物・組織・space）を流し終えている。
-- 出力: PASS[label] / FAIL[label]（ハーネスが数える）。
--   本 migration が無いときに途中で止まらないよう、新しい関数に触る文はすべて test.as / test.pg を通す
--   （失敗は 'error:<SQLSTATE>' の文字列で返る）。
--
-- 節:
--   1) 準備（S1・S2 を使い始め、商談・リード・ToDo を作る）
--   2) 権限（付けられる人だけ・二要素認証・別 space・未ログイン）
--   3) フェーズ: 作る・直す（名前の変更への追従・確度と更新日時を動かさない・無効なフェーズ）
--   4) フェーズ: 使用中の属性の固定・既定・消す・並べ替える
--   5) リード状況（作る・直す・追従・不変条件・消す・並べ替える）
--   6) ToDo の状況（同上）
--   7) 追従と他のトリガー（custom_fields・change_log・活動の派生）
--   8) 実行権・表の権限・カタログ・最後の 1 件
--   9) codex 1 周目の是正（再有効化・無効なフェーズの入口・並べ替えの古さ・参照する行のロック）
--  10) codex 2 周目の是正（越境の確認・search_path）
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
\set A1 '94100000-0000-0000-0000-000000000001'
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


-- 呼ぶ（行を返す関数は id、void は ''、並べ替えは返った行数）。戻りは test.as と同じ（失敗は error:<SQLSTATE>）
create or replace function test.cr(p_uid text, p_fn text, p_args text, p_aal text default 'aal1') returns text language sql as $$
  select test.as('authenticated', p_uid, format('select (public.%s(%s)).id::text', p_fn, p_args), p_aal)
$$;
create or replace function test.vd(p_uid text, p_fn text, p_args text, p_aal text default 'aal1') returns text language sql as $$
  select test.as('authenticated', p_uid, format('select public.%s(%s)::text', p_fn, p_args), p_aal)
$$;
create or replace function test.rd(p_uid text, p_fn text, p_args text, p_aal text default 'aal1') returns text language sql as $$
  select test.as('authenticated', p_uid, format('select count(*)::text from public.%s(%s)', p_fn, p_args), p_aal)
$$;
-- 失敗のメッセージ（authenticated で呼ぶ）。成功したら 'ok'
create or replace function test.msg(p_uid text, p_sql text) returns text language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', p_uid, 'role', 'authenticated', 'aal', 'aal1')::text, true);
  perform set_config('request.headers', '', true);
  execute 'set local role authenticated';
  execute p_sql;
  execute 'reset role';
  return 'ok';
exception when others then
  execute 'reset role';
  return sqlerrm;
end $$;
-- 値の表の行の id と値
create or replace function test.pid(p_table text, p_space text, p_api text) returns text language plpgsql as $$
declare v text;
begin
  execute format('select s.id::text from public.%I s where s.space_id = $1::uuid and s.api_name = $2', p_table) into v using p_space, p_api;
  return coalesce(v, 'none');
end $$;
create or replace function test.pv(p_table text, p_space text, p_api text, p_col text) returns text language plpgsql as $$
declare v text;
begin
  execute format('select s.%I::text from public.%I s where s.space_id = $1::uuid and s.api_name = $2', p_col, p_table) into v using p_space, p_api;
  return coalesce(v, 'none');
end $$;
create or replace function test.cnt(p_table text, p_space text) returns text language plpgsql as $$
declare v text;
begin
  execute format('select count(*)::text from public.%I s where s.space_id = $1::uuid', p_table) into v using p_space;
  return v;
end $$;
create or replace function test.ndef(p_table text, p_space text) returns text language plpgsql as $$
declare v text;
begin
  execute format('select count(*)::text from public.%I s where s.space_id = $1::uuid and s.is_default', p_table) into v using p_space;
  return v;
end $$;
create or replace function test.uuids(p_table text, p_space text, p_order text) returns text language plpgsql as $$
declare v text;
begin
  execute format('select coalesce(string_agg(quote_literal(s.id::text) || ''::uuid'', '','' order by %s), '''') from public.%I s where s.space_id = $1::uuid', p_order, p_table) into v using p_space;
  return v;
end $$;
create or replace function test.names(p_table text, p_space text) returns text language plpgsql as $$
declare v text;
begin
  execute format('select coalesce(string_agg(s.api_name, '','' order by s.sort_order), '''') from public.%I s where s.space_id = $1::uuid', p_table) into v using p_space;
  return v;
end $$;

\set O_1 '94200000-0000-0000-0000-000000000001'
\set O_2 '94200000-0000-0000-0000-000000000002'
\set LD1 '94400000-0000-0000-0000-000000000001'
\set TK1 '94500000-0000-0000-0000-000000000001'

-- -----------------------------------------------------------------------------
-- 1) 準備
-- -----------------------------------------------------------------------------
select test.check('setup_enable_s1', test.as('authenticated', :'sadm', 'select public.rpc_crm_enable_space(''b1000000-0000-0000-0000-000000000001'')::text'), '');
select test.check('setup_enable_s2', test.as('authenticated', :'s2adm', 'select public.rpc_crm_enable_space(''b1000000-0000-0000-0000-000000000002'')::text'), '');
select test.check('setup_stage_count', test.cnt('crm_opportunity_stages', :'S1'), '10');
select test.check('setup_lead_status_count', test.cnt('crm_lead_statuses', :'S1'), '4');
select test.check('setup_task_status_count', test.cnt('crm_task_statuses', :'S1'), '5');
select test.check('setup_access', test.pg(format(
  'insert into public.crm_space_access (space_id, org_id, user_id, can_write) values (%L,%L,%L,true),(%L,%L,%L,false) on conflict do nothing',
  :'S1', :'O1', :'wr', :'S1', :'O1', :'ro')), 'rows:2');
select test.check('setup_account', test.pg(format(
  'insert into public.crm_accounts (id, space_id, org_id, name) values (%L,%L,%L,%L)', :'A1', :'S1', :'O1', '取引先')), 'rows:1');
-- 商談 O_1: フェーズ「調査」。確度と売上予測分類は手で直した値（77・Commit）
select test.check('setup_opp1', test.pg(format(
  'insert into public.crm_opportunities (id, space_id, org_id, account_id, name, stage_name) values (%L,%L,%L,%L,%L,%L)',
  :'O_1', :'S1', :'O1', :'A1', '調査中の商談', '調査')), 'rows:1');
select test.check('setup_opp1_hand_edit', test.pg(format(
  'update public.crm_opportunities set probability = 77, forecast_category = ''Commit'' where id = %L', :'O_1')), 'rows:1');
-- 商談 O_2: フェーズ「失注」（完了のフェーズを使っている商談）
select test.check('setup_opp2', test.pg(format(
  'insert into public.crm_opportunities (id, space_id, org_id, name, stage_name) values (%L,%L,%L,%L,%L)',
  :'O_2', :'S1', :'O1', '失注の商談', '失注')), 'rows:1');
select test.check('setup_lead', test.pg(format(
  'insert into public.crm_leads (id, space_id, org_id, last_name, company, status) values (%L,%L,%L,%L,%L,%L)',
  :'LD1', :'S1', :'O1', '山田', 'リード商事', '対応中')), 'rows:1');
select test.check('setup_task', test.pg(format(
  'insert into public.crm_activities (id, space_id, org_id, sobject, subject, status, what_account_id) values (%L,%L,%L,''Task'',%L,%L,%L)',
  :'TK1', :'S1', :'O1', 'ToDo', '進行中', :'A1')), 'rows:1');

-- 更新日時・更新者・変更の記録の数（改名の前後で比べる）
select test.pg(format('select updated_at::text from public.crm_opportunities where id = %L', :'O_1')) as ua_opp \gset
select test.pg(format('select coalesce(updated_by::text, ''null'') from public.crm_opportunities where id = %L', :'O_1')) as ub_opp \gset
select test.pg(format('select count(*)::text from public.change_log where table_name = ''crm_opportunities'' and row_pk ->> ''id'' = %L', :'O_1')) as cl_opp \gset
select test.pg(format('select updated_at::text from public.crm_leads where id = %L', :'LD1')) as ua_lead \gset
select test.pg(format('select updated_at::text from public.crm_activities where id = %L', :'TK1')) as ua_task \gset

-- -----------------------------------------------------------------------------
-- 2) 権限（12 個の関数すべて）
-- -----------------------------------------------------------------------------
select test.check('pm_stage_create_admin_ok', test.cr(:'sadm', 'rpc_crm_stage_create', format('%L::uuid, %L', :'S1', '稟議中')) ~ '^[0-9a-f-]{36}$', 'true');
select test.check('pm_stage_create_org_owner_ok', test.cr(:'own', 'rpc_crm_stage_create', format('%L::uuid, %L', :'S1', '社内確認')) ~ '^[0-9a-f-]{36}$', 'true');
select test.check('pm_stage_create_writer_denied', test.cr(:'wr', 'rpc_crm_stage_create', format('%L::uuid, %L', :'S1', 'X1')), 'error:42501');
select test.check('pm_stage_create_reader_denied', test.cr(:'ro', 'rpc_crm_stage_create', format('%L::uuid, %L', :'S1', 'X1')), 'error:42501');
select test.check('pm_stage_create_member_denied', test.cr(:'mem', 'rpc_crm_stage_create', format('%L::uuid, %L', :'S1', 'X1')), 'error:42501');
select test.check('pm_stage_create_client_denied', test.cr(:'cl', 'rpc_crm_stage_create', format('%L::uuid, %L', :'S1', 'X1')), 'error:42501');
select test.check('pm_stage_create_other_org_denied', test.cr(:'o2', 'rpc_crm_stage_create', format('%L::uuid, %L', :'S1', 'X1')), 'error:42501');
select test.check('pm_stage_create_other_space_admin_denied', test.cr(:'s2adm', 'rpc_crm_stage_create', format('%L::uuid, %L', :'S1', 'X1')), 'error:42501');
select test.check('pm_stage_create_unknown_space_denied', test.cr(:'sadm', 'rpc_crm_stage_create', format('%L::uuid, %L', :'NONE', 'X1')), 'error:42501');
select test.check('pm_stage_create_anon_denied', test.as('anon', null, format('select (public.rpc_crm_stage_create(%L::uuid, ''X1'')).id::text', :'S1')), 'error:42501');
select test.check('pm_stage_create_no_user_denied', test.as('authenticated', null, format('select (public.rpc_crm_stage_create(%L::uuid, ''X1'')).id::text', :'S1')), 'error:42501');
select test.check('pm_stage_create_mfa_aal1_denied', test.cr(:'madm', 'rpc_crm_stage_create', format('%L::uuid, %L', :'S1', 'Mfa1'), 'aal1'), 'error:42501');
select test.check('pm_stage_create_mfa_aal2_ok', test.cr(:'madm', 'rpc_crm_stage_create', format('%L::uuid, %L', :'S1', 'Mfa1'), 'aal2') ~ '^[0-9a-f-]{36}$', 'true');
select test.check('pm_stage_create_nothing_written', test.pg(format('select count(*) from public.crm_opportunity_stages where space_id = %L and api_name = ''X1''', :'S1')), '0');

select test.check('pm_stage_update_writer_denied', test.cr(:'wr', 'rpc_crm_stage_update', format('%L::uuid, p_label => %L', test.pid('crm_opportunity_stages', :'S1', '調査'), 'x')), 'error:42501');
select test.check('pm_stage_update_member_denied', test.cr(:'mem', 'rpc_crm_stage_update', format('%L::uuid, p_label => %L', test.pid('crm_opportunity_stages', :'S1', '調査'), 'x')), 'error:42501');
select test.check('pm_stage_update_other_space_admin_denied', test.cr(:'s2adm', 'rpc_crm_stage_update', format('%L::uuid, p_label => %L', test.pid('crm_opportunity_stages', :'S1', '調査'), 'x')), 'error:42501');
select test.check('pm_stage_update_mfa_aal1_denied', test.cr(:'madm', 'rpc_crm_stage_update', format('%L::uuid, p_label => %L', test.pid('crm_opportunity_stages', :'S1', '調査'), 'x')), 'error:42501');
select test.check('pm_stage_update_unknown_id', test.cr(:'sadm', 'rpc_crm_stage_update', format('%L::uuid, p_label => %L', :'NONE', 'x')), 'error:42501');
select test.check('pm_stage_update_anon_denied', test.as('anon', null, format('select (public.rpc_crm_stage_update(%L::uuid, p_label => ''x'')).id::text', test.pid('crm_opportunity_stages', :'S1', '調査'))), 'error:42501');
select test.check('pm_stage_delete_writer_denied', test.vd(:'wr', 'rpc_crm_stage_delete', format('%L::uuid', test.pid('crm_opportunity_stages', :'S1', '稟議中'))), 'error:42501');
select test.check('pm_stage_delete_unknown_id', test.vd(:'sadm', 'rpc_crm_stage_delete', format('%L::uuid', :'NONE')), 'error:42501');
select test.check('pm_stage_delete_anon_denied', test.as('anon', null, format('select public.rpc_crm_stage_delete(%L::uuid)::text', test.pid('crm_opportunity_stages', :'S1', '稟議中'))), 'error:42501');
select test.check('pm_stage_reorder_writer_denied', test.rd(:'wr', 'rpc_crm_stage_reorder', format('%L::uuid, array[%s]', :'S1', test.uuids('crm_opportunity_stages', :'S1', 's.sort_order'))), 'error:42501');
select test.check('pm_stage_reorder_anon_denied', test.as('anon', null, format('select count(*)::text from public.rpc_crm_stage_reorder(%L::uuid, array[%s])', :'S1', test.uuids('crm_opportunity_stages', :'S1', 's.sort_order'))), 'error:42501');

select test.check('pm_lead_create_writer_denied', test.cr(:'wr', 'rpc_crm_lead_status_create', format('%L::uuid, %L', :'S1', 'X1')), 'error:42501');
select test.check('pm_lead_create_client_denied', test.cr(:'cl', 'rpc_crm_lead_status_create', format('%L::uuid, %L', :'S1', 'X1')), 'error:42501');
select test.check('pm_lead_create_anon_denied', test.as('anon', null, format('select (public.rpc_crm_lead_status_create(%L::uuid, ''X1'')).id::text', :'S1')), 'error:42501');
select test.check('pm_lead_create_mfa_aal1_denied', test.cr(:'madm', 'rpc_crm_lead_status_create', format('%L::uuid, %L', :'S1', 'X1')), 'error:42501');
select test.check('pm_lead_update_writer_denied', test.cr(:'wr', 'rpc_crm_lead_status_update', format('%L::uuid, p_label => %L', test.pid('crm_lead_statuses', :'S1', '見送り'), 'x')), 'error:42501');
select test.check('pm_lead_delete_writer_denied', test.vd(:'wr', 'rpc_crm_lead_status_delete', format('%L::uuid', test.pid('crm_lead_statuses', :'S1', '見送り'))), 'error:42501');
select test.check('pm_lead_reorder_writer_denied', test.rd(:'wr', 'rpc_crm_lead_status_reorder', format('%L::uuid, array[%s]', :'S1', test.uuids('crm_lead_statuses', :'S1', 's.sort_order'))), 'error:42501');
select test.check('pm_task_create_writer_denied', test.cr(:'wr', 'rpc_crm_task_status_create', format('%L::uuid, %L', :'S1', 'X1')), 'error:42501');
select test.check('pm_task_create_member_denied', test.cr(:'mem', 'rpc_crm_task_status_create', format('%L::uuid, %L', :'S1', 'X1')), 'error:42501');
select test.check('pm_task_create_anon_denied', test.as('anon', null, format('select (public.rpc_crm_task_status_create(%L::uuid, ''X1'')).id::text', :'S1')), 'error:42501');
select test.check('pm_task_create_mfa_aal1_denied', test.cr(:'madm', 'rpc_crm_task_status_create', format('%L::uuid, %L', :'S1', 'X1')), 'error:42501');
select test.check('pm_task_update_writer_denied', test.cr(:'wr', 'rpc_crm_task_status_update', format('%L::uuid, p_label => %L', test.pid('crm_task_statuses', :'S1', '延期'), 'x')), 'error:42501');
select test.check('pm_task_delete_writer_denied', test.vd(:'wr', 'rpc_crm_task_status_delete', format('%L::uuid', test.pid('crm_task_statuses', :'S1', '延期'))), 'error:42501');
select test.check('pm_task_reorder_writer_denied', test.rd(:'wr', 'rpc_crm_task_status_reorder', format('%L::uuid, array[%s]', :'S1', test.uuids('crm_task_statuses', :'S1', 's.sort_order'))), 'error:42501');

-- 付けられない人の呼び出しは何も書かない
select test.check('pm_nothing_changed_by_denied', test.names('crm_opportunity_stages', :'S1'),
  '対応待ち,調査,初回面談/電話,見積提出,再提案,最終確認（内諾）,スケジュール調整,社内手続き,失注,受注,稟議中,社内確認,Mfa1');

-- -----------------------------------------------------------------------------
-- 3) フェーズ: 作る
-- -----------------------------------------------------------------------------
select test.check('sc_sort_last', test.pv('crm_opportunity_stages', :'S1', '稟議中', 'sort_order'), '11');
select test.check('sc_label_default_api', test.pv('crm_opportunity_stages', :'S1', '稟議中', 'label'), '稟議中');
select test.check('sc_defaults', test.pv('crm_opportunity_stages', :'S1', '稟議中', 'default_probability') || '/' || test.pv('crm_opportunity_stages', :'S1', '稟議中', 'forecast_category')
  || '/' || test.pv('crm_opportunity_stages', :'S1', '稟議中', 'is_active') || '/' || test.pv('crm_opportunity_stages', :'S1', '稟議中', 'is_default'), '50/Pipeline/true/false');
select test.check('sc_created_by', test.pv('crm_opportunity_stages', :'S1', '稟議中', 'created_by'), :'sadm');
select test.check('sc_org_from_space', test.pv('crm_opportunity_stages', :'S1', '稟議中', 'org_id'), :'O1');
select test.check('sc_dup', test.cr(:'sadm', 'rpc_crm_stage_create', format('%L::uuid, %L', :'S1', '稟議中')), 'error:23505');
select test.check('sc_dup_message', test.msg(:'sadm', format('select public.rpc_crm_stage_create(%L::uuid, %L)', :'S1', '稟議中')), 'picklist: 「稟議中」は既にあります');
select test.check('sc_other_space_same_name_ok', test.cr(:'s2adm', 'rpc_crm_stage_create', format('%L::uuid, %L', :'S2', '稟議中')) ~ '^[0-9a-f-]{36}$', 'true');
select test.check('sc_trimmed', test.cr(:'sadm', 'rpc_crm_stage_create', format('%L::uuid, %L, p_label => %L', :'S1', E'  前後  ', E' 　表示名　 ')) ~ '^[0-9a-f-]{36}$', 'true');
select test.check('sc_trimmed_api', test.pv('crm_opportunity_stages', :'S1', '前後', 'label'), '表示名');
select test.check('sc_empty_name', test.cr(:'sadm', 'rpc_crm_stage_create', format('%L::uuid, %L', :'S1', '')), 'error:22023');
select test.check('sc_spaces_name', test.cr(:'sadm', 'rpc_crm_stage_create', format('%L::uuid, %L', :'S1', E'  　 ')), 'error:22023');
select test.check('sc_null_name', test.as('authenticated', :'sadm', format('select (public.rpc_crm_stage_create(%L::uuid, null)).id::text', :'S1')), 'error:22023');
select test.check('sc_81_chars', test.cr(:'sadm', 'rpc_crm_stage_create', format('%L::uuid, %L', :'S1', repeat('あ', 81))), 'error:22023');
select test.check('sc_80_chars_ok', test.cr(:'sadm', 'rpc_crm_stage_create', format('%L::uuid, %L', :'S1', repeat('あ', 80))) ~ '^[0-9a-f-]{36}$', 'true');
select test.check('sc_label_81', test.cr(:'sadm', 'rpc_crm_stage_create', format('%L::uuid, %L, p_label => %L', :'S1', 'L81', repeat('あ', 81))), 'error:22023');
select test.check('sc_bad_probability', test.cr(:'sadm', 'rpc_crm_stage_create', format('%L::uuid, %L, p_default_probability => 101', :'S1', 'P101')), 'error:22023');
select test.check('sc_negative_probability', test.cr(:'sadm', 'rpc_crm_stage_create', format('%L::uuid, %L, p_default_probability => -1', :'S1', 'Pm1')), 'error:22023');
select test.check('sc_bad_forecast', test.cr(:'sadm', 'rpc_crm_stage_create', format('%L::uuid, %L, p_forecast_category => %L', :'S1', 'F1', 'Maybe')), 'error:22023');
select test.check('sc_won_without_closed', test.cr(:'sadm', 'rpc_crm_stage_create', format('%L::uuid, %L, p_is_won => true', :'S1', 'W1')), 'error:22023');
select test.check('sc_post_win_closed', test.cr(:'sadm', 'rpc_crm_stage_create', format('%L::uuid, %L, p_is_closed => true, p_is_post_win => true', :'S1', 'PW1')), 'error:22023');
select test.check('sc_closed_won_default_forecast', test.cr(:'sadm', 'rpc_crm_stage_create', format('%L::uuid, %L, p_is_closed => true, p_is_won => true', :'S1', '成約')) ~ '^[0-9a-f-]{36}$', 'true');
select test.check('sc_closed_won_forecast_closed', test.pv('crm_opportunity_stages', :'S1', '成約', 'forecast_category'), 'Closed');
select test.check('sc_closed_lost_forecast_omitted', test.cr(:'sadm', 'rpc_crm_stage_create', format('%L::uuid, %L, p_is_closed => true', :'S1', '辞退')) ~ '^[0-9a-f-]{36}$', 'true');
select test.check('sc_closed_lost_forecast', test.pv('crm_opportunity_stages', :'S1', '辞退', 'forecast_category'), 'Omitted');
select test.check('sc_default_closed_denied', test.cr(:'sadm', 'rpc_crm_stage_create', format('%L::uuid, %L, p_is_closed => true, p_is_default => true', :'S1', 'DC1')), 'error:22023');
select test.check('sc_default_inactive_denied', test.cr(:'sadm', 'rpc_crm_stage_create', format('%L::uuid, %L, p_is_active => false, p_is_default => true', :'S1', 'DI1')), 'error:22023');
select test.check('sc_failed_default_rolled_back', test.pv('crm_opportunity_stages', :'S1', '見積提出', 'is_default'), 'true');
select test.check('sc_failed_default_no_row', test.pv('crm_opportunity_stages', :'S1', 'DC1', 'id'), 'none');
select test.check('sc_new_default_swaps', test.cr(:'sadm', 'rpc_crm_stage_create', format('%L::uuid, %L, p_is_default => true', :'S1', '新既定')) ~ '^[0-9a-f-]{36}$', 'true');
select test.check('sc_new_default_old_off', test.pv('crm_opportunity_stages', :'S1', '見積提出', 'is_default'), 'false');
select test.check('sc_new_default_one', test.ndef('crm_opportunity_stages', :'S1'), '1');
select test.check('sc_new_default_used_by_opp', test.pg(format(
  'insert into public.crm_opportunities (space_id, org_id, name) values (%L,%L,%L) returning stage_name', :'S1', :'O1', '既定で作る商談')), 'rows:1');
select test.check('sc_new_default_stage_name', test.pg(format('select stage_name from public.crm_opportunities where space_id = %L and name = %L', :'S1', '既定で作る商談')), '新既定');
select test.check('sc_no_rows_space', test.cr(:'o2', 'rpc_crm_stage_create', format('%L::uuid, %L', :'S3', 'X1')), 'error:22023');

-- -----------------------------------------------------------------------------
-- 3b) フェーズ: 直す（名前の変更への追従）
-- -----------------------------------------------------------------------------
select test.check('su_label_only', test.cr(:'sadm', 'rpc_crm_stage_update', format('%L::uuid, p_label => %L', test.pid('crm_opportunity_stages', :'S1', '稟議中'), '稟議中（部長）')) ~ '^[0-9a-f-]{36}$', 'true');
select test.check('su_label_changed', test.pv('crm_opportunity_stages', :'S1', '稟議中', 'label'), '稟議中（部長）');
select test.check('su_label_keeps_other', test.pv('crm_opportunity_stages', :'S1', '稟議中', 'default_probability') || test.pv('crm_opportunity_stages', :'S1', '稟議中', 'is_active'), '50true');
select test.check('su_nothing_to_change_ok', test.cr(:'sadm', 'rpc_crm_stage_update', format('%L::uuid', test.pid('crm_opportunity_stages', :'S1', '稟議中'))) ~ '^[0-9a-f-]{36}$', 'true');
select test.check('su_probability_forecast', test.cr(:'sadm', 'rpc_crm_stage_update', format('%L::uuid, p_default_probability => 60, p_forecast_category => ''BestCase''', test.pid('crm_opportunity_stages', :'S1', '稟議中'))) ~ '^[0-9a-f-]{36}$', 'true');
select test.check('su_probability_forecast_value', test.pv('crm_opportunity_stages', :'S1', '稟議中', 'default_probability') || test.pv('crm_opportunity_stages', :'S1', '稟議中', 'forecast_category'), '60BestCase');
select test.check('su_bad_probability', test.cr(:'sadm', 'rpc_crm_stage_update', format('%L::uuid, p_default_probability => 101', test.pid('crm_opportunity_stages', :'S1', '稟議中'))), 'error:22023');
select test.check('su_bad_forecast', test.cr(:'sadm', 'rpc_crm_stage_update', format('%L::uuid, p_forecast_category => %L', test.pid('crm_opportunity_stages', :'S1', '稟議中'), 'Maybe')), 'error:22023');
select test.check('su_won_without_closed', test.cr(:'sadm', 'rpc_crm_stage_update', format('%L::uuid, p_is_won => true', test.pid('crm_opportunity_stages', :'S1', '稟議中'))), 'error:22023');
select test.check('su_post_win_and_closed', test.cr(:'sadm', 'rpc_crm_stage_update', format('%L::uuid, p_is_closed => true, p_is_post_win => true', test.pid('crm_opportunity_stages', :'S1', '稟議中'))), 'error:22023');
select test.check('su_empty_label', test.cr(:'sadm', 'rpc_crm_stage_update', format('%L::uuid, p_label => %L', test.pid('crm_opportunity_stages', :'S1', '稟議中'), '')), 'error:22023');
select test.check('su_rename_to_existing', test.cr(:'sadm', 'rpc_crm_stage_update', format('%L::uuid, p_api_name => %L', test.pid('crm_opportunity_stages', :'S1', '稟議中'), '調査')), 'error:23505');

-- 改名: 商談の stage_name が追従し、手で直した確度・売上予測分類と、更新日時・更新者は動かない
select test.check('rn_before_stage', test.pg(format('select stage_name from public.crm_opportunities where id = %L', :'O_1')), '調査');
select test.check('rn_rename_ok', test.cr(:'sadm', 'rpc_crm_stage_update', format('%L::uuid, p_api_name => %L', test.pid('crm_opportunity_stages', :'S1', '調査'), '事前調査')) ~ '^[0-9a-f-]{36}$', 'true');
select test.check('rn_opp_follows', test.pg(format('select stage_name from public.crm_opportunities where id = %L', :'O_1')), '事前調査');
select test.check('rn_probability_kept', test.pg(format('select probability::text from public.crm_opportunities where id = %L', :'O_1')), '77');
select test.check('rn_forecast_kept', test.pg(format('select forecast_category from public.crm_opportunities where id = %L', :'O_1')), 'Commit');
select test.check('rn_updated_at_kept', test.pg(format('select updated_at::text from public.crm_opportunities where id = %L', :'O_1')), :'ua_opp');
select test.check('rn_updated_by_kept', test.pg(format('select coalesce(updated_by::text, ''null'') from public.crm_opportunities where id = %L', :'O_1')), :'ub_opp');
select test.check('rn_change_log_one_more', test.pg(format('select (count(*) - %s)::text from public.change_log where table_name = ''crm_opportunities'' and row_pk ->> ''id'' = %L', :'cl_opp', :'O_1')), '1');
select test.check('rn_change_log_actor', test.pg(format(
  'select coalesce(l.actor_user_id::text, ''null'') from public.change_log l where l.table_name = ''crm_opportunities'' and l.row_pk ->> ''id'' = %L order by l.id desc limit 1', :'O_1')), :'sadm');
select test.check('rn_old_name_gone', test.pv('crm_opportunity_stages', :'S1', '調査', 'id'), 'none');
select test.check('rn_derived_still', test.pg(format('select is_closed::text || is_won::text from public.crm_opportunities where id = %L', :'O_1')), 'falsefalse');
-- 他の商談（別の space・同名のフェーズ）は動かない
select test.check('rn_other_space_untouched', test.pg(format('select count(*) from public.crm_opportunities where space_id = %L and stage_name = ''事前調査''', :'S2')), '0');
-- ふつうの付け替えは、これまでどおり確度を既定に戻し、更新日時を動かす
select test.check('rn_normal_move_ok', test.pg(format('update public.crm_opportunities set stage_name = ''初回面談/電話'' where id = %L', :'O_1')), 'rows:1');
select test.check('rn_normal_move_probability', test.pg(format('select probability::text from public.crm_opportunities where id = %L', :'O_1')), '30');
select test.check('rn_normal_move_updated_at', test.pg(format('select (updated_at > %L::timestamptz)::text from public.crm_opportunities where id = %L', :'ua_opp', :'O_1')), 'true');
-- ふつうの付け替えを明示の確度つきで: 印を使う経路の既存の動きが変わっていない
select test.check('rn_rename_back', test.cr(:'sadm', 'rpc_crm_stage_update', format('%L::uuid, p_api_name => %L', test.pid('crm_opportunity_stages', :'S1', '事前調査'), '調査')) ~ '^[0-9a-f-]{36}$', 'true');
select test.check('rn_rename_unused_stage_ok', test.pg(format('select count(*) from public.crm_opportunities where space_id = %L and stage_name = ''調査''', :'S1')), '0');
-- 空の既定を 2 回続けて改名しても追従する
select test.check('rn_chain_1', test.cr(:'sadm', 'rpc_crm_stage_update', format('%L::uuid, p_api_name => %L', test.pid('crm_opportunity_stages', :'S1', '初回面談/電話'), '初回面談')) ~ '^[0-9a-f-]{36}$', 'true');
select test.check('rn_chain_1_opp', test.pg(format('select stage_name from public.crm_opportunities where id = %L', :'O_1')), '初回面談');
select test.check('rn_chain_2', test.cr(:'sadm', 'rpc_crm_stage_update', format('%L::uuid, p_api_name => %L', test.pid('crm_opportunity_stages', :'S1', '初回面談'), '初回面談/電話')) ~ '^[0-9a-f-]{36}$', 'true');
select test.check('rn_chain_2_opp', test.pg(format('select stage_name from public.crm_opportunities where id = %L', :'O_1')), '初回面談/電話');
select test.check('rn_chain_probability', test.pg(format('select probability::text from public.crm_opportunities where id = %L', :'O_1')), '30');

-- -----------------------------------------------------------------------------
-- 3c) フェーズ: 無効にする・無効なフェーズ
-- -----------------------------------------------------------------------------
select test.check('ia_disable_ok', test.cr(:'sadm', 'rpc_crm_stage_update', format('%L::uuid, p_is_active => false', test.pid('crm_opportunity_stages', :'S1', '再提案'))) ~ '^[0-9a-f-]{36}$', 'true');
select test.check('ia_disabled', test.pv('crm_opportunity_stages', :'S1', '再提案', 'is_active'), 'false');
select test.check('ia_new_opp_denied', test.pg(format('insert into public.crm_opportunities (space_id, org_id, name, stage_name) values (%L,%L,%L,%L)', :'S1', :'O1', '無効に作る', '再提案')), 'error:22023');
select test.check('ia_move_denied', test.pg(format('update public.crm_opportunities set stage_name = ''再提案'' where id = %L', :'O_1')), 'error:22023');
select test.check('ia_move_denied_unchanged', test.pg(format('select stage_name from public.crm_opportunities where id = %L', :'O_1')), '初回面談/電話');
select test.check('ia_enable', test.cr(:'sadm', 'rpc_crm_stage_update', format('%L::uuid, p_is_active => true', test.pid('crm_opportunity_stages', :'S1', '再提案'))) ~ '^[0-9a-f-]{36}$', 'true');
select test.check('ia_move_after_enable_ok', test.pg(format('update public.crm_opportunities set stage_name = ''再提案'' where id = %L', :'O_1')), 'rows:1');
-- すでに付いている商談は、無効にしても読める・ほかの列を直せ・名前の変更に追従する
select test.check('ia_disable_used_ok', test.cr(:'sadm', 'rpc_crm_stage_update', format('%L::uuid, p_is_active => false', test.pid('crm_opportunity_stages', :'S1', '再提案'))) ~ '^[0-9a-f-]{36}$', 'true');
select test.check('ia_used_other_column_ok', test.pg(format('update public.crm_opportunities set name = %L where id = %L', '無効なフェーズの商談', :'O_1')), 'rows:1');
select test.check('ia_used_same_stage_ok', test.pg(format('update public.crm_opportunities set stage_name = ''再提案'' where id = %L', :'O_1')), 'rows:1');
select test.check('ia_rename_inactive_follows', test.cr(:'sadm', 'rpc_crm_stage_update', format('%L::uuid, p_api_name => %L', test.pid('crm_opportunity_stages', :'S1', '再提案'), '再々提案')) ~ '^[0-9a-f-]{36}$', 'true');
select test.check('ia_rename_inactive_opp', test.pg(format('select stage_name from public.crm_opportunities where id = %L', :'O_1')), '再々提案');
select test.check('ia_move_away_ok', test.pg(format('update public.crm_opportunities set stage_name = ''対応待ち'' where id = %L', :'O_1')), 'rows:1');
-- 既定のフェーズ（新既定）は無効にできない
select test.check('ia_default_inactive_denied', test.cr(:'sadm', 'rpc_crm_stage_update', format('%L::uuid, p_is_active => false', test.pid('crm_opportunity_stages', :'S1', '新既定'))), 'error:22023');
select test.check('ia_default_still_active', test.pv('crm_opportunity_stages', :'S1', '新既定', 'is_active'), 'true');

-- -----------------------------------------------------------------------------
-- 4) フェーズ: 使用中の属性の固定・既定・消す・並べ替える
-- -----------------------------------------------------------------------------
-- O_2 は「失注」（完了・受注でない）を使っている。O_1 は「対応待ち」（未完了）を使っている
select test.check('lk_closed_in_use_denied', test.cr(:'sadm', 'rpc_crm_stage_update', format('%L::uuid, p_is_closed => true', test.pid('crm_opportunity_stages', :'S1', '対応待ち'))), 'error:22023');
select test.check('lk_closed_in_use_message', test.msg(:'sadm', format('select public.rpc_crm_stage_update(%L::uuid, p_is_closed => true)', test.pid('crm_opportunity_stages', :'S1', '対応待ち'))),
  'picklist: 「対応待ち」は商談で使われているので、完了・受注は変えられません');
select test.check('lk_closed_in_use_unchanged', test.pv('crm_opportunity_stages', :'S1', '対応待ち', 'is_closed'), 'false');
select test.check('lk_won_in_use_denied', test.cr(:'sadm', 'rpc_crm_stage_update', format('%L::uuid, p_is_won => true', test.pid('crm_opportunity_stages', :'S1', '失注'))), 'error:22023');
select test.check('lk_reopen_in_use_denied', test.cr(:'sadm', 'rpc_crm_stage_update', format('%L::uuid, p_is_closed => false', test.pid('crm_opportunity_stages', :'S1', '失注'))), 'error:22023');
select test.check('lk_same_value_ok', test.cr(:'sadm', 'rpc_crm_stage_update', format('%L::uuid, p_is_closed => true, p_label => %L', test.pid('crm_opportunity_stages', :'S1', '失注'), '失注（見送り）')) ~ '^[0-9a-f-]{36}$', 'true');
select test.check('lk_other_attrs_in_use_ok', test.cr(:'sadm', 'rpc_crm_stage_update', format('%L::uuid, p_is_post_win => true, p_default_probability => 10', test.pid('crm_opportunity_stages', :'S1', '対応待ち'))) ~ '^[0-9a-f-]{36}$', 'true');
select test.check('lk_other_attrs_value', test.pv('crm_opportunity_stages', :'S1', '対応待ち', 'is_post_win') || test.pv('crm_opportunity_stages', :'S1', '対応待ち', 'default_probability'), 'true10');
-- 使われていなければ変えられる（稟議中は誰も使っていない）
select test.check('lk_unused_closed_ok', test.cr(:'sadm', 'rpc_crm_stage_update', format('%L::uuid, p_is_closed => true, p_is_won => true, p_forecast_category => ''Closed''', test.pid('crm_opportunity_stages', :'S1', '稟議中'))) ~ '^[0-9a-f-]{36}$', 'true');
select test.check('lk_unused_closed_value', test.pv('crm_opportunity_stages', :'S1', '稟議中', 'is_closed') || test.pv('crm_opportunity_stages', :'S1', '稟議中', 'is_won'), 'truetrue');
select test.check('lk_unused_reopen_ok', test.cr(:'sadm', 'rpc_crm_stage_update', format('%L::uuid, p_is_closed => false, p_is_won => false, p_forecast_category => ''Pipeline''', test.pid('crm_opportunity_stages', :'S1', '稟議中'))) ~ '^[0-9a-f-]{36}$', 'true');
-- 使われているかどうかは、その space の商談だけで見る（別の space の同名は関係ない）
select test.check('lk_other_space_name_unused', test.cr(:'s2adm', 'rpc_crm_stage_update', format('%L::uuid, p_is_closed => true, p_forecast_category => ''Omitted''', test.pid('crm_opportunity_stages', :'S2', '再提案'))) ~ '^[0-9a-f-]{36}$', 'true');
select test.check('lk_other_space_name_restore', test.cr(:'s2adm', 'rpc_crm_stage_update', format('%L::uuid, p_is_closed => false, p_forecast_category => ''Pipeline''', test.pid('crm_opportunity_stages', :'S2', '再提案'))) ~ '^[0-9a-f-]{36}$', 'true');

-- 既定
select test.check('df_off_denied', test.cr(:'sadm', 'rpc_crm_stage_update', format('%L::uuid, p_is_default => false', test.pid('crm_opportunity_stages', :'S1', '新既定'))), 'error:22023');
select test.check('df_closed_default_denied', test.cr(:'sadm', 'rpc_crm_stage_update', format('%L::uuid, p_is_closed => true', test.pid('crm_opportunity_stages', :'S1', '新既定'))), 'error:22023');
select test.check('df_swap_to_closed_denied', test.cr(:'sadm', 'rpc_crm_stage_update', format('%L::uuid, p_is_default => true', test.pid('crm_opportunity_stages', :'S1', '失注'))), 'error:22023');
select test.check('df_swap_to_inactive_denied', test.cr(:'sadm', 'rpc_crm_stage_update', format('%L::uuid, p_is_default => true', test.pid('crm_opportunity_stages', :'S1', '再々提案'))), 'error:22023');
select test.check('df_still_one_after_denied', test.ndef('crm_opportunity_stages', :'S1') || test.pv('crm_opportunity_stages', :'S1', '新既定', 'is_default'), '1true');
select test.check('df_swap_back_ok', test.cr(:'sadm', 'rpc_crm_stage_update', format('%L::uuid, p_is_default => true', test.pid('crm_opportunity_stages', :'S1', '見積提出'))) ~ '^[0-9a-f-]{36}$', 'true');
select test.check('df_swap_back_one', test.ndef('crm_opportunity_stages', :'S1') || test.pv('crm_opportunity_stages', :'S1', '見積提出', 'is_default') || test.pv('crm_opportunity_stages', :'S1', '新既定', 'is_default'), '1truefalse');
select test.check('df_swap_same_ok', test.cr(:'sadm', 'rpc_crm_stage_update', format('%L::uuid, p_is_default => true', test.pid('crm_opportunity_stages', :'S1', '見積提出'))) ~ '^[0-9a-f-]{36}$', 'true');

-- 消す
select test.check('dl_in_use_denied', test.vd(:'sadm', 'rpc_crm_stage_delete', format('%L::uuid', test.pid('crm_opportunity_stages', :'S1', '失注'))), 'error:22023');
select test.check('dl_in_use_message', test.msg(:'sadm', format('select public.rpc_crm_stage_delete(%L::uuid)', test.pid('crm_opportunity_stages', :'S1', '失注'))),
  'picklist: 「失注」は商談で使われているので消せません。無効にしてください');
select test.check('dl_in_use_still_there', test.pv('crm_opportunity_stages', :'S1', '失注', 'id') <> 'none', 'true');
select test.check('dl_default_denied', test.vd(:'sadm', 'rpc_crm_stage_delete', format('%L::uuid', test.pid('crm_opportunity_stages', :'S1', '見積提出'))), 'error:22023');
-- 「新既定」を使っている商談（既定で作る商談）があるので、先に付け替える
select test.check('dl_new_default_in_use', test.vd(:'sadm', 'rpc_crm_stage_delete', format('%L::uuid', test.pid('crm_opportunity_stages', :'S1', '新既定'))), 'error:22023');
select test.check('dl_move_opp_away', test.pg(format('update public.crm_opportunities set stage_name = ''対応待ち'' where space_id = %L and stage_name = ''新既定''', :'S1')), 'rows:1');
select test.check('dl_unused_ok', test.vd(:'sadm', 'rpc_crm_stage_delete', format('%L::uuid', test.pid('crm_opportunity_stages', :'S1', '新既定'))), '');
select test.check('dl_unused_gone', test.pv('crm_opportunity_stages', :'S1', '新既定', 'id'), 'none');
select test.check('dl_sort_not_renumbered', test.pv('crm_opportunity_stages', :'S1', '稟議中', 'sort_order'), '11');
select test.check('dl_after_delete_defaults', test.ndef('crm_opportunity_stages', :'S1'), '1');
select test.check('dl_unused_by_owner_ok', test.vd(:'own', 'rpc_crm_stage_delete', format('%L::uuid', test.pid('crm_opportunity_stages', :'S1', '社内確認'))), '');
select test.check('dl_mfa_aal1_denied', test.vd(:'madm', 'rpc_crm_stage_delete', format('%L::uuid', test.pid('crm_opportunity_stages', :'S1', 'Mfa1'))), 'error:42501');
select test.check('dl_mfa_aal2_ok', test.vd(:'madm', 'rpc_crm_stage_delete', format('%L::uuid', test.pid('crm_opportunity_stages', :'S1', 'Mfa1')), 'aal2'), '');

-- 並べ替え
select test.check('ro_reverse_ok', test.rd(:'sadm', 'rpc_crm_stage_reorder', format('%L::uuid, array[%s]', :'S1', test.uuids('crm_opportunity_stages', :'S1', 's.sort_order desc'))),
  (select count(*)::text from public.crm_opportunity_stages where space_id = :'S1'));
select test.check('ro_reverse_first', (select api_name from public.crm_opportunity_stages where space_id = :'S1' order by sort_order limit 1), '辞退');
select test.check('ro_sort_contiguous', (select string_agg(sort_order::text, ',' order by sort_order) = string_agg(n::text, ',' order by n) from (
  select sort_order, row_number() over (order by sort_order) n from public.crm_opportunity_stages where space_id = :'S1') q), 'true');
select test.check('ro_returns_in_order', test.as('authenticated', :'sadm', format(
  'select string_agg(x.sort_order::text, '','') from (select * from public.rpc_crm_stage_reorder(%L::uuid, array[%s])) x', :'S1', test.uuids('crm_opportunity_stages', :'S1', 's.sort_order'))),
  (select string_agg(n::text, ',') from generate_series(1, (select count(*) from public.crm_opportunity_stages where space_id = :'S1')::int) n));
select test.check('ro_missing_one', test.rd(:'sadm', 'rpc_crm_stage_reorder', format('%L::uuid, array[%s]', :'S1',
  (select string_agg(quote_literal(id::text) || '::uuid', ',') from (select id from public.crm_opportunity_stages where space_id = :'S1' order by sort_order offset 1) q))), 'error:22023');
select test.check('ro_duplicate', test.rd(:'sadm', 'rpc_crm_stage_reorder', format('%L::uuid, array[%s,%L::uuid]', :'S1',
  (select string_agg(quote_literal(id::text) || '::uuid', ',') from (select id from public.crm_opportunity_stages where space_id = :'S1' order by sort_order offset 1) q),
  (select id::text from public.crm_opportunity_stages where space_id = :'S1' order by sort_order offset 1 limit 1))), 'error:22023');
select test.check('ro_other_space_id', test.rd(:'sadm', 'rpc_crm_stage_reorder', format('%L::uuid, array[%s,%L::uuid]', :'S1',
  (select string_agg(quote_literal(id::text) || '::uuid', ',') from (select id from public.crm_opportunity_stages where space_id = :'S1' order by sort_order offset 1) q),
  test.pid('crm_opportunity_stages', :'S2', '受注'))), 'error:22023');
select test.check('ro_null_ids', test.as('authenticated', :'sadm', format('select count(*)::text from public.rpc_crm_stage_reorder(%L::uuid, null)', :'S1')), 'error:22023');
select test.check('ro_empty_ids', test.rd(:'sadm', 'rpc_crm_stage_reorder', format('%L::uuid, array[]::uuid[]', :'S1')), 'error:22023');
select test.check('ro_other_space_admin_denied', test.rd(:'s2adm', 'rpc_crm_stage_reorder', format('%L::uuid, array[%s]', :'S1', test.uuids('crm_opportunity_stages', :'S1', 's.sort_order'))), 'error:42501');
select test.check('ro_mfa_aal1_denied', test.rd(:'madm', 'rpc_crm_stage_reorder', format('%L::uuid, array[%s]', :'S1', test.uuids('crm_opportunity_stages', :'S1', 's.sort_order'))), 'error:42501');
select test.check('ro_failed_unchanged', (select api_name from public.crm_opportunity_stages where space_id = :'S1' order by sort_order limit 1), '辞退');
select test.check('ro_other_space_untouched', test.names('crm_opportunity_stages', :'S2'),
  '対応待ち,調査,初回面談/電話,見積提出,再提案,最終確認（内諾）,スケジュール調整,社内手続き,失注,受注,稟議中');

-- -----------------------------------------------------------------------------
-- 5) リード状況
-- -----------------------------------------------------------------------------
select test.check('ls_create_ok', test.cr(:'sadm', 'rpc_crm_lead_status_create', format('%L::uuid, %L', :'S1', '検討中')) ~ '^[0-9a-f-]{36}$', 'true');
select test.check('ls_create_sort', test.pv('crm_lead_statuses', :'S1', '検討中', 'sort_order'), '5');
select test.check('ls_create_label', test.pv('crm_lead_statuses', :'S1', '検討中', 'label') || test.pv('crm_lead_statuses', :'S1', '検討中', 'is_converted') || test.pv('crm_lead_statuses', :'S1', '検討中', 'is_default'), '検討中falsefalse');
select test.check('ls_create_created_by', test.pv('crm_lead_statuses', :'S1', '検討中', 'created_by'), :'sadm');
select test.check('ls_create_dup', test.cr(:'sadm', 'rpc_crm_lead_status_create', format('%L::uuid, %L', :'S1', '検討中')), 'error:23505');
select test.check('ls_create_empty', test.cr(:'sadm', 'rpc_crm_lead_status_create', format('%L::uuid, %L', :'S1', ' ')), 'error:22023');
select test.check('ls_create_81', test.cr(:'sadm', 'rpc_crm_lead_status_create', format('%L::uuid, %L', :'S1', repeat('あ', 81))), 'error:22023');
select test.check('ls_create_default_converted_denied', test.cr(:'sadm', 'rpc_crm_lead_status_create', format('%L::uuid, %L, p_is_converted => true, p_is_default => true', :'S1', '既定の変換済み')), 'error:22023');
select test.check('ls_create_default_converted_nothing', test.pv('crm_lead_statuses', :'S1', '既定の変換済み', 'id'), 'none');
select test.check('ls_default_unchanged_after_denied', test.pv('crm_lead_statuses', :'S1', '未対応', 'is_default'), 'true');
select test.check('ls_create_converted_ok', test.cr(:'sadm', 'rpc_crm_lead_status_create', format('%L::uuid, %L, p_is_converted => true', :'S1', '成約済み')) ~ '^[0-9a-f-]{36}$', 'true');
select test.check('ls_create_default_swaps', test.cr(:'sadm', 'rpc_crm_lead_status_create', format('%L::uuid, %L, p_is_default => true', :'S1', '新規')) ~ '^[0-9a-f-]{36}$', 'true');
select test.check('ls_default_swapped', test.ndef('crm_lead_statuses', :'S1') || test.pv('crm_lead_statuses', :'S1', '未対応', 'is_default') || test.pv('crm_lead_statuses', :'S1', '新規', 'is_default'), '1falsetrue');
select test.check('ls_new_lead_default', test.pg(format('insert into public.crm_leads (id, space_id, org_id, last_name, company) values (%L,%L,%L,%L,%L)', '94400000-0000-0000-0000-000000000002', :'S1', :'O1', '鈴木', '既定のリード')), 'rows:1');
select test.check('ls_new_lead_status', test.pg(format('select status from public.crm_leads where id = %L', '94400000-0000-0000-0000-000000000002')), '新規');
select test.check('ls_default_to_converted_denied', test.cr(:'sadm', 'rpc_crm_lead_status_update', format('%L::uuid, p_is_converted => true', test.pid('crm_lead_statuses', :'S1', '新規'))), 'error:22023');
select test.check('ls_default_off_denied', test.cr(:'sadm', 'rpc_crm_lead_status_update', format('%L::uuid, p_is_default => false', test.pid('crm_lead_statuses', :'S1', '新規'))), 'error:22023');
select test.check('ls_swap_to_converted_denied', test.cr(:'sadm', 'rpc_crm_lead_status_update', format('%L::uuid, p_is_default => true', test.pid('crm_lead_statuses', :'S1', '成約済み'))), 'error:22023');
select test.check('ls_rename_dup', test.cr(:'sadm', 'rpc_crm_lead_status_update', format('%L::uuid, p_api_name => %L', test.pid('crm_lead_statuses', :'S1', '見送り'), '対応中')), 'error:23505');
select test.check('ls_label', test.cr(:'sadm', 'rpc_crm_lead_status_update', format('%L::uuid, p_label => %L', test.pid('crm_lead_statuses', :'S1', '見送り'), '見送り（失注）')) ~ '^[0-9a-f-]{36}$', 'true');

-- 改名: リードが追従し、取引開始済みの印・更新日時は動かない
select test.check('ls_rename_ok', test.cr(:'sadm', 'rpc_crm_lead_status_update', format('%L::uuid, p_api_name => %L', test.pid('crm_lead_statuses', :'S1', '対応中'), 'フォロー中')) ~ '^[0-9a-f-]{36}$', 'true');
select test.check('ls_rename_lead_follows', test.pg(format('select status from public.crm_leads where id = %L', :'LD1')), 'フォロー中');
select test.check('ls_rename_lead_converted_kept', test.pg(format('select is_converted::text from public.crm_leads where id = %L', :'LD1')), 'false');
select test.check('ls_rename_updated_at_kept', test.pg(format('select updated_at::text from public.crm_leads where id = %L', :'LD1')), :'ua_lead');
select test.check('ls_rename_normal_update_touches', test.pg(format('update public.crm_leads set title = %L where id = %L', '部長', :'LD1')), 'rows:1');
select test.check('ls_rename_normal_update_updated_at', test.pg(format('select (updated_at > %L::timestamptz)::text from public.crm_leads where id = %L', :'ua_lead', :'LD1')), 'true');
select test.check('ls_converted_in_use_denied', test.cr(:'sadm', 'rpc_crm_lead_status_update', format('%L::uuid, p_is_converted => true', test.pid('crm_lead_statuses', :'S1', 'フォロー中'))), 'error:22023');
select test.check('ls_converted_in_use_message', test.msg(:'sadm', format('select public.rpc_crm_lead_status_update(%L::uuid, p_is_converted => true)', test.pid('crm_lead_statuses', :'S1', 'フォロー中'))),
  'picklist: 「フォロー中」はリードで使われているので、取引開始済みは変えられません');
select test.check('ls_converted_unused_on', test.cr(:'sadm', 'rpc_crm_lead_status_update', format('%L::uuid, p_is_converted => true', test.pid('crm_lead_statuses', :'S1', '見送り'))) ~ '^[0-9a-f-]{36}$', 'true');
select test.check('ls_converted_unused_off', test.cr(:'sadm', 'rpc_crm_lead_status_update', format('%L::uuid, p_is_converted => false', test.pid('crm_lead_statuses', :'S1', '見送り'))) ~ '^[0-9a-f-]{36}$', 'true');
-- 取引開始済みが 0 にならない
select test.check('ls_unconvert_one_of_two_ok', test.cr(:'sadm', 'rpc_crm_lead_status_update', format('%L::uuid, p_is_converted => false', test.pid('crm_lead_statuses', :'S1', '成約済み'))) ~ '^[0-9a-f-]{36}$', 'true');
select test.check('ls_unconvert_last_denied', test.cr(:'sadm', 'rpc_crm_lead_status_update', format('%L::uuid, p_is_converted => false', test.pid('crm_lead_statuses', :'S1', '取引開始済み'))), 'error:22023');
select test.check('ls_unconvert_last_message', test.msg(:'sadm', format('select public.rpc_crm_lead_status_update(%L::uuid, p_is_converted => false)', test.pid('crm_lead_statuses', :'S1', '取引開始済み'))),
  'picklist: 「取引開始済み」の状況が 1 つ必要です（リードの変換に使います）');
select test.check('ls_delete_last_converted_denied', test.vd(:'sadm', 'rpc_crm_lead_status_delete', format('%L::uuid', test.pid('crm_lead_statuses', :'S1', '取引開始済み'))), 'error:22023');
select test.check('ls_converted_still_one', (select count(*)::text from public.crm_lead_statuses where space_id = :'S1' and is_converted), '1');
-- 変換の関数は、設定を変えたあとも動く
select test.check('ls_convert_after_settings', test.as('authenticated', :'sadm', format(
  'select (public.rpc_crm_lead_convert(%L::uuid, null, %L, false))->>''account_created''', :'LD1', '変換後の取引先')), 'true');
select test.check('ls_convert_status', test.pg(format('select status || is_converted::text from public.crm_leads where id = %L', :'LD1')), '取引開始済みtrue');
-- 消す
select test.check('ls_delete_in_use_denied', test.vd(:'sadm', 'rpc_crm_lead_status_delete', format('%L::uuid', test.pid('crm_lead_statuses', :'S1', '取引開始済み'))), 'error:22023');
select test.check('ls_delete_default_denied', test.vd(:'sadm', 'rpc_crm_lead_status_delete', format('%L::uuid', test.pid('crm_lead_statuses', :'S1', '新規'))), 'error:22023');
select test.check('ls_delete_default_in_use_message', test.msg(:'sadm', format('select public.rpc_crm_lead_status_delete(%L::uuid)', test.pid('crm_lead_statuses', :'S1', '新規'))),
  'picklist: 既定の状況は消せません。先に別の状況を既定にしてください');
select test.check('ls_delete_unused_ok', test.vd(:'sadm', 'rpc_crm_lead_status_delete', format('%L::uuid', test.pid('crm_lead_statuses', :'S1', '見送り'))), '');
select test.check('ls_delete_unused_gone', test.pv('crm_lead_statuses', :'S1', '見送り', 'id'), 'none');
select test.check('ls_delete_converted_extra_ok', test.vd(:'sadm', 'rpc_crm_lead_status_delete', format('%L::uuid', test.pid('crm_lead_statuses', :'S1', '成約済み'))), '');
select test.check('ls_delete_other_space_denied', test.vd(:'s2adm', 'rpc_crm_lead_status_delete', format('%L::uuid', test.pid('crm_lead_statuses', :'S1', '検討中'))), 'error:42501');
-- 並べ替え
select test.check('ls_reorder_ok', test.rd(:'sadm', 'rpc_crm_lead_status_reorder', format('%L::uuid, array[%s]', :'S1', test.uuids('crm_lead_statuses', :'S1', 's.sort_order desc'))),
  (select count(*)::text from public.crm_lead_statuses where space_id = :'S1'));
select test.check('ls_reorder_first', (select api_name from public.crm_lead_statuses where space_id = :'S1' order by sort_order limit 1), '新規');
select test.check('ls_reorder_missing', test.rd(:'sadm', 'rpc_crm_lead_status_reorder', format('%L::uuid, array[%s]', :'S1',
  (select string_agg(quote_literal(id::text) || '::uuid', ',') from (select id from public.crm_lead_statuses where space_id = :'S1' order by sort_order offset 1) q))), 'error:22023');
select test.check('ls_reorder_other_space', test.rd(:'sadm', 'rpc_crm_lead_status_reorder', format('%L::uuid, array[%s]', :'S1', test.uuids('crm_lead_statuses', :'S2', 's.sort_order'))), 'error:22023');
select test.check('ls_reorder_null', test.as('authenticated', :'sadm', format('select count(*)::text from public.rpc_crm_lead_status_reorder(%L::uuid, null)', :'S1')), 'error:22023');
select test.check('ls_no_rows_space', test.cr(:'o2', 'rpc_crm_lead_status_create', format('%L::uuid, %L', :'S3', 'X1')), 'error:22023');

-- -----------------------------------------------------------------------------
-- 6) ToDo の状況
-- -----------------------------------------------------------------------------
select test.check('ts_create_ok', test.cr(:'sadm', 'rpc_crm_task_status_create', format('%L::uuid, %L', :'S1', '確認待ち')) ~ '^[0-9a-f-]{36}$', 'true');
select test.check('ts_create_sort', test.pv('crm_task_statuses', :'S1', '確認待ち', 'sort_order'), '6');
select test.check('ts_create_defaults', test.pv('crm_task_statuses', :'S1', '確認待ち', 'is_closed') || test.pv('crm_task_statuses', :'S1', '確認待ち', 'is_default') || test.pv('crm_task_statuses', :'S1', '確認待ち', 'label'), 'falsefalse確認待ち');
select test.check('ts_create_dup', test.cr(:'sadm', 'rpc_crm_task_status_create', format('%L::uuid, %L', :'S1', '確認待ち')), 'error:23505');
select test.check('ts_create_empty', test.cr(:'sadm', 'rpc_crm_task_status_create', format('%L::uuid, %L', :'S1', '')), 'error:22023');
select test.check('ts_create_81', test.cr(:'sadm', 'rpc_crm_task_status_create', format('%L::uuid, %L', :'S1', repeat('あ', 81))), 'error:22023');
select test.check('ts_create_default_closed_denied', test.cr(:'sadm', 'rpc_crm_task_status_create', format('%L::uuid, %L, p_is_closed => true, p_is_default => true', :'S1', '既定の完了')), 'error:22023');
select test.check('ts_create_closed_ok', test.cr(:'sadm', 'rpc_crm_task_status_create', format('%L::uuid, %L, p_is_closed => true', :'S1', '中止')) ~ '^[0-9a-f-]{36}$', 'true');
select test.check('ts_rename_ok', test.cr(:'sadm', 'rpc_crm_task_status_update', format('%L::uuid, p_api_name => %L', test.pid('crm_task_statuses', :'S1', '進行中'), '作業中')) ~ '^[0-9a-f-]{36}$', 'true');
select test.check('ts_rename_task_follows', test.pg(format('select status from public.crm_activities where id = %L', :'TK1')), '作業中');
select test.check('ts_rename_closed_kept', test.pg(format('select is_closed::text from public.crm_activities where id = %L', :'TK1')), 'false');
select test.check('ts_rename_updated_at_kept', test.pg(format('select updated_at::text from public.crm_activities where id = %L', :'TK1')), :'ua_task');
select test.check('ts_rename_dup', test.cr(:'sadm', 'rpc_crm_task_status_update', format('%L::uuid, p_api_name => %L', test.pid('crm_task_statuses', :'S1', '延期'), '完了')), 'error:23505');
select test.check('ts_closed_in_use_denied', test.cr(:'sadm', 'rpc_crm_task_status_update', format('%L::uuid, p_is_closed => true', test.pid('crm_task_statuses', :'S1', '作業中'))), 'error:22023');
select test.check('ts_closed_in_use_message', test.msg(:'sadm', format('select public.rpc_crm_task_status_update(%L::uuid, p_is_closed => true)', test.pid('crm_task_statuses', :'S1', '作業中'))),
  'picklist: 「作業中」は ToDo で使われているので、完了は変えられません');
select test.check('ts_closed_unused_on', test.cr(:'sadm', 'rpc_crm_task_status_update', format('%L::uuid, p_is_closed => true', test.pid('crm_task_statuses', :'S1', '延期'))) ~ '^[0-9a-f-]{36}$', 'true');
select test.check('ts_closed_unused_off', test.cr(:'sadm', 'rpc_crm_task_status_update', format('%L::uuid, p_is_closed => false', test.pid('crm_task_statuses', :'S1', '延期'))) ~ '^[0-9a-f-]{36}$', 'true');
select test.check('ts_default_off_denied', test.cr(:'sadm', 'rpc_crm_task_status_update', format('%L::uuid, p_is_default => false', test.pid('crm_task_statuses', :'S1', '未着手'))), 'error:22023');
select test.check('ts_default_closed_denied', test.cr(:'sadm', 'rpc_crm_task_status_update', format('%L::uuid, p_is_closed => true', test.pid('crm_task_statuses', :'S1', '未着手'))), 'error:22023');
select test.check('ts_swap_to_closed_denied', test.cr(:'sadm', 'rpc_crm_task_status_update', format('%L::uuid, p_is_default => true', test.pid('crm_task_statuses', :'S1', '完了'))), 'error:22023');
select test.check('ts_swap_ok', test.cr(:'sadm', 'rpc_crm_task_status_update', format('%L::uuid, p_is_default => true', test.pid('crm_task_statuses', :'S1', '待機中'))) ~ '^[0-9a-f-]{36}$', 'true');
select test.check('ts_swap_one', test.ndef('crm_task_statuses', :'S1') || test.pv('crm_task_statuses', :'S1', '待機中', 'is_default') || test.pv('crm_task_statuses', :'S1', '未着手', 'is_default'), '1truefalse');
select test.check('ts_new_activity_default', test.pg(format('insert into public.crm_activities (id, space_id, org_id, sobject, subject) values (%L,%L,%L,''Task'',%L)', '94500000-0000-0000-0000-000000000002', :'S1', :'O1', '既定で作る')), 'rows:1');
select test.check('ts_new_activity_status', test.pg(format('select status from public.crm_activities where id = %L', '94500000-0000-0000-0000-000000000002')), '待機中');
-- 完了が 0 にならない
select test.check('ts_unclose_one_of_two_ok', test.cr(:'sadm', 'rpc_crm_task_status_update', format('%L::uuid, p_is_closed => false', test.pid('crm_task_statuses', :'S1', '中止'))) ~ '^[0-9a-f-]{36}$', 'true');
select test.check('ts_unclose_last_denied', test.cr(:'sadm', 'rpc_crm_task_status_update', format('%L::uuid, p_is_closed => false', test.pid('crm_task_statuses', :'S1', '完了'))), 'error:22023');
select test.check('ts_unclose_last_message', test.msg(:'sadm', format('select public.rpc_crm_task_status_update(%L::uuid, p_is_closed => false)', test.pid('crm_task_statuses', :'S1', '完了'))),
  'picklist: 「完了」の状況が 1 つ必要です（ToDo を完了にするときに使います）');
select test.check('ts_delete_last_closed_denied', test.vd(:'sadm', 'rpc_crm_task_status_delete', format('%L::uuid', test.pid('crm_task_statuses', :'S1', '完了'))), 'error:22023');
select test.check('ts_closed_still_there', test.pv('crm_task_statuses', :'S1', '完了', 'is_closed'), 'true');
-- 消す
select test.check('ts_delete_in_use_denied', test.vd(:'sadm', 'rpc_crm_task_status_delete', format('%L::uuid', test.pid('crm_task_statuses', :'S1', '作業中'))), 'error:22023');
select test.check('ts_delete_default_in_use_denied', test.vd(:'sadm', 'rpc_crm_task_status_delete', format('%L::uuid', test.pid('crm_task_statuses', :'S1', '待機中'))), 'error:22023');
select test.check('ts_delete_unused_ok', test.vd(:'sadm', 'rpc_crm_task_status_delete', format('%L::uuid', test.pid('crm_task_statuses', :'S1', '延期'))), '');
select test.check('ts_delete_unused_gone', test.pv('crm_task_statuses', :'S1', '延期', 'id'), 'none');
select test.check('ts_delete_extra_closed_ok', test.vd(:'sadm', 'rpc_crm_task_status_delete', format('%L::uuid', test.pid('crm_task_statuses', :'S1', '中止'))), '');
select test.check('ts_delete_unknown', test.vd(:'sadm', 'rpc_crm_task_status_delete', format('%L::uuid', :'NONE')), 'error:42501');
-- 並べ替え
select test.check('ts_reorder_ok', test.rd(:'sadm', 'rpc_crm_task_status_reorder', format('%L::uuid, array[%s]', :'S1', test.uuids('crm_task_statuses', :'S1', 's.sort_order desc'))),
  (select count(*)::text from public.crm_task_statuses where space_id = :'S1'));
select test.check('ts_reorder_first', (select api_name from public.crm_task_statuses where space_id = :'S1' order by sort_order limit 1), '確認待ち');
select test.check('ts_reorder_duplicate', test.rd(:'sadm', 'rpc_crm_task_status_reorder', format('%L::uuid, array[%s,%L::uuid]', :'S1',
  (select string_agg(quote_literal(id::text) || '::uuid', ',') from (select id from public.crm_task_statuses where space_id = :'S1' order by sort_order offset 1) q),
  (select id::text from public.crm_task_statuses where space_id = :'S1' order by sort_order offset 1 limit 1))), 'error:22023');
select test.check('ts_reorder_null', test.as('authenticated', :'sadm', format('select count(*)::text from public.rpc_crm_task_status_reorder(%L::uuid, null)', :'S1')), 'error:22023');
select test.check('ts_no_rows_space', test.cr(:'o2', 'rpc_crm_task_status_create', format('%L::uuid, %L', :'S3', 'X1')), 'error:22023');

-- -----------------------------------------------------------------------------
-- 7) 追従と他のトリガー
-- -----------------------------------------------------------------------------
-- PR12 のカスタム項目・change_log・活動の派生が、名前の変更への追従で壊れない
select test.check('tg_custom_fields_set', test.pg(format('update public.crm_opportunities set custom_fields = ''{"Memo__c":"a"}''::jsonb where id = %L', :'O_1')), 'rows:1');
select test.pg(format('select count(*)::text from public.change_log where table_name = ''crm_opportunities'' and row_pk ->> ''id'' = %L', :'O_1')) as cl_opp2 \gset
select test.pg(format('select updated_at::text from public.crm_opportunities where id = %L', :'O_1')) as ua_opp2 \gset
select test.check('tg_rename_with_custom_fields', test.cr(:'sadm', 'rpc_crm_stage_update', format('%L::uuid, p_api_name => %L', test.pid('crm_opportunity_stages', :'S1', '対応待ち'), '待ち')) ~ '^[0-9a-f-]{36}$', 'true');
select test.check('tg_custom_fields_kept', test.pg(format('select custom_fields::text from public.crm_opportunities where id = %L', :'O_1')), '{"Memo__c": "a"}');
select test.check('tg_opp_stage_follows', test.pg(format('select stage_name from public.crm_opportunities where id = %L', :'O_1')), '待ち');
select test.check('tg_opp_updated_at_kept', test.pg(format('select updated_at::text from public.crm_opportunities where id = %L', :'O_1')), :'ua_opp2');
select test.check('tg_opp_change_log_one_more', test.pg(format('select (count(*) - %s)::text from public.change_log where table_name = ''crm_opportunities'' and row_pk ->> ''id'' = %L', :'cl_opp2', :'O_1')), '1');
select test.check('tg_opp_change_log_columns', test.pg(format(
  'select array_to_string(l.changed_columns, '','') from public.change_log l where l.table_name = ''crm_opportunities'' and l.row_pk ->> ''id'' = %L order by l.id desc limit 1', :'O_1')), 'stage_name');
-- 名前を変えた値の表自体にも、change_log が残る
select test.check('tg_stage_change_log', test.pg(format(
  'select (count(*) >= 1)::text from public.change_log l where l.table_name = ''crm_opportunity_stages'' and l.row_pk ->> ''id'' = %L and l.op = ''U''', test.pid('crm_opportunity_stages', :'S1', '待ち'))), 'true');
-- 同じ文の中で 2 つの商談が同時に追従しても、確度は各自の値のまま
select test.check('tg_two_opps_setup', test.pg(format('insert into public.crm_opportunities (id, space_id, org_id, name, stage_name, probability) values (%L,%L,%L,%L,''最終確認（内諾）'',55)', '94200000-0000-0000-0000-000000000003', :'S1', :'O1', '確度55')), 'rows:1');
select test.check('tg_two_opps_setup2', test.pg(format('insert into public.crm_opportunities (id, space_id, org_id, name, stage_name, probability) values (%L,%L,%L,%L,''最終確認（内諾）'',33)', '94200000-0000-0000-0000-000000000004', :'S1', :'O1', '確度33')), 'rows:1');
select test.check('tg_two_opps_rename', test.cr(:'sadm', 'rpc_crm_stage_update', format('%L::uuid, p_api_name => %L', test.pid('crm_opportunity_stages', :'S1', '最終確認（内諾）'), '最終確認')) ~ '^[0-9a-f-]{36}$', 'true');
select test.check('tg_two_opps_probabilities', test.pg(format('select string_agg(probability::text, '','' order by probability) from public.crm_opportunities where space_id = %L and stage_name = ''最終確認''', :'S1')), '33,55');
-- 改名のあと、同じ名前を別の値として作り直しても、前の行には影響しない
select test.check('tg_name_reuse', test.cr(:'sadm', 'rpc_crm_stage_create', format('%L::uuid, %L', :'S1', '最終確認（内諾）')) ~ '^[0-9a-f-]{36}$', 'true');
select test.check('tg_name_reuse_opps_unchanged', test.pg(format('select count(*) from public.crm_opportunities where space_id = %L and stage_name = ''最終確認''', :'S1')), '2');
-- 値の表に直接書くことはできない（画面は読むだけ）
select test.check('tg_direct_update_denied', test.as('authenticated', :'sadm', format('update public.crm_opportunity_stages set label = ''x'' where space_id = %L', :'S1')), 'error:42501');
select test.check('tg_direct_insert_denied', test.as('authenticated', :'sadm', format('insert into public.crm_lead_statuses (space_id, org_id, api_name, label, sort_order) values (%L,%L,''x'',''x'',99)', :'S1', :'O1')), 'error:42501');
select test.check('tg_direct_delete_denied', test.as('authenticated', :'sadm', format('delete from public.crm_task_statuses where space_id = %L', :'S1')), 'error:42501');
-- 読むのは、これまでどおり（付けられる人も付けられない人も、チェックのある人は読める）
select test.check('tg_read_writer', test.as('authenticated', :'wr', format('select count(*)::text from public.crm_opportunity_stages where space_id = %L', :'S1')),
  (select count(*)::text from public.crm_opportunity_stages where space_id = :'S1'));
select test.check('tg_read_client_none', test.as('authenticated', :'cl', format('select count(*)::text from public.crm_opportunity_stages where space_id = %L', :'S1')), '0');

-- -----------------------------------------------------------------------------
-- 8) 実行権・表の権限・カタログ・最後の 1 件
-- -----------------------------------------------------------------------------
select test.check('fp_rpc_authenticated', (
  select string_agg(test.fn_priv('authenticated', f), ',' order by f) from unnest(array[
    'public.rpc_crm_stage_create(uuid,text,text,integer,boolean,boolean,boolean,text,boolean,boolean)',
    'public.rpc_crm_stage_update(uuid,text,text,boolean,boolean,boolean,boolean,boolean,integer,text)',
    'public.rpc_crm_stage_delete(uuid)', 'public.rpc_crm_stage_reorder(uuid,uuid[],uuid[])',
    'public.rpc_crm_lead_status_create(uuid,text,text,boolean,boolean)', 'public.rpc_crm_lead_status_update(uuid,text,text,boolean,boolean)',
    'public.rpc_crm_lead_status_delete(uuid)', 'public.rpc_crm_lead_status_reorder(uuid,uuid[],uuid[])',
    'public.rpc_crm_task_status_create(uuid,text,text,boolean,boolean)', 'public.rpc_crm_task_status_update(uuid,text,text,boolean,boolean)',
    'public.rpc_crm_task_status_delete(uuid)', 'public.rpc_crm_task_status_reorder(uuid,uuid[],uuid[])']) f),
  'true,true,true,true,true,true,true,true,true,true,true,true');
select test.check('fp_rpc_anon_none', (
  select string_agg(test.fn_priv('anon', f), ',' order by f) from unnest(array[
    'public.rpc_crm_stage_create(uuid,text,text,integer,boolean,boolean,boolean,text,boolean,boolean)',
    'public.rpc_crm_stage_update(uuid,text,text,boolean,boolean,boolean,boolean,boolean,integer,text)',
    'public.rpc_crm_stage_delete(uuid)', 'public.rpc_crm_stage_reorder(uuid,uuid[],uuid[])',
    'public.rpc_crm_lead_status_create(uuid,text,text,boolean,boolean)', 'public.rpc_crm_lead_status_update(uuid,text,text,boolean,boolean)',
    'public.rpc_crm_lead_status_delete(uuid)', 'public.rpc_crm_lead_status_reorder(uuid,uuid[],uuid[])',
    'public.rpc_crm_task_status_create(uuid,text,text,boolean,boolean)', 'public.rpc_crm_task_status_update(uuid,text,text,boolean,boolean)',
    'public.rpc_crm_task_status_delete(uuid)', 'public.rpc_crm_task_status_reorder(uuid,uuid[],uuid[])']) f),
  'false,false,false,false,false,false,false,false,false,false,false,false');
select test.check('fp_rpc_service_role_none', test.fn_priv('service_role', 'public.rpc_crm_stage_create(uuid,text,text,integer,boolean,boolean,boolean,text,boolean,boolean)'), 'false');
select test.check('fp_rpc_not_public', (
  select string_agg(test.fn_public(f), ',') from unnest(array[
    'public.rpc_crm_stage_delete(uuid)', 'public.rpc_crm_stage_reorder(uuid,uuid[],uuid[])',
    'public.rpc_crm_lead_status_delete(uuid)', 'public.rpc_crm_task_status_delete(uuid)']) f), 'false,false,false,false');
select test.check('fp_internal_not_callable', (
  select string_agg(test.fn_priv(r, f), ',') from unnest(array['authenticated', 'anon', 'service_role']) r,
    unnest(array['public.crm_picklist_authorize(uuid)', 'public.crm_picklist_check(text,uuid)', 'public.crm_picklist_in_use(text,uuid,text)',
                 'public.crm_picklist_lock_users(text)', 'public.crm_picklist_serialize(text,uuid)', 'public.crm_picklist_text(text,text)',
                 'public.crm_untouch_on_rename()', 'public.crm_picklist_assign_guard(uuid,uuid,text)']) f),
  'false,false,false,false,false,false,false,false,false,false,false,false,false,false,false,false,false,false,false,false,false,false,false,false');
select test.check('fp_definer_search_path', (
  select string_agg(p.proname || ':' || p.prosecdef::text || ':' || coalesce(array_to_string(p.proconfig, ','), ''), ',' order by p.proname)
    from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname ~ '^rpc_crm_(stage|lead_status|task_status)_(create|update|delete|reorder)$'),
  'rpc_crm_lead_status_create:true:search_path=pg_catalog, pg_temp,rpc_crm_lead_status_delete:true:search_path=pg_catalog, pg_temp,rpc_crm_lead_status_reorder:true:search_path=pg_catalog, pg_temp,rpc_crm_lead_status_update:true:search_path=pg_catalog, pg_temp,rpc_crm_stage_create:true:search_path=pg_catalog, pg_temp,rpc_crm_stage_delete:true:search_path=pg_catalog, pg_temp,rpc_crm_stage_reorder:true:search_path=pg_catalog, pg_temp,rpc_crm_stage_update:true:search_path=pg_catalog, pg_temp,rpc_crm_task_status_create:true:search_path=pg_catalog, pg_temp,rpc_crm_task_status_delete:true:search_path=pg_catalog, pg_temp,rpc_crm_task_status_reorder:true:search_path=pg_catalog, pg_temp,rpc_crm_task_status_update:true:search_path=pg_catalog, pg_temp');
select test.check('fp_single_overload', (
  select count(*)::text from pg_proc p where p.pronamespace = 'public'::regnamespace
     and (p.proname ~ '^rpc_crm_(stage|lead_status|task_status)_(create|update|delete|reorder)$' or p.proname like 'crm_picklist_%' or p.proname = 'crm_untouch_on_rename')), '21');
select test.check('tp_stage_select', test.tbl_priv('authenticated', 'public.crm_opportunity_stages', 'select'), 'true');
select test.check('tp_no_write', (
  select string_agg(test.tbl_priv('authenticated', t, p), ',') from unnest(array['public.crm_opportunity_stages', 'public.crm_lead_statuses', 'public.crm_task_statuses']) t,
    unnest(array['insert', 'update', 'delete']) p), 'false,false,false,false,false,false,false,false,false');
select test.check('cat_untouch_triggers', (select count(*)::text from pg_trigger g join pg_proc f on f.oid = g.tgfoid
  where g.tgname = 'crm_untouch_on_rename' and not g.tgisinternal and f.proname = 'crm_untouch_on_rename'), '3');
select test.check('cat_untouch_after_touch', (select (min(g.tgname) filter (where f.proname = 'crm_touch') < min(g.tgname) filter (where f.proname = 'crm_untouch_on_rename'))::text
  from pg_trigger g join pg_proc f on f.oid = g.tgfoid where g.tgrelid = to_regclass('public.crm_opportunities') and not g.tgisinternal), 'true');
select test.check('cat_assert_fn_ok', test.pg('select public.crm_assert_catalog()::text'), '');

-- 最後の 1 件は消せない（S2: 付けられる人 s2adm。ほかの行は手で消して 1 件にする）
select test.check('last_prep_stage', test.pg(format('delete from public.crm_opportunity_stages where space_id = %L and api_name <> ''受注''', :'S2')), 'rows:10');
select test.check('last_stage_denied', test.vd(:'s2adm', 'rpc_crm_stage_delete', format('%L::uuid', test.pid('crm_opportunity_stages', :'S2', '受注'))), 'error:22023');
select test.check('last_stage_message', test.msg(:'s2adm', format('select public.rpc_crm_stage_delete(%L::uuid)', test.pid('crm_opportunity_stages', :'S2', '受注'))), 'picklist: 最後の 1 件のフェーズは消せません');
select test.check('last_prep_lead', test.pg(format('delete from public.crm_lead_statuses where space_id = %L and api_name <> ''見送り''', :'S2')), 'rows:3');
select test.check('last_lead_denied', test.vd(:'s2adm', 'rpc_crm_lead_status_delete', format('%L::uuid', test.pid('crm_lead_statuses', :'S2', '見送り'))), 'error:22023');
select test.check('last_prep_task', test.pg(format('delete from public.crm_task_statuses where space_id = %L and api_name <> ''延期''', :'S2')), 'rows:4');
select test.check('last_task_denied', test.vd(:'s2adm', 'rpc_crm_task_status_delete', format('%L::uuid', test.pid('crm_task_statuses', :'S2', '延期'))), 'error:22023');
select test.check('last_still_there', test.cnt('crm_opportunity_stages', :'S2') || test.cnt('crm_lead_statuses', :'S2') || test.cnt('crm_task_statuses', :'S2'), '111');

-- -----------------------------------------------------------------------------
-- 9) codex 1 周目の是正: 再有効化・無効なフェーズの確認・並べ替えの古さ・参照する行のロック
-- -----------------------------------------------------------------------------
\set OP1 '94200000-0000-0000-0000-000000000011'
\set OP2 '94200000-0000-0000-0000-000000000012'
\set LD3 '94400000-0000-0000-0000-000000000003'
\set LD4 '94400000-0000-0000-0000-000000000004'
\set TK3 '94500000-0000-0000-0000-000000000003'

-- 9a) 再有効化（rpc_crm_enable_space）は、直した・消した初期値を戻さない（表ごとに、空のときだけ入れる）
select test.names('crm_opportunity_stages', :'S1') as re_stage_names \gset
select test.names('crm_lead_statuses', :'S1') as re_lead_names \gset
select test.names('crm_task_statuses', :'S1') as re_task_names \gset
select test.check('re_s1_stage_renamed_seed_gone', test.pv('crm_opportunity_stages', :'S1', '対応待ち', 'id'), 'none');
select test.check('re_s1_lead_deleted_seed_gone', test.pv('crm_lead_statuses', :'S1', '見送り', 'id'), 'none');
select test.check('re_s1_task_deleted_seed_gone', test.pv('crm_task_statuses', :'S1', '延期', 'id'), 'none');
select test.check('re_s1_enable_again', test.as('authenticated', :'sadm', format('select public.rpc_crm_enable_space(%L::uuid)::text', :'S1')), '');
select test.check('re_s1_stage_names_same', test.names('crm_opportunity_stages', :'S1'), :'re_stage_names');
select test.check('re_s1_lead_names_same', test.names('crm_lead_statuses', :'S1'), :'re_lead_names');
select test.check('re_s1_task_names_same', test.names('crm_task_statuses', :'S1'), :'re_task_names');
select test.check('re_s1_renamed_seed_not_back', test.pv('crm_opportunity_stages', :'S1', '対応待ち', 'id'), 'none');
select test.check('re_s1_deleted_lead_not_back', test.pv('crm_lead_statuses', :'S1', '見送り', 'id'), 'none');
select test.check('re_s1_deleted_task_not_back', test.pv('crm_task_statuses', :'S1', '延期', 'id'), 'none');
select test.check('re_s1_defaults_still_one', test.ndef('crm_opportunity_stages', :'S1') || test.ndef('crm_lead_statuses', :'S1') || test.ndef('crm_task_statuses', :'S1'), '111');
-- 空になった表だけ入れ直す（S2: フェーズ 1・リード状況 0・ToDo の状況 1 にして呼ぶ）
select test.check('re_s2_prep_lead_empty', test.pg(format('delete from public.crm_lead_statuses where space_id = %L', :'S2')), 'rows:1');
select test.check('re_s2_enable', test.as('authenticated', :'s2adm', format('select public.rpc_crm_enable_space(%L::uuid)::text', :'S2')), '');
select test.check('re_s2_lead_seeded', test.cnt('crm_lead_statuses', :'S2'), '4');
select test.check('re_s2_stage_untouched', test.cnt('crm_opportunity_stages', :'S2'), '1');
select test.check('re_s2_task_untouched', test.cnt('crm_task_statuses', :'S2'), '1');
select test.check('re_s2_enable_twice', test.as('authenticated', :'s2adm', format('select public.rpc_crm_enable_space(%L::uuid)::text', :'S2')), '');
select test.check('re_s2_lead_still_four', test.cnt('crm_lead_statuses', :'S2'), '4');

-- 9b) 無効なフェーズは、どの入口からも新しく付けられない（22023）。無い名前は 23503
select test.check('x_inactive_create', test.cr(:'sadm', 'rpc_crm_stage_create', format('%L::uuid, %L', :'S1', '無効B')) ~ '^[0-9a-f-]{36}$', 'true');
select test.check('x_inactive_disable', test.cr(:'sadm', 'rpc_crm_stage_update', format('%L::uuid, p_is_active => false', test.pid('crm_opportunity_stages', :'S1', '無効B'))) ~ '^[0-9a-f-]{36}$', 'true');
select test.check('x_inactive_insert', test.pg(format('insert into public.crm_opportunities (space_id, org_id, name, stage_name) values (%L,%L,%L,%L)', :'S1', :'O1', '無効B商談', '無効B')), 'error:22023');
select test.check('x_setup_opp', test.pg(format('insert into public.crm_opportunities (id, space_id, org_id, account_id, name, stage_name) values (%L,%L,%L,%L,%L,''初回面談/電話'')', :'OP1', :'S1', :'O1', :'A1', '取込・更新の商談')), 'rows:1');
select test.check('x_update_record_inactive', test.as('authenticated', :'wr', format(
  'select case when public.crm_update_record(%L::uuid, ''Opportunity'', %L::uuid, ''{"stage_name":"無効B"}'', ''{}'', null) is null then null else ''ok'' end', :'S1', :'OP1')), 'error:22023');
select test.check('x_update_record_inactive_unchanged', test.pg(format('select stage_name from public.crm_opportunities where id = %L', :'OP1')), '初回面談/電話');
select test.check('x_update_record_active_ok', test.as('authenticated', :'wr', format(
  'select case when public.crm_update_record(%L::uuid, ''Opportunity'', %L::uuid, ''{"stage_name":"失注"}'', ''{}'', null) is null then null else ''ok'' end', :'S1', :'OP1')), 'ok');
select test.check('x_update_record_active_stage', test.pg(format('select stage_name from public.crm_opportunities where id = %L', :'OP1')), '失注');
-- 取り込み: 既存の行の更新で無効なフェーズに替えると、その行は失敗し、同じ束の新規の行も書かれない
create or replace function test.imp9(p_uid text, p_rows text) returns text language sql as $$
  select test.as('authenticated', p_uid, format(
    'select concat(r->>''committed'', '' '', coalesce(r->''errors''->0->>''code'', ''NULL'')) from (select public.rpc_crm_import(%L::uuid, ''Opportunity'', %L::jsonb, ''name_account'', true) as r) s',
    'b1000000-0000-0000-0000-000000000001', p_rows))
$$;
select test.check('x_import_inactive_update', test.imp9(:'wr',
  '[{"name":"取込の新規","account_ref":"取引先"},{"name":"取込・更新の商談","account_ref":"取引先","stage_name":"無効B"}]'), 'false 22023');
select test.check('x_import_inactive_batch_rolled_back', test.pg(format('select count(*) from public.crm_opportunities where space_id = %L and name = %L', :'S1', '取込の新規')), '0');
select test.check('x_import_inactive_unchanged', test.pg(format('select stage_name from public.crm_opportunities where id = %L', :'OP1')), '失注');
select test.check('x_import_active_update_ok', test.imp9(:'wr', '[{"name":"取込・更新の商談","account_ref":"取引先","stage_name":"調査"}]'), 'true NULL');
select test.check('x_import_active_stage', test.pg(format('select stage_name from public.crm_opportunities where id = %L', :'OP1')), '調査');
-- 無い名前は、トリガーが 23503 で断る（外部キーより前に）
select test.check('x_missing_stage_insert', test.pg(format('insert into public.crm_opportunities (space_id, org_id, name, stage_name) values (%L,%L,%L,%L)', :'S1', :'O1', '無い名前の商談', '存在しない')), 'error:23503');
select test.check('x_missing_stage_message', test.errmsg('postgres', null, format('insert into public.crm_opportunities (space_id, org_id, name, stage_name) values (%L,%L,%L,%L)', :'S1', :'O1', '無い名前の商談', '存在しない')) ~ '^crm_opportunities: stage .* not found', 'true');
select test.check('x_missing_stage_update', test.pg(format('update public.crm_opportunities set stage_name = ''存在しない'' where id = %L', :'OP1')), 'error:23503');
-- リードの変換: 既定のフェーズが無効（手で壊した場合）なら、商談を作るところで 22023 になり、変換は全部戻る
select test.pg(format('select api_name from public.crm_opportunity_stages where space_id = %L and is_default', :'S1')) as def_stage \gset
select test.check('x_conv_prep_lead', test.pg(format('insert into public.crm_leads (id, space_id, org_id, last_name, company) values (%L,%L,%L,%L,%L)', :'LD3', :'S1', :'O1', '変換', '変換商事')), 'rows:1');
select test.check('x_conv_prep_default_off', test.pg(format('update public.crm_opportunity_stages set is_active = false where space_id = %L and api_name = %L', :'S1', :'def_stage')), 'rows:1');
select test.check('x_conv_inactive_default', test.as('authenticated', :'sadm', format(
  'select (public.rpc_crm_lead_convert(%L::uuid, null, %L, true))->>''account_created''', :'LD3', '変換の取引先')), 'error:22023');
select test.check('x_conv_rolled_back', test.pg(format('select is_converted::text from public.crm_leads where id = %L', :'LD3')), 'false');
select test.check('x_conv_no_account', test.pg(format('select count(*) from public.crm_accounts where space_id = %L and name = %L', :'S1', '変換の取引先')), '0');
select test.check('x_conv_prep_default_on', test.pg(format('update public.crm_opportunity_stages set is_active = true where space_id = %L and api_name = %L', :'S1', :'def_stage')), 'rows:1');
select test.check('x_conv_active_default_ok', test.as('authenticated', :'sadm', format(
  'select (public.rpc_crm_lead_convert(%L::uuid, null, %L, true))->>''account_created''', :'LD3', '変換の取引先')), 'true');

-- 9c) 並べ替え: 画面が見ていた並び（p_prev_ids）が今と違えば 40001
select test.check('pv_stage_stale', test.rd(:'sadm', 'rpc_crm_stage_reorder', format('%L::uuid, array[%s], array[%s]', :'S1',
  test.uuids('crm_opportunity_stages', :'S1', 's.sort_order, s.api_name'), test.uuids('crm_opportunity_stages', :'S1', 's.sort_order desc, s.api_name'))), 'error:40001');
select test.check('pv_stage_stale_message', test.msg(:'sadm', format('select count(*) from public.rpc_crm_stage_reorder(%L::uuid, array[%s], array[%s])', :'S1',
  test.uuids('crm_opportunity_stages', :'S1', 's.sort_order, s.api_name'), test.uuids('crm_opportunity_stages', :'S1', 's.sort_order desc, s.api_name'))),
  'picklist: ほかの操作で並びが変わっています。読み込み直してからもう一度並べ替えてください');
select test.check('pv_stage_stale_unchanged', (select api_name from public.crm_opportunity_stages where space_id = :'S1' order by sort_order limit 1), '辞退');
select test.check('pv_stage_prev_ok', test.rd(:'sadm', 'rpc_crm_stage_reorder', format('%L::uuid, array[%s], array[%s]', :'S1',
  test.uuids('crm_opportunity_stages', :'S1', 's.sort_order desc, s.api_name'), test.uuids('crm_opportunity_stages', :'S1', 's.sort_order, s.api_name'))),
  (select count(*)::text from public.crm_opportunity_stages where space_id = :'S1'));
select test.check('pv_stage_prev_ok_first', (select api_name from public.crm_opportunity_stages where space_id = :'S1' order by sort_order desc limit 1), '辞退');
select test.check('pv_stage_prev_null_ok', test.rd(:'sadm', 'rpc_crm_stage_reorder', format('%L::uuid, array[%s], null', :'S1', test.uuids('crm_opportunity_stages', :'S1', 's.sort_order, s.api_name'))),
  (select count(*)::text from public.crm_opportunity_stages where space_id = :'S1'));
select test.check('pv_lead_stale', test.rd(:'sadm', 'rpc_crm_lead_status_reorder', format('%L::uuid, array[%s], array[%s]', :'S1',
  test.uuids('crm_lead_statuses', :'S1', 's.sort_order, s.api_name'), test.uuids('crm_lead_statuses', :'S1', 's.sort_order desc, s.api_name'))), 'error:40001');
select test.check('pv_lead_prev_ok', test.rd(:'sadm', 'rpc_crm_lead_status_reorder', format('%L::uuid, array[%s], array[%s]', :'S1',
  test.uuids('crm_lead_statuses', :'S1', 's.sort_order desc, s.api_name'), test.uuids('crm_lead_statuses', :'S1', 's.sort_order, s.api_name'))),
  (select count(*)::text from public.crm_lead_statuses where space_id = :'S1'));
select test.check('pv_task_stale', test.rd(:'sadm', 'rpc_crm_task_status_reorder', format('%L::uuid, array[%s], array[%s]', :'S1',
  test.uuids('crm_task_statuses', :'S1', 's.sort_order, s.api_name'), test.uuids('crm_task_statuses', :'S1', 's.sort_order desc, s.api_name'))), 'error:40001');
select test.check('pv_task_prev_ok', test.rd(:'sadm', 'rpc_crm_task_status_reorder', format('%L::uuid, array[%s], array[%s]', :'S1',
  test.uuids('crm_task_statuses', :'S1', 's.sort_order desc, s.api_name'), test.uuids('crm_task_statuses', :'S1', 's.sort_order, s.api_name'))),
  (select count(*)::text from public.crm_task_statuses where space_id = :'S1'));
select test.check('pv_prev_wrong_member', test.rd(:'sadm', 'rpc_crm_stage_reorder', format('%L::uuid, array[%s], array[%s]', :'S1',
  test.uuids('crm_opportunity_stages', :'S1', 's.sort_order, s.api_name'), test.uuids('crm_opportunity_stages', :'S2', 's.sort_order'))), 'error:40001');

-- 9d) 新しく付けるとき、参照する値の行を FOR SHARE で押さえる（別の接続から FOR UPDATE NOWAIT で確かめる。
--     FOR NO KEY UPDATE は、外部キーの確認（FOR KEY SHARE）とは衝突せず、FOR SHARE とだけ衝突する。
--     名前の変更・無効化・削除の関数は、その行を FOR UPDATE で取るので、付ける側が済むまで待つ）
create extension if not exists dblink schema test;
create or replace function test.remote_lock(p_table text, p_id text) returns text language plpgsql as $$
declare
  v_state text;
begin
  perform test.dblink_connect('rl', format('host=127.0.0.1 port=%s user=postgres dbname=%s', inet_server_port(), current_database()));
  begin
    perform 1 from test.dblink('rl', format('select 1 from public.%I where id = %L::uuid for no key update nowait', p_table, p_id)) as t(x int);
    perform test.dblink_disconnect('rl');
    return 'free';
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate;
    perform test.dblink_disconnect('rl');
    return 'locked:' || v_state;
  end;
end $$;
-- 文を流す前後で、その行を別の接続から取れるか（同じトランザクションの中で比べる）
create or replace function test.lock_probe(p_table text, p_id text, p_sql text) returns text language plpgsql as $$
declare
  v_before text := test.remote_lock(p_table, p_id);
  v_state text;
begin
  begin
    execute p_sql;
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate;
    return v_before || '>sql_error:' || v_state;
  end;
  return v_before || '>' || test.remote_lock(p_table, p_id);
end $$;

select test.check('lk_opp_insert', test.lock_probe('crm_opportunity_stages', test.pid('crm_opportunity_stages', :'S1', '初回面談/電話'), format(
  'insert into public.crm_opportunities (id, space_id, org_id, name, stage_name) values (%L,%L,%L,%L,''初回面談/電話'')', :'OP2', :'S1', :'O1', 'ロック確認')), 'free>locked:55P03');
select test.check('lk_opp_update_stage', test.lock_probe('crm_opportunity_stages', test.pid('crm_opportunity_stages', :'S1', '失注'), format(
  'update public.crm_opportunities set stage_name = ''失注'' where id = %L', :'OP2')), 'free>locked:55P03');
select test.check('lk_opp_update_other_column_free', test.lock_probe('crm_opportunity_stages', test.pid('crm_opportunity_stages', :'S1', '調査'), format(
  'update public.crm_opportunities set name = ''ロック確認2'' where id = %L', :'OP1')), 'free>free');
select test.check('lk_opp_default_stage', test.lock_probe('crm_opportunity_stages', test.pid('crm_opportunity_stages', :'S1', :'def_stage'), format(
  'insert into public.crm_opportunities (space_id, org_id, name) values (%L,%L,%L)', :'S1', :'O1', 'ロック確認3')), 'free>locked:55P03');
select test.check('lk_lead_insert', test.lock_probe('crm_lead_statuses', test.pid('crm_lead_statuses', :'S1', 'フォロー中'), format(
  'insert into public.crm_leads (id, space_id, org_id, last_name, company, status) values (%L,%L,%L,%L,%L,''フォロー中'')', :'LD4', :'S1', :'O1', 'ロック', 'ロック商事')), 'free>locked:55P03');
select test.check('lk_lead_update_status', test.lock_probe('crm_lead_statuses', test.pid('crm_lead_statuses', :'S1', '新規'), format(
  'update public.crm_leads set status = ''新規'' where id = %L', :'LD4')), 'free>locked:55P03');
select test.check('lk_lead_update_other_column_free', test.lock_probe('crm_lead_statuses', test.pid('crm_lead_statuses', :'S1', '未対応'), format(
  'update public.crm_leads set title = ''課長'' where id = %L', :'LD4')), 'free>free');
select test.check('lk_task_insert', test.lock_probe('crm_task_statuses', test.pid('crm_task_statuses', :'S1', '作業中'), format(
  'insert into public.crm_activities (id, space_id, org_id, sobject, subject, status, what_account_id) values (%L,%L,%L,''Task'',%L,''作業中'',%L)', :'TK3', :'S1', :'O1', 'ロック', :'A1')), 'free>locked:55P03');
select test.check('lk_task_update_other_column_free', test.lock_probe('crm_task_statuses', test.pid('crm_task_statuses', :'S1', '完了'), format(
  'update public.crm_activities set subject = ''ロック2'' where id = %L', :'TK3')), 'free>free');
select test.check('lk_convert_pick', test.lock_probe('crm_lead_statuses', test.pid('crm_lead_statuses', :'S1', '取引開始済み'), format(
  'select public._crm_lead_convert_impl(%L::uuid, %L::uuid, null, %L, false, null, null)', :'sadm', :'LD4', 'ロック変換')), 'free>locked:55P03');
drop extension dblink;

-- -----------------------------------------------------------------------------
-- 10) codex 2 周目の是正: 越境の確認（権限の無い space・二要素認証が未確認の人に、選択肢の有無・有効無効を漏らさない）
--     フェーズの有無・有効無効にかかわらず、RLS と同じ 42501 になること。書ける人・service_role・postgres には、従来どおりの理由を返す
-- -----------------------------------------------------------------------------
select test.check('g_setup_madm_access', test.pg(format(
  'insert into public.crm_space_access (space_id, org_id, user_id, can_write) values (%L,%L,%L,true) on conflict do nothing', :'S1', :'O1', :'madm')), 'rows:1');

create or replace function test.g_opp(p_role text, p_uid text, p_stage text, p_aal text default 'aal1') returns text language sql as $$
  select test.as(p_role, p_uid, format('insert into public.crm_opportunities (space_id, org_id, name, stage_name) values (%L,%L,%L,%L)',
    'b1000000-0000-0000-0000-000000000001', 'a1000000-0000-0000-0000-000000000001', '越境の確認', p_stage), p_aal)
$$;
create or replace function test.g_lead(p_role text, p_uid text, p_status text, p_aal text default 'aal1') returns text language sql as $$
  select test.as(p_role, p_uid, format('insert into public.crm_leads (space_id, org_id, last_name, company, status) values (%L,%L,%L,%L,%L)',
    'b1000000-0000-0000-0000-000000000001', 'a1000000-0000-0000-0000-000000000001', '越境', '越境商事', p_status), p_aal)
$$;
create or replace function test.g_task(p_role text, p_uid text, p_status text, p_aal text default 'aal1') returns text language sql as $$
  select test.as(p_role, p_uid, format('insert into public.crm_activities (space_id, org_id, sobject, subject, status, what_account_id) values (%L,%L,''Task'',%L,%L,%L)',
    'b1000000-0000-0000-0000-000000000001', 'a1000000-0000-0000-0000-000000000001', '越境', p_status, '94100000-0000-0000-0000-000000000001'), p_aal)
$$;
-- 取り込み済みの行の付け替え: 読めて書ける商談を、別の space に動かそうとする
select test.check('g_opp_ro_base', test.cnt('crm_opportunities', :'S1') ~ '^[0-9]+$', 'true');

-- 10a) 書けない人（読むだけ・別の組織・別 space の管理者・相手先）は、フェーズが有効・無効・無い・指定なしのどれでも 42501
select test.check('g_opp_ro', concat_ws(',', test.g_opp('authenticated', :'ro', '調査'), test.g_opp('authenticated', :'ro', '無効B'),
  test.g_opp('authenticated', :'ro', '存在しない'), test.g_opp('authenticated', :'ro', null)), 'error:42501,error:42501,error:42501,error:42501');
select test.check('g_opp_o2', concat_ws(',', test.g_opp('authenticated', :'o2', '調査'), test.g_opp('authenticated', :'o2', '無効B'),
  test.g_opp('authenticated', :'o2', '存在しない'), test.g_opp('authenticated', :'o2', null)), 'error:42501,error:42501,error:42501,error:42501');
select test.check('g_opp_s2adm', concat_ws(',', test.g_opp('authenticated', :'s2adm', '調査'), test.g_opp('authenticated', :'s2adm', '無効B'),
  test.g_opp('authenticated', :'s2adm', '存在しない')), 'error:42501,error:42501,error:42501');
select test.check('g_opp_client', concat_ws(',', test.g_opp('authenticated', :'cl', '無効B'), test.g_opp('authenticated', :'cl', '存在しない')), 'error:42501,error:42501');
select test.check('g_opp_no_user', concat_ws(',', test.g_opp('authenticated', null, '無効B'), test.g_opp('authenticated', null, '存在しない')), 'error:42501,error:42501');
select test.check('g_lead_ro', concat_ws(',', test.g_lead('authenticated', :'ro', 'フォロー中'), test.g_lead('authenticated', :'ro', '取引開始済み'),
  test.g_lead('authenticated', :'ro', '存在しない'), test.g_lead('authenticated', :'ro', null)), 'error:42501,error:42501,error:42501,error:42501');
select test.check('g_lead_o2', concat_ws(',', test.g_lead('authenticated', :'o2', 'フォロー中'), test.g_lead('authenticated', :'o2', '取引開始済み'),
  test.g_lead('authenticated', :'o2', '存在しない')), 'error:42501,error:42501,error:42501');
select test.check('g_lead_s2adm', concat_ws(',', test.g_lead('authenticated', :'s2adm', '取引開始済み'), test.g_lead('authenticated', :'s2adm', '存在しない')), 'error:42501,error:42501');
select test.check('g_task_ro', concat_ws(',', test.g_task('authenticated', :'ro', '作業中'), test.g_task('authenticated', :'ro', '存在しない'),
  test.g_task('authenticated', :'ro', null)), 'error:42501,error:42501,error:42501');
select test.check('g_task_o2', concat_ws(',', test.g_task('authenticated', :'o2', '作業中'), test.g_task('authenticated', :'o2', '存在しない')), 'error:42501,error:42501');
select test.check('g_task_s2adm', concat_ws(',', test.g_task('authenticated', :'s2adm', '作業中'), test.g_task('authenticated', :'s2adm', '存在しない')), 'error:42501,error:42501');

-- 10b) 二要素認証が未確認（登録済みで aal1）の人は、書ける権限があっても 42501。aal2 になれば、書ける人と同じ理由が返る
select test.check('g_opp_mfa_aal1', concat_ws(',', test.g_opp('authenticated', :'madm', '調査'), test.g_opp('authenticated', :'madm', '無効B'),
  test.g_opp('authenticated', :'madm', '存在しない')), 'error:42501,error:42501,error:42501');
select test.check('g_lead_mfa_aal1', concat_ws(',', test.g_lead('authenticated', :'madm', 'フォロー中'), test.g_lead('authenticated', :'madm', '取引開始済み'),
  test.g_lead('authenticated', :'madm', '存在しない')), 'error:42501,error:42501,error:42501');
select test.check('g_task_mfa_aal1', concat_ws(',', test.g_task('authenticated', :'madm', '作業中'), test.g_task('authenticated', :'madm', '存在しない')), 'error:42501,error:42501');
select test.check('g_opp_mfa_aal2', concat_ws(',', test.g_opp('authenticated', :'madm', '調査', 'aal2'), test.g_opp('authenticated', :'madm', '無効B', 'aal2'),
  test.g_opp('authenticated', :'madm', '存在しない', 'aal2')), 'rows:1,error:22023,error:23503');

-- 10c) 書ける人・service_role・postgres には、従来どおりの理由（有効なら通る・無効は 22023・無い名前は 23503・状況の食い違いは 22023）
select test.check('g_opp_writer', concat_ws(',', test.g_opp('authenticated', :'wr', '調査'), test.g_opp('authenticated', :'wr', '無効B'),
  test.g_opp('authenticated', :'wr', '存在しない')), 'rows:1,error:22023,error:23503');
select test.check('g_lead_writer', concat_ws(',', test.g_lead('authenticated', :'wr', 'フォロー中'), test.g_lead('authenticated', :'wr', '取引開始済み'),
  test.g_lead('authenticated', :'wr', null)), 'rows:1,error:22023,rows:1');
select test.check('g_task_writer', concat_ws(',', test.g_task('authenticated', :'wr', '作業中'), test.g_task('authenticated', :'wr', null)), 'rows:1,rows:1');
select test.check('g_opp_service_role', concat_ws(',', test.g_opp('service_role', null, '調査'), test.g_opp('service_role', null, '無効B'),
  test.g_opp('service_role', null, '存在しない')), 'rows:1,error:22023,error:23503');
select test.check('g_lead_service_role', concat_ws(',', test.g_lead('service_role', null, 'フォロー中'), test.g_lead('service_role', null, '取引開始済み')), 'rows:1,error:22023');
select test.check('g_opp_postgres', concat_ws(',', test.pg(format('insert into public.crm_opportunities (space_id, org_id, name, stage_name) values (%L,%L,%L,%L)', :'S1', :'O1', '越境 postgres', '調査')),
  test.pg(format('insert into public.crm_opportunities (space_id, org_id, name, stage_name) values (%L,%L,%L,%L)', :'S1', :'O1', '越境 postgres', '無効B'))), 'rows:1,error:22023');

-- 10d) 権限の無い space へ付け替える更新も、選択肢を読む前に 42501（space の付け替えは、元々 RLS が断る）
select test.check('g_opp_move_space', test.as('authenticated', :'wr', format(
  'update public.crm_opportunities set space_id = %L, org_id = %L where id = %L', :'S2', :'O1', :'OP1')), 'error:42501');

-- 10e) 確認済みの内部処理（リードの変換・名前の変更の追従）は、そのまま通る
select test.check('g_internal_rename_cascade', test.cr(:'sadm', 'rpc_crm_lead_status_update', format('%L::uuid, p_api_name => %L', test.pid('crm_lead_statuses', :'S1', 'フォロー中'), 'フォロー中2')) ~ '^[0-9a-f-]{36}$', 'true');
select test.check('g_internal_rename_back', test.cr(:'sadm', 'rpc_crm_lead_status_update', format('%L::uuid, p_api_name => %L', test.pid('crm_lead_statuses', :'S1', 'フォロー中2'), 'フォロー中')) ~ '^[0-9a-f-]{36}$', 'true');
\set LD5 '94400000-0000-0000-0000-000000000005'
select test.check('g_internal_convert_prep', test.pg(format('insert into public.crm_leads (id, space_id, org_id, last_name, company) values (%L,%L,%L,%L,%L)', :'LD5', :'S1', :'O1', '越境変換', '越境変換商事')), 'rows:1');
select test.check('g_internal_convert', test.as('authenticated', :'sadm', format(
  'select (public.rpc_crm_lead_convert(%L::uuid, null, %L, true))->>''account_created''', :'LD5', '越境の変換')), 'true');

-- 10f) 差し替えた definer は、search_path を pg_catalog, pg_temp に固定している
select test.check('g_definer_search_path', (
  select string_agg(p.proname || ':' || p.prosecdef::text || ':' || coalesce(array_to_string(p.proconfig, ','), ''), ',' order by p.proname)
    from pg_proc p where p.pronamespace = 'public'::regnamespace
     and p.proname in ('crm_opportunities_sync_stage', 'crm_leads_sync_status', 'crm_activities_derive', '_crm_lead_convert_impl', 'rpc_crm_enable_space', 'crm_picklist_assign_guard')),
  '_crm_lead_convert_impl:true:search_path=pg_catalog, pg_temp,crm_activities_derive:true:search_path=pg_catalog, pg_temp,crm_leads_sync_status:true:search_path=pg_catalog, pg_temp,crm_opportunities_sync_stage:true:search_path=pg_catalog, pg_temp,crm_picklist_assign_guard:false:search_path=pg_catalog, pg_temp,rpc_crm_enable_space:true:search_path=pg_catalog, pg_temp');
select test.check('g_guard_not_callable', (
  select string_agg(test.fn_priv(r, 'public.crm_picklist_assign_guard(uuid,uuid,text)'), ',') from unnest(array['authenticated', 'anon', 'service_role']) r), 'false,false,false');

\echo CRM PICKLIST SETTINGS CHECKS DONE
