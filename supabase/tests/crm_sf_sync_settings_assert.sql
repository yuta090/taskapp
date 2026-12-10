-- =============================================================================
-- CRM PR21a（*_crm_sf_sync_settings.sql）の挙動検証
-- 前提: run_crm_sf_sync_settings.sh が migrations（RED=1 のときは本 migration を除く）と
--   crm_access_accounts_seed.sql（PR1 と同じ人物・組織・space）を流し終えている。
-- 出力: PASS[label] / FAIL[label]（ハーネスが数える）。
--   本 migration が無いときに途中で止まらないよう、2 表と関数に触る文はすべて test.as / test.pg を通す
--   （失敗は 'error:<SQLSTATE>' の文字列で返る）。
--
-- 節:
--   1) 準備（チェックの行・接続）
--   2) 表と列・権限（authenticated は select だけ・anon は何も無い）
--   3) 役割 × 操作の表（読める人だけ select・authenticated は書けない・service_role は書ける）
--   4) rpc_crm_sf_save_settings（呼べる人・入力の検査・確定を外す・カーソルを戻す）
--   5) crm_sf_sync_runs（同時の実行は 1 本・制約）
--   6) カタログの検査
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
\set vd    'c1000000-0000-0000-0000-000000000006'
\set o2    'c1000000-0000-0000-0000-000000000007'
\set mfa   'c1000000-0000-0000-0000-000000000008'
\set sadm  'c1000000-0000-0000-0000-000000000009'
\set sed   'c1000000-0000-0000-0000-00000000000a'
\set s2adm 'c1000000-0000-0000-0000-00000000000d'
\set madm  'c1000000-0000-0000-0000-00000000000e'
\set SFO1 '00D000000000000001'
\set SFO2 '00D000000000000002'
\set SFO3 '00D000000000000003'
\set SFU1 '005000000000000001'
\set SFU2 '005000000000000002'
\set SFU3 '005000000000000003'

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

-- 接続の insert 文を作る（既定値は正しい値。1 つだけ変えて確かめる）
create or replace function test.q_c(
  p_space text, p_org text,
  p_sfo text default '00D000000000000001', p_sfu text default '005000000000000001',
  p_inst text default 'https://acme.my.salesforce.com', p_host text default 'login.salesforce.com',
  p_tok text default 'enc:v1:tokenA', p_status text default 'active')
returns text language sql as $$
  select format('insert into public.crm_sf_connections (space_id, org_id, sf_org_id, sf_user_id, instance_url, login_host, refresh_token_encrypted, status) values (%L,%L,%L,%L,%L,%L,%L,%L)',
                p_space, p_org, p_sfo, p_sfu, p_inst, p_host, p_tok, p_status)
$$;

-- 文を 1 つ実行して、必ず巻き戻す（通れば 'ok'・失敗は 'error:<SQLSTATE>'）。postgres で動かす（役割に依らない制約の確認用）
create or replace function test.rolled_back(p_sql text) returns text language plpgsql as $$
declare v_state text;
begin
  begin
    execute p_sql;
    raise exception 'rollback' using errcode = 'XRB00';
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate;
    if v_state = 'XRB00' then return 'ok'; end if;
    return 'error:' || v_state;
  end;
end $$;
-- =============================================================================
-- 1) 準備（postgres として）
--   チェック: wr=編集 / ro=見るだけ / mfa=編集 / sed=編集 / own=見るだけ（すべて S1）。sadm は rpc_crm_enable_space で付く。
--   s2adm（S2 の admin）には S2 の編集のチェックを付ける（接続の無い space への保存を確かめる）。
-- =============================================================================
select test.check('setup_access_rows', test.pg(format(
  'insert into public.crm_space_access (space_id, org_id, user_id, can_write) values (%L,%L,%L,true),(%L,%L,%L,false),(%L,%L,%L,true),(%L,%L,%L,true),(%L,%L,%L,false)',
  :'S1', :'O1', :'wr', :'S1', :'O1', :'ro', :'S1', :'O1', :'mfa', :'S1', :'O1', :'sed', :'S1', :'O1', :'own')), 'rows:5');
\set q_enable_s1 'select public.rpc_crm_enable_space(''b1000000-0000-0000-0000-000000000001'')::text'
select test.check('setup_enable_s1', test.as('authenticated', :'sadm', :'q_enable_s1'), '');
select test.check('setup_access_s2_s2adm', test.pg(format(
  'insert into public.crm_space_access (space_id, org_id, user_id, can_write) values (%L,%L,%L,true)', :'S2', :'O1', :'s2adm')), 'rows:1');
select test.check('setup_connection_s1', test.as('service_role', null,
  test.q_c(:'S1', :'O1', :'SFO1', :'SFU1', 'https://acme.my.salesforce.com', 'login.salesforce.com', 'enc:v1:tokenA')), 'rows:1');

-- =============================================================================
-- 2) 表と列・権限
-- =============================================================================
select test.check('tbl_settings_exists', (to_regclass('public.crm_sf_sync_settings') is not null)::text, 'true');
select test.check('tbl_runs_exists', (to_regclass('public.crm_sf_sync_runs') is not null)::text, 'true');
select test.check('tbl_settings_rls', coalesce((select relrowsecurity::text from pg_class where oid = to_regclass('public.crm_sf_sync_settings')), 'missing'), 'true');
select test.check('tbl_runs_rls', coalesce((select relrowsecurity::text from pg_class where oid = to_regclass('public.crm_sf_sync_runs')), 'missing'), 'true');
select test.check('cols_settings_extra', (select coalesce(string_agg(a.attname || ':' || format_type(a.atttypid, a.atttypmod), ',' order by a.attname), '')
  from pg_attribute a where a.attrelid = to_regclass('public.crm_sf_sync_settings') and a.attname in ('locked_columns', 'fingerprint_version', 'backfill_until') and not a.attisdropped),
  'backfill_until:jsonb,fingerprint_version:integer,locked_columns:jsonb');
select test.check('cols_runs', (select coalesce(string_agg(a.attname, ',' order by a.attname), '')
  from pg_attribute a where a.attrelid = to_regclass('public.crm_sf_sync_runs') and a.attnum > 0 and not a.attisdropped
   and a.attname in ('id', 'mode', 'state', 'heartbeat_at', 'fingerprint', 'sf_org_id', 'counts', 'stop_reason', 'requested_by')),
  'counts,fingerprint,heartbeat_at,id,mode,requested_by,sf_org_id,state,stop_reason');
select test.check('priv_settings_auth_select', test.col_priv('authenticated', 'public.crm_sf_sync_settings', 'space_id', 'select'), 'true');
select test.check('priv_settings_auth_insert', test.tbl_priv('authenticated', 'public.crm_sf_sync_settings', 'insert'), 'false');
select test.check('priv_settings_auth_update', test.tbl_priv('authenticated', 'public.crm_sf_sync_settings', 'update'), 'false');
select test.check('priv_settings_auth_delete', test.tbl_priv('authenticated', 'public.crm_sf_sync_settings', 'delete'), 'false');
select test.check('priv_settings_anon_select', test.tbl_priv('anon', 'public.crm_sf_sync_settings', 'select'), 'false');
select test.check('priv_settings_service_insert', test.tbl_priv('service_role', 'public.crm_sf_sync_settings', 'insert'), 'true');
select test.check('priv_runs_auth_select', test.col_priv('authenticated', 'public.crm_sf_sync_runs', 'id', 'select'), 'true');
select test.check('priv_runs_auth_insert', test.tbl_priv('authenticated', 'public.crm_sf_sync_runs', 'insert'), 'false');
select test.check('priv_runs_auth_update', test.tbl_priv('authenticated', 'public.crm_sf_sync_runs', 'update'), 'false');
select test.check('priv_runs_auth_delete', test.tbl_priv('authenticated', 'public.crm_sf_sync_runs', 'delete'), 'false');
select test.check('priv_runs_anon_select', test.tbl_priv('anon', 'public.crm_sf_sync_runs', 'select'), 'false');
select test.check('priv_runs_service_insert', test.tbl_priv('service_role', 'public.crm_sf_sync_runs', 'insert'), 'true');
select test.check('col_priv_settings_update_auth', test.col_priv('authenticated', 'public.crm_sf_sync_settings', 'approved_fingerprint', 'update'), 'false');
select test.check('col_priv_runs_update_auth', test.col_priv('authenticated', 'public.crm_sf_sync_runs', 'state', 'update'), 'false');
select test.check('fn_save_priv_authenticated', coalesce((select has_function_privilege('authenticated', 'public.rpc_crm_sf_save_settings(uuid,text,jsonb,jsonb,text)', 'execute')::text where to_regprocedure('public.rpc_crm_sf_save_settings(uuid,text,jsonb,jsonb,text)') is not null), 'missing'), 'true');
select test.check('fn_save_priv_anon', coalesce((select has_function_privilege('anon', 'public.rpc_crm_sf_save_settings(uuid,text,jsonb,jsonb,text)', 'execute')::text where to_regprocedure('public.rpc_crm_sf_save_settings(uuid,text,jsonb,jsonb,text)') is not null), 'missing'), 'false');
select test.check('fn_save_priv_service', coalesce((select has_function_privilege('service_role', 'public.rpc_crm_sf_save_settings(uuid,text,jsonb,jsonb,text)', 'execute')::text where to_regprocedure('public.rpc_crm_sf_save_settings(uuid,text,jsonb,jsonb,text)') is not null), 'missing'), 'false');

-- =============================================================================
-- 3) 役割 × 操作の表
--   読める（app_can_read_crm）: wr・ro・own・sadm・sed。読めない: mem・cl・vd・o2・mfa（aal1。aal2 なら読める）・anon（42501）。
--   insert / update / delete は authenticated の全員が 42501。service role は通る。
-- =============================================================================
select test.check('sr_settings_insert', test.as('service_role', null, format(
  'insert into public.crm_sf_sync_settings (space_id, org_id) values (%L,%L)', :'S1', :'O1')), 'rows:1');
select test.check('sr_settings_defaults', test.pg(format(
  'select concat_ws(''|'', direction, objects::text, field_map::text, conflict_winner, sync_interval_minutes, state, cursors::text, locked_columns::text, fingerprint_version, backfill_until::text) from public.crm_sf_sync_settings where space_id = %L', :'S1')),
  'import|["Account", "Contact"]|{}|salesforce|15|unconfirmed|{}|{}|1|{}');
select test.check('sr_runs_insert', test.as('service_role', null, format(
  'insert into public.crm_sf_sync_runs (space_id, org_id, mode, state, requested_by) values (%L,%L,''dry'',''done'',%L)', :'S1', :'O1', :'sadm')), 'rows:1');

\set q_sel_set 'select count(space_id) from public.crm_sf_sync_settings'
\set q_sel_run 'select count(id) from public.crm_sf_sync_runs'
select test.check('r_wr_select_set',   test.as('authenticated', :'wr', :'q_sel_set'), '1');
select test.check('r_ro_select_set',   test.as('authenticated', :'ro', :'q_sel_set'), '1');
select test.check('r_own_select_set',  test.as('authenticated', :'own', :'q_sel_set'), '1');
select test.check('r_sadm_select_set', test.as('authenticated', :'sadm', :'q_sel_set'), '1');
select test.check('r_sed_select_set',  test.as('authenticated', :'sed', :'q_sel_set'), '1');
select test.check('r_mem_select_set',  test.as('authenticated', :'mem', :'q_sel_set'), '0');
select test.check('r_cl_select_set',   test.as('authenticated', :'cl', :'q_sel_set'), '0');
select test.check('r_vd_select_set',   test.as('authenticated', :'vd', :'q_sel_set'), '0');
select test.check('r_o2_select_set',   test.as('authenticated', :'o2', :'q_sel_set'), '0');
select test.check('r_mfa_select_set_aal1', test.as('authenticated', :'mfa', :'q_sel_set'), '0');
select test.check('r_mfa_select_set_aal2', test.as('authenticated', :'mfa', :'q_sel_set', 'aal2'), '1');
select test.check('r_anon_select_set', test.as('anon', null, :'q_sel_set'), 'error:42501');
select test.check('r_wr_select_run',   test.as('authenticated', :'wr', :'q_sel_run'), '1');
select test.check('r_ro_select_run',   test.as('authenticated', :'ro', :'q_sel_run'), '1');
select test.check('r_sadm_select_run', test.as('authenticated', :'sadm', :'q_sel_run'), '1');
select test.check('r_mem_select_run',  test.as('authenticated', :'mem', :'q_sel_run'), '0');
select test.check('r_cl_select_run',   test.as('authenticated', :'cl', :'q_sel_run'), '0');
select test.check('r_vd_select_run',   test.as('authenticated', :'vd', :'q_sel_run'), '0');
select test.check('r_o2_select_run',   test.as('authenticated', :'o2', :'q_sel_run'), '0');
select test.check('r_mfa_select_run_aal1', test.as('authenticated', :'mfa', :'q_sel_run'), '0');
select test.check('r_mfa_select_run_aal2', test.as('authenticated', :'mfa', :'q_sel_run', 'aal2'), '1');
select test.check('r_anon_select_run', test.as('anon', null, :'q_sel_run'), 'error:42501');

create or replace function test.q_ins_set() returns text language sql as $$
  select 'insert into public.crm_sf_sync_settings (space_id, org_id) values (''b1000000-0000-0000-0000-000000000002'', ''a1000000-0000-0000-0000-000000000001'')'
$$;
create or replace function test.q_ins_run() returns text language sql as $$
  select 'insert into public.crm_sf_sync_runs (space_id, org_id, mode) values (''b1000000-0000-0000-0000-000000000001'', ''a1000000-0000-0000-0000-000000000001'', ''dry'')'
$$;
\set q_upd_set 'update public.crm_sf_sync_settings set state = ''confirmed'', approved_fingerprint = repeat(''a'', 64)'
\set q_upd_run 'update public.crm_sf_sync_runs set state = ''failed'''
\set q_del_set 'delete from public.crm_sf_sync_settings'
\set q_del_run 'delete from public.crm_sf_sync_runs'

select test.check('w_wr_insert_set',   test.as('authenticated', :'wr', test.q_ins_set()), 'error:42501');
select test.check('w_sadm_insert_set', test.as('authenticated', :'sadm', test.q_ins_set()), 'error:42501');
select test.check('w_madm_insert_set_aal2', test.as('authenticated', :'madm', test.q_ins_set(), 'aal2'), 'error:42501');
select test.check('w_mem_insert_set',  test.as('authenticated', :'mem', test.q_ins_set()), 'error:42501');
select test.check('w_anon_insert_set', test.as('anon', null, test.q_ins_set()), 'error:42501');
select test.check('w_wr_insert_run',   test.as('authenticated', :'wr', test.q_ins_run()), 'error:42501');
select test.check('w_sadm_insert_run', test.as('authenticated', :'sadm', test.q_ins_run()), 'error:42501');
select test.check('w_madm_insert_run_aal2', test.as('authenticated', :'madm', test.q_ins_run(), 'aal2'), 'error:42501');
select test.check('w_mem_insert_run',  test.as('authenticated', :'mem', test.q_ins_run()), 'error:42501');
select test.check('w_anon_insert_run', test.as('anon', null, test.q_ins_run()), 'error:42501');
select test.check('w_wr_update_set',   test.as('authenticated', :'wr', :'q_upd_set'), 'error:42501');
select test.check('w_sadm_update_set', test.as('authenticated', :'sadm', :'q_upd_set'), 'error:42501');
select test.check('w_madm_update_set_aal2', test.as('authenticated', :'madm', :'q_upd_set', 'aal2'), 'error:42501');
select test.check('w_anon_update_set', test.as('anon', null, :'q_upd_set'), 'error:42501');
select test.check('w_wr_update_run',   test.as('authenticated', :'wr', :'q_upd_run'), 'error:42501');
select test.check('w_sadm_update_run', test.as('authenticated', :'sadm', :'q_upd_run'), 'error:42501');
select test.check('w_anon_update_run', test.as('anon', null, :'q_upd_run'), 'error:42501');
select test.check('w_wr_delete_set',   test.as('authenticated', :'wr', :'q_del_set'), 'error:42501');
select test.check('w_sadm_delete_set', test.as('authenticated', :'sadm', :'q_del_set'), 'error:42501');
select test.check('w_madm_delete_set_aal2', test.as('authenticated', :'madm', :'q_del_set', 'aal2'), 'error:42501');
select test.check('w_anon_delete_set', test.as('anon', null, :'q_del_set'), 'error:42501');
select test.check('w_wr_delete_run',   test.as('authenticated', :'wr', :'q_del_run'), 'error:42501');
select test.check('w_sadm_delete_run', test.as('authenticated', :'sadm', :'q_del_run'), 'error:42501');
select test.check('w_anon_delete_run', test.as('anon', null, :'q_del_run'), 'error:42501');
select test.check('w_nothing_changed', test.pg('select (select count(*) from public.crm_sf_sync_settings)::text || (select state from public.crm_sf_sync_settings) || (select count(*) from public.crm_sf_sync_runs)::text'), '1unconfirmed1');

-- =============================================================================
-- 4) rpc_crm_sf_save_settings
-- =============================================================================
create or replace function test.q_save(p_space text default 'b1000000-0000-0000-0000-000000000001',
  p_dir text default 'import', p_objs text default '["Account","Contact"]',
  p_map text default '{"Account":["Name","Industry"],"Contact":["LastName"]}', p_win text default 'salesforce')
returns text language sql as $$
  select format('select public.rpc_crm_sf_save_settings(%L::uuid, %L, %L::jsonb, %L::jsonb, %L)::text', p_space, p_dir, p_objs, p_map, p_win)
$$;

-- 呼べる人: 付けられる人で編集のチェックもある人（sadm）。それ以外は 42501
select test.check('save_anon',      test.as('anon', null, test.q_save()), 'error:42501');
select test.check('save_wr',        test.as('authenticated', :'wr', test.q_save()), 'error:42501');
select test.check('save_ro',        test.as('authenticated', :'ro', test.q_save()), 'error:42501');
select test.check('save_own',       test.as('authenticated', :'own', test.q_save()), 'error:42501');
select test.check('save_sed',       test.as('authenticated', :'sed', test.q_save()), 'error:42501');
select test.check('save_mem',       test.as('authenticated', :'mem', test.q_save()), 'error:42501');
select test.check('save_cl',        test.as('authenticated', :'cl', test.q_save()), 'error:42501');
select test.check('save_vd',        test.as('authenticated', :'vd', test.q_save()), 'error:42501');
select test.check('save_o2',        test.as('authenticated', :'o2', test.q_save()), 'error:42501');
select test.check('save_mfa_aal2',  test.as('authenticated', :'mfa', test.q_save(), 'aal2'), 'error:42501');
select test.check('save_madm_no_check_s1', test.as('authenticated', :'madm', test.q_save(), 'aal2'), 'error:42501');
select test.check('save_nothing_written', test.pg(format('select field_map::text from public.crm_sf_sync_settings where space_id = %L', :'S1')), '{}');
-- 入力の検査（sadm で。21a は取り込みだけ・Account / Contact だけ）
select test.check('save_dir_export', test.as('authenticated', :'sadm', test.q_save(p_dir => 'export')), 'error:22023');
select test.check('save_dir_both',   test.as('authenticated', :'sadm', test.q_save(p_dir => 'both')), 'error:22023');
select test.check('save_dir_junk',   test.as('authenticated', :'sadm', test.q_save(p_dir => 'x')), 'error:22023');
select test.check('save_win_junk',   test.as('authenticated', :'sadm', test.q_save(p_win => 'x')), 'error:22023');
select test.check('save_objs_lead',  test.as('authenticated', :'sadm', test.q_save(p_objs => '["Lead"]')), 'error:22023');
select test.check('save_objs_dup',   test.as('authenticated', :'sadm', test.q_save(p_objs => '["Account","Account"]')), 'error:22023');
select test.check('save_objs_not_array', test.as('authenticated', :'sadm', test.q_save(p_objs => '{"a":1}')), 'error:22023');
select test.check('save_map_unknown_obj', test.as('authenticated', :'sadm', test.q_save(p_map => '{"Lead":["Name"]}')), 'error:22023');
select test.check('save_map_not_array', test.as('authenticated', :'sadm', test.q_save(p_map => '{"Account":"Name"}')), 'error:22023');
select test.check('save_map_bad_name', test.as('authenticated', :'sadm', test.q_save(p_map => '{"Account":["Name; drop"]}')), 'error:22023');
select test.check('save_map_number', test.as('authenticated', :'sadm', test.q_save(p_map => '{"Account":[1]}')), 'error:22023');
select test.check('save_map_not_object', test.as('authenticated', :'sadm', test.q_save(p_map => '["Name"]')), 'error:22023');
-- ルートを通らずに（Bearer などで）直接呼んでも、ルートと同じ規則で断る（対象が空・必須項目なし・重複・選んでいない対象の項目）
select test.check('save_objs_empty', test.as('authenticated', :'sadm', test.q_save(p_objs => '[]', p_map => '{}')), 'error:22023');
select test.check('save_objs_null', test.as('authenticated', :'sadm', test.q_save(p_objs => 'null', p_map => '{}')), 'error:22023');
select test.check('save_map_missing_selected', test.as('authenticated', :'sadm', test.q_save(p_map => '{"Account":["Name"]}')), 'error:22023');
select test.check('save_map_missing_required_account', test.as('authenticated', :'sadm', test.q_save(p_map => '{"Account":["Industry"],"Contact":["LastName"]}')), 'error:22023');
select test.check('save_map_missing_required_contact', test.as('authenticated', :'sadm', test.q_save(p_map => '{"Account":["Name"],"Contact":["Email"]}')), 'error:22023');
select test.check('save_map_dup_name', test.as('authenticated', :'sadm', test.q_save(p_map => '{"Account":["Name","Name"],"Contact":["LastName"]}')), 'error:22023');
select test.check('save_map_unselected_object', test.as('authenticated', :'sadm', test.q_save(p_objs => '["Account"]', p_map => '{"Account":["Name"],"Contact":["LastName"]}')), 'error:22023');
select test.check('save_map_over_200', test.as('authenticated', :'sadm', test.q_save(p_map => (select '{"Account":["Name",' || string_agg('"F' || g || '"', ',') || '],"Contact":["LastName"]}' from generate_series(1, 200) g))), 'error:22023');
select test.check('save_map_name_81', test.as('authenticated', :'sadm', test.q_save(p_map => '{"Account":["Name","' || repeat('a', 81) || '"],"Contact":["LastName"]}')), 'error:22023');
-- 接続の無い space（S2）には保存できない（s2adm は S2 の付けられる人で編集のチェックもある）
select test.check('save_not_connected', test.as('authenticated', :'s2adm', test.q_save(p_space => :'S2')), 'error:P0002');
select test.check('save_unknown_space', test.as('authenticated', :'sadm', test.q_save(p_space => 'b1000000-0000-0000-0000-0000000009ff')), 'error:42501');
select test.check('save_other_org_space', test.as('authenticated', :'sadm', test.q_save(p_space => :'S3')), 'error:42501');

-- 保存できる: 既存の行（確定していない）の更新は、内容が変われば true
select test.check('save_ok_first', test.as('authenticated', :'sadm', test.q_save()), 'true');
select test.check('save_ok_written', test.pg(format('select concat_ws(''|'', direction, objects::text, field_map::text, conflict_winner, state, updated_by::text) from public.crm_sf_sync_settings where space_id = %L', :'S1')),
  'import|["Account", "Contact"]|{"Account": ["Name", "Industry"], "Contact": ["LastName"]}|salesforce|unconfirmed|' || :'sadm');
-- 同じ内容をもう一度 → 変わらない（false）。確定も外さない
select test.check('save_confirm_it', test.as('service_role', null, format(
  'update public.crm_sf_sync_settings set state = ''confirmed'', approved_by = %L, approved_at = now(), approved_fingerprint = repeat(''b'', 64), cursors = ''{"Account":{"ts":"a"},"Contact":{"ts":"c"}}'' where space_id = %L', :'sadm', :'S1')), 'rows:1');
select test.check('save_same_again', test.as('authenticated', :'sadm', test.q_save()), 'false');
select test.check('save_same_keeps_confirmed', test.pg(format('select state || ''/'' || coalesce(approved_fingerprint, ''null'') from public.crm_sf_sync_settings where space_id = %L', :'S1')), 'confirmed/' || repeat('b', 64));
-- Account の項目だけ変える → 確定を外す・Account のカーソルだけ戻す
select test.check('save_change_account_map', test.as('authenticated', :'sadm', test.q_save(p_map => '{"Account":["Name"],"Contact":["LastName"]}')), 'true');
select test.check('save_change_resets_approval', test.pg(format('select state || ''/'' || coalesce(approved_by::text, ''null'') || ''/'' || coalesce(approved_at::text, ''null'') || ''/'' || coalesce(approved_fingerprint, ''null'') from public.crm_sf_sync_settings where space_id = %L', :'S1')), 'unconfirmed/null/null/null');
select test.check('save_change_resets_cursor_account_only', test.pg(format('select cursors::text from public.crm_sf_sync_settings where space_id = %L', :'S1')), '{"Contact": {"ts": "c"}}');
-- 残す側を変える → 確定を外すが、カーソルは残す
select test.check('save_confirm_again', test.as('service_role', null, format(
  'update public.crm_sf_sync_settings set state = ''confirmed'', approved_fingerprint = repeat(''c'', 64) where space_id = %L', :'S1')), 'rows:1');
select test.check('save_change_winner', test.as('authenticated', :'sadm', test.q_save(p_map => '{"Account":["Name"],"Contact":["LastName"]}', p_win => 'taskapp')), 'true');
select test.check('save_winner_state', test.pg(format('select state || ''/'' || conflict_winner || ''/'' || cursors::text from public.crm_sf_sync_settings where space_id = %L', :'S1')), 'unconfirmed/taskapp/{"Contact": {"ts": "c"}}');
-- 保存した人が updated_by に入る・保存で crm_ のデータの行は増えない
select test.check('save_updated_by', test.pg(format('select (updated_by = %L)::text from public.crm_sf_sync_settings where space_id = %L', :'sadm', :'S1')), 'true');
select test.check('save_no_data_rows', test.pg('select (select count(*) from public.crm_accounts)::text || ''/'' || (select count(*) from public.crm_contacts)::text'), '0/0');
-- 設定の行が無い space への初回保存は insert（false）。接続がある space だけ
select test.check('save_first_insert_conn', test.as('service_role', null, test.q_c(:'S2', :'O1', :'SFO2', :'SFU2')), 'rows:1');
select test.check('save_first_insert_call', test.as('authenticated', :'s2adm', test.q_save(p_space => :'S2')), 'false');
select test.check('save_first_insert_row', test.pg(format('select state || ''/'' || direction from public.crm_sf_sync_settings where space_id = %L', :'S2')), 'unconfirmed/import');
select test.check('save_first_cleanup', test.as('service_role', null, format('delete from public.crm_sf_connections where space_id = %L', :'S2')), 'rows:1');

-- =============================================================================
-- 5) crm_sf_sync_runs
-- =============================================================================
create or replace function test.q_run(p_space text, p_mode text default 'dry', p_state text default 'queued') returns text language sql as $$
  select format('insert into public.crm_sf_sync_runs (space_id, org_id, mode, state) values (%L, ''a1000000-0000-0000-0000-000000000001'', %L, %L)', p_space, p_mode, p_state)
$$;
-- 同時に動くのは space ごとに 1 本（queued / running）。done などは何本でも
select test.check('run_first_queued', test.as('service_role', null, test.q_run(:'S1')), 'rows:1');
select test.check('run_second_queued_23505', test.as('service_role', null, test.q_run(:'S1')), 'error:23505');
select test.check('run_second_running_23505', test.as('service_role', null, test.q_run(:'S1', 'apply', 'running')), 'error:23505');
select test.check('run_other_space_ok', test.pg('select test.rolled_back(' || quote_literal(test.q_run(:'S2')) || ')'), 'ok');
select test.check('run_done_many_ok', test.as('service_role', null, test.q_run(:'S1', 'dry', 'done')), 'rows:1');
select test.check('run_to_running_ok', test.as('service_role', null, format('update public.crm_sf_sync_runs set state = ''running'' where space_id = %L and state = ''queued''', :'S1')), 'rows:1');
select test.check('run_still_blocked_while_running', test.as('service_role', null, test.q_run(:'S1')), 'error:23505');
select test.check('run_finish', test.as('service_role', null, format('update public.crm_sf_sync_runs set state = ''done'', finished_at = now() where space_id = %L and state = ''running''', :'S1')), 'rows:1');
select test.check('run_after_done_ok', test.as('service_role', null, test.q_run(:'S1')), 'rows:1');
select test.check('run_abandoned_frees', test.as('service_role', null, format('update public.crm_sf_sync_runs set state = ''abandoned'' where space_id = %L and state = ''queued''', :'S1')), 'rows:1');
select test.check('run_after_abandoned_ok', test.pg('select test.rolled_back(' || quote_literal(test.q_run(:'S1')) || ')'), 'ok');
-- change_log: 予行が書くのは runs だけ。データの行（crm_accounts など）の change_log は増えない。
--   runs 自身の「始まった・状態が変わった・結果が入った」は控えるが、心拍（heartbeat_at だけの更新）は控えない
select count(*) as cl_runs0 from public.change_log where table_name = 'crm_sf_sync_runs' \gset
select count(*) as cl_data0 from public.change_log where table_name in ('crm_accounts', 'crm_contacts') \gset
select test.check('cl_run_insert', test.as('service_role', null, test.q_run(:'S1')), 'rows:1');
select test.check('cl_run_insert_logged', (select (count(*) - :cl_runs0)::text from public.change_log where table_name = 'crm_sf_sync_runs'), '1');
select test.check('cl_run_heartbeat', test.as('service_role', null, format('update public.crm_sf_sync_runs set heartbeat_at = now() + interval ''1 minute'' where space_id = %L and state = ''queued''', :'S1')), 'rows:1');
select test.check('cl_run_heartbeat_not_logged', (select (count(*) - :cl_runs0)::text from public.change_log where table_name = 'crm_sf_sync_runs'), '1');
select test.check('cl_run_state', test.as('service_role', null, format('update public.crm_sf_sync_runs set state = ''running'', heartbeat_at = now() + interval ''2 minute'' where space_id = %L and state = ''queued''', :'S1')), 'rows:1');
select test.check('cl_run_state_logged', (select (count(*) - :cl_runs0)::text from public.change_log where table_name = 'crm_sf_sync_runs'), '2');
select test.check('cl_run_finish', test.as('service_role', null, format('update public.crm_sf_sync_runs set state = ''done'', finished_at = now(), counts = ''{"create":1}'' where space_id = %L and state = ''running''', :'S1')), 'rows:1');
select test.check('cl_run_finish_logged', (select (count(*) - :cl_runs0)::text from public.change_log where table_name = 'crm_sf_sync_runs'), '3');
select test.check('cl_data_rows_untouched', (select (count(*) - :cl_data0)::text from public.change_log where table_name in ('crm_accounts', 'crm_contacts')), '0');
select test.check('cl_runs_has_capture_trigger', (select count(*)::text from pg_trigger g join pg_proc f on f.oid = g.tgfoid
  where g.tgrelid = 'public.crm_sf_sync_runs'::regclass and not g.tgisinternal and f.proname = 'change_log_capture'), '2');
-- 制約
select test.check('run_ck_mode',  test.as('service_role', null, test.q_run(:'S2', 'x', 'done')), 'error:23514');
select test.check('run_ck_state', test.as('service_role', null, test.q_run(:'S2', 'dry', 'x')), 'error:23514');
select test.check('run_ck_fingerprint', test.as('service_role', null, format('insert into public.crm_sf_sync_runs (space_id, org_id, mode, state, fingerprint) values (%L, %L, ''dry'', ''done'', ''xyz'')', :'S2', :'O1')), 'error:23514');
select test.check('run_ck_sf_org', test.as('service_role', null, format('insert into public.crm_sf_sync_runs (space_id, org_id, mode, state, sf_org_id) values (%L, %L, ''dry'', ''done'', ''00D1'')', :'S2', :'O1')), 'error:23514');
select test.check('run_ck_stop_reason', test.as('service_role', null, format('insert into public.crm_sf_sync_runs (space_id, org_id, mode, state, stop_reason) values (%L, %L, ''dry'', ''stopped'', ''Bad Reason'')', :'S2', :'O1')), 'error:23514');
select test.check('run_ck_counts', test.as('service_role', null, format('insert into public.crm_sf_sync_runs (space_id, org_id, mode, state, counts) values (%L, %L, ''dry'', ''done'', ''[1]'')', :'S2', :'O1')), 'error:23514');
select test.check('run_ok_full', test.pg('select test.rolled_back(' || quote_literal(format('insert into public.crm_sf_sync_runs (space_id, org_id, mode, state, fingerprint, sf_org_id, counts, stop_reason) values (%L, %L, ''dry'', ''stopped'', %L, %L, ''{"create":3}'', ''needs_reauth'')', :'S2', :'O1', repeat('a', 64), :'SFO1')) || ')'), 'ok');
select test.check('run_fk_wrong_org', test.as('service_role', null, format('insert into public.crm_sf_sync_runs (space_id, org_id, mode, state) values (%L, %L, ''dry'', ''done'')', :'S2', :'O2')), 'error:23503');
select test.check('run_touch_space_id', test.pg(format('update public.crm_sf_sync_runs set space_id = %L where space_id = %L', :'S2', :'S1')), 'error:42501');

-- =============================================================================
-- 6) カタログの検査（migration の末尾でも通っているが、今の状態でもう一度）
-- =============================================================================
select test.check('catalog_ok', test.pg('select coalesce(public.crm_assert_catalog()::text, ''null'')'), '');

-- =============================================================================
-- 集計
-- =============================================================================
\echo CRM SF SYNC SETTINGS CHECKS DONE
