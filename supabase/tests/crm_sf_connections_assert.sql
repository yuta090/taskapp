-- =============================================================================
-- CRM PR20（*_crm_sf_connections.sql）の挙動検証
-- 前提: run_crm_sf_connections.sh が migrations（RED=1 のときは本 migration を除く）と
--   crm_access_accounts_seed.sql（PR1 と同じ人物・組織・space）を流し終えている。
-- 出力: PASS[label] / FAIL[label]（ハーネスが数える）。
--   本 migration が無いときに途中で止まらないよう、2 表に触る文はすべて test.as / test.pg を通す
--   （失敗は 'error:<SQLSTATE>' の文字列で返る）。
--
-- 節:
--   1) 準備（チェックの行・接続・人の対応）
--   2) 列の権限（refresh_token_encrypted・conn_id・token_version・refresh_lock_until・refresh_lock_owner は authenticated が読めない。select * も 42501）
--   3) 役割 × 操作の表（読める人だけ select・authenticated は書けない・service_role は書ける）
--   4) 制約（形・許可するホスト・status・token）
--   5) unique (org_id, sf_org_id)・space_id が主キー・crm_touch
--   6) change_log（refresh_token_encrypted は [redacted]）
--   7) 削除の連鎖（space・connected_by の人）
--   8) crm_sf_user_map
--   9) 表と列の権限・publication・カタログの検査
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
--   mem・cl・vd・o2 はチェック無し。S2（同じ組織 O1 の別 space）・S3（別の組織 O2）。
-- =============================================================================
select test.check('setup_access_rows', test.pg(format(
  'insert into public.crm_space_access (space_id, org_id, user_id, can_write) values (%L,%L,%L,true),(%L,%L,%L,false),(%L,%L,%L,true),(%L,%L,%L,true),(%L,%L,%L,false)',
  :'S1', :'O1', :'wr', :'S1', :'O1', :'ro', :'S1', :'O1', :'mfa', :'S1', :'O1', :'sed', :'S1', :'O1', :'own')), 'rows:5');
\set q_enable_s1 'select public.rpc_crm_enable_space(''b1000000-0000-0000-0000-000000000001'')::text'
select test.check('setup_enable_s1', test.as('authenticated', :'sadm', :'q_enable_s1'), '');
-- 接続（S1）。トークンは service role だけが入れる
select test.check('setup_connection_s1', test.as('service_role', null,
  test.q_c(:'S1', :'O1', :'SFO1', :'SFU1', 'https://acme.my.salesforce.com', 'login.salesforce.com', 'enc:v1:tokenA')), 'rows:1');
select test.check('setup_map_s1', test.as('service_role', null, format(
  'insert into public.crm_sf_user_map (space_id, org_id, user_id, sf_user_id) values (%L,%L,%L,%L)',
  :'S1', :'O1', :'wr', :'SFU1')), 'rows:1');

-- =============================================================================
-- 2) 列の権限: refresh_token_encrypted は authenticated に読ませない
-- =============================================================================
select test.check('col_token_select_wr', test.as('authenticated', :'wr', 'select refresh_token_encrypted from public.crm_sf_connections'), 'error:42501');
select test.check('col_token_select_sadm', test.as('authenticated', :'sadm', 'select refresh_token_encrypted from public.crm_sf_connections'), 'error:42501');
select test.check('col_token_select_madm_aal2', test.as('authenticated', :'madm', 'select refresh_token_encrypted from public.crm_sf_connections', 'aal2'), 'error:42501');
select test.check('col_token_select_mfa_aal2', test.as('authenticated', :'mfa', 'select refresh_token_encrypted from public.crm_sf_connections', 'aal2'), 'error:42501');
select test.check('col_token_in_where', test.as('authenticated', :'wr', 'select count(space_id) from public.crm_sf_connections where refresh_token_encrypted is not null'), 'error:42501');
-- 世代番号と借りの期限（Refresh Token Rotation の競合を止める列）。authenticated には読ませない
select test.check('col_version_select_wr', test.as('authenticated', :'wr', 'select token_version from public.crm_sf_connections'), 'error:42501');
select test.check('col_version_select_sadm', test.as('authenticated', :'sadm', 'select token_version from public.crm_sf_connections'), 'error:42501');
select test.check('col_lock_select_wr', test.as('authenticated', :'wr', 'select refresh_lock_until from public.crm_sf_connections'), 'error:42501');
select test.check('col_lock_select_sadm', test.as('authenticated', :'sadm', 'select refresh_lock_until from public.crm_sf_connections'), 'error:42501');
select test.check('col_version_exists', (select coalesce(string_agg(a.attname || ':' || format_type(a.atttypid, a.atttypmod) || ':' || a.attnotnull::text || ':' || coalesce(pg_get_expr(d.adbin, d.adrelid), ''), ',' order by a.attname), '')
  from pg_attribute a left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
  where a.attrelid = to_regclass('public.crm_sf_connections') and a.attname in ('token_version', 'refresh_lock_until') and not a.attisdropped),
  'refresh_lock_until:timestamp with time zone:false:,token_version:bigint:true:1');
select test.check('col_version_default_s1', test.pg('select token_version::text || ''/'' || coalesce(refresh_lock_until::text, ''null'') from public.crm_sf_connections where space_id = ''b1000000-0000-0000-0000-000000000001'''), '1/null');
select test.check('col_version_cas_update', test.as('service_role', null,
  'update public.crm_sf_connections set token_version = token_version + 1, refresh_lock_until = now() where space_id = ''b1000000-0000-0000-0000-000000000001'' and token_version = 1'), 'rows:1');
select test.check('col_version_cas_stale', test.as('service_role', null,
  'update public.crm_sf_connections set token_version = token_version + 1 where space_id = ''b1000000-0000-0000-0000-000000000001'' and token_version = 1'), 'rows:0');
select test.check('col_version_cas_reset', test.as('service_role', null,
  'update public.crm_sf_connections set token_version = 1, refresh_lock_until = null where space_id = ''b1000000-0000-0000-0000-000000000001'''), 'rows:1');
-- 接続の識別子と借りの持ち主。authenticated には読ませない
select test.check('col_connid_select_wr', test.as('authenticated', :'wr', 'select conn_id from public.crm_sf_connections'), 'error:42501');
select test.check('col_owner_select_wr', test.as('authenticated', :'wr', 'select refresh_lock_owner from public.crm_sf_connections'), 'error:42501');
select test.check('col_connid_exists', (select coalesce(string_agg(a.attname || ':' || format_type(a.atttypid, a.atttypmod) || ':' || a.attnotnull::text || ':' || (d.adbin is not null)::text, ',' order by a.attname), '')
  from pg_attribute a left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
  where a.attrelid = to_regclass('public.crm_sf_connections') and a.attname in ('conn_id', 'refresh_lock_owner') and not a.attisdropped),
  'conn_id:uuid:true:true,refresh_lock_owner:uuid:false:false');
select test.check('col_connid_set_s1', test.pg('select (conn_id is not null)::text from public.crm_sf_connections where space_id = ''b1000000-0000-0000-0000-000000000001'''), 'true');

-- 借りを取る関数。service role だけが実行でき、期限は DB の now() で判定する
select test.check('lockfn_priv_authenticated', (select has_function_privilege('authenticated', 'public.crm_sf_acquire_refresh_lock(uuid,uuid,bigint,uuid,int)', 'execute')::text), 'false');
select test.check('lockfn_priv_anon', (select has_function_privilege('anon', 'public.crm_sf_acquire_refresh_lock(uuid,uuid,bigint,uuid,int)', 'execute')::text), 'false');
select test.check('lockfn_priv_service', (select has_function_privilege('service_role', 'public.crm_sf_acquire_refresh_lock(uuid,uuid,bigint,uuid,int)', 'execute')::text), 'true');
select test.check('lockfn_call_authenticated', test.as('authenticated', :'wr',
  'select public.crm_sf_acquire_refresh_lock(''b1000000-0000-0000-0000-000000000001'', gen_random_uuid(), 1, gen_random_uuid(), 30)::text'), 'error:42501');
select test.check('lockfn_call_anon', test.as('anon', null,
  'select public.crm_sf_acquire_refresh_lock(''b1000000-0000-0000-0000-000000000001'', gen_random_uuid(), 1, gen_random_uuid(), 30)::text'), 'error:42501');
select test.check('lockfn_first_owner', test.as('service_role', null,
  'select public.crm_sf_acquire_refresh_lock(''b1000000-0000-0000-0000-000000000001'', (select conn_id from public.crm_sf_connections where space_id = ''b1000000-0000-0000-0000-000000000001''), 1, ''aaaaaaaa-0000-4000-8000-000000000001'', 30)::text'), 'true');
select test.check('lockfn_second_owner_blocked', test.as('service_role', null,
  'select public.crm_sf_acquire_refresh_lock(''b1000000-0000-0000-0000-000000000001'', (select conn_id from public.crm_sf_connections where space_id = ''b1000000-0000-0000-0000-000000000001''), 1, ''aaaaaaaa-0000-4000-8000-000000000002'', 30)::text'), 'false');
select test.check('lockfn_owner_saved', test.pg('select refresh_lock_owner::text from public.crm_sf_connections where space_id = ''b1000000-0000-0000-0000-000000000001'''), 'aaaaaaaa-0000-4000-8000-000000000001');
select test.check('lockfn_expiry_in_db_time', test.pg('select (refresh_lock_until > now() + interval ''20 seconds'' and refresh_lock_until <= now() + interval ''31 seconds'')::text from public.crm_sf_connections where space_id = ''b1000000-0000-0000-0000-000000000001'''), 'true');
select test.check('lockfn_expire_it', test.as('service_role', null,
  'update public.crm_sf_connections set refresh_lock_until = now() - interval ''1 second'' where space_id = ''b1000000-0000-0000-0000-000000000001'''), 'rows:1');
select test.check('lockfn_after_expiry', test.as('service_role', null,
  'select public.crm_sf_acquire_refresh_lock(''b1000000-0000-0000-0000-000000000001'', (select conn_id from public.crm_sf_connections where space_id = ''b1000000-0000-0000-0000-000000000001''), 1, ''aaaaaaaa-0000-4000-8000-000000000002'', 30)::text'), 'true');
select test.check('lockfn_wrong_conn', test.as('service_role', null,
  'select public.crm_sf_acquire_refresh_lock(''b1000000-0000-0000-0000-000000000001'', gen_random_uuid(), 1, ''aaaaaaaa-0000-4000-8000-000000000003'', 30)::text'), 'false');
select test.check('lockfn_wrong_version', test.as('service_role', null,
  'select public.crm_sf_acquire_refresh_lock(''b1000000-0000-0000-0000-000000000001'', (select conn_id from public.crm_sf_connections where space_id = ''b1000000-0000-0000-0000-000000000001''), 2, ''aaaaaaaa-0000-4000-8000-000000000003'', 30)::text'), 'false');
select test.check('lockfn_bad_seconds', test.as('service_role', null,
  'select public.crm_sf_acquire_refresh_lock(''b1000000-0000-0000-0000-000000000001'', gen_random_uuid(), 1, ''aaaaaaaa-0000-4000-8000-000000000003'', 0)::text'), 'error:P0001');
select test.check('lockfn_reset', test.as('service_role', null,
  'update public.crm_sf_connections set refresh_lock_until = null, refresh_lock_owner = null where space_id = ''b1000000-0000-0000-0000-000000000001'''), 'rows:1');
-- 送信の印（refresh_sent_at）。authenticated には読ませない
select test.check('col_sent_select_wr', test.as('authenticated', :'wr', 'select refresh_sent_at from public.crm_sf_connections'), 'error:42501');
select test.check('col_sent_exists', (select coalesce(string_agg(a.attname || ':' || format_type(a.atttypid, a.atttypmod) || ':' || a.attnotnull::text, ','), '')
  from pg_attribute a where a.attrelid = to_regclass('public.crm_sf_connections') and a.attname = 'refresh_sent_at' and not a.attisdropped),
  'refresh_sent_at:timestamp with time zone:false');
-- 送信の印を付ける関数。service role だけが実行できる
select test.check('beginfn_priv_authenticated', (select has_function_privilege('authenticated', 'public.crm_sf_begin_refresh(uuid,uuid,bigint,uuid)', 'execute')::text), 'false');
select test.check('beginfn_priv_anon', (select has_function_privilege('anon', 'public.crm_sf_begin_refresh(uuid,uuid,bigint,uuid)', 'execute')::text), 'false');
select test.check('beginfn_priv_service', (select has_function_privilege('service_role', 'public.crm_sf_begin_refresh(uuid,uuid,bigint,uuid)', 'execute')::text), 'true');
select test.check('beginfn_call_authenticated', test.as('authenticated', :'wr',
  'select public.crm_sf_begin_refresh(''b1000000-0000-0000-0000-000000000001'', gen_random_uuid(), 1, gen_random_uuid())::text'), 'error:42501');
select test.check('beginfn_call_anon', test.as('anon', null,
  'select public.crm_sf_begin_refresh(''b1000000-0000-0000-0000-000000000001'', gen_random_uuid(), 1, gen_random_uuid())::text'), 'error:42501');
select test.check('beginfn_no_lease', test.as('service_role', null,
  'select public.crm_sf_begin_refresh(''b1000000-0000-0000-0000-000000000001'', (select conn_id from public.crm_sf_connections where space_id = ''b1000000-0000-0000-0000-000000000001''), 1, ''aaaaaaaa-0000-4000-8000-000000000001'')::text'), 'false');
select test.check('beginfn_acquire_a', test.as('service_role', null,
  'select public.crm_sf_acquire_refresh_lock(''b1000000-0000-0000-0000-000000000001'', (select conn_id from public.crm_sf_connections where space_id = ''b1000000-0000-0000-0000-000000000001''), 1, ''aaaaaaaa-0000-4000-8000-000000000001'', 30)::text'), 'true');
select test.check('beginfn_wrong_owner', test.as('service_role', null,
  'select public.crm_sf_begin_refresh(''b1000000-0000-0000-0000-000000000001'', (select conn_id from public.crm_sf_connections where space_id = ''b1000000-0000-0000-0000-000000000001''), 1, ''aaaaaaaa-0000-4000-8000-000000000002'')::text'), 'false');
select test.check('beginfn_wrong_version', test.as('service_role', null,
  'select public.crm_sf_begin_refresh(''b1000000-0000-0000-0000-000000000001'', (select conn_id from public.crm_sf_connections where space_id = ''b1000000-0000-0000-0000-000000000001''), 2, ''aaaaaaaa-0000-4000-8000-000000000001'')::text'), 'false');
select test.check('beginfn_wrong_conn', test.as('service_role', null,
  'select public.crm_sf_begin_refresh(''b1000000-0000-0000-0000-000000000001'', gen_random_uuid(), 1, ''aaaaaaaa-0000-4000-8000-000000000001'')::text'), 'false');
select test.check('beginfn_owner_ok', test.as('service_role', null,
  'select public.crm_sf_begin_refresh(''b1000000-0000-0000-0000-000000000001'', (select conn_id from public.crm_sf_connections where space_id = ''b1000000-0000-0000-0000-000000000001''), 1, ''aaaaaaaa-0000-4000-8000-000000000001'')::text'), 'true');
select test.check('beginfn_twice_blocked', test.as('service_role', null,
  'select public.crm_sf_begin_refresh(''b1000000-0000-0000-0000-000000000001'', (select conn_id from public.crm_sf_connections where space_id = ''b1000000-0000-0000-0000-000000000001''), 1, ''aaaaaaaa-0000-4000-8000-000000000001'')::text'), 'false');
select test.check('beginfn_sent_set', test.pg('select (refresh_sent_at is not null and refresh_sent_at <= now())::text from public.crm_sf_connections where space_id = ''b1000000-0000-0000-0000-000000000001'''), 'true');
-- 送信済みの行には、借りが有効でも渡さない（持ち主も変わらない）
select test.check('sent_row_no_lease', test.as('service_role', null,
  'select public.crm_sf_acquire_refresh_lock(''b1000000-0000-0000-0000-000000000001'', (select conn_id from public.crm_sf_connections where space_id = ''b1000000-0000-0000-0000-000000000001''), 1, ''aaaaaaaa-0000-4000-8000-000000000002'', 30)::text'), 'false');
select test.check('sent_row_state_kept', test.pg('select status || ''/'' || coalesce(last_error_code, ''null'') || ''/'' || (refresh_sent_at is not null)::text || ''/'' || coalesce(refresh_lock_owner::text, ''null'') from public.crm_sf_connections where space_id = ''b1000000-0000-0000-0000-000000000001'''), 'active/null/true/aaaaaaaa-0000-4000-8000-000000000001');
-- 送信済みのまま借りが切れた行は、結果の分からない世代として needs_reauth（refresh_unknown）にし、借りを渡さない
select test.check('sent_expire_lease', test.as('service_role', null,
  'update public.crm_sf_connections set refresh_lock_until = now() - interval ''1 second'' where space_id = ''b1000000-0000-0000-0000-000000000001'''), 'rows:1');
select test.check('sent_expired_begin_false', test.as('service_role', null,
  'select public.crm_sf_begin_refresh(''b1000000-0000-0000-0000-000000000001'', (select conn_id from public.crm_sf_connections where space_id = ''b1000000-0000-0000-0000-000000000001''), 1, ''aaaaaaaa-0000-4000-8000-000000000001'')::text'), 'false');
select test.check('sent_expired_acquire_false', test.as('service_role', null,
  'select public.crm_sf_acquire_refresh_lock(''b1000000-0000-0000-0000-000000000001'', (select conn_id from public.crm_sf_connections where space_id = ''b1000000-0000-0000-0000-000000000001''), 1, ''aaaaaaaa-0000-4000-8000-000000000002'', 30)::text'), 'false');
select test.check('sent_expired_needs_reauth', test.pg('select status || ''/'' || coalesce(last_error_code, ''null'') || ''/'' || (refresh_sent_at is not null)::text || ''/'' || coalesce(refresh_lock_owner::text, ''null'') from public.crm_sf_connections where space_id = ''b1000000-0000-0000-0000-000000000001'''), 'needs_reauth/refresh_unknown/false/null');
select test.check('sent_expired_acquire_after_reauth', test.as('service_role', null,
  'select public.crm_sf_acquire_refresh_lock(''b1000000-0000-0000-0000-000000000001'', (select conn_id from public.crm_sf_connections where space_id = ''b1000000-0000-0000-0000-000000000001''), 1, ''aaaaaaaa-0000-4000-8000-000000000003'', 30)::text'), 'false');
select test.check('sent_reset', test.as('service_role', null,
  'update public.crm_sf_connections set status = ''active'', last_error_code = null, refresh_lock_until = null, refresh_lock_owner = null, refresh_sent_at = null where space_id = ''b1000000-0000-0000-0000-000000000001'''), 'rows:1');
-- 借りが切れていたら印は付けられない
select test.check('beginfn_expired_acquire', test.as('service_role', null,
  'select public.crm_sf_acquire_refresh_lock(''b1000000-0000-0000-0000-000000000001'', (select conn_id from public.crm_sf_connections where space_id = ''b1000000-0000-0000-0000-000000000001''), 1, ''aaaaaaaa-0000-4000-8000-000000000001'', 30)::text'), 'true');
select test.check('beginfn_expired_expire', test.as('service_role', null,
  'update public.crm_sf_connections set refresh_lock_until = now() - interval ''1 second'' where space_id = ''b1000000-0000-0000-0000-000000000001'''), 'rows:1');
select test.check('beginfn_expired_false', test.as('service_role', null,
  'select public.crm_sf_begin_refresh(''b1000000-0000-0000-0000-000000000001'', (select conn_id from public.crm_sf_connections where space_id = ''b1000000-0000-0000-0000-000000000001''), 1, ''aaaaaaaa-0000-4000-8000-000000000001'')::text'), 'false');
select test.check('beginfn_expired_no_sent', test.pg('select status || ''/'' || coalesce(last_error_code, ''null'') || ''/'' || (refresh_sent_at is not null)::text || ''/'' || coalesce(refresh_lock_owner::text, ''null'') from public.crm_sf_connections where space_id = ''b1000000-0000-0000-0000-000000000001'''), 'active/null/false/aaaaaaaa-0000-4000-8000-000000000001');
select test.check('beginfn_reset', test.as('service_role', null,
  'update public.crm_sf_connections set refresh_lock_until = null, refresh_lock_owner = null, refresh_sent_at = null where space_id = ''b1000000-0000-0000-0000-000000000001'''), 'rows:1');
-- 同じ conn_id でも、作り直した行（別の conn_id）には効かない
select test.check('connid_delete_other_conn', test.as('service_role', null,
  'delete from public.crm_sf_connections where space_id = ''b1000000-0000-0000-0000-000000000001'' and conn_id = gen_random_uuid() and token_version = 1'), 'rows:0');
select test.check('col_select_star_wr', test.as('authenticated', :'wr', 'select count(*) from (select * from public.crm_sf_connections) t'), 'error:42501');
select test.check('col_select_star_sadm', test.as('authenticated', :'sadm', 'select count(*) from (select * from public.crm_sf_connections) t'), 'error:42501');
select test.check('col_returning_star_not_reachable', test.as('authenticated', :'wr', 'select to_jsonb(c)::text from public.crm_sf_connections c'), 'error:42501');
select test.check('col_sf_org_id_select_wr', test.as('authenticated', :'wr', 'select sf_org_id from public.crm_sf_connections'), :'SFO1');
select test.check('col_status_select_wr', test.as('authenticated', :'wr', 'select status from public.crm_sf_connections'), 'active');
select test.check('col_public_cols_select_ro', test.as('authenticated', :'ro',
  'select concat_ws(''|'', space_id, org_id, sf_org_id, sf_user_id, instance_url, login_host, status, last_error_code) from public.crm_sf_connections'),
  :'S1' || '|' || :'O1' || '|' || :'SFO1' || '|' || :'SFU1' || '|https://acme.my.salesforce.com|login.salesforce.com|active');
select test.check('col_public_times_select_ro', test.as('authenticated', :'ro',
  'select (connected_at is not null and updated_at is not null and connected_by is null and updated_by is null)::text from public.crm_sf_connections'), 'true');

-- =============================================================================
-- 3) 役割 × 操作の表（crm_sf_connections）
--   読める（app_can_read_crm）: wr・ro・own・sadm・sed。読めない: mem・cl・vd・o2（チェック無し）・mfa（aal1。aal2 なら読める）・anon（42501）。
--   insert / update / delete は authenticated の全員が 42501（表にも列にも権限が無い）。service role は通る。
-- =============================================================================
\set q_sel 'select count(space_id) from public.crm_sf_connections'
\set q_upd 'update public.crm_sf_connections set status = ''needs_reauth'''
\set q_upd_token 'update public.crm_sf_connections set refresh_token_encrypted = ''enc:v1:evil'''
\set q_del 'delete from public.crm_sf_connections'

select test.check('r_wr_select',   test.as('authenticated', :'wr', :'q_sel'), '1');
select test.check('r_ro_select',   test.as('authenticated', :'ro', :'q_sel'), '1');
select test.check('r_own_select',  test.as('authenticated', :'own', :'q_sel'), '1');
select test.check('r_sadm_select', test.as('authenticated', :'sadm', :'q_sel'), '1');
select test.check('r_sed_select',  test.as('authenticated', :'sed', :'q_sel'), '1');
select test.check('r_mem_select',  test.as('authenticated', :'mem', :'q_sel'), '0');
select test.check('r_cl_select',   test.as('authenticated', :'cl', :'q_sel'), '0');
select test.check('r_vd_select',   test.as('authenticated', :'vd', :'q_sel'), '0');
select test.check('r_o2_select',   test.as('authenticated', :'o2', :'q_sel'), '0');
select test.check('r_s2adm_select', test.as('authenticated', :'s2adm', :'q_sel'), '0');
select test.check('r_mfa_select_aal1', test.as('authenticated', :'mfa', :'q_sel'), '0');
select test.check('r_mfa_select_aal2', test.as('authenticated', :'mfa', :'q_sel', 'aal2'), '1');
select test.check('r_anon_select', test.as('anon', null, :'q_sel'), 'error:42501');

create or replace function test.q_ins_authed() returns text language sql as $$
  select test.q_c('b1000000-0000-0000-0000-000000000002', 'a1000000-0000-0000-0000-000000000001', '00D000000000000009', '005000000000000009')
$$;
select test.check('w_wr_insert',   test.as('authenticated', :'wr', test.q_ins_authed()), 'error:42501');
select test.check('w_ro_insert',   test.as('authenticated', :'ro', test.q_ins_authed()), 'error:42501');
select test.check('w_own_insert',  test.as('authenticated', :'own', test.q_ins_authed()), 'error:42501');
select test.check('w_sadm_insert', test.as('authenticated', :'sadm', test.q_ins_authed()), 'error:42501');
select test.check('w_s2adm_insert', test.as('authenticated', :'s2adm', test.q_ins_authed()), 'error:42501');
select test.check('w_madm_insert_aal2', test.as('authenticated', :'madm', test.q_ins_authed(), 'aal2'), 'error:42501');
select test.check('w_mfa_insert_aal2', test.as('authenticated', :'mfa', test.q_ins_authed(), 'aal2'), 'error:42501');
select test.check('w_mem_insert',  test.as('authenticated', :'mem', test.q_ins_authed()), 'error:42501');
select test.check('w_cl_insert',   test.as('authenticated', :'cl', test.q_ins_authed()), 'error:42501');
select test.check('w_vd_insert',   test.as('authenticated', :'vd', test.q_ins_authed()), 'error:42501');
select test.check('w_o2_insert',   test.as('authenticated', :'o2', test.q_ins_authed()), 'error:42501');
select test.check('w_anon_insert', test.as('anon', null, test.q_ins_authed()), 'error:42501');

select test.check('w_wr_update',   test.as('authenticated', :'wr', :'q_upd'), 'error:42501');
select test.check('w_wr_update_token', test.as('authenticated', :'wr', :'q_upd_token'), 'error:42501');
select test.check('w_ro_update',   test.as('authenticated', :'ro', :'q_upd'), 'error:42501');
select test.check('w_own_update',  test.as('authenticated', :'own', :'q_upd'), 'error:42501');
select test.check('w_sadm_update', test.as('authenticated', :'sadm', :'q_upd'), 'error:42501');
select test.check('w_sadm_update_token', test.as('authenticated', :'sadm', :'q_upd_token'), 'error:42501');
select test.check('w_madm_update_aal2', test.as('authenticated', :'madm', :'q_upd', 'aal2'), 'error:42501');
select test.check('w_mfa_update_aal2', test.as('authenticated', :'mfa', :'q_upd', 'aal2'), 'error:42501');
select test.check('w_mem_update',  test.as('authenticated', :'mem', :'q_upd'), 'error:42501');
select test.check('w_cl_update',   test.as('authenticated', :'cl', :'q_upd'), 'error:42501');
select test.check('w_vd_update',   test.as('authenticated', :'vd', :'q_upd'), 'error:42501');
select test.check('w_o2_update',   test.as('authenticated', :'o2', :'q_upd'), 'error:42501');
select test.check('w_anon_update', test.as('anon', null, :'q_upd'), 'error:42501');

select test.check('w_wr_delete',   test.as('authenticated', :'wr', :'q_del'), 'error:42501');
select test.check('w_ro_delete',   test.as('authenticated', :'ro', :'q_del'), 'error:42501');
select test.check('w_own_delete',  test.as('authenticated', :'own', :'q_del'), 'error:42501');
select test.check('w_sadm_delete', test.as('authenticated', :'sadm', :'q_del'), 'error:42501');
select test.check('w_madm_delete_aal2', test.as('authenticated', :'madm', :'q_del', 'aal2'), 'error:42501');
select test.check('w_mfa_delete_aal2', test.as('authenticated', :'mfa', :'q_del', 'aal2'), 'error:42501');
select test.check('w_mem_delete',  test.as('authenticated', :'mem', :'q_del'), 'error:42501');
select test.check('w_cl_delete',   test.as('authenticated', :'cl', :'q_del'), 'error:42501');
select test.check('w_vd_delete',   test.as('authenticated', :'vd', :'q_del'), 'error:42501');
select test.check('w_o2_delete',   test.as('authenticated', :'o2', :'q_del'), 'error:42501');
select test.check('w_anon_delete', test.as('anon', null, :'q_del'), 'error:42501');
select test.check('w_nothing_changed', test.pg('select (select count(*) from public.crm_sf_connections)::text || status || refresh_token_encrypted from public.crm_sf_connections'), '1activeenc:v1:tokenA');

-- service role は insert / update / delete できる（S3 は別の組織 O2。入れて、更新して、消す）
select test.check('sr_insert', test.as('service_role', null, test.q_c(:'S3', :'O2', :'SFO3', :'SFU3')), 'rows:1');
select test.check('sr_select_token', test.as('service_role', null, 'select refresh_token_encrypted from public.crm_sf_connections where space_id = ''b1000000-0000-0000-0000-000000000003'''), 'enc:v1:tokenA');
select test.check('sr_update', test.as('service_role', null,
  'update public.crm_sf_connections set status = ''needs_reauth'', last_error_code = ''invalid_grant'' where space_id = ''b1000000-0000-0000-0000-000000000003'''), 'rows:1');
select test.check('sr_update_seen', test.pg('select status || ''/'' || last_error_code from public.crm_sf_connections where space_id = ''b1000000-0000-0000-0000-000000000003'''), 'needs_reauth/invalid_grant');
select test.check('sr_delete', test.as('service_role', null, 'delete from public.crm_sf_connections where space_id = ''b1000000-0000-0000-0000-000000000003'''), 'rows:1');

-- =============================================================================
-- 4) 制約（service role で入れる。形が悪ければ 23514。通る値は巻き戻して 'ok' を確かめる）
-- =============================================================================
-- sf_org_id: 18 桁・00D で始まる
select test.check('ck_sfo_15_digits',   test.as('service_role', null, test.q_c(:'S2', :'O1', '00D000000000001')), 'error:23514');
select test.check('ck_sfo_15_digit_pad', test.as('service_role', null, test.q_c(:'S2', :'O1', '00D00000000000000')), 'error:23514');
select test.check('ck_sfo_19_digits',   test.as('service_role', null, test.q_c(:'S2', :'O1', '00D0000000000000001')), 'error:23514');
select test.check('ck_sfo_not_00D',     test.as('service_role', null, test.q_c(:'S2', :'O1', '001000000000000001')), 'error:23514');
select test.check('ck_sfo_symbol',      test.as('service_role', null, test.q_c(:'S2', :'O1', '00D00000000000000-')), 'error:23514');
select test.check('ck_sfo_trailing_newline', test.as('service_role', null, test.q_c(:'S2', :'O1', '00D000000000000002' || chr(10))), 'error:23514');
select test.check('ck_sfo_null',        test.pg(format('insert into public.crm_sf_connections (space_id, org_id, sf_user_id, instance_url, login_host, refresh_token_encrypted) values (%L,%L,%L,%L,%L,%L)',
  :'S2', :'O1', :'SFU2', 'https://acme.my.salesforce.com', 'login.salesforce.com', 'enc')), 'error:23502');
-- sf_user_id: 18 桁・005 で始まる
select test.check('ck_sfu_15_digits',   test.as('service_role', null, test.q_c(:'S2', :'O1', :'SFO2', '005000000000001')), 'error:23514');
select test.check('ck_sfu_not_005',     test.as('service_role', null, test.q_c(:'S2', :'O1', :'SFO2', '001000000000000001')), 'error:23514');
select test.check('ck_sfu_19_digits',   test.as('service_role', null, test.q_c(:'S2', :'O1', :'SFO2', '0050000000000000001')), 'error:23514');
select test.check('ck_sfu_trailing_newline', test.as('service_role', null, test.q_c(:'S2', :'O1', :'SFO2', '005000000000000002' || chr(10))), 'error:23514');
-- status
select test.check('ck_status_x',        test.as('service_role', null, test.q_c(:'S2', :'O1', :'SFO2', :'SFU2', 'https://acme.my.salesforce.com', 'login.salesforce.com', 'enc', 'x')), 'error:23514');
select test.check('ck_status_needs_reauth_ok', test.pg('select test.rolled_back(' || quote_literal(test.q_c(:'S2', :'O1', :'SFO2', :'SFU2', 'https://acme.my.salesforce.com', 'login.salesforce.com', 'enc', 'needs_reauth')) || ')'), 'ok');
-- instance_url: https の salesforce.com だけ
select test.check('ck_inst_http',       test.as('service_role', null, test.q_c(:'S2', :'O1', :'SFO2', :'SFU2', 'http://acme.my.salesforce.com')), 'error:23514');
select test.check('ck_inst_evil',       test.as('service_role', null, test.q_c(:'S2', :'O1', :'SFO2', :'SFU2', 'https://evil.com')), 'error:23514');
select test.check('ck_inst_suffix_trick', test.as('service_role', null, test.q_c(:'S2', :'O1', :'SFO2', :'SFU2', 'https://x.salesforce.com.evil.com')), 'error:23514');
select test.check('ck_inst_prefix_trick', test.as('service_role', null, test.q_c(:'S2', :'O1', :'SFO2', :'SFU2', 'https://evilsalesforce.com')), 'error:23514');
select test.check('ck_inst_path',       test.as('service_role', null, test.q_c(:'S2', :'O1', :'SFO2', :'SFU2', 'https://acme.my.salesforce.com/path')), 'error:23514');
select test.check('ck_inst_userinfo',   test.as('service_role', null, test.q_c(:'S2', :'O1', :'SFO2', :'SFU2', 'https://evil.com@acme.my.salesforce.com')), 'error:23514');
select test.check('ck_inst_trailing_newline', test.as('service_role', null, test.q_c(:'S2', :'O1', :'SFO2', :'SFU2', 'https://acme.my.salesforce.com' || chr(10))), 'error:23514');
select test.check('ck_inst_ok',         test.pg('select test.rolled_back(' || quote_literal(test.q_c(:'S2', :'O1', :'SFO2', :'SFU2', 'https://acme--dev.sandbox.my.salesforce.com')) || ')'), 'ok');
-- login_host: login / test / 自社ドメイン（.my.salesforce.com）だけ
select test.check('ck_host_evil',       test.as('service_role', null, test.q_c(:'S2', :'O1', :'SFO2', :'SFU2', 'https://acme.my.salesforce.com', 'evil.com')), 'error:23514');
select test.check('ck_host_suffix_trick', test.as('service_role', null, test.q_c(:'S2', :'O1', :'SFO2', :'SFU2', 'https://acme.my.salesforce.com', 'x.my.salesforce.com.evil.com')), 'error:23514');
select test.check('ck_host_port',       test.as('service_role', null, test.q_c(:'S2', :'O1', :'SFO2', :'SFU2', 'https://acme.my.salesforce.com', 'login.salesforce.com:443')), 'error:23514');
select test.check('ck_host_scheme',     test.as('service_role', null, test.q_c(:'S2', :'O1', :'SFO2', :'SFU2', 'https://acme.my.salesforce.com', 'https://login.salesforce.com')), 'error:23514');
select test.check('ck_host_trailing_newline', test.as('service_role', null, test.q_c(:'S2', :'O1', :'SFO2', :'SFU2', 'https://acme.my.salesforce.com', 'login.salesforce.com' || chr(10))), 'error:23514');
select test.check('ck_host_login_ok',   test.pg('select test.rolled_back(' || quote_literal(test.q_c(:'S2', :'O1', :'SFO2', :'SFU2', 'https://acme.my.salesforce.com', 'login.salesforce.com')) || ')'), 'ok');
select test.check('ck_host_test_ok',    test.pg('select test.rolled_back(' || quote_literal(test.q_c(:'S2', :'O1', :'SFO2', :'SFU2', 'https://acme.my.salesforce.com', 'test.salesforce.com')) || ')'), 'ok');
select test.check('ck_host_my_ok',      test.pg('select test.rolled_back(' || quote_literal(test.q_c(:'S2', :'O1', :'SFO2', :'SFU2', 'https://acme.my.salesforce.com', 'acme.my.salesforce.com')) || ')'), 'ok');
select test.check('ck_host_sandbox_ok', test.pg('select test.rolled_back(' || quote_literal(test.q_c(:'S2', :'O1', :'SFO2', :'SFU2', 'https://acme.my.salesforce.com', 'acme--dev.sandbox.my.salesforce.com')) || ')'), 'ok');
-- refresh_token_encrypted: 空は断る
select test.check('ck_token_empty',     test.as('service_role', null, test.q_c(:'S2', :'O1', :'SFO2', :'SFU2', 'https://acme.my.salesforce.com', 'login.salesforce.com', '')), 'error:23514');
select test.check('ck_token_null',      test.pg(format('insert into public.crm_sf_connections (space_id, org_id, sf_org_id, sf_user_id, instance_url, login_host) values (%L,%L,%L,%L,%L,%L)',
  :'S2', :'O1', :'SFO2', :'SFU2', 'https://acme.my.salesforce.com', 'login.salesforce.com')), 'error:23502');
-- last_error_code: 小文字と _ だけ・40 字まで
select test.check('ck_error_code_bad', test.pg(format('update public.crm_sf_connections set last_error_code = %L', 'Bad Code')), 'error:23514');
select test.check('ck_error_code_long', test.pg(format('update public.crm_sf_connections set last_error_code = %L', repeat('a', 41))), 'error:23514');
select test.check('ck_error_code_ok', test.pg('select test.rolled_back(''update public.crm_sf_connections set last_error_code = ''''invalid_grant'''''')'), 'ok');
select test.check('ck_nothing_inserted', test.pg('select count(*) from public.crm_sf_connections'), '1');

-- =============================================================================
-- 5) unique (org_id, sf_org_id)・space_id が主キー・crm_touch
-- =============================================================================
-- 同じ組織の別 space（S2）に同じ SF 組織は入らない。別の組織（S3・O2）なら入る
select test.check('uq_same_org_other_space', test.as('service_role', null, test.q_c(:'S2', :'O1', :'SFO1', :'SFU2')), 'error:23505');
select test.check('uq_other_org_ok', test.as('service_role', null, test.q_c(:'S3', :'O2', :'SFO1', :'SFU2')), 'rows:1');
select test.check('uq_other_sf_org_same_org_ok', test.pg('select test.rolled_back(' || quote_literal(test.q_c(:'S2', :'O1', :'SFO2', :'SFU2')) || ')'), 'ok');
-- space_id は主キー: 同じ space に 2 行目は入らない
select test.check('pk_same_space_second_row', test.as('service_role', null, test.q_c(:'S1', :'O1', :'SFO2', :'SFU2')), 'error:23505');
select test.check('pk_same_space_same_sf_org', test.as('service_role', null, test.q_c(:'S1', :'O1', :'SFO1', :'SFU1')), 'error:23505');
-- 外部キー: space と org の組み合わせが違えば 23503
select test.check('fk_wrong_org_for_space', test.as('service_role', null, test.q_c(:'S2', :'O2', :'SFO2', :'SFU2')), 'error:23503');
select test.check('fk_missing_space', test.as('service_role', null, test.q_c('b1000000-0000-0000-0000-0000000009ff', :'O1', :'SFO2', :'SFU2')), 'error:23503');
-- crm_touch: space_id / org_id は書き換えられない（service role でも postgres でも 42501）
select test.check('touch_space_id_service_role', test.as('service_role', null,
  'update public.crm_sf_connections set space_id = ''b1000000-0000-0000-0000-000000000002'' where space_id = ''b1000000-0000-0000-0000-000000000001'''), 'error:42501');
select test.check('touch_org_id_service_role', test.as('service_role', null,
  'update public.crm_sf_connections set org_id = ''a1000000-0000-0000-0000-000000000002'' where space_id = ''b1000000-0000-0000-0000-000000000001'''), 'error:42501');
select test.check('touch_space_id_postgres', test.pg(
  'update public.crm_sf_connections set space_id = ''b1000000-0000-0000-0000-000000000002'' where space_id = ''b1000000-0000-0000-0000-000000000001'''), 'error:42501');
select test.check('touch_org_id_postgres', test.pg(
  'update public.crm_sf_connections set org_id = ''a1000000-0000-0000-0000-000000000002'' where space_id = ''b1000000-0000-0000-0000-000000000001'''), 'error:42501');
-- updated_at が進み、updated_by が入る（service role の更新は誰も指さない → null）
select test.check('touch_update_ok', test.as('service_role', null,
  'update public.crm_sf_connections set last_error_code = ''rate_limited'' where space_id = ''b1000000-0000-0000-0000-000000000001'''), 'rows:1');
select test.check('touch_updated_at_moved', test.pg('select (updated_at > connected_at)::text from public.crm_sf_connections where space_id = ''b1000000-0000-0000-0000-000000000001'''), 'true');
select test.check('touch_updated_by_null', test.pg('select coalesce(updated_by::text, ''NULL'') from public.crm_sf_connections where space_id = ''b1000000-0000-0000-0000-000000000001'''), 'NULL');
select test.check('touch_clear_error', test.as('service_role', null,
  'update public.crm_sf_connections set last_error_code = null where space_id = ''b1000000-0000-0000-0000-000000000001'''), 'rows:1');
select test.check('uq_s3_cleanup', test.as('service_role', null, 'delete from public.crm_sf_connections where space_id = ''b1000000-0000-0000-0000-000000000003'''), 'rows:1');

-- =============================================================================
-- 6) change_log: refresh_token_encrypted は [redacted]（追加・更新の両方。平文は残らない）
-- =============================================================================
select test.check('cl_insert_logged', test.pg('select (count(*) >= 1)::text from public.change_log where table_name = ''crm_sf_connections'' and op = ''I'''), 'true');
select test.check('cl_update_token', test.as('service_role', null,
  'update public.crm_sf_connections set refresh_token_encrypted = ''enc:v1:tokenROTATED'' where space_id = ''b1000000-0000-0000-0000-000000000001'''), 'rows:1');
select test.check('cl_update_logged_redacted', test.pg(
  'select (count(*) >= 1)::text from public.change_log where table_name = ''crm_sf_connections'' and op = ''U'' and new_row ->> ''refresh_token_encrypted'' = ''[redacted]'''), 'true');
select test.check('cl_insert_redacted', test.pg(
  'select (count(*) >= 1)::text from public.change_log where table_name = ''crm_sf_connections'' and op = ''I'' and new_row ->> ''refresh_token_encrypted'' = ''[redacted]'''), 'true');
select test.check('cl_old_row_redacted', test.pg(
  'select (count(*) >= 1)::text from public.change_log where table_name = ''crm_sf_connections'' and op = ''U'' and old_row ->> ''refresh_token_encrypted'' = ''[redacted]'''), 'true');
select test.check('cl_no_unredacted_token', test.pg(
  'select count(*) from public.change_log where table_name = ''crm_sf_connections'' and ((new_row ? ''refresh_token_encrypted'' and new_row ->> ''refresh_token_encrypted'' <> ''[redacted]'') or (old_row ? ''refresh_token_encrypted'' and old_row ->> ''refresh_token_encrypted'' <> ''[redacted]''))'), '0');
select test.check('cl_no_plaintext_anywhere', test.pg(
  'select count(*) from public.change_log where table_name in (''crm_sf_connections'', ''crm_sf_user_map'') and (coalesce(new_row::text, '''') like ''%enc:v1:%'' or coalesce(old_row::text, '''') like ''%enc:v1:%'')'), '0');
select test.check('cl_delete_redacted', test.pg(
  'select (count(*) >= 1 and count(*) filter (where old_row ->> ''refresh_token_encrypted'' is distinct from ''[redacted]'') = 0)::text from public.change_log where table_name = ''crm_sf_connections'' and op = ''D'''), 'true');

-- =============================================================================
-- 7) 削除の連鎖
--   space を消すと接続と人の対応も消える。connected_by の人を auth.users から消すと connected_by は null になる
--   （人の対応の行は user_id の人が消えると一緒に消える）
-- =============================================================================
\set X 'b3000000-0000-0000-0000-000000000001'
\set Y 'b3000000-0000-0000-0000-000000000002'
\set UX 'c1000000-0000-0000-0000-000000000101'
select test.check('cas_setup_user', test.pg(format('insert into auth.users (id, email) values (%L, ''cas@example.invalid'')', :'UX')), 'rows:1');
select test.check('cas_setup_spaces', test.pg(format(
  'insert into public.spaces (id, org_id, type, name) values (%L,%L,''project'',''消す1''),(%L,%L,''project'',''消す2'')', :'X', :'O1', :'Y', :'O1')), 'rows:2');
select test.check('cas_setup_conn_x', test.as('service_role', null, test.q_c(:'X', :'O1', '00D000000000000011', '005000000000000011')), 'rows:1');
select test.check('cas_setup_map_x', test.as('service_role', null, format(
  'insert into public.crm_sf_user_map (space_id, org_id, user_id, sf_user_id) values (%L,%L,%L,%L)', :'X', :'O1', :'UX', '005000000000000011')), 'rows:1');
select test.check('cas_setup_conn_y', test.pg(format(
  'insert into public.crm_sf_connections (space_id, org_id, sf_org_id, sf_user_id, instance_url, login_host, refresh_token_encrypted, connected_by, updated_by) values (%L,%L,%L,%L,%L,%L,%L,%L,%L)',
  :'Y', :'O1', '00D000000000000012', '005000000000000012', 'https://acme.my.salesforce.com', 'login.salesforce.com', 'enc:v1:y', :'UX', :'UX')), 'rows:1');
select test.check('cas_setup_map_y', test.as('service_role', null, format(
  'insert into public.crm_sf_user_map (space_id, org_id, user_id, sf_user_id, updated_by) values (%L,%L,%L,%L,%L)', :'Y', :'O1', :'UX', '005000000000000012', :'UX')), 'rows:1');
select test.check('cas_connected_by_set', test.pg(format('select connected_by::text from public.crm_sf_connections where space_id = %L', :'Y')), :'UX');
-- 人を消す: connected_by・updated_by は null、人の対応の行は消える。接続の行は残る
select test.check('cas_user_delete', test.pg(format('delete from auth.users where id = %L', :'UX')), 'rows:1');
select test.check('cas_connected_by_null', test.pg(format(
  'select coalesce(connected_by::text, ''NULL'') || ''/'' || coalesce(updated_by::text, ''NULL'') from public.crm_sf_connections where space_id = %L', :'Y')), 'NULL/NULL');
select test.check('cas_connection_stays_after_user_delete', test.pg(format('select count(*) from public.crm_sf_connections where space_id = %L', :'Y')), '1');
select test.check('cas_map_gone_with_user', test.pg(format('select count(*) from public.crm_sf_user_map where user_id = %L', :'UX')), '0');
-- space を消す: 接続と人の対応も消える
select test.check('cas_space_x_delete', test.pg(format('delete from public.spaces where id = %L', :'X')), 'rows:1');
select test.check('cas_conn_x_gone', test.pg(format('select count(*) from public.crm_sf_connections where space_id = %L', :'X')), '0');
select test.check('cas_map_x_gone', test.pg(format('select count(*) from public.crm_sf_user_map where space_id = %L', :'X')), '0');
select test.check('cas_space_y_delete', test.pg(format('delete from public.spaces where id = %L', :'Y')), 'rows:1');
select test.check('cas_conn_y_gone', test.pg(format('select count(*) from public.crm_sf_connections where space_id = %L', :'Y')), '0');
-- 組織を消しても止まらない（消す組織に接続を入れて確かめる）
select test.check('cas_org_setup', test.pg(format($q$
  insert into public.organizations (id, name) values (%1$L, '消す組織');
  insert into public.spaces (id, org_id, type, name) values (%2$L, %1$L, 'project', '消す営業')
  $q$, 'a1000000-0000-0000-0000-000000000009', 'b3000000-0000-0000-0000-000000000009')), 'rows:1');
select test.check('cas_org_conn', test.as('service_role', null, test.q_c('b3000000-0000-0000-0000-000000000009', 'a1000000-0000-0000-0000-000000000009', '00D000000000000019', '005000000000000019')), 'rows:1');
select test.check('cas_org_delete', test.pg('delete from public.organizations where id = ''a1000000-0000-0000-0000-000000000009'''), 'rows:1');
select test.check('cas_org_conn_gone', test.pg('select count(*) from public.crm_sf_connections where org_id = ''a1000000-0000-0000-0000-000000000009'''), '0');

-- =============================================================================
-- 8) crm_sf_user_map
--   読めるのは CRM を読める人だけ。authenticated は書けない。service role は書ける。
--   (space_id, user_id) が主キー・(space_id, sf_user_id) が unique・sf_user_id は 005 で始まる 18 桁
-- =============================================================================
\set q_msel 'select count(space_id) from public.crm_sf_user_map'
select test.check('m_wr_select',   test.as('authenticated', :'wr', :'q_msel'), '1');
select test.check('m_ro_select',   test.as('authenticated', :'ro', :'q_msel'), '1');
select test.check('m_own_select',  test.as('authenticated', :'own', :'q_msel'), '1');
select test.check('m_sadm_select', test.as('authenticated', :'sadm', :'q_msel'), '1');
select test.check('m_sed_select',  test.as('authenticated', :'sed', :'q_msel'), '1');
select test.check('m_mem_select',  test.as('authenticated', :'mem', :'q_msel'), '0');
select test.check('m_cl_select',   test.as('authenticated', :'cl', :'q_msel'), '0');
select test.check('m_vd_select',   test.as('authenticated', :'vd', :'q_msel'), '0');
select test.check('m_o2_select',   test.as('authenticated', :'o2', :'q_msel'), '0');
select test.check('m_mfa_select_aal1', test.as('authenticated', :'mfa', :'q_msel'), '0');
select test.check('m_mfa_select_aal2', test.as('authenticated', :'mfa', :'q_msel', 'aal2'), '1');
select test.check('m_anon_select', test.as('anon', null, :'q_msel'), 'error:42501');
select test.check('m_select_star_wr', test.as('authenticated', :'wr', 'select count(*) from (select * from public.crm_sf_user_map) t'), '1');

create or replace function test.q_m(p_space text, p_org text, p_user text, p_sfu text) returns text language sql as $$
  select format('insert into public.crm_sf_user_map (space_id, org_id, user_id, sf_user_id) values (%L,%L,%L,%L)', p_space, p_org, p_user, p_sfu)
$$;
select test.check('mw_wr_insert',   test.as('authenticated', :'wr', test.q_m(:'S1', :'O1', :'ro', :'SFU2')), 'error:42501');
select test.check('mw_own_insert',  test.as('authenticated', :'own', test.q_m(:'S1', :'O1', :'ro', :'SFU2')), 'error:42501');
select test.check('mw_sadm_insert', test.as('authenticated', :'sadm', test.q_m(:'S1', :'O1', :'ro', :'SFU2')), 'error:42501');
select test.check('mw_madm_insert_aal2', test.as('authenticated', :'madm', test.q_m(:'S1', :'O1', :'ro', :'SFU2'), 'aal2'), 'error:42501');
select test.check('mw_mfa_insert_aal2', test.as('authenticated', :'mfa', test.q_m(:'S1', :'O1', :'ro', :'SFU2'), 'aal2'), 'error:42501');
select test.check('mw_mem_insert',  test.as('authenticated', :'mem', test.q_m(:'S1', :'O1', :'ro', :'SFU2')), 'error:42501');
select test.check('mw_cl_insert',   test.as('authenticated', :'cl', test.q_m(:'S1', :'O1', :'ro', :'SFU2')), 'error:42501');
select test.check('mw_o2_insert',   test.as('authenticated', :'o2', test.q_m(:'S1', :'O1', :'ro', :'SFU2')), 'error:42501');
select test.check('mw_anon_insert', test.as('anon', null, test.q_m(:'S1', :'O1', :'ro', :'SFU2')), 'error:42501');
select test.check('mw_wr_update',   test.as('authenticated', :'wr', 'update public.crm_sf_user_map set sf_user_id = ''005000000000000099'''), 'error:42501');
select test.check('mw_sadm_update', test.as('authenticated', :'sadm', 'update public.crm_sf_user_map set sf_user_id = ''005000000000000099'''), 'error:42501');
select test.check('mw_madm_update_aal2', test.as('authenticated', :'madm', 'update public.crm_sf_user_map set sf_user_id = ''005000000000000099''', 'aal2'), 'error:42501');
select test.check('mw_wr_delete',   test.as('authenticated', :'wr', 'delete from public.crm_sf_user_map'), 'error:42501');
select test.check('mw_sadm_delete', test.as('authenticated', :'sadm', 'delete from public.crm_sf_user_map'), 'error:42501');
select test.check('mw_madm_delete_aal2', test.as('authenticated', :'madm', 'delete from public.crm_sf_user_map', 'aal2'), 'error:42501');
select test.check('mw_anon_delete', test.as('anon', null, 'delete from public.crm_sf_user_map'), 'error:42501');
select test.check('mw_unchanged', test.pg('select count(*)::text || min(sf_user_id) from public.crm_sf_user_map'), '1' || :'SFU1');

select test.check('ms_insert',        test.as('service_role', null, test.q_m(:'S1', :'O1', :'ro', :'SFU2')), 'rows:1');
select test.check('ms_update',        test.as('service_role', null, format('update public.crm_sf_user_map set sf_user_id = %L where user_id = %L', :'SFU3', :'ro')), 'rows:1');
select test.check('ms_update_touch_space', test.as('service_role', null, format('update public.crm_sf_user_map set space_id = %L where user_id = %L', :'S2', :'ro')), 'error:42501');
select test.check('ms_delete',        test.as('service_role', null, format('delete from public.crm_sf_user_map where user_id = %L', :'ro')), 'rows:1');
select test.check('ms_bad_sf_user_15', test.as('service_role', null, test.q_m(:'S1', :'O1', :'ro', '005000000000001')), 'error:23514');
select test.check('ms_bad_sf_user_prefix', test.as('service_role', null, test.q_m(:'S1', :'O1', :'ro', '001000000000000002')), 'error:23514');
select test.check('ms_bad_sf_user_newline', test.as('service_role', null, test.q_m(:'S1', :'O1', :'ro', :'SFU2' || chr(10))), 'error:23514');
select test.check('ms_dup_sf_user', test.as('service_role', null, test.q_m(:'S1', :'O1', :'ro', :'SFU1')), 'error:23505');
select test.check('ms_dup_user', test.as('service_role', null, test.q_m(:'S1', :'O1', :'wr', :'SFU2')), 'error:23505');
select test.check('ms_same_sf_user_other_space_ok', test.as('service_role', null, test.q_m(:'S2', :'O1', :'wr', :'SFU1')), 'rows:1');
select test.check('ms_wrong_org', test.as('service_role', null, test.q_m(:'S1', :'O2', :'ro', :'SFU2')), 'error:23503');
select test.check('ms_missing_user', test.as('service_role', null, test.q_m(:'S1', :'O1', 'c1000000-0000-0000-0000-0000000009ff', :'SFU2')), 'error:23503');
select test.check('ms_cl_logged', test.pg('select (count(*) >= 1)::text from public.change_log where table_name = ''crm_sf_user_map'''), 'true');

-- =============================================================================
-- 9) 表と列の権限・publication・カタログの検査
-- =============================================================================
select test.check('tp_conn_select_table',  test.tbl_priv('authenticated', 'public.crm_sf_connections', 'select'), 'false');
select test.check('tp_conn_insert_table',  test.tbl_priv('authenticated', 'public.crm_sf_connections', 'insert'), 'false');
select test.check('tp_conn_update_table',  test.tbl_priv('authenticated', 'public.crm_sf_connections', 'update'), 'false');
select test.check('tp_conn_delete_table',  test.tbl_priv('authenticated', 'public.crm_sf_connections', 'delete'), 'false');
select test.check('tp_map_select_table',   test.tbl_priv('authenticated', 'public.crm_sf_user_map', 'select'), 'false');
select test.check('tp_map_insert_table',   test.tbl_priv('authenticated', 'public.crm_sf_user_map', 'insert'), 'false');
select test.check('tp_map_update_table',   test.tbl_priv('authenticated', 'public.crm_sf_user_map', 'update'), 'false');
select test.check('tp_map_delete_table',   test.tbl_priv('authenticated', 'public.crm_sf_user_map', 'delete'), 'false');
select test.check('tp_conn_token_select',  test.col_priv('authenticated', 'public.crm_sf_connections', 'refresh_token_encrypted', 'select'), 'false');
select test.check('tp_conn_token_insert',  test.col_priv('authenticated', 'public.crm_sf_connections', 'refresh_token_encrypted', 'insert'), 'false');
select test.check('tp_conn_token_update',  test.col_priv('authenticated', 'public.crm_sf_connections', 'refresh_token_encrypted', 'update'), 'false');
select test.check('tp_conn_version_select', test.col_priv('authenticated', 'public.crm_sf_connections', 'token_version', 'select'), 'false');
select test.check('tp_conn_version_update', test.col_priv('authenticated', 'public.crm_sf_connections', 'token_version', 'update'), 'false');
select test.check('tp_conn_version_insert', test.col_priv('authenticated', 'public.crm_sf_connections', 'token_version', 'insert'), 'false');
select test.check('tp_conn_lock_select',    test.col_priv('authenticated', 'public.crm_sf_connections', 'refresh_lock_until', 'select'), 'false');
select test.check('tp_conn_lock_update',    test.col_priv('authenticated', 'public.crm_sf_connections', 'refresh_lock_until', 'update'), 'false');
select test.check('tp_conn_lock_insert',    test.col_priv('authenticated', 'public.crm_sf_connections', 'refresh_lock_until', 'insert'), 'false');
select test.check('tp_conn_connid_select',  test.col_priv('authenticated', 'public.crm_sf_connections', 'conn_id', 'select'), 'false');
select test.check('tp_conn_connid_update',  test.col_priv('authenticated', 'public.crm_sf_connections', 'conn_id', 'update'), 'false');
select test.check('tp_conn_connid_insert',  test.col_priv('authenticated', 'public.crm_sf_connections', 'conn_id', 'insert'), 'false');
select test.check('tp_conn_owner_select',   test.col_priv('authenticated', 'public.crm_sf_connections', 'refresh_lock_owner', 'select'), 'false');
select test.check('tp_conn_owner_update',   test.col_priv('authenticated', 'public.crm_sf_connections', 'refresh_lock_owner', 'update'), 'false');
select test.check('tp_conn_owner_insert',   test.col_priv('authenticated', 'public.crm_sf_connections', 'refresh_lock_owner', 'insert'), 'false');
select test.check('tp_conn_sent_select',    test.col_priv('authenticated', 'public.crm_sf_connections', 'refresh_sent_at', 'select'), 'false');
select test.check('tp_conn_sent_update',    test.col_priv('authenticated', 'public.crm_sf_connections', 'refresh_sent_at', 'update'), 'false');
select test.check('tp_conn_sent_insert',    test.col_priv('authenticated', 'public.crm_sf_connections', 'refresh_sent_at', 'insert'), 'false');
select test.check('tp_conn_status_select', test.col_priv('authenticated', 'public.crm_sf_connections', 'status', 'select'), 'true');
select test.check('tp_conn_sf_org_select', test.col_priv('authenticated', 'public.crm_sf_connections', 'sf_org_id', 'select'), 'true');
select test.check('tp_conn_status_update', test.col_priv('authenticated', 'public.crm_sf_connections', 'status', 'update'), 'false');
select test.check('tp_conn_status_insert', test.col_priv('authenticated', 'public.crm_sf_connections', 'status', 'insert'), 'false');
select test.check('tp_conn_space_insert',  test.col_priv('authenticated', 'public.crm_sf_connections', 'space_id', 'insert'), 'false');
select test.check('tp_map_sf_user_select', test.col_priv('authenticated', 'public.crm_sf_user_map', 'sf_user_id', 'select'), 'true');
select test.check('tp_map_sf_user_update', test.col_priv('authenticated', 'public.crm_sf_user_map', 'sf_user_id', 'update'), 'false');
select test.check('tp_map_sf_user_insert', test.col_priv('authenticated', 'public.crm_sf_user_map', 'sf_user_id', 'insert'), 'false');
select test.check('tp_conn_columns_no_secret', (select coalesce(string_agg(a.attname, ',' order by a.attnum), '')
  from pg_attribute a where a.attrelid = to_regclass('public.crm_sf_connections') and a.attnum > 0 and not a.attisdropped
   and has_column_privilege('authenticated', a.attrelid, a.attnum, 'select') and a.attname <> 'space_id'
   and a.attname !~ '^(org_id|sf_org_id|sf_user_id|instance_url|login_host|status|last_error_code|connected_by|connected_at|updated_at|updated_by)$'), '');
select test.check('tp_conn_anon_none', (select coalesce(has_any_column_privilege('anon', to_regclass('public.crm_sf_connections'), 'select,insert,update')::text, 'missing')), 'false');
select test.check('tp_map_anon_none',  (select coalesce(has_any_column_privilege('anon', to_regclass('public.crm_sf_user_map'), 'select,insert,update')::text, 'missing')), 'false');
select test.check('tp_conn_anon_table', test.tbl_priv('anon', 'public.crm_sf_connections', 'select'), 'false');
select test.check('tp_map_anon_table',  test.tbl_priv('anon', 'public.crm_sf_user_map', 'select'), 'false');
select test.check('tp_conn_service_role_writes', (test.tbl_priv('service_role', 'public.crm_sf_connections', 'insert') = 'true'
  and test.tbl_priv('service_role', 'public.crm_sf_connections', 'update') = 'true'
  and test.tbl_priv('service_role', 'public.crm_sf_connections', 'delete') = 'true')::text, 'true');
select test.check('tp_map_service_role_writes', (test.tbl_priv('service_role', 'public.crm_sf_user_map', 'insert') = 'true'
  and test.tbl_priv('service_role', 'public.crm_sf_user_map', 'update') = 'true'
  and test.tbl_priv('service_role', 'public.crm_sf_user_map', 'delete') = 'true')::text, 'true');
-- Realtime の publication に入れない
select test.check('pub_not_in_realtime', (select count(*)::text from pg_publication_tables
  where pubname = 'supabase_realtime' and schemaname = 'public' and tablename in ('crm_sf_connections', 'crm_sf_user_map')), '0');
select test.check('pub_not_in_any', (select count(*)::text from pg_publication_tables
  where schemaname = 'public' and tablename in ('crm_sf_connections', 'crm_sf_user_map')), '0');
-- 表の決まり
select test.check('cat_conn_policies', (select coalesce(string_agg(policyname || '/' || permissive, ',' order by policyname), '')
  from pg_policies where tablename = 'crm_sf_connections'),
  'crm_sf_connections_delete/PERMISSIVE,crm_sf_connections_insert/PERMISSIVE,crm_sf_connections_select/PERMISSIVE,crm_sf_connections_update/PERMISSIVE,mfa_required_when_enrolled/RESTRICTIVE');
select test.check('cat_map_policies', (select coalesce(string_agg(policyname || '/' || permissive, ',' order by policyname), '')
  from pg_policies where tablename = 'crm_sf_user_map'),
  'crm_sf_user_map_delete/PERMISSIVE,crm_sf_user_map_insert/PERMISSIVE,crm_sf_user_map_select/PERMISSIVE,crm_sf_user_map_update/PERMISSIVE,mfa_required_when_enrolled/RESTRICTIVE');
select test.check('cat_triggers', (select string_agg(c.relname || ':' || t.tgname, ',' order by c.relname, t.tgname)
  from pg_trigger t join pg_class c on c.oid = t.tgrelid
  where c.relname in ('crm_sf_connections', 'crm_sf_user_map') and not t.tgisinternal and t.tgname in ('crm_touch')),
  'crm_sf_connections:crm_touch,crm_sf_user_map:crm_touch');
select test.check('cat_change_log_trigger', (select count(*)::text from pg_trigger t join pg_proc f on f.oid = t.tgfoid
  where t.tgrelid in (to_regclass('public.crm_sf_connections'), to_regclass('public.crm_sf_user_map')) and not t.tgisinternal and f.proname = 'change_log_capture'), '2');
select test.check('cat_no_view_over_tables', (select count(*)::text from pg_depend d join pg_rewrite r on r.oid = d.objid join pg_class v on v.oid = r.ev_class
  where d.refobjid in (to_regclass('public.crm_sf_connections'), to_regclass('public.crm_sf_user_map')) and v.relkind in ('v', 'm')), '0');
select test.check('cat_conn_constraints', (select string_agg(conname || ':' || contype::text, ',' order by conname) from pg_constraint
  where conrelid = to_regclass('public.crm_sf_connections') and contype in ('f', 'u', 'c', 'p')),
  'crm_sf_connections_connected_by_fkey:f,crm_sf_connections_instance_url_check:c,crm_sf_connections_last_error_code_check:c,crm_sf_connections_login_host_check:c,crm_sf_connections_org_sf_org_key:u,crm_sf_connections_pkey:p,crm_sf_connections_sf_org_id_check:c,crm_sf_connections_sf_user_id_check:c,crm_sf_connections_space_fkey:f,crm_sf_connections_status_check:c,crm_sf_connections_token_check:c,crm_sf_connections_updated_by_fkey:f');
select test.check('cat_assert_fn_ok', test.pg('select public.crm_assert_catalog()::text'), '');

-- =============================================================================
-- 集計
-- =============================================================================
\echo CRM SF CONNECTIONS CHECKS DONE
