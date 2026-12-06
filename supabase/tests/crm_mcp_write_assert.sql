-- =============================================================================
-- CRM PR11（*_crm_mcp_write.sql）の挙動検証
-- 前提: run_crm_mcp_write.sh が migrations（RED=1 のときは本 migration を除く）と
--   crm_access_accounts_seed.sql（PR1 と同じ人物・組織・space）を流し終えている。
-- 出力: PASS[label] / FAIL[label]（ハーネスが数える）。
--   本 migration が無いときに途中で止まらないよう、新しい関数・表に触る文はすべて test.as / test.pg を通す
--   （失敗は 'error:<SQLSTATE>' の文字列で返る）。
--
-- 節:
--   1) 準備（人・チェック・鍵・CRM の行）
--   2) 書き込み回数の上限（crm_consume_write_quota）
--   3) _actor_can_manage_crm（app_can_manage_crm と同じ判定を p_actor で）
--   4) 削除の予告（crm_dry_run_delete）: 判定・対象の有無・引数
--   5) 削除の実行（crm_confirm_delete）: 確認トークン・space と種類の一致・判定のやり直し・外部キー・経路と本人が残る
--      ＋ 独自の項目の足し合わせ（crm_merge_custom_fields）・担当者にできる人（crm_owner_eligible）・SF の Id の 15/18 文字（取り込み）
--   6) service role の書き込みに経路（cli / mcp）と本人が残る（TS の直接書き込みの前提）
--   7) 実行権・表の権限・mcp_authorize が変わらない
-- =============================================================================
set client_min_messages = notice;

\set O1 'a1000000-0000-0000-0000-000000000001'
\set S1 'b1000000-0000-0000-0000-000000000001'
\set S2 'b1000000-0000-0000-0000-000000000002'
\set S3 'b1000000-0000-0000-0000-000000000003'
\set wr    'c1000000-0000-0000-0000-000000000001'
\set ro    'c1000000-0000-0000-0000-000000000002'
\set mem   'c1000000-0000-0000-0000-000000000003'
\set own   'c1000000-0000-0000-0000-000000000004'
\set cl    'c1000000-0000-0000-0000-000000000005'
\set o2    'c1000000-0000-0000-0000-000000000007'
\set sadm  'c1000000-0000-0000-0000-000000000009'
\set sed   'c1000000-0000-0000-0000-00000000000a'
\set svw   'c1000000-0000-0000-0000-00000000000b'
\set s2adm 'c1000000-0000-0000-0000-00000000000d'
\set madm  'c1000000-0000-0000-0000-00000000000e'
\set K_SADM 'a9000000-0000-0000-0000-000000000001'
\set K_SED  'a9000000-0000-0000-0000-000000000002'
\set K_WR   'a9000000-0000-0000-0000-000000000003'
\set K_RO   'a9000000-0000-0000-0000-000000000004'
\set K_OWN  'a9000000-0000-0000-0000-000000000005'
\set K_MEM  'a9000000-0000-0000-0000-000000000006'
\set K_S2   'a9000000-0000-0000-0000-000000000007'
\set K_Q1   'a9000000-0000-0000-0000-000000000011'
\set K_Q2   'a9000000-0000-0000-0000-000000000012'
\set K_Q3   'a9000000-0000-0000-0000-000000000013'
\set K_Q4   'a9000000-0000-0000-0000-000000000014'
\set A1 '91100000-0000-0000-0000-000000000001'
\set A2 '91100000-0000-0000-0000-000000000002'
\set A3 '91100000-0000-0000-0000-000000000003'
\set A5 '91100000-0000-0000-0000-000000000005'
\set A6 '91100000-0000-0000-0000-000000000006'
\set C1 '91200000-0000-0000-0000-000000000001'
\set C2 '91200000-0000-0000-0000-000000000002'
\set C3 '91200000-0000-0000-0000-000000000003'
\set C4 '91200000-0000-0000-0000-000000000004'
\set P1 '91300000-0000-0000-0000-000000000001'
\set P2 '91300000-0000-0000-0000-000000000002'
\set L1 '91400000-0000-0000-0000-000000000001'
\set L2 '91400000-0000-0000-0000-000000000002'
\set T1 '91500000-0000-0000-0000-000000000001'
\set T2 '91500000-0000-0000-0000-000000000002'
\set NONE '91fffff0-0000-0000-0000-000000000000'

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

-- 役割と利用者（と見出し）を与えて SQL を1つ実行し、元に戻る。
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

-- サーバー（service_role）が付ける見出し
create or replace function test.hdr(p_actor text, p_key text, p_channel text) returns text language sql as $$
  select json_build_object('x-agentpm-actor-id', p_actor, 'x-agentpm-api-key-id', p_key, 'x-agentpm-channel', p_channel)::text
$$;

create or replace function test.fn_priv(p_role text, p_sig text) returns text language sql as $$
  select coalesce((select has_function_privilege(p_role, to_regprocedure(p_sig), 'execute')::text
                    where to_regprocedure(p_sig) is not null), 'missing')
$$;

create or replace function test.fn_public(p_sig text) returns text language sql as $$
  select coalesce((select (p.proacl is not null and exists (select 1 from aclexplode(p.proacl) x where x.grantee = 0))::text
                     from pg_proc p where p.oid = to_regprocedure(p_sig)), 'missing')
$$;

-- 鍵を 1 本作る（user 範囲・読み書き）
create or replace function test.mkkey(p_id text, p_user text) returns text language sql as $$
  select test.pg(format(
    'insert into public.api_keys (id, org_id, space_id, name, key_hash, key_prefix, created_by, user_id, scope, allowed_actions, is_active, crm_enabled)
     values (%L::uuid, %L::uuid, null, %L, %L, %L, %L::uuid, %L::uuid, ''user'', ''{read,write,delete}''::text[], true, true)',
    p_id, 'a1000000-0000-0000-0000-000000000001', 'k-' || p_id, 'hash-' || p_id, 'tsk_' || left(p_id, 4), p_user, p_user))
$$;

-- 回数を 1 回数える。返り値は '許可/いくつ目/上限'
create or replace function test.quota(p_key text, p_limit int default null) returns text language sql as $$
  select test.as('service_role', null, format(
    'select (r->>''allowed'') || ''/'' || (r->>''used'') || ''/'' || (r->>''limit'') from (select public.crm_consume_write_quota(%L::uuid%s) as r) q',
    p_key, case when p_limit is null then '' else ', ' || p_limit end))
$$;

create or replace function test.hits(p_key text) returns text language sql as $$
  select test.pg(format('select count(*)::text from public.mcp_crm_write_hits where key_id = %L::uuid', p_key))
$$;

-- 削除の予告。返り値は 'ok' か error 名
create or replace function test.dry(p_key text, p_actor text, p_space text, p_obj text, p_id text) returns text language sql as $$
  select test.as('service_role', null, format(
    'select coalesce(public.crm_dry_run_delete(%L::uuid, %L::uuid, %L::uuid, %L, %L::uuid)->>''error'', ''ok'')',
    p_key, p_actor, p_space, p_obj, p_id))
$$;

-- 確認トークンだけを取り出す
create or replace function test.dry_token(p_key text, p_actor text, p_space text, p_obj text, p_id text) returns text language sql as $$
  select test.as('service_role', null, format(
    'select public.crm_dry_run_delete(%L::uuid, %L::uuid, %L::uuid, %L, %L::uuid)->>''confirm_token''',
    p_key, p_actor, p_space, p_obj, p_id))
$$;

-- 削除の実行。返り値は 'ok:<件数>' か error 名（SQLSTATE のときは error:<SQLSTATE>）。space は S1 を渡す
create or replace function test.conf(p_key text, p_actor text, p_tok text, p_obj text, p_headers text default null) returns text language sql as $$
  select test.as('service_role', null, format(
    'select coalesce(r->>''error'', ''ok:'' || (r->>''deleted_count'')) from (select public.crm_confirm_delete(%L::uuid, %L::uuid, %L, %L::uuid, %L) as r) q',
    p_key, p_actor, p_tok, 'b1000000-0000-0000-0000-000000000001', p_obj), 'aal1', p_headers)
$$;

-- 削除の実行（消す行の id を指す版）。返り値は conf と同じ
create or replace function test.conf_exp(p_key text, p_actor text, p_tok text, p_obj text, p_expect text) returns text language sql as $$
  select test.as('service_role', null, format(
    'select coalesce(r->>''error'', ''ok:'' || (r->>''deleted_count'')) from (select public.crm_confirm_delete(%L::uuid, %L::uuid, %L, %L::uuid, %L, %L::uuid) as r) q',
    p_key, p_actor, p_tok, 'b1000000-0000-0000-0000-000000000001', p_obj, p_expect))
$$;

-- 削除の実行（space と種類を自由に渡す版）
create or replace function test.conf_sp(p_key text, p_actor text, p_tok text, p_space text, p_obj text) returns text language sql as $$
  select test.as('service_role', null, format(
    'select coalesce(r->>''error'', ''ok:'' || (r->>''deleted_count'')) from (select public.crm_confirm_delete(%L::uuid, %L::uuid, %L, %L::uuid, %L) as r) q',
    p_key, p_actor, p_tok, p_space, p_obj))
$$;

create or replace function test.manage(p_actor text, p_space text, p_org text) returns text language sql as $$
  select test.pg(format('select public._actor_can_manage_crm(%L::uuid, %L::uuid, %L::uuid)::text', p_actor, p_space, p_org))
$$;

create or replace function test.last(p_table text, p_id text) returns public.change_log language sql as $$
  select * from public.change_log where table_name = p_table and row_pk ->> 'id' = p_id order by id desc limit 1
$$;

-- -----------------------------------------------------------------------------
-- 1) 準備
--   S1 を使い始める（sadm が呼ぶ。状況・フェーズの初期値が入る）。チェック:
--     sadm = 編集（space admin・社内）／ sed = 編集（space editor）／ own = 編集（組織 owner）
--     wr = 編集（space viewer）／ s2adm = 編集（S2 の admin。S1 では役割なし）／ ro = 見るだけ ／ mem = チェックなし
-- -----------------------------------------------------------------------------
select test.check('setup_enable_s1', test.as('authenticated', :'sadm', 'select public.rpc_crm_enable_space(''b1000000-0000-0000-0000-000000000001'')::text'), '');
select test.check('setup_access', test.pg(format(
  'insert into public.crm_space_access (space_id, org_id, user_id, can_write) values (%L,%L,%L,true),(%L,%L,%L,true),(%L,%L,%L,true),(%L,%L,%L,true),(%L,%L,%L,false) on conflict do nothing',
  :'S1', :'O1', :'sed', :'S1', :'O1', :'own', :'S1', :'O1', :'wr', :'S1', :'O1', :'s2adm', :'S1', :'O1', :'ro')), 'rows:5');

select test.check('setup_k_sadm', test.mkkey(:'K_SADM', :'sadm'), 'rows:1');
select test.check('setup_k_sed',  test.mkkey(:'K_SED',  :'sed'),  'rows:1');
select test.check('setup_k_wr',   test.mkkey(:'K_WR',   :'wr'),   'rows:1');
select test.check('setup_k_ro',   test.mkkey(:'K_RO',   :'ro'),   'rows:1');
select test.check('setup_k_own',  test.mkkey(:'K_OWN',  :'own'),  'rows:1');
select test.check('setup_k_mem',  test.mkkey(:'K_MEM',  :'mem'),  'rows:1');
select test.check('setup_k_s2',   test.mkkey(:'K_S2',   :'s2adm'), 'rows:1');
select test.check('setup_k_q1',   test.mkkey(:'K_Q1',   :'wr'),   'rows:1');
select test.check('setup_k_q2',   test.mkkey(:'K_Q2',   :'wr'),   'rows:1');
select test.check('setup_k_q3',   test.mkkey(:'K_Q3',   :'wr'),   'rows:1');
select test.check('setup_k_q4',   test.mkkey(:'K_Q4',   :'wr'),   'rows:1');

select test.check('setup_accounts', test.pg(format(
  'insert into public.crm_accounts (id, space_id, org_id, name) values (%L,%L,%L,%L),(%L,%L,%L,%L),(%L,%L,%L,%L),(%L,%L,%L,%L),(%L,%L,%L,%L)',
  :'A1', :'S1', :'O1', '商談を持つ取引先', :'A2', :'S1', :'O1', '消す取引先', :'A3', :'S2', :'O1', '別 space の取引先',
  :'A5', :'S1', :'O1', '予告だけの取引先', :'A6', :'S1', :'O1', 'もう 1 社')), 'rows:5');
select test.check('setup_contacts', test.pg(format(
  'insert into public.crm_contacts (id, space_id, org_id, account_id, last_name) values (%L,%L,%L,%L,%L),(%L,%L,%L,%L,%L),(%L,%L,%L,%L,%L),(%L,%L,%L,%L,%L)',
  :'C1', :'S1', :'O1', :'A5', '消す責任者', :'C2', :'S1', :'O1', :'A5', '別の道具では消えない責任者',
  :'C3', :'S1', :'O1', :'A5', '期限切れの責任者', :'C4', :'S1', :'O1', :'A5', '権限が外れる責任者')), 'rows:4');
select test.check('setup_opportunities', test.pg(format(
  'insert into public.crm_opportunities (id, space_id, org_id, account_id, name, stage_name, close_date) values (%L,%L,%L,%L,%L,%L,%L),(%L,%L,%L,%L,%L,%L,%L)',
  :'P1', :'S1', :'O1', :'A1', '基幹刷新', '見積提出', '2026-12-20', :'P2', :'S1', :'O1', :'A5', '保守契約', '見積提出', '2026-12-20')), 'rows:2');
select test.check('setup_leads', test.pg(format(
  'insert into public.crm_leads (id, space_id, org_id, last_name, company) values (%L,%L,%L,%L,%L),(%L,%L,%L,%L,%L)',
  :'L1', :'S1', :'O1', '山田', 'リード商事', :'L2', :'S1', :'O1', '鈴木', 'もう 1 社')), 'rows:2');
select test.check('setup_tasks', test.pg(format(
  'insert into public.crm_activities (id, space_id, org_id, sobject, subject, status, what_account_id) values (%L,%L,%L,''Task'',%L,''未着手'',%L),(%L,%L,%L,''Task'',%L,''未着手'',%L)',
  :'T1', :'S1', :'O1', '消す活動', :'A5', :'T2', :'S1', :'O1', '残す活動', :'A5')), 'rows:2');

-- -----------------------------------------------------------------------------
-- 2) 書き込み回数の上限（直近 60 秒・鍵ごと・既定 60 回）
-- -----------------------------------------------------------------------------
select test.check('q_1st',  test.quota(:'K_Q1', 3), 'true/1/3');
select test.check('q_2nd',  test.quota(:'K_Q1', 3), 'true/2/3');
select test.check('q_3rd',  test.quota(:'K_Q1', 3), 'true/3/3');
select test.check('q_4th_denied', test.quota(:'K_Q1', 3), 'false/3/3');
select test.check('q_denied_does_not_add_row', test.hits(:'K_Q1'), '3');
select test.check('q_retry_after_in_range', test.as('service_role', null, format(
  'select ((public.crm_consume_write_quota(%L::uuid, 3)->>''retry_after_seconds'')::int between 1 and 60)::text', :'K_Q1')), 'true');
select test.check('q_other_key_independent', test.quota(:'K_Q2', 3), 'true/1/3');
-- 60 秒より前の数えは数えない（窓がずれる）。古い 3 回 + 今の 0 回 → 1 回目から通る
select test.check('q_old_hits_setup', test.pg(format(
  'insert into public.mcp_crm_write_hits (key_id, hit_at) select %L::uuid, clock_timestamp() - interval ''61 seconds'' - (g || '' seconds'')::interval from generate_series(1, 3) g', :'K_Q3')), 'rows:3');
select test.check('q_old_hits_not_counted', test.quota(:'K_Q3', 3), 'true/1/3');
select test.check('q_old_hits_deleted', test.hits(:'K_Q3'), '1');
-- 既定は 60 回
select test.check('q_default_setup', test.pg(format(
  'insert into public.mcp_crm_write_hits (key_id, hit_at) select %L::uuid, clock_timestamp() from generate_series(1, 59)', :'K_Q4')), 'rows:59');
select test.check('q_default_60th_ok', test.quota(:'K_Q4'), 'true/60/60');
select test.check('q_default_61st_denied', test.quota(:'K_Q4'), 'false/60/60');
-- 引数の検査
select test.check('q_limit_zero', test.quota(:'K_Q2', 0), 'error:22023');
select test.check('q_key_null', test.as('service_role', null, 'select public.crm_consume_write_quota(null::uuid, 3)::text'), 'error:22023');
-- 鍵を消すと数えも消える（外部キーの cascade）
select test.check('q_key_delete_cascades', test.pg(format('delete from public.api_keys where id = %L::uuid', :'K_Q2')), 'rows:1');
select test.check('q_key_delete_cascades_after', test.hits(:'K_Q2'), '0');

-- -----------------------------------------------------------------------------
-- 3) _actor_can_manage_crm（app_can_manage_crm と同じ判定を p_actor で）
-- -----------------------------------------------------------------------------
select test.check('mg_org_owner',        test.manage(:'own',   :'S1', :'O1'), 'true');
select test.check('mg_space_admin',      test.manage(:'sadm',  :'S1', :'O1'), 'true');
select test.check('mg_space_admin2',     test.manage(:'madm',  :'S1', :'O1'), 'true');
select test.check('mg_space_editor',     test.manage(:'sed',   :'S1', :'O1'), 'false');
select test.check('mg_space_viewer',     test.manage(:'svw',   :'S1', :'O1'), 'false');
select test.check('mg_other_space_admin', test.manage(:'s2adm', :'S1', :'O1'), 'false');
select test.check('mg_no_role_member',   test.manage(:'mem',   :'S2', :'O1'), 'false');
select test.check('mg_client',           test.manage(:'cl',    :'S1', :'O1'), 'false');
select test.check('mg_other_org_owner',  test.manage(:'o2',    :'S1', :'O1'), 'false');
select test.check('mg_actor_null',       test.pg(format('select public._actor_can_manage_crm(null, %L::uuid, %L::uuid)::text', :'S1', :'O1')), 'false');
select test.check('mg_space_org_mismatch', test.manage(:'own', :'S3', :'O1'), 'false');
-- 画面用の app_can_manage_crm と同じ答えになる（社内の人ぜんいんで突き合わせる）
select test.check('mg_same_as_app_can_manage', (
  select string_agg(u.id::text, ',' order by u.id) from auth.users u
   where u.id in (:'own', :'sadm', :'madm', :'sed', :'svw', :'s2adm', :'mem', :'wr', :'ro')
     and test.pg(format('select public._actor_can_manage_crm(%L::uuid, %L::uuid, %L::uuid)::text', u.id, :'S1', :'O1'))
         is distinct from test.as('authenticated', u.id::text, format('select public.app_can_manage_crm(%L::uuid, %L::uuid)::text', :'S1', :'O1'))), null);
select test.check('mg_not_callable_by_service_role', test.as('service_role', null, format('select public._actor_can_manage_crm(%L::uuid, %L::uuid, %L::uuid)::text', :'sadm', :'S1', :'O1')), 'error:42501');
select test.check('mg_not_callable_by_authenticated', test.as('authenticated', :'sadm', format('select public._actor_can_manage_crm(%L::uuid, %L::uuid, %L::uuid)::text', :'sadm', :'S1', :'O1')), 'error:42501');

-- -----------------------------------------------------------------------------
-- 4) 削除の予告（判定は対象の有無より先）
-- -----------------------------------------------------------------------------
select test.check('dry_sadm_account_ok',        test.dry(:'K_SADM', :'sadm', :'S1', 'Account', :'A5'), 'ok');
select test.check('dry_own_account_ok',         test.dry(:'K_OWN',  :'own',  :'S1', 'Account', :'A5'), 'ok');
select test.check('dry_sed_account_needs_manage', test.dry(:'K_SED', :'sed', :'S1', 'Account', :'A5'), 'manage_required');
select test.check('dry_sed_opportunity_needs_manage', test.dry(:'K_SED', :'sed', :'S1', 'Opportunity', :'P2'), 'manage_required');
select test.check('dry_sed_lead_needs_manage',  test.dry(:'K_SED', :'sed', :'S1', 'Lead', :'L1'), 'manage_required');
select test.check('dry_sed_contact_ok',         test.dry(:'K_SED', :'sed', :'S1', 'Contact', :'C2'), 'ok');
select test.check('dry_sed_task_ok',            test.dry(:'K_SED', :'sed', :'S1', 'Task', :'T2'), 'ok');
select test.check('dry_sadm_lead_ok',           test.dry(:'K_SADM', :'sadm', :'S1', 'Lead', :'L1'), 'ok');
select test.check('dry_sadm_opportunity_ok',    test.dry(:'K_SADM', :'sadm', :'S1', 'Opportunity', :'P2'), 'ok');
select test.check('dry_other_space_admin_needs_manage', test.dry(:'K_S2', :'s2adm', :'S1', 'Account', :'A5'), 'manage_required');
select test.check('dry_readonly_forbidden',     test.dry(:'K_RO', :'ro', :'S1', 'Contact', :'C2'), 'forbidden');
select test.check('dry_no_check_forbidden',     test.dry(:'K_MEM', :'mem', :'S1', 'Contact', :'C2'), 'forbidden');
select test.check('dry_forbidden_before_not_found', test.dry(:'K_RO', :'ro', :'S1', 'Contact', :'NONE'), 'forbidden');
select test.check('dry_not_found',              test.dry(:'K_SADM', :'sadm', :'S1', 'Account', :'NONE'), 'not_found');
select test.check('dry_wrong_object_not_found', test.dry(:'K_SADM', :'sadm', :'S1', 'Account', :'C2'), 'not_found');
select test.check('dry_other_space_row_not_found', test.dry(:'K_SADM', :'sadm', :'S1', 'Account', :'A3'), 'not_found');
select test.check('dry_unknown_space_not_found', test.dry(:'K_SADM', :'sadm', 'b1000000-0000-0000-0000-0000000000ff', 'Account', :'A5'), 'not_found');
select test.check('dry_unsupported_object',     test.dry(:'K_SADM', :'sadm', :'S1', 'Event', :'A5'), 'error:22023');
select test.check('dry_null_id',                test.as('service_role', null, format(
  'select public.crm_dry_run_delete(%L::uuid, %L::uuid, %L::uuid, ''Account'', null)::text', :'K_SADM', :'sadm', :'S1')), 'error:22023');
select test.check('dry_not_callable_by_authenticated', test.as('authenticated', :'sadm', format(
  'select public.crm_dry_run_delete(%L::uuid, %L::uuid, %L::uuid, ''Account'', %L::uuid)::text', :'K_SADM', :'sadm', :'S1', :'A5')), 'error:42501');
-- 予告は何も消さない・トークンは 5 分・1 件だけ
select test.check('dry_deletes_nothing', test.pg(format('select count(*)::text from public.crm_accounts where id = %L::uuid', :'A5')), '1');
select test.check('dry_token_shape', test.pg(format(
  'select count(*)::text from public.mcp_confirm_tokens where key_id = %L::uuid and action = ''crm_delete'' and resource_type = ''crm_account'' and cardinality(resource_ids) = 1 and affected_count = 1 and used_at is null and expires_at <= now() + interval ''5 minutes 1 second''', :'K_SADM')), '1');
select test.check('dry_label', test.as('service_role', null, format(
  'select public.crm_dry_run_delete(%L::uuid, %L::uuid, %L::uuid, ''Account'', %L::uuid)->>''label''', :'K_SADM', :'sadm', :'S1', :'A5')), '予告だけの取引先');

-- -----------------------------------------------------------------------------
-- 5) 削除の実行
-- -----------------------------------------------------------------------------
-- (a) 取引先 A2: 予告 → 実行（見出しつき）
select test.dry_token(:'K_SADM', :'sadm', :'S1', 'Account', :'A2') as tok_a2 \gset
select test.check('cf_wrong_key_invalid', test.conf(:'K_OWN', :'own', :'tok_a2', 'Account'), 'invalid_token');
select test.check('cf_garbage_invalid',   test.conf(:'K_SADM', :'sadm', 'not-a-token', 'Account'), 'invalid_token');
select test.check('cf_account_deleted', test.conf(:'K_SADM', :'sadm', :'tok_a2', 'Account', test.hdr(:'sadm', :'K_SADM', 'cli')), 'ok:1');
select test.check('cf_account_gone', test.pg(format('select count(*)::text from public.crm_accounts where id = %L::uuid', :'A2')), '0');
select test.check('cf_token_reuse_invalid', test.conf(:'K_SADM', :'sadm', :'tok_a2', 'Account'), 'invalid_token');
select test.check('cf_change_log_channel_actor', (
  select c.op || '/' || c.channel || '/' || c.actor_kind || '/' || c.actor_user_id::text || '/' || c.api_key_id::text
    from test.last('crm_accounts', :'A2') c),
  'D/cli/api_key/' || :'sadm' || '/' || :'K_SADM');

-- (b) 責任者 C1: 編集のチェックだけの人が消せる。経路は mcp
select test.dry_token(:'K_SED', :'sed', :'S1', 'Contact', :'C1') as tok_c1 \gset
select test.check('cf_contact_deleted', test.conf(:'K_SED', :'sed', :'tok_c1', 'Contact', test.hdr(:'sed', :'K_SED', 'mcp')), 'ok:1');
select test.check('cf_contact_change_log', (
  select c.op || '/' || c.channel || '/' || c.actor_user_id::text from test.last('crm_contacts', :'C1') c), 'D/mcp/' || :'sed');

-- (c) 活動 T1（Task）
select test.dry_token(:'K_SED', :'sed', :'S1', 'Task', :'T1') as tok_t1 \gset
select test.check('cf_task_deleted', test.conf(:'K_SED', :'sed', :'tok_t1', 'Task'), 'ok:1');
select test.check('cf_task_other_remains', test.pg(format('select count(*)::text from public.crm_activities where id = %L::uuid', :'T2')), '1');

-- (d) 期限切れ
select test.dry_token(:'K_SED', :'sed', :'S1', 'Contact', :'C3') as tok_c3 \gset
select test.check('cf_expire_setup', test.pg(format(
  'update public.mcp_confirm_tokens set expires_at = now() - interval ''1 second'' where key_id = %L::uuid and resource_ids = array[%L::uuid]', :'K_SED', :'C3')), 'rows:1');
select test.check('cf_expired_invalid', test.conf(:'K_SED', :'sed', :'tok_c3', 'Contact'), 'invalid_token');
select test.check('cf_expired_remains', test.pg(format('select count(*)::text from public.crm_contacts where id = %L::uuid', :'C3')), '1');

-- (e) タスク用の確認は CRM のトークンを消せない・CRM の確認はタスク用のトークンを受けない
select test.dry_token(:'K_SED', :'sed', :'S1', 'Contact', :'C2') as tok_c2 \gset
select test.check('cf_task_confirm_cannot_delete_crm', test.as('service_role', null, format(
  'select (public.mcp_confirm_delete(%L::uuid, %L)->>''deleted_count'')', :'K_SED', :'tok_c2')), '0');
select test.check('cf_task_confirm_crm_remains', test.pg(format('select count(*)::text from public.crm_contacts where id = %L::uuid', :'C2')), '1');
select test.check('cf_task_token_setup', test.pg(format(
  'insert into public.mcp_confirm_tokens (key_id, space_id, action, resource_type, resource_ids, affected_count, token_hash) values (%L::uuid, %L::uuid, ''delete'', ''crm_contact'', array[%L::uuid], 1, encode(digest(''task-token'', ''sha256''), ''hex''))',
  :'K_SED', :'S1', :'C2')), 'rows:1');
select test.check('cf_task_token_invalid', test.conf(:'K_SED', :'sed', 'task-token', 'Contact'), 'invalid_token');

-- (e2) 指した id が予告した行と違えば消さない。トークンも使わない（取り違えの防止）
select test.dry_token(:'K_SED', :'sed', :'S1', 'Contact', :'C2') as tok_c2b \gset
select test.check('cf_expect_mismatch', test.conf_exp(:'K_SED', :'sed', :'tok_c2b', 'Contact', :'C3'), 'target_mismatch');
select test.check('cf_expect_mismatch_remains', test.pg(format('select count(*)::text from public.crm_contacts where id = %L::uuid', :'C2')), '1');
select test.check('cf_expect_mismatch_token_unused', test.pg(format(
  'select count(*)::text from public.mcp_confirm_tokens where token_hash = encode(digest(%L, ''sha256''), ''hex'') and used_at is null', :'tok_c2b')), '1');

-- (f) 予告から実行までの間に権限が外れたら消せない
select test.dry_token(:'K_SED', :'sed', :'S1', 'Contact', :'C4') as tok_c4 \gset
select test.check('cf_revoke_setup', test.pg(format('delete from public.crm_space_access where user_id = %L::uuid and space_id = %L::uuid', :'sed', :'S1')), 'rows:1');
select test.check('cf_revoked_forbidden', test.conf(:'K_SED', :'sed', :'tok_c4', 'Contact'), 'forbidden');
select test.check('cf_revoked_remains', test.pg(format('select count(*)::text from public.crm_contacts where id = %L::uuid', :'C4')), '1');
select test.check('cf_revoke_restore', test.pg(format('insert into public.crm_space_access (space_id, org_id, user_id, can_write) values (%L,%L,%L,true)', :'S1', :'O1', :'sed')), 'rows:1');
select test.check('cf_restored_ok', test.conf_exp(:'K_SED', :'sed', :'tok_c4', 'Contact', :'C4'), 'ok:1');

-- (g) 取引先・商談・リードは、予告のあとに space の admin を外されたら消せない（manage が外れる）
select test.dry_token(:'K_SADM', :'sadm', :'S1', 'Opportunity', :'P2') as tok_p2 \gset
select test.check('cf_demote_setup', test.pg(format('update public.space_memberships set role = ''editor'' where space_id = %L::uuid and user_id = %L::uuid', :'S1', :'sadm')), 'rows:1');
select test.check('cf_demoted_manage_required', test.conf(:'K_SADM', :'sadm', :'tok_p2', 'Opportunity'), 'manage_required');
select test.check('cf_demoted_remains', test.pg(format('select count(*)::text from public.crm_opportunities where id = %L::uuid', :'P2')), '1');
select test.check('cf_demote_restore', test.pg(format('update public.space_memberships set role = ''admin'' where space_id = %L::uuid and user_id = %L::uuid', :'S1', :'sadm')), 'rows:1');
select test.check('cf_promoted_ok', test.conf(:'K_SADM', :'sadm', :'tok_p2', 'Opportunity'), 'ok:1');

-- (h) 商談を持つ取引先は外部キーで消せない（23503・トークンは使い切らない）
select test.dry_token(:'K_SADM', :'sadm', :'S1', 'Account', :'A1') as tok_a1 \gset
select test.check('cf_fk_blocked', test.conf(:'K_SADM', :'sadm', :'tok_a1', 'Account'), 'error:23503');
select test.check('cf_fk_account_remains', test.pg(format('select count(*)::text from public.crm_accounts where id = %L::uuid', :'A1')), '1');
select test.check('cf_fk_token_unused', test.pg(format(
  'select count(*)::text from public.mcp_confirm_tokens where key_id = %L::uuid and resource_ids = array[%L::uuid] and used_at is null', :'K_SADM', :'A1')), '1');

-- (i) リード L1
select test.dry_token(:'K_SADM', :'sadm', :'S1', 'Lead', :'L1') as tok_l1 \gset
select test.check('cf_lead_deleted', test.conf(:'K_SADM', :'sadm', :'tok_l1', 'Lead'), 'ok:1');
select test.check('cf_lead_other_remains', test.pg(format('select count(*)::text from public.crm_leads where id = %L::uuid', :'L2')), '1');

-- (j) 確認は、予告した space と種類を一緒に言わなければ消さない（範囲の外の space で確定できない）。トークンも使わない
select test.dry_token(:'K_SED', :'sed', :'S1', 'Contact', :'C2') as tok_c2c \gset
select test.check('cf_space_mismatch', test.conf_sp(:'K_SED', :'sed', :'tok_c2c', :'S2', 'Contact'), 'target_mismatch');
select test.check('cf_object_mismatch', test.conf_sp(:'K_SED', :'sed', :'tok_c2c', :'S1', 'Account'), 'target_mismatch');
select test.check('cf_object_task_mismatch', test.conf_sp(:'K_SED', :'sed', :'tok_c2c', :'S1', 'Task'), 'target_mismatch');
select test.check('cf_unknown_space_mismatch', test.conf_sp(:'K_SED', :'sed', :'tok_c2c', 'b1000000-0000-0000-0000-0000000000ff', 'Contact'), 'target_mismatch');
select test.check('cf_mismatch_remains', test.pg(format('select count(*)::text from public.crm_contacts where id = %L::uuid', :'C2')), '1');
select test.check('cf_mismatch_token_unused', test.pg(format(
  'select count(*)::text from public.mcp_confirm_tokens where token_hash = encode(digest(%L, ''sha256''), ''hex'') and used_at is null', :'tok_c2c')), '1');
select test.check('cf_space_null_invalid_arg', test.as('service_role', null, format(
  'select public.crm_confirm_delete(%L::uuid, %L::uuid, %L, null, ''Contact'')::text', :'K_SED', :'sed', :'tok_c2c')), 'error:22023');
select test.check('cf_object_null_invalid_arg', test.as('service_role', null, format(
  'select public.crm_confirm_delete(%L::uuid, %L::uuid, %L, %L::uuid, null)::text', :'K_SED', :'sed', :'tok_c2c', :'S1')), 'error:22023');
select test.check('cf_matching_space_object_ok', test.conf_sp(:'K_SED', :'sed', :'tok_c2c', :'S1', 'Contact'), 'ok:1');

-- (k) 独自の項目の足し合わせ（crm_merge_custom_fields）: DB の中で 1 回の更新。読んでから書く隙間が無い
select test.check('mf_setup', test.pg(format(
  'update public.crm_accounts set custom_fields = %L::jsonb where id = %L::uuid', '{"a":1,"b":2}', :'A6')), 'rows:1');
select test.check('mf_set_and_remove', test.as('service_role', null, format(
  'select (public.crm_merge_custom_fields(%L::uuid, ''Account'', %L::uuid, %L::jsonb, array[''b''])->''custom_fields'')::text', :'S1', :'A6', '{"c":3}')), '{"a": 1, "c": 3}');
select test.check('mf_second_keeps_first', test.as('service_role', null, format(
  'select (public.crm_merge_custom_fields(%L::uuid, ''Account'', %L::uuid, %L::jsonb, array[]::text[])->''custom_fields'')::text', :'S1', :'A6', '{"d":4}')), '{"a": 1, "c": 3, "d": 4}');
select test.check('mf_overwrite', test.as('service_role', null, format(
  'select (public.crm_merge_custom_fields(%L::uuid, ''Account'', %L::uuid, %L::jsonb, null)->''custom_fields'')::text', :'S1', :'A6', '{"a":9}')), '{"a": 9, "c": 3, "d": 4}');
select test.check('mf_remove_only', test.as('service_role', null, format(
  'select (public.crm_merge_custom_fields(%L::uuid, ''Account'', %L::uuid, null, array[''a'',''zz''])->''custom_fields'')::text', :'S1', :'A6')), '{"c": 3, "d": 4}');
select test.check('mf_returns_row', test.as('service_role', null, format(
  'select public.crm_merge_custom_fields(%L::uuid, ''Account'', %L::uuid, %L::jsonb, null)->>''name''', :'S1', :'A6', '{"e":5}')), 'もう 1 社');
select test.check('mf_other_space_null', test.as('service_role', null, format(
  'select public.crm_merge_custom_fields(%L::uuid, ''Account'', %L::uuid, %L::jsonb, null)::text', :'S2', :'A6', '{"x":1}')), 'NULL');
select test.check('mf_other_space_unchanged', test.pg(format('select custom_fields::text from public.crm_accounts where id = %L::uuid', :'A6')), '{"c": 3, "d": 4, "e": 5}');
select test.check('mf_wrong_object_null', test.as('service_role', null, format(
  'select public.crm_merge_custom_fields(%L::uuid, ''Contact'', %L::uuid, %L::jsonb, null)::text', :'S1', :'A6', '{"x":1}')), 'NULL');
select test.check('mf_unsupported_object', test.as('service_role', null, format(
  'select public.crm_merge_custom_fields(%L::uuid, ''Event'', %L::uuid, %L::jsonb, null)::text', :'S1', :'A6', '{"x":1}')), 'error:22023');
select test.check('mf_task_ok', test.as('service_role', null, format(
  'select (public.crm_merge_custom_fields(%L::uuid, ''Task'', %L::uuid, %L::jsonb, null)->''custom_fields'')::text', :'S1', :'T2', '{"t":1}')), '{"t": 1}');
select test.check('mf_task_wrong_object_null', test.as('service_role', null, format(
  'select public.crm_merge_custom_fields(%L::uuid, ''Task'', %L::uuid, %L::jsonb, null)::text', :'S1', :'A6', '{"x":1}')), 'NULL');
select test.check('mf_headers_update_ok', test.as('service_role', null, format(
  'select (public.crm_merge_custom_fields(%L::uuid, ''Account'', %L::uuid, %L::jsonb, null)->''custom_fields'')::text', :'S1', :'A6', '{"f":6}'), 'aal1', test.hdr(:'sadm', :'K_SADM', 'cli')), '{"c": 3, "d": 4, "e": 5, "f": 6}');
select test.check('mf_change_log_channel_actor', (
  select c.op || '/' || c.channel || '/' || c.actor_user_id::text from test.last('crm_accounts', :'A6') c), 'U/cli/' || :'sadm');
select test.check('mf_updated_by', test.pg(format('select updated_by::text from public.crm_accounts where id = %L::uuid', :'A6')), :'sadm');
-- 取引開始済みのリードには書かない
select test.check('mf_lead_convert_setup', test.as('service_role', null, format(
  'select (public.rpc_crm_lead_convert_as(%L::uuid, %L::uuid, null, null, false, null, null)->>''account_created'')', :'sadm', :'L2')), 'true');
select test.check('mf_converted_lead_null', test.as('service_role', null, format(
  'select public.crm_merge_custom_fields(%L::uuid, ''Lead'', %L::uuid, %L::jsonb, null)::text', :'S1', :'L2', '{"x":1}')), 'NULL');
select test.check('mf_not_callable_by_authenticated', test.as('authenticated', :'sadm', format(
  'select public.crm_merge_custom_fields(%L::uuid, ''Account'', %L::uuid, %L::jsonb, null)::text', :'S1', :'A6', '{"x":1}')), 'error:42501');

-- (l) 担当者にできる人（crm_owner_eligible）: その space の営業データを使う設定があり、今も社内
select test.check('ow_editor_ok',  test.as('service_role', null, format('select public.crm_owner_eligible(%L::uuid, %L::uuid)::text', :'S1', :'sed')), 'true');
select test.check('ow_viewer_ok',  test.as('service_role', null, format('select public.crm_owner_eligible(%L::uuid, %L::uuid)::text', :'S1', :'wr')), 'true');
select test.check('ow_readonly_check_ok', test.as('service_role', null, format('select public.crm_owner_eligible(%L::uuid, %L::uuid)::text', :'S1', :'ro')), 'true');
select test.check('ow_no_check_ng', test.as('service_role', null, format('select public.crm_owner_eligible(%L::uuid, %L::uuid)::text', :'S1', :'mem')), 'false');
select test.check('ow_client_no_check_ng', test.as('service_role', null, format('select public.crm_owner_eligible(%L::uuid, %L::uuid)::text', :'S1', :'cl')), 'false');
select test.check('ow_null_user', test.as('service_role', null, format('select public.crm_owner_eligible(%L::uuid, null)::text', :'S1')), 'false');
select test.check('ow_unknown_space', test.as('service_role', null, format('select public.crm_owner_eligible(%L::uuid, %L::uuid)::text', 'b1000000-0000-0000-0000-0000000000ff', :'sed')), 'false');
-- チェックの行が残っていても、いま社内でなければ（space の役割が vendor になっていれば）担当者にできない
--   （不変条件に反する食い違いなので、トリガーを止めて作る。PR1 の rc3 と同じ）
set session_replication_role = replica;
update public.space_memberships set role = 'vendor' where space_id = :'S1' and user_id = :'wr';
set session_replication_role = origin;
select test.check('ow_stale_row_still_there', test.pg(format('select count(*)::text from public.crm_space_access where space_id = %L::uuid and user_id = %L::uuid', :'S1', :'wr')), '1');
select test.check('ow_vendor_role_ng', test.as('service_role', null, format('select public.crm_owner_eligible(%L::uuid, %L::uuid)::text', :'S1', :'wr')), 'false');
set session_replication_role = replica;
update public.space_memberships set role = 'viewer' where space_id = :'S1' and user_id = :'wr';
set session_replication_role = origin;
select test.check('ow_viewer_again_ok', test.as('service_role', null, format('select public.crm_owner_eligible(%L::uuid, %L::uuid)::text', :'S1', :'wr')), 'true');
select test.check('ow_not_callable_by_authenticated', test.as('authenticated', :'sadm', format('select public.crm_owner_eligible(%L::uuid, %L::uuid)::text', :'S1', :'sed')), 'error:42501');

-- (m) SF の Id は 15 文字と 18 文字が同じ行を指す（同じ space の中だけ。取り込みと書く道具で同じ）
select test.check('sf_import_15_inserts', test.as('authenticated', :'sadm', format(
  'select (r->>''inserted'') || ''/'' || (r->>''updated'') || ''/'' || (r->>''committed'') from (select public.rpc_crm_import(%L::uuid, ''Account'', %L::jsonb, null, true) as r) q',
  :'S1', '[{"name":"15文字で取り込む","sf_id":"001A000000AbCdE"}]')), '1/0/true');
select test.check('sf_import_18_matches_15', test.as('authenticated', :'sadm', format(
  'select (r->>''inserted'') || ''/'' || (r->>''updated'') || ''/'' || (r->>''committed'') from (select public.rpc_crm_import(%L::uuid, ''Account'', %L::jsonb, null, true) as r) q',
  :'S1', '[{"name":"18文字で取り込み直す","sf_id":"001A000000AbCdEAAA"}]')), '0/1/true');
select test.check('sf_import_not_duplicated', test.pg(format(
  'select count(*)::text from public.crm_accounts where space_id = %L::uuid and left(sf_id, 15) = ''001A000000AbCdE''', :'S1')), '1');
select test.check('sf_import_row_updated', test.pg(format(
  'select name from public.crm_accounts where space_id = %L::uuid and left(sf_id, 15) = ''001A000000AbCdE''', :'S1')), '18文字で取り込み直す');
select test.check('sf_import_18_then_15', test.as('authenticated', :'sadm', format(
  'select (r->>''inserted'') || ''/'' || (r->>''updated'') from (select public.rpc_crm_import(%L::uuid, ''Account'', %L::jsonb, null, true) as r) q',
  :'S1', '[{"name":"18で入れる","sf_id":"001A000000XyZwVAAA"},{"name":"15で直す","sf_id":"001A000000XyZwV"}]')), '1/1');
select test.check('sf_import_18_then_15_one_row', test.pg(format(
  'select count(*)::text from public.crm_accounts where space_id = %L::uuid and left(sf_id, 15) = ''001A000000XyZwV''', :'S1')), '1');
-- 15 / 18 文字でない値は、これまでどおり完全一致だけ（前方一致で混ざらない）
select test.check('sf_import_other_length_exact', test.as('authenticated', :'sadm', format(
  'select (r->>''inserted'') || ''/'' || (r->>''updated'') from (select public.rpc_crm_import(%L::uuid, ''Account'', %L::jsonb, null, true) as r) q',
  :'S1', '[{"name":"短い Id","sf_id":"ABC"},{"name":"長い Id","sf_id":"ABCDEF"},{"name":"短い Id を直す","sf_id":"ABC"}]')), '2/1');
-- 参照（account_ref）も 15 / 18 文字どちらでも引ける
select test.check('sf_import_ref_18_to_15', test.as('authenticated', :'sadm', format(
  'select (r->>''inserted'') || ''/'' || (r->>''committed'') from (select public.rpc_crm_import(%L::uuid, ''Contact'', %L::jsonb, null, true) as r) q',
  :'S1', '[{"last_name":"参照","account_ref":"001A000000AbCdEAAA"}]')), '1/true');
select test.check('sf_import_ref_resolved', test.pg(format(
  'select (c.account_id = a.id)::text from public.crm_contacts c, public.crm_accounts a where c.space_id = %L::uuid and c.last_name = ''参照'' and left(a.sf_id, 15) = ''001A000000AbCdE''', :'S1')), 'true');
select test.check('sf_expr_indexes', test.pg(
  'select count(*)::text from pg_indexes where schemaname = ''public'' and indexname like ''%\_space\_sf\_id15\_idx'''), '5');

-- -----------------------------------------------------------------------------
-- 6) service role の書き込みに経路と本人が残る（TS が PostgREST で直接書くときの前提）
-- -----------------------------------------------------------------------------
select test.check('sw_insert_new_ok', test.as('service_role', null, format(
  'insert into public.crm_accounts (id, space_id, org_id, name, created_by) values (%L, %L, %L, %L, %L)',
  '91100000-0000-0000-0000-0000000000a1', :'S1', :'O1', 'MCP から作る', :'sed'), 'aal1', test.hdr(:'sed', :'K_SED', 'mcp')), 'rows:1');
select test.check('sw_insert_change_log', (
  select c.op || '/' || c.channel || '/' || c.actor_kind || '/' || c.actor_user_id::text || '/' || c.api_key_id::text
    from test.last('crm_accounts', '91100000-0000-0000-0000-0000000000a1') c),
  'I/mcp/api_key/' || :'sed' || '/' || :'K_SED');
select test.check('sw_insert_created_by', test.pg(
  'select created_by::text from public.crm_accounts where id = ''91100000-0000-0000-0000-0000000000a1'''), :'sed');
select test.check('sw_update_ok', test.as('service_role', null,
  'update public.crm_accounts set name = ''MCP で直す'' where id = ''91100000-0000-0000-0000-0000000000a1''', 'aal1', test.hdr(:'sadm', :'K_SADM', 'cli')), 'rows:1');
select test.check('sw_update_updated_by', test.pg(
  'select updated_by::text from public.crm_accounts where id = ''91100000-0000-0000-0000-0000000000a1'''), :'sadm');
select test.check('sw_update_change_log', (
  select c.op || '/' || c.channel || '/' || c.actor_user_id::text
    from test.last('crm_accounts', '91100000-0000-0000-0000-0000000000a1') c),
  'U/cli/' || :'sadm');
-- 見出しが無ければ経路は unattributed（本人の印が残らない書き込みだと分かる）
select test.check('sw_no_headers_update_ok', test.as('service_role', null,
  'update public.crm_accounts set name = ''見出しなし'' where id = ''91100000-0000-0000-0000-0000000000a1'''), 'rows:1');
select test.check('sw_no_headers_unattributed', (
  select c.channel from test.last('crm_accounts', '91100000-0000-0000-0000-0000000000a1') c), 'unattributed');
-- space_id は書き換えられない（別の space へ動かす手が無い）
select test.check('sw_space_move_denied', test.as('service_role', null, format(
  'update public.crm_accounts set space_id = %L where id = ''91100000-0000-0000-0000-0000000000a1''', :'S2'), 'aal1', test.hdr(:'sadm', :'K_SADM', 'cli')), 'error:42501');

-- -----------------------------------------------------------------------------
-- 7) 実行権・表の権限・mcp_authorize が変わらない
-- -----------------------------------------------------------------------------
select test.check('pv_quota_service_role',  test.fn_priv('service_role',   'public.crm_consume_write_quota(uuid,int)'), 'true');
select test.check('pv_quota_authenticated', test.fn_priv('authenticated',  'public.crm_consume_write_quota(uuid,int)'), 'false');
select test.check('pv_quota_anon',          test.fn_priv('anon',           'public.crm_consume_write_quota(uuid,int)'), 'false');
select test.check('pv_quota_public',        test.fn_public('public.crm_consume_write_quota(uuid,int)'), 'false');
select test.check('pv_dry_service_role',    test.fn_priv('service_role',   'public.crm_dry_run_delete(uuid,uuid,uuid,text,uuid)'), 'true');
select test.check('pv_dry_authenticated',   test.fn_priv('authenticated',  'public.crm_dry_run_delete(uuid,uuid,uuid,text,uuid)'), 'false');
select test.check('pv_dry_anon',            test.fn_priv('anon',           'public.crm_dry_run_delete(uuid,uuid,uuid,text,uuid)'), 'false');
select test.check('pv_dry_public',          test.fn_public('public.crm_dry_run_delete(uuid,uuid,uuid,text,uuid)'), 'false');
select test.check('pv_confirm_service_role',  test.fn_priv('service_role',  'public.crm_confirm_delete(uuid,uuid,text,uuid,text,uuid)'), 'true');
select test.check('pv_confirm_authenticated', test.fn_priv('authenticated', 'public.crm_confirm_delete(uuid,uuid,text,uuid,text,uuid)'), 'false');
select test.check('pv_confirm_anon',          test.fn_priv('anon',          'public.crm_confirm_delete(uuid,uuid,text,uuid,text,uuid)'), 'false');
select test.check('pv_confirm_public',        test.fn_public('public.crm_confirm_delete(uuid,uuid,text,uuid,text,uuid)'), 'false');
select test.check('pv_merge_service_role',  test.fn_priv('service_role',  'public.crm_merge_custom_fields(uuid,text,uuid,jsonb,text[])'), 'true');
select test.check('pv_merge_authenticated', test.fn_priv('authenticated', 'public.crm_merge_custom_fields(uuid,text,uuid,jsonb,text[])'), 'false');
select test.check('pv_merge_anon',          test.fn_priv('anon',          'public.crm_merge_custom_fields(uuid,text,uuid,jsonb,text[])'), 'false');
select test.check('pv_merge_public',        test.fn_public('public.crm_merge_custom_fields(uuid,text,uuid,jsonb,text[])'), 'false');
select test.check('pv_owner_service_role',  test.fn_priv('service_role',  'public.crm_owner_eligible(uuid,uuid)'), 'true');
select test.check('pv_owner_authenticated', test.fn_priv('authenticated', 'public.crm_owner_eligible(uuid,uuid)'), 'false');
select test.check('pv_owner_anon',          test.fn_priv('anon',          'public.crm_owner_eligible(uuid,uuid)'), 'false');
select test.check('pv_owner_public',        test.fn_public('public.crm_owner_eligible(uuid,uuid)'), 'false');
select test.check('pv_confirm_old_signature_gone', test.fn_priv('service_role', 'public.crm_confirm_delete(uuid,uuid,text,uuid)'), 'missing');
select test.check('pv_manage_service_role',  test.fn_priv('service_role',  'public._actor_can_manage_crm(uuid,uuid,uuid)'), 'false');
select test.check('pv_manage_authenticated', test.fn_priv('authenticated', 'public._actor_can_manage_crm(uuid,uuid,uuid)'), 'false');
select test.check('pv_manage_public',        test.fn_public('public._actor_can_manage_crm(uuid,uuid,uuid)'), 'false');
select test.check('pv_shape_quota', coalesce((select p.prosecdef::text || ':' || coalesce(p.proconfig::text, '')
  from pg_proc p where p.oid = to_regprocedure('public.crm_consume_write_quota(uuid,int)')), 'missing'), 'true:{search_path=public}');
select test.check('pv_shape_dry', coalesce((select p.prosecdef::text || ':' || coalesce(p.proconfig::text, '')
  from pg_proc p where p.oid = to_regprocedure('public.crm_dry_run_delete(uuid,uuid,uuid,text,uuid)')), 'missing'), 'true:{"search_path=public, extensions"}');
select test.check('pv_shape_confirm', coalesce((select p.prosecdef::text || ':' || coalesce(p.proconfig::text, '')
  from pg_proc p where p.oid = to_regprocedure('public.crm_confirm_delete(uuid,uuid,text,uuid,text,uuid)')), 'missing'), 'true:{"search_path=public, extensions"}');
-- 回数の表は関数だけが触る
select test.check('pv_hits_rls_on', coalesce((select c.relrowsecurity::text from pg_class c where c.oid = to_regclass('public.mcp_crm_write_hits')), 'missing'), 'true');
select test.check('pv_hits_authenticated_denied', test.as('authenticated', :'wr', 'select count(*)::text from public.mcp_crm_write_hits'), 'error:42501');
select test.check('pv_hits_service_role_denied', test.as('service_role', null, 'select count(*)::text from public.mcp_crm_write_hits'), 'error:42501');
select test.check('pv_hits_anon_denied', test.as('anon', null, 'select count(*)::text from public.mcp_crm_write_hits'), 'error:42501');
-- mcp_authorize は変えない（関数本体の md5。crm_mcp_oauth_assert.sql と同じ値）
select test.check('mcp_authorize_md5_unchanged', (
  select md5(p.prosrc) from pg_proc p where p.oid = to_regprocedure('public.mcp_authorize(uuid,uuid,uuid,text,text,uuid)')
), '78b4d4465b0c123e17a433e420f53fea');
select test.check('crm_authorize_still_checks_mark', coalesce((select (p.prosrc ~ 'key_not_crm' and p.prosrc ~ 'space_not_allowed' and p.prosrc ~ 'no_crm_access')::text
  from pg_proc p where p.proname = 'crm_authorize' and p.pronamespace = 'public'::regnamespace), 'missing'), 'true');
-- crm_assert_catalog（crm_ の表の約束）が、新しい表を巻き込まず通る
select test.check('catalog_still_ok', test.pg('select public.crm_assert_catalog()::text'), '');

\echo CRM MCP WRITE CHECKS DONE
