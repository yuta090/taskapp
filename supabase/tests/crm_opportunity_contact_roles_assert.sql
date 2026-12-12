-- =============================================================================
-- CRM PR7（*_crm_opportunity_contact_roles.sql）の挙動検証
-- 前提: run_crm_opportunity_contact_roles.sh が migrations（RED=1 のときは本 migration を除く）と
--   crm_access_accounts_seed.sql（PR1 と同じ人物・組織・space）を流し終えている。
-- 出力: PASS[label] / FAIL[label]（ハーネスが数える）。
--   本 migration が無いときに途中で止まらないよう、商談の責任者の表に触る文はすべて test.as / test.pg を通す
--   （失敗は 'error:<SQLSTATE>' の文字列で返る）。
--
-- 節:
--   1) 準備（チェックの行・フェーズ・取引先・商談・責任者・商談の責任者）
--   2) 役割 × 操作の表（9 者 × select / insert / update / delete）。外すのは編集のチェックの人でよい
--   3) 主（is_primary）は 1 商談に 1 件まで。付け替えは「先に今の主を false → 新しい行を true」
--   4) 別の space・別の組織の商談・責任者を付けると 23503・同じ組み合わせは 1 回だけ
--   5) 役割が変わったら即 0 行
--   6) 表の決まり（role は自由な文字・列の grant・touch・change_log）
--   7) 商談・責任者・space・組織の削除が結びに阻まれない（結びも一緒に消える）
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
\set rc1   'c1000000-0000-0000-0000-00000000000f'
\set rc3   'c1000000-0000-0000-0000-000000000011'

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

\set sadm  'c1000000-0000-0000-0000-000000000009'
\set s2adm 'c1000000-0000-0000-0000-00000000000d'
\set A1 'e1000000-0000-0000-0000-000000000001'
\set A3 'e1000000-0000-0000-0000-000000000003'
\set P1 'd1000000-0000-0000-0000-000000000001'
\set P2 'd1000000-0000-0000-0000-000000000002'
\set P3 'd1000000-0000-0000-0000-000000000003'
\set C1 'f1000000-0000-0000-0000-000000000001'
\set C2 'f1000000-0000-0000-0000-000000000002'
\set C3 'f1000000-0000-0000-0000-000000000003'
\set C4 'f1000000-0000-0000-0000-000000000004'
\set C5 'f1000000-0000-0000-0000-000000000005'
\set R1 '77000000-0000-0000-0000-000000000001'
\set R2 '77000000-0000-0000-0000-000000000002'
\set R3 '77000000-0000-0000-0000-000000000003'
\set R4 '77000000-0000-0000-0000-000000000004'
\set R6 '77000000-0000-0000-0000-000000000006'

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

-- crm_opportunity_contact_roles だけを見るカタログの検査（PR1 の assert と同じ観点。migration の crm_assert_catalog とは別に独立に書く）
create or replace function test.ocr_violations() returns text language sql as $$
  with t as (
    select c.oid, c.relname, c.relrowsecurity, c.relacl from pg_class c
     where c.relnamespace = 'public'::regnamespace and c.relname = 'crm_opportunity_contact_roles'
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
--   取引先: A1（S1）/ A3（S2）。商談: P1・P2（S1）/ P3（S2）。責任者: C1・C2・C5（S1）/ C3（S2）/ C4（O2 の S3）
--   商談の責任者: R1=P1×C1（主・Decision Maker）/ R2=P1×C2 / R3=P2×C1 / R6=P1×C5 / R4=P3×C3（別 space）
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
select test.check('setup_opportunities', test.pg(format(
  'insert into public.crm_opportunities (id, space_id, org_id, account_id, name, stage_name, close_date) values (%L,%L,%L,%L,%L,%L,%L),(%L,%L,%L,%L,%L,%L,%L),(%L,%L,%L,%L,%L,%L,%L)',
  :'P1', :'S1', :'O1', :'A1', '基幹刷新', '見積提出', '2026-12-20', :'P2', :'S1', :'O1', :'A1', '保守契約', '再提案', '2026-12-25',
  :'P3', :'S2', :'O1', :'A3', '別 space の商談', '見積提出', '2026-12-20')), 'rows:3');
select test.check('setup_contacts', test.pg(format(
  'insert into public.crm_contacts (id, space_id, org_id, account_id, last_name) values (%L,%L,%L,%L,%L),(%L,%L,%L,%L,%L),(%L,%L,%L,%L,%L),(%L,%L,%L,%L,%L),(%L,%L,%L,%L,%L)',
  :'C1', :'S1', :'O1', :'A1', '田中', :'C2', :'S1', :'O1', :'A1', '佐藤', :'C5', :'S1', :'O1', :'A1', '鈴木',
  :'C3', :'S2', :'O1', :'A3', '別 space の責任者', :'C4', :'S3', :'O2', null, '他社の責任者')), 'rows:5');
select test.check('setup_roles', test.pg(format(
  'insert into public.crm_opportunity_contact_roles (id, space_id, org_id, opportunity_id, contact_id, role, is_primary) values '
  '(%L,%L,%L,%L,%L,%L,true),(%L,%L,%L,%L,%L,%L,false),(%L,%L,%L,%L,%L,null,false),(%L,%L,%L,%L,%L,%L,false),(%L,%L,%L,%L,%L,%L,false)',
  :'R1', :'S1', :'O1', :'P1', :'C1', 'Decision Maker',
  :'R2', :'S1', :'O1', :'P1', :'C2', 'Influencer',
  :'R3', :'S1', :'O1', :'P2', :'C1',
  :'R6', :'S1', :'O1', :'P1', :'C5', 'Other',
  :'R4', :'S2', :'O1', :'P3', :'C3', 'Evaluator')), 'rows:5');

-- =============================================================================
-- 2) 役割 × 操作の表（crm_opportunity_contact_roles）。通るのは wr・ro だけ（ro は select だけ）。
--   外すのは編集のチェックの人でよい（付けられる人は要らない）→ wr は 1 行消せる、ro は 0 行
--   select は見える行の数（wr・ro は S1 の 4 行だけ。S2 の R4 は見えない）
-- =============================================================================
\set q_sel 'select count(*) from public.crm_opportunity_contact_roles'
\set q_upd 'update public.crm_opportunity_contact_roles set role = ''Evaluator'' where id = ''77000000-0000-0000-0000-000000000002'''

create or replace function test.q_ins() returns text language sql as $$
  select format('insert into public.crm_opportunity_contact_roles (space_id, org_id, opportunity_id, contact_id, role) values (%L, %L, %L, %L, %L)',
                'b1000000-0000-0000-0000-000000000001', 'a1000000-0000-0000-0000-000000000001',
                'd1000000-0000-0000-0000-000000000002', 'f1000000-0000-0000-0000-000000000002', 'Economic Buyer')
$$;
create or replace function test.q_del(p_id text) returns text language sql as $$
  select format('delete from public.crm_opportunity_contact_roles where id = %L', p_id)
$$;

select test.check('m_wr_select',   test.as('authenticated', :'wr', :'q_sel'), '4');
select test.check('m_ro_select',   test.as('authenticated', :'ro', :'q_sel'), '4');
select test.check('m_mem_select',  test.as('authenticated', :'mem', :'q_sel'), '0');
select test.check('m_own_select',  test.as('authenticated', :'own', :'q_sel'), '0');
select test.check('m_cl_select',   test.as('authenticated', :'cl', :'q_sel'), '0');
select test.check('m_vd_select',   test.as('authenticated', :'vd', :'q_sel'), '0');
select test.check('m_o2_select',   test.as('authenticated', :'o2', :'q_sel'), '0');
select test.check('m_anon_select', test.as('anon', null, :'q_sel'), 'error:42501');
select test.check('m_mfa_select',  test.as('authenticated', :'mfa', :'q_sel'), '0');
select test.check('m_mfa_aal2_select', test.as('authenticated', :'mfa', :'q_sel', 'aal2'), '4');

select test.check('m_ro_insert',   test.as('authenticated', :'ro', test.q_ins()), 'error:42501');
select test.check('m_mem_insert',  test.as('authenticated', :'mem', test.q_ins()), 'error:42501');
select test.check('m_own_insert',  test.as('authenticated', :'own', test.q_ins()), 'error:42501');
select test.check('m_cl_insert',   test.as('authenticated', :'cl', test.q_ins()), 'error:42501');
select test.check('m_vd_insert',   test.as('authenticated', :'vd', test.q_ins()), 'error:42501');
select test.check('m_o2_insert',   test.as('authenticated', :'o2', test.q_ins()), 'error:42501');
select test.check('m_anon_insert', test.as('anon', null, test.q_ins()), 'error:42501');
select test.check('m_mfa_insert',  test.as('authenticated', :'mfa', test.q_ins()), 'error:42501');
select test.check('m_wr_insert',   test.as('authenticated', :'wr', test.q_ins()), 'rows:1');

select test.check('m_wr_update',   test.as('authenticated', :'wr', :'q_upd'), 'rows:1');
select test.check('m_ro_update',   test.as('authenticated', :'ro', :'q_upd'), 'rows:0');
select test.check('m_mem_update',  test.as('authenticated', :'mem', :'q_upd'), 'rows:0');
select test.check('m_own_update',  test.as('authenticated', :'own', :'q_upd'), 'rows:0');
select test.check('m_cl_update',   test.as('authenticated', :'cl', :'q_upd'), 'rows:0');
select test.check('m_vd_update',   test.as('authenticated', :'vd', :'q_upd'), 'rows:0');
select test.check('m_o2_update',   test.as('authenticated', :'o2', :'q_upd'), 'rows:0');
select test.check('m_anon_update', test.as('anon', null, :'q_upd'), 'error:42501');
select test.check('m_mfa_update',  test.as('authenticated', :'mfa', :'q_upd'), 'rows:0');
select test.check('m_role_updated', test.pg(format('select role from public.crm_opportunity_contact_roles where id = %L', :'R2')), 'Evaluator');

select test.check('m_ro_delete',   test.as('authenticated', :'ro', test.q_del(:'R6')), 'rows:0');
select test.check('m_mem_delete',  test.as('authenticated', :'mem', test.q_del(:'R6')), 'rows:0');
select test.check('m_own_delete',  test.as('authenticated', :'own', test.q_del(:'R6')), 'rows:0');
select test.check('m_cl_delete',   test.as('authenticated', :'cl', test.q_del(:'R6')), 'rows:0');
select test.check('m_vd_delete',   test.as('authenticated', :'vd', test.q_del(:'R6')), 'rows:0');
select test.check('m_o2_delete',   test.as('authenticated', :'o2', test.q_del(:'R6')), 'rows:0');
select test.check('m_anon_delete', test.as('anon', null, test.q_del(:'R6')), 'error:42501');
select test.check('m_mfa_delete',  test.as('authenticated', :'mfa', test.q_del(:'R6')), 'rows:0');
select test.check('m_wr_other_space_delete', test.as('authenticated', :'wr', test.q_del(:'R4')), 'rows:0');
select test.check('m_r6_still_there', test.pg(format('select count(*) from public.crm_opportunity_contact_roles where id = %L', :'R6')), '1');
-- 編集のチェックの人は、付けられる人でなくても外せる（wr は組織 member・space viewer）
select test.check('m_wr_delete',   test.as('authenticated', :'wr', test.q_del(:'R6')), 'rows:1');
select test.check('m_r6_deleted',  test.pg(format('select count(*) from public.crm_opportunity_contact_roles where id = %L', :'R6')), '0');

select test.check('no_policy_recursion', test.as('authenticated', :'wr',
  'select (count(*) > 0)::text from public.crm_opportunity_contact_roles r join public.crm_space_access s on s.space_id = r.space_id'), 'true');

-- =============================================================================
-- 3) 主（is_primary）は 1 商談に 1 件まで。付け替えは「先に今の主を false → 新しい行を true」
--   P1 は R1（C1）が主。R2（C2）を主にしようとすると 23505
-- =============================================================================
select test.check('pr_second_primary', test.pg(format(
  'update public.crm_opportunity_contact_roles set is_primary = true where id = %L', :'R2')), 'error:23505');
select test.check('pr_second_primary_by_wr', test.as('authenticated', :'wr', format(
  'update public.crm_opportunity_contact_roles set is_primary = true where id = %L', :'R2')), 'error:23505');
select test.check('pr_insert_second_primary', test.pg(format(
  'insert into public.crm_opportunity_contact_roles (space_id, org_id, opportunity_id, contact_id, is_primary) values (%L, %L, %L, %L, true)',
  :'S1', :'O1', :'P1', :'C5')), 'error:23505');
select test.check('pr_both_true_one_statement', test.pg(format(
  'update public.crm_opportunity_contact_roles set is_primary = true where opportunity_id = %L', :'P1')), 'error:23505');
-- 別の商談の主とは別枠（P2 の R3 を主にできる）
select test.check('pr_other_opportunity_ok', test.as('authenticated', :'wr', format(
  'update public.crm_opportunity_contact_roles set is_primary = true where id = %L', :'R3')), 'rows:1');
-- 付け替え: 今の主を false → 新しい行を true
select test.check('pr_swap_step1', test.as('authenticated', :'wr', format(
  'update public.crm_opportunity_contact_roles set is_primary = false where id = %L', :'R1')), 'rows:1');
select test.check('pr_swap_step2', test.as('authenticated', :'wr', format(
  'update public.crm_opportunity_contact_roles set is_primary = true where id = %L', :'R2')), 'rows:1');
select test.check('pr_swap_result', test.pg(format(
  'select string_agg(contact_id::text, '','') from public.crm_opportunity_contact_roles where opportunity_id = %L and is_primary', :'P1')), :'C2');
-- 主が 0 件の商談もある（全部 false にできる）
select test.check('pr_unset', test.as('authenticated', :'wr', format(
  'update public.crm_opportunity_contact_roles set is_primary = false where id = %L', :'R2')), 'rows:1');
select test.check('pr_none_primary', test.pg(format(
  'select count(*) from public.crm_opportunity_contact_roles where opportunity_id = %L and is_primary', :'P1')), '0');
select test.check('pr_null_denied', test.pg(format(
  'update public.crm_opportunity_contact_roles set is_primary = null where id = %L', :'R1')), 'error:23502');
select test.check('pr_default_false', test.pg(format(
  'select is_primary::text from public.crm_opportunity_contact_roles where id = %L', :'R1')), 'false');

-- =============================================================================
-- 4) 別の space・別の組織の商談・責任者を付けると 23503（組み合わせ外部キー）・同じ組み合わせは 1 回だけ
-- =============================================================================
\set ins_ocr 'insert into public.crm_opportunity_contact_roles (space_id, org_id, opportunity_id, contact_id) values (%L, %L, %L, %L)'
select test.check('fk_other_space_opportunity', test.pg(format(:'ins_ocr', :'S1', :'O1', :'P3', :'C5')), 'error:23503');
select test.check('fk_other_space_contact', test.pg(format(:'ins_ocr', :'S1', :'O1', :'P2', :'C3')), 'error:23503');
select test.check('fk_other_space_both', test.pg(format(:'ins_ocr', :'S1', :'O1', :'P3', :'C4')), 'error:23503');
select test.check('fk_other_space_contact_by_wr', test.as('authenticated', :'wr', format(:'ins_ocr', :'S1', :'O1', :'P2', :'C3')), 'error:23503');
select test.check('fk_other_space_opportunity_by_wr', test.as('authenticated', :'wr', format(:'ins_ocr', :'S1', :'O1', :'P3', :'C5')), 'error:23503');
select test.check('fk_other_org_contact', test.pg(format(:'ins_ocr', :'S1', :'O1', :'P2', :'C4')), 'error:23503');
select test.check('fk_wrong_org_for_space', test.pg(format(:'ins_ocr', :'S1', :'O2', :'P2', :'C5')), 'error:23503');
select test.check('fk_missing_opportunity', test.pg(format(:'ins_ocr', :'S1', :'O1', 'd1000000-0000-0000-0000-0000000009ff', :'C5')), 'error:23503');
select test.check('fk_missing_contact', test.pg(format(:'ins_ocr', :'S1', :'O1', :'P2', 'f1000000-0000-0000-0000-0000000009ff')), 'error:23503');
select test.check('fk_null_opportunity', test.pg(format(
  'insert into public.crm_opportunity_contact_roles (space_id, org_id, contact_id) values (%L, %L, %L)', :'S1', :'O1', :'C5')), 'error:23502');
select test.check('fk_null_contact', test.pg(format(
  'insert into public.crm_opportunity_contact_roles (space_id, org_id, opportunity_id) values (%L, %L, %L)', :'S1', :'O1', :'P2')), 'error:23502');
select test.check('uq_same_pair', test.pg(format(:'ins_ocr', :'S1', :'O1', :'P1', :'C1')), 'error:23505');
select test.check('uq_same_pair_by_wr', test.as('authenticated', :'wr', format(:'ins_ocr', :'S1', :'O1', :'P1', :'C1')), 'error:23505');
-- 同じ責任者を別の商談に、同じ商談に別の責任者を付けるのは通る
select test.check('uq_same_contact_other_opportunity', test.as('authenticated', :'wr', format(:'ins_ocr', :'S1', :'O1', :'P2', :'C5')), 'rows:1');
-- 商談・責任者の付け替えはできない（外して付け直す）
select test.check('fk_update_opportunity_denied', test.as('authenticated', :'wr', format(
  'update public.crm_opportunity_contact_roles set opportunity_id = %L where id = %L', :'P2', :'R2')), 'error:42501');
select test.check('fk_update_contact_denied', test.as('authenticated', :'wr', format(
  'update public.crm_opportunity_contact_roles set contact_id = %L where id = %L', :'C5', :'R2')), 'error:42501');
select test.check('fk_move_space', test.pg(format(
  'update public.crm_opportunity_contact_roles set space_id = %L where id = %L', :'S2', :'R2')), 'error:42501');

-- =============================================================================
-- 5) チェックの行が残ったまま役割が変わると、即 0 行
-- =============================================================================
select test.check('rc_setup', test.pg(format(
  'insert into public.crm_space_access (space_id, org_id, user_id, can_write) values (%L,%L,%L,true),(%L,%L,%L,true)',
  :'S1', :'O1', :'rc1', :'S1', :'O1', :'rc3')), 'rows:2');
\set q_r1 'select count(*) from public.crm_opportunity_contact_roles where id = ''77000000-0000-0000-0000-000000000001'''
select test.check('rc1_reads_before', test.as('authenticated', :'rc1', :'q_r1'), '1');
select test.check('rc3_reads_before', test.as('authenticated', :'rc3', :'q_r1'), '1');
update public.org_memberships set role = 'client' where org_id = :'O1' and user_id = :'rc1';
set session_replication_role = replica;
update public.space_memberships set role = 'vendor' where space_id = :'S1' and user_id = :'rc3';
set session_replication_role = origin;
select test.check('rc1_org_client_reads_zero', test.as('authenticated', :'rc1', :'q_r1'), '0');
select test.check('rc1_org_client_cannot_write', test.as('authenticated', :'rc1', test.q_ins()), 'error:42501');
select test.check('rc3_space_vendor_reads_zero', test.as('authenticated', :'rc3', :'q_r1'), '0');
select test.check('rc3_space_vendor_cannot_update', test.as('authenticated', :'rc3', :'q_upd'), 'rows:0');
select test.check('rc3_space_vendor_cannot_delete', test.as('authenticated', :'rc3', test.q_del(:'R2')), 'rows:0');

-- =============================================================================
-- 6) 表の決まり
-- =============================================================================
-- role は SF の API 値でも、知らない値でも、空でも入る（check 制約を付けない）
select test.check('role_free_text', test.as('authenticated', :'wr', format(
  'update public.crm_opportunity_contact_roles set role = %L where id = %L', 'Custom Role__c', :'R1')), 'rows:1');
select test.check('role_free_text_value', test.pg(format('select role from public.crm_opportunity_contact_roles where id = %L', :'R1')), 'Custom Role__c');
select test.check('role_null_ok', test.as('authenticated', :'wr', format(
  'update public.crm_opportunity_contact_roles set role = null where id = %L', :'R1')), 'rows:1');
select test.check('uq_sf_id_first', test.pg(format('update public.crm_opportunity_contact_roles set sf_id = %L where id = %L', '00K000000000001', :'R1')), 'rows:1');
select test.check('uq_sf_id_same_space', test.pg(format('update public.crm_opportunity_contact_roles set sf_id = %L where id = %L', '00K000000000001', :'R2')), 'error:23505');
select test.check('touch_update_by_wr', test.as('authenticated', :'wr', format(
  'update public.crm_opportunity_contact_roles set role = %L where id = %L', 'Technical Buyer', :'R2')), 'rows:1');
select test.check('touch_updated_by_is_wr', test.pg(format('select updated_by::text from public.crm_opportunity_contact_roles where id = %L', :'R2')), :'wr');
select test.check('touch_space_id_authenticated', test.as('authenticated', :'wr', format(
  'update public.crm_opportunity_contact_roles set space_id = %L where id = %L', :'S2', :'R2')), 'error:42501');
select test.check('touch_org_id_postgres', test.pg(format(
  'update public.crm_opportunity_contact_roles set org_id = %L where id = %L', :'O2', :'R2')), 'error:42501');
select test.check('col_insert_created_by_denied', test.as('authenticated', :'wr', format(
  'insert into public.crm_opportunity_contact_roles (space_id, org_id, opportunity_id, contact_id, created_by) values (%L, %L, %L, %L, %L)',
  :'S1', :'O1', :'P2', :'C2', :'own')), 'error:42501');
select test.check('col_update_updated_by_denied', test.as('authenticated', :'wr', format(
  'update public.crm_opportunity_contact_roles set updated_by = %L where id = %L', :'own', :'R2')), 'error:42501');
select test.check('col_update_id_denied', test.as('authenticated', :'wr', format(
  'update public.crm_opportunity_contact_roles set id = gen_random_uuid() where id = %L', :'R2')), 'error:42501');
select test.check('col_insert_setup_contact', test.pg(format(
  'insert into public.crm_contacts (id, space_id, org_id, account_id, last_name) values (%L,%L,%L,%L,%L)',
  'f1000000-0000-0000-0000-000000000006', :'S1', :'O1', :'A1', '高橋')), 'rows:1');
select test.check('col_insert_with_custom_fields', test.as('authenticated', :'wr', format(
  'insert into public.crm_opportunity_contact_roles (space_id, org_id, opportunity_id, contact_id, custom_fields) values (%L, %L, %L, %L, %L)',
  :'S1', :'O1', :'P2', 'f1000000-0000-0000-0000-000000000006', '{"Foo__c": 1}')), 'rows:1');
select test.check('change_log_written', test.pg(format(
  'select count(*) > 0 from public.change_log where table_name = %L and row_pk ->> %L = %L', 'crm_opportunity_contact_roles', 'id', :'R2')), 'true');
select test.check('service_role_insert', test.as('service_role', null, format(:'ins_ocr', :'S1', :'O1', :'P1', :'C5')), 'rows:1');
select test.check('service_role_other_space_contact', test.as('service_role', null, format(:'ins_ocr', :'S1', :'O1', :'P2', :'C3')), 'error:23503');

-- =============================================================================
-- 7) 商談・責任者・space・組織の削除が結びに阻まれない（結びも一緒に消える）
-- =============================================================================
-- 責任者 C2 を消すと、C2 の結び（P1×C2 と P2×C2）が消える。商談 P1・責任者 C1 は残る
select test.check('del_contact_has_roles', test.pg(format(
  'select count(*) from public.crm_opportunity_contact_roles where contact_id = %L', :'C2')), '2');
select test.check('del_contact_ok', test.pg(format('delete from public.crm_contacts where id = %L', :'C2')), 'rows:1');
select test.check('del_contact_roles_gone', test.pg(format(
  'select count(*) from public.crm_opportunity_contact_roles where contact_id = %L', :'C2')), '0');
select test.check('del_contact_opportunity_stays', test.pg(format('select count(*) from public.crm_opportunities where id = %L', :'P1')), '1');
select test.check('del_contact_other_roles_stay', test.pg(format(
  'select count(*) from public.crm_opportunity_contact_roles where id = %L', :'R1')), '1');
-- 商談 P2 を消すと、P2 の結びが消える。責任者 C1・C5 は残る
select test.check('del_opportunity_has_roles', test.pg(format(
  'select count(*) from public.crm_opportunity_contact_roles where opportunity_id = %L', :'P2')), '3');
select test.check('del_opportunity_ok', test.pg(format('delete from public.crm_opportunities where id = %L', :'P2')), 'rows:1');
select test.check('del_opportunity_roles_gone', test.pg(format(
  'select count(*) from public.crm_opportunity_contact_roles where opportunity_id = %L', :'P2')), '0');
select test.check('del_opportunity_contacts_stay', test.pg(format(
  'select count(*) from public.crm_contacts where id in (%L, %L)', :'C1', :'C5')), '2');
-- 取引先を消すと責任者が消え（cascade）、その結びも消える。商談のある取引先は商談が止める（PR3 の決まり）ので、別の取引先で確かめる
select test.check('del_account_setup', test.pg(format($q$
  insert into public.crm_accounts (id, space_id, org_id, name) values ('e1000000-0000-0000-0000-000000000301', %1$L, %2$L, '消す取引先');
  insert into public.crm_contacts (id, space_id, org_id, account_id, last_name) values ('f1000000-0000-0000-0000-000000000301', %1$L, %2$L, 'e1000000-0000-0000-0000-000000000301', '消える責任者');
  insert into public.crm_opportunity_contact_roles (id, space_id, org_id, opportunity_id, contact_id) values ('77000000-0000-0000-0000-000000000301', %1$L, %2$L, %3$L, 'f1000000-0000-0000-0000-000000000301')
  $q$, :'S1', :'O1', :'P1')), 'rows:1');
select test.check('del_account_ok', test.pg('delete from public.crm_accounts where id = ''e1000000-0000-0000-0000-000000000301'''), 'rows:1');
select test.check('del_account_roles_gone', test.pg(
  'select count(*) from public.crm_opportunity_contact_roles where id = ''77000000-0000-0000-0000-000000000301'''), '0');

select test.check('del_space_setup', test.pg(format($q$
  insert into public.organizations (id, name) values (%1$L, '消す組織');
  insert into public.spaces (id, org_id, type, name) values (%2$L, %1$L, 'project', '消す営業');
  select public.crm_seed_opportunity_stages(%2$L, %1$L);
  insert into public.crm_contacts (id, space_id, org_id, last_name) values ('f2000000-0000-0000-0000-000000000601', %2$L, %1$L, '責任者');
  insert into public.crm_opportunities (id, space_id, org_id, name) values ('d2000000-0000-0000-0000-000000000601', %2$L, %1$L, '商談');
  insert into public.crm_opportunity_contact_roles (space_id, org_id, opportunity_id, contact_id, is_primary)
    values (%2$L, %1$L, 'd2000000-0000-0000-0000-000000000601', 'f2000000-0000-0000-0000-000000000601', true)
  $q$, 'a1000000-0000-0000-0000-000000000009', 'b1000000-0000-0000-0000-000000000009')), 'rows:1');
select test.check('del_space_ok', test.pg(format('delete from public.spaces where id = %L', 'b1000000-0000-0000-0000-000000000009')), 'rows:1');
select test.check('del_space_roles_gone', test.pg(format(
  'select count(*) from public.crm_opportunity_contact_roles where space_id = %L', 'b1000000-0000-0000-0000-000000000009')), '0');
select test.check('del_org_ok', test.pg(format('delete from public.organizations where id = %L', 'a1000000-0000-0000-0000-000000000009')), 'rows:1');

-- =============================================================================
-- 8) 表と列の権限・カタログの検査
-- =============================================================================
select test.check('tp_select',  test.tbl_priv('authenticated', 'public.crm_opportunity_contact_roles', 'select'), 'true');
select test.check('tp_delete',  test.tbl_priv('authenticated', 'public.crm_opportunity_contact_roles', 'delete'), 'true');
select test.check('tp_insert_table_level', test.tbl_priv('authenticated', 'public.crm_opportunity_contact_roles', 'insert'), 'false');
select test.check('tp_update_table_level', test.tbl_priv('authenticated', 'public.crm_opportunity_contact_roles', 'update'), 'false');
select test.check('tp_insert_opportunity_id', test.col_priv('authenticated', 'public.crm_opportunity_contact_roles', 'opportunity_id', 'insert'), 'true');
select test.check('tp_insert_contact_id',     test.col_priv('authenticated', 'public.crm_opportunity_contact_roles', 'contact_id', 'insert'), 'true');
select test.check('tp_insert_role',           test.col_priv('authenticated', 'public.crm_opportunity_contact_roles', 'role', 'insert'), 'true');
select test.check('tp_insert_is_primary',     test.col_priv('authenticated', 'public.crm_opportunity_contact_roles', 'is_primary', 'insert'), 'true');
select test.check('tp_insert_created_by',     test.col_priv('authenticated', 'public.crm_opportunity_contact_roles', 'created_by', 'insert'), 'false');
select test.check('tp_insert_updated_at',     test.col_priv('authenticated', 'public.crm_opportunity_contact_roles', 'updated_at', 'insert'), 'false');
select test.check('tp_update_role',           test.col_priv('authenticated', 'public.crm_opportunity_contact_roles', 'role', 'update'), 'true');
select test.check('tp_update_is_primary',     test.col_priv('authenticated', 'public.crm_opportunity_contact_roles', 'is_primary', 'update'), 'true');
select test.check('tp_update_opportunity_id', test.col_priv('authenticated', 'public.crm_opportunity_contact_roles', 'opportunity_id', 'update'), 'false');
select test.check('tp_update_contact_id',     test.col_priv('authenticated', 'public.crm_opportunity_contact_roles', 'contact_id', 'update'), 'false');
select test.check('tp_update_id',             test.col_priv('authenticated', 'public.crm_opportunity_contact_roles', 'id', 'update'), 'false');
select test.check('tp_update_space_id',       test.col_priv('authenticated', 'public.crm_opportunity_contact_roles', 'space_id', 'update'), 'false');
select test.check('tp_update_org_id',         test.col_priv('authenticated', 'public.crm_opportunity_contact_roles', 'org_id', 'update'), 'false');
select test.check('tp_update_updated_by',     test.col_priv('authenticated', 'public.crm_opportunity_contact_roles', 'updated_by', 'update'), 'false');
select test.check('tp_anon_none', (select coalesce(has_any_column_privilege('anon', to_regclass('public.crm_opportunity_contact_roles'), 'select,insert,update')::text, 'missing')), 'false');
select test.check('tp_service_role_writes', test.tbl_priv('service_role', 'public.crm_opportunity_contact_roles', 'insert'), 'true');

select test.check('cat_policies', (select coalesce(string_agg(policyname || '/' || permissive, ',' order by policyname), '')
  from pg_policies where tablename = 'crm_opportunity_contact_roles'),
  'crm_opportunity_contact_roles_delete/PERMISSIVE,crm_opportunity_contact_roles_insert/PERMISSIVE,crm_opportunity_contact_roles_select/PERMISSIVE,crm_opportunity_contact_roles_update/PERMISSIVE,mfa_required_when_enrolled/RESTRICTIVE');
select test.check('cat_no_violations', test.ocr_violations(), '');
select test.check('cat_assert_fn_ok', test.pg('select public.crm_assert_catalog()::text'), '');
select test.check('cat_crm_tables', (
  select coalesce(string_agg(relname, ',' order by relname), '') from pg_class
   where relnamespace = 'public'::regnamespace and relkind in ('r', 'p') and relname like 'crm\_%'),
  'crm_account_projects,crm_accounts,crm_activities,crm_contacts,crm_custom_field_defs,crm_lead_statuses,crm_leads,crm_opportunities,crm_opportunity_contact_roles,crm_opportunity_stages,crm_saved_views,crm_sf_apply_ctx,crm_sf_connections,crm_sf_links,crm_sf_sync_runs,crm_sf_sync_settings,crm_sf_user_map,crm_space_access,crm_task_statuses');
-- 外すポリシーは「付けられる人」を含まない（商談・取引先と違う）
select test.check('cat_delete_policy_write_only', (select (pg_get_expr(polqual, polrelid) like '%app_can_write_crm%'
    and pg_get_expr(polqual, polrelid) not like '%app_can_manage_crm%')::text
  from pg_policy where polrelid = to_regclass('public.crm_opportunity_contact_roles') and polname = 'crm_opportunity_contact_roles_delete'), 'true');
-- 主は部分一意索引で守られている
select test.check('cat_one_primary_index', (select (indisunique and pg_get_expr(indpred, indrelid) = 'is_primary')::text
  from pg_index where indexrelid = to_regclass('public.crm_ocr_one_primary')), 'true');

-- =============================================================================
-- 集計
-- =============================================================================
\echo CRM OPPORTUNITY CONTACT ROLES CHECKS DONE
