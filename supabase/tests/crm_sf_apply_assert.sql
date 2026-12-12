-- =============================================================================
-- CRM PR21b（*_crm_sf_apply.sql）の挙動検証
-- 前提: run_crm_sf_apply.sh が migrations（RED=1 のときは本 migration を除く）と crm_access_accounts_seed.sql を流し終えている。
-- 出力: PASS[label] / FAIL[label]（ハーネスが数える）。本 migration が無くても止まらないよう、触る文は test.as / test.pg を通す。
--
-- 節:
--   1) 準備（チェック・接続・設定・カスタム項目・手元の行）
--   2) 表と権限
--   3) 接続の世代と確定の外れ方
--   4) 確定（rpc_crm_sf_confirm）
--   5) 書き込みの呼び出し元
--   6) 書き込み（作成・参照・送り直し・古い版・pending_refs・retry_ids）
--   7) 読むだけのトリガー
--   8) 安全弁
--   9) カスタム項目の差し替え・再接続・切断
--  10) space の削除・監査・カタログ
-- =============================================================================
set client_min_messages = notice;

\set O1 'a1000000-0000-0000-0000-000000000001'
\set S1 'b1000000-0000-0000-0000-000000000001'
\set wr    'c1000000-0000-0000-0000-000000000001'
\set ro    'c1000000-0000-0000-0000-000000000002'
\set sadm  'c1000000-0000-0000-0000-000000000009'
\set sed   'c1000000-0000-0000-0000-00000000000a'
\set SFO1 '00D000000000000001'
\set SFO2 '00D000000000000002'
\set SFU1 '005000000000000001'
\set SFU2 '005000000000000002'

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
      perform set_config('request.jwt.claims', '', true);
      perform set_config('request.headers', '', true);
      return coalesce(v, 'NULL');
    else
      execute p_sql;
      get diagnostics n = row_count;
      execute 'reset role';
      perform set_config('request.jwt.claims', '', true);
      perform set_config('request.headers', '', true);
      return 'rows:' || n;
    end if;
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate;
    raise notice 'ERRDBG[%]: %', v_state, sqlerrm;
    perform set_config('request.jwt.claims', '', true);
    perform set_config('request.headers', '', true);
    return 'error:' || v_state;
  end;
end $$;

create or replace function test.pg(p_sql text) returns text language sql as $$
  select test.as('postgres', null, p_sql)
$$;

create or replace function test.hdr(p_actor text, p_channel text default 'connector') returns text language sql as $$
  select json_build_object('x-agentpm-channel', p_channel, 'x-agentpm-actor-id', p_actor)::text
$$;

-- 予行の run を作る（done・いまの版・対応表つき）。id を返す
create or replace function test.dry_run(p_map jsonb, p_logic int default 2) returns uuid language plpgsql as $$
declare v uuid;
begin
  insert into public.crm_sf_sync_runs (space_id, org_id, mode, state, requested_by, sf_org_id, conn_id)
  select c.space_id, c.org_id, 'dry', 'queued', 'c1000000-0000-0000-0000-000000000009', c.sf_org_id, c.conn_id
    from public.crm_sf_connections c where c.space_id = 'b1000000-0000-0000-0000-000000000001'
  returning id into v;
  update public.crm_sf_sync_runs
     set state = 'done', logic_version = p_logic, fingerprint = repeat('a', 64), resolved_map = p_map, finished_at = now()
   where id = v;
  return v;
exception when others then
  return null;  -- 本 migration が無いとき（RED）は列が無い。止めずに null を返す
end $$;

-- 書き込みの run を作って claim する。id を返す（token は test.tok に残す）
create table if not exists test.tok (run uuid primary key, token uuid);
create or replace function test.apply_run() returns uuid language plpgsql as $$
declare v uuid; t uuid := gen_random_uuid();
begin
  -- 前の run が途中で止まっていたら片づける（テストの続きを流すため）
  update public.crm_sf_sync_runs set state = 'failed' where state in ('queued', 'running');
  insert into public.crm_sf_sync_runs (space_id, org_id, mode, state, requested_by, sf_org_id, conn_id)
  select c.space_id, c.org_id, 'apply', 'queued', null, c.sf_org_id, c.conn_id
    from public.crm_sf_connections c where c.space_id = 'b1000000-0000-0000-0000-000000000001'
  returning id into v;
  perform public.crm_sf_claim_run(v, t);
  insert into test.tok values (v, t);
  return v;
exception when others then
  return null;  -- 本 migration が無いとき（RED）は claim の関数が無い
end $$;

-- claim していない run を running にする（token は空のまま）
create or replace function test.unclaimed_run() returns uuid language plpgsql as $$
declare v uuid;
begin
  update public.crm_sf_sync_runs set state = 'failed' where state in ('queued', 'running');
  insert into public.crm_sf_sync_runs (space_id, org_id, mode, state, requested_by, sf_org_id, conn_id)
  select c.space_id, c.org_id, 'apply', 'queued', null, c.sf_org_id, c.conn_id
    from public.crm_sf_connections c where c.space_id = 'b1000000-0000-0000-0000-000000000001'
  returning id into v;
  update public.crm_sf_sync_runs set state = 'running', started_at = now(), heartbeat_at = now() where id = v;
  return v;
exception when others then
  return null;
end $$;

create or replace function test.payload(p_rows jsonb, p_extra jsonb default '{}') returns jsonb language sql as $$
  select jsonb_build_object('fingerprint', repeat('a', 64), 'sf_org_id', c.sf_org_id, 'conn_id', c.conn_id::text,
                            'cursors', jsonb_build_object('Account', '2026-01-01T00:00:00Z'), 'reread', '{}'::jsonb,
                            'rows', p_rows) || p_extra
    from public.crm_sf_connections c where c.space_id = 'b1000000-0000-0000-0000-000000000001'
$$;

create or replace function test.acc(p_sf text, p_name text, p_ms text default '2026-01-01T00:00:00Z', p_extra jsonb default '{}')
returns jsonb language sql as $$
  select jsonb_build_object('sobject', 'Account', 'sf_id', p_sf, 'modstamp', p_ms, 'created', '2000-01-01T00:00:00Z',
                            'deleted', false, 'values', jsonb_build_object('name', p_name), 'custom', '{}'::jsonb,
                            'refs', '{}'::jsonb, 'base', jsonb_build_object('Name', p_name)) || p_extra
$$;

create or replace function test.con(p_sf text, p_last text, p_acc text, p_ms text default '2026-01-01T00:00:00Z')
returns jsonb language sql as $$
  select jsonb_build_object('sobject', 'Contact', 'sf_id', p_sf, 'modstamp', p_ms, 'created', '2000-01-01T00:00:00Z',
                            'deleted', false, 'values', jsonb_build_object('last_name', p_last), 'custom', '{}'::jsonb,
                            'refs', jsonb_build_object('account_id', p_acc), 'base', jsonb_build_object('LastName', p_last))
$$;

-- 書き込みを呼ぶ（service role・経路 connector・実行者 p_actor）。戻り値の status か error:<SQLSTATE>
create or replace function test.apply(p_run uuid, p_payload jsonb, p_actor text default 'c1000000-0000-0000-0000-000000000009',
                                      p_channel text default 'connector', p_token uuid default null)
returns text language sql as $$
  select test.as('service_role', null,
    format('select public.crm_sf_apply(%L::uuid, %L::uuid, %L::jsonb)::text', p_run,
           coalesce(p_token, (select token from test.tok where run = p_run)), p_payload),
    'aal1', test.hdr(p_actor, p_channel))
$$;

create or replace function test.st(p_res text) returns text language sql as $$
  select case when p_res like 'error:%' then p_res else (p_res::jsonb ->> 'status') || coalesce('/' || (p_res::jsonb ->> 'reason'), '') end
$$;

create or replace function test.cnt(p_res text, p_key text) returns text language sql as $$
  select case when p_res like 'error:%' then p_res else p_res::jsonb -> 'counts' ->> p_key end
$$;

create table if not exists test.v (k text primary key, val text);
create or replace function test.put(p_k text, p_v text) returns text language sql as $$
  insert into test.v values (p_k, p_v) on conflict (k) do update set val = excluded.val returning val
$$;
create or replace function test.get(p_k text) returns text language sql as $$ select val from test.v where k = p_k $$;

-- =============================================================================
-- 1) 準備
-- =============================================================================
select test.check('setup_access', test.pg(format(
  'insert into public.crm_space_access (space_id, org_id, user_id, can_write) values (%L,%L,%L,true),(%L,%L,%L,false),(%L,%L,%L,true)',
  :'S1', :'O1', :'wr', :'S1', :'O1', :'ro', :'S1', :'O1', :'sed')), 'rows:3');
\set q_enable_s1 'select public.rpc_crm_enable_space(''b1000000-0000-0000-0000-000000000001'')::text'
select test.check('setup_enable_s1', test.as('authenticated', :'sadm', :'q_enable_s1'), '');
select test.check('setup_sadm_can_write', test.pg(format(
  'select can_write::text from public.crm_space_access where space_id = %L and user_id = %L', :'S1', :'sadm')), 'true');
select test.check('setup_connection', test.as('service_role', null, format(
  'insert into public.crm_sf_connections (space_id, org_id, sf_org_id, sf_user_id, instance_url, login_host, refresh_token_encrypted, connected_by) values (%L,%L,%L,%L,%L,%L,%L,%L)',
  :'S1', :'O1', :'SFO1', :'SFU1', 'https://acme.my.salesforce.com', 'login.salesforce.com', 'enc:v1:a', :'sadm')), 'rows:1');
select test.check('setup_save_settings', test.as('authenticated', :'sadm',
  'select public.rpc_crm_sf_save_settings(''b1000000-0000-0000-0000-000000000001''::uuid, ''import'', ''["Account","Contact"]''::jsonb, ''{"Account":["Name","Phone","ParentId","Rank__c"],"Contact":["LastName","Email","AccountId"]}''::jsonb, ''salesforce'')::text'),
  'false');
select test.check('setup_revision_1', test.pg(format('select revision::text from public.crm_sf_sync_settings where space_id = %L', :'S1')), '1');
select test.check('setup_custom_def', test.pg(format(
  'insert into public.crm_custom_field_defs (id, space_id, org_id, sobject, api_name, label, data_type) values (%L,%L,%L,''Account'',''Rank__c'',''Rank'',''text'')',
  'd1000000-0000-0000-0000-000000000001', :'S1', :'O1')), 'rows:1');
select test.put('map', '{"Account":{"columns":["name","phone"],"custom":[{"key":"Rank__c","def_id":"d1000000-0000-0000-0000-000000000001","type":"text"}],"refs":["parent_id"],"sf_fields":["Name","Phone","ParentId","Rank__c"]},"Contact":{"columns":["last_name","email"],"custom":[],"refs":["account_id"],"sf_fields":["LastName","Email","AccountId"]}}');
-- 手元だけの取引先（SF とつながっていない）
select test.check('setup_local_account', test.pg(format(
  'insert into public.crm_accounts (id, space_id, org_id, name) values (%L,%L,%L,''手元の会社'')', 'e1000000-0000-0000-0000-000000000001', :'S1', :'O1')), 'rows:1');

-- =============================================================================
-- 2) 表と権限
-- =============================================================================
select test.check('links_exists', (to_regclass('public.crm_sf_links') is not null)::text, 'true');
select test.check('links_auth_insert', coalesce((select has_table_privilege('authenticated', to_regclass('public.crm_sf_links'), 'insert')::text), 'missing'), 'false');
select test.check('links_auth_update', coalesce((select has_table_privilege('authenticated', to_regclass('public.crm_sf_links'), 'update')::text), 'missing'), 'false');
select test.check('links_auth_delete', coalesce((select has_table_privilege('authenticated', to_regclass('public.crm_sf_links'), 'delete')::text), 'missing'), 'false');
select test.check('links_service_insert', coalesce((select has_table_privilege('service_role', to_regclass('public.crm_sf_links'), 'insert')::text), 'missing'), 'false');
select test.check('links_auth_base', coalesce((select has_column_privilege('authenticated', to_regclass('public.crm_sf_links'), 'base', 'select')::text), 'missing'), 'false');
select test.check('links_auth_sf_id', coalesce((select has_column_privilege('authenticated', to_regclass('public.crm_sf_links'), 'sf_id', 'select')::text), 'missing'), 'true');
select test.check('ctx_service_insert', coalesce((select has_table_privilege('service_role', to_regclass('public.crm_sf_apply_ctx'), 'insert')::text), 'missing'), 'false');
select test.check('fn_apply_service', coalesce((select has_function_privilege('service_role', to_regprocedure('public.crm_sf_apply(uuid,uuid,jsonb)'), 'execute')::text), 'missing'), 'true');
select test.check('fn_apply_auth', coalesce((select has_function_privilege('authenticated', to_regprocedure('public.crm_sf_apply(uuid,uuid,jsonb)'), 'execute')::text), 'missing'), 'false');
select test.check('fn_confirm_auth', coalesce((select has_function_privilege('authenticated', to_regprocedure('public.rpc_crm_sf_confirm(uuid,uuid)'), 'execute')::text), 'missing'), 'true');
select test.check('fn_confirm_anon', coalesce((select has_function_privilege('anon', to_regprocedure('public.rpc_crm_sf_confirm(uuid,uuid)'), 'execute')::text), 'missing'), 'false');
select test.check('fn_confirm_service', coalesce((select has_function_privilege('service_role', to_regprocedure('public.rpc_crm_sf_confirm(uuid,uuid)'), 'execute')::text), 'missing'), 'false');
select test.check('fn_claim_auth', coalesce((select has_function_privilege('authenticated', to_regprocedure('public.crm_sf_claim_run(uuid,uuid)'), 'execute')::text), 'missing'), 'false');
select test.check('idx_sf_id15', coalesce((select 'ok' from pg_indexes where indexname = 'crm_accounts_space_sf_id15_key'), 'missing'), 'ok');
select test.check('idx_sf_id15_dup', test.pg(format(
  'insert into public.crm_accounts (space_id, org_id, name, sf_id) values (%L,%L,''a'',''001000000000007X01''),(%L,%L,''b'',''001000000000007'')',
  :'S1', :'O1', :'S1', :'O1')), 'error:23505');
-- 15・18 桁でない値（SF の ID ではない）は完全一致のまま（mcp_write の照合と同じ式）
select test.check('idx_sf_id_other_len', test.pg(format(
  'insert into public.crm_accounts (space_id, org_id, name, sf_id) values (%L,%L,''c'',''ABCDEFGHIJKLMNO12''),(%L,%L,''d'',''ABCDEFGHIJKLMNO34'')',
  :'S1', :'O1', :'S1', :'O1')), 'rows:2');
select test.check('idx_sf_id_other_len_cleanup', test.pg('delete from public.crm_accounts where sf_id in (''ABCDEFGHIJKLMNO12'', ''ABCDEFGHIJKLMNO34'')'), 'rows:2');
-- run の revision・世代は DB が入れ、あとから変えられない
select test.check('run_stamp', test.pg(format(
  'select (settings_revision::text || ''/'' || generation::text) from public.crm_sf_sync_runs where id = %L', test.dry_run(test.get('map')::jsonb))), '1/1');
select test.check('run_freeze', test.as('service_role', null,
  'update public.crm_sf_sync_runs set settings_revision = 99'), 'error:42501');

-- =============================================================================
-- 3) 接続の世代
-- =============================================================================
select test.check('gen_token_refresh_keeps', test.as('service_role', null, format(
  'update public.crm_sf_connections set refresh_token_encrypted = ''enc:v1:b'', token_version = token_version + 1 where space_id = %L', :'S1')), 'rows:1');
select test.check('gen_after_refresh', test.pg(format('select generation::text from public.crm_sf_connections where space_id = %L', :'S1')), '1');
select test.check('gen_direct_write_ignored', test.as('service_role', null, format(
  'update public.crm_sf_connections set generation = 50 where space_id = %L', :'S1')), 'rows:1');
select test.check('gen_after_direct', test.pg(format('select generation::text from public.crm_sf_connections where space_id = %L', :'S1')), '1');

-- =============================================================================
-- 4) 確定
-- =============================================================================
select test.put('dry1', test.dry_run(test.get('map')::jsonb)::text);
select test.check('confirm_ro_forbidden', test.as('authenticated', :'ro', format('select public.rpc_crm_sf_confirm(%L,%L)::text', :'S1', test.get('dry1'))), 'error:42501');
select test.check('confirm_sed_forbidden', test.as('authenticated', :'sed', format('select public.rpc_crm_sf_confirm(%L,%L)::text', :'S1', test.get('dry1'))), 'error:42501');
select test.put('dry_old_logic', test.dry_run(test.get('map')::jsonb, 1)::text);
select test.check('confirm_old_logic', test.as('authenticated', :'sadm', format('select public.rpc_crm_sf_confirm(%L,%L)::text', :'S1', test.get('dry_old_logic'))), 'error:22023');
-- 新しい予行があると、古い予行では確定できない
select test.check('confirm_not_latest', test.as('authenticated', :'sadm', format('select public.rpc_crm_sf_confirm(%L,%L)::text', :'S1', test.get('dry1'))), 'error:22023');
select test.put('bad_map', test.dry_run('{"Account":{"columns":["name","sf_id"],"custom":[],"refs":[],"sf_fields":["Name"]},"Contact":{"columns":[],"custom":[],"refs":[],"sf_fields":[]}}'::jsonb)::text);
select test.check('confirm_bad_map', test.as('authenticated', :'sadm', format('select public.rpc_crm_sf_confirm(%L,%L)::text', :'S1', test.get('bad_map'))), 'error:22023');
select test.put('dry2', test.dry_run(test.get('map')::jsonb)::text);
select test.check('confirm_ok', test.as('authenticated', :'sadm', format('select public.rpc_crm_sf_confirm(%L,%L)::text', :'S1', test.get('dry2'))), '');
select test.check('confirm_state', test.pg(format(
  'select concat_ws(''|'', state, approved_by, approved_run_id, approved_generation, approved_fingerprint = repeat(''a'',64)) from public.crm_sf_sync_settings where space_id = %L', :'S1')),
  'confirmed|' || :'sadm' || '|' || test.get('dry2') || '|1|t');
select test.check('confirm_locked', test.pg(format(
  'select locked_columns -> %L -> ''Account'' ->> ''custom'' from public.crm_sf_sync_settings where space_id = %L', :'SFO1', :'S1')), '["Rank__c"]');
select test.check('confirm_locked_cols', test.pg(format(
  'select (select string_agg(x, '','' order by x) from jsonb_array_elements_text(locked_columns -> %L -> ''Account'' -> ''columns'') x) from public.crm_sf_sync_settings where space_id = %L', :'SFO1', :'S1')),
  'name,parent_id,phone,sf_id');
select test.check('confirm_backfill', test.pg(format(
  'select (backfill_until -> %L ? ''Account'')::text from public.crm_sf_sync_settings where space_id = %L', :'SFO1', :'S1')), 'true');
-- 設定を変えると revision が上がり、確定が外れる（locked_columns は残る）
select test.check('save_changes_unconfirm', test.as('authenticated', :'sadm',
  'select public.rpc_crm_sf_save_settings(''b1000000-0000-0000-0000-000000000001''::uuid, ''import'', ''["Account","Contact"]''::jsonb, ''{"Account":["Name","Phone","ParentId","Rank__c","Website"],"Contact":["LastName","Email","AccountId"]}''::jsonb, ''salesforce'')::text'),
  'true');
select test.check('save_state', test.pg(format(
  'select concat_ws(''|'', state, revision, approved_run_id is null, approved_map is null, locked_columns ? %L) from public.crm_sf_sync_settings where space_id = %L', :'SFO1', :'S1')),
  'unconfirmed|2|t|t|t');
-- 前の revision の予行では確定できない
select test.check('confirm_old_revision', test.as('authenticated', :'sadm', format('select public.rpc_crm_sf_confirm(%L,%L)::text', :'S1', test.get('dry2'))), 'error:22023');
select test.put('dry3', test.dry_run(test.get('map')::jsonb)::text);
select test.check('confirm_ok2', test.as('authenticated', :'sadm', format('select public.rpc_crm_sf_confirm(%L,%L)::text', :'S1', test.get('dry3'))), '');

-- =============================================================================
-- 5) 書き込みの呼び出し元
-- =============================================================================
select test.put('run1', test.apply_run()::text);
select test.put('p1', test.payload(jsonb_build_array(
  test.acc('001000000000001AAA', '親会社', '2026-01-01T00:00:00Z',
           '{"custom":{"Rank__c":"A"},"values":{"name":"親会社","phone":"03-0000-0000"}}'::jsonb),
  test.acc('001000000000002AAA', '子会社', '2026-01-01T00:00:00Z', '{"refs":{"parent_id":"001000000000001AAA"}}'::jsonb),
  test.con('003000000000001AAA', '山田', '001000000000002AAA')))::text);
select test.check('apply_wrong_channel', test.apply(test.get('run1')::uuid, test.get('p1')::jsonb, :'sadm', 'mcp'), 'error:42501');
select test.check('apply_wrong_actor', test.apply(test.get('run1')::uuid, test.get('p1')::jsonb, :'wr'), 'error:42501');
select test.check('apply_wrong_token', test.apply(test.get('run1')::uuid, test.get('p1')::jsonb, :'sadm', 'connector', gen_random_uuid()), 'error:22023');
select test.check('apply_as_authenticated', test.as('authenticated', :'sadm', format(
  'select public.crm_sf_apply(%L::uuid, %L::uuid, %L::jsonb)::text', test.get('run1'), gen_random_uuid(), test.get('p1'))), 'error:42501');
select test.check('apply_bad_fingerprint', test.apply(test.get('run1')::uuid, test.get('p1')::jsonb || '{"fingerprint":"bbbb"}'::jsonb), 'error:22023');
select test.check('apply_unapproved_column', test.apply(test.get('run1')::uuid,
  test.payload(jsonb_build_array(test.acc('001000000000009AAA', 'x', '2026-01-01T00:00:00Z', '{"values":{"name":"x","website":"https://x"}}'::jsonb)))), 'error:22023');
select test.check('apply_unapproved_custom', test.apply(test.get('run1')::uuid,
  test.payload(jsonb_build_array(test.acc('001000000000009AAA', 'x', '2026-01-01T00:00:00Z', '{"custom":{"Other__c":"1"}}'::jsonb)))), 'error:22023');
select test.check('apply_nothing_written_yet', test.pg(format('select count(*)::text from public.crm_accounts where space_id = %L and sf_id is not null', :'S1')), '0');

-- =============================================================================
-- 6) 書き込み
-- =============================================================================
select test.put('r1', test.apply(test.get('run1')::uuid, test.get('p1')::jsonb));
select test.check('apply_done', test.st(test.get('r1')), 'done');
select test.check('apply_counts', test.cnt(test.get('r1'), 'created'), '3');
select test.check('apply_rows', test.pg(format(
  'select string_agg(name || '':'' || coalesce(custom_fields ->> ''Rank__c'', ''-'') || '':'' || coalesce(phone, ''-''), '','' order by name) from public.crm_accounts where space_id = %L and sf_id is not null', :'S1')),
  '子会社:-:-,親会社:A:03-0000-0000');
select test.check('apply_parent', test.pg(format(
  'select (c.parent_id = p.id)::text from public.crm_accounts c, public.crm_accounts p where c.sf_id = ''001000000000002AAA'' and p.sf_id = ''001000000000001AAA'' and c.space_id = %L', :'S1')), 'true');
select test.check('apply_contact_account', test.pg(format(
  'select (c.account_id = a.id)::text from public.crm_contacts c, public.crm_accounts a where c.sf_id = ''003000000000001AAA'' and a.sf_id = ''001000000000002AAA'' and c.space_id = %L', :'S1')), 'true');
select test.check('apply_links', test.pg(format('select count(*)::text from public.crm_sf_links where space_id = %L and sf_org_id = %L', :'S1', :'SFO1')), '3');
select test.check('apply_ctx_empty', test.pg('select count(*)::text from public.crm_sf_apply_ctx'), '0');
select test.check('apply_run_done', test.pg(format('select state from public.crm_sf_sync_runs where id = %L', test.get('run1'))), 'done');
select test.check('apply_cursor', test.pg(format('select cursors ->> ''Account'' from public.crm_sf_sync_settings where space_id = %L', :'S1')), '2026-01-01T00:00:00Z');
select test.check('apply_created_by', test.pg(format(
  'select (created_by = %L)::text from public.crm_accounts where sf_id = ''001000000000001AAA''', :'sadm')), 'true');
-- 送り直しでは二重に書かない
select test.put('r1b', test.apply(test.get('run1')::uuid, test.get('p1')::jsonb));
select test.check('apply_replay', test.cnt(test.get('r1b'), 'created') || '/' || coalesce(case when test.get('r1b') like 'error:%' then null else test.get('r1b')::jsonb ->> 'replayed' end, '-'), '3/true');
-- 送り直しでも、書いた人と違う実行者には結果を返さない
select test.check('apply_replay_other_actor', test.apply(test.get('run1')::uuid, test.get('p1')::jsonb, :'wr'), 'error:42501');
select test.check('apply_replay_rows', test.pg(format('select count(*)::text from public.crm_accounts where space_id = %L and sf_id is not null', :'S1')), '2');

-- 古い版は使わない・参照が解けなければ pending_refs に入れる
select test.put('run2', test.apply_run()::text);
select test.put('r2', test.apply(test.get('run2')::uuid, test.payload(jsonb_build_array(
  test.acc('001000000000001AAA', '古い名前', '2025-01-01T00:00:00Z'),
  test.con('003000000000002AAA', '佐藤', '001000000000003AAA')))));
select test.check('apply2_done', test.st(test.get('r2')), 'done');
select test.check('apply2_stale', test.cnt(test.get('r2'), 'stale'), '1');
select test.check('apply2_stale_name', test.pg('select name from public.crm_accounts where sf_id = ''001000000000001AAA'''), '親会社');
select test.check('apply2_pending', test.pg('select pending_refs ->> ''account_id'' from public.crm_sf_links where sf_id = ''003000000000002AAA'''), '001000000000003AAA');
select test.check('apply2_retry', test.pg(format('select retry_ids -> ''Contact'' ->> 0 from public.crm_sf_sync_settings where space_id = %L', :'S1')), '003000000000002AAA');
-- 次の回に参照先が届けば解く
select test.put('run3', test.apply_run()::text);
select test.put('r3', test.apply(test.get('run3')::uuid, test.payload(jsonb_build_array(
  test.acc('001000000000003AAA', '新しい会社')), '{"reread":{"Contact":["003000000000002AAA"]}}'::jsonb)));
select test.check('apply3_done', test.st(test.get('r3')), 'done');
select test.check('apply3_resolved', test.pg(
  'select (c.account_id = a.id)::text from public.crm_contacts c, public.crm_accounts a where c.sf_id = ''003000000000002AAA'' and a.sf_id = ''001000000000003AAA'''), 'true');
select test.check('apply3_pending_cleared', test.pg('select pending_refs::text from public.crm_sf_links where sf_id = ''003000000000002AAA'''), '{}');
select test.check('apply3_retry_cleared', test.pg(format('select (retry_ids -> ''Contact'')::text from public.crm_sf_sync_settings where space_id = %L', :'S1')), '[]');

-- 手元の行と sf_id が 15 桁で一致すれば、その行に結ぶ
select test.check('setup_local_sf15', test.pg(format(
  'insert into public.crm_accounts (id, space_id, org_id, name, sf_id) values (%L,%L,%L,''手元の 15 桁'',''001000000000004'')', 'e1000000-0000-0000-0000-000000000002', :'S1', :'O1')), 'rows:1');
select test.put('run4', test.apply_run()::text);
select test.put('r4', test.apply(test.get('run4')::uuid, test.payload(jsonb_build_array(test.acc('001000000000004AAA', '15 桁の会社')))));
select test.check('apply4_done', test.st(test.get('r4')), 'done');
select test.check('apply4_linked_local', test.pg('select sf_id || '':'' || name from public.crm_accounts where id = ''e1000000-0000-0000-0000-000000000002'''), '001000000000004AAA:15 桁の会社');

-- links は manage の人だけが読める（CRM を読めるだけの人には見せない）
select test.check('links_reader_hidden', test.as('authenticated', :'ro', 'select count(sf_id)::text from public.crm_sf_links'), '0');
select test.check('links_manager_sees', test.as('authenticated', :'sadm', 'select (count(sf_id) > 0)::text from public.crm_sf_links'), 'true');

-- 末尾 3 文字の合わない ID・参照、modstamp の無い行は断る
select test.put('run4b', test.apply_run()::text);
select test.check('apply_bad_checksum', test.apply(test.get('run4b')::uuid,
  test.payload(jsonb_build_array(test.acc('001000000000005XYZ', 'x')))), 'error:22023');
select test.check('apply_bad_ref_checksum', test.apply(test.get('run4b')::uuid,
  test.payload(jsonb_build_array(test.acc('001000000000005AAA', 'x', '2026-01-01T00:00:00Z', '{"refs":{"parent_id":"001000000000001XYZ"}}'::jsonb)))), 'error:22023');
select test.check('apply_no_modstamp', test.apply(test.get('run4b')::uuid,
  test.payload(jsonb_build_array(test.acc('001000000000005AAA', 'x') - 'modstamp'))), 'error:22023');
select test.check('apply_null_modstamp', test.apply(test.get('run4b')::uuid,
  test.payload(jsonb_build_array(test.acc('001000000000005AAA', 'x', '2026-01-01T00:00:00Z', '{"modstamp":null}'::jsonb)))), 'error:22023');

-- 値が変わらない行は数えない（custom の null は「無い」と同じ）
select test.put('r4b', test.apply(test.get('run4b')::uuid, test.payload(jsonb_build_array(
  test.acc('001000000000002AAA', '子会社', '2026-02-01T00:00:00Z', '{"custom":{"Rank__c":null},"refs":{"parent_id":"001000000000001AAA"}}'::jsonb)))));
select test.check('apply_null_custom_unchanged', test.cnt(test.get('r4b'), 'updated') || '/' || test.cnt(test.get('r4b'), 'unchanged'), '0/1');

-- 読み直した行（取り込み済み。modstamp が同じか古い）は、取引先の行を書き換えず、監査にも残さず、安全弁にも数えない
-- （links の行は同じ中身で書き直される。updated_at だけが動く）
create table if not exists test.snap (k text primary key, v text);
create or replace function test.written() returns text language sql as $$
  select concat_ws('/',
    (select a.updated_at::text from public.crm_accounts a where a.sf_id = '001000000000001AAA'),
    (select count(*)::text from public.change_log where table_name = 'crm_accounts'),
    (select count(*)::text from public.change_log where table_name = 'crm_sf_links'))
$$;
select test.check('reread_snapshot', test.pg('insert into test.snap select ''w'', test.written()'), 'rows:1');
select test.put('run4r', test.apply_run()::text);
select test.put('r4r', test.apply(test.get('run4r')::uuid, test.payload(jsonb_build_array(
  test.acc('001000000000001AAA', '親会社', '2026-01-01T00:00:00Z',
           '{"custom":{"Rank__c":"A"},"values":{"name":"親会社","phone":"03-0000-0000"}}'::jsonb)))));
select test.check('reread_done', test.st(test.get('r4r')), 'done');
select test.check('reread_counts', test.cnt(test.get('r4r'), 'updated') || '/' || test.cnt(test.get('r4r'), 'created') || '/' || test.cnt(test.get('r4r'), 'counted'), '0/0/0');
select test.check('reread_nothing_written', test.pg('select (test.written() = (select v from test.snap where k = ''w''))::text'), 'true');
select test.put('run4s', test.apply_run()::text);
select test.put('r4s', test.apply(test.get('run4s')::uuid, test.payload(jsonb_build_array(
  test.acc('001000000000001AAA', '古い名前', '2025-12-31T23:55:00Z')))));
select test.check('reread_older_counts', test.st(test.get('r4s')) || '/' || test.cnt(test.get('r4s'), 'stale') || '/' || test.cnt(test.get('r4s'), 'counted'), 'done/1/0');
select test.check('reread_older_name_kept', test.pg('select name from public.crm_accounts where sf_id = ''001000000000001AAA'''), '親会社');

-- 確定した対応表に無い参照は pending_refs から外す
select test.check('setup_stale_pending', test.pg(
  'update public.crm_sf_links set pending_refs = ''{"zzz":"001000000000001AAA"}'' where sf_id = ''001000000000001AAA'''), 'rows:1');
select test.put('run4c', test.apply_run()::text);
select test.check('apply4c_done', test.st(test.apply(test.get('run4c')::uuid, test.payload('[]'::jsonb))), 'done');
select test.check('apply_pending_outside_map', test.pg('select pending_refs::text from public.crm_sf_links where sf_id = ''001000000000001AAA'''), '{}');

-- claim されていない run（token が空）は書けない
select test.put('run4d', test.unclaimed_run()::text);
select test.check('apply_unclaimed', test.apply(test.get('run4d')::uuid,
  test.payload(jsonb_build_array(test.acc('001000000000005AAA', 'x'))), :'sadm', 'connector', null), 'error:22023');
select test.check('cleanup_run4d', test.pg(format('update public.crm_sf_sync_runs set state = ''failed'' where id = %L', test.get('run4d'))), 'rows:1');

-- SF 側で削除された責任者に、前回の解けなかった参照が残っていても、あとから参照先が届いて書き戻さない
select test.put('run4e', test.apply_run()::text);
select test.check('apply4e_done', test.st(test.apply(test.get('run4e')::uuid, test.payload(jsonb_build_array(
  test.con('003000000000010AAA', '削除される人', '001000000000010AAA'))))), 'done');
select test.check('apply4e_pending', test.pg('select pending_refs ->> ''account_id'' from public.crm_sf_links where sf_id = ''003000000000010AAA'''), '001000000000010AAA');
select test.put('run4f', test.apply_run()::text);
select test.check('apply4f_done', test.st(test.apply(test.get('run4f')::uuid, test.payload(jsonb_build_array(
  test.con('003000000000010AAA', '削除される人', '001000000000010AAA', '2026-01-02T00:00:00Z') || '{"deleted":true,"refs":{}}'::jsonb)))), 'done');
select test.check('apply4f_deleted_pending_cleared', test.pg('select sf_deleted::text || ''/'' || pending_refs::text from public.crm_sf_links where sf_id = ''003000000000010AAA'''), 'true/{}');
select test.put('run4g', test.apply_run()::text);
select test.check('apply4g_done', test.st(test.apply(test.get('run4g')::uuid, test.payload(jsonb_build_array(
  test.acc('001000000000010AAA', '遅れて届いた会社')), '{"reread":{"Contact":["003000000000010AAA"]}}'::jsonb))), 'done');
select test.check('apply4g_deleted_not_rewritten', test.pg('select coalesce(account_id::text, ''null'') from public.crm_contacts where sf_id = ''003000000000010AAA'''), 'null');
-- 前の版が書いた古い pending_refs が削除済みの行に残っていても、解き直さない
select test.check('setup_deleted_stale_pending', test.pg(
  'update public.crm_sf_links set pending_refs = ''{"account_id":"001000000000010AAA"}'' where sf_id = ''003000000000010AAA'''), 'rows:1');
select test.put('run4h', test.apply_run()::text);
select test.check('apply4h_done', test.st(test.apply(test.get('run4h')::uuid, test.payload('[]'::jsonb))), 'done');
select test.check('apply4h_deleted_not_resolved', test.pg('select coalesce(account_id::text, ''null'') from public.crm_contacts where sf_id = ''003000000000010AAA'''), 'null');

-- =============================================================================
-- 7) 読むだけのトリガー
-- =============================================================================
\set q_upd_name 'update public.crm_accounts set name = ''書き換え'' where sf_id = ''001000000000001AAA'''
\set q_upd_website 'update public.crm_accounts set website = ''https://ok.example'' where sf_id = ''001000000000001AAA'''
\set q_upd_custom 'update public.crm_accounts set custom_fields = custom_fields || ''{"Rank__c":"Z"}'' where sf_id = ''001000000000001AAA'''
\set q_upd_custom_other 'update public.crm_accounts set custom_fields = custom_fields || ''{"Memo__c":"ok"}'' where sf_id = ''001000000000001AAA'''
\set q_del_linked 'delete from public.crm_accounts where sf_id = ''001000000000001AAA'''
select test.check('guard_wr_name', test.as('authenticated', :'wr', :'q_upd_name'), 'error:42501');
select test.check('guard_wr_website', test.as('authenticated', :'wr', :'q_upd_website'), 'rows:1');
select test.check('guard_wr_custom', test.as('authenticated', :'wr', :'q_upd_custom'), 'error:42501');
select test.check('guard_wr_custom_other', test.as('authenticated', :'wr', :'q_upd_custom_other'), 'rows:1');
select test.check('guard_sadm_delete', test.as('authenticated', :'sadm', :'q_del_linked'), 'error:42501');
select test.check('guard_service_name', test.as('service_role', null, :'q_upd_name'), 'error:42501');
select test.check('guard_postgres_name', test.pg(:'q_upd_name'), 'error:42501');
select test.check('guard_service_sf_id', test.as('service_role', null,
  'update public.crm_accounts set sf_id = ''001000000000008AAA'' where sf_id = ''001000000000001AAA'''), 'error:42501');
-- 責任者を守っている取引先（新しい会社）は、それ自体を守っていても、責任者の連鎖でも消せない
select test.check('guard_delete_parent_of_contact', test.pg(
  'delete from public.crm_accounts where sf_id = ''001000000000003AAA'''), 'error:42501');
-- 手元の取引先の下に、守っている責任者がいると消せない
select test.check('setup_move_contact', test.pg(
  'update public.crm_sf_links set sf_deleted = true where sf_id = ''001000000000003AAA'''), 'rows:1');
select test.check('guard_delete_cascade_contact', test.pg(
  'delete from public.crm_accounts where sf_id = ''001000000000003AAA'''), 'error:42501');
select test.check('setup_unmove', test.pg(
  'update public.crm_sf_links set sf_deleted = false where sf_id = ''001000000000003AAA'''), 'rows:1');
-- 親（守っている）を手元で消すのは断る。手元の親を消して、子の parent_id が外れるのも断る（parent_id を守っている）
select test.check('setup_local_parent', test.pg(
  'update public.crm_sf_links set sf_deleted = true where sf_id = ''001000000000001AAA'''), 'rows:1');
select test.check('guard_delete_parent_of_child', test.pg(
  'delete from public.crm_accounts where sf_id = ''001000000000001AAA'''), 'error:42501');
select test.check('setup_local_parent_undo', test.pg(
  'update public.crm_sf_links set sf_deleted = false where sf_id = ''001000000000001AAA'''), 'rows:1');
-- つながっていない行は普通に消せる
select test.check('guard_local_delete', test.as('authenticated', :'sadm',
  'delete from public.crm_accounts where id = ''e1000000-0000-0000-0000-000000000001'''), 'rows:1');
-- CSV 取り込みの書き方（crm_update_record など）も同じトリガーを通る: 守っている列は断られる
select test.check('guard_contact_last_name', test.as('authenticated', :'wr',
  'update public.crm_contacts set last_name = ''変更'' where sf_id = ''003000000000001AAA'''), 'error:42501');
select test.check('guard_contact_title', test.as('authenticated', :'wr',
  'update public.crm_contacts set title = ''部長'' where sf_id = ''003000000000001AAA'''), 'rows:1');

-- =============================================================================
-- 8) 安全弁（101 件の新規。backfill より後に SF で作られた行は数える）
-- =============================================================================
select test.put('run5', test.apply_run()::text);
select test.put('r5', test.apply(test.get('run5')::uuid, test.payload((
  select jsonb_agg(test.acc('001' || lpad((i + 100)::text, 12, '0') || 'AAA', '会社' || i, '2026-02-01T00:00:00Z',
                            '{"created":"2099-01-01T00:00:00Z"}'::jsonb))
    from generate_series(1, 101) i))));
select test.check('valve_stopped', test.st(test.get('r5')), 'stopped/safety_valve');
select test.check('valve_nothing_written', test.pg(format('select count(*)::text from public.crm_accounts where space_id = %L and name like ''会社%%''', :'S1')), '0');
select test.check('valve_paused', test.pg(format('select state || ''|'' || (paused_at is not null)::text from public.crm_sf_sync_settings where space_id = %L', :'S1')), 'paused|true');
select test.check('valve_run', test.pg(format('select state || ''/'' || stop_reason from public.crm_sf_sync_runs where id = %L', test.get('run5'))), 'stopped/safety_valve');
-- 止まる前の予行では確定し直せない（paused_at より後の予行が要る）
select test.check('valve_old_dry', test.as('authenticated', :'sadm', format('select public.rpc_crm_sf_confirm(%L,%L)::text', :'S1', test.get('dry3'))), 'error:22023');
-- backfill より前に作られた行なら数えない
select test.put('dry4', test.dry_run(test.get('map')::jsonb)::text);
select test.check('valve_reconfirm', test.as('authenticated', :'sadm', format('select public.rpc_crm_sf_confirm(%L,%L)::text', :'S1', test.get('dry4'))), '');
-- 確定し直すと、次の 1 回だけ安全弁を飛ばす。画面（authenticated）からは読めも書けもしない
select test.check('valve_bypass_set', test.pg(format('select valve_bypass_once::text from public.crm_sf_sync_settings where space_id = %L', :'S1')), 'true');
select test.check('valve_bypass_auth_select', coalesce((select has_column_privilege('authenticated', to_regclass('public.crm_sf_sync_settings'), 'valve_bypass_once', 'select')::text), 'missing'), 'false');
select test.check('valve_bypass_auth_update', coalesce((select has_column_privilege('authenticated', to_regclass('public.crm_sf_sync_settings'), 'valve_bypass_once', 'update')::text), 'missing'), 'false');
select test.put('run5b', test.apply_run()::text);
select test.put('r5b', test.apply(test.get('run5b')::uuid, test.payload((
  select jsonb_agg(test.acc('001' || lpad((i + 100)::text, 12, '0') || 'AAA', '会社' || i, '2026-01-01T00:00:00Z',
                            '{"created":"2099-01-01T00:00:00Z"}'::jsonb))
    from generate_series(1, 101) i))));
select test.check('valve_bypass_done', test.st(test.get('r5b')), 'done');
select test.check('valve_bypass_written', test.pg(format('select count(*)::text from public.crm_accounts where space_id = %L and name like ''会社%%''', :'S1')), '101');
select test.check('valve_bypass_cleared', test.pg(format('select valve_bypass_once::text from public.crm_sf_sync_settings where space_id = %L', :'S1')), 'false');
-- その次の回は、また安全弁が効く
select test.put('run5c', test.apply_run()::text);
select test.put('r5c', test.apply(test.get('run5c')::uuid, test.payload((
  select jsonb_agg(test.acc('001' || lpad((i + 300)::text, 12, '0') || 'AAA', '次の会社' || i, '2026-01-01T00:00:00Z',
                            '{"created":"2099-01-01T00:00:00Z"}'::jsonb))
    from generate_series(1, 101) i))));
select test.check('valve_again_stopped', test.st(test.get('r5c')), 'stopped/safety_valve');
select test.check('valve_again_nothing_written', test.pg(format('select count(*)::text from public.crm_accounts where space_id = %L and name like ''次の会社%%''', :'S1')), '0');
select test.check('valve_again_flag_stays_false', test.pg(format('select valve_bypass_once::text from public.crm_sf_sync_settings where space_id = %L', :'S1')), 'false');
select test.put('dry4b', test.dry_run(test.get('map')::jsonb)::text);
select test.check('valve_reconfirm2', test.as('authenticated', :'sadm', format('select public.rpc_crm_sf_confirm(%L,%L)::text', :'S1', test.get('dry4b'))), '');
select test.put('run6', test.apply_run()::text);
select test.put('r6', test.apply(test.get('run6')::uuid, test.payload((
  select jsonb_agg(test.acc('001' || lpad((i + 100)::text, 12, '0') || 'AAA', '会社' || i))
    from generate_series(1, 101) i))));
select test.check('backfill_not_counted', test.st(test.get('r6')), 'done');
select test.check('backfill_written', test.pg(format('select count(*)::text from public.crm_accounts where space_id = %L and name like ''会社%%''', :'S1')), '101');

-- =============================================================================
-- 9) カスタム項目の差し替え・再接続・切断
-- =============================================================================
-- 同じ名前で作り直された項目には書かない（確定が外れる）
select test.check('def_delete', test.pg('delete from public.crm_custom_field_defs where id = ''d1000000-0000-0000-0000-000000000001'''), 'rows:1');
select test.check('def_recreate', test.pg(format(
  'insert into public.crm_custom_field_defs (space_id, org_id, sobject, api_name, label, data_type) values (%L,%L,''Account'',''Rank__c'',''Rank'',''text'')', :'S1', :'O1')), 'rows:1');
select test.put('run7', test.apply_run()::text);
select test.check('def_changed_stop', test.st(test.apply(test.get('run7')::uuid, test.payload(jsonb_build_array(
  test.acc('001000000000001AAA', '親会社', '2026-03-01T00:00:00Z', '{"custom":{"Rank__c":"B"}}'::jsonb))))), 'stopped/custom_def_changed');
select test.check('def_changed_unconfirmed', test.pg(format('select state from public.crm_sf_sync_settings where space_id = %L', :'S1')), 'unconfirmed');
-- 確定を外されても、最後に確定した列は守る
select test.check('guard_while_unconfirmed', test.as('authenticated', :'wr', :'q_upd_name'), 'error:42501');

-- 再接続（OAuth の差し替え）で世代が上がり、確定が外れる
select test.put('map2', jsonb_set(test.get('map')::jsonb, '{Account,custom}', '[]'::jsonb)::text);
select test.put('dry5', test.dry_run(test.get('map2')::jsonb)::text);
select test.check('reconnect_confirm', test.as('authenticated', :'sadm', format('select public.rpc_crm_sf_confirm(%L,%L)::text', :'S1', test.get('dry5'))), '');
select test.put('run8', test.apply_run()::text);
select test.check('reconnect_update', test.as('service_role', null, format(
  'update public.crm_sf_connections set sf_user_id = %L, connected_by = %L, connected_at = now() + interval ''1 second'', token_version = token_version + 1 where space_id = %L', :'SFU2', :'wr', :'S1')), 'rows:1');
select test.check('reconnect_generation', test.pg(format('select generation::text from public.crm_sf_connections where space_id = %L', :'S1')), '2');
select test.check('reconnect_unconfirmed', test.pg(format('select state || ''|'' || (approved_by is null)::text from public.crm_sf_sync_settings where space_id = %L', :'S1')), 'unconfirmed|true');
select test.check('reconnect_apply_refused', test.apply(test.get('run8')::uuid, test.payload(jsonb_build_array(test.acc('001000000000001AAA', '親会社'))), :'sadm'), 'error:22023');
select test.check('reconnect_cursor_kept', test.pg(format('select (cursors ? ''Account'')::text from public.crm_sf_sync_settings where space_id = %L', :'S1')), 'true');
select test.check('reconnect_guard_kept', test.as('authenticated', :'wr', :'q_upd_name'), 'error:42501');
select test.check('cleanup_run8', test.pg(format('update public.crm_sf_sync_runs set state = ''failed'' where id = %L', test.get('run8'))), 'rows:1');

-- 切断すると守りが外れる。カーソルと retry_ids は空になり、locked_columns は残る
select test.check('disconnect', test.as('service_role', null, format('delete from public.crm_sf_connections where space_id = %L', :'S1')), 'rows:1');
select test.check('disconnect_reset', test.pg(format(
  'select concat_ws(''|'', state, cursors::text, retry_ids::text, locked_columns ? %L) from public.crm_sf_sync_settings where space_id = %L', :'SFO1', :'S1')),
  'unconfirmed|{}|{}|t');
select test.check('disconnect_unguarded', test.as('authenticated', :'wr', :'q_upd_name'), 'rows:1');
-- 別の組織につなぎ直すと、前の組織の links は守らない（other_org）
select test.check('connect_other_org', test.as('service_role', null, format(
  'insert into public.crm_sf_connections (space_id, org_id, sf_org_id, sf_user_id, instance_url, login_host, refresh_token_encrypted, connected_by) values (%L,%L,%L,%L,%L,%L,%L,%L)',
  :'S1', :'O1', :'SFO2', :'SFU1', 'https://acme.my.salesforce.com', 'login.salesforce.com', 'enc:v1:c', :'sadm')), 'rows:1');
select test.check('other_org_unguarded', test.as('authenticated', :'wr',
  'update public.crm_accounts set name = ''別組織後'' where sf_id = ''001000000000002AAA'''), 'rows:1');
select test.put('dry6', test.dry_run(test.get('map2')::jsonb)::text);
select test.check('other_org_confirm', test.as('authenticated', :'sadm', format('select public.rpc_crm_sf_confirm(%L,%L)::text', :'S1', test.get('dry6'))), '');
select test.put('run9', test.apply_run()::text);
select test.put('r9', test.apply(test.get('run9')::uuid, test.payload(jsonb_build_array(test.acc('001000000000002AAA', 'SF2 の名前')))));
select test.check('other_org_done', test.st(test.get('r9')), 'done');
select test.check('other_org_count', test.cnt(test.get('r9'), 'other_org'), '1');
select test.check('other_org_not_written', test.pg('select name from public.crm_accounts where sf_id = ''001000000000002AAA'''), '別組織後');
select test.check('other_org_locked_kept', test.pg(format(
  'select (locked_columns ? %L and locked_columns ? %L)::text from public.crm_sf_sync_settings where space_id = %L', :'SFO1', :'SFO2', :'S1')), 'true');

-- =============================================================================
-- 11) 同時実行の準備（run_crm_sf_apply.sh が 2 つのセッションで確かめる）
-- =============================================================================
-- c1: 手元の取引先（sf_id あり・未リンク）。書き込みが候補として読んだあと、別の人が sf_id を書き換える
select test.check('conc_setup_e6', test.pg(format(
  'insert into public.crm_accounts (id, space_id, org_id, name, sf_id) values (%L,%L,%L,''手元6'',''001000000000006AAA'')', 'e1000000-0000-0000-0000-000000000006', :'S1', :'O1')), 'rows:1');
select test.put('run_c1', test.apply_run()::text);
select test.put('p_c1', test.payload(jsonb_build_array(test.acc('001000000000006AAA', 'SF の名前')))::text);
-- c2: 責任者の取引先を付け替えている最中に、その責任者へ活動を付ける
select test.check('conc_setup_e7', test.pg(format(
  'insert into public.crm_accounts (id, space_id, org_id, name) values (%L,%L,%L,''移る前''),(%L,%L,%L,''移った先'')',
  'e1000000-0000-0000-0000-000000000007', :'S1', :'O1', 'e1000000-0000-0000-0000-000000000008', :'S1', :'O1')), 'rows:2');
select test.check('conc_setup_f1', test.pg(format(
  'insert into public.crm_contacts (id, space_id, org_id, last_name, account_id) values (%L,%L,%L,''移る人'',%L)',
  'f1000000-0000-0000-0000-000000000001', :'S1', :'O1', 'e1000000-0000-0000-0000-000000000007')), 'rows:1');

\echo CRM SF APPLY CHECKS DONE
