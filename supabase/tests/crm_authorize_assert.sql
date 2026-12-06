-- =============================================================================
-- CRM PR10a（*_crm_mcp_read.sql）の挙動検証
-- 前提: run_crm_authorize.sh が migrations（RED=1 のときは本 migration を除く）と
--   crm_access_accounts_seed.sql（PR1 と同じ人物・組織・space）を流し終えている。
-- 出力: PASS[label] / FAIL[label]（ハーネスが数える）。
--   本 migration が無いときに途中で止まらないよう、crm_authorize / RPC / 新しい列に触る文はすべて
--   test.as / test.pg を通す（失敗は 'error:<SQLSTATE>' の文字列で返る）。
--
-- 節:
--   1) 準備（チェックの行・鍵）
--   2) crm_authorize が通るとき
--   3) crm_authorize が断るとき（印なし・userId なし・他人の鍵・チェックなし・見るだけで書く・社内でなくなった ほか）
--   4) rpc_api_key_set_crm_enabled（付けられる人・付けられない人・他人の鍵・二要素認証）
--   5) 権限・カタログの検査
-- =============================================================================
set client_min_messages = notice;

\set O1 'a1000000-0000-0000-0000-000000000001'
\set S1 'b1000000-0000-0000-0000-000000000001'
\set S2 'b1000000-0000-0000-0000-000000000002'
\set S3 'b1000000-0000-0000-0000-000000000003'
\set wr    'c1000000-0000-0000-0000-000000000001'
\set ro    'c1000000-0000-0000-0000-000000000002'
\set mem   'c1000000-0000-0000-0000-000000000003'
\set mfa   'c1000000-0000-0000-0000-000000000008'
\set rc2   'c1000000-0000-0000-0000-000000000010'
\set rc3   'c1000000-0000-0000-0000-000000000011'
\set K_WR      '99000000-0000-0000-0000-000000000001'
\set K_WR_OFF  '99000000-0000-0000-0000-000000000002'
\set K_RO      '99000000-0000-0000-0000-000000000003'
\set K_MEM     '99000000-0000-0000-0000-000000000004'
\set K_RC2     '99000000-0000-0000-0000-000000000005'
\set K_RC3     '99000000-0000-0000-0000-000000000006'
\set K_OFF_ACT '99000000-0000-0000-0000-000000000007'
\set K_SPACE   '99000000-0000-0000-0000-000000000008'
\set K_ALLOWED '99000000-0000-0000-0000-000000000009'
\set K_DEAD    '99000000-0000-0000-0000-00000000000a'
\set K_EXPIRED '99000000-0000-0000-0000-00000000000b'
\set K_NOUSER  '99000000-0000-0000-0000-00000000000c'
\set K_MISMATCH '99000000-0000-0000-0000-00000000000d'
\set K_MFA     '99000000-0000-0000-0000-00000000000e'
\set K_SPACE2  '99000000-0000-0000-0000-00000000000f'
\set K_ALLOWED2 '99000000-0000-0000-0000-000000000010'
\set K_NEW     '99000000-0000-0000-0000-000000000011'
\set K_OAUTH   '99000000-0000-0000-0000-000000000012'
\set K_OAUTH_ON '99000000-0000-0000-0000-000000000013'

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
                    where to_regclass(p_table) is not null
                      and exists (select 1 from pg_attribute a
                                   where a.attrelid = to_regclass(p_table) and a.attname = p_col and not a.attisdropped)), 'missing')
$$;

-- crm_authorize を service_role で呼んで reason を返す（呼べなければ error:<SQLSTATE>）
create or replace function test.auth(p_key text, p_user text, p_space text, p_action text) returns text language sql as $$
  select test.as('service_role', null, format(
    'select public.crm_authorize(%L::uuid, %L::uuid, %L::uuid, %L)->>''reason''', p_key, p_user, p_space, p_action))
$$;

-- 鍵の印を RPC で付け外しする（結果は '' か error:<SQLSTATE>）
create or replace function test.toggle(p_uid text, p_key text, p_on text, p_aal text default 'aal1') returns text language sql as $$
  select test.as('authenticated', p_uid, format(
    'select public.rpc_api_key_set_crm_enabled(%L::uuid, %s)::text', p_key, p_on), p_aal)
$$;

create or replace function test.flag(p_key text) returns text language sql as $$
  select test.pg(format('select crm_enabled::text from public.api_keys where id = %L::uuid', p_key))
$$;

-- -----------------------------------------------------------------------------
-- 1) 準備
--   wr  : S1 の編集のチェック（space の役割は viewer）
--   ro  : S1 の見るだけのチェック
--   mem : チェックなし
--   rc2 : S1 の編集のチェック（あとで組織の役割を client に変える）
--   rc3 : S1 の編集のチェック（あとで space の役割を vendor に変える）
--   mfa : S1 の編集のチェック・二要素認証を登録済み
-- -----------------------------------------------------------------------------
insert into public.crm_space_access (space_id, org_id, user_id, can_write) values
  (:'S1', :'O1', :'wr', true),
  (:'S1', :'O1', :'ro', false),
  (:'S1', :'O1', :'rc2', true),
  (:'S1', :'O1', :'rc3', true),
  (:'S1', :'O1', :'mfa', true);

-- 鍵。space 指定は org / user のとき null。crm_enabled は印（列が無い RED のときは失敗するので test.pg 経由）
create or replace function test.mkkey(
  p_id text, p_owner text, p_scope text, p_space text, p_actions text, p_enabled boolean,
  p_allowed text default null, p_active boolean default true, p_expires text default null, p_user text default 'owner'
) returns text language plpgsql as $$
declare v_user text := case when p_user = 'owner' then p_owner when p_user = 'none' then null else p_user end;
begin
  return test.pg(format(
    'insert into public.api_keys (id, org_id, space_id, name, key_hash, key_prefix, created_by, user_id, scope, allowed_space_ids, allowed_actions, is_active, expires_at, crm_enabled)
     values (%L::uuid, %L::uuid, %s, %L, %L, %L, %L::uuid, %s, %L, %s, %L::text[], %L::boolean, %s, %L::boolean)',
    p_id, 'a1000000-0000-0000-0000-000000000001',
    case when p_space is null then 'null' else format('%L::uuid', p_space) end,
    'k-' || p_id, 'hash-' || p_id, 'tsk_' || left(p_id, 4), p_owner,
    case when v_user is null then 'null' else format('%L::uuid', v_user) end,
    p_scope,
    case when p_allowed is null then 'null' else format('%L::uuid[]', p_allowed) end,
    p_actions, p_active,
    case when p_expires is null then 'null' else format('%L::timestamptz', p_expires) end,
    p_enabled));
end $$;

select test.check('setup_k_wr',       test.mkkey(:'K_WR',      :'wr',  'user', null, '{read,write}', true), 'rows:1');
select test.check('setup_k_wr_off',   test.mkkey(:'K_WR_OFF',  :'wr',  'user', null, '{read,write}', false), 'rows:1');
select test.check('setup_k_ro',       test.mkkey(:'K_RO',      :'ro',  'user', null, '{read,write}', true), 'rows:1');
select test.check('setup_k_mem',      test.mkkey(:'K_MEM',     :'mem', 'user', null, '{read,write}', true), 'rows:1');
select test.check('setup_k_rc2',      test.mkkey(:'K_RC2',     :'rc2', 'user', null, '{read,write}', true), 'rows:1');
select test.check('setup_k_rc3',      test.mkkey(:'K_RC3',     :'rc3', 'user', null, '{read,write}', true), 'rows:1');
select test.check('setup_k_off_act',  test.mkkey(:'K_OFF_ACT', :'wr',  'user', null, '{read}', true), 'rows:1');
select test.check('setup_k_space',    test.mkkey(:'K_SPACE',   :'wr',  'space', :'S2', '{read,write}', true), 'rows:1');
select test.check('setup_k_allowed',  test.mkkey(:'K_ALLOWED', :'wr',  'user', null, '{read,write}', true, '{b1000000-0000-0000-0000-000000000002}'), 'rows:1');
select test.check('setup_k_dead',     test.mkkey(:'K_DEAD',    :'wr',  'user', null, '{read,write}', true, null, false), 'rows:1');
select test.check('setup_k_expired',  test.mkkey(:'K_EXPIRED', :'wr',  'user', null, '{read,write}', true, null, true, '2020-01-01T00:00:00Z'), 'rows:1');
select test.check('setup_k_nouser',   test.mkkey(:'K_NOUSER',  :'wr',  'user', null, '{read,write}', true, null, true, null, 'none'), 'rows:1');
select test.check('setup_k_mismatch', test.mkkey(:'K_MISMATCH', :'wr', 'user', null, '{read,write}', true, null, true, null, :'ro'), 'rows:1');
select test.check('setup_k_mfa',      test.mkkey(:'K_MFA',     :'mfa', 'user', null, '{read,write}', false), 'rows:1');
select test.check('setup_k_space2',   test.mkkey(:'K_SPACE2',  :'wr',  'space', :'S1', '{read,write}', false), 'rows:1');
select test.check('setup_k_allowed2', test.mkkey(:'K_ALLOWED2', :'wr', 'user', null, '{read,write}', false, '{b1000000-0000-0000-0000-000000000002}'), 'rows:1');
select test.check('setup_k_oauth',    test.mkkey(:'K_OAUTH',   :'wr',  'user', null, '{read,write}', false), 'rows:1');
select test.check('setup_k_oauth_on', test.mkkey(:'K_OAUTH_ON', :'wr', 'user', null, '{read,write}', true), 'rows:1');
-- PR10b: OAuth の鍵が印を持つときは space の範囲が必須（検査 api_keys_oauth_crm_spaces）。同じ 1 文で S1 に絞る
select test.check('setup_oauth_mark', test.pg(format('update public.api_keys set issued_via = ''oauth'', allowed_space_ids = case when id = %L::uuid then array[%L::uuid] else allowed_space_ids end where id in (%L::uuid, %L::uuid)', :'K_OAUTH_ON', :'S1', :'K_OAUTH', :'K_OAUTH_ON')), 'rows:2');

-- -----------------------------------------------------------------------------
-- 2) crm_authorize が通るとき
-- -----------------------------------------------------------------------------
select test.check('auth_read_ok',        test.auth(:'K_WR', :'wr', :'S1', 'read'), 'ok');
select test.check('auth_write_ok',       test.auth(:'K_WR', :'wr', :'S1', 'write'), 'ok');
select test.check('auth_ro_read_ok',     test.auth(:'K_RO', :'ro', :'S1', 'read'), 'ok');
select test.check('auth_allowed_in_list', test.as('service_role', null,
  format('select public.crm_authorize(%L::uuid, %L::uuid, %L::uuid, ''read'')->>''can_write''', :'K_WR', :'wr', :'S1')), 'true');

-- -----------------------------------------------------------------------------
-- 3) crm_authorize が断るとき
-- -----------------------------------------------------------------------------
select test.check('deny_mark_false',     test.auth(:'K_WR_OFF', :'wr', :'S1', 'read'), 'key_not_crm');
select test.check('deny_user_null',      test.as('service_role', null,
  format('select public.crm_authorize(%L::uuid, null, %L::uuid, ''read'')->>''reason''', :'K_WR', :'S1')), 'user_required');
select test.check('deny_others_key',     test.auth(:'K_WR', :'ro', :'S1', 'read'), 'user_mismatch');
select test.check('deny_key_no_user',    test.auth(:'K_NOUSER', :'wr', :'S1', 'read'), 'user_mismatch');
select test.check('deny_key_user_not_creator', test.auth(:'K_MISMATCH', :'ro', :'S1', 'read'), 'user_mismatch');
select test.check('deny_no_check',       test.auth(:'K_MEM', :'mem', :'S1', 'read'), 'no_crm_access');
select test.check('deny_read_only_write', test.auth(:'K_RO', :'ro', :'S1', 'write'), 'read_only');
select test.check('deny_key_action_read_only', test.auth(:'K_OFF_ACT', :'wr', :'S1', 'write'), 'action_not_allowed');
select test.check('deny_inactive_key',   test.auth(:'K_DEAD', :'wr', :'S1', 'read'), 'key_invalid');
select test.check('deny_expired_key',    test.auth(:'K_EXPIRED', :'wr', :'S1', 'read'), 'key_invalid');
select test.check('deny_missing_key',    test.auth('99000000-0000-0000-0000-0000000000ff', :'wr', :'S1', 'read'), 'key_invalid');
select test.check('deny_space_key_other_space', test.auth(:'K_SPACE', :'wr', :'S1', 'read'), 'space_not_allowed');
select test.check('deny_allowed_space_ids', test.auth(:'K_ALLOWED', :'wr', :'S1', 'read'), 'space_not_allowed');
select test.check('deny_other_org_space', test.auth(:'K_WR', :'wr', :'S3', 'read'), 'space_not_allowed');
select test.check('deny_no_such_space',  test.auth(:'K_WR', :'wr', 'b1000000-0000-0000-0000-0000000000ff', 'read'), 'space_not_allowed');
select test.check('deny_bad_action_delete', test.auth(:'K_WR', :'wr', :'S1', 'delete'), 'bad_action');
select test.check('deny_bad_action_bulk', test.auth(:'K_WR', :'wr', :'S1', 'bulk'), 'bad_action');

-- 社内でなくなった人: rc2 は組織の役割を client に・rc3 は space の役割を vendor に変える
select test.check('before_role_change_rc2', test.auth(:'K_RC2', :'rc2', :'S1', 'read'), 'ok');
select test.check('before_role_change_rc3', test.auth(:'K_RC3', :'rc3', :'S1', 'read'), 'ok');
-- 組織と space の役割の食い違いを防ぐトリガーを止めて、役割だけを変える（変わったあとの状態を作る）
set session_replication_role = replica;
update public.org_memberships set role = 'client' where org_id = :'O1' and user_id = :'rc2';
set session_replication_role = origin;
select test.check('deny_became_org_client', test.auth(:'K_RC2', :'rc2', :'S1', 'read'), 'not_internal');
set session_replication_role = replica;
update public.space_memberships set role = 'vendor' where space_id = :'S1' and user_id = :'rc3';
set session_replication_role = origin;
select test.check('deny_became_space_vendor', test.auth(:'K_RC3', :'rc3', :'S1', 'write'), 'not_internal');

-- チェックを外された人
select test.check('revoke_check_ro', test.pg(format(
  'delete from public.crm_space_access where space_id = %L::uuid and user_id = %L::uuid', :'S1', :'ro')), 'rows:1');
select test.check('deny_after_check_removed', test.auth(:'K_RO', :'ro', :'S1', 'read'), 'no_crm_access');

-- -----------------------------------------------------------------------------
-- 4) rpc_api_key_set_crm_enabled
-- -----------------------------------------------------------------------------
-- 新しい鍵の印は既定で false
select test.check('new_key_default_false', test.pg(format(
  'insert into public.api_keys (id, org_id, space_id, name, key_hash, key_prefix, created_by, user_id, scope) values (%L::uuid, %L::uuid, null, ''n'', ''h-new'', ''tsk_new'', %L::uuid, %L::uuid, ''user'')',
  :'K_NEW', :'O1', :'wr', :'wr')), 'rows:1');
select test.check('new_key_flag_false', test.flag(:'K_NEW'), 'false');

-- チェックのある人は自分の鍵に付けられる・外せる
select test.check('toggle_on_by_checked',  test.toggle(:'wr', :'K_WR_OFF', 'true'), '');
select test.check('toggle_on_flag',        test.flag(:'K_WR_OFF'), 'true');
select test.check('toggle_off_by_owner',   test.toggle(:'wr', :'K_WR_OFF', 'false'), '');
select test.check('toggle_off_flag',       test.flag(:'K_WR_OFF'), 'false');

-- チェックのない人は付けられない（印は動かない）
select test.check('toggle_on_no_check',    test.toggle(:'mem', :'K_MEM', 'true'), 'error:42501');
select test.pg(format('update public.api_keys set crm_enabled = false where id = %L::uuid', :'K_MEM'));
select test.check('toggle_on_no_check_flag', test.flag(:'K_MEM'), 'false');
-- 社内でなくなった人は付けられない
select test.check('toggle_on_became_client', test.toggle(:'rc2', :'K_RC2', 'true'), 'error:42501');
-- チェックのない人でも、自分の鍵の印は外せる
select test.check('toggle_off_no_check_ok', test.toggle(:'mem', :'K_MEM', 'false'), '');

-- 他人の鍵・無い鍵は同じ 42501
select test.check('toggle_others_key',     test.toggle(:'wr', :'K_RO', 'false'), 'error:42501');
select test.check('toggle_missing_key',    test.toggle(:'wr', '99000000-0000-0000-0000-0000000000ff', 'true'), 'error:42501');
-- 引数
select test.check('toggle_null_enabled',   test.toggle(:'wr', :'K_WR_OFF', 'null'), 'error:22023');
-- 未ログイン・anon・service_role は呼べない
select test.check('toggle_anon',           test.as('anon', null,
  format('select public.rpc_api_key_set_crm_enabled(%L::uuid, true)::text', :'K_WR_OFF')), 'error:42501');
select test.check('toggle_service_role',   test.as('service_role', null,
  format('select public.rpc_api_key_set_crm_enabled(%L::uuid, true)::text', :'K_WR_OFF')), 'error:42501');
select test.check('toggle_authenticated_no_uid', test.as('authenticated', null,
  format('select public.rpc_api_key_set_crm_enabled(%L::uuid, true)::text', :'K_WR_OFF')), 'error:42501');

-- space の鍵: その space にチェックがあれば付く・無ければ付かない
select test.check('toggle_space_key_checked',   test.toggle(:'wr', :'K_SPACE2', 'true'), '');
select test.check('toggle_space_key_flag',      test.flag(:'K_SPACE2'), 'true');
-- K_SPACE（S2 の鍵）は印が最初から true なので、先に false に戻してから付ける
select test.pg(format('update public.api_keys set crm_enabled = false where id = %L::uuid', :'K_SPACE'));
select test.check('toggle_space_key_unchecked_denied', test.toggle(:'wr', :'K_SPACE', 'true'), 'error:42501');
select test.check('toggle_space_key_unchecked_flag', test.flag(:'K_SPACE'), 'false');
-- allowed_space_ids の中にチェックのある space が無い鍵は付けられない
select test.check('toggle_allowed_ids_denied', test.toggle(:'wr', :'K_ALLOWED2', 'true'), 'error:42501');

-- OAuth で作られた鍵は、付けるのも外すのも断る（印は作ったときから変わらない。外したいときは接続を取り消す）。
-- 外せると、OAuth の営業データ用の鍵がタスクの口（/api/mcp）に通ってしまう。crm_authorize は OAuth の鍵も通す（PR10b 用）
select test.check('toggle_oauth_on_denied', test.toggle(:'wr', :'K_OAUTH', 'true'), 'error:42501');
select test.check('toggle_oauth_on_flag',   test.flag(:'K_OAUTH'), 'false');
select test.check('toggle_oauth_off_denied', test.toggle(:'wr', :'K_OAUTH_ON', 'false'), 'error:42501');
select test.check('toggle_oauth_off_flag',  test.flag(:'K_OAUTH_ON'), 'true');
-- 手で発行した鍵は、今までどおり外せる
select test.check('toggle_manual_off_ok',   test.toggle(:'wr', :'K_WR', 'false'), '');
select test.check('toggle_manual_off_flag', test.flag(:'K_WR'), 'false');
select test.pg(format('update public.api_keys set crm_enabled = true where id = %L::uuid', :'K_WR'));
select test.check('authorize_oauth_key_ok', test.auth(:'K_OAUTH_ON', :'wr', :'S1', 'read'), 'ok');

-- 二要素認証を登録済みの人は aal1 だと断られ、aal2 なら通る
select test.check('toggle_mfa_aal1', test.toggle(:'mfa', :'K_MFA', 'true', 'aal1'), 'error:42501');
select test.check('toggle_mfa_aal1_flag', test.flag(:'K_MFA'), 'false');
select test.check('toggle_mfa_aal2', test.toggle(:'mfa', :'K_MFA', 'true', 'aal2'), '');
select test.check('toggle_mfa_aal2_flag', test.flag(:'K_MFA'), 'true');

-- authenticated は api_keys の印を直接書き換えられない
select test.check('no_direct_update_by_authenticated', test.col_priv('authenticated', 'public.api_keys', 'crm_enabled', 'update'), 'false');
select test.check('no_direct_insert_by_authenticated', test.col_priv('authenticated', 'public.api_keys', 'crm_enabled', 'insert'), 'false');

-- -----------------------------------------------------------------------------
-- 5) 権限・カタログの検査
-- -----------------------------------------------------------------------------
select test.check('priv_crm_authorize_service_role', coalesce((select has_function_privilege('service_role', p.oid, 'execute')::text
  from pg_proc p where p.proname = 'crm_authorize' and p.pronamespace = 'public'::regnamespace), 'missing'), 'true');
select test.check('priv_crm_authorize_authenticated', coalesce((select has_function_privilege('authenticated', p.oid, 'execute')::text
  from pg_proc p where p.proname = 'crm_authorize' and p.pronamespace = 'public'::regnamespace), 'missing'), 'false');
select test.check('priv_crm_authorize_anon', coalesce((select has_function_privilege('anon', p.oid, 'execute')::text
  from pg_proc p where p.proname = 'crm_authorize' and p.pronamespace = 'public'::regnamespace), 'missing'), 'false');
select test.check('priv_crm_authorize_public', coalesce((select (p.proacl is not null and exists (
    select 1 from aclexplode(p.proacl) x where x.grantee = 0))::text
  from pg_proc p where p.proname = 'crm_authorize' and p.pronamespace = 'public'::regnamespace), 'missing'), 'false');
select test.check('priv_toggle_authenticated', coalesce((select has_function_privilege('authenticated', p.oid, 'execute')::text
  from pg_proc p where p.proname = 'rpc_api_key_set_crm_enabled' and p.pronamespace = 'public'::regnamespace), 'missing'), 'true');
select test.check('priv_toggle_anon', coalesce((select has_function_privilege('anon', p.oid, 'execute')::text
  from pg_proc p where p.proname = 'rpc_api_key_set_crm_enabled' and p.pronamespace = 'public'::regnamespace), 'missing'), 'false');
select test.check('priv_toggle_service_role', coalesce((select has_function_privilege('service_role', p.oid, 'execute')::text
  from pg_proc p where p.proname = 'rpc_api_key_set_crm_enabled' and p.pronamespace = 'public'::regnamespace), 'missing'), 'false');
select test.check('shape_definer_search_path', coalesce((select string_agg(p.proname || ':' || p.prosecdef::text || ':' || coalesce(p.proconfig::text, ''), ',' order by p.proname)
  from pg_proc p where p.proname in ('crm_authorize', 'rpc_api_key_set_crm_enabled') and p.pronamespace = 'public'::regnamespace), 'missing'),
  'crm_authorize:true:{search_path=public},rpc_api_key_set_crm_enabled:true:{search_path=public}');
select test.check('column_crm_enabled', coalesce((select (c.is_nullable || ':' || coalesce(c.column_default, ''))
  from information_schema.columns c where c.table_schema = 'public' and c.table_name = 'api_keys' and c.column_name = 'crm_enabled'), 'missing'),
  'NO:false');
-- mcp_authorize は変えない（関数の本体の md5。20260910221705_mcp_authorize_internal_only.sql 以降の最新の定義）
select test.check('mcp_authorize_untouched', coalesce((select (p.prosrc ~ 'API key owner mismatch' and p.prosrc !~ 'crm_')::text
  from pg_proc p where p.proname = 'mcp_authorize' and p.pronamespace = 'public'::regnamespace), 'missing'), 'true');

\echo CRM AUTHORIZE CHECKS DONE
