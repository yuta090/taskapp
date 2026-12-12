-- =============================================================================
-- CRM PR4（*_crm_activities.sql）の挙動検証
-- 前提: run_crm_activities.sh が migrations（RED=1 のときは本 migration を除く）と
--   crm_access_accounts_seed.sql（PR1 と同じ人物・組織・space）を流し終えている。
--   psql の変数 target_migration に本 migration のパスが入っている（RED=1 のときは /dev/null）。
-- 出力: PASS[label] / FAIL[label]（ハーネスが数える）。
--   本 migration が無いときに途中で止まらないよう、活動・状況の表に触る文はすべて test.as / test.pg を通す
--   （失敗は 'error:<SQLSTATE>' の文字列で返る）。
--
-- 節:
--   1) 準備（チェックの行・取引先・責任者・商談）
--   2) ToDo の状況の初期値（5 つ・属性・冪等・手直しを上書きしない）
--   3) 役割 × 操作の表（活動。削除は編集のチェックの人）と状況表の読み書き
--   4) 派生列（account_id・is_closed・completed_at）と状況の既定値のトリガー
--   5) 取引先の付け替え・責任者や商談や取引先の削除への追従
--   6) 表の決まり（必須・範囲・列の grant・touch・change_log）
--   7) 別の space・別の組織の関連先は 23503
--   8) 役割が変わったら即 0 行
--   9) space・組織の削除が活動・状況に阻まれない
--  10) 状況表の制約と名前の変更の追従
--  11) rpc_crm_enable_space の状況投入と、すでに有効な space への後追い投入
--  12) 関数・表・列の権限とカタログの検査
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
\set rc1   'c1000000-0000-0000-0000-00000000000f'
\set rc3   'c1000000-0000-0000-0000-000000000011'
\set A1 'e1000000-0000-0000-0000-000000000001'
\set A2 'e1000000-0000-0000-0000-000000000002'
\set A3 'e1000000-0000-0000-0000-000000000003'
\set A4 'e1000000-0000-0000-0000-000000000004'
\set P1 'd1000000-0000-0000-0000-000000000001'
\set P2 'd1000000-0000-0000-0000-000000000002'
\set P3 'd1000000-0000-0000-0000-000000000003'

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

-- 活動の状態（状況 / 完了 / 取引先 / 完了日時の有無）を 1 つの文字列で返す
create or replace function test.act_state(p_id text) returns text language sql as $$
  select test.pg(format('select concat_ws(''/'', coalesce(status, ''-''), is_closed::text, coalesce(account_id::text, ''-''), (completed_at is not null)::text) from public.crm_activities where id = %L', p_id))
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


\set C1 'f2000000-0000-0000-0000-000000000001'
\set C2 'f2000000-0000-0000-0000-000000000002'
\set C3 'f2000000-0000-0000-0000-000000000003'
\set P1 'd2000000-0000-0000-0000-000000000001'
\set P2 'd2000000-0000-0000-0000-000000000002'
\set P3 'd2000000-0000-0000-0000-000000000003'
\set T1 '91000000-0000-0000-0000-000000000001'
\set T2 '91000000-0000-0000-0000-000000000002'
\set T3 '91000000-0000-0000-0000-000000000003'
\set T4 '91000000-0000-0000-0000-000000000004'

-- 活動を 1 件入れる文（Task・既定は同じ space S1）
create or replace function test.q_ins(p_n int) returns text language sql as $$
  select format('insert into public.crm_activities (id, space_id, org_id, sobject, subject, status, what_account_id) values (%L, %L, %L, ''Task'', %L, ''未着手'', %L)',
                '91000000-0000-0000-0000-0000000001' || lpad(p_n::text, 2, '0'),
                'b1000000-0000-0000-0000-000000000001', 'a1000000-0000-0000-0000-000000000001',
                '表の行' || p_n, 'e1000000-0000-0000-0000-000000000001')
$$;
create or replace function test.q_del(p_id text) returns text language sql as $$
  select format('delete from public.crm_activities where id = %L', p_id)
$$;

-- =============================================================================
-- 1) 準備（postgres として）
--   チェック: wr=編集 / ro=見るだけ / mfa=編集 / sed=編集（すべて S1）。sadm・s2adm は rpc_crm_enable_space で付く
--   取引先: A1・A2（S1）/ A3（S2）/ A4（O2 の S3）。責任者: C1（A1）・C2（A2）・C3（A3・S2）
--   商談: P1（A1）・P2（A2）・P3（A3・S2）
-- =============================================================================
select test.check('setup_access_rows', test.pg(format(
  'insert into public.crm_space_access (space_id, org_id, user_id, can_write) values (%L,%L,%L,true),(%L,%L,%L,false),(%L,%L,%L,true),(%L,%L,%L,true)',
  :'S1', :'O1', :'wr', :'S1', :'O1', :'ro', :'S1', :'O1', :'mfa', :'S1', :'O1', :'sed')), 'rows:4');
\set q_enable_s1 'select public.rpc_crm_enable_space(''b1000000-0000-0000-0000-000000000001'')::text'
\set q_enable_s2 'select public.rpc_crm_enable_space(''b1000000-0000-0000-0000-000000000002'')::text'
select test.check('setup_enable_s1', test.as('authenticated', :'sadm', :'q_enable_s1'), '');
select test.check('setup_enable_s2', test.as('authenticated', :'s2adm', :'q_enable_s2'), '');
select test.check('setup_accounts', test.pg(format(
  'insert into public.crm_accounts (id, space_id, org_id, name) values (%L,%L,%L,%L),(%L,%L,%L,%L),(%L,%L,%L,%L),(%L,%L,%L,%L)',
  :'A1', :'S1', :'O1', '取引先1', :'A2', :'S1', :'O1', '取引先2', :'A3', :'S2', :'O1', '別 space の取引先',
  :'A4', :'S3', :'O2', '他社の取引先')), 'rows:4');
select test.check('setup_contacts', test.pg(format(
  'insert into public.crm_contacts (id, space_id, org_id, account_id, last_name) values (%L,%L,%L,%L,%L),(%L,%L,%L,%L,%L),(%L,%L,%L,%L,%L)',
  :'C1', :'S1', :'O1', :'A1', '責任者1', :'C2', :'S1', :'O1', :'A2', '責任者2', :'C3', :'S2', :'O1', :'A3', '別 space の責任者')), 'rows:3');
select test.check('setup_opportunities', test.pg(format(
  'insert into public.crm_opportunities (id, space_id, org_id, account_id, name, stage_name, close_date) values (%L,%L,%L,%L,%L,%L,%L),(%L,%L,%L,%L,%L,%L,%L),(%L,%L,%L,%L,%L,%L,%L)',
  :'P1', :'S1', :'O1', :'A1', '基幹刷新', '見積提出', '2026-12-20', :'P2', :'S1', :'O1', :'A2', '保守契約', '受注', '2026-11-30',
  :'P3', :'S2', :'O1', :'A3', '別 space の商談', '見積提出', '2026-12-20')), 'rows:3');

-- =============================================================================
-- 2) ToDo の状況の初期値（未着手・進行中・完了・待機中・延期）
-- =============================================================================
select test.check('ts_seed_s1_values', test.pg(format($q$
  select string_agg(sort_order::text || ':' || api_name || ':' || is_closed::int::text || is_default::int::text, ',' order by sort_order)
    from public.crm_task_statuses where space_id = %L$q$, :'S1')),
  '1:未着手:01,2:進行中:00,3:完了:10,4:待機中:00,5:延期:00');
select test.check('ts_seed_label_is_api_name', test.pg(format(
  'select count(*) from public.crm_task_statuses where space_id = %L and label = api_name', :'S1')), '5');
select test.check('ts_seed_space_and_org', test.pg(format(
  'select count(*) from public.crm_task_statuses where space_id = %L and org_id = %L', :'S1', :'O1')), '5');
select test.check('ts_seed_s2', test.pg(format('select count(*) from public.crm_task_statuses where space_id = %L', :'S2')), '5');
select test.check('ts_seed_not_in_s3', test.pg(format('select count(*) from public.crm_task_statuses where space_id = %L', :'S3')), '0');
select test.check('ts_seed_hand_edit', test.pg(format(
  'update public.crm_task_statuses set label = %L where space_id = %L and api_name = %L', '作業中', :'S1', '進行中')), 'rows:1');
select test.check('ts_seed_enable_again', test.as('authenticated', :'sadm', :'q_enable_s1'), '');
select test.check('ts_seed_idempotent_count', test.pg(format('select count(*) from public.crm_task_statuses where space_id = %L', :'S1')), '5');
select test.check('ts_seed_keeps_hand_edit', test.pg(format(
  'select label from public.crm_task_statuses where space_id = %L and api_name = %L', :'S1', '進行中')), '作業中');
select test.check('ts_seed_hand_edit_back', test.pg(format(
  'update public.crm_task_statuses set label = %L where space_id = %L and api_name = %L', '進行中', :'S1', '進行中')), 'rows:1');
select test.check('ts_seed_denied_no_rows', test.as('authenticated', :'own',
  'select public.rpc_crm_enable_space(''b1000000-0000-0000-0000-000000000003'')::text'), 'error:42501');
select test.check('ts_seed_denied_still_zero', test.pg(format('select count(*) from public.crm_task_statuses where space_id = %L', :'S3')), '0');

-- =============================================================================
-- 3) 役割 × 操作の表（活動）。通るのは wr・ro だけ（ro は select だけ）
--   削除は「編集のチェックの人」でよい（責任者と同じ）
-- =============================================================================
\set q_sel 'select count(*) from public.crm_activities'
\set q_upd 'update public.crm_activities set description = ''メモ'' where id = ''91000000-0000-0000-0000-000000000001'''

select test.check('m_setup_t1', test.pg(format(
  'insert into public.crm_activities (id, space_id, org_id, sobject, subject, status, what_opportunity_id, activity_date) values (%L,%L,%L,%L,%L,%L,%L,%L)',
  :'T1', :'S1', :'O1', 'Task', '見積を送る', '未着手', :'P1', '2026-12-10')), 'rows:1');
select test.check('m_setup_t2', test.pg(format(
  'insert into public.crm_activities (id, space_id, org_id, sobject, subject, status, what_account_id) values (%L,%L,%L,%L,%L,%L,%L)',
  :'T2', :'S1', :'O1', 'Task', '消される側', '未着手', :'A2')), 'rows:1');

select test.check('m_wr_select',   test.as('authenticated', :'wr', :'q_sel'), '2');
select test.check('m_ro_select',   test.as('authenticated', :'ro', :'q_sel'), '2');
select test.check('m_mem_select',  test.as('authenticated', :'mem', :'q_sel'), '0');
select test.check('m_own_select',  test.as('authenticated', :'own', :'q_sel'), '0');
select test.check('m_cl_select',   test.as('authenticated', :'cl', :'q_sel'), '0');
select test.check('m_vd_select',   test.as('authenticated', :'vd', :'q_sel'), '0');
select test.check('m_o2_select',   test.as('authenticated', :'o2', :'q_sel'), '0');
select test.check('m_anon_select', test.as('anon', null, :'q_sel'), 'error:42501');
select test.check('m_mfa_select',  test.as('authenticated', :'mfa', :'q_sel'), '0');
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

select test.check('m_ro_delete',   test.as('authenticated', :'ro', test.q_del(:'T2')), 'rows:0');
select test.check('m_mem_delete',  test.as('authenticated', :'mem', test.q_del(:'T2')), 'rows:0');
select test.check('m_own_delete',  test.as('authenticated', :'own', test.q_del(:'T2')), 'rows:0');
select test.check('m_cl_delete',   test.as('authenticated', :'cl', test.q_del(:'T2')), 'rows:0');
select test.check('m_vd_delete',   test.as('authenticated', :'vd', test.q_del(:'T2')), 'rows:0');
select test.check('m_o2_delete',   test.as('authenticated', :'o2', test.q_del(:'T2')), 'rows:0');
select test.check('m_anon_delete', test.as('anon', null, test.q_del(:'T2')), 'error:42501');
select test.check('m_mfa_delete',  test.as('authenticated', :'mfa', test.q_del(:'T2')), 'rows:0');
select test.check('m_t2_still_there', test.pg(format('select count(*) from public.crm_activities where id = %L', :'T2')), '1');
select test.check('m_wr_delete',   test.as('authenticated', :'wr', test.q_del(:'T2')), 'rows:1');
select test.check('m_wr_deleted', test.pg(format('select count(*) from public.crm_activities where id = %L', :'T2')), '0');
select test.check('m_sed_delete_own_row', test.as('authenticated', :'sed', test.q_del('91000000-0000-0000-0000-000000000101')), 'rows:1');
select test.check('m_own_with_view_only', test.pg(format(
  'insert into public.crm_space_access (space_id, org_id, user_id, can_write) values (%L,%L,%L,false)', :'S1', :'O1', :'own')), 'rows:1');
select test.check('m_own_view_only_insert', test.as('authenticated', :'own', test.q_ins(10)), 'error:42501');
select test.check('m_own_with_write', test.pg(format(
  'update public.crm_space_access set can_write = true where space_id = %L and user_id = %L', :'S1', :'own')), 'rows:1');
select test.check('m_own_with_write_insert', test.as('authenticated', :'own', test.q_ins(10)), 'rows:1');
select test.check('m_own_with_write_delete', test.as('authenticated', :'own', test.q_del('91000000-0000-0000-0000-000000000110')), 'rows:1');
select test.check('m_own_cleanup', test.pg(format(
  'delete from public.crm_space_access where space_id = %L and user_id = %L', :'S1', :'own')), 'rows:1');
select test.check('no_policy_recursion', test.as('authenticated', :'wr',
  'select (count(*) > 0)::text from public.crm_activities a join public.crm_space_access s on s.space_id = a.space_id join public.crm_task_statuses g on g.space_id = a.space_id and g.api_name = a.status'), 'true');

-- 状況の表: 読めるのは活動と同じ人。書くのは誰もできない（設定画面は PR13。いまは service_role だけ）
\set q_ts_sel 'select count(*) from public.crm_task_statuses'
select test.check('st_wr_select',   test.as('authenticated', :'wr', :'q_ts_sel'), '5');
select test.check('st_ro_select',   test.as('authenticated', :'ro', :'q_ts_sel'), '5');
select test.check('st_mem_select',  test.as('authenticated', :'mem', :'q_ts_sel'), '0');
select test.check('st_own_select',  test.as('authenticated', :'own', :'q_ts_sel'), '0');
select test.check('st_cl_select',   test.as('authenticated', :'cl', :'q_ts_sel'), '0');
select test.check('st_vd_select',   test.as('authenticated', :'vd', :'q_ts_sel'), '0');
select test.check('st_o2_select',   test.as('authenticated', :'o2', :'q_ts_sel'), '0');
select test.check('st_anon_select', test.as('anon', null, :'q_ts_sel'), 'error:42501');
select test.check('st_mfa_select',  test.as('authenticated', :'mfa', :'q_ts_sel'), '0');
select test.check('st_mfa_aal2_select', test.as('authenticated', :'mfa', :'q_ts_sel', 'aal2'), '5');
select test.check('st_wr_insert_denied', test.as('authenticated', :'wr', format(
  'insert into public.crm_task_statuses (space_id, org_id, api_name, label, sort_order) values (%L, %L, %L, %L, 99)', :'S1', :'O1', '勝手な状況', '勝手な状況')), 'error:42501');
select test.check('st_sadm_insert_denied', test.as('authenticated', :'sadm', format(
  'insert into public.crm_task_statuses (space_id, org_id, api_name, label, sort_order) values (%L, %L, %L, %L, 99)', :'S1', :'O1', '勝手な状況', '勝手な状況')), 'error:42501');
select test.check('st_wr_update_denied', test.as('authenticated', :'wr', format(
  'update public.crm_task_statuses set is_closed = true where space_id = %L', :'S1')), 'error:42501');
select test.check('st_sadm_delete_denied', test.as('authenticated', :'sadm', format(
  'delete from public.crm_task_statuses where space_id = %L and api_name = %L', :'S1', '延期')), 'error:42501');
select test.check('st_service_role_update', test.as('service_role', null, format(
  'update public.crm_task_statuses set sort_order = 5 where space_id = %L and api_name = %L', :'S1', '延期')), 'rows:1');

-- =============================================================================
-- 4) 派生列と状況の既定値
--   account_id は関連先から（取引先 → 商談の取引先 → 責任者の取引先の順）。is_closed は状況から。
--   completed_at は閉じたときに入り、戻したら空になる。
-- =============================================================================
select test.check('dv_t1_account_from_opportunity', test.act_state(:'T1'), '未着手/false/' || :'A1' || '/false');
select test.check('dv_account_from_account', test.as('authenticated', :'wr', format(
  'insert into public.crm_activities (id, space_id, org_id, sobject, subject, status, what_account_id) values (%L,%L,%L,%L,%L,%L,%L)',
  :'T3', :'S1', :'O1', 'Task', '取引先に付く', '未着手', :'A2')), 'rows:1');
select test.check('dv_account_from_account_state', test.act_state(:'T3'), '未着手/false/' || :'A2' || '/false');
select test.check('dv_account_from_contact', test.as('authenticated', :'wr', format(
  'insert into public.crm_activities (id, space_id, org_id, sobject, subject, status, who_contact_id) values (%L,%L,%L,%L,%L,%L,%L)',
  :'T4', :'S1', :'O1', 'Task', '責任者に付く', '未着手', :'C1')), 'rows:1');
select test.check('dv_account_from_contact_state', test.act_state(:'T4'), '未着手/false/' || :'A1' || '/false');
-- 取引先と責任者の両方があれば、取引先（関連先）が先
select test.check('dv_what_wins_over_who', test.as('authenticated', :'wr', format(
  'insert into public.crm_activities (id, space_id, org_id, sobject, subject, status, what_account_id, who_contact_id) values (%L,%L,%L,%L,%L,%L,%L,%L)',
  '91000000-0000-0000-0000-000000000011', :'S1', :'O1', 'Task', '両方', '未着手', :'A2', :'C1')), 'rows:1');
select test.check('dv_what_wins_over_who_state', test.act_state('91000000-0000-0000-0000-000000000011'), '未着手/false/' || :'A2' || '/false');
-- 関連先なし → 取引先なし
select test.check('dv_no_relation', test.as('authenticated', :'wr', format(
  'insert into public.crm_activities (id, space_id, org_id, sobject, subject, status) values (%L,%L,%L,%L,%L,%L)',
  '91000000-0000-0000-0000-000000000012', :'S1', :'O1', 'Task', '関連なし', '未着手')), 'rows:1');
select test.check('dv_no_relation_state', test.act_state('91000000-0000-0000-0000-000000000012'), '未着手/false/-/false');
-- 関連先を付け替えると追従する
select test.check('dv_move_relation', test.as('authenticated', :'wr', format(
  'update public.crm_activities set what_opportunity_id = null, what_account_id = %L where id = %L', :'A2', :'T1')), 'rows:1');
select test.check('dv_move_relation_state', test.act_state(:'T1'), '未着手/false/' || :'A2' || '/false');
select test.check('dv_move_back', test.as('authenticated', :'wr', format(
  'update public.crm_activities set what_opportunity_id = %L, what_account_id = null where id = %L', :'P1', :'T1')), 'rows:1');
select test.check('dv_move_back_state', test.act_state(:'T1'), '未着手/false/' || :'A1' || '/false');

-- 状況を変えると is_closed・completed_at が追従する
\set q_status 'update public.crm_activities set status = %L where id = %L'
select test.check('cl_to_done', test.as('authenticated', :'wr', format(:'q_status', '完了', :'T1')), 'rows:1');
select test.check('cl_to_done_state', test.act_state(:'T1'), '完了/true/' || :'A1' || '/true');
select test.check('cl_done_save', test.pg(format(
  'insert into test.saved select %L, completed_at::text from public.crm_activities where id = %L', 'cl_t1', :'T1')), 'rows:1');
select test.check('cl_done_to_done', test.as('authenticated', :'wr', format(:'q_status', '完了', :'T1')), 'rows:1');
select test.check('cl_done_to_done_keeps_completed_at', test.pg(format(
  'select (a.completed_at::text = s.v)::text from public.crm_activities a, test.saved s where a.id = %L and s.k = %L', :'T1', 'cl_t1')), 'true');
select test.check('cl_back_to_open', test.as('authenticated', :'wr', format(:'q_status', '進行中', :'T1')), 'rows:1');
select test.check('cl_back_to_open_state', test.act_state(:'T1'), '進行中/false/' || :'A1' || '/false');
select test.check('cl_to_done_again', test.as('authenticated', :'wr', format(:'q_status', '完了', :'T1')), 'rows:1');
select test.check('cl_to_done_again_state', test.act_state(:'T1'), '完了/true/' || :'A1' || '/true');
select test.check('cl_completed_at_recent', test.pg(format(
  'select (completed_at > now() - interval ''1 minute'')::text from public.crm_activities where id = %L', :'T1')), 'true');
select test.check('cl_reopen_for_later', test.as('authenticated', :'wr', format(:'q_status', '未着手', :'T1')), 'rows:1');
-- 別の列の更新では完了日時が変わらない
select test.check('cl_close_t3', test.as('authenticated', :'wr', format(:'q_status', '完了', :'T3')), 'rows:1');
select test.check('cl_other_save', test.pg(format(
  'insert into test.saved select %L, completed_at::text from public.crm_activities where id = %L', 'cl_t3', :'T3')), 'rows:1');
select test.check('cl_other_column_update', test.as('authenticated', :'wr', format(
  'update public.crm_activities set subject = %L where id = %L', '名前だけ変える', :'T3')), 'rows:1');
select test.check('cl_other_column_keeps', test.pg(format(
  'select (a.completed_at::text = s.v)::text from public.crm_activities a, test.saved s where a.id = %L and s.k = %L', :'T3', 'cl_t3')), 'true');
-- 作るときに完了で入れる
select test.check('cl_insert_closed', test.as('authenticated', :'wr', format(
  'insert into public.crm_activities (id, space_id, org_id, sobject, subject, status) values (%L,%L,%L,%L,%L,%L)',
  '91000000-0000-0000-0000-000000000013', :'S1', :'O1', 'Task', '最初から完了', '完了')), 'rows:1');
select test.check('cl_insert_closed_state', test.act_state('91000000-0000-0000-0000-000000000013'), '完了/true/-/true');
-- 状況を渡さない Task は、space の既定の状況になる
select test.check('df_insert_no_status', test.as('authenticated', :'wr', format(
  'insert into public.crm_activities (id, space_id, org_id, sobject, subject) values (%L,%L,%L,%L,%L)',
  '91000000-0000-0000-0000-000000000014', :'S1', :'O1', 'Task', '状況なし')), 'rows:1');
select test.check('df_insert_no_status_state', test.act_state('91000000-0000-0000-0000-000000000014'), '未着手/false/-/false');
-- 状況の無い space では、状況を渡さない Task は作れない（not null ではなく check）
select test.check('df_no_status_space', test.pg(format(
  'insert into public.crm_activities (space_id, org_id, sobject, subject) values (%L, %L, %L, %L)', :'S3', :'O2', 'Task', '状況の無い space')), 'error:23514');
-- Event は常に未完了・状況は空でよい
select test.check('ev_insert', test.pg(format(
  'insert into public.crm_activities (id, space_id, org_id, sobject, subject, start_at, end_at, is_all_day, location) values (%L,%L,%L,%L,%L,%L,%L,false,%L)',
  '91000000-0000-0000-0000-000000000015', :'S1', :'O1', 'Event', '打ち合わせ', '2026-12-10 01:00+00', '2026-12-10 02:00+00', '本社')), 'rows:1');
select test.check('ev_state', test.act_state('91000000-0000-0000-0000-000000000015'), '-/false/-/false');
select test.check('ev_service_role_status_still_open', test.as('service_role', null, format(
  'update public.crm_activities set status = %L where id = %L', '完了', '91000000-0000-0000-0000-000000000015')), 'rows:1');
select test.check('ev_status_never_closed', test.act_state('91000000-0000-0000-0000-000000000015'), '完了/false/-/false');
-- 派生列は画面（authenticated）から書けない
select test.check('dv_is_closed_denied', test.as('authenticated', :'wr', format(
  'update public.crm_activities set is_closed = true where id = %L', :'T3')), 'error:42501');
select test.check('dv_account_id_denied', test.as('authenticated', :'wr', format(
  'update public.crm_activities set account_id = %L where id = %L', :'A1', :'T3')), 'error:42501');
select test.check('dv_completed_at_denied', test.as('authenticated', :'wr', format(
  'update public.crm_activities set completed_at = now() where id = %L', :'T3')), 'error:42501');
select test.check('dv_insert_is_closed_denied', test.as('authenticated', :'wr', format(
  'insert into public.crm_activities (space_id, org_id, sobject, subject, status, is_closed) values (%L, %L, %L, %L, %L, true)', :'S1', :'O1', 'Task', 'x', '未着手')), 'error:42501');
-- サービスロールが派生列を直接書いても、食い違ったままにならない
select test.check('dv_service_role_write', test.as('service_role', null, format(
  'update public.crm_activities set is_closed = false, account_id = %L, completed_at = null where id = %L', :'A1', :'T3')), 'rows:1');
select test.check('dv_service_role_repaired', test.act_state(:'T3'), '完了/true/' || :'A2' || '/true');

-- =============================================================================
-- 5) 追従: 商談・責任者の取引先の付け替え、責任者・商談・取引先の削除
-- =============================================================================
select test.check('fl_opp_move_account', test.as('authenticated', :'wr', format(
  'update public.crm_opportunities set account_id = %L where id = %L', :'A2', :'P1')), 'rows:1');
select test.check('fl_opp_move_follows', test.act_state(:'T1'), '未着手/false/' || :'A2' || '/false');
select test.check('fl_opp_move_back', test.as('authenticated', :'wr', format(
  'update public.crm_opportunities set account_id = %L where id = %L', :'A1', :'P1')), 'rows:1');
select test.check('fl_opp_move_back_follows', test.act_state(:'T1'), '未着手/false/' || :'A1' || '/false');
-- 商談の取引先を空にすると、ぶら下がる活動の取引先も空になる
select test.check('fl_opp_detach', test.as('authenticated', :'wr', format(
  'update public.crm_opportunities set account_id = null where id = %L', :'P1')), 'rows:1');
select test.check('fl_opp_detach_follows', test.act_state(:'T1'), '未着手/false/-/false');
select test.check('fl_opp_reattach', test.as('authenticated', :'wr', format(
  'update public.crm_opportunities set account_id = %L where id = %L', :'A1', :'P1')), 'rows:1');
select test.check('fl_opp_reattach_follows', test.act_state(:'T1'), '未着手/false/' || :'A1' || '/false');
-- 責任者の取引先の付け替え
select test.check('fl_contact_move_account', test.as('authenticated', :'wr', format(
  'update public.crm_contacts set account_id = %L where id = %L', :'A2', :'C1')), 'rows:1');
select test.check('fl_contact_move_follows', test.act_state(:'T4'), '未着手/false/' || :'A2' || '/false');
select test.check('fl_contact_move_not_what_wins', test.act_state('91000000-0000-0000-0000-000000000011'), '未着手/false/' || :'A2' || '/false');
select test.check('fl_contact_move_back', test.as('authenticated', :'wr', format(
  'update public.crm_contacts set account_id = %L where id = %L', :'A1', :'C1')), 'rows:1');
select test.check('fl_contact_move_back_follows', test.act_state(:'T4'), '未着手/false/' || :'A1' || '/false');
-- 取引先を変えない更新は、活動を触らない（updated_at が動かない）
select test.check('fl_unrelated_save', test.pg(format(
  'insert into test.saved select %L, updated_at::text from public.crm_activities where id = %L', 'fl_t1', :'T1')), 'rows:1');
select test.check('fl_unrelated_update', test.as('authenticated', :'wr', format(
  'update public.crm_opportunities set next_step = %L where id = %L', '電話', :'P1')), 'rows:1');
select test.check('fl_unrelated_update_no_touch', test.pg(format(
  'select (a.updated_at::text = s.v)::text from public.crm_activities a, test.saved s where a.id = %L and s.k = %L', :'T1', 'fl_t1')), 'true');
-- 責任者を消すと、活動の責任者だけが空になり、活動と取引先との結びは残る
select test.check('fl_contact_delete', test.as('authenticated', :'wr', format('delete from public.crm_contacts where id = %L', :'C1')), 'rows:1');
select test.check('fl_contact_delete_who_null', test.pg(format('select (who_contact_id is null)::text from public.crm_activities where id = %L', :'T4')), 'true');
select test.check('fl_contact_delete_keeps_account', test.act_state(:'T4'), '未着手/false/' || :'A1' || '/false');
-- 商談を消すと、その商談の活動は消える
select test.check('fl_opp_delete_setup', test.pg(format(
  'insert into public.crm_opportunities (id, space_id, org_id, account_id, name) values (%L,%L,%L,%L,%L)',
  'd2000000-0000-0000-0000-000000000011', :'S1', :'O1', :'A2', '消す商談')), 'rows:1');
select test.check('fl_opp_delete_setup_act', test.pg(format(
  'insert into public.crm_activities (id, space_id, org_id, sobject, subject, status, what_opportunity_id) values (%L,%L,%L,%L,%L,%L,%L)',
  '91000000-0000-0000-0000-000000000021', :'S1', :'O1', 'Task', '商談と一緒に消える', '未着手', 'd2000000-0000-0000-0000-000000000011')), 'rows:1');
select test.check('fl_opp_delete', test.as('authenticated', :'sadm', format(
  'delete from public.crm_opportunities where id = %L', 'd2000000-0000-0000-0000-000000000011')), 'rows:1');
select test.check('fl_opp_delete_cascades', test.pg(format(
  'select count(*) from public.crm_activities where id = %L', '91000000-0000-0000-0000-000000000021')), '0');
-- 取引先を消すと、その取引先の活動（取引先・責任者経由のもの）も消える
select test.check('fl_account_delete_setup', test.pg(format($q$
  insert into public.crm_accounts (id, space_id, org_id, name) values ('e1000000-0000-0000-0000-000000000501', %1$L, %2$L, '消す取引先');
  insert into public.crm_contacts (id, space_id, org_id, account_id, last_name) values ('f2000000-0000-0000-0000-000000000501', %1$L, %2$L, 'e1000000-0000-0000-0000-000000000501', '消す責任者');
  insert into public.crm_activities (id, space_id, org_id, sobject, subject, status, what_account_id) values ('91000000-0000-0000-0000-000000000031', %1$L, %2$L, 'Task', '取引先経由', '未着手', 'e1000000-0000-0000-0000-000000000501');
  insert into public.crm_activities (id, space_id, org_id, sobject, subject, status, who_contact_id) values ('91000000-0000-0000-0000-000000000032', %1$L, %2$L, 'Task', '責任者経由', '未着手', 'f2000000-0000-0000-0000-000000000501')
  $q$, :'S1', :'O1')), 'rows:1');
select test.check('fl_account_delete', test.as('authenticated', :'sadm', format(
  'delete from public.crm_accounts where id = %L', 'e1000000-0000-0000-0000-000000000501')), 'rows:1');
select test.check('fl_account_delete_cascades', test.pg(
  'select count(*) from public.crm_activities where id in (''91000000-0000-0000-0000-000000000031'', ''91000000-0000-0000-0000-000000000032'')'), '0');
-- 取引先を外した商談の ToDo は、責任者の取引先を消しても残る（商談が付いていれば商談の取引先だけを見る。空なら空）
select test.check('fl_noacct_opp_setup', test.pg(format($q$
  insert into public.crm_accounts (id, space_id, org_id, name) values ('e1000000-0000-0000-0000-000000000701', %1$L, %2$L, '責任者の取引先');
  insert into public.crm_contacts (id, space_id, org_id, account_id, last_name) values ('f2000000-0000-0000-0000-000000000701', %1$L, %2$L, 'e1000000-0000-0000-0000-000000000701', '責任者');
  insert into public.crm_opportunities (id, space_id, org_id, account_id, name) values ('d2000000-0000-0000-0000-000000000701', %1$L, %2$L, null, '取引先なしの商談');
  insert into public.crm_activities (id, space_id, org_id, sobject, subject, status, what_opportunity_id, who_contact_id) values ('91000000-0000-0000-0000-000000000701', %1$L, %2$L, 'Task', '商談と責任者の ToDo', '未着手', 'd2000000-0000-0000-0000-000000000701', 'f2000000-0000-0000-0000-000000000701')
  $q$, :'S1', :'O1')), 'rows:1');
select test.check('fl_noacct_opp_account_empty', test.act_state('91000000-0000-0000-0000-000000000701'), '未着手/false/-/false');
select test.check('fl_noacct_opp_account_delete', test.as('authenticated', :'sadm', format(
  'delete from public.crm_accounts where id = %L', 'e1000000-0000-0000-0000-000000000701')), 'rows:1');
select test.check('fl_noacct_opp_todo_survives', test.pg(
  'select count(*) from public.crm_activities where id = ''91000000-0000-0000-0000-000000000701'''), '1');
select test.check('fl_noacct_opp_todo_who_cleared', test.pg(
  'select (who_contact_id is null)::text from public.crm_activities where id = ''91000000-0000-0000-0000-000000000701'''), 'true');
-- 商談を付けた ToDo は、責任者の取引先が変わっても商談の取引先のまま（責任者の取引先へは戻らない）
select test.check('fl_noacct_opp_setup2', test.pg(format($q$
  insert into public.crm_contacts (id, space_id, org_id, account_id, last_name) values ('f2000000-0000-0000-0000-000000000702', %1$L, %2$L, %3$L, '別の責任者');
  insert into public.crm_activities (id, space_id, org_id, sobject, subject, status, what_opportunity_id, who_contact_id) values ('91000000-0000-0000-0000-000000000702', %1$L, %2$L, 'Task', '商談と別の責任者', '未着手', 'd2000000-0000-0000-0000-000000000701', 'f2000000-0000-0000-0000-000000000702')
  $q$, :'S1', :'O1', :'A2')), 'rows:1');
select test.check('fl_noacct_opp_stays_empty', test.act_state('91000000-0000-0000-0000-000000000702'), '未着手/false/-/false');
select test.check('fl_noacct_contact_move', test.as('authenticated', :'wr', format(
  'update public.crm_contacts set account_id = %L where id = %L', :'A1', 'f2000000-0000-0000-0000-000000000702')), 'rows:1');
select test.check('fl_noacct_contact_move_still_empty', test.act_state('91000000-0000-0000-0000-000000000702'), '未着手/false/-/false');

-- =============================================================================
-- 6) 表の決まり
-- =============================================================================
select test.check('chk_subject_empty', test.pg(format(
  'insert into public.crm_activities (space_id, org_id, sobject, subject, status) values (%L, %L, %L, %L, %L)', :'S1', :'O1', 'Task', '', '未着手')), 'error:23514');
select test.check('chk_subject_null', test.pg(format(
  'insert into public.crm_activities (space_id, org_id, sobject, status) values (%L, %L, %L, %L)', :'S1', :'O1', 'Task', '未着手')), 'error:23502');
select test.check('chk_subject_too_long', test.pg(format(
  'insert into public.crm_activities (space_id, org_id, sobject, subject, status) values (%L, %L, %L, %L, %L)', :'S1', :'O1', 'Task', repeat('あ', 256), '未着手')), 'error:23514');
select test.check('chk_subject_max_ok', test.pg(format(
  'insert into public.crm_activities (id, space_id, org_id, sobject, subject, status) values (%L, %L, %L, %L, %L, %L)',
  '91000000-0000-0000-0000-000000000301', :'S1', :'O1', 'Task', repeat('あ', 255), '未着手')), 'rows:1');
select test.check('chk_sobject_unknown', test.pg(format(
  'insert into public.crm_activities (space_id, org_id, sobject, subject, status) values (%L, %L, %L, %L, %L)', :'S1', :'O1', 'Call', 'x', '未着手')), 'error:23514');
select test.check('chk_description_too_long', test.pg(format(
  'update public.crm_activities set description = %L where id = %L', repeat('あ', 32001), :'T1')), 'error:23514');
select test.check('chk_event_needs_time', test.pg(format(
  'insert into public.crm_activities (space_id, org_id, sobject, subject) values (%L, %L, %L, %L)', :'S1', :'O1', 'Event', '時刻なし')), 'error:23514');
select test.check('chk_event_needs_end', test.pg(format(
  'insert into public.crm_activities (space_id, org_id, sobject, subject, start_at) values (%L, %L, %L, %L, now())', :'S1', :'O1', 'Event', '終わりなし')), 'error:23514');
select test.check('chk_one_what', test.pg(format(
  'insert into public.crm_activities (space_id, org_id, sobject, subject, status, what_account_id, what_opportunity_id) values (%L, %L, %L, %L, %L, %L, %L)',
  :'S1', :'O1', 'Task', 'x', '未着手', :'A1', :'P1')), 'error:23514');
select test.check('chk_one_who', test.pg(format(
  'insert into public.crm_activities (space_id, org_id, sobject, subject, status, who_contact_id, who_lead_id) values (%L, %L, %L, %L, %L, %L, gen_random_uuid())',
  :'S1', :'O1', 'Task', 'x', '未着手', :'C2')), 'error:23514');
select test.check('chk_priority_free_text', test.as('authenticated', :'wr', format(
  'update public.crm_activities set priority = %L, task_subtype = %L, call_type = %L where id = %L', '高', 'Call', 'Outbound', :'T3')), 'rows:1');
select test.check('uq_sf_id_first', test.pg(format('update public.crm_activities set sf_id = %L where id = %L', '00T000000000001', :'T1')), 'rows:1');
select test.check('uq_sf_id_same_space', test.pg(format('update public.crm_activities set sf_id = %L where id = %L', '00T000000000001', :'T3')), 'error:23505');
select test.check('touch_update_by_wr', test.as('authenticated', :'wr', format(
  'update public.crm_activities set description = %L where id = %L', 'メモ', :'T1')), 'rows:1');
select test.check('touch_updated_by_is_wr', test.pg(format('select updated_by::text from public.crm_activities where id = %L', :'T1')), :'wr');
select test.check('touch_space_id_authenticated', test.as('authenticated', :'wr', format(
  'update public.crm_activities set space_id = %L where id = %L', :'S2', :'T1')), 'error:42501');
select test.check('touch_org_id_postgres', test.pg(format(
  'update public.crm_activities set org_id = %L where id = %L', :'O2', :'T1')), 'error:42501');
select test.check('col_insert_created_by_denied', test.as('authenticated', :'wr', format(
  'insert into public.crm_activities (space_id, org_id, sobject, subject, status, created_by) values (%L, %L, %L, %L, %L, %L)', :'S1', :'O1', 'Task', 'x', '未着手', :'own')), 'error:42501');
select test.check('col_update_updated_by_denied', test.as('authenticated', :'wr', format(
  'update public.crm_activities set updated_by = %L where id = %L', :'own', :'T1')), 'error:42501');
select test.check('col_update_id_denied', test.as('authenticated', :'wr', format(
  'update public.crm_activities set id = gen_random_uuid() where id = %L', :'T1')), 'error:42501');
-- PR5（crm_leads）を流したあとは who_lead_id の列の grant があるので、無いリードは外部キーで断る
select test.check('col_who_lead_denied', test.as('authenticated', :'wr', format(
  'update public.crm_activities set who_lead_id = gen_random_uuid() where id = %L', :'T1')), 'error:23503');
select test.check('col_insert_custom_fields', test.as('authenticated', :'wr', format(
  'insert into public.crm_activities (space_id, org_id, sobject, subject, status, custom_fields) values (%L, %L, %L, %L, %L, %L)', :'S1', :'O1', 'Task', 'カスタム', '未着手', '{"Foo__c": 1}')), 'rows:1');
select test.check('change_log_written', test.pg(format(
  'select count(*) > 0 from public.change_log where table_name = %L and row_pk ->> %L = %L', 'crm_activities', 'id', :'T1')), 'true');
select test.check('service_role_insert', test.as('service_role', null, format(
  'insert into public.crm_activities (space_id, org_id, sobject, subject, status) values (%L, %L, %L, %L, %L)', :'S1', :'O1', 'Task', 'サービス', '未着手')), 'rows:1');
-- 状況の索引: 期限切れの絞り込みが部分索引で引ける
select test.check('ix_open_partial', (select count(*)::text from pg_indexes where tablename = 'crm_activities'
  and indexname in ('crm_activities_open_idx', 'crm_activities_owner_idx', 'crm_activities_account_idx', 'crm_activities_opp_idx')), '4');

-- =============================================================================
-- 7) 関連先は同じ space の中だけ（組み合わせ外部キー）。状況も同じ space のものだけ
-- =============================================================================
select test.check('fk_other_space_contact', test.as('authenticated', :'wr', format(
  'insert into public.crm_activities (space_id, org_id, sobject, subject, status, who_contact_id) values (%L, %L, %L, %L, %L, %L)', :'S1', :'O1', 'Task', 'x', '未着手', :'C3')), 'error:23503');
select test.check('fk_other_space_account', test.as('authenticated', :'wr', format(
  'insert into public.crm_activities (space_id, org_id, sobject, subject, status, what_account_id) values (%L, %L, %L, %L, %L, %L)', :'S1', :'O1', 'Task', 'x', '未着手', :'A3')), 'error:23503');
select test.check('fk_other_space_opportunity', test.as('authenticated', :'wr', format(
  'insert into public.crm_activities (space_id, org_id, sobject, subject, status, what_opportunity_id) values (%L, %L, %L, %L, %L, %L)', :'S1', :'O1', 'Task', 'x', '未着手', :'P3')), 'error:23503');
select test.check('fk_other_org_account', test.pg(format(
  'insert into public.crm_activities (space_id, org_id, sobject, subject, status, what_account_id) values (%L, %L, %L, %L, %L, %L)', :'S1', :'O1', 'Task', 'x', '未着手', :'A4')), 'error:23503');
select test.check('fk_other_space_update', test.as('authenticated', :'wr', format(
  'update public.crm_activities set what_opportunity_id = %L, what_account_id = null where id = %L', :'P3', :'T3')), 'error:23503');
select test.check('fk_missing_contact', test.pg(format(
  'insert into public.crm_activities (space_id, org_id, sobject, subject, status, who_contact_id) values (%L, %L, %L, %L, %L, gen_random_uuid())', :'S1', :'O1', 'Task', 'x', '未着手')), 'error:23503');
select test.check('fk_unknown_status', test.as('authenticated', :'wr', format(
  'update public.crm_activities set status = %L where id = %L', '存在しない状況', :'T3')), 'error:23503');
select test.check('fk_other_space_status_setup', test.pg(format(
  'insert into public.crm_task_statuses (space_id, org_id, api_name, label, sort_order) values (%L, %L, %L, %L, 20)', :'S2', :'O1', 'S2だけの状況', 'S2だけの状況')), 'rows:1');
select test.check('fk_other_space_status', test.as('authenticated', :'wr', format(
  'update public.crm_activities set status = %L where id = %L', 'S2だけの状況', :'T3')), 'error:23503');
select test.check('fk_other_space_status_cleanup', test.pg(format(
  'delete from public.crm_task_statuses where space_id = %L and api_name = %L', :'S2', 'S2だけの状況')), 'rows:1');
-- 使っている状況は消せない
select test.check('fk_status_in_use_cannot_delete', test.pg(format(
  'delete from public.crm_task_statuses where space_id = %L and api_name = %L', :'S1', '完了')), 'error:23503');

-- =============================================================================
-- 8) チェックの行が残ったまま役割が変わると、即 0 行
-- =============================================================================
select test.check('rc_setup', test.pg(format(
  'insert into public.crm_space_access (space_id, org_id, user_id, can_write) values (%L,%L,%L,true),(%L,%L,%L,true)',
  :'S1', :'O1', :'rc1', :'S1', :'O1', :'rc3')), 'rows:2');
\set q_t1 'select count(*) from public.crm_activities where id = ''91000000-0000-0000-0000-000000000001'''
\set q_ts_rc 'select count(*) from public.crm_task_statuses where space_id = ''b1000000-0000-0000-0000-000000000001'''
select test.check('rc1_reads_before', test.as('authenticated', :'rc1', :'q_t1'), '1');
select test.check('rc3_reads_before', test.as('authenticated', :'rc3', :'q_t1'), '1');
select test.check('rc1_statuses_before', (test.as('authenticated', :'rc1', :'q_ts_rc') > '0')::text, 'true');
update public.org_memberships set role = 'client' where org_id = :'O1' and user_id = :'rc1';
set session_replication_role = replica;
update public.space_memberships set role = 'vendor' where space_id = :'S1' and user_id = :'rc3';
set session_replication_role = origin;
select test.check('rc1_org_client_reads_zero', test.as('authenticated', :'rc1', :'q_t1'), '0');
select test.check('rc1_org_client_cannot_write', test.as('authenticated', :'rc1', test.q_ins(31)), 'error:42501');
select test.check('rc1_org_client_statuses_zero', test.as('authenticated', :'rc1', :'q_ts_rc'), '0');
select test.check('rc3_space_vendor_reads_zero', test.as('authenticated', :'rc3', :'q_t1'), '0');
select test.check('rc3_space_vendor_cannot_update', test.as('authenticated', :'rc3', :'q_upd'), 'rows:0');
select test.check('rc3_space_vendor_statuses_zero', test.as('authenticated', :'rc3', :'q_ts_rc'), '0');

-- =============================================================================
-- 9) space・組織の削除が活動・状況に阻まれない
-- =============================================================================
select test.check('del_space_setup', test.pg(format($q$
  insert into public.organizations (id, name) values (%1$L, '消す組織');
  insert into public.spaces (id, org_id, type, name) values (%2$L, %1$L, 'project', '消す営業');
  select public.crm_seed_opportunity_stages(%2$L, %1$L);
  select public.crm_seed_task_statuses(%2$L, %1$L);
  insert into public.crm_accounts (id, space_id, org_id, name) values ('e1000000-0000-0000-0000-000000000601', %2$L, %1$L, '親');
  insert into public.crm_contacts (id, space_id, org_id, account_id, last_name) values ('f2000000-0000-0000-0000-000000000601', %2$L, %1$L, 'e1000000-0000-0000-0000-000000000601', '責任者');
  insert into public.crm_opportunities (id, space_id, org_id, account_id, name) values ('d2000000-0000-0000-0000-000000000601', %2$L, %1$L, 'e1000000-0000-0000-0000-000000000601', '商談');
  insert into public.crm_activities (space_id, org_id, sobject, subject, status, what_opportunity_id, who_contact_id) values
    (%2$L, %1$L, 'Task', '活動1', '未着手', 'd2000000-0000-0000-0000-000000000601', 'f2000000-0000-0000-0000-000000000601'),
    (%2$L, %1$L, 'Task', '活動2', '完了', null, null)
  $q$, 'a1000000-0000-0000-0000-000000000009', 'b1000000-0000-0000-0000-000000000009')), 'rows:2');
select test.check('del_space_has_statuses', test.pg(format(
  'select count(*) from public.crm_task_statuses where space_id = %L', 'b1000000-0000-0000-0000-000000000009')), '5');
select test.check('del_space_ok', test.pg(format('delete from public.spaces where id = %L', 'b1000000-0000-0000-0000-000000000009')), 'rows:1');
select test.check('del_space_activities_gone', test.pg(format(
  'select count(*) from public.crm_activities where space_id = %L', 'b1000000-0000-0000-0000-000000000009')), '0');
select test.check('del_space_statuses_gone', test.pg(format(
  'select count(*) from public.crm_task_statuses where space_id = %L', 'b1000000-0000-0000-0000-000000000009')), '0');
select test.check('del_space_contacts_gone', test.pg(format(
  'select count(*) from public.crm_contacts where space_id = %L', 'b1000000-0000-0000-0000-000000000009')), '0');
select test.check('del_org_ok', test.pg(format('delete from public.organizations where id = %L', 'a1000000-0000-0000-0000-000000000009')), 'rows:1');

-- =============================================================================
-- 10) 状況表の制約と、名前の変更の追従
-- =============================================================================
\set q_ts_ins 'insert into public.crm_task_statuses (space_id, org_id, api_name, label, sort_order, is_closed, is_default) values (''b1000000-0000-0000-0000-000000000001'', ''a1000000-0000-0000-0000-000000000001'', %L, %L, 50, %s, %s)'
select test.check('stc_dup_api_name', test.pg(format(:'q_ts_ins', '延期', '延期', 'false', 'false')), 'error:23505');
select test.check('stc_second_default', test.pg(format(:'q_ts_ins', '二つ目の既定', '二つ目の既定', 'false', 'true')), 'error:23505');
select test.check('stc_valid_row', test.pg(format(:'q_ts_ins', '正しい行', '正しい行', 'false', 'false')), 'rows:1');
select test.check('stc_valid_row_cleanup', test.pg(format(
  'delete from public.crm_task_statuses where space_id = %L and api_name = %L', :'S1', '正しい行')), 'rows:1');
select test.check('stc_cross_org_space', test.pg(format(
  'insert into public.crm_task_statuses (space_id, org_id, api_name, label, sort_order) values (%L, %L, %L, %L, 60)', :'S1', :'O2', 'x', 'x')), 'error:23503');
select test.check('stc_move_space', test.pg(format(
  'update public.crm_task_statuses set space_id = %L where space_id = %L and api_name = %L', :'S3', :'S1', '延期')), 'error:42501');
select test.check('stc_change_log', test.pg(format(
  'select count(*) > 0 from public.change_log where table_name = %L', 'crm_task_statuses')), 'true');
select test.check('stc_one_default_per_space', test.pg(format(
  'select count(*) from public.crm_task_statuses where space_id = %L and is_default', :'S1')), '1');
-- 名前を変えると、活動が追従する
select test.check('rn_setup_status', test.pg(format(
  'insert into public.crm_task_statuses (space_id, org_id, api_name, label, sort_order) values (%L, %L, %L, %L, 30)', :'S1', :'O1', '仮の状況', '仮の状況')), 'rows:1');
select test.check('rn_move', test.as('authenticated', :'wr', format(:'q_status', '仮の状況', :'T1')), 'rows:1');
select test.check('rn_rename', test.pg(format(
  'update public.crm_task_statuses set api_name = %L, label = %L where space_id = %L and api_name = %L', '改名した状況', '改名した状況', :'S1', '仮の状況')), 'rows:1');
select test.check('rn_follows', test.act_state(:'T1'), '改名した状況/false/' || :'A1' || '/false');
select test.check('rn_back', test.as('authenticated', :'wr', format(:'q_status', '未着手', :'T1')), 'rows:1');
select test.check('rn_cleanup', test.pg(format(
  'delete from public.crm_task_statuses where space_id = %L and api_name = %L', :'S1', '改名した状況')), 'rows:1');
-- 閉じる属性を後から付け替えても、活動の is_closed は次の更新で状況に合う（ここでは直接書いたとき）
select test.check('rn_closed_attr_resync', test.as('service_role', null, format(
  'update public.crm_activities set status = status where id = %L', :'T3')), 'rows:1');
select test.check('rn_closed_attr_resync_state', test.act_state(:'T3'), '完了/true/' || :'A2' || '/true');

-- =============================================================================
-- 11) すでに有効な space への後追い投入（migration の再適用）
--   PR4 より前に CRM を有効にした space（チェックの行はあるが状況が無い）に、migration が状況を入れる。
-- =============================================================================
select test.check('bf_setup_space', test.pg(format(
  'insert into public.spaces (id, org_id, type, name) values (%L, %L, ''project'', %L)', :'S5', :'O1', '移行前から有効な営業')), 'rows:1');
select test.check('bf_setup_access', test.pg(format(
  'insert into public.crm_space_access (space_id, org_id, user_id, can_write) values (%L, %L, %L, true)', :'S5', :'O1', :'sadm')), 'rows:1');
select test.check('bf_before', test.pg(format('select count(*) from public.crm_task_statuses where space_id = %L', :'S5')), '0');
select test.check('bf_hand_edit_s1', test.pg(format(
  'update public.crm_task_statuses set label = %L where space_id = %L and api_name = %L', '作業中', :'S1', '進行中')), 'rows:1');
\i :target_migration
select test.check('bf_after', test.pg(format('select count(*) from public.crm_task_statuses where space_id = %L', :'S5')), '5');
select test.check('bf_after_default', test.pg(format(
  'select api_name from public.crm_task_statuses where space_id = %L and is_default', :'S5')), '未着手');
select test.check('bf_s1_not_overwritten', test.pg(format(
  'select label from public.crm_task_statuses where space_id = %L and api_name = %L', :'S1', '進行中')), '作業中');
select test.check('bf_s1_count', test.pg(format('select count(*) from public.crm_task_statuses where space_id = %L', :'S1')), '5');
select test.check('bf_s3_untouched', test.pg(format('select count(*) from public.crm_task_statuses where space_id = %L', :'S3')), '0');
select test.check('bf_activities_kept', test.act_state(:'T1'), '未着手/false/' || :'A1' || '/false');
select test.check('bf_s1_hand_edit_back', test.pg(format(
  'update public.crm_task_statuses set label = %L where space_id = %L and api_name = %L', '進行中', :'S1', '進行中')), 'rows:1');

-- =============================================================================
-- 12) 関数・表・列の権限とカタログの検査
-- =============================================================================
select test.check('fp_seed_authenticated', test.fn_priv('authenticated', 'public.crm_seed_task_statuses(uuid,uuid)'), 'false');
select test.check('fp_seed_service_role',  test.fn_priv('service_role', 'public.crm_seed_task_statuses(uuid,uuid)'), 'false');
select test.check('fp_seed_anon',          test.fn_priv('anon', 'public.crm_seed_task_statuses(uuid,uuid)'), 'false');
select test.check('fp_seed_public',        test.fn_public('public.crm_seed_task_statuses(uuid,uuid)'), 'false');
select test.check('fp_seed_call_denied', test.as('authenticated', :'sadm',
  'select public.crm_seed_task_statuses(''b1000000-0000-0000-0000-000000000001'', ''a1000000-0000-0000-0000-000000000001'')::text'), 'error:42501');
select test.check('fp_account_authenticated', test.fn_priv('authenticated', 'public.crm_activity_account(uuid,uuid,uuid,uuid)'), 'false');
select test.check('fp_account_service_role',  test.fn_priv('service_role', 'public.crm_activity_account(uuid,uuid,uuid,uuid)'), 'false');
select test.check('fp_account_anon',          test.fn_priv('anon', 'public.crm_activity_account(uuid,uuid,uuid,uuid)'), 'false');
select test.check('fp_account_public',        test.fn_public('public.crm_activity_account(uuid,uuid,uuid,uuid)'), 'false');
select test.check('fp_derive_authenticated', test.fn_priv('authenticated', 'public.crm_activities_derive()'), 'false');
select test.check('fp_derive_service_role',  test.fn_priv('service_role', 'public.crm_activities_derive()'), 'false');
select test.check('fp_derive_anon',          test.fn_priv('anon', 'public.crm_activities_derive()'), 'false');
select test.check('fp_derive_public',        test.fn_public('public.crm_activities_derive()'), 'false');
select test.check('fp_follow_authenticated', test.fn_priv('authenticated', 'public.crm_activities_follow_account()'), 'false');
select test.check('fp_follow_service_role',  test.fn_priv('service_role', 'public.crm_activities_follow_account()'), 'false');
select test.check('fp_follow_anon',          test.fn_priv('anon', 'public.crm_activities_follow_account()'), 'false');
select test.check('fp_follow_public',        test.fn_public('public.crm_activities_follow_account()'), 'false');
select test.check('fp_enable_authenticated', test.fn_priv('authenticated', 'public.rpc_crm_enable_space(uuid)'), 'true');
select test.check('fp_enable_service_role',  test.fn_priv('service_role', 'public.rpc_crm_enable_space(uuid)'), 'false');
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
select test.check('fp_derive_definer', (select format('definer=%s lang=%s config=%s', p.prosecdef, l.lanname, array_to_string(p.proconfig, ';'))
  from pg_proc p join pg_language l on l.oid = p.prolang
  where p.oid = to_regprocedure('public.crm_activities_derive()')), 'definer=t lang=plpgsql config=search_path=pg_catalog, pg_temp');
select test.check('fp_follow_definer', (select format('definer=%s lang=%s config=%s', p.prosecdef, l.lanname, array_to_string(p.proconfig, ';'))
  from pg_proc p join pg_language l on l.oid = p.prolang
  where p.oid = to_regprocedure('public.crm_activities_follow_account()')), 'definer=t lang=plpgsql config=search_path=public');
select test.check('fp_seed_definer', (select format('definer=%s lang=%s config=%s', p.prosecdef, l.lanname, array_to_string(p.proconfig, ';'))
  from pg_proc p join pg_language l on l.oid = p.prolang
  where p.oid = to_regprocedure('public.crm_seed_task_statuses(uuid,uuid)')), 'definer=t lang=plpgsql config=search_path=public');
select test.check('fp_account_helper_invoker', (select format('definer=%s lang=%s volatility=%s', p.prosecdef, l.lanname, p.provolatile)
  from pg_proc p join pg_language l on l.oid = p.prolang
  where p.oid = to_regprocedure('public.crm_activity_account(uuid,uuid,uuid,uuid)')), 'definer=f lang=sql volatility=s');

select test.check('tp_select',  test.tbl_priv('authenticated', 'public.crm_activities', 'select'), 'true');
select test.check('tp_delete',  test.tbl_priv('authenticated', 'public.crm_activities', 'delete'), 'true');
select test.check('tp_insert_table_level', test.tbl_priv('authenticated', 'public.crm_activities', 'insert'), 'false');
select test.check('tp_update_table_level', test.tbl_priv('authenticated', 'public.crm_activities', 'update'), 'false');
select test.check('tp_insert_subject',      test.col_priv('authenticated', 'public.crm_activities', 'subject', 'insert'), 'true');
select test.check('tp_insert_id',           test.col_priv('authenticated', 'public.crm_activities', 'id', 'insert'), 'true');
select test.check('tp_insert_status',       test.col_priv('authenticated', 'public.crm_activities', 'status', 'insert'), 'true');
select test.check('tp_insert_activity_date',test.col_priv('authenticated', 'public.crm_activities', 'activity_date', 'insert'), 'true');
select test.check('tp_insert_what_opportunity_id', test.col_priv('authenticated', 'public.crm_activities', 'what_opportunity_id', 'insert'), 'true');
select test.check('tp_insert_start_at',     test.col_priv('authenticated', 'public.crm_activities', 'start_at', 'insert'), 'true');
-- who_lead_id の列の grant は PR5（*_crm_leads.sql）で付く。このハーネスは最後に PR4 の migration を流し直し（revoke all → 付け直し）、
-- PR5 の grant が外れた形で確かめるので false のまま。PR5 を流した直後の true は crm_leads_assert.sql が確かめる
select test.check('tp_insert_who_lead_id',  test.col_priv('authenticated', 'public.crm_activities', 'who_lead_id', 'insert'), 'true');  -- PR5 で付く
select test.check('tp_insert_is_closed',    test.col_priv('authenticated', 'public.crm_activities', 'is_closed', 'insert'), 'false');
select test.check('tp_insert_account_id',   test.col_priv('authenticated', 'public.crm_activities', 'account_id', 'insert'), 'false');
select test.check('tp_insert_completed_at', test.col_priv('authenticated', 'public.crm_activities', 'completed_at', 'insert'), 'false');
select test.check('tp_insert_created_by',   test.col_priv('authenticated', 'public.crm_activities', 'created_by', 'insert'), 'false');
select test.check('tp_insert_updated_at',   test.col_priv('authenticated', 'public.crm_activities', 'updated_at', 'insert'), 'false');
select test.check('tp_update_subject',      test.col_priv('authenticated', 'public.crm_activities', 'subject', 'update'), 'true');
select test.check('tp_update_status',       test.col_priv('authenticated', 'public.crm_activities', 'status', 'update'), 'true');
select test.check('tp_update_owner_id',     test.col_priv('authenticated', 'public.crm_activities', 'owner_id', 'update'), 'true');
select test.check('tp_update_activity_date',test.col_priv('authenticated', 'public.crm_activities', 'activity_date', 'update'), 'true');
select test.check('tp_update_who_lead_id',  test.col_priv('authenticated', 'public.crm_activities', 'who_lead_id', 'update'), 'true');  -- PR5 で付く
select test.check('tp_update_is_closed',    test.col_priv('authenticated', 'public.crm_activities', 'is_closed', 'update'), 'false');
select test.check('tp_update_account_id',   test.col_priv('authenticated', 'public.crm_activities', 'account_id', 'update'), 'false');
select test.check('tp_update_completed_at', test.col_priv('authenticated', 'public.crm_activities', 'completed_at', 'update'), 'false');
select test.check('tp_update_id',           test.col_priv('authenticated', 'public.crm_activities', 'id', 'update'), 'false');
select test.check('tp_update_space_id',     test.col_priv('authenticated', 'public.crm_activities', 'space_id', 'update'), 'false');
select test.check('tp_update_org_id',       test.col_priv('authenticated', 'public.crm_activities', 'org_id', 'update'), 'false');
select test.check('tp_update_created_at',   test.col_priv('authenticated', 'public.crm_activities', 'created_at', 'update'), 'false');
select test.check('tp_update_updated_by',   test.col_priv('authenticated', 'public.crm_activities', 'updated_by', 'update'), 'false');
select test.check('tp_anon_none', (select coalesce(has_any_column_privilege('anon', to_regclass('public.crm_activities'), 'select,insert,update')::text, 'missing')), 'false');
select test.check('tp_service_role_writes', test.tbl_priv('service_role', 'public.crm_activities', 'insert'), 'true');
select test.check('tp_ts_select',  test.tbl_priv('authenticated', 'public.crm_task_statuses', 'select'), 'true');
select test.check('tp_ts_insert',  test.tbl_priv('authenticated', 'public.crm_task_statuses', 'insert'), 'false');
select test.check('tp_ts_update',  test.tbl_priv('authenticated', 'public.crm_task_statuses', 'update'), 'false');
select test.check('tp_ts_delete',  test.tbl_priv('authenticated', 'public.crm_task_statuses', 'delete'), 'false');
select test.check('tp_ts_any_column_write', (select coalesce(has_any_column_privilege('authenticated', to_regclass('public.crm_task_statuses'), 'insert,update')::text, 'missing')), 'false');
select test.check('tp_ts_anon_none', (select coalesce(has_any_column_privilege('anon', to_regclass('public.crm_task_statuses'), 'select,insert,update')::text, 'missing')), 'false');
select test.check('tp_ts_service_role_writes', test.tbl_priv('service_role', 'public.crm_task_statuses', 'insert'), 'true');

select test.check('cat_crm_tables', (
  select coalesce(string_agg(relname, ',' order by relname), '') from pg_class
   where relnamespace = 'public'::regnamespace and relkind in ('r', 'p') and relname like 'crm\_%'),
  'crm_account_projects,crm_accounts,crm_activities,crm_contacts,crm_custom_field_defs,crm_lead_statuses,crm_leads,crm_opportunities,crm_opportunity_contact_roles,crm_opportunity_stages,crm_saved_views,crm_sf_apply_ctx,crm_sf_connections,crm_sf_links,crm_sf_sync_runs,crm_sf_sync_settings,crm_sf_user_map,crm_space_access,crm_task_statuses');
select test.check('cat_act_policies', (select coalesce(string_agg(policyname || '/' || permissive, ',' order by policyname), '')
  from pg_policies where tablename = 'crm_activities'),
  'crm_activities_delete/PERMISSIVE,crm_activities_insert/PERMISSIVE,crm_activities_select/PERMISSIVE,crm_activities_update/PERMISSIVE,mfa_required_when_enrolled/RESTRICTIVE');
select test.check('cat_ts_policies', (select coalesce(string_agg(policyname || '/' || permissive, ',' order by policyname), '')
  from pg_policies where tablename = 'crm_task_statuses'),
  'crm_task_statuses_delete/PERMISSIVE,crm_task_statuses_insert/PERMISSIVE,crm_task_statuses_select/PERMISSIVE,crm_task_statuses_update/PERMISSIVE,mfa_required_when_enrolled/RESTRICTIVE');
select test.check('cat_act_no_violations', test.table_violations('crm_activities'), '');
select test.check('cat_ts_no_violations', test.table_violations('crm_task_statuses'), '');
select test.check('cat_assert_fn_ok', test.pg('select public.crm_assert_catalog()::text'), '');
-- 活動の削除のポリシーは「編集のチェックの人」だけ（付けられる人の条件は付かない）。状況表の削除は付けられる人
select test.check('cat_act_delete_policy_write_only', (select (pg_get_expr(polqual, polrelid) like '%app_can_write_crm%'
    and pg_get_expr(polqual, polrelid) not like '%app_can_manage_crm%')::text
  from pg_policy where polrelid = to_regclass('public.crm_activities') and polname = 'crm_activities_delete'), 'true');
select test.check('cat_ts_delete_policy_manage', (select (pg_get_expr(polqual, polrelid) like '%app_can_manage_crm%')::text
  from pg_policy where polrelid = to_regclass('public.crm_task_statuses') and polname = 'crm_task_statuses_delete'), 'true');
-- トリガー
select test.check('cat_act_triggers', (select coalesce(string_agg(tgname, ',' order by tgname), '') from pg_trigger
  where tgrelid = to_regclass('public.crm_activities') and not tgisinternal),
  'change_log_capture,crm_activities_derive,crm_activities_lead_open,crm_custom_fields_guard,crm_touch,crm_untouch_on_rename');  -- lead_open は PR5
select test.check('cat_opp_triggers', (select coalesce(string_agg(tgname, ',' order by tgname), '') from pg_trigger
  where tgrelid = to_regclass('public.crm_opportunities') and not tgisinternal),
  'change_log_capture,crm_activities_follow_account,crm_custom_fields_guard,crm_opportunities_explicit_forecast,crm_opportunities_explicit_probability,crm_opportunities_sync_stage,crm_touch,crm_untouch_on_rename');
select test.check('cat_contact_triggers', (select coalesce(string_agg(tgname, ',' order by tgname), '') from pg_trigger
  where tgrelid = to_regclass('public.crm_contacts') and not tgisinternal),
  'change_log_capture,crm_activities_follow_account,crm_custom_fields_guard,crm_sf_links_drop_local,crm_touch,zz_crm_sf_guard');
-- 外部キー: 関連先 2 つと責任者は on delete の形が決まっている。状況は on update cascade
select test.check('cat_who_contact_set_null', (select confdeltype::text from pg_constraint
  where conrelid = to_regclass('public.crm_activities') and conname = 'crm_activities_who_contact_fkey'), 'n');
select test.check('cat_what_account_cascade', (select confdeltype::text from pg_constraint
  where conrelid = to_regclass('public.crm_activities') and conname = 'crm_activities_what_account_fkey'), 'c');
select test.check('cat_what_opportunity_cascade', (select confdeltype::text from pg_constraint
  where conrelid = to_regclass('public.crm_activities') and conname = 'crm_activities_what_opportunity_fkey'), 'c');
select test.check('cat_account_cascade', (select confdeltype::text from pg_constraint
  where conrelid = to_regclass('public.crm_activities') and conname = 'crm_activities_account_fkey'), 'c');
select test.check('cat_status_fk_update_cascade', (select confupdtype::text from pg_constraint
  where conrelid = to_regclass('public.crm_activities') and conname = 'crm_activities_status_fkey'), 'c');

-- =============================================================================
-- 集計
-- =============================================================================
\echo CRM ACTIVITIES CHECKS DONE
