-- =============================================================================
-- CRM PR5（*_crm_leads.sql）の挙動検証
-- 前提: run_crm_leads.sh が migrations（RED=1 のときは本 migration を除く）と
--   crm_access_accounts_seed.sql（PR1 と同じ人物・組織・space）を流し終えている。
--   psql の変数 target_migration に本 migration のパスが入っている（RED=1 のときは /dev/null）。
-- 出力: PASS[label] / FAIL[label]（ハーネスが数える）。
--   本 migration が無いときに途中で止まらないよう、リード・リード状況・変換に触る文はすべて test.as / test.pg を通す
--   （失敗は 'error:<SQLSTATE>' の文字列で返る）。
--
-- 節:
--   1) 準備（チェックの行・CRM の有効化・取引先）
--   2) リード状況の初期値（4 つ・属性・冪等・手直しを上書きしない）
--   3) 役割 × 操作の表（リード。削除は付けられる人で編集のチェックもある人）と状況表の読み書き
--   4) 表の決まり（必須・既定の状況・取引開始済みの状況は手で付けられない・列の grant）
--   5) 活動の who にリードを付ける（同じ space だけ・who は 1 つ）
--   6) 変換（新規取引先＋商談 / 既存取引先・商談なし / 失敗で何も残らない / 2 回目は 22023 / 変換済みは更新できない）
--   7) 変換の権限（見るだけ・チェック無し・相手先・別組織・anon・二要素認証・_as と _impl）
--   8) 外部キー（変換先を消したら空になる・リードを消したら活動も消える・space の削除）
--   9) すでに有効な space への後追い投入（migration の再適用）
--  10) 関数・表・列の権限とカタログの検査
--  （同時に 2 回押したときはハーネスが 2 つの接続で確かめる: conc_*）
-- =============================================================================
set client_min_messages = notice;

\set O1 'a1000000-0000-0000-0000-000000000001'
\set O2 'a1000000-0000-0000-0000-000000000002'
\set S1 'b1000000-0000-0000-0000-000000000001'
\set S2 'b1000000-0000-0000-0000-000000000002'
\set S3 'b1000000-0000-0000-0000-000000000003'
\set S5 'b1000000-0000-0000-0000-000000000005'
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
\set A1 'e1000000-0000-0000-0000-000000000001'
\set A3 'e1000000-0000-0000-0000-000000000003'
\set A4 'e1000000-0000-0000-0000-000000000004'
\set L1 '71000000-0000-0000-0000-000000000001'
\set L2 '71000000-0000-0000-0000-000000000002'
\set L3 '71000000-0000-0000-0000-000000000003'
\set L4 '71000000-0000-0000-0000-000000000004'
\set L5 '71000000-0000-0000-0000-000000000005'
\set L6 '71000000-0000-0000-0000-000000000006'
\set L9 '71000000-0000-0000-0000-000000000009'
\set LX '71000000-0000-0000-0000-0000000000f2'
\set T1 '92000000-0000-0000-0000-000000000001'
\set T2 '92000000-0000-0000-0000-000000000002'
\set T3 '92000000-0000-0000-0000-000000000003'

create schema if not exists test;
create table if not exists test.saved (k text primary key, v text);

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
create or replace function test.fn_priv(p_role text, p_fn text) returns text language sql as $$
  select coalesce(has_function_privilege(p_role, to_regprocedure(p_fn), 'execute')::text, 'missing')
$$;
create or replace function test.fn_public(p_fn text) returns text language sql as $$
  select coalesce((select exists (select 1 from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                    where p.oid = to_regprocedure(p_fn) and a.grantee = 0)::text
                    where to_regprocedure(p_fn) is not null), 'missing')
$$;

-- 指定した 1 表だけを見るカタログの検査（PR1 の assert と同じ観点。migration の crm_assert_catalog とは別に独立に書く）
create or replace function test.table_violations(p_table text, p_touch boolean default true) returns text language sql as $$
  with t as (
    select c.oid, c.relname, c.relrowsecurity, c.relacl from pg_class c
     where c.relnamespace = 'public'::regnamespace and c.relname = p_table
  )
  select coalesce(string_agg(v, ',' order by v), '') from (
    select 'rls' as v from t where not t.relrowsecurity
    union all
    select 'mfa' from t where not exists (
      select 1 from pg_policy p where p.polrelid = t.oid and p.polname = 'mfa_required_when_enrolled'
         and not p.polpermissive and p.polcmd = '*'
         and pg_get_expr(p.polqual, p.polrelid) like '%mfa_satisfied()%'
         and pg_get_expr(p.polwithcheck, p.polrelid) like '%mfa_satisfied()%')
    union all
    select 'policy_fn:' || p.polname from t join pg_policy p on p.polrelid = t.oid
     where p.polpermissive and (
       not exists (select 1 from pg_depend d join pg_proc f on f.oid = d.refobjid
                    where d.classid = 'pg_policy'::regclass and d.objid = p.oid and d.refclassid = 'pg_proc'::regclass
                      and f.pronamespace = 'public'::regnamespace
                      and f.proname in ('app_can_read_crm', 'app_can_write_crm', 'app_can_manage_crm'))
       or exists (select 1 from pg_depend d join pg_proc f on f.oid = d.refobjid
                    where d.classid = 'pg_policy'::regclass and d.objid = p.oid and d.refclassid = 'pg_proc'::regclass
                      and f.pronamespace = 'public'::regnamespace
                      and f.proname not in ('app_can_read_crm', 'app_can_write_crm', 'app_can_manage_crm')))
    union all
    select 'anon_or_public' from t
     where exists (select 1 from aclexplode(t.relacl) a where a.grantee in (0, 'anon'::regrole))
        or exists (select 1 from pg_attribute at, aclexplode(at.attacl) x
                    where at.attrelid = t.oid and at.attnum > 0 and not at.attisdropped and x.grantee in (0, 'anon'::regrole))
    union all
    select 'change_log' from t where not exists (
      select 1 from pg_trigger g join pg_proc f on f.oid = g.tgfoid
       where g.tgrelid = t.oid and not g.tgisinternal and f.proname = 'change_log_capture')
    union all
    select 'touch' from t where p_touch and not exists (
      select 1 from pg_trigger g join pg_proc f on f.oid = g.tgfoid
       where g.tgrelid = t.oid and not g.tgisinternal and f.proname = 'crm_touch')
    union all
    select 'table_grant' from t
     where has_table_privilege('authenticated', t.oid, 'insert') or has_table_privilege('authenticated', t.oid, 'update')
    union all
    select 'missing' where not exists (select 1 from t)
  ) s
$$;


-- リードを 1 件入れる文（S1。状況は省略して既定に任せる）
create or replace function test.q_lead(p_id text, p_last text, p_company text, p_space text default 'b1000000-0000-0000-0000-000000000001',
                                       p_org text default 'a1000000-0000-0000-0000-000000000001') returns text language sql as $$
  select format('insert into public.crm_leads (id, space_id, org_id, last_name, first_name, company, company_kana, title, email, phone, lead_source, industry, city) values (%L, %L, %L, %L, %L, %L, %L, %L, %L, %L, %L, %L, %L)',
                p_id, p_space, p_org, p_last, '太郎', p_company, 'カナ', '部長', 'lead@example.invalid', '03-1111-2222', 'Web', 'IT', '千代田区')
$$;

-- 変換を呼ぶ文（画面用）。返り値の jsonb のキーと値を「account_created/opportunity の有無」で返す
create or replace function test.q_conv(p_lead text, p_account text default null, p_account_name text default null,
                                       p_opp boolean default true, p_opp_name text default null, p_owner text default null) returns text language sql as $$
  select format('select (r ->> ''account_created'') || ''/'' || (r ? ''account_id'')::text || ''/'' || (r ? ''contact_id'')::text || ''/'' || coalesce((r ->> ''opportunity_id'' is not null)::text, ''false'') from (select public.rpc_crm_lead_convert(%L::uuid, %L::uuid, %L::text, %L::boolean, %L::text, %L::uuid) as r) s',
                p_lead, p_account, p_account_name, p_opp, p_opp_name, p_owner)
$$;

-- リードの状態（変換済み / 状況 / 変換日が JST の今日か / 変換先 3 つの有無）
create or replace function test.lead_state(p_id text) returns text language sql as $$
  select test.pg(format($q$select concat_ws('/', is_converted::text, status,
      coalesce((converted_date = (now() at time zone 'Asia/Tokyo')::date)::text, '-'),
      (converted_account_id is not null)::text, (converted_contact_id is not null)::text, (converted_opportunity_id is not null)::text)
    from public.crm_leads where id = %L$q$, p_id))
$$;

-- S1 の取引先・責任者・商談の件数（失敗のあとに何も残らないことを確かめる）
create or replace function test.s1_counts() returns text language sql as $$
  select test.pg($q$select (select count(*) from public.crm_accounts where space_id = 'b1000000-0000-0000-0000-000000000001') || '/'
                        || (select count(*) from public.crm_contacts where space_id = 'b1000000-0000-0000-0000-000000000001') || '/'
                        || (select count(*) from public.crm_opportunities where space_id = 'b1000000-0000-0000-0000-000000000001')$q$)
$$;

-- =============================================================================
-- 1) 準備（postgres として）
--   チェック: wr=編集 / ro=見るだけ / mfa=編集 / sed=編集（すべて S1）。sadm・s2adm は rpc_crm_enable_space で付く
--   取引先: A1（S1）/ A3（S2）/ A4（O2 の S3）
-- =============================================================================
select test.check('setup_access_rows', test.pg(format(
  'insert into public.crm_space_access (space_id, org_id, user_id, can_write) values (%L,%L,%L,true),(%L,%L,%L,false),(%L,%L,%L,true),(%L,%L,%L,true)',
  :'S1', :'O1', :'wr', :'S1', :'O1', :'ro', :'S1', :'O1', :'mfa', :'S1', :'O1', :'sed')), 'rows:4');
\set q_enable_s1 'select public.rpc_crm_enable_space(''b1000000-0000-0000-0000-000000000001'')::text'
\set q_enable_s2 'select public.rpc_crm_enable_space(''b1000000-0000-0000-0000-000000000002'')::text'
select test.check('setup_enable_s1', test.as('authenticated', :'sadm', :'q_enable_s1'), '');
select test.check('setup_enable_s2', test.as('authenticated', :'s2adm', :'q_enable_s2'), '');
select test.check('setup_accounts', test.pg(format(
  'insert into public.crm_accounts (id, space_id, org_id, name) values (%L,%L,%L,%L),(%L,%L,%L,%L),(%L,%L,%L,%L)',
  :'A1', :'S1', :'O1', '既存の取引先', :'A3', :'S2', :'O1', '別 space の取引先', :'A4', :'S3', :'O2', '他社の取引先')), 'rows:3');

-- =============================================================================
-- 2) リード状況の初期値（未対応（既定）・対応中・取引開始済み（変換済み）・見送り）
-- =============================================================================
select test.check('ls_seed_s1_values', test.pg(format($q$
  select string_agg(sort_order::text || ':' || api_name || ':' || is_converted::int::text || is_default::int::text, ',' order by sort_order)
    from public.crm_lead_statuses where space_id = %L$q$, :'S1')),
  '1:未対応:01,2:対応中:00,3:取引開始済み:10,4:見送り:00');
select test.check('ls_seed_label_is_api_name', test.pg(format(
  'select count(*) from public.crm_lead_statuses where space_id = %L and label = api_name and org_id = %L', :'S1', :'O1')), '4');
select test.check('ls_seed_s2', test.pg(format('select count(*) from public.crm_lead_statuses where space_id = %L', :'S2')), '4');
select test.check('ls_seed_not_in_s3', test.pg(format('select count(*) from public.crm_lead_statuses where space_id = %L', :'S3')), '0');
select test.check('ls_seed_hand_edit', test.pg(format(
  'update public.crm_lead_statuses set label = %L where space_id = %L and api_name = %L', '連絡中', :'S1', '対応中')), 'rows:1');
select test.check('ls_seed_enable_again', test.as('authenticated', :'sadm', :'q_enable_s1'), '');
select test.check('ls_seed_idempotent_count', test.pg(format('select count(*) from public.crm_lead_statuses where space_id = %L', :'S1')), '4');
select test.check('ls_seed_keeps_hand_edit', test.pg(format(
  'select label from public.crm_lead_statuses where space_id = %L and api_name = %L', :'S1', '対応中')), '連絡中');
select test.check('ls_seed_denied', test.as('authenticated', :'own',
  'select public.rpc_crm_enable_space(''b1000000-0000-0000-0000-000000000003'')::text'), 'error:42501');
select test.check('ls_seed_denied_still_zero', test.pg(format('select count(*) from public.crm_lead_statuses where space_id = %L', :'S3')), '0');
select test.check('ls_one_default', test.pg(format(
  'insert into public.crm_lead_statuses (space_id, org_id, api_name, label, sort_order, is_default) values (%L,%L,%L,%L,9,true)', :'S1', :'O1', '二つ目', '二つ目')), 'error:23505');
select test.check('ls_dup_api_name', test.pg(format(
  'insert into public.crm_lead_statuses (space_id, org_id, api_name, label, sort_order) values (%L,%L,%L,%L,9)', :'S1', :'O1', '見送り', '見送り')), 'error:23505');
select test.check('ls_cross_org_space', test.pg(format(
  'insert into public.crm_lead_statuses (space_id, org_id, api_name, label, sort_order) values (%L,%L,%L,%L,9)', :'S1', :'O2', 'x', 'x')), 'error:23503');

-- =============================================================================
-- 3) 役割 × 操作の表（リード）。読めるのは wr・ro、書けるのは wr。削除は付けられる人（sadm）だけ
-- =============================================================================
\set q_sel 'select count(*) from public.crm_leads'
\set q_upd 'update public.crm_leads set description = ''メモ'' where id = ''71000000-0000-0000-0000-000000000001'''
\set q_del 'delete from public.crm_leads where id = ''71000000-0000-0000-0000-000000000006'''

select test.check('m_wr_insert_l1', test.as('authenticated', :'wr', test.q_lead(:'L1', '山田', '山田商事')), 'rows:1');
select test.check('m_ro_insert',   test.as('authenticated', :'ro', test.q_lead(:'LX', '見る', '見る商事')), 'error:42501');
select test.check('m_mem_insert',  test.as('authenticated', :'mem', test.q_lead(:'LX', '無', '無商事')), 'error:42501');
select test.check('m_own_insert',  test.as('authenticated', :'own', test.q_lead(:'LX', '主', '主商事')), 'error:42501');
select test.check('m_cl_insert',   test.as('authenticated', :'cl', test.q_lead(:'LX', '客', '客商事')), 'error:42501');
select test.check('m_vd_insert',   test.as('authenticated', :'vd', test.q_lead(:'LX', '協', '協商事')), 'error:42501');
select test.check('m_o2_insert',   test.as('authenticated', :'o2', test.q_lead(:'LX', '他', '他商事')), 'error:42501');
select test.check('m_anon_insert', test.as('anon', null, test.q_lead(:'LX', '匿', '匿商事')), 'error:42501');
select test.check('m_mfa_insert',  test.as('authenticated', :'mfa', test.q_lead(:'LX', '二', '二商事')), 'error:42501');
select test.check('m_mfa_aal2_insert', test.as('authenticated', :'mfa', test.q_lead(:'L6', '消す', '消す商事'), 'aal2'), 'rows:1');

select test.check('m_wr_select',   test.as('authenticated', :'wr', :'q_sel'), '2');
select test.check('m_ro_select',   test.as('authenticated', :'ro', :'q_sel'), '2');
select test.check('m_mem_select',  test.as('authenticated', :'mem', :'q_sel'), '0');
select test.check('m_own_select',  test.as('authenticated', :'own', :'q_sel'), '0');
select test.check('m_cl_select',   test.as('authenticated', :'cl', :'q_sel'), '0');
select test.check('m_vd_select',   test.as('authenticated', :'vd', :'q_sel'), '0');
select test.check('m_o2_select',   test.as('authenticated', :'o2', :'q_sel'), '0');
select test.check('m_anon_select', test.as('anon', null, :'q_sel'), 'error:42501');
select test.check('m_mfa_select',  test.as('authenticated', :'mfa', :'q_sel'), '0');

select test.check('m_wr_update',   test.as('authenticated', :'wr', :'q_upd'), 'rows:1');
select test.check('m_ro_update',   test.as('authenticated', :'ro', :'q_upd'), 'rows:0');
select test.check('m_mem_update',  test.as('authenticated', :'mem', :'q_upd'), 'rows:0');
select test.check('m_cl_update',   test.as('authenticated', :'cl', :'q_upd'), 'rows:0');
select test.check('m_o2_update',   test.as('authenticated', :'o2', :'q_upd'), 'rows:0');
select test.check('m_anon_update', test.as('anon', null, :'q_upd'), 'error:42501');
select test.check('m_mfa_update',  test.as('authenticated', :'mfa', :'q_upd'), 'rows:0');
select test.check('m_updated_by',  test.pg(format('select updated_by::text from public.crm_leads where id = %L', :'L1')), :'wr');

select test.check('m_wr_delete',   test.as('authenticated', :'wr', :'q_del'), 'rows:0');
select test.check('m_ro_delete',   test.as('authenticated', :'ro', :'q_del'), 'rows:0');
select test.check('m_cl_delete',   test.as('authenticated', :'cl', :'q_del'), 'rows:0');
select test.check('m_anon_delete', test.as('anon', null, :'q_del'), 'error:42501');
select test.check('m_l6_still_there', test.pg(format('select count(*) from public.crm_leads where id = %L', :'L6')), '1');
select test.check('m_sadm_delete', test.as('authenticated', :'sadm', :'q_del'), 'rows:1');
select test.check('m_l6_deleted', test.pg(format('select count(*) from public.crm_leads where id = %L', :'L6')), '0');

-- 状況の表: 読めるのはリードと同じ人。書くのは誰もできない（設定画面は PR13）
\set q_ls_sel 'select count(*) from public.crm_lead_statuses'
select test.check('st_wr_select',   test.as('authenticated', :'wr', :'q_ls_sel'), '4');
select test.check('st_ro_select',   test.as('authenticated', :'ro', :'q_ls_sel'), '4');
select test.check('st_mem_select',  test.as('authenticated', :'mem', :'q_ls_sel'), '0');
select test.check('st_cl_select',   test.as('authenticated', :'cl', :'q_ls_sel'), '0');
select test.check('st_vd_select',   test.as('authenticated', :'vd', :'q_ls_sel'), '0');
select test.check('st_o2_select',   test.as('authenticated', :'o2', :'q_ls_sel'), '0');
select test.check('st_anon_select', test.as('anon', null, :'q_ls_sel'), 'error:42501');
select test.check('st_mfa_select',  test.as('authenticated', :'mfa', :'q_ls_sel'), '0');
select test.check('st_wr_insert_denied', test.as('authenticated', :'wr', format(
  'insert into public.crm_lead_statuses (space_id, org_id, api_name, label, sort_order) values (%L,%L,%L,%L,9)', :'S1', :'O1', '勝手', '勝手')), 'error:42501');
select test.check('st_sadm_update_denied', test.as('authenticated', :'sadm', format(
  'update public.crm_lead_statuses set is_converted = true where space_id = %L', :'S1')), 'error:42501');
select test.check('st_sadm_delete_denied', test.as('authenticated', :'sadm', format(
  'delete from public.crm_lead_statuses where space_id = %L and api_name = %L', :'S1', '見送り')), 'error:42501');

-- =============================================================================
-- 4) 表の決まり
-- =============================================================================
select test.check('r_default_status', test.pg(format('select status from public.crm_leads where id = %L', :'L1')), '未対応');
select test.check('r_name_generated', test.pg(format('select name from public.crm_leads where id = %L', :'L1')), '山田 太郎');
select test.check('r_phone_digits', test.pg(format('select phone_digits from public.crm_leads where id = %L', :'L1')), '0311112222 ');
select test.check('r_company_required', test.as('authenticated', :'wr', format(
  'insert into public.crm_leads (space_id, org_id, last_name) values (%L,%L,%L)', :'S1', :'O1', '会社なし')), 'error:23502');
select test.check('r_last_name_required', test.as('authenticated', :'wr', format(
  'insert into public.crm_leads (space_id, org_id, company) values (%L,%L,%L)', :'S1', :'O1', '名前なし')), 'error:23502');
select test.check('r_last_name_empty', test.as('authenticated', :'wr', format(
  'insert into public.crm_leads (space_id, org_id, last_name, company) values (%L,%L,%L,%L)', :'S1', :'O1', '', '空')), 'error:23514');
select test.check('r_unknown_status', test.as('authenticated', :'wr', format(
  'insert into public.crm_leads (space_id, org_id, last_name, company, status) values (%L,%L,%L,%L,%L)', :'S1', :'O1', '不明', '不明', '知らない')), 'error:23503');
select test.check('r_other_space_status_name_ok', test.as('authenticated', :'wr', format(
  'update public.crm_leads set status = %L where id = %L', '対応中', :'L1')), 'rows:1');
-- 取引開始済みの状況は手で付けられない（変換の関数だけ）
select test.check('r_converted_status_insert', test.as('authenticated', :'wr', format(
  'insert into public.crm_leads (space_id, org_id, last_name, company, status) values (%L,%L,%L,%L,%L)', :'S1', :'O1', '手', '手', '取引開始済み')), 'error:22023');
select test.check('r_converted_status_update', test.as('authenticated', :'wr', format(
  'update public.crm_leads set status = %L where id = %L', '取引開始済み', :'L1')), 'error:22023');
select test.check('r_converted_status_service_role', test.as('service_role', null, format(
  'update public.crm_leads set status = %L where id = %L', '取引開始済み', :'L1')), 'error:22023');
select test.check('r_back_to_open', test.as('authenticated', :'wr', format(
  'update public.crm_leads set status = %L where id = %L', '未対応', :'L1')), 'rows:1');
-- 変換の列は画面から書けない
select test.check('r_is_converted_update', test.as('authenticated', :'wr', format(
  'update public.crm_leads set is_converted = true where id = %L', :'L1')), 'error:42501');
select test.check('r_converted_account_update', test.as('authenticated', :'wr', format(
  'update public.crm_leads set converted_account_id = %L where id = %L', :'A1', :'L1')), 'error:42501');
select test.check('r_is_converted_insert', test.as('authenticated', :'wr', format(
  'insert into public.crm_leads (space_id, org_id, last_name, company, is_converted) values (%L,%L,%L,%L,true)', :'S1', :'O1', '偽', '偽')), 'error:42501');
select test.check('r_move_space', test.pg(format('update public.crm_leads set space_id = %L where id = %L', :'S2', :'L1')), 'error:42501');
select test.check('r_dup_sf_id', test.pg(format(
  'insert into public.crm_leads (space_id, org_id, last_name, company, sf_id) values (%L,%L,%L,%L,%L),(%L,%L,%L,%L,%L)',
  :'S1', :'O1', 'a', 'a', '00Q000000000001', :'S1', :'O1', 'b', 'b', '00Q000000000001')), 'error:23505');
select test.check('r_change_log', test.pg(
  'select (count(*) > 0)::text from public.change_log where table_name = ''crm_leads'''), 'true');

-- 残りのリード（S1: L2〜L5・L9 / S2: 別 space のリードは LX を S2 に）
select test.check('setup_lead_l2', test.as('authenticated', :'wr', test.q_lead(:'L2', '佐藤', '佐藤工業')), 'rows:1');
select test.check('setup_lead_l3', test.as('authenticated', :'wr', test.q_lead(:'L3', '鈴木', '鈴木物産')), 'rows:1');
select test.check('setup_lead_l4', test.as('authenticated', :'wr', test.q_lead(:'L4', '高橋', '高橋建設')), 'rows:1');
select test.check('setup_lead_l5', test.as('authenticated', :'wr', test.q_lead(:'L5', '田中', '田中電機')), 'rows:1');
select test.check('setup_lead_l9', test.as('authenticated', :'wr', test.q_lead(:'L9', '伊藤', '伊藤食品')), 'rows:1');
select test.check('setup_lead_s2', test.as('authenticated', :'s2adm',
  test.q_lead(:'LX', '別', '別 space の会社', :'S2', :'O1')), 'rows:1');

-- =============================================================================
-- 5) 活動の who にリードを付ける
-- =============================================================================
select test.check('a_who_lead_insert', test.as('authenticated', :'wr', format(
  'insert into public.crm_activities (id, space_id, org_id, sobject, subject, who_lead_id) values (%L,%L,%L,%L,%L,%L)',
  :'T1', :'S1', :'O1', 'Task', '初回の電話', :'L1')), 'rows:1');
select test.check('a_who_lead_with_what', test.as('authenticated', :'wr', format(
  'insert into public.crm_activities (id, space_id, org_id, sobject, subject, who_lead_id, what_account_id) values (%L,%L,%L,%L,%L,%L,%L)',
  :'T2', :'S1', :'O1', 'Task', '既存の取引先の件', :'L3', :'A1')), 'rows:1');
select test.check('a_who_lead_other_lead', test.as('authenticated', :'wr', format(
  'insert into public.crm_activities (id, space_id, org_id, sobject, subject, who_lead_id) values (%L,%L,%L,%L,%L,%L)',
  :'T3', :'S1', :'O1', 'Task', '別のリード', :'L2')), 'rows:1');
select test.check('a_who_lead_cross_space', test.as('authenticated', :'wr', format(
  'insert into public.crm_activities (space_id, org_id, sobject, subject, who_lead_id) values (%L,%L,%L,%L,%L)',
  :'S1', :'O1', 'Task', '別 space のリード', :'LX')), 'error:23503');
select test.check('a_who_lead_update', test.as('authenticated', :'wr', format(
  'update public.crm_activities set who_lead_id = %L where id = %L', :'L1', :'T3')), 'rows:1');
select test.check('a_who_lead_update_back', test.as('authenticated', :'wr', format(
  'update public.crm_activities set who_lead_id = %L where id = %L', :'L2', :'T3')), 'rows:1');
select test.check('a_who_lead_ro_denied', test.as('authenticated', :'ro', format(
  'update public.crm_activities set who_lead_id = %L where id = %L', :'L1', :'T3')), 'rows:0');

-- =============================================================================
-- 6) 変換
-- =============================================================================
-- 失敗: 別の space の取引先・別組織の取引先。何も残らない
select test.check('c_before_counts', test.s1_counts(), '1/0/0');
select test.check('c_cross_space_account', test.as('authenticated', :'wr', test.q_conv(:'L2', :'A3')), 'error:23503');
select test.check('c_other_org_account', test.as('authenticated', :'wr', test.q_conv(:'L2', :'A4')), 'error:23503');
select test.check('c_missing_account', test.as('authenticated', :'wr', test.q_conv(:'L2', 'e1000000-0000-0000-0000-0000000000ff')), 'error:23503');
-- 担当がこの space でチェックの無い人なら断る
select test.check('c_owner_without_access', test.as('authenticated', :'wr', test.q_conv(:'L2', null, null, true, null, :'mem')), 'error:22023');
-- チェックの行が残ったまま相手先（space の client）になった人も担当にできない（トリガーを止めて行を残す）
select test.pg(format('alter table public.crm_space_access disable trigger user'));
select test.pg(format('insert into public.crm_space_access (space_id, org_id, user_id, can_write) values (%L, %L, %L, false)', :'S1', :'O1', :'cl'));
select test.pg(format('alter table public.crm_space_access enable trigger user'));
select test.check('c_owner_client_with_stale_access', test.as('authenticated', :'wr', test.q_conv(:'L2', null, null, true, null, :'cl')), 'error:22023');
select test.pg(format('delete from public.crm_space_access where space_id = %L and user_id = %L', :'S1', :'cl'));
select test.check('c_failed_leaves_nothing', test.s1_counts(), '1/0/0');
select test.check('c_failed_lead_untouched', test.lead_state(:'L2'), 'false/未対応/-/false/false/false');
select test.check('c_failed_activity_untouched', test.pg(format(
  'select coalesce(who_lead_id::text, ''-'') from public.crm_activities where id = %L', :'T3')), :'L2');

-- 新規の取引先＋商談（L1）
select test.check('c_new_with_opp', test.as('authenticated', :'wr', test.q_conv(:'L1', null, null, true, '基幹システム刷新')), 'true/true/true/true');
select test.check('c_new_with_opp_counts', test.s1_counts(), '2/1/1');
select test.check('c_new_lead_state', test.lead_state(:'L1'), 'true/取引開始済み/true/true/true/true');
select test.check('c_new_account', test.pg(format($q$
  select concat_ws('/', a.name, a.name_kana, a.phone, a.industry, a.billing_city, a.account_source, a.owner_id, a.created_by)
    from public.crm_leads l join public.crm_accounts a on a.id = l.converted_account_id where l.id = %L$q$, :'L1')),
  '山田商事/カナ/03-1111-2222/IT/千代田区/Web/' || :'wr' || '/' || :'wr');
select test.check('c_new_contact', test.pg(format($q$
  select concat_ws('/', c.name, c.title, c.email, c.lead_source, (c.account_id = l.converted_account_id)::text, c.owner_id)
    from public.crm_leads l join public.crm_contacts c on c.id = l.converted_contact_id where l.id = %L$q$, :'L1')),
  '山田 太郎/部長/lead@example.invalid/Web/true/' || :'wr');
select test.check('c_new_opportunity', test.pg(format($q$
  select concat_ws('/', o.name, o.stage_name, o.probability, (o.close_date = (now() at time zone 'Asia/Tokyo')::date + 30)::text,
                   (o.account_id = l.converted_account_id)::text, o.lead_source, o.owner_id, o.is_closed::text)
    from public.crm_leads l join public.crm_opportunities o on o.id = l.converted_opportunity_id where l.id = %L$q$, :'L1')),
  '基幹システム刷新/見積提出/50/true/true/Web/' || :'wr' || '/false');
select test.check('c_activity_moved', test.pg(format($q$
  select concat_ws('/', coalesce(t.who_lead_id::text, '-'), (t.who_contact_id = l.converted_contact_id)::text,
                   (t.what_account_id = l.converted_account_id)::text, (t.account_id = l.converted_account_id)::text)
    from public.crm_activities t, public.crm_leads l where t.id = %L and l.id = %L$q$, :'T1', :'L1')),
  '-/true/true/true');
select test.check('c_other_activity_untouched', test.pg(format(
  'select coalesce(who_lead_id::text, ''-'') from public.crm_activities where id = %L', :'T3')), :'L2');
select test.check('c_lead_updated_by', test.pg(format('select updated_by::text from public.crm_leads where id = %L', :'L1')), :'wr');

-- 2 回目は 22023。何も増えない
select test.check('c_second_time', test.as('authenticated', :'wr', test.q_conv(:'L1')), 'error:22023');
select test.check('c_second_time_counts', test.s1_counts(), '2/1/1');
-- 変換済みのリードには活動を付けられない（画面・service role とも 22023）
select test.check('c_converted_activity_insert', test.as('authenticated', :'wr', format(
  'insert into public.crm_activities (space_id, org_id, sobject, subject, who_lead_id) values (%L,%L,%L,%L,%L)',
  :'S1', :'O1', 'Task', '変換後の電話', :'L1')), 'error:22023');
select test.check('c_converted_activity_update', test.as('authenticated', :'wr', format(
  'update public.crm_activities set who_lead_id = %L where id = %L', :'L1', :'T3')), 'error:22023');
select test.check('c_converted_activity_service_role', test.as('service_role', null, format(
  'insert into public.crm_activities (space_id, org_id, sobject, subject, who_lead_id) values (%L,%L,%L,%L,%L)',
  :'S1', :'O1', 'Task', '取り込み', :'L1')), 'error:22023');
-- 未変換のリードの活動は、ほかの列を直しても通る
select test.check('c_unconverted_activity_other_col', test.as('authenticated', :'wr', format(
  'update public.crm_activities set subject = %L where id = %L', '別のリード（直した）', :'T3')), 'rows:1');
-- 変換済みは画面から更新できない（RLS で 0 行）
select test.check('c_converted_update', test.as('authenticated', :'wr', format(
  'update public.crm_leads set description = %L where id = %L', '書き換え', :'L1')), 'rows:0');
select test.check('c_converted_update_kept', test.pg(format('select description from public.crm_leads where id = %L', :'L1')), 'メモ');
-- 変換済みを未変換の状況へ戻すことも、関数の外ではできない
select test.check('c_converted_status_back_service_role', test.as('service_role', null, format(
  'update public.crm_leads set status = %L where id = %L', '未対応', :'L1')), 'error:22023');

-- 既存の取引先・商談なし（L3）。活動の what が既にあれば変えない
select test.check('c_existing_no_opp', test.as('authenticated', :'wr', test.q_conv(:'L3', :'A1', null, false)), 'false/true/true/false');
select test.check('c_existing_counts', test.s1_counts(), '2/2/1');
select test.check('c_existing_lead_state', test.lead_state(:'L3'), 'true/取引開始済み/true/true/true/false');
select test.check('c_existing_contact_account', test.pg(format($q$
  select (l.converted_account_id = %L and c.account_id = %L)::text
    from public.crm_leads l join public.crm_contacts c on c.id = l.converted_contact_id where l.id = %L$q$, :'A1', :'A1', :'L3')), 'true');
select test.check('c_existing_activity', test.pg(format($q$
  select concat_ws('/', coalesce(t.who_lead_id::text, '-'), (t.who_contact_id = l.converted_contact_id)::text, t.what_account_id, t.account_id)
    from public.crm_activities t, public.crm_leads l where t.id = %L and l.id = %L$q$, :'T2', :'L3')),
  '-/true/' || :'A1' || '/' || :'A1');

-- 新規の取引先の名前を指定・担当を指定（L4。担当は見るだけのチェックの ro でもよい）
select test.check('c_named_account', test.as('authenticated', :'wr', test.q_conv(:'L4', null, 'ABC株式会社', true, null, :'ro')), 'true/true/true/true');
select test.check('c_named_account_name', test.pg(format($q$
  select concat_ws('/', a.name, coalesce(a.name_kana, '-'), a.owner_id, o.name, o.owner_id, c.owner_id)
    from public.crm_leads l join public.crm_accounts a on a.id = l.converted_account_id
    join public.crm_opportunities o on o.id = l.converted_opportunity_id join public.crm_contacts c on c.id = l.converted_contact_id
   where l.id = %L$q$, :'L4')), 'ABC株式会社/-/' || :'ro' || '/ABC株式会社/' || :'ro' || '/' || :'ro');

-- =============================================================================
-- 7) 変換の権限
-- =============================================================================
select test.check('p_ro_denied',   test.as('authenticated', :'ro', test.q_conv(:'L2')), 'error:42501');
select test.check('p_mem_denied',  test.as('authenticated', :'mem', test.q_conv(:'L2')), 'error:42501');
select test.check('p_own_denied',  test.as('authenticated', :'own', test.q_conv(:'L2')), 'error:42501');
select test.check('p_cl_denied',   test.as('authenticated', :'cl', test.q_conv(:'L2')), 'error:42501');
select test.check('p_vd_denied',   test.as('authenticated', :'vd', test.q_conv(:'L2')), 'error:42501');
select test.check('p_o2_denied',   test.as('authenticated', :'o2', test.q_conv(:'L2')), 'error:42501');
select test.check('p_anon_denied', test.as('anon', null, test.q_conv(:'L2')), 'error:42501');
select test.check('p_mfa_aal1_denied', test.as('authenticated', :'mfa', test.q_conv(:'L2')), 'error:42501');
select test.check('p_s2adm_denied', test.as('authenticated', :'s2adm', test.q_conv(:'L2')), 'error:42501');
select test.check('p_missing_lead', test.as('authenticated', :'wr', test.q_conv('71000000-0000-0000-0000-0000000000ee')), 'error:42501');
select test.check('p_denied_lead_untouched', test.lead_state(:'L2'), 'false/未対応/-/false/false/false');
select test.check('p_denied_counts', test.s1_counts(), '3/3/2');
select test.check('p_mfa_aal2_ok', test.as('authenticated', :'mfa', test.q_conv(:'L2', null, null, false), 'aal2'), 'true/true/true/false');
select test.check('p_mfa_activity_moved', test.pg(format(
  'select coalesce(who_lead_id::text, ''-'') from public.crm_activities where id = %L', :'T3')), '-');

-- 道具用（_as）: service_role だけが呼べる。実行者に編集のチェックが要る
\set q_as_wr 'select (public.rpc_crm_lead_convert_as(''c1000000-0000-0000-0000-000000000001''::uuid, ''71000000-0000-0000-0000-000000000005''::uuid, null, null, true, null, null) ->> ''account_created'')'
\set q_as_ro 'select (public.rpc_crm_lead_convert_as(''c1000000-0000-0000-0000-000000000002''::uuid, ''71000000-0000-0000-0000-000000000005''::uuid, null, null, true, null, null) ->> ''account_created'')'
\set q_as_null 'select (public.rpc_crm_lead_convert_as(null::uuid, ''71000000-0000-0000-0000-000000000005''::uuid, null, null, true, null, null) ->> ''account_created'')'
\set q_as_cl 'select (public.rpc_crm_lead_convert_as(''c1000000-0000-0000-0000-000000000005''::uuid, ''71000000-0000-0000-0000-000000000005''::uuid, null, null, true, null, null) ->> ''account_created'')'
select test.check('as_authenticated_denied', test.as('authenticated', :'wr', :'q_as_wr'), 'error:42501');
select test.check('as_anon_denied', test.as('anon', null, :'q_as_wr'), 'error:42501');
select test.check('as_ro_actor_denied', test.as('service_role', null, :'q_as_ro'), 'error:42501');
select test.check('as_null_actor_denied', test.as('service_role', null, :'q_as_null'), 'error:42501');
select test.check('as_cl_actor_denied', test.as('service_role', null, :'q_as_cl'), 'error:42501');
select test.check('as_wr_ok', test.as('service_role', null, :'q_as_wr'), 'true');
select test.check('as_wr_created_by', test.pg(format($q$
  select concat_ws('/', a.created_by, a.owner_id, c.created_by, o.created_by, l.updated_by)
    from public.crm_leads l join public.crm_accounts a on a.id = l.converted_account_id
    join public.crm_contacts c on c.id = l.converted_contact_id join public.crm_opportunities o on o.id = l.converted_opportunity_id
   where l.id = %L$q$, :'L5')), :'wr' || '/' || :'wr' || '/' || :'wr' || '/' || :'wr' || '/' || :'wr');
select test.check('as_second_time', test.as('service_role', null, :'q_as_wr'), 'error:22023');
-- 本体（_impl）は誰も呼べない
select test.check('impl_service_role_denied', test.as('service_role', null,
  'select public._crm_lead_convert_impl(''c1000000-0000-0000-0000-000000000001''::uuid, ''71000000-0000-0000-0000-000000000009''::uuid, null, null, true, null, null)::text'), 'error:42501');
select test.check('impl_authenticated_denied', test.as('authenticated', :'wr',
  'select public._crm_lead_convert_impl(''c1000000-0000-0000-0000-000000000001''::uuid, ''71000000-0000-0000-0000-000000000009''::uuid, null, null, true, null, null)::text'), 'error:42501');
select test.check('impl_l9_untouched', test.lead_state(:'L9'), 'false/未対応/-/false/false/false');

-- =============================================================================
-- 8) 外部キー
-- =============================================================================
-- 変換先の責任者を消したら、リードの converted_contact_id だけ空になる
select test.check('fk_delete_contact', test.pg(format(
  'delete from public.crm_contacts where id = (select converted_contact_id from public.crm_leads where id = %L)', :'L3')), 'rows:1');
select test.check('fk_contact_set_null', test.lead_state(:'L3'), 'true/取引開始済み/true/true/false/false');
-- 別の space の取引先を変換先に直接書くことはできない（service_role でも 23503）
select test.check('fk_converted_cross_space', test.as('service_role', null, format(
  'update public.crm_leads set converted_account_id = %L where id = %L', :'A3', :'L3')), 'error:23503');
-- リードを消すと、その活動も消える（cascade）
select test.check('fk_lead_act_insert', test.as('authenticated', :'wr', format(
  'insert into public.crm_activities (space_id, org_id, sobject, subject, who_lead_id) values (%L,%L,%L,%L,%L)', :'S2', :'O1', 'Task', 'x', :'LX')), 'error:42501');
select test.check('fk_lead_act_insert_s2', test.as('authenticated', :'s2adm', format(
  'insert into public.crm_activities (space_id, org_id, sobject, subject, who_lead_id) values (%L,%L,%L,%L,%L)', :'S2', :'O1', 'Task', '別 space の活動', :'LX')), 'rows:1');
select test.check('fk_lead_delete', test.as('authenticated', :'s2adm', format('delete from public.crm_leads where id = %L', :'LX')), 'rows:1');
select test.check('fk_lead_delete_cascaded', test.pg(format(
  'select count(*) from public.crm_activities where space_id = %L', :'S2')), '0');
select test.check('cat_who_lead_cascade', (select confdeltype::text from pg_constraint
  where conrelid = 'public.crm_activities'::regclass and conname = 'crm_activities_who_lead_fkey'), 'c');
select test.check('cat_converted_fks_set_null', (select string_agg(conname || ':' || confdeltype::text, ',' order by conname) from pg_constraint
  where conrelid = to_regclass('public.crm_leads') and conname like 'crm_leads_converted_%'),
  'crm_leads_converted_account_fkey:n,crm_leads_converted_contact_fkey:n,crm_leads_converted_opportunity_fkey:n');
select test.check('cat_status_fk_update_cascade', (select confupdtype::text from pg_constraint
  where conrelid = to_regclass('public.crm_leads') and conname = 'crm_leads_status_fkey'), 'c');
-- 状況の名前を変えると、リードが追従する
select test.check('fk_status_rename', test.pg(format(
  'update public.crm_lead_statuses set api_name = %L where space_id = %L and api_name = %L', '取引開始', :'S1', '取引開始済み')), 'rows:1');
select test.check('fk_status_followed', test.pg(format('select status from public.crm_leads where id = %L', :'L1')), '取引開始');
select test.check('fk_status_rename_back', test.pg(format(
  'update public.crm_lead_statuses set api_name = %L where space_id = %L and api_name = %L', '取引開始済み', :'S1', '取引開始')), 'rows:1');
-- space の削除はリード・状況に阻まれない（S2 にはリード・状況・取引先がある）
select test.check('fk_space_delete_setup', test.pg(format(
  'insert into public.crm_leads (space_id, org_id, last_name, company) values (%L,%L,%L,%L)', :'S2', :'O1', '残る', '残る会社')), 'rows:1');
select test.check('fk_space_delete', test.pg(format('delete from public.spaces where id = %L', :'S2')), 'rows:1');
select test.check('fk_space_delete_cleaned', test.pg(format(
  'select (select count(*) from public.crm_leads where space_id = %L) + (select count(*) from public.crm_lead_statuses where space_id = %L)', :'S2', :'S2')), '0');

-- =============================================================================
-- 9) すでに有効な space への後追い投入（migration の再適用）
-- =============================================================================
select test.check('bf_setup_space', test.pg(format(
  'insert into public.spaces (id, org_id, type, name) values (%L, %L, ''project'', %L)', :'S5', :'O1', '移行前から有効な営業')), 'rows:1');
select test.check('bf_setup_access', test.pg(format(
  'insert into public.crm_space_access (space_id, org_id, user_id, can_write) values (%L, %L, %L, true)', :'S5', :'O1', :'sadm')), 'rows:1');
select test.check('bf_before', test.pg(format('select count(*) from public.crm_lead_statuses where space_id = %L', :'S5')), '0');
\i :target_migration
-- さらに後続の PR13（選択肢の設定）も流し直す（リードのトリガー関数・変換の本体の最終の定義に戻す）
\i :picklist_migration
select test.check('bf_after', test.pg(format('select count(*) from public.crm_lead_statuses where space_id = %L', :'S5')), '4');
select test.check('bf_after_default', test.pg(format(
  'select api_name from public.crm_lead_statuses where space_id = %L and is_default', :'S5')), '未対応');
select test.check('bf_s1_not_overwritten', test.pg(format(
  'select label from public.crm_lead_statuses where space_id = %L and api_name = %L', :'S1', '対応中')), '連絡中');
select test.check('bf_s3_untouched', test.pg(format('select count(*) from public.crm_lead_statuses where space_id = %L', :'S3')), '0');
select test.check('bf_leads_kept', test.lead_state(:'L1'), 'true/取引開始済み/true/true/true/true');
select test.check('bf_converted_still_locked', test.as('authenticated', :'wr', format(
  'update public.crm_leads set description = %L where id = %L', '再適用後', :'L1')), 'rows:0');

-- =============================================================================
-- 10) 関数・表・列の権限とカタログの検査
-- =============================================================================
\set f_rpc 'public.rpc_crm_lead_convert(uuid,uuid,text,boolean,text,uuid)'
\set f_as 'public.rpc_crm_lead_convert_as(uuid,uuid,uuid,text,boolean,text,uuid)'
\set f_impl 'public._crm_lead_convert_impl(uuid,uuid,uuid,text,boolean,text,uuid)'
select test.check('fp_rpc_authenticated', test.fn_priv('authenticated', :'f_rpc'), 'true');
select test.check('fp_rpc_service_role',  test.fn_priv('service_role', :'f_rpc'), 'false');
select test.check('fp_rpc_anon',          test.fn_priv('anon', :'f_rpc'), 'false');
select test.check('fp_rpc_public',        test.fn_public(:'f_rpc'), 'false');
select test.check('fp_as_authenticated',  test.fn_priv('authenticated', :'f_as'), 'false');
select test.check('fp_as_service_role',   test.fn_priv('service_role', :'f_as'), 'true');
select test.check('fp_as_anon',           test.fn_priv('anon', :'f_as'), 'false');
select test.check('fp_as_public',         test.fn_public(:'f_as'), 'false');
select test.check('fp_impl_authenticated', test.fn_priv('authenticated', :'f_impl'), 'false');
select test.check('fp_impl_service_role',  test.fn_priv('service_role', :'f_impl'), 'false');
select test.check('fp_impl_anon',          test.fn_priv('anon', :'f_impl'), 'false');
select test.check('fp_impl_public',        test.fn_public(:'f_impl'), 'false');
select test.check('fp_seed_authenticated', test.fn_priv('authenticated', 'public.crm_seed_lead_statuses(uuid,uuid)'), 'false');
select test.check('fp_seed_service_role',  test.fn_priv('service_role', 'public.crm_seed_lead_statuses(uuid,uuid)'), 'false');
select test.check('fp_seed_public',        test.fn_public('public.crm_seed_lead_statuses(uuid,uuid)'), 'false');
select test.check('fp_actor_authenticated', test.fn_priv('authenticated', 'public._actor_can_write_crm(uuid,uuid,uuid)'), 'false');
select test.check('fp_actor_service_role',  test.fn_priv('service_role', 'public._actor_can_write_crm(uuid,uuid,uuid)'), 'false');
select test.check('fp_actor_public',        test.fn_public('public._actor_can_write_crm(uuid,uuid,uuid)'), 'false');
select test.check('fp_status_trigger_authenticated', test.fn_priv('authenticated', 'public.crm_leads_sync_status()'), 'false');
select test.check('fp_status_trigger_public',        test.fn_public('public.crm_leads_sync_status()'), 'false');
select test.check('fp_enable_authenticated', test.fn_priv('authenticated', 'public.rpc_crm_enable_space(uuid)'), 'true');
select test.check('fp_enable_anon',          test.fn_priv('anon', 'public.rpc_crm_enable_space(uuid)'), 'false');
select test.check('fp_enable_public',        test.fn_public('public.rpc_crm_enable_space(uuid)'), 'false');
select test.check('fp_anon_no_crm_function', (
  select count(*)::text from pg_proc p
   where p.pronamespace = 'public'::regnamespace and p.proname like '%crm%'
     and has_function_privilege('anon', p.oid, 'execute')), '0');
select test.check('fp_authenticated_crm_functions', (
  select coalesce(string_agg(p.proname, ',' order by p.proname), '') from pg_proc p
   where p.pronamespace = 'public'::regnamespace and p.proname like '%crm%'
     and p.proname not like 'app\_can\_%'
     and has_function_privilege('authenticated', p.oid, 'execute')), 'app_list_readable_crm_spaces,crm_check_custom_fields,crm_merge_custom_fields,crm_saved_view_filters_valid,crm_update_record,rpc_api_key_set_crm_enabled,rpc_crm_custom_field_def_create,rpc_crm_custom_field_def_delete,rpc_crm_custom_field_def_reorder,rpc_crm_custom_field_def_update,rpc_crm_enable_space,rpc_crm_import,rpc_crm_lead_convert,rpc_crm_lead_status_create,rpc_crm_lead_status_delete,rpc_crm_lead_status_reorder,rpc_crm_lead_status_update,rpc_crm_search,rpc_crm_sf_confirm,rpc_crm_sf_save_settings,rpc_crm_stage_create,rpc_crm_stage_delete,rpc_crm_stage_reorder,rpc_crm_stage_update,rpc_crm_task_status_create,rpc_crm_task_status_delete,rpc_crm_task_status_reorder,rpc_crm_task_status_update');
select test.check('fp_service_role_crm_functions', (
  select coalesce(string_agg(p.proname, ',' order by p.proname), '') from pg_proc p
   where p.pronamespace = 'public'::regnamespace and p.proname like '%crm%'
     and p.proname not like 'app\_can\_%'
     and has_function_privilege('service_role', p.oid, 'execute')), 'app_crm_notify_todos,crm_authorize,crm_check_custom_fields,crm_confirm_delete,crm_consume_write_quota,crm_dry_run_delete,crm_merge_custom_fields,crm_owner_eligible,crm_sf_acquire_refresh_lock,crm_sf_apply,crm_sf_begin_refresh,crm_sf_claim_run,crm_sf_logic_version,crm_update_record,rpc_crm_import,rpc_crm_lead_convert_as');
select test.check('fp_definer_three', (select string_agg(format('%s:%s:%s', p.proname, p.prosecdef, array_to_string(p.proconfig, ';')), ',' order by p.proname collate "C")
  from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname like '%crm_lead_convert%'),
  '_crm_lead_convert_impl:t:search_path=pg_catalog, pg_temp,rpc_crm_lead_convert:t:search_path=public,rpc_crm_lead_convert_as:t:search_path=public');

select test.check('tp_select',  test.tbl_priv('authenticated', 'public.crm_leads', 'select'), 'true');
select test.check('tp_delete',  test.tbl_priv('authenticated', 'public.crm_leads', 'delete'), 'true');
select test.check('tp_insert_table_level', test.tbl_priv('authenticated', 'public.crm_leads', 'insert'), 'false');
select test.check('tp_update_table_level', test.tbl_priv('authenticated', 'public.crm_leads', 'update'), 'false');
select test.check('tp_insert_company',   test.col_priv('authenticated', 'public.crm_leads', 'company', 'insert'), 'true');
select test.check('tp_insert_status',    test.col_priv('authenticated', 'public.crm_leads', 'status', 'insert'), 'true');
select test.check('tp_insert_id',        test.col_priv('authenticated', 'public.crm_leads', 'id', 'insert'), 'true');
select test.check('tp_update_status',    test.col_priv('authenticated', 'public.crm_leads', 'status', 'update'), 'true');
select test.check('tp_update_owner_id',  test.col_priv('authenticated', 'public.crm_leads', 'owner_id', 'update'), 'true');
select test.check('tp_no_write_derived', (
  select coalesce(string_agg(c || ':' || p, ',' order by c, p), '') from unnest(array['is_converted','converted_date','converted_account_id',
      'converted_contact_id','converted_opportunity_id','name','phone_digits','created_by','created_at','updated_by','updated_at']) c,
    unnest(array['insert','update']) p
   where test.col_priv('authenticated', 'public.crm_leads', c, p) <> 'false'), '');
select test.check('tp_no_update_keys', (
  select coalesce(string_agg(c, ',' order by c), '') from unnest(array['id','space_id','org_id']) c
   where test.col_priv('authenticated', 'public.crm_leads', c, 'update') <> 'false'), '');
select test.check('tp_anon_none', (select coalesce(has_any_column_privilege('anon', to_regclass('public.crm_leads'), 'select,insert,update')::text, 'missing')), 'false');
select test.check('tp_service_role_writes', test.tbl_priv('service_role', 'public.crm_leads', 'insert'), 'true');
select test.check('tp_ls_select', test.tbl_priv('authenticated', 'public.crm_lead_statuses', 'select'), 'true');
select test.check('tp_ls_any_write', (select coalesce((has_any_column_privilege('authenticated', to_regclass('public.crm_lead_statuses'), 'insert,update')
                                        or has_table_privilege('authenticated', to_regclass('public.crm_lead_statuses'), 'delete'))::text, 'missing')), 'false');
select test.check('tp_ls_anon_none', (select coalesce(has_any_column_privilege('anon', to_regclass('public.crm_lead_statuses'), 'select,insert,update')::text, 'missing')), 'false');
select test.check('tp_act_insert_who_lead', test.col_priv('authenticated', 'public.crm_activities', 'who_lead_id', 'insert'), 'true');
select test.check('tp_act_update_who_lead', test.col_priv('authenticated', 'public.crm_activities', 'who_lead_id', 'update'), 'true');

select test.check('cat_crm_tables', (
  select coalesce(string_agg(relname, ',' order by relname), '') from pg_class
   where relnamespace = 'public'::regnamespace and relkind in ('r', 'p') and relname like 'crm\_%'),
  'crm_account_projects,crm_accounts,crm_activities,crm_contacts,crm_custom_field_defs,crm_lead_statuses,crm_leads,crm_opportunities,crm_opportunity_contact_roles,crm_opportunity_stages,crm_saved_views,crm_sf_apply_ctx,crm_sf_connections,crm_sf_links,crm_sf_sync_runs,crm_sf_sync_settings,crm_sf_user_map,crm_space_access,crm_task_statuses');
select test.check('cat_lead_policies', (select coalesce(string_agg(policyname || '/' || permissive, ',' order by policyname), '')
  from pg_policies where tablename = 'crm_leads'),
  'crm_leads_delete/PERMISSIVE,crm_leads_insert/PERMISSIVE,crm_leads_select/PERMISSIVE,crm_leads_update/PERMISSIVE,mfa_required_when_enrolled/RESTRICTIVE');
select test.check('cat_lead_update_not_converted', (select (pg_get_expr(polqual, polrelid) like '%app_can_write_crm%'
    and pg_get_expr(polqual, polrelid) like '%NOT is_converted%')::text
  from pg_policy where polrelid = to_regclass('public.crm_leads') and polname = 'crm_leads_update'), 'true');
select test.check('cat_lead_delete_manage', (select (pg_get_expr(polqual, polrelid) like '%app_can_manage_crm%'
    and pg_get_expr(polqual, polrelid) like '%app_can_write_crm%')::text
  from pg_policy where polrelid = to_regclass('public.crm_leads') and polname = 'crm_leads_delete'), 'true');
select test.check('cat_lead_no_violations', test.table_violations('crm_leads'), '');
select test.check('cat_ls_no_violations', test.table_violations('crm_lead_statuses'), '');
select test.check('cat_act_no_violations', test.table_violations('crm_activities'), '');
select test.check('cat_assert_fn_ok', test.pg('select public.crm_assert_catalog()::text'), '');
-- PR4 だけ流し直して who_lead_id の列の grant が外れたら、カタログの確認で止まる（例外なら revoke も巻き戻る）
select test.check('cat_assert_catches_who_lead_grant', test.pg(
  'do $d$ begin revoke insert (who_lead_id), update (who_lead_id) on table public.crm_activities from authenticated; perform public.crm_assert_catalog(); end $d$'),
  'error:P0001');
select test.pg('grant insert (who_lead_id), update (who_lead_id) on table public.crm_activities to authenticated');
select test.check('cat_who_lead_grant_kept', test.col_priv('authenticated', 'public.crm_activities', 'who_lead_id', 'insert'), 'true');
select test.check('cat_lead_triggers', (select coalesce(string_agg(tgname, ',' order by tgname), '') from pg_trigger
  where tgrelid = to_regclass('public.crm_leads') and not tgisinternal),
  'change_log_capture,crm_custom_fields_guard,crm_leads_sync_status,crm_touch,crm_untouch_on_rename');

-- =============================================================================
-- 集計
-- =============================================================================
\echo CRM LEADS CHECKS DONE
