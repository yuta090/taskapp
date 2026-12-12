-- =============================================================================
-- CRM PR19（*_crm_account_projects.sql）の挙動検証
-- 前提: run_crm_account_projects.sh が migrations（RED=1 のときは本 migration を除く）と
--   crm_access_accounts_seed.sql（PR1 と同じ人物・組織・space）を流し終えている。
-- 出力: PASS[label] / FAIL[label]（ハーネスが数える）。
--   本 migration が無いときに途中で止まらないよう、取引先とプロジェクトの表に触る文はすべて test.as / test.pg を通す
--   （失敗は 'error:<SQLSTATE>' の文字列で返る）。
--
-- 節:
--   1) 準備（チェックの行・取引先・プロジェクトの space・結び）
--   2) 役割 × 操作の表（9 者 × select / insert / update / delete）。update は誰にも付けない
--   3) 結ぶ人の確認（社内メンバーでないプロジェクトへは結べない・service role は通る）
--   4) 外部キーと決まり（別の組織・別の space の取引先・自分の space・二重・空）
--   5) 役割が変わったら即 0 行
--   6) 表の決まり（列の grant・created_by・change_log）
--   7) 取引先・プロジェクト・space・組織の削除が結びに阻まれない（結びも一緒に消える）
--   8) 表と列の権限・カタログの検査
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
\set sed   'c1000000-0000-0000-0000-00000000000a'
\set sadm  'c1000000-0000-0000-0000-000000000009'
\set s2adm 'c1000000-0000-0000-0000-00000000000d'
\set rc1   'c1000000-0000-0000-0000-00000000000f'
\set rc3   'c1000000-0000-0000-0000-000000000011'
\set A1 'e1000000-0000-0000-0000-000000000001'
\set A3 'e1000000-0000-0000-0000-000000000003'
\set J1 'b2000000-0000-0000-0000-000000000001'
\set J2 'b2000000-0000-0000-0000-000000000002'
\set J3 'b2000000-0000-0000-0000-000000000003'
\set J4 'b2000000-0000-0000-0000-000000000004'
\set J5 'b2000000-0000-0000-0000-000000000005'
\set L1 '88000000-0000-0000-0000-000000000001'
\set L2 '88000000-0000-0000-0000-000000000002'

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

-- crm_account_projects だけを見るカタログの検査（PR1 の assert と同じ観点。migration の crm_assert_catalog とは別に独立に書く）
create or replace function test.ap_violations() returns text language sql as $$
  with t as (
    select c.oid, c.relname, c.relrowsecurity, c.relacl from pg_class c
     where c.relnamespace = 'public'::regnamespace and c.relname = 'crm_account_projects'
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
    -- PERMISSIVE ポリシーが呼ぶ public の関数は 3 関数だけ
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
    select 'touch' from t where not exists (
      select 1 from pg_trigger g join pg_proc f on f.oid = g.tgfoid
       where g.tgrelid = t.oid and not g.tgisinternal and f.proname = 'crm_touch')
    union all
    select 'table_grant' from t
     where has_table_privilege('authenticated', t.oid, 'insert') or has_table_privilege('authenticated', t.oid, 'update')
  ) s
$$;

-- =============================================================================
-- 1) 準備（postgres として）
--   チェック: wr=編集 / ro=見るだけ / mfa=編集 / sed=編集（すべて S1）
--   取引先: A1（S1）/ A3（S2）。プロジェクトの space（O1）: J1〜J5。S3 は別の組織（O2）。
--   結ぶ先は所属行（space_memberships）が要る。wr は J1・J3・J4・J5 に editor で所属、J2 だけ vendor（社内メンバーでない）。
--   sed は J2 に所属行が無い（組織メンバーだが所属していない。app_is_space_internal だけなら editor 扱いで通ってしまう）。
--   結び: L1=A1×J1（S1）/ L2=A3×J1（S2・別 space）
-- =============================================================================
select test.check('setup_access_rows', test.pg(format(
  'insert into public.crm_space_access (space_id, org_id, user_id, can_write) values (%L,%L,%L,true),(%L,%L,%L,false),(%L,%L,%L,true),(%L,%L,%L,true)',
  :'S1', :'O1', :'wr', :'S1', :'O1', :'ro', :'S1', :'O1', :'mfa', :'S1', :'O1', :'sed')), 'rows:4');
\set q_enable_s1 'select public.rpc_crm_enable_space(''b1000000-0000-0000-0000-000000000001'')::text'
\set q_enable_s2 'select public.rpc_crm_enable_space(''b1000000-0000-0000-0000-000000000002'')::text'
select test.check('setup_enable_s1', test.as('authenticated', :'sadm', :'q_enable_s1'), '');
select test.check('setup_enable_s2', test.as('authenticated', :'s2adm', :'q_enable_s2'), '');
select test.check('setup_accounts', test.pg(format(
  'insert into public.crm_accounts (id, space_id, org_id, name) values (%L,%L,%L,%L),(%L,%L,%L,%L)',
  :'A1', :'S1', :'O1', '取引先1', :'A3', :'S2', :'O1', '別 space の取引先')), 'rows:2');
select test.check('setup_project_spaces', test.pg(format(
  'insert into public.spaces (id, org_id, type, name) values (%L,%L,''project'',''納品1''),(%L,%L,''project'',''納品2''),(%L,%L,''project'',''納品3''),(%L,%L,''project'',''納品4''),(%L,%L,''project'',''納品5'')',
  :'J1', :'O1', :'J2', :'O1', :'J3', :'O1', :'J4', :'O1', :'J5', :'O1')), 'rows:5');
insert into public.space_memberships (space_id, user_id, role) values
  (:'J1', :'wr', 'editor'), (:'J3', :'wr', 'editor'), (:'J4', :'wr', 'editor'), (:'J5', :'wr', 'editor');
-- wr は J2 では vendor（組織は member のまま。DB の不変条件に反する食い違いなのでトリガーを止めて入れる）
set session_replication_role = replica;
insert into public.space_memberships (space_id, user_id, role) values (:'J2', :'wr', 'vendor');
set session_replication_role = origin;
select test.check('setup_links', test.pg(format(
  'insert into public.crm_account_projects (id, space_id, org_id, account_id, project_space_id) values (%L,%L,%L,%L,%L),(%L,%L,%L,%L,%L)',
  :'L1', :'S1', :'O1', :'A1', :'J1', :'L2', :'S2', :'O1', :'A3', :'J1')), 'rows:2');

-- =============================================================================
-- 2) 役割 × 操作の表（crm_account_projects）。通るのは wr・ro だけ（ro は select だけ）。
--   外すのは編集のチェックの人（wr は 1 行消せる、ro は 0 行）。update は誰にも付けない（結び直しは消して作る）。
--   select は見える行の数（wr・ro は S1 の L1 だけ。S2 の L2 は見えない）
-- =============================================================================
\set q_sel 'select count(*) from public.crm_account_projects'
\set q_upd 'update public.crm_account_projects set project_space_id = ''b2000000-0000-0000-0000-000000000003'' where id = ''88000000-0000-0000-0000-000000000001'''
\set q_upd_touch 'update public.crm_account_projects set updated_at = now() where id = ''88000000-0000-0000-0000-000000000001'''

create or replace function test.q_ins() returns text language sql as $$
  select format('insert into public.crm_account_projects (space_id, org_id, account_id, project_space_id) values (%L, %L, %L, %L)',
                'b1000000-0000-0000-0000-000000000001', 'a1000000-0000-0000-0000-000000000001',
                'e1000000-0000-0000-0000-000000000001', 'b2000000-0000-0000-0000-000000000004')
$$;
create or replace function test.q_del(p_id text) returns text language sql as $$
  select format('delete from public.crm_account_projects where id = %L', p_id)
$$;

select test.check('m_wr_select',   test.as('authenticated', :'wr', :'q_sel'), '1');
select test.check('m_ro_select',   test.as('authenticated', :'ro', :'q_sel'), '1');
select test.check('m_mem_select',  test.as('authenticated', :'mem', :'q_sel'), '0');
select test.check('m_own_select',  test.as('authenticated', :'own', :'q_sel'), '0');
select test.check('m_cl_select',   test.as('authenticated', :'cl', :'q_sel'), '0');
select test.check('m_vd_select',   test.as('authenticated', :'vd', :'q_sel'), '0');
select test.check('m_o2_select',   test.as('authenticated', :'o2', :'q_sel'), '0');
select test.check('m_anon_select', test.as('anon', null, :'q_sel'), 'error:42501');
select test.check('m_mfa_select',  test.as('authenticated', :'mfa', :'q_sel'), '0');
select test.check('m_mfa_aal2_select', test.as('authenticated', :'mfa', :'q_sel', 'aal2'), '1');

select test.check('m_ro_insert',   test.as('authenticated', :'ro', test.q_ins()), 'error:42501');
select test.check('m_mem_insert',  test.as('authenticated', :'mem', test.q_ins()), 'error:42501');
select test.check('m_own_insert',  test.as('authenticated', :'own', test.q_ins()), 'error:42501');
select test.check('m_cl_insert',   test.as('authenticated', :'cl', test.q_ins()), 'error:42501');
select test.check('m_vd_insert',   test.as('authenticated', :'vd', test.q_ins()), 'error:42501');
select test.check('m_o2_insert',   test.as('authenticated', :'o2', test.q_ins()), 'error:42501');
select test.check('m_anon_insert', test.as('anon', null, test.q_ins()), 'error:42501');
select test.check('m_mfa_insert',  test.as('authenticated', :'mfa', test.q_ins()), 'error:42501');
select test.check('m_none_inserted', test.pg('select count(*) from public.crm_account_projects'), '2');
select test.check('m_wr_insert',   test.as('authenticated', :'wr', test.q_ins()), 'rows:1');

-- update は列も付けていないので、編集のチェックの人でも権限なし（42501）
select test.check('m_wr_update',   test.as('authenticated', :'wr', :'q_upd'), 'error:42501');
select test.check('m_wr_update_touch', test.as('authenticated', :'wr', :'q_upd_touch'), 'error:42501');
select test.check('m_ro_update',   test.as('authenticated', :'ro', :'q_upd'), 'error:42501');
select test.check('m_mem_update',  test.as('authenticated', :'mem', :'q_upd'), 'error:42501');
select test.check('m_own_update',  test.as('authenticated', :'own', :'q_upd'), 'error:42501');
select test.check('m_cl_update',   test.as('authenticated', :'cl', :'q_upd'), 'error:42501');
select test.check('m_vd_update',   test.as('authenticated', :'vd', :'q_upd'), 'error:42501');
select test.check('m_o2_update',   test.as('authenticated', :'o2', :'q_upd'), 'error:42501');
select test.check('m_mfa_update',  test.as('authenticated', :'mfa', :'q_upd'), 'error:42501');
select test.check('m_anon_update', test.as('anon', null, :'q_upd'), 'error:42501');
select test.check('m_project_unchanged', test.pg(format('select project_space_id::text from public.crm_account_projects where id = %L', :'L1')), :'J1');

select test.check('m_ro_delete',   test.as('authenticated', :'ro', test.q_del(:'L1')), 'rows:0');
select test.check('m_mem_delete',  test.as('authenticated', :'mem', test.q_del(:'L1')), 'rows:0');
select test.check('m_own_delete',  test.as('authenticated', :'own', test.q_del(:'L1')), 'rows:0');
select test.check('m_cl_delete',   test.as('authenticated', :'cl', test.q_del(:'L1')), 'rows:0');
select test.check('m_vd_delete',   test.as('authenticated', :'vd', test.q_del(:'L1')), 'rows:0');
select test.check('m_o2_delete',   test.as('authenticated', :'o2', test.q_del(:'L1')), 'rows:0');
select test.check('m_anon_delete', test.as('anon', null, test.q_del(:'L1')), 'error:42501');
select test.check('m_mfa_delete',  test.as('authenticated', :'mfa', test.q_del(:'L1')), 'rows:0');
select test.check('m_wr_other_space_delete', test.as('authenticated', :'wr', test.q_del(:'L2')), 'rows:0');
select test.check('m_l1_still_there', test.pg(format('select count(*) from public.crm_account_projects where id = %L', :'L1')), '1');
select test.check('m_wr_delete',   test.as('authenticated', :'wr', test.q_del(:'L1')), 'rows:1');
select test.check('m_l1_deleted',  test.pg(format('select count(*) from public.crm_account_projects where id = %L', :'L1')), '0');

select test.check('no_policy_recursion', test.as('authenticated', :'wr',
  'select (count(*) > 0)::text from public.crm_account_projects r join public.crm_space_access s on s.space_id = r.space_id'), 'true');

-- =============================================================================
-- 3) 結ぶ人の確認（トリガー crm_account_projects_guard）
--   結ぶ先のプロジェクトに所属している社内メンバーでなければ 42501。wr は J2 では vendor、sed は J2 に所属行が無い。
--   service role・postgres（auth.uid() が空）は通す
-- =============================================================================
\set ins_ap 'insert into public.crm_account_projects (space_id, org_id, account_id, project_space_id) values (%L, %L, %L, %L)'
select test.check('trg_wr_to_non_internal_project', test.as('authenticated', :'wr', format(:'ins_ap', :'S1', :'O1', :'A1', :'J2')), 'error:42501');
select test.check('trg_nothing_inserted', test.pg(format(
  'select count(*) from public.crm_account_projects where project_space_id = %L', :'J2')), '0');
-- 組織メンバーでも、プロジェクトに所属行が無ければ結べない（sed は J2 に所属行が無い）。所属行（社内の editor）を足すと結べる
select test.check('trg_sed_not_member_of_project', test.as('authenticated', :'sed', format(:'ins_ap', :'S1', :'O1', :'A1', :'J2')), 'error:42501');
select test.check('trg_sed_nothing_inserted', test.pg(format(
  'select count(*) from public.crm_account_projects where project_space_id = %L', :'J2')), '0');
select test.check('trg_sed_join_j2', test.pg(format(
  'insert into public.space_memberships (space_id, user_id, role) values (%L, %L, ''editor'')', :'J2', :'sed')), 'rows:1');
select test.check('trg_sed_internal_member_project_ok', test.as('authenticated', :'sed', format(:'ins_ap', :'S1', :'O1', :'A1', :'J2')), 'rows:1');
select test.check('trg_wr_to_internal_project', test.as('authenticated', :'wr', format(:'ins_ap', :'S1', :'O1', :'A1', :'J3')), 'rows:1');
select test.check('trg_service_role_to_non_internal', test.as('service_role', null, format(:'ins_ap', :'S1', :'O1', :'A1', :'J5')), 'rows:1');
select test.check('trg_postgres_to_non_member_project', test.pg(format(:'ins_ap', :'S2', :'O1', :'A3', :'J2')), 'rows:1');
-- 別の組織の space は、利用者なら社内メンバー判定で 42501、auth.uid() が空なら外部キーで 23503
select test.check('trg_wr_to_other_org_space', test.as('authenticated', :'wr', format(:'ins_ap', :'S1', :'O1', :'A1', :'S3')), 'error:42501');
select test.check('trg_fn_shape', (select format('definer=%s lang=%s config=%s', p.prosecdef, l.lanname, array_to_string(p.proconfig, ';'))
  from pg_proc p join pg_language l on l.oid = p.prolang
  where p.oid = to_regprocedure('public.crm_account_projects_guard()')), 'definer=f lang=plpgsql config=search_path=public');
select test.check('trg_fn_authenticated_no_exec', (select has_function_privilege('authenticated', to_regprocedure('public.crm_account_projects_guard()'), 'execute')::text), 'false');
select test.check('trg_fn_service_role_no_exec', (select has_function_privilege('service_role', to_regprocedure('public.crm_account_projects_guard()'), 'execute')::text), 'false');
select test.check('trg_fn_anon_no_exec', (select has_function_privilege('anon', to_regprocedure('public.crm_account_projects_guard()'), 'execute')::text), 'false');
select test.check('trg_fn_public_no_exec', (select (count(*) = 0)::text from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
  where p.oid = to_regprocedure('public.crm_account_projects_guard()') and a.grantee = 0), 'true');
select test.check('trg_before_insert', (select string_agg(tgname || ':' || ((tgtype & 2) = 2)::text || ':' || ((tgtype & 4) = 4)::text, ',')
  from pg_trigger where tgrelid = to_regclass('public.crm_account_projects') and tgname = 'crm_account_projects_guard'),
  'crm_account_projects_guard:true:true');

-- =============================================================================
-- 4) 外部キーと決まり（別の組織・別の space の取引先・自分の space・二重・空）
-- =============================================================================
select test.check('fk_other_space_account', test.pg(format(:'ins_ap', :'S1', :'O1', :'A3', :'J4')), 'error:23503');
select test.check('fk_other_space_account_by_wr', test.as('authenticated', :'wr', format(:'ins_ap', :'S1', :'O1', :'A3', :'J5')), 'error:23503');
select test.check('fk_other_org_project', test.pg(format(:'ins_ap', :'S1', :'O1', :'A1', :'S3')), 'error:23503');
select test.check('fk_wrong_org_for_space', test.pg(format(:'ins_ap', :'S1', :'O2', :'A1', :'J1')), 'error:23503');
select test.check('fk_account_in_other_org_space', test.pg(format(:'ins_ap', :'S3', :'O2', :'A1', :'J1')), 'error:23503');
select test.check('fk_missing_project', test.pg(format(:'ins_ap', :'S1', :'O1', :'A1', 'b2000000-0000-0000-0000-0000000009ff')), 'error:23503');
select test.check('fk_missing_account', test.pg(format(:'ins_ap', :'S1', :'O1', 'e1000000-0000-0000-0000-0000000009ff', :'J4')), 'error:23503');
select test.check('fk_null_account', test.pg(format(
  'insert into public.crm_account_projects (space_id, org_id, project_space_id) values (%L, %L, %L)', :'S1', :'O1', :'J4')), 'error:23502');
select test.check('fk_null_project', test.pg(format(
  'insert into public.crm_account_projects (space_id, org_id, account_id) values (%L, %L, %L)', :'S1', :'O1', :'A1')), 'error:23502');
-- 自分の space（営業の space）には結べない
select test.check('self_project_denied', test.pg(format(:'ins_ap', :'S1', :'O1', :'A1', :'S1')), 'error:23514');
select test.check('self_project_denied_by_wr', test.as('authenticated', :'wr', format(:'ins_ap', :'S1', :'O1', :'A1', :'S1')), 'error:23514');
-- 同じ組み合わせは 1 回だけ（A1×J4 は m_wr_insert で入っている）
select test.check('uq_same_pair', test.pg(format(:'ins_ap', :'S1', :'O1', :'A1', :'J4')), 'error:23505');
select test.check('uq_same_pair_by_wr', test.as('authenticated', :'wr', format(:'ins_ap', :'S1', :'O1', :'A1', :'J4')), 'error:23505');
-- 同じプロジェクトを別の取引先に、同じ取引先に別のプロジェクトを結ぶのは通る（L2 は A3×J1）
select test.check('uq_same_project_other_account', test.pg(format(:'ins_ap', :'S2', :'O1', :'A3', :'J4')), 'rows:1');
select test.check('fk_move_space', test.pg(format(
  'update public.crm_account_projects set space_id = %L where account_id = %L and project_space_id = %L', :'S1', :'A3', :'J4')), 'error:42501');

-- =============================================================================
-- 5) チェックの行が残ったまま役割が変わると、即 0 行
-- =============================================================================
select test.check('rc_setup', test.pg(format(
  'insert into public.crm_space_access (space_id, org_id, user_id, can_write) values (%L,%L,%L,true),(%L,%L,%L,true)',
  :'S1', :'O1', :'rc1', :'S1', :'O1', :'rc3')), 'rows:2');
\set q_rc_cnt 'select count(*) from public.crm_account_projects where space_id = ''b1000000-0000-0000-0000-000000000001'''
select test.check('rc1_reads_before', test.as('authenticated', :'rc1', :'q_rc_cnt'), '4');
select test.check('rc3_reads_before', test.as('authenticated', :'rc3', :'q_rc_cnt'), '4');
update public.org_memberships set role = 'client' where org_id = :'O1' and user_id = :'rc1';
set session_replication_role = replica;
update public.space_memberships set role = 'vendor' where space_id = :'S1' and user_id = :'rc3';
set session_replication_role = origin;
select test.check('rc1_org_client_reads_zero', test.as('authenticated', :'rc1', :'q_rc_cnt'), '0');
select test.check('rc1_org_client_cannot_write', test.as('authenticated', :'rc1', test.q_ins()), 'error:42501');
select test.check('rc3_space_vendor_reads_zero', test.as('authenticated', :'rc3', :'q_rc_cnt'), '0');
select test.check('rc3_space_vendor_cannot_delete', test.as('authenticated', :'rc3',
  'delete from public.crm_account_projects where space_id = ''b1000000-0000-0000-0000-000000000001'''), 'rows:0');

-- =============================================================================
-- 6) 表の決まり
-- =============================================================================
select test.check('created_by_is_wr', test.pg(format(
  'select created_by::text from public.crm_account_projects where account_id = %L and project_space_id = %L', :'A1', :'J3')), :'wr');
select test.check('col_insert_created_by_denied', test.as('authenticated', :'wr', format(
  'insert into public.crm_account_projects (space_id, org_id, account_id, project_space_id, created_by) values (%L, %L, %L, %L, %L)',
  :'S1', :'O1', :'A1', :'J5', :'own')), 'error:42501');
select test.check('col_insert_id_ok', test.as('authenticated', :'wr', format(
  'insert into public.crm_account_projects (id, space_id, org_id, account_id, project_space_id) values (%L, %L, %L, %L, %L)',
  gen_random_uuid(), :'S1', :'O1', :'A1', :'J1')), 'rows:1');
select test.check('change_log_written', test.pg(
  'select (count(*) > 0)::text from public.change_log where table_name = ''crm_account_projects'''), 'true');
select test.check('touch_org_id_postgres', test.pg(format(
  'update public.crm_account_projects set org_id = %L where account_id = %L and project_space_id = %L', :'O2', :'A1', :'J3')), 'error:42501');
select test.check('service_role_other_space_account', test.as('service_role', null, format(:'ins_ap', :'S1', :'O1', :'A3', :'J5')), 'error:23503');

-- =============================================================================
-- 7) 取引先・プロジェクト・space・組織の削除が結びに阻まれない（結びも一緒に消える）
-- =============================================================================
-- 取引先を消すと、その取引先の結びが消える。プロジェクトの space は残る
select test.check('del_account_setup', test.pg(format($q$
  insert into public.crm_accounts (id, space_id, org_id, name) values ('e1000000-0000-0000-0000-000000000401', %1$L, %2$L, '消す取引先');
  insert into public.crm_account_projects (space_id, org_id, account_id, project_space_id) values
    (%1$L, %2$L, 'e1000000-0000-0000-0000-000000000401', %3$L), (%1$L, %2$L, 'e1000000-0000-0000-0000-000000000401', %4$L)
  $q$, :'S1', :'O1', :'J1', :'J3')), 'rows:2');
select test.check('del_account_ok', test.pg('delete from public.crm_accounts where id = ''e1000000-0000-0000-0000-000000000401'''), 'rows:1');
select test.check('del_account_links_gone', test.pg(
  'select count(*) from public.crm_account_projects where account_id = ''e1000000-0000-0000-0000-000000000401'''), '0');
select test.check('del_account_projects_stay', test.pg(format('select count(*) from public.spaces where id in (%L, %L)', :'J1', :'J3')), '2');
-- プロジェクトの space を消すと、その結びが消える。取引先は残る
select test.check('del_project_setup', test.pg(format($q$
  insert into public.spaces (id, org_id, type, name) values ('b2000000-0000-0000-0000-000000000006', %2$L, 'project', '消す納品');
  insert into public.crm_account_projects (space_id, org_id, account_id, project_space_id) values (%1$L, %2$L, %3$L, 'b2000000-0000-0000-0000-000000000006')
  $q$, :'S1', :'O1', :'A1')), 'rows:1');
select test.check('del_project_ok', test.pg('delete from public.spaces where id = ''b2000000-0000-0000-0000-000000000006'''), 'rows:1');
select test.check('del_project_links_gone', test.pg(
  'select count(*) from public.crm_account_projects where project_space_id = ''b2000000-0000-0000-0000-000000000006'''), '0');
select test.check('del_project_account_stays', test.pg(format('select count(*) from public.crm_accounts where id = %L', :'A1')), '1');
-- 営業の space・組織を消しても止まらない
select test.check('del_space_setup', test.pg(format($q$
  insert into public.organizations (id, name) values (%1$L, '消す組織');
  insert into public.spaces (id, org_id, type, name) values (%2$L, %1$L, 'project', '消す営業'), (%3$L, %1$L, 'project', '消す納品先');
  insert into public.crm_accounts (id, space_id, org_id, name) values ('e2000000-0000-0000-0000-000000000601', %2$L, %1$L, '取引先');
  insert into public.crm_account_projects (space_id, org_id, account_id, project_space_id)
    values (%2$L, %1$L, 'e2000000-0000-0000-0000-000000000601', %3$L)
  $q$, 'a1000000-0000-0000-0000-000000000009', 'b1000000-0000-0000-0000-000000000009', 'b2000000-0000-0000-0000-000000000009')), 'rows:1');
select test.check('del_space_ok', test.pg(format('delete from public.spaces where id = %L', 'b1000000-0000-0000-0000-000000000009')), 'rows:1');
select test.check('del_space_links_gone', test.pg(format(
  'select count(*) from public.crm_account_projects where space_id = %L', 'b1000000-0000-0000-0000-000000000009')), '0');
select test.check('del_space_project_stays', test.pg(format('select count(*) from public.spaces where id = %L', 'b2000000-0000-0000-0000-000000000009')), '1');
select test.check('del_org_ok', test.pg(format('delete from public.organizations where id = %L', 'a1000000-0000-0000-0000-000000000009')), 'rows:1');

-- =============================================================================
-- 8) 表と列の権限・カタログの検査
-- =============================================================================
select test.check('tp_select',  test.tbl_priv('authenticated', 'public.crm_account_projects', 'select'), 'true');
select test.check('tp_delete',  test.tbl_priv('authenticated', 'public.crm_account_projects', 'delete'), 'true');
select test.check('tp_insert_table_level', test.tbl_priv('authenticated', 'public.crm_account_projects', 'insert'), 'false');
select test.check('tp_update_table_level', test.tbl_priv('authenticated', 'public.crm_account_projects', 'update'), 'false');
select test.check('tp_insert_id',               test.col_priv('authenticated', 'public.crm_account_projects', 'id', 'insert'), 'true');
select test.check('tp_insert_space_id',         test.col_priv('authenticated', 'public.crm_account_projects', 'space_id', 'insert'), 'true');
select test.check('tp_insert_org_id',           test.col_priv('authenticated', 'public.crm_account_projects', 'org_id', 'insert'), 'true');
select test.check('tp_insert_account_id',       test.col_priv('authenticated', 'public.crm_account_projects', 'account_id', 'insert'), 'true');
select test.check('tp_insert_project_space_id', test.col_priv('authenticated', 'public.crm_account_projects', 'project_space_id', 'insert'), 'true');
select test.check('tp_insert_created_by',       test.col_priv('authenticated', 'public.crm_account_projects', 'created_by', 'insert'), 'false');
select test.check('tp_insert_updated_at',       test.col_priv('authenticated', 'public.crm_account_projects', 'updated_at', 'insert'), 'false');
select test.check('tp_update_account_id',       test.col_priv('authenticated', 'public.crm_account_projects', 'account_id', 'update'), 'false');
select test.check('tp_update_project_space_id', test.col_priv('authenticated', 'public.crm_account_projects', 'project_space_id', 'update'), 'false');
select test.check('tp_update_space_id',         test.col_priv('authenticated', 'public.crm_account_projects', 'space_id', 'update'), 'false');
select test.check('tp_update_updated_by',       test.col_priv('authenticated', 'public.crm_account_projects', 'updated_by', 'update'), 'false');
select test.check('tp_anon_none', (select coalesce(has_any_column_privilege('anon', to_regclass('public.crm_account_projects'), 'select,insert,update')::text, 'missing')), 'false');
select test.check('tp_service_role_writes', test.tbl_priv('service_role', 'public.crm_account_projects', 'insert'), 'true');

select test.check('cat_policies', (select coalesce(string_agg(policyname || '/' || permissive, ',' order by policyname), '')
  from pg_policies where tablename = 'crm_account_projects'),
  'crm_account_projects_delete/PERMISSIVE,crm_account_projects_insert/PERMISSIVE,crm_account_projects_select/PERMISSIVE,crm_account_projects_update/PERMISSIVE,mfa_required_when_enrolled/RESTRICTIVE');
select test.check('cat_no_violations', test.ap_violations(), '');
select test.check('cat_assert_fn_ok', test.pg('select public.crm_assert_catalog()::text'), '');
select test.check('cat_crm_tables', (
  select coalesce(string_agg(relname, ',' order by relname), '') from pg_class
   where relnamespace = 'public'::regnamespace and relkind in ('r', 'p') and relname like 'crm\_%'),
  'crm_account_projects,crm_accounts,crm_activities,crm_contacts,crm_custom_field_defs,crm_lead_statuses,crm_leads,crm_opportunities,crm_opportunity_contact_roles,crm_opportunity_stages,crm_saved_views,crm_sf_apply_ctx,crm_sf_connections,crm_sf_links,crm_sf_sync_runs,crm_sf_sync_settings,crm_sf_user_map,crm_space_access,crm_task_statuses');
-- 外すポリシーは「付けられる人」を含まない（編集のチェックの人が外せる）
select test.check('cat_delete_policy_write_only', (select (pg_get_expr(polqual, polrelid) like '%app_can_write_crm%'
    and pg_get_expr(polqual, polrelid) not like '%app_can_manage_crm%')::text
  from pg_policy where polrelid = to_regclass('public.crm_account_projects') and polname = 'crm_account_projects_delete'), 'true');
select test.check('cat_constraints', (select string_agg(conname || ':' || contype::text, ',' order by conname) from pg_constraint
  where conrelid = to_regclass('public.crm_account_projects') and contype in ('f', 'u', 'c')),
  'crm_account_projects_account_fkey:f,crm_account_projects_created_by_fkey:f,crm_account_projects_not_self:c,crm_account_projects_project_fkey:f,crm_account_projects_space_fkey:f,crm_account_projects_unique:u,crm_account_projects_updated_by_fkey:f');

-- =============================================================================
-- 集計
-- =============================================================================
\echo CRM ACCOUNT PROJECTS CHECKS DONE
