-- =============================================================================
-- CRM PR1（*_crm_access_accounts.sql）の挙動検証
-- 前提: run_crm_access_accounts.sh が migrations（RED=1 のときは本 migration を除く）と
--   crm_access_accounts_seed.sql を流し終えている。
-- 出力: PASS[label] / FAIL[label]（ハーネスが数える）。
--   本 migration が無いときに途中で止まらないよう、CRM の物に触る文はすべて test.as / test.pg を通す
--   （失敗は 'error:<SQLSTATE>' の文字列で返る）。
--
-- 節:
--   1) 準備（チェックの行・取引先）
--   2) 役割 × 操作の表（9 者 × select / insert / update / delete）
--   3) 削除できる人（付けられる人かつ編集のチェック）
--   4) 役割が変わったら即 0 行
--   5) チェックの表に client / vendor・組織の外の人を入れられない（service role でも）
--   6) 付けられる人
--   7) 取引先の表の決まり（外部キー・space_id の書き換え・生成列・一意・列の grant）
--   8) space・組織の削除が通る
--   9) rpc_crm_enable_space
--  10) 関数と表の権限
--  11) カタログの検査（全 crm_ 表）と、欠けた表で落ちること
-- =============================================================================
set client_min_messages = notice;

\set O1 'a1000000-0000-0000-0000-000000000001'
\set O2 'a1000000-0000-0000-0000-000000000002'
\set O3 'a1000000-0000-0000-0000-000000000003'
\set S1 'b1000000-0000-0000-0000-000000000001'
\set S2 'b1000000-0000-0000-0000-000000000002'
\set S3 'b1000000-0000-0000-0000-000000000003'
\set S4 'b1000000-0000-0000-0000-000000000004'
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
\set svw   'c1000000-0000-0000-0000-00000000000b'
\set cadm  'c1000000-0000-0000-0000-00000000000c'
\set s2adm 'c1000000-0000-0000-0000-00000000000d'
\set madm  'c1000000-0000-0000-0000-00000000000e'
\set rc1   'c1000000-0000-0000-0000-00000000000f'
\set rc2   'c1000000-0000-0000-0000-000000000010'
\set rc3   'c1000000-0000-0000-0000-000000000011'
\set new1  'c1000000-0000-0000-0000-000000000012'
\set oadm  'c1000000-0000-0000-0000-000000000020'
\set z1    'c1000000-0000-0000-0000-000000000021'
\set A1 'e1000000-0000-0000-0000-000000000001'
\set A2 'e1000000-0000-0000-0000-000000000002'
\set A3 'e1000000-0000-0000-0000-000000000003'
\set A4 'e1000000-0000-0000-0000-000000000004'
\set AD1 'e1000000-0000-0000-0000-000000000011'
\set AD2 'e1000000-0000-0000-0000-000000000012'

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
--   p_uid が null なら sub の無い claims（anon・service_role・postgres 用）。p_headers は request.headers（JSON の文字列）。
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

-- カタログの検査（migration の末尾の確認とは別に、ここで独立に書く）。違反を '<表>:<種類>' で返す
--   rls          RLS が無効
--   mfa          mfa_required_when_enrolled の RESTRICTIVE（for all・using と with check に mfa_satisfied()）が無い
--   policy_fn:<名前>  PERMISSIVE ポリシーが 3 関数のどれも呼ばない、または 3 関数以外の public の関数を呼ぶ
--   anon_or_public    anon か PUBLIC に表か列の権限がある
--   space_fk     (space_id, org_id) → spaces (id, org_id) の外部キーが無い
--   change_log   change_log_capture のトリガーが無い
--   touch        crm_touch のトリガーが無い（crm_space_access は除く）
--   table_grant  authenticated に表単位の insert / update がある（列の grant だけ許す）
--   view         この表に依存するビュー・マテビューがある
create or replace function test.crm_catalog_violations() returns setof text language sql as $$
  with t as (
    select c.oid, c.relname, c.relrowsecurity, c.relacl
      from pg_class c
     where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p') and c.relname like 'crm\_%'
  ), crm_fn as (
    select array['app_can_read_crm', 'app_can_write_crm', 'app_can_manage_crm']::name[] as names
  ), pol_fn as (
    select p.polrelid, p.polname, f.proname
      from pg_policy p
      join pg_depend d on d.classid = 'pg_policy'::regclass and d.objid = p.oid and d.refclassid = 'pg_proc'::regclass
      join pg_proc f on f.oid = d.refobjid and f.pronamespace = 'public'::regnamespace
     where p.polpermissive
  )
  select v from (
    select t.relname || ':rls' as v from t where not t.relrowsecurity
    union all
    select t.relname || ':mfa' from t
     where not exists (
       select 1 from pg_policy p
        where p.polrelid = t.oid and p.polname = 'mfa_required_when_enrolled' and not p.polpermissive and p.polcmd = '*'
          and pg_get_expr(p.polqual, p.polrelid) like '%mfa_satisfied()%'
          and pg_get_expr(p.polwithcheck, p.polrelid) like '%mfa_satisfied()%')
    union all
    select t.relname || ':policy_fn:' || p.polname from t join pg_policy p on p.polrelid = t.oid, crm_fn
     where p.polpermissive
       and (not exists (select 1 from pol_fn x where x.polrelid = p.polrelid and x.polname = p.polname
                         and x.proname = any (crm_fn.names))
            or exists (select 1 from pol_fn x where x.polrelid = p.polrelid and x.polname = p.polname
                         and x.proname <> all (crm_fn.names)))
    union all
    select t.relname || ':anon_or_public' from t
     where exists (select 1 from aclexplode(t.relacl) a where a.grantee in (0, 'anon'::regrole))
        or exists (select 1 from pg_attribute at, aclexplode(at.attacl) x
                    where at.attrelid = t.oid and at.attnum > 0 and not at.attisdropped
                      and x.grantee in (0, 'anon'::regrole))
    union all
    select t.relname || ':space_fk' from t
     where not exists (
       select 1 from pg_constraint k
        where k.conrelid = t.oid and k.contype = 'f' and k.confrelid = 'public.spaces'::regclass
          and k.conkey = array[(select attnum from pg_attribute where attrelid = t.oid and attname = 'space_id'),
                               (select attnum from pg_attribute where attrelid = t.oid and attname = 'org_id')]::int2[]
          and k.confkey = array[(select attnum from pg_attribute where attrelid = 'public.spaces'::regclass and attname = 'id'),
                                (select attnum from pg_attribute where attrelid = 'public.spaces'::regclass and attname = 'org_id')]::int2[])
    union all
    select t.relname || ':change_log' from t
     where not exists (select 1 from pg_trigger g join pg_proc f on f.oid = g.tgfoid
                        where g.tgrelid = t.oid and not g.tgisinternal and f.proname = 'change_log_capture')
    union all
    select t.relname || ':touch' from t
     where t.relname <> 'crm_space_access'
       and not exists (select 1 from pg_trigger g join pg_proc f on f.oid = g.tgfoid
                        where g.tgrelid = t.oid and not g.tgisinternal and f.proname = 'crm_touch')
    union all
    select t.relname || ':table_grant' from t
     where has_table_privilege('authenticated', t.oid, 'insert') or has_table_privilege('authenticated', t.oid, 'update')
    union all
    select t.relname || ':view' from t
     where exists (select 1 from pg_depend d join pg_rewrite r on r.oid = d.objid
                    where d.classid = 'pg_rewrite'::regclass and d.refclassid = 'pg_class'::regclass
                      and d.refobjid = t.oid and r.ev_class <> t.oid)
  ) s order by v
$$;

-- migration の確認関数（crm_assert_catalog）を呼び、通れば ''、落ちれば 'error:<SQLSTATE>'
create or replace function test.assert_catalog() returns text language sql as $$
  select test.pg('select public.crm_assert_catalog()::text')
$$;

create or replace function test.violations() returns text language sql as $$
  select coalesce(string_agg(v, ','), '') from test.crm_catalog_violations() v
$$;

-- =============================================================================
-- 1) 準備（postgres として）
--   チェック: wr=編集 / ro=見るだけ / mfa=編集 / sed=編集（すべて S1）
--   取引先: A1・A2（S1）/ A3（S2）/ A4（O2 の S3）
-- =============================================================================
select test.check('setup_access_rows', test.pg(format(
  'insert into public.crm_space_access (space_id, org_id, user_id, can_write) values (%L,%L,%L,true),(%L,%L,%L,false),(%L,%L,%L,true),(%L,%L,%L,true)',
  :'S1', :'O1', :'wr', :'S1', :'O1', :'ro', :'S1', :'O1', :'mfa', :'S1', :'O1', :'sed')), 'rows:4');
select test.check('setup_accounts', test.pg(format(
  'insert into public.crm_accounts (id, space_id, org_id, name) values (%L,%L,%L,%L),(%L,%L,%L,%L),(%L,%L,%L,%L),(%L,%L,%L,%L)',
  :'A1', :'S1', :'O1', '取引先1', :'A2', :'S1', :'O1', '取引先2', :'A3', :'S2', :'O1', '別 space の取引先',
  :'A4', :'S3', :'O2', '他社の取引先')), 'rows:4');

-- =============================================================================
-- 2) 役割 × 操作の表（crm_accounts）。通るのは wr・ro だけ（ro は select だけ）。削除は wr でも 0 行
--   select は見える行の数（wr・ro は S1 の 2 行だけ。S2・S3 の行は見えない）
-- =============================================================================
\set q_sel 'select count(*) from public.crm_accounts'
\set q_upd 'update public.crm_accounts set name = name where id = ''e1000000-0000-0000-0000-000000000001'''
\set q_del 'delete from public.crm_accounts where id = ''e1000000-0000-0000-0000-000000000002'''

create or replace function test.q_ins(p_n int) returns text language sql as $$
  select format('insert into public.crm_accounts (id, space_id, org_id, name) values (%L, %L, %L, %L)',
                'e1000000-0000-0000-0000-0000000001' || lpad(p_n::text, 2, '0'),
                'b1000000-0000-0000-0000-000000000001', 'a1000000-0000-0000-0000-000000000001', '表の行' || p_n)
$$;

select test.check('m_wr_select',   test.as('authenticated', :'wr', :'q_sel'), '2');
select test.check('m_ro_select',   test.as('authenticated', :'ro', :'q_sel'), '2');
select test.check('m_mem_select',  test.as('authenticated', :'mem', :'q_sel'), '0');
select test.check('m_own_select',  test.as('authenticated', :'own', :'q_sel'), '0');
select test.check('m_cl_select',   test.as('authenticated', :'cl', :'q_sel'), '0');
select test.check('m_vd_select',   test.as('authenticated', :'vd', :'q_sel'), '0');
select test.check('m_o2_select',   test.as('authenticated', :'o2', :'q_sel'), '0');
select test.check('m_anon_select', test.as('anon', null, :'q_sel'), 'error:42501');
select test.check('m_mfa_select',  test.as('authenticated', :'mfa', :'q_sel'), '0');
-- 二要素認証を確認済み（aal2）なら同じ人が読める（上の 0 が mfa のポリシーによることの裏付け）
select test.check('m_mfa_aal2_select', test.as('authenticated', :'mfa', :'q_sel', 'aal2'), '2');

select test.check('m_wr_insert',   test.as('authenticated', :'wr', test.q_ins(1)), 'rows:1');
select test.check('m_ro_insert',   test.as('authenticated', :'ro', test.q_ins(2)), 'error:42501');
select test.check('m_mem_insert',  test.as('authenticated', :'mem', test.q_ins(3)), 'error:42501');
select test.check('m_own_insert',  test.as('authenticated', :'own', test.q_ins(4)), 'error:42501');
select test.check('m_cl_insert',   test.as('authenticated', :'cl', test.q_ins(5)), 'error:42501');
select test.check('m_vd_insert',   test.as('authenticated', :'vd', test.q_ins(6)), 'error:42501');
select test.check('m_o2_insert',   test.as('authenticated', :'o2', test.q_ins(7)), 'error:42501');
select test.check('m_anon_insert', test.as('anon', null, test.q_ins(8)), 'error:42501');
select test.check('m_mfa_insert',  test.as('authenticated', :'mfa', test.q_ins(9)), 'error:42501');

select test.check('m_wr_update',   test.as('authenticated', :'wr', :'q_upd'), 'rows:1');
select test.check('m_ro_update',   test.as('authenticated', :'ro', :'q_upd'), 'rows:0');
select test.check('m_mem_update',  test.as('authenticated', :'mem', :'q_upd'), 'rows:0');
select test.check('m_own_update',  test.as('authenticated', :'own', :'q_upd'), 'rows:0');
select test.check('m_cl_update',   test.as('authenticated', :'cl', :'q_upd'), 'rows:0');
select test.check('m_vd_update',   test.as('authenticated', :'vd', :'q_upd'), 'rows:0');
select test.check('m_o2_update',   test.as('authenticated', :'o2', :'q_upd'), 'rows:0');
select test.check('m_anon_update', test.as('anon', null, :'q_upd'), 'error:42501');
select test.check('m_mfa_update',  test.as('authenticated', :'mfa', :'q_upd'), 'rows:0');

-- 削除は「付けられる人かつ編集のチェック」だけ。wr は編集のチェックがあっても付けられないので 0 行
select test.check('m_wr_delete',   test.as('authenticated', :'wr', :'q_del'), 'rows:0');
select test.check('m_ro_delete',   test.as('authenticated', :'ro', :'q_del'), 'rows:0');
select test.check('m_mem_delete',  test.as('authenticated', :'mem', :'q_del'), 'rows:0');
select test.check('m_own_delete',  test.as('authenticated', :'own', :'q_del'), 'rows:0');
select test.check('m_cl_delete',   test.as('authenticated', :'cl', :'q_del'), 'rows:0');
select test.check('m_vd_delete',   test.as('authenticated', :'vd', :'q_del'), 'rows:0');
select test.check('m_o2_delete',   test.as('authenticated', :'o2', :'q_del'), 'rows:0');
select test.check('m_anon_delete', test.as('anon', null, :'q_del'), 'error:42501');
select test.check('m_mfa_delete',  test.as('authenticated', :'mfa', :'q_del'), 'rows:0');
select test.check('m_a2_still_there', test.pg(format('select count(*) from public.crm_accounts where id = %L', :'A2')), '1');

-- ポリシーが互いを読み合わない（app_can_read_crm は definer でチェックの表を読む）。
--   チェックの表と取引先の表を一緒に読んでも 42P17（無限再帰）にならない
select test.check('no_policy_recursion', test.as('authenticated', :'wr',
  'select count(*) from public.crm_accounts a join public.crm_space_access s on s.space_id = a.space_id and s.user_id = a.created_by'), '1');
select test.check('no_policy_recursion_access_table', test.as('authenticated', :'ro',
  format('select count(*) from public.crm_space_access where space_id = %L and user_id = %L', :'S1', :'wr')), '1');
-- チェックの無い人・相手先は、チェックの表も読めない
select test.check('access_table_mem_sees_none', test.as('authenticated', :'mem', 'select count(*) from public.crm_space_access'), '0');
select test.check('access_table_cl_sees_none',  test.as('authenticated', :'cl', 'select count(*) from public.crm_space_access'), '0');
select test.check('access_table_own_sees_all',  test.as('authenticated', :'own',
  format('select count(*) from public.crm_space_access where space_id = %L', :'S1')), '4');

-- =============================================================================
-- 3) 削除できる人: 付けられる人（組織 owner・社内の space admin）で、かつ編集のチェックがある
-- =============================================================================
select test.check('del_setup', test.pg(format(
  'insert into public.crm_accounts (id, space_id, org_id, name) values (%L,%L,%L,%L),(%L,%L,%L,%L)',
  :'AD1', :'S1', :'O1', '消す1', :'AD2', :'S1', :'O1', '消す2')), 'rows:2');
select test.check('del_owner_without_write', test.pg(format(
  'insert into public.crm_space_access (space_id, org_id, user_id, can_write) values (%L,%L,%L,false),(%L,%L,%L,true)',
  :'S1', :'O1', :'own', :'S1', :'O1', :'sadm')), 'rows:2');
select test.check('del_owner_view_only_denied', test.as('authenticated', :'own',
  format('delete from public.crm_accounts where id = %L', :'AD1')), 'rows:0');
select test.check('del_owner_with_write', test.pg(format(
  'update public.crm_space_access set can_write = true where space_id = %L and user_id = %L', :'S1', :'own')), 'rows:1');
select test.check('del_owner_with_write_deletes', test.as('authenticated', :'own',
  format('delete from public.crm_accounts where id = %L', :'AD1')), 'rows:1');
select test.check('del_space_admin_with_write_deletes', test.as('authenticated', :'sadm',
  format('delete from public.crm_accounts where id = %L', :'AD2')), 'rows:1');
select test.check('del_cleanup', test.pg(format(
  'delete from public.crm_space_access where space_id = %L and user_id in (%L, %L)', :'S1', :'own', :'sadm')), 'rows:2');

-- =============================================================================
-- 4) チェックの行が残ったまま役割が変わると、即 0 行
-- =============================================================================
select test.check('rc_setup', test.pg(format(
  'insert into public.crm_space_access (space_id, org_id, user_id, can_write) values (%L,%L,%L,true),(%L,%L,%L,true),(%L,%L,%L,true)',
  :'S1', :'O1', :'rc1', :'S1', :'O1', :'rc2', :'S1', :'O1', :'rc3')), 'rows:3');
\set q_a1 'select count(*) from public.crm_accounts where id = ''e1000000-0000-0000-0000-000000000001'''
select test.check('rc1_reads_before', test.as('authenticated', :'rc1', :'q_a1'), '1');
select test.check('rc2_reads_before', test.as('authenticated', :'rc2', :'q_a1'), '1');
select test.check('rc3_reads_before', test.as('authenticated', :'rc3', :'q_a1'), '1');

-- rc1: 組織の役割だけ client に（space の役割は無い）
update public.org_memberships set role = 'client' where org_id = :'O1' and user_id = :'rc1';
-- rc2: 組織と space の役割を同じトランザクションで client に（rpc_update_org_member_role と同じ順）
begin;
update public.org_memberships set role = 'client' where org_id = :'O1' and user_id = :'rc2';
update public.space_memberships set role = 'client' where space_id = :'S1' and user_id = :'rc2';
commit;
-- rc3: space の役割だけ vendor に（不変条件に反する食い違い。トリガーを止めて作る）
set session_replication_role = replica;
update public.space_memberships set role = 'vendor' where space_id = :'S1' and user_id = :'rc3';
set session_replication_role = origin;

select test.check('rc1_org_client_reads_zero', test.as('authenticated', :'rc1', :'q_a1'), '0');
select test.check('rc1_org_client_cannot_write', test.as('authenticated', :'rc1', test.q_ins(31)), 'error:42501');
select test.check('rc2_space_client_reads_zero', test.as('authenticated', :'rc2', :'q_a1'), '0');
select test.check('rc3_space_vendor_reads_zero', test.as('authenticated', :'rc3', :'q_a1'), '0');
select test.check('rc3_space_vendor_cannot_update', test.as('authenticated', :'rc3', :'q_upd'), 'rows:0');
select test.check('rc1_own_access_row_hidden', test.as('authenticated', :'rc1', 'select count(*) from public.crm_space_access'), '0');
select test.check('rc2_own_access_row_hidden', test.as('authenticated', :'rc2', 'select count(*) from public.crm_space_access'), '0');
select test.check('rc3_own_access_row_hidden', test.as('authenticated', :'rc3', 'select count(*) from public.crm_space_access'), '0');
select test.check('rc_rows_still_there', test.pg(format(
  'select count(*) from public.crm_space_access where space_id = %L and user_id in (%L, %L, %L)',
  :'S1', :'rc1', :'rc2', :'rc3')), '3');

-- =============================================================================
-- 5) チェックの表に client / vendor・組織の外の人を入れられない（postgres・service role でも）
-- =============================================================================
\set q_acc 'insert into public.crm_space_access (space_id, org_id, user_id, can_write) values (''b1000000-0000-0000-0000-000000000001'', ''a1000000-0000-0000-0000-000000000001'', '
select test.check('tr_client_postgres',       test.pg(:'q_acc' || quote_literal(:'cl') || ', false)'), 'error:42501');
select test.check('tr_client_service_role',   test.as('service_role', null, :'q_acc' || quote_literal(:'cl') || ', false)'), 'error:42501');
select test.check('tr_vendor_service_role',   test.as('service_role', null, :'q_acc' || quote_literal(:'vd') || ', false)'), 'error:42501');
select test.check('tr_other_org_service_role', test.as('service_role', null, :'q_acc' || quote_literal(:'o2') || ', false)'), 'error:42501');
select test.check('tr_org_client_space_admin', test.as('service_role', null, :'q_acc' || quote_literal(:'cadm') || ', false)'), 'error:42501');
select test.check('tr_update_user_to_client', test.pg(format(
  'update public.crm_space_access set user_id = %L where space_id = %L and user_id = %L', :'cl', :'S1', :'ro')), 'error:42501');
select test.check('tr_internal_ok_service_role', test.as('service_role', null, :'q_acc' || quote_literal(:'mem') || ', false)'), 'rows:1');
select test.check('tr_cleanup', test.pg(format(
  'delete from public.crm_space_access where space_id = %L and user_id = %L', :'S1', :'mem')), 'rows:1');

-- =============================================================================
-- 6) 付けられる人: 組織 owner / admin と社内の space admin だけ
-- =============================================================================
\set q_grant_new1 'insert into public.crm_space_access (space_id, org_id, user_id, can_write) values (''b1000000-0000-0000-0000-000000000001'', ''a1000000-0000-0000-0000-000000000001'', ''c1000000-0000-0000-0000-000000000012'', true)'
\set q_del_new1 'delete from public.crm_space_access where user_id = ''c1000000-0000-0000-0000-000000000012'''

-- 組織 owner（自分にチェックが無い）が他人に「編集」を付けられる。付けただけでは本人は読めない
select test.check('mg_owner_grants_write', test.as('authenticated', :'own', :'q_grant_new1'), 'rows:1');
select test.check('mg_owner_granted_by', test.pg(format(
  'select granted_by::text from public.crm_space_access where space_id = %L and user_id = %L', :'S1', :'new1')), :'own');
select test.check('mg_owner_still_cannot_read', test.as('authenticated', :'own', :'q_a1'), '0');
select test.check('mg_granted_user_reads', test.as('authenticated', :'new1', :'q_a1'), '1');
select test.check('mg_granted_user_writes', test.as('authenticated', :'new1', test.q_ins(41)), 'rows:1');
select test.check('mg_regrant_setup_old_time', test.pg(format(
  'update public.crm_space_access set granted_at = %L where space_id = %L and user_id = %L', '2000-01-01', :'S1', :'new1')), 'rows:1');
select test.check('mg_regrant_same_value_keeps', test.as('authenticated', :'sadm', format(
  'update public.crm_space_access set can_write = true where space_id = %L and user_id = %L', :'S1', :'new1')), 'rows:1');
select test.check('mg_regrant_same_value_keeps_by', test.pg(format(
  'select granted_by::text || '':'' || (granted_at < ''2001-01-01'')::text from public.crm_space_access where space_id = %L and user_id = %L', :'S1', :'new1')), :'own' || ':true');
select test.check('mg_regrant_change', test.as('authenticated', :'sadm', format(
  'update public.crm_space_access set can_write = false where space_id = %L and user_id = %L', :'S1', :'new1')), 'rows:1');
select test.check('mg_regrant_change_by', test.pg(format(
  'select granted_by::text || '':'' || (granted_at > ''2001-01-01'')::text from public.crm_space_access where space_id = %L and user_id = %L', :'S1', :'new1')), :'sadm' || ':true');
select test.check('mg_regrant_service_role_header', test.as('service_role', null, format(
  'update public.crm_space_access set can_write = true where space_id = %L and user_id = %L', :'S1', :'new1'), 'aal1',
  json_build_object('x-agentpm-actor-id', :'own')::text), 'rows:1');
select test.check('mg_regrant_service_role_header_by', test.pg(format(
  'select granted_by::text from public.crm_space_access where space_id = %L and user_id = %L', :'S1', :'new1')), :'own');
select test.check('mg_regrant_service_role_no_header', test.as('service_role', null, format(
  'update public.crm_space_access set can_write = false where space_id = %L and user_id = %L', :'S1', :'new1')), 'rows:1');
select test.check('mg_regrant_service_role_no_header_by', test.pg(format(
  'select coalesce(granted_by::text, ''NULL'') from public.crm_space_access where space_id = %L and user_id = %L', :'S1', :'new1')), 'NULL');
select test.check('mg_owner_revokes', test.as('authenticated', :'own', :'q_del_new1'), 'rows:1');
select test.check('mg_revoked_user_reads_zero', test.as('authenticated', :'new1', :'q_a1'), '0');

-- 社内の space admin
select test.check('mg_space_admin_grants', test.as('authenticated', :'sadm', :'q_grant_new1'), 'rows:1');
select test.check('mg_space_admin_updates', test.as('authenticated', :'sadm', format(
  'update public.crm_space_access set can_write = false where space_id = %L and user_id = %L', :'S1', :'new1')), 'rows:1');
select test.check('mg_space_admin_cannot_update_granted_by', test.as('authenticated', :'sadm', format(
  'update public.crm_space_access set granted_by = null where space_id = %L and user_id = %L', :'S1', :'new1')), 'error:42501');
select test.check('mg_space_admin_revokes', test.as('authenticated', :'sadm', :'q_del_new1'), 'rows:1');

-- 付けられない人（space editor は編集のチェックがあっても不可・viewer・組織 client の space admin・別 space の admin）
select test.check('mg_space_editor_denied', test.as('authenticated', :'sed', :'q_grant_new1'), 'error:42501');
select test.check('mg_space_viewer_denied', test.as('authenticated', :'svw', :'q_grant_new1'), 'error:42501');
select test.check('mg_org_client_space_admin_denied', test.as('authenticated', :'cadm', :'q_grant_new1'), 'error:42501');
select test.check('mg_other_space_admin_denied', test.as('authenticated', :'s2adm', :'q_grant_new1'), 'error:42501');
select test.check('mg_member_denied', test.as('authenticated', :'mem', :'q_grant_new1'), 'error:42501');
select test.check('mg_space_editor_cannot_update', test.as('authenticated', :'sed', format(
  'update public.crm_space_access set can_write = true where space_id = %L and user_id = %L', :'S1', :'ro')), 'rows:0');
select test.check('mg_space_editor_cannot_delete', test.as('authenticated', :'sed', format(
  'delete from public.crm_space_access where space_id = %L and user_id = %L', :'S1', :'ro')), 'rows:0');
-- 別 space の admin は自分の space（S2）には付けられる（関数が space ごとに判定していることの裏付け）
select test.check('mg_other_space_admin_own_space_ok', test.as('authenticated', :'s2adm', format(
  'insert into public.crm_space_access (space_id, org_id, user_id, can_write) values (%L, %L, %L, true)', :'S2', :'O1', :'new1')), 'rows:1');
-- space と組織の組み合わせを偽っても通らない（S1 を O2 として付ける → 外部キーか判定で断られる）
select test.check('mg_wrong_org_pair_denied', test.as('authenticated', :'o2', format(
  'insert into public.crm_space_access (space_id, org_id, user_id, can_write) values (%L, %L, %L, true)', :'S1', :'O2', :'o2')), 'error:42501');

-- 組織 admin（org_memberships の制約に 'admin' が無いので、制約を広げたトランザクションで確かめて巻き戻す）
begin;
alter table public.org_memberships drop constraint org_memberships_role_check;
alter table public.org_memberships add constraint org_memberships_role_check
  check (role in ('owner', 'admin', 'member', 'client'));
insert into auth.users (id, email) values (:'oadm', 'oadm@example.invalid');
insert into public.org_memberships (org_id, user_id, role) values (:'O1', :'oadm', 'admin');
select test.as('authenticated', :'oadm', :'q_grant_new1') as r_oadm_grant \gset
select test.as('authenticated', :'oadm', format('select public.rpc_crm_enable_space(%L)::text', :'S1')) as r_oadm_enable \gset
select test.pg(format('select can_write::text from public.crm_space_access where space_id = %L and user_id = %L', :'S1', :'oadm')) as r_oadm_row \gset
rollback;
select test.check('mg_org_admin_grants', :'r_oadm_grant', 'rows:1');
select test.check('mg_org_admin_enables', :'r_oadm_enable', '');
select test.check('mg_org_admin_enable_row', :'r_oadm_row', 'true');

-- =============================================================================
-- 7) 取引先の表の決まり
-- =============================================================================
select test.check('fk_parent_other_space', test.pg(format(
  'insert into public.crm_accounts (space_id, org_id, name, parent_id) values (%L, %L, %L, %L)', :'S1', :'O1', '子', :'A3')), 'error:23503');
select test.check('fk_parent_other_space_by_update', test.as('authenticated', :'wr', format(
  'update public.crm_accounts set parent_id = %L where id = %L', :'A3', :'A1')), 'error:23503');
select test.check('fk_parent_same_space', test.as('authenticated', :'wr', format(
  'update public.crm_accounts set parent_id = %L where id = %L', :'A1', :'A2')), 'rows:1');
select test.check('touch_space_id_postgres', test.pg(format(
  'update public.crm_accounts set space_id = %L where id = %L', :'S2', :'A1')), 'error:42501');
select test.check('touch_org_id_postgres', test.pg(format(
  'update public.crm_accounts set org_id = %L where id = %L', :'O2', :'A1')), 'error:42501');
select test.check('touch_space_id_service_role', test.as('service_role', null, format(
  'update public.crm_accounts set space_id = %L where id = %L', :'S2', :'A1')), 'error:42501');
select test.check('touch_space_id_authenticated', test.as('authenticated', :'wr', format(
  'update public.crm_accounts set space_id = %L where id = %L', :'S2', :'A1')), 'error:42501');
select test.check('touch_update_by_wr', test.as('authenticated', :'wr', format(
  'update public.crm_accounts set description = %L where id = %L', 'メモ', :'A1')), 'rows:1');
select test.check('touch_updated_by_is_wr', test.pg(format(
  'select updated_by::text from public.crm_accounts where id = %L', :'A1')), :'wr');
select test.check('touch_updated_at_moves', test.pg(format(
  'select (updated_at >= created_at)::text from public.crm_accounts where id = %L', :'A1')), 'true');
select test.check('touch_created_by_default', test.pg(
  'select created_by::text from public.crm_accounts where id = ''e1000000-0000-0000-0000-000000000101'''), :'wr');
\set hdr_own '{"x-agentpm-actor-id": "c1000000-0000-0000-0000-000000000004"}'
\set q_touch_a2 'update public.crm_accounts set description = description || ''.'' where id = ''e1000000-0000-0000-0000-000000000002'''
\set q_by_a2 'select coalesce(updated_by::text, ''NULL'') from public.crm_accounts where id = ''e1000000-0000-0000-0000-000000000002'''
select test.check('touch_sr_header_1', test.as('service_role', null, :'q_touch_a2', 'aal1', :'hdr_own'), 'rows:1');
select test.check('touch_sr_header_1_by', test.pg(:'q_by_a2'), :'own');
select test.check('touch_sr_header_2', test.as('service_role', null, :'q_touch_a2', 'aal1', :'hdr_own'), 'rows:1');
select test.check('touch_sr_header_2_by', test.pg(:'q_by_a2'), :'own');
select test.check('touch_sr_bad_header', test.as('service_role', null, :'q_touch_a2', 'aal1', '{"x-agentpm-actor-id": "not-a-uuid"}'), 'rows:1');
select test.check('touch_sr_bad_header_by', test.pg(:'q_by_a2'), 'NULL');
select test.check('touch_sr_explicit', test.as('service_role', null, format(
  'update public.crm_accounts set updated_by = %L where id = %L', :'sadm', :'A2')), 'rows:1');
select test.check('touch_sr_explicit_by', test.pg(:'q_by_a2'), :'sadm');
select test.check('touch_sr_plain', test.as('service_role', null, :'q_touch_a2'), 'rows:1');
select test.check('touch_sr_plain_by', test.pg(:'q_by_a2'), 'NULL');
select test.check('touch_auth_fake_header', test.as('authenticated', :'wr', :'q_touch_a2', 'aal1', :'hdr_own'), 'rows:1');
select test.check('touch_auth_fake_header_by', test.pg(:'q_by_a2'), :'wr');
select test.check('chk_parent_self', test.pg(format(
  'update public.crm_accounts set parent_id = id where id = %L', :'A1')), 'error:23514');
select test.check('gen_phone_digits', test.pg(format(
  'update public.crm_accounts set phone = %L where id = %L', '03-1234-5678', :'A2')), 'rows:1');
select test.check('gen_phone_digits_value', test.pg(format(
  'select phone_digits from public.crm_accounts where id = %L', :'A2')), '0312345678');
select test.check('chk_corporate_number_bad', test.pg(format(
  'update public.crm_accounts set corporate_number = %L where id = %L', '12345', :'A2')), 'error:23514');
select test.check('chk_corporate_number_ok', test.pg(format(
  'update public.crm_accounts set corporate_number = %L where id = %L', '1234567890123', :'A2')), 'rows:1');
select test.check('chk_name_empty', test.pg(format(
  'insert into public.crm_accounts (space_id, org_id, name) values (%L, %L, %L)', :'S1', :'O1', '')), 'error:23514');
select test.check('uq_sf_id_first', test.pg(format(
  'update public.crm_accounts set sf_id = %L where id = %L', '001000000000001', :'A1')), 'rows:1');
select test.check('uq_sf_id_same_space', test.pg(format(
  'update public.crm_accounts set sf_id = %L where id = %L', '001000000000001', :'A2')), 'error:23505');
select test.check('uq_sf_id_other_space', test.pg(format(
  'update public.crm_accounts set sf_id = %L where id = %L', '001000000000001', :'A3')), 'rows:1');
select test.check('col_insert_created_by_denied', test.as('authenticated', :'wr', format(
  'insert into public.crm_accounts (space_id, org_id, name, created_by) values (%L, %L, %L, %L)', :'S1', :'O1', 'x', :'own')), 'error:42501');
select test.check('col_update_updated_by_denied', test.as('authenticated', :'wr', format(
  'update public.crm_accounts set updated_by = %L where id = %L', :'own', :'A1')), 'error:42501');
select test.check('col_update_phone_digits_denied', test.as('authenticated', :'wr', format(
  'update public.crm_accounts set phone_digits = %L where id = %L', '1', :'A1')), 'error:428C9');
select test.check('col_update_id_denied', test.as('authenticated', :'wr', format(
  'update public.crm_accounts set id = gen_random_uuid() where id = %L', :'A1')), 'error:42501');
select test.check('col_insert_without_id', test.as('authenticated', :'wr', format(
  'insert into public.crm_accounts (space_id, org_id, name, custom_fields) values (%L, %L, %L, %L)', :'S1', :'O1', 'id なし', '{"Foo__c": 1}')), 'rows:1');
select test.check('change_log_written', test.pg(format(
  'select count(*) > 0 from public.change_log where table_name = %L and row_pk ->> %L = %L', 'crm_accounts', 'id', :'A1')), 'true');
select test.check('change_log_access_written', test.pg(format(
  'select count(*) > 0 from public.change_log where table_name = %L and row_pk ->> %L = %L', 'crm_space_access', 'user_id', :'new1')), 'true');

-- =============================================================================
-- 8) space・組織の削除が crm の行に阻まれない（親子の取引先・チェックの行があっても通る）
-- =============================================================================
select test.check('del_space_setup', test.pg(format($q$
  insert into auth.users (id, email) values (%1$L, 'z1@example.invalid');
  insert into public.organizations (id, name) values (%2$L, '消す組織');
  insert into public.spaces (id, org_id, type, name) values (%3$L, %2$L, 'project', '消す営業1'), (%4$L, %2$L, 'project', '消す営業2');
  insert into public.org_memberships (org_id, user_id, role) values (%2$L, %1$L, 'owner');
  insert into public.crm_space_access (space_id, org_id, user_id, can_write) values (%3$L, %2$L, %1$L, true), (%4$L, %2$L, %1$L, true);
  insert into public.crm_accounts (id, space_id, org_id, name) values
    ('e1000000-0000-0000-0000-000000000201', %3$L, %2$L, '親'), ('e1000000-0000-0000-0000-000000000211', %4$L, %2$L, '親');
  insert into public.crm_accounts (space_id, org_id, name, parent_id) values
    (%3$L, %2$L, '子', 'e1000000-0000-0000-0000-000000000201'), (%4$L, %2$L, '子', 'e1000000-0000-0000-0000-000000000211')
  $q$, :'z1', :'O3', :'S4', :'S5')), 'rows:2');
select test.check('del_space_ok', test.pg(format('delete from public.spaces where id = %L', :'S4')), 'rows:1');
select test.check('del_space_crm_rows_gone', test.pg(format(
  'select (select count(*) from public.crm_accounts where space_id = %1$L) + (select count(*) from public.crm_space_access where space_id = %1$L)', :'S4')), '0');
select test.check('del_org_ok', test.pg(format('delete from public.organizations where id = %L', :'O3')), 'rows:1');
select test.check('del_org_crm_rows_gone', test.pg(format(
  'select (select count(*) from public.crm_accounts where org_id = %1$L) + (select count(*) from public.crm_space_access where org_id = %1$L)', :'O3')), '0');

-- =============================================================================
-- 9) rpc_crm_enable_space
-- =============================================================================
\set q_enable_s1 'select public.rpc_crm_enable_space(''b1000000-0000-0000-0000-000000000001'')::text'
\set q_enable_s2 'select public.rpc_crm_enable_space(''b1000000-0000-0000-0000-000000000002'')::text'
create or replace function test.access_of(p_space text, p_user text) returns text language sql as $$
  select test.pg(format('select coalesce(string_agg(can_write::text, '',''), ''none'') from public.crm_space_access where space_id = %L and user_id = %L', p_space, p_user))
$$;

select test.check('rpc_owner_enables', test.as('authenticated', :'own', :'q_enable_s2'), '');
select test.check('rpc_owner_row', test.access_of(:'S2', :'own'), 'true');
select test.check('rpc_owner_again', test.as('authenticated', :'own', :'q_enable_s2'), '');
select test.check('rpc_owner_row_once', test.access_of(:'S2', :'own'), 'true');
select test.check('rpc_owner_granted_by', test.pg(format(
  'select granted_by::text from public.crm_space_access where space_id = %L and user_id = %L', :'S2', :'own')), :'own');
-- 見るだけのチェックだった付けられる人は、編集に上がる
select test.check('rpc_view_only_setup', test.pg(format(
  'insert into public.crm_space_access (space_id, org_id, user_id, can_write) values (%L, %L, %L, false)', :'S1', :'O1', :'sadm')), 'rows:1');
select test.check('rpc_space_admin_enables', test.as('authenticated', :'sadm', :'q_enable_s1'), '');
select test.check('rpc_space_admin_upgraded', test.access_of(:'S1', :'sadm'), 'true');
select test.check('rpc_space_admin_reads', test.as('authenticated', :'sadm', :'q_a1'), '1');
-- 付けられない人・二要素認証が未確認の人・anon・存在しない space・別組織
select test.check('rpc_editor_denied', test.as('authenticated', :'sed', :'q_enable_s1'), 'error:42501');
select test.check('rpc_member_denied', test.as('authenticated', :'mem', :'q_enable_s1'), 'error:42501');
select test.check('rpc_org_client_space_admin_denied', test.as('authenticated', :'cadm', :'q_enable_s1'), 'error:42501');
select test.check('rpc_client_denied', test.as('authenticated', :'cl', :'q_enable_s1'), 'error:42501');
select test.check('rpc_other_space_admin_denied', test.as('authenticated', :'s2adm', :'q_enable_s1'), 'error:42501');
select test.check('rpc_other_org_denied', test.as('authenticated', :'o2', :'q_enable_s1'), 'error:42501');
select test.check('rpc_unknown_space_denied', test.as('authenticated', :'own',
  'select public.rpc_crm_enable_space(''b1000000-0000-0000-0000-0000000000ff'')::text'), 'error:42501');
select test.check('rpc_mfa_aal1_denied', test.as('authenticated', :'madm', :'q_enable_s1', 'aal1'), 'error:42501');
select test.check('rpc_mfa_aal1_no_row', test.access_of(:'S1', :'madm'), 'none');
select test.check('rpc_mfa_aal2_ok', test.as('authenticated', :'madm', :'q_enable_s1', 'aal2'), '');
select test.check('rpc_mfa_aal2_row', test.access_of(:'S1', :'madm'), 'true');
select test.check('rpc_anon_denied', test.as('anon', null, :'q_enable_s1'), 'error:42501');
select test.check('rpc_service_role_denied', test.as('service_role', null, :'q_enable_s1'), 'error:42501');
select test.check('rpc_no_uid_denied', test.as('authenticated', null, :'q_enable_s1'), 'error:42501');

-- =============================================================================
-- 10) 関数と表の権限
-- =============================================================================
create or replace function test.fn_priv(p_role text, p_fn text) returns text language sql as $$
  select coalesce(has_function_privilege(p_role, to_regprocedure(p_fn), 'execute')::text, 'missing')
$$;
create or replace function test.fn_public(p_fn text) returns text language sql as $$
  select coalesce((select exists (select 1 from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                    where p.oid = to_regprocedure(p_fn) and a.grantee = 0)::text
                    where to_regprocedure(p_fn) is not null), 'missing')
$$;
create or replace function test.fn_shape(p_fn text) returns text language sql as $$
  select coalesce((select format('definer=%s volatile=%s lang=%s config=%s', p.prosecdef, p.provolatile, l.lanname,
                                 array_to_string(p.proconfig, ';'))
                     from pg_proc p join pg_language l on l.oid = p.prolang
                    where p.oid = to_regprocedure(p_fn)), 'missing')
$$;

select test.check('fp_read_authenticated', test.fn_priv('authenticated', 'public.app_can_read_crm(uuid,uuid)'), 'true');
select test.check('fp_read_service_role',  test.fn_priv('service_role', 'public.app_can_read_crm(uuid,uuid)'), 'true');
select test.check('fp_read_anon',          test.fn_priv('anon', 'public.app_can_read_crm(uuid,uuid)'), 'false');
select test.check('fp_read_public',        test.fn_public('public.app_can_read_crm(uuid,uuid)'), 'false');
select test.check('fp_write_authenticated', test.fn_priv('authenticated', 'public.app_can_write_crm(uuid,uuid)'), 'true');
select test.check('fp_write_service_role',  test.fn_priv('service_role', 'public.app_can_write_crm(uuid,uuid)'), 'true');
select test.check('fp_write_anon',          test.fn_priv('anon', 'public.app_can_write_crm(uuid,uuid)'), 'false');
select test.check('fp_manage_authenticated', test.fn_priv('authenticated', 'public.app_can_manage_crm(uuid,uuid)'), 'true');
select test.check('fp_manage_service_role',  test.fn_priv('service_role', 'public.app_can_manage_crm(uuid,uuid)'), 'true');
select test.check('fp_manage_anon',          test.fn_priv('anon', 'public.app_can_manage_crm(uuid,uuid)'), 'false');
select test.check('fp_manage_no_space_role_is_false', test.as('authenticated', :'s2adm',
  format('select public.app_can_manage_crm(%L, %L)::text', :'S1', :'O1')), 'false');
select test.check('fp_read_no_access_is_false', test.as('authenticated', :'mem',
  format('select public.app_can_read_crm(%L, %L)::text', :'S1', :'O1')), 'false');
select test.check('fp_shape_read',   test.fn_shape('public.app_can_read_crm(uuid,uuid)'),   'definer=t volatile=s lang=sql config=search_path=public');
select test.check('fp_shape_write',  test.fn_shape('public.app_can_write_crm(uuid,uuid)'),  'definer=t volatile=s lang=sql config=search_path=public');
select test.check('fp_shape_manage', test.fn_shape('public.app_can_manage_crm(uuid,uuid)'), 'definer=t volatile=s lang=sql config=search_path=public');
select test.check('fp_enable_authenticated', test.fn_priv('authenticated', 'public.rpc_crm_enable_space(uuid)'), 'true');
select test.check('fp_enable_service_role',  test.fn_priv('service_role', 'public.rpc_crm_enable_space(uuid)'), 'false');
select test.check('fp_enable_anon',          test.fn_priv('anon', 'public.rpc_crm_enable_space(uuid)'), 'false');
select test.check('fp_enable_public',        test.fn_public('public.rpc_crm_enable_space(uuid)'), 'false');
select test.check('fp_attach_authenticated', test.fn_priv('authenticated', 'public.crm_attach(regclass,text)'), 'false');
select test.check('fp_attach_service_role',  test.fn_priv('service_role', 'public.crm_attach(regclass,text)'), 'false');
select test.check('fp_attach_anon',          test.fn_priv('anon', 'public.crm_attach(regclass,text)'), 'false');
select test.check('fp_attach_public',        test.fn_public('public.crm_attach(regclass,text)'), 'false');
select test.check('fp_touch_authenticated',  test.fn_priv('authenticated', 'public.crm_touch()'), 'false');
select test.check('fp_internal_only_authenticated', test.fn_priv('authenticated', 'public.crm_space_access_internal_only()'), 'false');
-- anon が実行できる crm の関数が 1 つも無い（トリガー関数も含めて数える）
select test.check('fp_anon_no_crm_function', (
  select count(*)::text from pg_proc p
   where p.pronamespace = 'public'::regnamespace and p.proname like '%crm%'
     and has_function_privilege('anon', p.oid, 'execute')), '0');
select test.check('fp_crm_function_count', (
  select count(*)::text from pg_proc p
   where p.pronamespace = 'public'::regnamespace and p.proname like '%crm%'), '89');  -- 89 = PR21b で Salesforce の確定・書き込み・links・読むだけのトリガー・sf_id の形の検査（crm_sf_id_ok）の関数 18 個（crm_sf_* と rpc_crm_sf_confirm）を足した。71 = PR21 の接続と設定で 3 個（rpc_crm_sf_save_settings・crm_sf_acquire_refresh_lock・crm_sf_begin_refresh）を足した。68 = PR19 で取引先とプロジェクトの対応のトリガー関数（crm_account_projects_guard）を足した（67 = 保存したビューなどを足した後の数）。64 = PR13（選択肢の設定）で 12 の書く関数と 9 の内部の関数（crm_picklist_*・crm_untouch_on_rename）を足した。以下は 43 までの内訳: 39 = 横断検索（rpc_crm_search）を足した 25 に、MCP の判定（crm_authorize）と鍵の印の RPC（rpc_api_key_set_crm_enabled）と、同意画面の space 一覧（app_list_readable_crm_spaces）を足した 28 に、書く道具の回数（crm_consume_write_quota）・削除の判定（_actor_can_manage_crm）・削除の予告と実行（crm_dry_run_delete・crm_confirm_delete）を足した 32 に、独自の項目の足し合わせ（crm_merge_custom_fields）と担当者にできる人（crm_owner_eligible）を足した 34 に、選択肢の関数 2 つ（crm_custom_picklist_valid・crm_custom_picklist_normalize）とカスタム項目の定義を書く関数 3 つ（rpc_crm_custom_field_def_create・update・delete）を足した、検査の関数（crm_check_custom_fields）・その trigger 関数（crm_custom_fields_guard）・並べ替え（rpc_crm_custom_field_def_reorder）を足した 42 に、標準の列と独自の項目を一緒に書く関数（crm_update_record）を足した 43
select test.check('fp_assert_authenticated', test.fn_priv('authenticated', 'public.crm_assert_catalog()'), 'false');
select test.check('fp_assert_service_role',  test.fn_priv('service_role', 'public.crm_assert_catalog()'), 'false');
select test.check('fp_assert_public',        test.fn_public('public.crm_assert_catalog()'), 'false');
select test.check('fp_assert_shape',         test.fn_shape('public.crm_assert_catalog()'), 'definer=f volatile=v lang=plpgsql config=search_path=pg_catalog, public');
select test.check('fp_regrant_authenticated', test.fn_priv('authenticated', 'public.crm_space_access_regrant()'), 'false');
select test.check('fp_regrant_public',        test.fn_public('public.crm_space_access_regrant()'), 'false');

create or replace function test.col_priv(p_role text, p_table text, p_col text, p_priv text) returns text language sql as $$
  select coalesce((select has_column_privilege(p_role, to_regclass(p_table), p_col, p_priv)::text
                    where to_regclass(p_table) is not null), 'missing')
$$;
create or replace function test.tbl_priv(p_role text, p_table text, p_priv text) returns text language sql as $$
  select coalesce((select has_table_privilege(p_role, to_regclass(p_table), p_priv)::text
                    where to_regclass(p_table) is not null), 'missing')
$$;

select test.check('tp_acc_select',  test.tbl_priv('authenticated', 'public.crm_accounts', 'select'), 'true');
select test.check('tp_acc_delete',  test.tbl_priv('authenticated', 'public.crm_accounts', 'delete'), 'true');
select test.check('tp_acc_insert_table_level', test.tbl_priv('authenticated', 'public.crm_accounts', 'insert'), 'false');
select test.check('tp_acc_update_table_level', test.tbl_priv('authenticated', 'public.crm_accounts', 'update'), 'false');
select test.check('tp_acc_insert_name',        test.col_priv('authenticated', 'public.crm_accounts', 'name', 'insert'), 'true');
select test.check('tp_acc_insert_id',          test.col_priv('authenticated', 'public.crm_accounts', 'id', 'insert'), 'true');
select test.check('tp_acc_insert_created_by',  test.col_priv('authenticated', 'public.crm_accounts', 'created_by', 'insert'), 'false');
select test.check('tp_acc_insert_updated_at',  test.col_priv('authenticated', 'public.crm_accounts', 'updated_at', 'insert'), 'false');
select test.check('tp_acc_insert_phone_digits', test.col_priv('authenticated', 'public.crm_accounts', 'phone_digits', 'insert'), 'false');
select test.check('tp_acc_update_name',        test.col_priv('authenticated', 'public.crm_accounts', 'name', 'update'), 'true');
select test.check('tp_acc_update_sf_id',       test.col_priv('authenticated', 'public.crm_accounts', 'sf_id', 'update'), 'true');
select test.check('tp_acc_update_space_id',    test.col_priv('authenticated', 'public.crm_accounts', 'space_id', 'update'), 'false');
select test.check('tp_acc_update_org_id',      test.col_priv('authenticated', 'public.crm_accounts', 'org_id', 'update'), 'false');
select test.check('tp_acc_update_created_at',  test.col_priv('authenticated', 'public.crm_accounts', 'created_at', 'update'), 'false');
select test.check('tp_acc_anon_none',  (select coalesce(has_any_column_privilege('anon', to_regclass('public.crm_accounts'), 'select,insert,update')::text, 'missing')), 'false');
select test.check('tp_sa_select',  test.tbl_priv('authenticated', 'public.crm_space_access', 'select'), 'true');
select test.check('tp_sa_delete',  test.tbl_priv('authenticated', 'public.crm_space_access', 'delete'), 'true');
select test.check('tp_sa_update_table_level', test.tbl_priv('authenticated', 'public.crm_space_access', 'update'), 'false');
select test.check('tp_sa_update_can_write',  test.col_priv('authenticated', 'public.crm_space_access', 'can_write', 'update'), 'true');
select test.check('tp_sa_update_user_id',    test.col_priv('authenticated', 'public.crm_space_access', 'user_id', 'update'), 'false');
select test.check('tp_sa_insert_user_id',    test.col_priv('authenticated', 'public.crm_space_access', 'user_id', 'insert'), 'true');
select test.check('tp_sa_insert_granted_by', test.col_priv('authenticated', 'public.crm_space_access', 'granted_by', 'insert'), 'false');
select test.check('tp_sa_anon_none',  (select coalesce(has_any_column_privilege('anon', to_regclass('public.crm_space_access'), 'select,insert,update')::text, 'missing')), 'false');
select test.check('tp_service_role_writes', test.tbl_priv('service_role', 'public.crm_accounts', 'insert'), 'true');

-- =============================================================================
-- 11) カタログの検査（全 crm_ 表）と、欠けた表で落ちること
-- =============================================================================
select test.check('cat_crm_tables', (
  select coalesce(string_agg(relname, ',' order by relname), '') from pg_class
   where relnamespace = 'public'::regnamespace and relkind in ('r', 'p') and relname like 'crm\_%'), 'crm_account_projects,crm_accounts,crm_activities,crm_contacts,crm_custom_field_defs,crm_lead_statuses,crm_leads,crm_opportunities,crm_opportunity_contact_roles,crm_opportunity_stages,crm_saved_views,crm_sf_apply_ctx,crm_sf_connections,crm_sf_links,crm_sf_sync_runs,crm_sf_sync_settings,crm_sf_user_map,crm_space_access,crm_task_statuses');
select test.check('cat_no_violations', test.violations(), '');
select test.check('cat_assert_fn_ok', test.assert_catalog(), '');

\set probe_ddl 'create table public.crm_zz_probe (id uuid primary key default gen_random_uuid(), space_id uuid not null, org_id uuid not null, updated_at timestamptz not null default now(), updated_by uuid, constraint crm_zz_probe_space_fkey foreign key (space_id, org_id) references public.spaces (id, org_id) on delete cascade)'
\set probe_attach 'select public.crm_attach(''public.crm_zz_probe''::regclass, ''write'')::text'

-- 取り付けの関数を通した表は違反なし
begin;
select test.pg(:'probe_ddl') as r \gset
select test.check('cat_probe_attach', test.pg(:'probe_attach'), '');
select test.check('cat_probe_clean', test.violations(), '');
select test.check('cat_probe_clean_fn', test.assert_catalog(), '');
select test.check('cat_probe_policies', (select string_agg(policyname || '/' || permissive, ',' order by policyname)
  from pg_policies where tablename = 'crm_zz_probe'),
  'crm_zz_probe_delete/PERMISSIVE,crm_zz_probe_insert/PERMISSIVE,crm_zz_probe_select/PERMISSIVE,crm_zz_probe_update/PERMISSIVE,mfa_required_when_enrolled/RESTRICTIVE');
select test.check('cat_probe_touch_trigger', (select string_agg(tgname, ',' order by tgname) from pg_trigger
  where tgrelid = to_regclass('public.crm_zz_probe') and not tgisinternal), 'change_log_capture,crm_touch');
select test.check('cat_probe_bad_level', test.pg('select public.crm_attach(''public.crm_zz_probe''::regclass, ''all'')::text'), 'error:22023');
rollback;

-- mfa のポリシーが無い
begin;
select test.pg(:'probe_ddl') as r \gset
select test.pg(:'probe_attach') as r \gset
select test.pg('drop policy mfa_required_when_enrolled on public.crm_zz_probe') as r \gset
select test.check('cat_probe_missing_mfa', test.violations(), 'crm_zz_probe:mfa');
select test.check('cat_probe_missing_mfa_fn', test.assert_catalog(), 'error:P0001');
rollback;

-- 3 関数を呼ばない PERMISSIVE ポリシー
begin;
select test.pg(:'probe_ddl') as r \gset
select test.pg(:'probe_attach') as r \gset
select test.pg('create policy crm_zz_probe_open on public.crm_zz_probe for select to authenticated using (true)') as r \gset
select test.check('cat_probe_open_policy', test.violations(), 'crm_zz_probe:policy_fn:crm_zz_probe_open');
select test.check('cat_probe_open_policy_fn', test.assert_catalog(), 'error:P0001');
rollback;

-- 3 関数のほかに既存の補助関数を直接呼ぶ PERMISSIVE ポリシー
begin;
select test.pg(:'probe_ddl') as r \gset
select test.pg(:'probe_attach') as r \gset
select test.pg('create policy crm_zz_probe_member on public.crm_zz_probe for select to authenticated using (public.app_can_read_crm(space_id, org_id) or public.app_is_space_member(space_id))') as r \gset
select test.check('cat_probe_other_helper', test.violations(), 'crm_zz_probe:policy_fn:crm_zz_probe_member');
select test.check('cat_probe_other_helper_fn', test.assert_catalog(), 'error:P0001');
rollback;

-- anon・PUBLIC の権限（表・列）
begin;
select test.pg(:'probe_ddl') as r \gset
select test.pg(:'probe_attach') as r \gset
select test.pg('grant select on public.crm_zz_probe to anon') as r \gset
select test.check('cat_probe_anon_grant', test.violations(), 'crm_zz_probe:anon_or_public');
select test.check('cat_probe_anon_grant_fn', test.assert_catalog(), 'error:P0001');
rollback;
begin;
select test.pg(:'probe_ddl') as r \gset
select test.pg(:'probe_attach') as r \gset
select test.pg('grant select (id) on public.crm_zz_probe to public') as r \gset
select test.check('cat_probe_public_column_grant', test.violations(), 'crm_zz_probe:anon_or_public');
select test.check('cat_probe_public_column_grant_fn', test.assert_catalog(), 'error:P0001');
rollback;

-- RLS が無効
begin;
select test.pg(:'probe_ddl') as r \gset
select test.pg(:'probe_attach') as r \gset
select test.pg('alter table public.crm_zz_probe disable row level security') as r \gset
select test.check('cat_probe_rls_off', test.violations(), 'crm_zz_probe:rls');
select test.check('cat_probe_rls_off_fn', test.assert_catalog(), 'error:P0001');
rollback;

-- spaces (id, org_id) への外部キーが無い（取り付けもしていない素の表 = 全部欠ける）
begin;
select test.pg('create table public.crm_zz_probe (id uuid primary key, space_id uuid, org_id uuid)') as r \gset
select test.check('cat_probe_bare_table', test.violations(), 'crm_zz_probe:change_log,crm_zz_probe:mfa,crm_zz_probe:rls,crm_zz_probe:space_fk,crm_zz_probe:table_grant,crm_zz_probe:touch');
select test.check('cat_probe_bare_table_fn', test.assert_catalog(), 'error:P0001');
rollback;

-- change_log_capture のトリガーが無い
begin;
select test.pg(:'probe_ddl') as r \gset
select test.pg(:'probe_attach') as r \gset
select test.pg('drop trigger change_log_capture on public.crm_zz_probe') as r \gset
select test.check('cat_probe_no_change_log', test.violations(), 'crm_zz_probe:change_log');
select test.check('cat_probe_no_change_log_fn', test.assert_catalog(), 'error:P0001');
rollback;

-- crm_touch のトリガーが無い
begin;
select test.pg(:'probe_ddl') as r \gset
select test.pg(:'probe_attach') as r \gset
select test.pg('drop trigger crm_touch on public.crm_zz_probe') as r \gset
select test.check('cat_probe_no_touch', test.violations(), 'crm_zz_probe:touch');
select test.check('cat_probe_no_touch_fn', test.assert_catalog(), 'error:P0001');
rollback;

-- authenticated に表単位の insert / update
begin;
select test.pg(:'probe_ddl') as r \gset
select test.pg(:'probe_attach') as r \gset
select test.pg('grant insert on public.crm_zz_probe to authenticated') as r \gset
select test.check('cat_probe_table_insert', test.violations(), 'crm_zz_probe:table_grant');
select test.check('cat_probe_table_insert_fn', test.assert_catalog(), 'error:P0001');
rollback;
begin;
select test.pg(:'probe_ddl') as r \gset
select test.pg(:'probe_attach') as r \gset
select test.pg('grant update on public.crm_zz_probe to authenticated') as r \gset
select test.check('cat_probe_table_update', test.violations(), 'crm_zz_probe:table_grant');
select test.check('cat_probe_table_update_fn', test.assert_catalog(), 'error:P0001');
rollback;
begin;
select test.pg(:'probe_ddl') as r \gset
select test.pg(:'probe_attach') as r \gset
select test.pg('grant insert (space_id, org_id), update (org_id) on public.crm_zz_probe to authenticated') as r \gset
select test.check('cat_probe_column_grant_ok', test.violations(), '');
select test.check('cat_probe_column_grant_ok_fn', test.assert_catalog(), '');
rollback;

-- この表に依存するビュー・マテビュー
begin;
select test.pg(:'probe_ddl') as r \gset
select test.pg(:'probe_attach') as r \gset
select test.pg('create view public.zz_probe_view as select id, space_id from public.crm_zz_probe') as r \gset
select test.check('cat_probe_view', test.violations(), 'crm_zz_probe:view');
select test.check('cat_probe_view_fn', test.assert_catalog(), 'error:P0001');
rollback;
begin;
select test.pg(:'probe_ddl') as r \gset
select test.pg(:'probe_attach') as r \gset
select test.pg('create materialized view public.zz_probe_mview as select count(*) from public.crm_zz_probe') as r \gset
select test.check('cat_probe_mview', test.violations(), 'crm_zz_probe:view');
select test.check('cat_probe_mview_fn', test.assert_catalog(), 'error:P0001');
rollback;

-- crm_attach は必要な列が無い表を断る
begin;
select test.check('cat_attach_missing_column', test.pg('create table public.crm_zz_probe (id uuid primary key, space_id uuid not null, org_id uuid not null, updated_at timestamptz)'), 'rows:0');
select test.check('cat_attach_missing_column_fn', test.pg(:'probe_attach'), 'error:22023');
rollback;

select test.check('cat_probe_rolled_back', (select coalesce(to_regclass('public.crm_zz_probe')::text, 'none')), 'none');

-- =============================================================================
-- 集計
-- =============================================================================
\echo CRM ACCESS ACCOUNTS CHECKS DONE
