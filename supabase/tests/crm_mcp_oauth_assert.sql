-- =============================================================================
-- CRM PR10b（*_crm_mcp_oauth.sql）の挙動検証
-- 前提: run_crm_mcp_oauth.sh が migrations（RED=1 のときは本 migration を除く）と
--   crm_access_accounts_seed.sql（PR1 と同じ人物・組織・space）を流し終えている。
-- 出力: PASS[label] / FAIL[label]（ハーネスが数える）。
--   本 migration が無いときに途中で止まらないよう、新しい列・関数に触る文はすべて test.as / test.pg を通す
--   （失敗は 'error:<SQLSTATE>' の文字列で返る）。
--
-- 節:
--   1) 引換券の列と検査（resource_kind・allowed_space_ids）
--   2) api_keys の検査（OAuth の CRM 鍵は space の範囲が必須）
--   3) rpc_validate_oauth_token（印と issued_via・古い呼び出しの列・失効・付け替え）
--   4) OAuth の CRM 鍵に対する crm_authorize（選んだ space だけ・チェックを外すと断る・タスク用の鍵は断る）
--   5) 権限・カタログ（実行権・mcp_authorize が変わらない）
--   6) app_list_readable_crm_spaces（同意画面に並べる space を 1 回で返す。N+1 をやめる）
-- =============================================================================
set client_min_messages = notice;

\set O1 'a1000000-0000-0000-0000-000000000001'
\set S1 'b1000000-0000-0000-0000-000000000001'
\set S2 'b1000000-0000-0000-0000-000000000002'
\set S3 'b1000000-0000-0000-0000-000000000003'
\set wr    'c1000000-0000-0000-0000-000000000001'
\set ro    'c1000000-0000-0000-0000-000000000002'
\set K_CRM    '98000000-0000-0000-0000-000000000001'
\set K_TASKS  '98000000-0000-0000-0000-000000000002'
\set K_MANUAL '98000000-0000-0000-0000-000000000003'
\set K_CRM_W  '98000000-0000-0000-0000-000000000004'
\set K_BAD1   '98000000-0000-0000-0000-000000000005'
\set K_BAD2   '98000000-0000-0000-0000-000000000006'
\set K_OK_MANUAL_CRM '98000000-0000-0000-0000-000000000007'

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

-- 役割と利用者を与えて SQL を1つ実行し、元に戻る。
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

-- crm_authorize を service_role で呼んで reason を返す
create or replace function test.auth(p_key text, p_user text, p_space text, p_action text) returns text language sql as $$
  select test.as('service_role', null, format(
    'select public.crm_authorize(%L::uuid, %L::uuid, %L::uuid, %L)->>''reason''', p_key, p_user, p_space, p_action))
$$;

-- rpc_validate_oauth_token を service_role で呼んで、1 行目の列を '|' でつなぐ（0 行なら 'none'）
create or replace function test.validate(p_hash text, p_cols text default 'crm_enabled::text || ''|'' || issued_via') returns text language sql as $$
  select test.as('service_role', null, format(
    'select coalesce((select %s from public.rpc_validate_oauth_token(%L) limit 1), ''none'')', p_cols, p_hash))
$$;

-- -----------------------------------------------------------------------------
-- 0) 準備: 利用者 wr は S1・S2 に編集のチェック。ro は S1 に見るだけのチェック
-- -----------------------------------------------------------------------------
insert into public.crm_space_access (space_id, org_id, user_id, can_write) values
  (:'S1', :'O1', :'wr', true),
  (:'S2', :'O1', :'wr', true),
  (:'S1', :'O1', :'ro', false);

insert into public.oauth_clients (client_id, client_name, redirect_uris)
values ('crm-oauth-test-client', 'テスト AI', array['https://example.invalid/cb']);

-- 鍵を作る（OAuth: key_prefix='oauth'・issued_via='oauth'）。印と space の範囲は引数で与える
create or replace function test.mkkey(
  p_id text, p_user text, p_via text, p_enabled boolean, p_spaces text, p_actions text default '{read}'
) returns text language sql as $$
  select test.pg(format(
    'insert into public.api_keys (id, org_id, space_id, name, key_hash, key_prefix, created_by, user_id, scope, allowed_space_ids, allowed_actions, issued_via, oauth_client_id, crm_enabled, is_active)
     values (%L::uuid, %L::uuid, null, %L, %L, %L, %L::uuid, %L::uuid, ''user'', %s, %L::text[], %L, %s, %L::boolean, true)',
    p_id, 'a1000000-0000-0000-0000-000000000001', 'k-' || p_id, 'unusable-' || p_id,
    case when p_via = 'oauth' then 'oauth' else 'tsk_test' end,
    p_user, p_user,
    case when p_spaces is null then 'null' else format('%L::uuid[]', p_spaces) end,
    p_actions, p_via,
    case when p_via = 'oauth' then '''crm-oauth-test-client''' else 'null' end,
    p_enabled))
$$;

-- 合鍵（access / refresh）を 1 本作る
create or replace function test.mktoken(p_hash text, p_kind text, p_key text) returns text language sql as $$
  select test.pg(format(
    'insert into public.oauth_tokens (token_hash, kind, client_id, user_id, org_id, api_key_id, expires_at)
     values (%L, %L, ''crm-oauth-test-client'', %L::uuid, %L::uuid, %L::uuid, now() + interval ''1 hour'')',
    p_hash, p_kind, 'c1000000-0000-0000-0000-000000000001', 'a1000000-0000-0000-0000-000000000001', p_key))
$$;

-- -----------------------------------------------------------------------------
-- 1) 引換券の列と検査
-- -----------------------------------------------------------------------------
select test.check('code_col_resource_kind', coalesce((select (c.is_nullable || ':' || coalesce(c.column_default, ''))
  from information_schema.columns c where c.table_schema = 'public' and c.table_name = 'oauth_authorization_codes' and c.column_name = 'resource_kind'), 'missing'),
  'NO:''tasks''::text');
select test.check('code_col_allowed_space_ids', coalesce((select (c.is_nullable || ':' || c.udt_name)
  from information_schema.columns c where c.table_schema = 'public' and c.table_name = 'oauth_authorization_codes' and c.column_name = 'allowed_space_ids'), 'missing'),
  'YES:_uuid');

create or replace function test.mkcode(p_hash text, p_kind text, p_spaces text) returns text language sql as $$
  select test.pg(format(
    'insert into public.oauth_authorization_codes (code_hash, client_id, user_id, org_id, redirect_uri, code_challenge, allowed_actions, resource_kind, allowed_space_ids)
     values (%L, ''crm-oauth-test-client'', %L::uuid, %L::uuid, ''https://example.invalid/cb'', ''ch'', array[''read''], %L, %s)',
    p_hash, 'c1000000-0000-0000-0000-000000000001', 'a1000000-0000-0000-0000-000000000001', p_kind,
    case when p_spaces is null then 'null' else format('%L::uuid[]', p_spaces) end))
$$;

-- 列を言わずに入れた従来の引換券は tasks・null になる（古いコードが壊れない）
select test.check('code_legacy_insert_defaults', test.pg(
  'insert into public.oauth_authorization_codes (code_hash, client_id, user_id, org_id, redirect_uri, code_challenge) values (''legacy'', ''crm-oauth-test-client'', ''c1000000-0000-0000-0000-000000000001'', ''a1000000-0000-0000-0000-000000000001'', ''https://example.invalid/cb'', ''ch'')'), 'rows:1');
select test.check('code_legacy_kind', test.pg('select resource_kind || coalesce(allowed_space_ids::text, ''-'') from public.oauth_authorization_codes where code_hash = ''legacy'''), 'tasks-');
select test.check('code_tasks_ok',            test.mkcode('c-tasks', 'tasks', null), 'rows:1');
select test.check('code_crm_ok',              test.mkcode('c-crm', 'crm', '{b1000000-0000-0000-0000-000000000001}'), 'rows:1');
select test.check('code_crm_two_spaces_ok',   test.mkcode('c-crm2', 'crm', '{b1000000-0000-0000-0000-000000000001,b1000000-0000-0000-0000-000000000002}'), 'rows:1');
select test.check('code_crm_no_spaces_denied', test.mkcode('c-crm-null', 'crm', null), 'error:23514');
select test.check('code_crm_empty_spaces_denied', test.mkcode('c-crm-empty', 'crm', '{}'), 'error:23514');
select test.check('code_tasks_with_spaces_denied', test.mkcode('c-tasks-sp', 'tasks', '{b1000000-0000-0000-0000-000000000001}'), 'error:23514');
select test.check('code_unknown_kind_denied', test.mkcode('c-bad', 'wiki', null), 'error:23514');

-- -----------------------------------------------------------------------------
-- 2) api_keys の検査: OAuth で印が真の鍵は space の範囲が必須
-- -----------------------------------------------------------------------------
select test.check('key_oauth_crm_no_spaces_denied',    test.mkkey(:'K_BAD1', :'wr', 'oauth', true, null), 'error:23514');
select test.check('key_oauth_crm_empty_spaces_denied', test.mkkey(:'K_BAD2', :'wr', 'oauth', true, '{}'), 'error:23514');
select test.check('key_oauth_crm_ok',        test.mkkey(:'K_CRM',   :'wr', 'oauth', true, '{b1000000-0000-0000-0000-000000000001}'), 'rows:1');
select test.check('key_oauth_tasks_ok',      test.mkkey(:'K_TASKS', :'wr', 'oauth', false, null), 'rows:1');
-- 画面で発行した鍵（manual）は今までどおり。範囲なしで印を付けられる（両用のまま）
select test.check('key_manual_crm_no_spaces_ok', test.mkkey(:'K_OK_MANUAL_CRM', :'wr', 'manual', true, null), 'rows:1');
select test.check('key_manual_ok',           test.mkkey(:'K_MANUAL', :'wr', 'manual', false, null), 'rows:1');
-- 既存の鍵に後から範囲を外す更新も断る
select test.check('key_oauth_crm_clear_spaces_denied', test.pg(format(
  'update public.api_keys set allowed_space_ids = null where id = %L::uuid', :'K_CRM')), 'error:23514');
-- OAuth の鍵に、画面の口（rpc_api_key_set_crm_enabled）から印は付けられない（PR10a のまま）
select test.check('oauth_tasks_key_cannot_get_mark', test.as('authenticated', :'wr', format(
  'select public.rpc_api_key_set_crm_enabled(%L::uuid, true)::text', :'K_TASKS')), 'error:42501');
select test.check('oauth_tasks_key_mark_stays_false', test.pg(format('select crm_enabled::text from public.api_keys where id = %L::uuid', :'K_TASKS')), 'false');

-- -----------------------------------------------------------------------------
-- 3) rpc_validate_oauth_token
-- -----------------------------------------------------------------------------
select test.check('tok_crm_access',    test.mktoken('hash-crm-access',  'access',  :'K_CRM'), 'rows:1');
select test.check('tok_crm_refresh',   test.mktoken('hash-crm-refresh', 'refresh', :'K_CRM'), 'rows:1');
select test.check('tok_tasks_access',  test.mktoken('hash-tasks-access', 'access', :'K_TASKS'), 'rows:1');

-- 印と issued_via が返る
select test.check('validate_crm_key',   test.validate('hash-crm-access'),   'true|oauth');
select test.check('validate_tasks_key', test.validate('hash-tasks-access'), 'false|oauth');
-- 付け替え用の控えでは引けない（access だけ）
select test.check('validate_refresh_hash_not_accepted', test.validate('hash-crm-refresh'), 'none');
select test.check('validate_unknown_hash', test.validate('no-such-hash'), 'none');
-- 今までの 7 列は同じ名前・同じ並びのまま（古い呼び出しが名前で読んでも壊れない）
select test.check('validate_legacy_columns', test.validate('hash-crm-access',
  'org_id::text || ''|'' || coalesce(space_id::text, ''-'') || ''|'' || key_id::text || ''|'' || user_id::text || ''|'' || scope || ''|'' || allowed_space_ids::text || ''|'' || allowed_actions::text'),
  'a1000000-0000-0000-0000-000000000001|-|98000000-0000-0000-0000-000000000001|c1000000-0000-0000-0000-000000000001|user|{b1000000-0000-0000-0000-000000000001}|{read}');
select test.check('validate_result_shape', coalesce((select pg_get_function_result(p.oid)
  from pg_proc p where p.proname = 'rpc_validate_oauth_token' and p.pronamespace = 'public'::regnamespace), 'missing'),
  'TABLE(org_id uuid, space_id uuid, key_id uuid, user_id uuid, scope text, allowed_space_ids uuid[], allowed_actions text[], crm_enabled boolean, issued_via text)');
select test.check('validate_single_overload', (select count(*)::text from pg_proc p
  where p.proname = 'rpc_validate_oauth_token' and p.pronamespace = 'public'::regnamespace), '1');

-- 付け替え: 同じ鍵（api_key_id）に新しい 1 組を出しても、印と space は変わらない
select test.check('rotate_new_access', test.mktoken('hash-crm-access-2', 'access', :'K_CRM'), 'rows:1');
select test.check('rotate_old_access_revoked', test.pg(
  'update public.oauth_tokens set revoked_at = now(), used_at = now() where token_hash in (''hash-crm-access'', ''hash-crm-refresh'')'), 'rows:2');
select test.check('rotate_old_access_rejected', test.validate('hash-crm-access'), 'none');
select test.check('rotate_new_access_mark_same', test.validate('hash-crm-access-2'), 'true|oauth');
select test.check('rotate_new_access_spaces_same', test.validate('hash-crm-access-2', 'allowed_space_ids::text'), '{b1000000-0000-0000-0000-000000000001}');

-- 接続の解除（revokeConnection と同じ更新）: アクセス用も付け替え用も、鍵も止まる
select test.check('revoke_tokens', test.pg(format(
  'update public.oauth_tokens set revoked_at = now() where api_key_id = %L::uuid and revoked_at is null', :'K_CRM')), 'rows:1');
select test.check('revoke_key', test.pg(format('update public.api_keys set is_active = false where id = %L::uuid', :'K_CRM')), 'rows:1');
select test.check('revoked_access_rejected', test.validate('hash-crm-access-2'), 'none');
select test.check('revoked_refresh_rows_all_marked', test.pg(format(
  'select count(*)::text from public.oauth_tokens where api_key_id = %L::uuid and revoked_at is null', :'K_CRM')), '0');
select test.check('revoked_key_crm_authorize_denied', test.auth(:'K_CRM', :'wr', :'S1', 'read'), 'key_invalid');
-- 鍵だけ止まった場合も合鍵は通らない
select test.check('key_inactive_only', test.pg(format('update public.api_keys set is_active = false where id = %L::uuid', :'K_TASKS')), 'rows:1');
select test.check('key_inactive_access_rejected', test.validate('hash-tasks-access'), 'none');
select test.pg(format('update public.api_keys set is_active = true where id = %L::uuid', :'K_TASKS'));

-- -----------------------------------------------------------------------------
-- 4) OAuth の CRM 鍵と crm_authorize（鍵を作り直して確かめる）
-- -----------------------------------------------------------------------------
select test.check('crm2_key', test.mkkey(:'K_CRM_W', :'wr', 'oauth', true, '{b1000000-0000-0000-0000-000000000001}'), 'rows:1');
select test.check('crm2_read_selected_space_ok',      test.auth(:'K_CRM_W', :'wr', :'S1', 'read'), 'ok');
-- 選んでいない space（S2 にチェックがあっても）は断る
select test.check('crm2_read_unselected_space_denied', test.auth(:'K_CRM_W', :'wr', :'S2', 'read'), 'space_not_allowed');
-- 別の組織の space
select test.check('crm2_other_org_space_denied',      test.auth(:'K_CRM_W', :'wr', :'S3', 'read'), 'space_not_allowed');
-- 読むだけで同意した鍵は書けない（PR10 は read 固定）
select test.check('crm2_write_denied_read_only_key',  test.auth(:'K_CRM_W', :'wr', :'S1', 'write'), 'action_not_allowed');
-- 別の人の user_id では通らない
select test.check('crm2_other_user_denied',           test.auth(:'K_CRM_W', :'ro', :'S1', 'read'), 'user_mismatch');
-- タスク用の OAuth 鍵（印が偽）は、本人にチェックがあっても CRM に届かない
select test.check('tasks_oauth_key_denied',           test.auth(:'K_TASKS', :'wr', :'S1', 'read'), 'key_not_crm');
-- 同意後に本人のチェックを外すと、次から断る（鍵も合鍵もそのまま）
select test.check('remove_check', test.pg(format(
  'delete from public.crm_space_access where space_id = %L::uuid and user_id = %L::uuid', :'S1', :'wr')), 'rows:1');
select test.check('crm2_after_check_removed_denied',  test.auth(:'K_CRM_W', :'wr', :'S1', 'read'), 'no_crm_access');
-- 組織の役割が client になったら断る
select test.check('crm2_restore_check', test.pg(format(
  'insert into public.crm_space_access (space_id, org_id, user_id, can_write) values (%L::uuid, %L::uuid, %L::uuid, true)', :'S1', :'O1', :'wr')), 'rows:1');
select test.check('crm2_after_check_restored_ok',     test.auth(:'K_CRM_W', :'wr', :'S1', 'read'), 'ok');

-- -----------------------------------------------------------------------------
-- 5) 権限・カタログ
-- -----------------------------------------------------------------------------
select test.check('priv_validate_service_role', coalesce((select has_function_privilege('service_role', p.oid, 'execute')::text
  from pg_proc p where p.proname = 'rpc_validate_oauth_token' and p.pronamespace = 'public'::regnamespace), 'missing'), 'true');
select test.check('priv_validate_authenticated', coalesce((select has_function_privilege('authenticated', p.oid, 'execute')::text
  from pg_proc p where p.proname = 'rpc_validate_oauth_token' and p.pronamespace = 'public'::regnamespace), 'missing'), 'false');
select test.check('priv_validate_anon', coalesce((select has_function_privilege('anon', p.oid, 'execute')::text
  from pg_proc p where p.proname = 'rpc_validate_oauth_token' and p.pronamespace = 'public'::regnamespace), 'missing'), 'false');
select test.check('priv_validate_public', coalesce((select (p.proacl is not null and exists (
    select 1 from aclexplode(p.proacl) x where x.grantee = 0))::text
  from pg_proc p where p.proname = 'rpc_validate_oauth_token' and p.pronamespace = 'public'::regnamespace), 'missing'), 'false');
select test.check('priv_validate_authenticated_call_denied', test.as('authenticated', :'wr',
  'select count(*)::text from public.rpc_validate_oauth_token(''hash-tasks-access'')'), 'error:42501');
select test.check('shape_validate_definer_search_path', coalesce((select p.prosecdef::text || ':' || coalesce(p.proconfig::text, '')
  from pg_proc p where p.proname = 'rpc_validate_oauth_token' and p.pronamespace = 'public'::regnamespace), 'missing'),
  'true:{search_path=public}');
-- mcp_authorize は変えない（関数本体の md5。org_space_role_consistency_assert.sql と同じ値）
select test.check('mcp_authorize_md5_unchanged', (
  select md5(p.prosrc) from pg_proc p where p.oid = to_regprocedure('public.mcp_authorize(uuid,uuid,uuid,text,text,uuid)')
), '78b4d4465b0c123e17a433e420f53fea');
-- crm_authorize も PR10a のまま（ctx を信じず DB で全部見る本体）
select test.check('crm_authorize_still_checks_mark', coalesce((select (p.prosrc ~ 'key_not_crm' and p.prosrc ~ 'space_not_allowed' and p.prosrc ~ 'no_crm_access')::text
  from pg_proc p where p.proname = 'crm_authorize' and p.pronamespace = 'public'::regnamespace), 'missing'), 'true');

-- -----------------------------------------------------------------------------
-- 6) app_list_readable_crm_spaces
--   本人が今 CRM を読める space（crm_space_access の行 ＋ 社内）だけを、id・org・名前つきで 1 回で返す。上限 50 件
--   mem : チェックなし／cl : 組織 client にチェックの行がある／vd : 同じく client（space の役割は vendor）
-- -----------------------------------------------------------------------------
\set mem 'c1000000-0000-0000-0000-000000000003'
\set cl  'c1000000-0000-0000-0000-000000000005'
\set vd  'c1000000-0000-0000-0000-000000000006'

-- 外部の人（client / vendor）にチェックの行があっても返らない（行は食い違いの再現なので、トリガーを止めて入れる）
select test.pg('set session_replication_role = replica');
select test.pg(format('insert into public.crm_space_access (space_id, org_id, user_id, can_write) values (%L::uuid, %L::uuid, %L::uuid, false), (%L::uuid, %L::uuid, %L::uuid, false)',
  :'S1', :'O1', :'cl', :'S1', :'O1', :'vd'));

create or replace function test.listspaces(p_uid text, p_cols text default 'count(*)::text') returns text language sql as $$
  select test.as('authenticated', p_uid, format('select %s from public.app_list_readable_crm_spaces()', p_cols))
$$;

select test.check('list_spaces_wr_count', test.listspaces(:'wr'), '2');
select test.check('list_spaces_wr_names', test.listspaces(:'wr', 'string_agg(name, '','' order by name)'), '別の営業,営業');
select test.check('list_spaces_wr_ids_orgs', test.listspaces(:'wr', 'string_agg(space_id::text || '':'' || org_id::text, '','' order by space_id)'),
  'b1000000-0000-0000-0000-000000000001:a1000000-0000-0000-0000-000000000001,b1000000-0000-0000-0000-000000000002:a1000000-0000-0000-0000-000000000001');
select test.check('list_spaces_ro_only_checked', test.listspaces(:'ro', 'string_agg(space_id::text, '','')'), 'b1000000-0000-0000-0000-000000000001');
select test.check('list_spaces_no_check_none', test.listspaces(:'mem'), '0');
select test.check('list_spaces_client_none', test.listspaces(:'cl'), '0');
select test.check('list_spaces_vendor_none', test.listspaces(:'vd'), '0');
-- 本人以外の行は返らない（引数が無く、auth.uid() だけで絞る）
select test.check('list_spaces_args_none', coalesce((select pronargs::text from pg_proc p
  where p.proname = 'app_list_readable_crm_spaces' and p.pronamespace = 'public'::regnamespace), 'missing'), '0');
-- 1 件ずつ呼ぶ app_can_read_crm と同じ結果になる
select test.check('list_spaces_same_as_can_read', test.as('authenticated', :'wr', format(
  'select (select count(*) from public.app_list_readable_crm_spaces()) = (select count(*) from public.spaces s where public.app_can_read_crm(s.id, s.org_id))::bigint')), 'true');

-- 実行権: authenticated だけ（anon・public は呼べない）
select test.check('priv_list_authenticated', coalesce((select has_function_privilege('authenticated', p.oid, 'execute')::text
  from pg_proc p where p.proname = 'app_list_readable_crm_spaces' and p.pronamespace = 'public'::regnamespace), 'missing'), 'true');
select test.check('priv_list_anon', coalesce((select has_function_privilege('anon', p.oid, 'execute')::text
  from pg_proc p where p.proname = 'app_list_readable_crm_spaces' and p.pronamespace = 'public'::regnamespace), 'missing'), 'false');
select test.check('priv_list_public', coalesce((select (p.proacl is not null and exists (
    select 1 from aclexplode(p.proacl) x where x.grantee = 0))::text
  from pg_proc p where p.proname = 'app_list_readable_crm_spaces' and p.pronamespace = 'public'::regnamespace), 'missing'), 'false');
select test.check('priv_list_anon_call_denied', test.as('anon', null, 'select count(*)::text from public.app_list_readable_crm_spaces()'), 'error:42501');
select test.check('shape_list_definer_search_path', coalesce((select p.prosecdef::text || ':' || coalesce(p.proconfig::text, '')
  from pg_proc p where p.proname = 'app_list_readable_crm_spaces' and p.pronamespace = 'public'::regnamespace), 'missing'),
  'true:{search_path=public}');

-- 上限 50 件（MAX_CRM_CONSENT_SPACES と同じ）。space を 52 作って wr にチェックを付けても 50 で止まる
select test.pg(format('insert into public.spaces (id, org_id, type, name) select gen_random_uuid(), %L::uuid, ''project'', ''多数-'' || lpad(g::text, 3, ''0'') from generate_series(1, 52) g', :'O1'));
select test.pg(format('insert into public.crm_space_access (space_id, org_id, user_id, can_write) select s.id, s.org_id, %L::uuid, false from public.spaces s where s.name like ''多数-%%''', :'wr'));
select test.check('list_spaces_limit_50', test.listspaces(:'wr'), '50');

\echo CRM MCP OAUTH CHECKS DONE
