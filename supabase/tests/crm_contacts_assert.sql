-- =============================================================================
-- CRM PR2（*_crm_contacts.sql）の挙動検証
-- 前提: run_crm_contacts.sh が migrations（RED=1 のときは本 migration を除く）と
--   crm_access_accounts_seed.sql（PR1 と同じ人物・組織・space）を流し終えている。
-- 出力: PASS[label] / FAIL[label]（ハーネスが数える）。
--   本 migration が無いときに途中で止まらないよう、責任者の表に触る文はすべて test.as / test.pg を通す
--   （失敗は 'error:<SQLSTATE>' の文字列で返る）。
--
-- 節:
--   1) 準備（チェックの行・取引先・責任者）
--   2) 役割 × 操作の表（9 者 × select / insert / update / delete）。責任者の削除は編集のチェックの人でよい
--   3) 別の space・別の組織の取引先に責任者を付けると 23503
--   4) 役割が変わったら即 0 行
--   5) 表の決まり（生成列・必須・一意・列の grant・touch・change_log）
--   6) 取引先・space・組織の削除が責任者に阻まれない（取引先を消すと責任者も消える）
--   7) 表と列の権限・カタログの検査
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
\set A1 'e1000000-0000-0000-0000-000000000001'
\set A2 'e1000000-0000-0000-0000-000000000002'
\set A3 'e1000000-0000-0000-0000-000000000003'
\set A4 'e1000000-0000-0000-0000-000000000004'
\set C1 'f1000000-0000-0000-0000-000000000001'
\set C2 'f1000000-0000-0000-0000-000000000002'
\set C3 'f1000000-0000-0000-0000-000000000003'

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

-- crm_contacts だけを見るカタログの検査（PR1 の assert と同じ観点。migration の crm_assert_catalog とは別に独立に書く）
create or replace function test.contacts_violations() returns text language sql as $$
  with t as (
    select c.oid, c.relname, c.relrowsecurity, c.relacl from pg_class c
     where c.relnamespace = 'public'::regnamespace and c.relname = 'crm_contacts'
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
--   取引先: A1・A2（S1）/ A3（S2）/ A4（O2 の S3）。責任者: C1（A1）・C2（A2）
-- =============================================================================
select test.check('setup_access_rows', test.pg(format(
  'insert into public.crm_space_access (space_id, org_id, user_id, can_write) values (%L,%L,%L,true),(%L,%L,%L,false),(%L,%L,%L,true),(%L,%L,%L,true)',
  :'S1', :'O1', :'wr', :'S1', :'O1', :'ro', :'S1', :'O1', :'mfa', :'S1', :'O1', :'sed')), 'rows:4');
select test.check('setup_accounts', test.pg(format(
  'insert into public.crm_accounts (id, space_id, org_id, name) values (%L,%L,%L,%L),(%L,%L,%L,%L),(%L,%L,%L,%L),(%L,%L,%L,%L)',
  :'A1', :'S1', :'O1', '取引先1', :'A2', :'S1', :'O1', '取引先2', :'A3', :'S2', :'O1', '別 space の取引先',
  :'A4', :'S3', :'O2', '他社の取引先')), 'rows:4');
select test.check('setup_contacts', test.pg(format(
  'insert into public.crm_contacts (id, space_id, org_id, account_id, last_name, first_name) values (%L,%L,%L,%L,%L,%L),(%L,%L,%L,%L,%L,%L)',
  :'C1', :'S1', :'O1', :'A1', '田中', '太郎', :'C2', :'S1', :'O1', :'A2', '佐藤', '花子')), 'rows:2');

-- =============================================================================
-- 2) 役割 × 操作の表（crm_contacts）。通るのは wr・ro だけ（ro は select だけ）。
--   責任者の削除は編集のチェックの人でよい（取引先と違って「付けられる人」は要らない）→ wr は 1 行消せる、ro は 0 行
--   select は見える行の数（wr・ro は S1 の 2 行だけ）
-- =============================================================================
\set q_sel 'select count(*) from public.crm_contacts'
\set q_upd 'update public.crm_contacts set title = ''部長'' where id = ''f1000000-0000-0000-0000-000000000001'''

create or replace function test.q_ins(p_n int) returns text language sql as $$
  select format('insert into public.crm_contacts (id, space_id, org_id, account_id, last_name) values (%L, %L, %L, %L, %L)',
                'f1000000-0000-0000-0000-0000000001' || lpad(p_n::text, 2, '0'),
                'b1000000-0000-0000-0000-000000000001', 'a1000000-0000-0000-0000-000000000001',
                'e1000000-0000-0000-0000-000000000001', '表の行' || p_n)
$$;
create or replace function test.q_del(p_id text) returns text language sql as $$
  select format('delete from public.crm_contacts where id = %L', p_id)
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

-- 削除: 編集のチェックがあれば消せる。見るだけ・チェックの無い人・相手先・別組織・anon・mfa 未確認は消せない
select test.check('m_ro_delete',   test.as('authenticated', :'ro', test.q_del(:'C2')), 'rows:0');
select test.check('m_mem_delete',  test.as('authenticated', :'mem', test.q_del(:'C2')), 'rows:0');
select test.check('m_own_delete',  test.as('authenticated', :'own', test.q_del(:'C2')), 'rows:0');
select test.check('m_cl_delete',   test.as('authenticated', :'cl', test.q_del(:'C2')), 'rows:0');
select test.check('m_vd_delete',   test.as('authenticated', :'vd', test.q_del(:'C2')), 'rows:0');
select test.check('m_o2_delete',   test.as('authenticated', :'o2', test.q_del(:'C2')), 'rows:0');
select test.check('m_anon_delete', test.as('anon', null, test.q_del(:'C2')), 'error:42501');
select test.check('m_mfa_delete',  test.as('authenticated', :'mfa', test.q_del(:'C2')), 'rows:0');
select test.check('m_c2_still_there', test.pg(format('select count(*) from public.crm_contacts where id = %L', :'C2')), '1');
-- 編集のチェックの人は、付けられる人でなくても消せる（wr は組織 member・space viewer）
select test.check('m_wr_delete',   test.as('authenticated', :'wr', test.q_del('f1000000-0000-0000-0000-000000000101')), 'rows:1');
select test.check('m_wr_deleted',  test.pg(format('select count(*) from public.crm_contacts where id = %L', 'f1000000-0000-0000-0000-000000000101')), '0');

-- ポリシーが互いを読み合わない（チェックの表と責任者の表を一緒に読んでも 42P17 にならない）
select test.check('no_policy_recursion', test.as('authenticated', :'wr',
  'select (count(*) > 0)::text from public.crm_contacts c join public.crm_space_access s on s.space_id = c.space_id'), 'true');

-- =============================================================================
-- 3) 別の space・別の組織の取引先に責任者を付けると 23503（組み合わせ外部キー (account_id, space_id)）
-- =============================================================================
select test.check('fk_other_space_insert', test.pg(format(
  'insert into public.crm_contacts (space_id, org_id, account_id, last_name) values (%L, %L, %L, %L)', :'S1', :'O1', :'A3', '別 space')), 'error:23503');
select test.check('fk_other_space_insert_by_wr', test.as('authenticated', :'wr', format(
  'insert into public.crm_contacts (space_id, org_id, account_id, last_name) values (%L, %L, %L, %L)', :'S1', :'O1', :'A3', '別 space')), 'error:23503');
select test.check('fk_other_org_insert', test.pg(format(
  'insert into public.crm_contacts (space_id, org_id, account_id, last_name) values (%L, %L, %L, %L)', :'S1', :'O1', :'A4', '別組織')), 'error:23503');
select test.check('fk_other_space_update', test.as('authenticated', :'wr', format(
  'update public.crm_contacts set account_id = %L where id = %L', :'A3', :'C1')), 'error:23503');
select test.check('fk_same_space_update', test.as('authenticated', :'wr', format(
  'update public.crm_contacts set account_id = %L where id = %L', :'A2', :'C1')), 'rows:1');
select test.check('fk_account_null_ok', test.as('authenticated', :'wr', format(
  'insert into public.crm_contacts (id, space_id, org_id, last_name) values (%L, %L, %L, %L)', :'C3', :'S1', :'O1', '取引先なし')), 'rows:1');
select test.check('fk_account_missing', test.pg(format(
  'insert into public.crm_contacts (space_id, org_id, account_id, last_name) values (%L, %L, gen_random_uuid(), %L)', :'S1', :'O1', '存在しない')), 'error:23503');
-- 責任者の space_id と取引先の space_id は結ばれている（責任者を S2 に移そうとしても断る）
select test.check('fk_move_contact_space', test.pg(format(
  'update public.crm_contacts set space_id = %L where id = %L', :'S2', :'C1')), 'error:42501');

-- =============================================================================
-- 4) チェックの行が残ったまま役割が変わると、即 0 行
-- =============================================================================
select test.check('rc_setup', test.pg(format(
  'insert into public.crm_space_access (space_id, org_id, user_id, can_write) values (%L,%L,%L,true),(%L,%L,%L,true)',
  :'S1', :'O1', :'rc1', :'S1', :'O1', :'rc3')), 'rows:2');
\set q_c1 'select count(*) from public.crm_contacts where id = ''f1000000-0000-0000-0000-000000000001'''
select test.check('rc1_reads_before', test.as('authenticated', :'rc1', :'q_c1'), '1');
select test.check('rc3_reads_before', test.as('authenticated', :'rc3', :'q_c1'), '1');
update public.org_memberships set role = 'client' where org_id = :'O1' and user_id = :'rc1';
set session_replication_role = replica;
update public.space_memberships set role = 'vendor' where space_id = :'S1' and user_id = :'rc3';
set session_replication_role = origin;
select test.check('rc1_org_client_reads_zero', test.as('authenticated', :'rc1', :'q_c1'), '0');
select test.check('rc1_org_client_cannot_write', test.as('authenticated', :'rc1', test.q_ins(31)), 'error:42501');
select test.check('rc3_space_vendor_reads_zero', test.as('authenticated', :'rc3', :'q_c1'), '0');
select test.check('rc3_space_vendor_cannot_update', test.as('authenticated', :'rc3', :'q_upd'), 'rows:0');
select test.check('rc3_space_vendor_cannot_delete', test.as('authenticated', :'rc3', test.q_del(:'C2')), 'rows:0');

-- =============================================================================
-- 5) 表の決まり
-- =============================================================================
select test.check('gen_name_both', test.pg(format('select name from public.crm_contacts where id = %L', :'C2')), '佐藤 花子');
select test.check('gen_name_last_only', test.pg(format('select name from public.crm_contacts where id = %L', :'C3')), '取引先なし');
select test.check('gen_name_follows_update', test.as('authenticated', :'wr', format(
  'update public.crm_contacts set first_name = %L where id = %L', '次郎', :'C3')), 'rows:1');
select test.check('gen_name_follows_update_value', test.pg(format('select name from public.crm_contacts where id = %L', :'C3')), '取引先なし 次郎');
select test.check('gen_phone_digits_set', test.pg(format(
  'update public.crm_contacts set phone = %L, mobile_phone = %L where id = %L', '03-1234-5678', '090-1111-2222', :'C2')), 'rows:1');
select test.check('gen_phone_digits_value', test.pg(format('select phone_digits from public.crm_contacts where id = %L', :'C2')), '0312345678 09011112222');
select test.check('gen_phone_digits_mobile_only', test.pg(format(
  'update public.crm_contacts set phone = null where id = %L', :'C2')), 'rows:1');
select test.check('gen_phone_digits_mobile_only_value', test.pg(format('select phone_digits from public.crm_contacts where id = %L', :'C2')), ' 09011112222');
select test.check('chk_last_name_empty', test.pg(format(
  'insert into public.crm_contacts (space_id, org_id, last_name) values (%L, %L, %L)', :'S1', :'O1', '')), 'error:23514');
select test.check('chk_last_name_null', test.pg(format(
  'insert into public.crm_contacts (space_id, org_id) values (%L, %L)', :'S1', :'O1')), 'error:23502');
select test.check('chk_last_name_too_long', test.pg(format(
  'insert into public.crm_contacts (space_id, org_id, last_name) values (%L, %L, %L)', :'S1', :'O1', repeat('あ', 81))), 'error:23514');
select test.check('uq_sf_id_first', test.pg(format('update public.crm_contacts set sf_id = %L where id = %L', '003000000000001', :'C1')), 'rows:1');
select test.check('uq_sf_id_same_space', test.pg(format('update public.crm_contacts set sf_id = %L where id = %L', '003000000000001', :'C2')), 'error:23505');
select test.check('touch_update_by_wr', test.as('authenticated', :'wr', format(
  'update public.crm_contacts set description = %L where id = %L', 'メモ', :'C1')), 'rows:1');
select test.check('touch_updated_by_is_wr', test.pg(format('select updated_by::text from public.crm_contacts where id = %L', :'C1')), :'wr');
select test.check('touch_space_id_authenticated', test.as('authenticated', :'wr', format(
  'update public.crm_contacts set space_id = %L where id = %L', :'S2', :'C1')), 'error:42501');
select test.check('touch_org_id_postgres', test.pg(format(
  'update public.crm_contacts set org_id = %L where id = %L', :'O2', :'C1')), 'error:42501');
select test.check('col_insert_created_by_denied', test.as('authenticated', :'wr', format(
  'insert into public.crm_contacts (space_id, org_id, last_name, created_by) values (%L, %L, %L, %L)', :'S1', :'O1', 'x', :'own')), 'error:42501');
select test.check('col_update_updated_by_denied', test.as('authenticated', :'wr', format(
  'update public.crm_contacts set updated_by = %L where id = %L', :'own', :'C1')), 'error:42501');
select test.check('col_update_name_denied', test.as('authenticated', :'wr', format(
  'update public.crm_contacts set name = %L where id = %L', 'x', :'C1')), 'error:428C9');
select test.check('col_update_phone_digits_denied', test.as('authenticated', :'wr', format(
  'update public.crm_contacts set phone_digits = %L where id = %L', '1', :'C1')), 'error:428C9');
select test.check('col_update_id_denied', test.as('authenticated', :'wr', format(
  'update public.crm_contacts set id = gen_random_uuid() where id = %L', :'C1')), 'error:42501');
select test.check('col_insert_without_id', test.as('authenticated', :'wr', format(
  'insert into public.crm_contacts (space_id, org_id, last_name, custom_fields) values (%L, %L, %L, %L)', :'S1', :'O1', 'id なし', '{"Foo__c": 1}')), 'rows:1');
select test.check('change_log_written', test.pg(format(
  'select count(*) > 0 from public.change_log where table_name = %L and row_pk ->> %L = %L', 'crm_contacts', 'id', :'C1')), 'true');
select test.check('service_role_insert', test.as('service_role', null, format(
  'insert into public.crm_contacts (space_id, org_id, account_id, last_name) values (%L, %L, %L, %L)', :'S1', :'O1', :'A1', 'サービス')), 'rows:1');
select test.check('service_role_other_space_account', test.as('service_role', null, format(
  'insert into public.crm_contacts (space_id, org_id, account_id, last_name) values (%L, %L, %L, %L)', :'S1', :'O1', :'A3', 'サービス')), 'error:23503');

-- =============================================================================
-- 6) 取引先・space・組織の削除が責任者に阻まれない
-- =============================================================================
select test.check('del_account_setup', test.pg(format(
  'insert into public.crm_accounts (id, space_id, org_id, name) values (%L,%L,%L,%L)',
  'e1000000-0000-0000-0000-000000000301', :'S1', :'O1', '消す取引先')), 'rows:1');
select test.check('del_account_contacts_setup', test.pg(format(
  'insert into public.crm_contacts (id, space_id, org_id, account_id, last_name) values (%L,%L,%L,%L,%L),(%L,%L,%L,%L,%L)',
  'f1000000-0000-0000-0000-000000000301', :'S1', :'O1', 'e1000000-0000-0000-0000-000000000301', '消える1',
  'f1000000-0000-0000-0000-000000000302', :'S1', :'O1', 'e1000000-0000-0000-0000-000000000301', '消える2')), 'rows:2');
select test.check('del_account_cascades_contacts', test.pg(format(
  'delete from public.crm_accounts where id = %L', 'e1000000-0000-0000-0000-000000000301')), 'rows:1');
select test.check('del_account_contacts_gone', test.pg(
  'select count(*) from public.crm_contacts where id in (''f1000000-0000-0000-0000-000000000301'', ''f1000000-0000-0000-0000-000000000302'')'), '0');

select test.check('del_space_setup', test.pg(format($q$
  insert into public.organizations (id, name) values (%1$L, '消す組織');
  insert into public.spaces (id, org_id, type, name) values (%2$L, %1$L, 'project', '消す営業');
  insert into public.crm_accounts (id, space_id, org_id, name) values ('e1000000-0000-0000-0000-000000000401', %2$L, %1$L, '親');
  insert into public.crm_contacts (space_id, org_id, account_id, last_name) values
    (%2$L, %1$L, 'e1000000-0000-0000-0000-000000000401', '責任者1'), (%2$L, %1$L, null, '責任者2')
  $q$, 'a1000000-0000-0000-0000-000000000009', 'b1000000-0000-0000-0000-000000000009')), 'rows:2');
select test.check('del_space_ok', test.pg(format('delete from public.spaces where id = %L', 'b1000000-0000-0000-0000-000000000009')), 'rows:1');
select test.check('del_space_contacts_gone', test.pg(format(
  'select count(*) from public.crm_contacts where space_id = %L', 'b1000000-0000-0000-0000-000000000009')), '0');
select test.check('del_org_ok', test.pg(format('delete from public.organizations where id = %L', 'a1000000-0000-0000-0000-000000000009')), 'rows:1');

-- =============================================================================
-- 7) 表と列の権限・カタログの検査
-- =============================================================================
select test.check('tp_select',  test.tbl_priv('authenticated', 'public.crm_contacts', 'select'), 'true');
select test.check('tp_delete',  test.tbl_priv('authenticated', 'public.crm_contacts', 'delete'), 'true');
select test.check('tp_insert_table_level', test.tbl_priv('authenticated', 'public.crm_contacts', 'insert'), 'false');
select test.check('tp_update_table_level', test.tbl_priv('authenticated', 'public.crm_contacts', 'update'), 'false');
select test.check('tp_insert_last_name',   test.col_priv('authenticated', 'public.crm_contacts', 'last_name', 'insert'), 'true');
select test.check('tp_insert_id',          test.col_priv('authenticated', 'public.crm_contacts', 'id', 'insert'), 'true');
select test.check('tp_insert_account_id',  test.col_priv('authenticated', 'public.crm_contacts', 'account_id', 'insert'), 'true');
select test.check('tp_insert_name',        test.col_priv('authenticated', 'public.crm_contacts', 'name', 'insert'), 'false');
select test.check('tp_insert_phone_digits', test.col_priv('authenticated', 'public.crm_contacts', 'phone_digits', 'insert'), 'false');
select test.check('tp_insert_created_by',  test.col_priv('authenticated', 'public.crm_contacts', 'created_by', 'insert'), 'false');
select test.check('tp_insert_updated_at',  test.col_priv('authenticated', 'public.crm_contacts', 'updated_at', 'insert'), 'false');
select test.check('tp_update_last_name',   test.col_priv('authenticated', 'public.crm_contacts', 'last_name', 'update'), 'true');
select test.check('tp_update_account_id',  test.col_priv('authenticated', 'public.crm_contacts', 'account_id', 'update'), 'true');
select test.check('tp_update_name',        test.col_priv('authenticated', 'public.crm_contacts', 'name', 'update'), 'false');
select test.check('tp_update_phone_digits', test.col_priv('authenticated', 'public.crm_contacts', 'phone_digits', 'update'), 'false');
select test.check('tp_update_id',          test.col_priv('authenticated', 'public.crm_contacts', 'id', 'update'), 'false');
select test.check('tp_update_space_id',    test.col_priv('authenticated', 'public.crm_contacts', 'space_id', 'update'), 'false');
select test.check('tp_update_org_id',      test.col_priv('authenticated', 'public.crm_contacts', 'org_id', 'update'), 'false');
select test.check('tp_update_created_at',  test.col_priv('authenticated', 'public.crm_contacts', 'created_at', 'update'), 'false');
select test.check('tp_update_updated_by',  test.col_priv('authenticated', 'public.crm_contacts', 'updated_by', 'update'), 'false');
select test.check('tp_anon_none', (select coalesce(has_any_column_privilege('anon', to_regclass('public.crm_contacts'), 'select,insert,update')::text, 'missing')), 'false');
select test.check('tp_service_role_writes', test.tbl_priv('service_role', 'public.crm_contacts', 'insert'), 'true');

select test.check('cat_policies', (select coalesce(string_agg(policyname || '/' || permissive, ',' order by policyname), '')
  from pg_policies where tablename = 'crm_contacts'),
  'crm_contacts_delete/PERMISSIVE,crm_contacts_insert/PERMISSIVE,crm_contacts_select/PERMISSIVE,crm_contacts_update/PERMISSIVE,mfa_required_when_enrolled/RESTRICTIVE');
select test.check('cat_no_violations', test.contacts_violations(), '');
select test.check('cat_assert_fn_ok', test.pg('select public.crm_assert_catalog()::text'), '');
-- 責任者の削除のポリシーは「付けられる人」を含まない（取引先と違う）
select test.check('cat_delete_policy_write_only', (select (pg_get_expr(polqual, polrelid) like '%app_can_write_crm%'
    and pg_get_expr(polqual, polrelid) not like '%app_can_manage_crm%')::text
  from pg_policy where polrelid = to_regclass('public.crm_contacts') and polname = 'crm_contacts_delete'), 'true');

-- =============================================================================
-- 集計
-- =============================================================================
\echo CRM CONTACTS CHECKS DONE
