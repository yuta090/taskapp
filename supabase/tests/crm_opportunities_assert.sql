-- =============================================================================
-- CRM PR3（*_crm_opportunities.sql）の挙動検証
-- 前提: run_crm_opportunities.sh が migrations（RED=1 のときは本 migration を除く）と
--   crm_access_accounts_seed.sql（PR1 と同じ人物・組織・space）を流し終えている。
--   psql の変数 target_migration に本 migration のパスが入っている（RED=1 のときは /dev/null）。
-- 出力: PASS[label] / FAIL[label]（ハーネスが数える）。
--   本 migration が無いときに途中で止まらないよう、商談・フェーズの表に触る文はすべて test.as / test.pg を通す
--   （失敗は 'error:<SQLSTATE>' の文字列で返る）。
--
-- 節:
--   1) 準備（チェックの行・フェーズの初期値・取引先・商談）
--   2) フェーズの初期値（10 段・属性・冪等・手直しを上書きしない）
--   3) 役割 × 操作の表（商談。削除は「付けられる人」だけ）とフェーズ表の読み書き
--   4) 新規の既定値とフェーズ変更のトリガー（is_closed / is_won / 確度 / 売上予測分類）
--   5) 表の決まり（必須・範囲・一意・列の grant・touch・change_log）
--   6) 別の space・別の組織の取引先は 23503・商談のある取引先は消せない
--   7) 役割が変わったら即 0 行
--   8) space・組織の削除が商談・フェーズに阻まれない
--   9) フェーズ表の制約
--  10) rpc_crm_enable_space のフェーズ投入と、すでに有効な space への後追い投入（migration の再適用）
--  11) 関数・表・列の権限とカタログの検査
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

-- 商談の状態（フェーズ / 完了 / 受注 / 確度 / 売上予測分類）を 1 つの文字列で返す
create or replace function test.opp_state(p_id text) returns text language sql as $$
  select test.pg(format('select concat_ws(''/'', stage_name, is_closed::text, is_won::text, probability::text, forecast_category) from public.crm_opportunities where id = %L', p_id))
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

-- =============================================================================
-- 1) 準備（postgres として）
--   チェック: wr=編集 / ro=見るだけ / mfa=編集 / sed=編集（すべて S1）。sadm・s2adm は rpc_crm_enable_space で付く
--   取引先: A1・A2（S1）/ A3（S2）/ A4（O2 の S3）。商談: P1（A1・見積提出）・P2（A2・受注）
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
select test.check('setup_opportunities', test.pg(format(
  'insert into public.crm_opportunities (id, space_id, org_id, account_id, name, stage_name, close_date) values (%L,%L,%L,%L,%L,%L,%L),(%L,%L,%L,%L,%L,%L,%L)',
  :'P1', :'S1', :'O1', :'A1', '基幹刷新', '見積提出', '2026-12-20', :'P2', :'S1', :'O1', :'A2', '保守契約', '受注', '2026-11-30')), 'rows:2');

-- =============================================================================
-- 2) フェーズの初期値（Portal の 10 段）
-- =============================================================================
select test.check('stage_seed_s1_values', test.pg(format($q$
  select string_agg(sort_order::text || ':' || api_name || ':' || default_probability::text || ':'
                    || is_closed::int::text || is_won::int::text || is_post_win::int::text || is_default::int::text
                    || ':' || forecast_category || ':' || is_active::int::text, ',' order by sort_order)
    from public.crm_opportunity_stages where space_id = %L$q$, :'S1')),
  '1:対応待ち:20:0000:Pipeline:1,2:調査:20:0000:Pipeline:1,3:初回面談/電話:30:0000:Pipeline:1,4:見積提出:50:0001:Pipeline:1,5:再提案:70:0000:Pipeline:1,6:最終確認（内諾）:100:0000:Pipeline:1,7:スケジュール調整:100:0010:Pipeline:1,8:社内手続き:100:0010:Pipeline:1,9:失注:0:1000:Omitted:1,10:受注:100:1100:Closed:1');
select test.check('stage_seed_label_is_api_name', test.pg(format(
  'select count(*) from public.crm_opportunity_stages where space_id = %L and label = api_name', :'S1')), '10');
select test.check('stage_seed_space_and_org', test.pg(format(
  'select count(*) from public.crm_opportunity_stages where space_id = %L and org_id = %L', :'S1', :'O1')), '10');
select test.check('stage_seed_s2', test.pg(format('select count(*) from public.crm_opportunity_stages where space_id = %L', :'S2')), '10');
select test.check('stage_seed_not_in_s3', test.pg(format('select count(*) from public.crm_opportunity_stages where space_id = %L', :'S3')), '0');
-- 2 回呼んでも増えない。手で直した値は上書きしない
select test.check('stage_seed_hand_edit', test.pg(format(
  'update public.crm_opportunity_stages set default_probability = 33 where space_id = %L and api_name = %L', :'S1', '調査')), 'rows:1');
select test.check('stage_seed_enable_again', test.as('authenticated', :'sadm', :'q_enable_s1'), '');
select test.check('stage_seed_idempotent_count', test.pg(format('select count(*) from public.crm_opportunity_stages where space_id = %L', :'S1')), '10');
select test.check('stage_seed_keeps_hand_edit', test.pg(format(
  'select default_probability::text from public.crm_opportunity_stages where space_id = %L and api_name = %L', :'S1', '調査')), '33');
select test.check('stage_seed_hand_edit_back', test.pg(format(
  'update public.crm_opportunity_stages set default_probability = 20 where space_id = %L and api_name = %L', :'S1', '調査')), 'rows:1');
-- 開けなかった人（付けられない人）では投入されない
select test.check('stage_seed_denied_no_rows', test.as('authenticated', :'own',
  'select public.rpc_crm_enable_space(''b1000000-0000-0000-0000-000000000003'')::text'), 'error:42501');
select test.check('stage_seed_denied_still_zero', test.pg(format('select count(*) from public.crm_opportunity_stages where space_id = %L', :'S3')), '0');

-- =============================================================================
-- 3) 役割 × 操作の表（商談）。通るのは wr・ro だけ（ro は select だけ）
--   削除は「付けられる人」で、かつ編集のチェックがある人だけ（取引先と同じ）
--   select は見える行の数（wr・ro は S1 の 2 行だけ）
-- =============================================================================
\set q_sel 'select count(*) from public.crm_opportunities'
\set q_upd 'update public.crm_opportunities set next_step = ''電話する'' where id = ''d1000000-0000-0000-0000-000000000001'''

create or replace function test.q_ins(p_n int) returns text language sql as $$
  select format('insert into public.crm_opportunities (id, space_id, org_id, account_id, name) values (%L, %L, %L, %L, %L)',
                'd1000000-0000-0000-0000-0000000001' || lpad(p_n::text, 2, '0'),
                'b1000000-0000-0000-0000-000000000001', 'a1000000-0000-0000-0000-000000000001',
                'e1000000-0000-0000-0000-000000000001', '表の行' || p_n)
$$;
create or replace function test.q_del(p_id text) returns text language sql as $$
  select format('delete from public.crm_opportunities where id = %L', p_id)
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

-- 削除: 編集のチェックだけでは消せない（wr・sed）。付けられる人（sadm）で編集のチェックがあれば消せる
select test.check('m_wr_delete',   test.as('authenticated', :'wr', test.q_del(:'P2')), 'rows:0');
select test.check('m_sed_delete',  test.as('authenticated', :'sed', test.q_del(:'P2')), 'rows:0');
select test.check('m_ro_delete',   test.as('authenticated', :'ro', test.q_del(:'P2')), 'rows:0');
select test.check('m_mem_delete',  test.as('authenticated', :'mem', test.q_del(:'P2')), 'rows:0');
select test.check('m_own_delete',  test.as('authenticated', :'own', test.q_del(:'P2')), 'rows:0');
select test.check('m_cl_delete',   test.as('authenticated', :'cl', test.q_del(:'P2')), 'rows:0');
select test.check('m_vd_delete',   test.as('authenticated', :'vd', test.q_del(:'P2')), 'rows:0');
select test.check('m_o2_delete',   test.as('authenticated', :'o2', test.q_del(:'P2')), 'rows:0');
select test.check('m_anon_delete', test.as('anon', null, test.q_del(:'P2')), 'error:42501');
select test.check('m_mfa_delete',  test.as('authenticated', :'mfa', test.q_del(:'P2')), 'rows:0');
select test.check('m_p2_still_there', test.pg(format('select count(*) from public.crm_opportunities where id = %L', :'P2')), '1');
select test.check('m_sadm_delete', test.as('authenticated', :'sadm', test.q_del('d1000000-0000-0000-0000-000000000101')), 'rows:1');
select test.check('m_sadm_deleted', test.pg(format('select count(*) from public.crm_opportunities where id = %L', 'd1000000-0000-0000-0000-000000000101')), '0');
-- 組織の owner は、編集のチェックが無ければ消せない・見るだけでも消せない・編集のチェックがあれば消せる
select test.check('m_own_with_view_only', test.pg(format(
  'insert into public.crm_space_access (space_id, org_id, user_id, can_write) values (%L,%L,%L,false)', :'S1', :'O1', :'own')), 'rows:1');
select test.check('m_own_view_only_delete', test.as('authenticated', :'own', test.q_del(:'P2')), 'rows:0');
select test.check('m_own_with_write', test.pg(format(
  'update public.crm_space_access set can_write = true where space_id = %L and user_id = %L', :'S1', :'own')), 'rows:1');
select test.check('m_own_with_write_insert', test.as('authenticated', :'own', test.q_ins(10)), 'rows:1');
select test.check('m_own_with_write_delete', test.as('authenticated', :'own', test.q_del('d1000000-0000-0000-0000-000000000110')), 'rows:1');
select test.check('m_own_cleanup', test.pg(format(
  'delete from public.crm_space_access where space_id = %L and user_id = %L', :'S1', :'own')), 'rows:1');

select test.check('no_policy_recursion', test.as('authenticated', :'wr',
  'select (count(*) > 0)::text from public.crm_opportunities o join public.crm_space_access s on s.space_id = o.space_id join public.crm_opportunity_stages g on g.space_id = o.space_id and g.api_name = o.stage_name'), 'true');

-- フェーズの表: 読めるのは商談と同じ人。書くのは誰もできない（設定画面は PR13。いまは service_role だけ）
\set q_stage_sel 'select count(*) from public.crm_opportunity_stages'
select test.check('st_wr_select',   test.as('authenticated', :'wr', :'q_stage_sel'), '10');
select test.check('st_ro_select',   test.as('authenticated', :'ro', :'q_stage_sel'), '10');
select test.check('st_mem_select',  test.as('authenticated', :'mem', :'q_stage_sel'), '0');
select test.check('st_own_select',  test.as('authenticated', :'own', :'q_stage_sel'), '0');
select test.check('st_cl_select',   test.as('authenticated', :'cl', :'q_stage_sel'), '0');
select test.check('st_vd_select',   test.as('authenticated', :'vd', :'q_stage_sel'), '0');
select test.check('st_o2_select',   test.as('authenticated', :'o2', :'q_stage_sel'), '0');
select test.check('st_anon_select', test.as('anon', null, :'q_stage_sel'), 'error:42501');
select test.check('st_mfa_select',  test.as('authenticated', :'mfa', :'q_stage_sel'), '0');
select test.check('st_mfa_aal2_select', test.as('authenticated', :'mfa', :'q_stage_sel', 'aal2'), '10');
select test.check('st_sadm_select_only_own_space', test.as('authenticated', :'sadm', 'select count(distinct space_id) from public.crm_opportunity_stages'), '1');
select test.check('st_wr_insert_denied', test.as('authenticated', :'wr', format(
  'insert into public.crm_opportunity_stages (space_id, org_id, api_name, label, sort_order, default_probability) values (%L, %L, %L, %L, 99, 10)', :'S1', :'O1', '勝手な段', '勝手な段')), 'error:42501');
select test.check('st_sadm_insert_denied', test.as('authenticated', :'sadm', format(
  'insert into public.crm_opportunity_stages (space_id, org_id, api_name, label, sort_order, default_probability) values (%L, %L, %L, %L, 99, 10)', :'S1', :'O1', '勝手な段', '勝手な段')), 'error:42501');
select test.check('st_wr_update_denied', test.as('authenticated', :'wr', format(
  'update public.crm_opportunity_stages set default_probability = 1 where space_id = %L', :'S1')), 'error:42501');
select test.check('st_sadm_delete_denied', test.as('authenticated', :'sadm', format(
  'delete from public.crm_opportunity_stages where space_id = %L and api_name = %L', :'S1', '調査')), 'error:42501');
select test.check('st_service_role_update', test.as('service_role', null, format(
  'update public.crm_opportunity_stages set default_probability = 20 where space_id = %L and api_name = %L', :'S1', '調査')), 'rows:1');

-- =============================================================================
-- 4) 新規の既定値とフェーズ変更のトリガー
-- =============================================================================
-- フェーズ・確度・完了予定日を渡さずに作る → 見積提出・確度 50・30 日後（JST）
select test.check('def_insert_minimal', test.as('authenticated', :'wr', format(
  'insert into public.crm_opportunities (id, space_id, org_id, account_id, name) values (%L, %L, %L, %L, %L)', :'P3', :'S1', :'O1', :'A1', '既定値の商談')), 'rows:1');
select test.check('def_stage_and_probability', test.opp_state(:'P3'), '見積提出/false/false/50/Pipeline');
select test.check('def_close_date_30_days_jst', test.pg(format(
  'select (close_date = (now() at time zone ''Asia/Tokyo'')::date + 30)::text from public.crm_opportunities where id = %L', :'P3')), 'true');
select test.check('def_description_empty', test.pg(format('select description from public.crm_opportunities where id = %L', :'P3')), '');
-- 同じ insert で明示した値は残す
select test.check('def_explicit_probability_kept', test.as('authenticated', :'wr', format(
  'insert into public.crm_opportunities (id, space_id, org_id, name, stage_name, probability, forecast_category, close_date) values (%L, %L, %L, %L, %L, 65, %L, %L)',
  'd1000000-0000-0000-0000-000000000201', :'S1', :'O1', '明示', '再提案', 'Best Case', '2027-01-31')), 'rows:1');
select test.check('def_explicit_state', test.opp_state('d1000000-0000-0000-0000-000000000201'), '再提案/false/false/65/Best Case');
select test.check('def_explicit_stage_default_probability', test.as('authenticated', :'wr', format(
  'insert into public.crm_opportunities (id, space_id, org_id, name, stage_name, close_date) values (%L, %L, %L, %L, %L, %L)',
  'd1000000-0000-0000-0000-000000000202', :'S1', :'O1', '再提案だけ指定', '再提案', '2027-01-31')), 'rows:1');
select test.check('def_explicit_stage_state', test.opp_state('d1000000-0000-0000-0000-000000000202'), '再提案/false/false/70/Pipeline');
-- 受注で作る → 完了・受注・確度 100
select test.check('def_insert_won', test.as('authenticated', :'wr', format(
  'insert into public.crm_opportunities (id, space_id, org_id, name, stage_name, close_date) values (%L, %L, %L, %L, %L, %L)',
  'd1000000-0000-0000-0000-000000000203', :'S1', :'O1', '受注で作る', '受注', '2026-10-01')), 'rows:1');
select test.check('def_insert_won_state', test.opp_state('d1000000-0000-0000-0000-000000000203'), '受注/true/true/100/Closed');

-- フェーズを変えると、完了・受注・確度・売上予測分類が追従する
\set q_stage 'update public.crm_opportunities set stage_name = %L where id = %L'
select test.check('tr_to_won', test.as('authenticated', :'wr', format(:'q_stage', '受注', :'P3')), 'rows:1');
select test.check('tr_to_won_state', test.opp_state(:'P3'), '受注/true/true/100/Closed');
select test.check('tr_back_to_quote', test.as('authenticated', :'wr', format(:'q_stage', '見積提出', :'P3')), 'rows:1');
select test.check('tr_back_to_quote_state', test.opp_state(:'P3'), '見積提出/false/false/50/Pipeline');
select test.check('tr_to_lost', test.as('authenticated', :'wr', format(:'q_stage', '失注', :'P3')), 'rows:1');
select test.check('tr_to_lost_state', test.opp_state(:'P3'), '失注/true/false/0/Omitted');
select test.check('tr_to_post_win', test.as('authenticated', :'wr', format(:'q_stage', '社内手続き', :'P3')), 'rows:1');
select test.check('tr_to_post_win_state', test.opp_state(:'P3'), '社内手続き/false/false/100/Pipeline');
-- 受注後の手続き中は、未完了のまま
select test.check('tr_post_win_is_open', test.pg(format(
  'select (not o.is_closed and s.is_post_win)::text from public.crm_opportunities o join public.crm_opportunity_stages s on s.space_id = o.space_id and s.api_name = o.stage_name where o.id = %L', :'P3')), 'true');
-- 同じ更新で確度を明示したら、その値を残す
select test.check('tr_explicit_probability', test.as('authenticated', :'wr', format(
  'update public.crm_opportunities set stage_name = %L, probability = 65 where id = %L', '再提案', :'P3')), 'rows:1');
select test.check('tr_explicit_probability_state', test.opp_state(:'P3'), '再提案/false/false/65/Pipeline');
-- 確度の手直しは、フェーズを変えない更新では動かない。同じフェーズを書き直しても動かない
select test.check('tr_manual_probability', test.as('authenticated', :'wr', format(
  'update public.crm_opportunities set probability = 77 where id = %L', :'P3')), 'rows:1');
select test.check('tr_other_column_keeps', test.as('authenticated', :'wr', format(
  'update public.crm_opportunities set name = %L where id = %L', '名前だけ変える', :'P3')), 'rows:1');
select test.check('tr_other_column_keeps_state', test.opp_state(:'P3'), '再提案/false/false/77/Pipeline');
select test.check('tr_same_stage_keeps', test.as('authenticated', :'wr', format(:'q_stage', '再提案', :'P3')), 'rows:1');
select test.check('tr_same_stage_keeps_state', test.opp_state(:'P3'), '再提案/false/false/77/Pipeline');
-- 前と同じ値を明示してフェーズを変えても、既定値で上書きしない（送ったかどうかで決める。値が同じかでは決めない）
select test.check('tr_explicit_same_probability', test.as('authenticated', :'wr', format(
  'update public.crm_opportunities set stage_name = %L, probability = 77 where id = %L', '見積提出', :'P3')), 'rows:1');
select test.check('tr_explicit_same_probability_state', test.opp_state(:'P3'), '見積提出/false/false/77/Pipeline');
select test.check('tr_explicit_same_forecast', test.as('authenticated', :'wr', format(
  'update public.crm_opportunities set stage_name = %L, forecast_category = %L where id = %L', '失注', 'Pipeline', :'P3')), 'rows:1');
select test.check('tr_explicit_same_forecast_state', test.opp_state(:'P3'), '失注/true/false/0/Pipeline');
-- 確度だけ明示したら、売上予測分類は既定値に追従する（列ごとに見る）
select test.check('tr_explicit_probability_only', test.as('authenticated', :'wr', format(
  'update public.crm_opportunities set stage_name = %L, probability = 0 where id = %L', '受注', :'P3')), 'rows:1');
select test.check('tr_explicit_probability_only_state', test.opp_state(:'P3'), '受注/true/true/0/Closed');
-- 同じトランザクションの次の更新に「明示した」印が残らない
do $$
begin
  update public.crm_opportunities set probability = 0 where id = 'd1000000-0000-0000-0000-000000000003';
  update public.crm_opportunities set stage_name = '見積提出' where id = 'd1000000-0000-0000-0000-000000000003';
end
$$;
select test.check('tr_explicit_mark_cleared', test.opp_state(:'P3'), '見積提出/false/false/50/Pipeline');
-- 1 文で複数行を更新しても、行ごとに正しく効く
select test.check('tr_explicit_multi_row', test.pg(format(
  'update public.crm_opportunities set stage_name = %L, probability = 50 where id in (%L, %L)', '再提案', :'P3', 'd1000000-0000-0000-0000-000000000203')), 'rows:2');
select test.check('tr_explicit_multi_row_state', test.opp_state(:'P3'), '再提案/false/false/50/Pipeline');
select test.check('tr_explicit_multi_row_state_2', test.opp_state('d1000000-0000-0000-0000-000000000203'), '再提案/false/false/50/Pipeline');
-- 後続の検査のために元の状態（再提案・77・Pipeline）へ戻す
select test.check('tr_explicit_restore', test.as('authenticated', :'wr', format(
  'update public.crm_opportunities set probability = 77 where id = %L', :'P3')), 'rows:1');
select test.check('tr_explicit_restore_state', test.opp_state(:'P3'), '再提案/false/false/77/Pipeline');
-- 派生列は画面（authenticated）から書けない
select test.check('tr_is_closed_denied', test.as('authenticated', :'wr', format(
  'update public.crm_opportunities set is_closed = true where id = %L', :'P3')), 'error:42501');
select test.check('tr_is_won_denied', test.as('authenticated', :'wr', format(
  'update public.crm_opportunities set is_won = true where id = %L', :'P3')), 'error:42501');
select test.check('tr_insert_is_closed_denied', test.as('authenticated', :'wr', format(
  'insert into public.crm_opportunities (space_id, org_id, name, is_closed) values (%L, %L, %L, true)', :'S1', :'O1', 'x')), 'error:42501');
-- サービスロール・管理者が派生列を直接書いても、フェーズと食い違ったままにならない
select test.check('tr_service_role_is_closed_repaired_write', test.as('service_role', null, format(
  'update public.crm_opportunities set is_closed = true, is_won = true where id = %L', :'P3')), 'rows:1');
select test.check('tr_service_role_is_closed_repaired', test.opp_state(:'P3'), '再提案/false/false/77/Pipeline');
select test.check('tr_service_role_insert_is_won', test.as('service_role', null, format(
  'insert into public.crm_opportunities (id, space_id, org_id, name, stage_name, close_date, is_won, is_closed) values (%L, %L, %L, %L, %L, %L, true, true)',
  'd1000000-0000-0000-0000-000000000204', :'S1', :'O1', '偽の受注', '調査', '2027-01-01')), 'rows:1');
select test.check('tr_service_role_insert_is_won_state', test.opp_state('d1000000-0000-0000-0000-000000000204'), '調査/false/false/20/Pipeline');
-- 知らないフェーズ・別の space のフェーズは 23503
select test.check('tr_unknown_stage', test.as('authenticated', :'wr', format(:'q_stage', '存在しない段', :'P3')), 'error:23503');
select test.check('tr_other_space_stage_setup', test.pg(format(
  'insert into public.crm_opportunity_stages (space_id, org_id, api_name, label, sort_order, default_probability) values (%L, %L, %L, %L, 20, 10)',
  :'S2', :'O1', 'S2だけの段', 'S2だけの段')), 'rows:1');
select test.check('tr_other_space_stage', test.as('authenticated', :'wr', format(:'q_stage', 'S2だけの段', :'P3')), 'error:23503');
select test.check('tr_other_space_stage_insert', test.pg(format(
  'insert into public.crm_opportunities (space_id, org_id, name, stage_name) values (%L, %L, %L, %L)', :'S1', :'O1', '別 space の段', 'S2だけの段')), 'error:23503');
-- フェーズの名前を変えると、商談が追従し、確度は変わらない
select test.check('rn_setup_stage', test.pg(format(
  'insert into public.crm_opportunity_stages (space_id, org_id, api_name, label, sort_order, default_probability) values (%L, %L, %L, %L, 30, 10)',
  :'S1', :'O1', '仮の段', '仮の段')), 'rows:1');
select test.check('rn_move', test.as('authenticated', :'wr', format(:'q_stage', '仮の段', :'P3')), 'rows:1');
select test.check('rn_move_state', test.opp_state(:'P3'), '仮の段/false/false/10/Pipeline');
select test.check('rn_manual_probability', test.as('authenticated', :'wr', format(
  'update public.crm_opportunities set probability = 44 where id = %L', :'P3')), 'rows:1');
select test.check('rn_rename', test.pg(format(
  'update public.crm_opportunity_stages set api_name = %L, label = %L where space_id = %L and api_name = %L', '改名した段', '改名した段', :'S1', '仮の段')), 'rows:1');
select test.check('rn_follows', test.opp_state(:'P3'), '改名した段/false/false/44/Pipeline');
select test.check('rn_back', test.as('authenticated', :'wr', format(:'q_stage', '見積提出', :'P3')), 'rows:1');
select test.check('rn_cleanup', test.pg(format(
  'delete from public.crm_opportunity_stages where space_id = %L and api_name = %L', :'S1', '改名した段')), 'rows:1');
-- 使っているフェーズは消せない
select test.check('rn_in_use_cannot_delete', test.pg(format(
  'delete from public.crm_opportunity_stages where space_id = %L and api_name = %L', :'S1', '受注')), 'error:23503');
-- フェーズが 1 つも無い space では、フェーズを渡さない商談は作れない
select test.check('def_no_stage_space', test.pg(format(
  'insert into public.crm_opportunities (space_id, org_id, name) values (%L, %L, %L)', :'S3', :'O2', 'フェーズ無し')), 'error:23502');

-- =============================================================================
-- 5) 表の決まり
-- =============================================================================
select test.check('chk_name_empty', test.pg(format(
  'insert into public.crm_opportunities (space_id, org_id, name) values (%L, %L, %L)', :'S1', :'O1', '')), 'error:23514');
select test.check('chk_name_null', test.pg(format(
  'insert into public.crm_opportunities (space_id, org_id) values (%L, %L)', :'S1', :'O1')), 'error:23502');
select test.check('chk_name_too_long', test.pg(format(
  'insert into public.crm_opportunities (space_id, org_id, name) values (%L, %L, %L)', :'S1', :'O1', repeat('あ', 121))), 'error:23514');
select test.check('chk_name_max_ok', test.pg(format(
  'insert into public.crm_opportunities (id, space_id, org_id, name) values (%L, %L, %L, %L)', 'd1000000-0000-0000-0000-000000000301', :'S1', :'O1', repeat('あ', 120))), 'rows:1');
select test.check('chk_probability_over', test.pg(format(
  'update public.crm_opportunities set probability = 101 where id = %L', :'P1')), 'error:23514');
select test.check('chk_probability_negative', test.pg(format(
  'update public.crm_opportunities set probability = -1 where id = %L', :'P1')), 'error:23514');
select test.check('chk_amount_decimal', test.as('authenticated', :'wr', format(
  'update public.crm_opportunities set amount = 3000000.50 where id = %L', :'P1')), 'rows:1');
select test.check('chk_amount_value', test.pg(format('select amount::text from public.crm_opportunities where id = %L', :'P1')), '3000000.50');
select test.check('chk_amount_null_ok', test.as('authenticated', :'wr', format(
  'update public.crm_opportunities set amount = null where id = %L', :'P1')), 'rows:1');
select test.check('chk_description_too_long', test.pg(format(
  'update public.crm_opportunities set description = %L where id = %L', repeat('あ', 32001), :'P1')), 'error:23514');
select test.check('uq_sf_id_first', test.pg(format('update public.crm_opportunities set sf_id = %L where id = %L', '006000000000001', :'P1')), 'rows:1');
select test.check('uq_sf_id_same_space', test.pg(format('update public.crm_opportunities set sf_id = %L where id = %L', '006000000000001', :'P2')), 'error:23505');
select test.check('touch_update_by_wr', test.as('authenticated', :'wr', format(
  'update public.crm_opportunities set description = %L where id = %L', 'メモ', :'P1')), 'rows:1');
select test.check('touch_updated_by_is_wr', test.pg(format('select updated_by::text from public.crm_opportunities where id = %L', :'P1')), :'wr');
select test.check('touch_space_id_authenticated', test.as('authenticated', :'wr', format(
  'update public.crm_opportunities set space_id = %L where id = %L', :'S2', :'P1')), 'error:42501');
select test.check('touch_org_id_postgres', test.pg(format(
  'update public.crm_opportunities set org_id = %L where id = %L', :'O2', :'P1')), 'error:42501');
select test.check('col_insert_created_by_denied', test.as('authenticated', :'wr', format(
  'insert into public.crm_opportunities (space_id, org_id, name, created_by) values (%L, %L, %L, %L)', :'S1', :'O1', 'x', :'own')), 'error:42501');
select test.check('col_update_updated_by_denied', test.as('authenticated', :'wr', format(
  'update public.crm_opportunities set updated_by = %L where id = %L', :'own', :'P1')), 'error:42501');
select test.check('col_update_id_denied', test.as('authenticated', :'wr', format(
  'update public.crm_opportunities set id = gen_random_uuid() where id = %L', :'P1')), 'error:42501');
select test.check('col_insert_custom_fields', test.as('authenticated', :'wr', format(
  'insert into public.crm_opportunities (space_id, org_id, name, custom_fields) values (%L, %L, %L, %L)', :'S1', :'O1', 'カスタム', '{"Foo__c": 1}')), 'rows:1');
select test.check('change_log_written', test.pg(format(
  'select count(*) > 0 from public.change_log where table_name = %L and row_pk ->> %L = %L', 'crm_opportunities', 'id', :'P1')), 'true');
select test.check('service_role_insert', test.as('service_role', null, format(
  'insert into public.crm_opportunities (space_id, org_id, account_id, name) values (%L, %L, %L, %L)', :'S1', :'O1', :'A1', 'サービス')), 'rows:1');

-- =============================================================================
-- 6) 取引先との結び（組み合わせ外部キー）と、商談のある取引先は消せない
-- =============================================================================
select test.check('fk_other_space_insert', test.pg(format(
  'insert into public.crm_opportunities (space_id, org_id, account_id, name) values (%L, %L, %L, %L)', :'S1', :'O1', :'A3', '別 space')), 'error:23503');
select test.check('fk_other_space_insert_by_wr', test.as('authenticated', :'wr', format(
  'insert into public.crm_opportunities (space_id, org_id, account_id, name) values (%L, %L, %L, %L)', :'S1', :'O1', :'A3', '別 space')), 'error:23503');
select test.check('fk_other_org_insert', test.pg(format(
  'insert into public.crm_opportunities (space_id, org_id, account_id, name) values (%L, %L, %L, %L)', :'S1', :'O1', :'A4', '別組織')), 'error:23503');
select test.check('fk_other_space_update', test.as('authenticated', :'wr', format(
  'update public.crm_opportunities set account_id = %L where id = %L', :'A3', :'P1')), 'error:23503');
select test.check('fk_same_space_update', test.as('authenticated', :'wr', format(
  'update public.crm_opportunities set account_id = %L where id = %L', :'A2', :'P1')), 'rows:1');
select test.check('fk_account_null_ok', test.as('authenticated', :'wr', format(
  'insert into public.crm_opportunities (space_id, org_id, name) values (%L, %L, %L)', :'S1', :'O1', '取引先なし')), 'rows:1');
select test.check('fk_account_missing', test.pg(format(
  'insert into public.crm_opportunities (space_id, org_id, account_id, name) values (%L, %L, gen_random_uuid(), %L)', :'S1', :'O1', '存在しない')), 'error:23503');

-- 商談のある取引先は消せない（postgres でも・付けられる人でも 23503）
select test.check('del_account_with_opp_setup', test.pg(format(
  'insert into public.crm_accounts (id, space_id, org_id, name) values (%L,%L,%L,%L)',
  'e1000000-0000-0000-0000-000000000301', :'S1', :'O1', '商談のある取引先')), 'rows:1');
select test.check('del_account_with_opp_setup_opp', test.pg(format(
  'insert into public.crm_opportunities (id, space_id, org_id, account_id, name) values (%L,%L,%L,%L,%L)',
  'd1000000-0000-0000-0000-000000000401', :'S1', :'O1', 'e1000000-0000-0000-0000-000000000301', '消せない理由')), 'rows:1');
select test.check('del_account_with_opp_postgres', test.pg(format(
  'delete from public.crm_accounts where id = %L', 'e1000000-0000-0000-0000-000000000301')), 'error:23503');
select test.check('del_account_with_opp_sadm', test.as('authenticated', :'sadm', format(
  'delete from public.crm_accounts where id = %L', 'e1000000-0000-0000-0000-000000000301')), 'error:23503');
select test.check('del_account_still_there', test.pg(format(
  'select count(*) from public.crm_accounts where id = %L', 'e1000000-0000-0000-0000-000000000301')), '1');
-- 責任者は一緒に消えるが、商談がある間は取引先ごと消えない（責任者も残る）
select test.check('del_account_contact_stays', test.pg(format(
  'insert into public.crm_contacts (id, space_id, org_id, account_id, last_name) values (%L,%L,%L,%L,%L)',
  'f1000000-0000-0000-0000-000000000301', :'S1', :'O1', 'e1000000-0000-0000-0000-000000000301', '残る責任者')), 'rows:1');
select test.check('del_account_with_opp_contact_blocked', test.pg(format(
  'delete from public.crm_accounts where id = %L', 'e1000000-0000-0000-0000-000000000301')), 'error:23503');
select test.check('del_account_contact_still', test.pg(
  'select count(*) from public.crm_contacts where id = ''f1000000-0000-0000-0000-000000000301'''), '1');
-- 商談を消す（または別の取引先へ付け替える）と、取引先は消せる
select test.check('del_account_after_opp_gone', test.as('authenticated', :'sadm', format(
  'delete from public.crm_opportunities where id = %L', 'd1000000-0000-0000-0000-000000000401')), 'rows:1');
select test.check('del_account_now_ok', test.as('authenticated', :'sadm', format(
  'delete from public.crm_accounts where id = %L', 'e1000000-0000-0000-0000-000000000301')), 'rows:1');
select test.check('del_account_contact_cascaded', test.pg(
  'select count(*) from public.crm_contacts where id = ''f1000000-0000-0000-0000-000000000301'''), '0');
-- 取引先を空にした商談は、取引先を消すのを阻まない
select test.check('del_account_setup2', test.pg(format(
  'insert into public.crm_accounts (id, space_id, org_id, name) values (%L,%L,%L,%L)',
  'e1000000-0000-0000-0000-000000000302', :'S1', :'O1', '付け替える取引先')), 'rows:1');
select test.check('del_account_setup2_opp', test.pg(format(
  'insert into public.crm_opportunities (id, space_id, org_id, account_id, name) values (%L,%L,%L,%L,%L)',
  'd1000000-0000-0000-0000-000000000402', :'S1', :'O1', 'e1000000-0000-0000-0000-000000000302', '付け替える商談')), 'rows:1');
select test.check('del_account_detach_opp', test.as('authenticated', :'wr', format(
  'update public.crm_opportunities set account_id = null where id = %L', 'd1000000-0000-0000-0000-000000000402')), 'rows:1');
select test.check('del_account_after_detach', test.as('authenticated', :'sadm', format(
  'delete from public.crm_accounts where id = %L', 'e1000000-0000-0000-0000-000000000302')), 'rows:1');

-- =============================================================================
-- 7) チェックの行が残ったまま役割が変わると、即 0 行
-- =============================================================================
select test.check('rc_setup', test.pg(format(
  'insert into public.crm_space_access (space_id, org_id, user_id, can_write) values (%L,%L,%L,true),(%L,%L,%L,true)',
  :'S1', :'O1', :'rc1', :'S1', :'O1', :'rc3')), 'rows:2');
\set q_p1 'select count(*) from public.crm_opportunities where id = ''d1000000-0000-0000-0000-000000000001'''
\set q_stage_rc 'select count(*) from public.crm_opportunity_stages where space_id = ''b1000000-0000-0000-0000-000000000001'''
select test.check('rc1_reads_before', test.as('authenticated', :'rc1', :'q_p1'), '1');
select test.check('rc3_reads_before', test.as('authenticated', :'rc3', :'q_p1'), '1');
select test.check('rc1_stages_before', (test.as('authenticated', :'rc1', :'q_stage_rc') > '0')::text, 'true');
update public.org_memberships set role = 'client' where org_id = :'O1' and user_id = :'rc1';
set session_replication_role = replica;
update public.space_memberships set role = 'vendor' where space_id = :'S1' and user_id = :'rc3';
set session_replication_role = origin;
select test.check('rc1_org_client_reads_zero', test.as('authenticated', :'rc1', :'q_p1'), '0');
select test.check('rc1_org_client_cannot_write', test.as('authenticated', :'rc1', test.q_ins(31)), 'error:42501');
select test.check('rc1_org_client_stages_zero', test.as('authenticated', :'rc1', :'q_stage_rc'), '0');
select test.check('rc3_space_vendor_reads_zero', test.as('authenticated', :'rc3', :'q_p1'), '0');
select test.check('rc3_space_vendor_cannot_update', test.as('authenticated', :'rc3', :'q_upd'), 'rows:0');
select test.check('rc3_space_vendor_stages_zero', test.as('authenticated', :'rc3', :'q_stage_rc'), '0');

-- =============================================================================
-- 8) space・組織の削除が商談・フェーズに阻まれない
-- =============================================================================
select test.check('del_space_setup', test.pg(format($q$
  insert into public.organizations (id, name) values (%1$L, '消す組織');
  insert into public.spaces (id, org_id, type, name) values (%2$L, %1$L, 'project', '消す営業');
  select public.crm_seed_opportunity_stages(%2$L, %1$L);
  insert into public.crm_accounts (id, space_id, org_id, name) values ('e1000000-0000-0000-0000-000000000401', %2$L, %1$L, '親');
  insert into public.crm_opportunities (space_id, org_id, account_id, name) values
    (%2$L, %1$L, 'e1000000-0000-0000-0000-000000000401', '商談1'), (%2$L, %1$L, null, '商談2')
  $q$, 'a1000000-0000-0000-0000-000000000009', 'b1000000-0000-0000-0000-000000000009')), 'rows:2');
select test.check('del_space_has_stages', test.pg(format(
  'select count(*) from public.crm_opportunity_stages where space_id = %L', 'b1000000-0000-0000-0000-000000000009')), '10');
select test.check('del_space_ok', test.pg(format('delete from public.spaces where id = %L', 'b1000000-0000-0000-0000-000000000009')), 'rows:1');
select test.check('del_space_opps_gone', test.pg(format(
  'select count(*) from public.crm_opportunities where space_id = %L', 'b1000000-0000-0000-0000-000000000009')), '0');
select test.check('del_space_stages_gone', test.pg(format(
  'select count(*) from public.crm_opportunity_stages where space_id = %L', 'b1000000-0000-0000-0000-000000000009')), '0');
select test.check('del_space_accounts_gone', test.pg(format(
  'select count(*) from public.crm_accounts where space_id = %L', 'b1000000-0000-0000-0000-000000000009')), '0');
select test.check('del_org_ok', test.pg(format('delete from public.organizations where id = %L', 'a1000000-0000-0000-0000-000000000009')), 'rows:1');

-- =============================================================================
-- 9) フェーズ表の制約
-- =============================================================================
\set q_stage_ins 'insert into public.crm_opportunity_stages (space_id, org_id, api_name, label, sort_order, default_probability, is_closed, is_won, is_post_win, is_default) values (''b1000000-0000-0000-0000-000000000001'', ''a1000000-0000-0000-0000-000000000001'', %L, %L, 50, %s, %s, %s, %s, %s)'
select test.check('stc_dup_api_name', test.pg(format(:'q_stage_ins', '調査', '調査', 10, 'false', 'false', 'false', 'false')), 'error:23505');
select test.check('stc_second_default', test.pg(format(:'q_stage_ins', '二つ目の既定', '二つ目の既定', 10, 'false', 'false', 'false', 'true')), 'error:23505');
select test.check('stc_won_needs_closed', test.pg(format(:'q_stage_ins', '受注なのに未完了', '受注なのに未完了', 10, 'false', 'true', 'false', 'false')), 'error:23514');
select test.check('stc_post_win_open', test.pg(format(:'q_stage_ins', '手続きなのに完了', '手続きなのに完了', 10, 'true', 'false', 'true', 'false')), 'error:23514');
select test.check('stc_probability_over', test.pg(format(:'q_stage_ins', '確度が大きい', '確度が大きい', 101, 'false', 'false', 'false', 'false')), 'error:23514');
select test.check('stc_probability_negative', test.pg(format(:'q_stage_ins', '確度が負', '確度が負', -1, 'false', 'false', 'false', 'false')), 'error:23514');
select test.check('stc_valid_row', test.pg(format(:'q_stage_ins', '正しい行', '正しい行', 10, 'false', 'false', 'false', 'false')), 'rows:1');
select test.check('stc_valid_row_cleanup', test.pg(format(
  'delete from public.crm_opportunity_stages where space_id = %L and api_name = %L', :'S1', '正しい行')), 'rows:1');
select test.check('stc_cross_org_space', test.pg(format(
  'insert into public.crm_opportunity_stages (space_id, org_id, api_name, label, sort_order, default_probability) values (%L, %L, %L, %L, 60, 10)', :'S1', :'O2', 'x', 'x')), 'error:23503');
select test.check('stc_move_space', test.pg(format(
  'update public.crm_opportunity_stages set space_id = %L where space_id = %L and api_name = %L', :'S3', :'S1', '調査')), 'error:42501');
select test.check('stc_touch_updated_by', test.pg(format(
  'select (updated_at is not null)::text from public.crm_opportunity_stages where space_id = %L and api_name = %L', :'S1', '調査')), 'true');
select test.check('stc_change_log', test.pg(format(
  'select count(*) > 0 from public.change_log where table_name = %L', 'crm_opportunity_stages')), 'true');
select test.check('stc_one_default_per_space', test.pg(format(
  'select count(*) from public.crm_opportunity_stages where space_id = %L and is_default', :'S1')), '1');

-- =============================================================================
-- 10) すでに有効な space への後追い投入（migration の再適用）
--   PR3 より前に CRM を有効にした space（チェックの行はあるがフェーズが無い）に、migration がフェーズを入れる。
--   migration を本物のまま 1 回流し直して確かめる（冪等であることの確認も兼ねる）。
-- =============================================================================
select test.check('bf_setup_space', test.pg(format(
  'insert into public.spaces (id, org_id, type, name) values (%L, %L, ''project'', %L)', :'S5', :'O1', '移行前から有効な営業')), 'rows:1');
select test.check('bf_setup_access', test.pg(format(
  'insert into public.crm_space_access (space_id, org_id, user_id, can_write) values (%L, %L, %L, true)', :'S5', :'O1', :'sadm')), 'rows:1');
select test.check('bf_before', test.pg(format('select count(*) from public.crm_opportunity_stages where space_id = %L', :'S5')), '0');
select test.check('bf_hand_edit_s1', test.pg(format(
  'update public.crm_opportunity_stages set default_probability = 33 where space_id = %L and api_name = %L', :'S1', '調査')), 'rows:1');
\i :target_migration
-- 本体を差し替えた後続の migration（20261205033000_crm_opp_explicit_probability.sql）も流し直す
\i :fix_migration
-- さらに後続の PR13（選択肢の設定）も流し直す（商談のトリガー関数の最終の定義に戻す）
\i :picklist_migration
select test.check('bf_after', test.pg(format('select count(*) from public.crm_opportunity_stages where space_id = %L', :'S5')), '10');
select test.check('bf_after_default', test.pg(format(
  'select api_name from public.crm_opportunity_stages where space_id = %L and is_default', :'S5')), '見積提出');
select test.check('bf_s1_not_overwritten', test.pg(format(
  'select default_probability::text from public.crm_opportunity_stages where space_id = %L and api_name = %L', :'S1', '調査')), '33');
select test.check('bf_s1_count', test.pg(format('select count(*) from public.crm_opportunity_stages where space_id = %L', :'S1')), '10');
select test.check('bf_s3_untouched', test.pg(format('select count(*) from public.crm_opportunity_stages where space_id = %L', :'S3')), '0');
select test.check('bf_s1_hand_edit_back', test.pg(format(
  'update public.crm_opportunity_stages set default_probability = 20 where space_id = %L and api_name = %L', :'S1', '調査')), 'rows:1');

-- =============================================================================
-- 11) 関数・表・列の権限とカタログの検査
-- =============================================================================
select test.check('fp_seed_authenticated', test.fn_priv('authenticated', 'public.crm_seed_opportunity_stages(uuid,uuid)'), 'false');
select test.check('fp_seed_service_role',  test.fn_priv('service_role', 'public.crm_seed_opportunity_stages(uuid,uuid)'), 'false');
select test.check('fp_seed_anon',          test.fn_priv('anon', 'public.crm_seed_opportunity_stages(uuid,uuid)'), 'false');
select test.check('fp_seed_public',        test.fn_public('public.crm_seed_opportunity_stages(uuid,uuid)'), 'false');
select test.check('fp_seed_call_denied', test.as('authenticated', :'sadm',
  'select public.crm_seed_opportunity_stages(''b1000000-0000-0000-0000-000000000001'', ''a1000000-0000-0000-0000-000000000001'')::text'), 'error:42501');
select test.check('fp_sync_authenticated', test.fn_priv('authenticated', 'public.crm_opportunities_sync_stage()'), 'false');
select test.check('fp_sync_service_role',  test.fn_priv('service_role', 'public.crm_opportunities_sync_stage()'), 'false');
select test.check('fp_sync_anon',          test.fn_priv('anon', 'public.crm_opportunities_sync_stage()'), 'false');
select test.check('fp_sync_public',        test.fn_public('public.crm_opportunities_sync_stage()'), 'false');
select test.check('fp_mark_authenticated', test.fn_priv('authenticated', 'public.crm_opportunities_mark_explicit()'), 'false');
select test.check('fp_mark_service_role',  test.fn_priv('service_role', 'public.crm_opportunities_mark_explicit()'), 'false');
select test.check('fp_mark_anon',          test.fn_priv('anon', 'public.crm_opportunities_mark_explicit()'), 'false');
select test.check('fp_mark_public',        test.fn_public('public.crm_opportunities_mark_explicit()'), 'false');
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
select test.check('fp_trigger_fn_definer', (select format('definer=%s lang=%s config=%s', p.prosecdef, l.lanname, array_to_string(p.proconfig, ';'))
  from pg_proc p join pg_language l on l.oid = p.prolang
  where p.oid = to_regprocedure('public.crm_opportunities_sync_stage()')), 'definer=t lang=plpgsql config=search_path=pg_catalog, pg_temp');
select test.check('fp_seed_definer', (select format('definer=%s lang=%s config=%s', p.prosecdef, l.lanname, array_to_string(p.proconfig, ';'))
  from pg_proc p join pg_language l on l.oid = p.prolang
  where p.oid = to_regprocedure('public.crm_seed_opportunity_stages(uuid,uuid)')), 'definer=t lang=plpgsql config=search_path=public');

select test.check('tp_select',  test.tbl_priv('authenticated', 'public.crm_opportunities', 'select'), 'true');
select test.check('tp_delete',  test.tbl_priv('authenticated', 'public.crm_opportunities', 'delete'), 'true');
select test.check('tp_insert_table_level', test.tbl_priv('authenticated', 'public.crm_opportunities', 'insert'), 'false');
select test.check('tp_update_table_level', test.tbl_priv('authenticated', 'public.crm_opportunities', 'update'), 'false');
select test.check('tp_insert_name',         test.col_priv('authenticated', 'public.crm_opportunities', 'name', 'insert'), 'true');
select test.check('tp_insert_id',           test.col_priv('authenticated', 'public.crm_opportunities', 'id', 'insert'), 'true');
select test.check('tp_insert_stage_name',   test.col_priv('authenticated', 'public.crm_opportunities', 'stage_name', 'insert'), 'true');
select test.check('tp_insert_close_date',   test.col_priv('authenticated', 'public.crm_opportunities', 'close_date', 'insert'), 'true');
select test.check('tp_insert_probability',  test.col_priv('authenticated', 'public.crm_opportunities', 'probability', 'insert'), 'true');
select test.check('tp_insert_amount',       test.col_priv('authenticated', 'public.crm_opportunities', 'amount', 'insert'), 'true');
select test.check('tp_insert_is_closed',    test.col_priv('authenticated', 'public.crm_opportunities', 'is_closed', 'insert'), 'false');
select test.check('tp_insert_is_won',       test.col_priv('authenticated', 'public.crm_opportunities', 'is_won', 'insert'), 'false');
select test.check('tp_insert_created_by',   test.col_priv('authenticated', 'public.crm_opportunities', 'created_by', 'insert'), 'false');
select test.check('tp_insert_updated_at',   test.col_priv('authenticated', 'public.crm_opportunities', 'updated_at', 'insert'), 'false');
select test.check('tp_update_name',         test.col_priv('authenticated', 'public.crm_opportunities', 'name', 'update'), 'true');
select test.check('tp_update_stage_name',   test.col_priv('authenticated', 'public.crm_opportunities', 'stage_name', 'update'), 'true');
select test.check('tp_update_account_id',   test.col_priv('authenticated', 'public.crm_opportunities', 'account_id', 'update'), 'true');
select test.check('tp_update_owner_id',     test.col_priv('authenticated', 'public.crm_opportunities', 'owner_id', 'update'), 'true');
select test.check('tp_update_is_closed',    test.col_priv('authenticated', 'public.crm_opportunities', 'is_closed', 'update'), 'false');
select test.check('tp_update_is_won',       test.col_priv('authenticated', 'public.crm_opportunities', 'is_won', 'update'), 'false');
select test.check('tp_update_id',           test.col_priv('authenticated', 'public.crm_opportunities', 'id', 'update'), 'false');
select test.check('tp_update_space_id',     test.col_priv('authenticated', 'public.crm_opportunities', 'space_id', 'update'), 'false');
select test.check('tp_update_org_id',       test.col_priv('authenticated', 'public.crm_opportunities', 'org_id', 'update'), 'false');
select test.check('tp_update_created_at',   test.col_priv('authenticated', 'public.crm_opportunities', 'created_at', 'update'), 'false');
select test.check('tp_update_updated_by',   test.col_priv('authenticated', 'public.crm_opportunities', 'updated_by', 'update'), 'false');
select test.check('tp_anon_none', (select coalesce(has_any_column_privilege('anon', to_regclass('public.crm_opportunities'), 'select,insert,update')::text, 'missing')), 'false');
select test.check('tp_service_role_writes', test.tbl_priv('service_role', 'public.crm_opportunities', 'insert'), 'true');
select test.check('tp_stage_select',  test.tbl_priv('authenticated', 'public.crm_opportunity_stages', 'select'), 'true');
select test.check('tp_stage_insert',  test.tbl_priv('authenticated', 'public.crm_opportunity_stages', 'insert'), 'false');
select test.check('tp_stage_update',  test.tbl_priv('authenticated', 'public.crm_opportunity_stages', 'update'), 'false');
select test.check('tp_stage_delete',  test.tbl_priv('authenticated', 'public.crm_opportunity_stages', 'delete'), 'false');
select test.check('tp_stage_any_column_write', (select coalesce(has_any_column_privilege('authenticated', to_regclass('public.crm_opportunity_stages'), 'insert,update')::text, 'missing')), 'false');
select test.check('tp_stage_anon_none', (select coalesce(has_any_column_privilege('anon', to_regclass('public.crm_opportunity_stages'), 'select,insert,update')::text, 'missing')), 'false');
select test.check('tp_stage_service_role_writes', test.tbl_priv('service_role', 'public.crm_opportunity_stages', 'insert'), 'true');

select test.check('cat_crm_tables', (
  select coalesce(string_agg(relname, ',' order by relname), '') from pg_class
   where relnamespace = 'public'::regnamespace and relkind in ('r', 'p') and relname like 'crm\_%'),
  'crm_account_projects,crm_accounts,crm_activities,crm_contacts,crm_custom_field_defs,crm_lead_statuses,crm_leads,crm_opportunities,crm_opportunity_contact_roles,crm_opportunity_stages,crm_saved_views,crm_sf_apply_ctx,crm_sf_connections,crm_sf_links,crm_sf_sync_runs,crm_sf_sync_settings,crm_sf_user_map,crm_space_access,crm_task_statuses');
select test.check('cat_opp_policies', (select coalesce(string_agg(policyname || '/' || permissive, ',' order by policyname), '')
  from pg_policies where tablename = 'crm_opportunities'),
  'crm_opportunities_delete/PERMISSIVE,crm_opportunities_insert/PERMISSIVE,crm_opportunities_select/PERMISSIVE,crm_opportunities_update/PERMISSIVE,mfa_required_when_enrolled/RESTRICTIVE');
select test.check('cat_stage_policies', (select coalesce(string_agg(policyname || '/' || permissive, ',' order by policyname), '')
  from pg_policies where tablename = 'crm_opportunity_stages'),
  'crm_opportunity_stages_delete/PERMISSIVE,crm_opportunity_stages_insert/PERMISSIVE,crm_opportunity_stages_select/PERMISSIVE,crm_opportunity_stages_update/PERMISSIVE,mfa_required_when_enrolled/RESTRICTIVE');
select test.check('cat_opp_no_violations', test.table_violations('crm_opportunities'), '');
select test.check('cat_stage_no_violations', test.table_violations('crm_opportunity_stages'), '');
select test.check('cat_assert_fn_ok', test.pg('select public.crm_assert_catalog()::text'), '');
-- 商談の削除のポリシーは「付けられる人」を含む（責任者と違う）。フェーズ表の削除も同じ
select test.check('cat_opp_delete_policy_manage', (select (pg_get_expr(polqual, polrelid) like '%app_can_write_crm%'
    and pg_get_expr(polqual, polrelid) like '%app_can_manage_crm%')::text
  from pg_policy where polrelid = to_regclass('public.crm_opportunities') and polname = 'crm_opportunities_delete'), 'true');
select test.check('cat_stage_delete_policy_manage', (select (pg_get_expr(polqual, polrelid) like '%app_can_manage_crm%')::text
  from pg_policy where polrelid = to_regclass('public.crm_opportunity_stages') and polname = 'crm_opportunity_stages_delete'), 'true');
-- トリガー: 商談は crm_touch・change_log・取引先の追従・フェーズの同期と、確度・売上予測分類を明示した印の 2 つ
select test.check('cat_opp_triggers', (select coalesce(string_agg(tgname, ',' order by tgname), '') from pg_trigger
  where tgrelid = to_regclass('public.crm_opportunities') and not tgisinternal),
  'change_log_capture,crm_activities_follow_account,crm_custom_fields_guard,crm_opportunities_explicit_forecast,crm_opportunities_explicit_probability,crm_opportunities_sync_stage,crm_touch,crm_untouch_on_rename');
-- 外部キー: 取引先は on delete なし（no action）・フェーズは on update cascade
select test.check('cat_account_fk_no_action', (select confdeltype::text from pg_constraint
  where conrelid = to_regclass('public.crm_opportunities') and conname = 'crm_opportunities_account_fkey'), 'a');
select test.check('cat_stage_fk_update_cascade', (select confupdtype::text from pg_constraint
  where conrelid = to_regclass('public.crm_opportunities') and conname = 'crm_opportunities_stage_fkey'), 'c');

-- =============================================================================
-- 集計
-- =============================================================================
\echo CRM OPPORTUNITIES CHECKS DONE
