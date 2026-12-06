-- =============================================================================
-- CRM PR6a（*_crm_import.sql: rpc_crm_import）の挙動検証
-- 前提: run_crm_import.sh が migrations（RED=1 のときは本 migration を除く）と crm_access_accounts_seed.sql を流し終えている。
-- 出力: PASS[label] / FAIL[label]。取り込みを呼ぶ文はすべて test.as を通す（失敗は 'error:<SQLSTATE>'）。
--
-- 節:
--   1) 準備（チェックの行・CRM の有効化・取引先）
--   2) 予行（何も残らない）と確定
--   3) 同じファイルを 2 回入れても件数が増えない（名前・メール・名前＋取引先・Id・sf_id）
--   4) 1 行でも失敗があれば何も入らない（理由と行番号を返す）
--   5) 空の値で上書きしない・custom_fields は足し合わせる
--   6) 参照の解決（取引先名・別の space は引かない・同じ名前が 2 件はエラー）
--   7) ToDo の履歴（完了・期日・関連先）
--   8) 権限（見るだけ・チェック無し・相手先・anon・行数の上限・知らない列）
--   9) 関数の権限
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

\set O1 'a1000000-0000-0000-0000-000000000001'
\set S1 'b1000000-0000-0000-0000-000000000001'
\set S2 'b1000000-0000-0000-0000-000000000002'
\set wr    'c1000000-0000-0000-0000-000000000001'
\set ro    'c1000000-0000-0000-0000-000000000002'
\set mem   'c1000000-0000-0000-0000-000000000003'
\set cl    'c1000000-0000-0000-0000-000000000005'
\set sadm  'c1000000-0000-0000-0000-000000000009'
\set s2adm 'c1000000-0000-0000-0000-00000000000d'
\set A1 'e1000000-0000-0000-0000-000000000001'
\set A3 'e1000000-0000-0000-0000-000000000003'

-- 取り込みを呼んで「i=新規 u=上書き e=失敗 c=確定したか」を返す
create or replace function test.imp(p_uid text, p_sobject text, p_rows text, p_match text default null,
                                    p_commit boolean default true, p_space text default 'b1000000-0000-0000-0000-000000000001')
returns text language sql as $$
  select test.as('authenticated', p_uid, format(
    'select concat(''i='', r->>''inserted'', '' u='', r->>''updated'', '' e='', jsonb_array_length(r->''errors''), '' c='', r->>''committed'') from (select public.rpc_crm_import(%L::uuid, %L, %L::jsonb, %L, %L::boolean) as r) s',
    p_space, p_sobject, p_rows, p_match, p_commit))
$$;

-- 取り込みの最初の失敗を「行番号:理由」で返す
create or replace function test.imp_err(p_uid text, p_sobject text, p_rows text, p_match text default null)
returns text language sql as $$
  select test.as('authenticated', p_uid, format(
    'select (r->''errors''->0->>''row'') || '':'' || (r->''errors''->0->>''message'') from (select public.rpc_crm_import(%L::uuid, %L, %L::jsonb, %L, true) as r) s',
    'b1000000-0000-0000-0000-000000000001', p_sobject, p_rows, p_match))
$$;

create or replace function test.cnt(p_table text, p_where text default 'true') returns text language sql as $$
  select test.pg(format('select count(*)::text from public.%I where space_id = %L and %s', p_table, 'b1000000-0000-0000-0000-000000000001', p_where))
$$;

-- =============================================================================
-- 1) 準備（PR5 の assert と同じ人物）。wr=編集 / ro=見るだけ（S1）。sadm・s2adm は有効化で付く
-- =============================================================================
select test.check('setup_access_rows', test.pg(format(
  'insert into public.crm_space_access (space_id, org_id, user_id, can_write) values (%L,%L,%L,true),(%L,%L,%L,false)',
  :'S1', :'O1', :'wr', :'S1', :'O1', :'ro')), 'rows:2');
select test.check('setup_enable_s1', test.as('authenticated', :'sadm', 'select public.rpc_crm_enable_space(''b1000000-0000-0000-0000-000000000001'')::text'), '');
select test.check('setup_enable_s2', test.as('authenticated', :'s2adm', 'select public.rpc_crm_enable_space(''b1000000-0000-0000-0000-000000000002'')::text'), '');
select test.check('setup_accounts', test.pg(format(
  'insert into public.crm_accounts (id, space_id, org_id, name, phone) values (%L,%L,%L,%L,%L),(%L,%L,%L,%L,null)',
  :'A1', :'S1', :'O1', '既存の取引先', '03-0000-0000', :'A3', :'S2', :'O1', '別 space だけの取引先')), 'rows:2');

-- =============================================================================
-- 2) 予行と確定
-- =============================================================================
\set acc2 '[{"name":"新規商事","industry":"製造","custom_fields":{"Category__c":"A"}},{"name":"既存の取引先","website":"https://example.invalid"}]'
select test.check('dry_reports', test.imp(:'wr', 'Account', :'acc2', 'name', false), 'i=1 u=1 e=0 c=false');
select test.check('dry_leaves_nothing', test.cnt('crm_accounts'), '1');
select test.check('dry_no_update', test.pg(format('select coalesce(website, ''-'') from public.crm_accounts where id = %L', :'A1')), '-');
select test.check('commit_reports', test.imp(:'wr', 'Account', :'acc2', 'name', true), 'i=1 u=1 e=0 c=true');
select test.check('commit_rows', test.cnt('crm_accounts'), '2');

-- =============================================================================
-- 3) 2 回入れても増えない
-- =============================================================================
select test.check('twice_account_name', test.imp(:'wr', 'Account', :'acc2', 'name', true), 'i=0 u=2 e=0 c=true');
select test.check('twice_account_rows', test.cnt('crm_accounts'), '2');
-- 同じファイルの中で同じ名前が 2 回出ても 1 件（2 行目は 1 行目の上書き）
select test.check('same_file_dup', test.imp(:'wr', 'Account', '[{"name":"重複社"},{"name":"重複社","phone":"06-1"}]', 'name'), 'i=1 u=1 e=0 c=true');
select test.check('same_file_dup_rows', test.cnt('crm_accounts', 'name = ''重複社'' and phone = ''06-1'''), '1');
-- sf_id での照合（照合の列の指定が無くても sf_id で引く）
\set accsf '[{"sf_id":"001000000000001AAA","name":"SF社"}]'
select test.check('sf_insert', test.imp(:'wr', 'Account', :'accsf'), 'i=1 u=0 e=0 c=true');
select test.check('sf_again', test.imp(:'wr', 'Account', '[{"sf_id":"001000000000001AAA","name":"SF社（改）"}]'), 'i=0 u=1 e=0 c=true');
select test.check('sf_renamed', test.cnt('crm_accounts', 'sf_id = ''001000000000001AAA'' and name = ''SF社（改）'''), '1');
-- uuid の Id での照合。無い Id はエラー
select test.check('id_update', test.imp(:'wr', 'Account', format('[{"id":"%s","rating":"Hot"}]', :'A1')), 'i=0 u=1 e=0 c=true');
select test.check('id_missing', test.imp_err(:'wr', 'Account', '[{"id":"e1000000-0000-0000-0000-0000000000ff","name":"x"}]'), '1:not_found');

-- 責任者（メールで照合・取引先は名前で引く）
\set con '[{"last_name":"山田","first_name":"太郎","email":"Yamada@Example.invalid","account_ref":"新規商事"},{"last_name":"佐藤","email":"sato@example.invalid","account_ref":"既存の取引先"}]'
select test.check('contact_insert', test.imp(:'wr', 'Contact', :'con', 'email'), 'i=2 u=0 e=0 c=true');
select test.check('contact_again_case', test.imp(:'wr', 'Contact', replace(:'con', 'Yamada@Example', 'yamada@example'), 'email'), 'i=0 u=2 e=0 c=true');
select test.check('contact_rows', test.cnt('crm_contacts'), '2');
select test.check('contact_account', test.pg(format('select a.name from public.crm_contacts c join public.crm_accounts a on a.id = c.account_id where c.last_name = %L', '佐藤')), '既存の取引先');

-- 商談（名前＋取引先で照合）。フェーズを省くと既定、明示すれば写る
\set opp '[{"name":"DX 導入","account_ref":"新規商事","amount":"1200000"},{"name":"DX 導入","account_ref":"既存の取引先","stage_name":"受注","close_date":"2026-10-05"}]'
select test.check('opp_insert', test.imp(:'wr', 'Opportunity', :'opp', 'name_account'), 'i=2 u=0 e=0 c=true');
select test.check('opp_again', test.imp(:'wr', 'Opportunity', :'opp', 'name_account'), 'i=0 u=2 e=0 c=true');
select test.check('opp_rows', test.cnt('crm_opportunities'), '2');
select test.check('opp_default_stage', test.cnt('crm_opportunities', 'stage_name = ''見積提出'' and amount = 1200000'), '1');
select test.check('opp_won', test.cnt('crm_opportunities', 'stage_name = ''受注'' and is_won and close_date = ''2026-10-05'''), '1');

-- リード（メールで照合）
select test.check('lead_twice', test.imp(:'wr', 'Lead', '[{"last_name":"鈴木","company":"見込み社","email":"suzuki@example.invalid"}]', 'email')
  || '|' || test.imp(:'wr', 'Lead', '[{"last_name":"鈴木","company":"見込み社","email":"SUZUKI@example.invalid"}]', 'email'),
  'i=1 u=0 e=0 c=true|i=0 u=1 e=0 c=true');

-- =============================================================================
-- 4) 1 行でも失敗があれば何も入らない
-- =============================================================================
\set bad '[{"name":"入るはずの社"},{"name":"数が変","number_of_employees":"たくさん"},{"name":"入るはずの社2"}]'
select test.check('fail_report', test.imp(:'wr', 'Account', :'bad', 'name'), 'i=2 u=0 e=1 c=false');
select test.check('fail_nothing', test.cnt('crm_accounts', 'name like ''入るはずの社%'''), '0');
select test.check('fail_row_no', test.as('authenticated', :'wr', format(
  'select (r->''errors''->0->>''row'') || '':'' || (r->''errors''->0->>''code'') from (select public.rpc_crm_import(%L::uuid, ''Account'', %L::jsonb, ''name'', true) as r) s', :'S1', :'bad')), '2:22P02');
select test.check('fail_unknown_column', test.imp_err(:'wr', 'Account', '[{"name":"x","Foo__c":"1"}]'), '1:unknown_column:Foo__c');
select test.check('fail_name_required', test.imp_err(:'wr', 'Account', '[{"industry":"IT"}]', 'name'), '1:match_value_missing');

-- =============================================================================
-- 5) 空の値で上書きしない・custom_fields は足し合わせる
-- =============================================================================
select test.check('null_keeps', test.imp(:'wr', 'Account', '[{"name":"既存の取引先","phone":null,"custom_fields":{"Area__c":"福岡"}}]', 'name'), 'i=0 u=1 e=0 c=true');
select test.check('null_keeps_phone', test.cnt('crm_accounts', 'name = ''既存の取引先'' and phone = ''03-0000-0000'''), '1');
select test.check('cf_merge', test.imp(:'wr', 'Account', '[{"name":"新規商事","custom_fields":{"Area__c":"佐賀"}}]', 'name')
  || '|' || test.pg('select custom_fields::text from public.crm_accounts where name = ''新規商事'''),
  'i=0 u=1 e=0 c=true|{"Area__c": "佐賀", "Category__c": "A"}');

-- =============================================================================
-- 6) 参照の解決
-- =============================================================================
select test.check('ref_other_space', test.imp_err(:'wr', 'Contact', '[{"last_name":"x","account_ref":"別 space だけの取引先"}]'), '1:ref_not_found:account_ref');
select test.check('ref_uuid_other_space', test.imp_err(:'wr', 'Contact', format('[{"last_name":"x","account_ref":"%s"}]', :'A3')), '1:ref_not_found:account_ref');
select test.pg(format('insert into public.crm_accounts (space_id, org_id, name) values (%L,%L,%L),(%L,%L,%L)', :'S1', :'O1', '同名社', :'S1', :'O1', '同名社'));
select test.check('ref_ambiguous', test.imp_err(:'wr', 'Contact', '[{"last_name":"x","account_ref":"同名社"}]'), '1:ref_ambiguous:account_ref');
select test.check('match_ambiguous', test.imp_err(:'wr', 'Account', '[{"name":"同名社"}]', 'name'), '1:match_ambiguous');
select test.check('ref_sf_id', test.imp(:'wr', 'Contact', '[{"last_name":"SF の人","account_ref":"001000000000001AAA"}]'), 'i=1 u=0 e=0 c=true');

-- =============================================================================
-- 7) ToDo の履歴（完了・期日・関連先）。sf_id か件名＋期日＋関連先で照合
-- =============================================================================
\set tsk '[{"subject":"初回訪問","activity_date":"2026-10-05","status":"完了","what_opportunity_ref":"DX 導入","what_account_ref":"新規商事","description":"社長と面談"},{"subject":"見積の送付","activity_date":"2026-12-20","what_account_ref":"既存の取引先","who_contact_ref":"sato@example.invalid"}]'
select test.check('task_insert', test.imp(:'wr', 'Task', :'tsk', 'subject_date'), 'i=2 u=0 e=0 c=true');
select test.check('task_again', test.imp(:'wr', 'Task', :'tsk', 'subject_date'), 'i=0 u=2 e=0 c=true');
select test.check('task_rows', test.cnt('crm_activities'), '2');
select test.check('task_closed', test.pg('select concat_ws(''/'', is_closed, activity_date, (what_opportunity_id is not null), a.name) from public.crm_activities t join public.crm_accounts a on a.id = t.account_id where subject = ''初回訪問'''),
  't/2026-10-05/t/新規商事');
select test.check('task_open', test.pg('select concat_ws(''/'', is_closed, status, (who_contact_id is not null)) from public.crm_activities where subject = ''見積の送付'''), 'f/未着手/t');
select test.check('task_sf', test.imp(:'wr', 'Task', '[{"sf_id":"00T000000000001AAA","subject":"電話","what_account_ref":"新規商事"}]')
  || '|' || test.imp(:'wr', 'Task', '[{"sf_id":"00T000000000001AAA","subject":"電話（折り返し）","what_account_ref":"新規商事"}]'),
  'i=1 u=0 e=0 c=true|i=0 u=1 e=0 c=true');
-- 商談名が 2 件（新規商事・既存の取引先）あるときは取引先で絞る
select test.check('task_opp_by_account', test.pg('select o.account_id = t.account_id and t.what_account_id is null from public.crm_activities t join public.crm_opportunities o on o.id = t.what_opportunity_id where t.subject = ''初回訪問'''), 'true');

-- =============================================================================
-- 8) 権限・上限
-- =============================================================================
select test.check('perm_ro', test.imp(:'ro', 'Account', '[{"name":"x"}]', 'name'), 'error:42501');
select test.check('perm_member_no_access', test.imp(:'mem', 'Account', '[{"name":"x"}]', 'name'), 'error:42501');
select test.check('perm_client', test.imp(:'cl', 'Account', '[{"name":"x"}]', 'name'), 'error:42501');
select test.check('perm_anon', test.as('anon', null, format('select public.rpc_crm_import(%L::uuid, ''Account'', ''[]''::jsonb, null, false)::text', :'S1')), 'error:42501');
select test.check('perm_other_space', test.imp(:'wr', 'Account', '[{"name":"x"}]', 'name', true, :'S2'), 'error:42501');
select test.check('limit_rows', test.imp(:'wr', 'Account', (select jsonb_agg(jsonb_build_object('name', 'n' || g))::text from generate_series(1, 2001) g), 'name', false), 'error:22023');
select test.check('bad_sobject', test.imp(:'wr', 'User', '[]'), 'error:22023');
select test.check('bad_match', test.imp(:'wr', 'Account', '[]', 'email'), 'error:22023');
select test.check('not_array', test.imp(:'wr', 'Account', '{"name":"x"}'), 'error:22023');

-- =============================================================================
-- 9) 関数の権限
-- =============================================================================
\set fn 'public.rpc_crm_import(uuid,text,jsonb,text,boolean)'
select test.check('fn_authenticated', test.fn_priv('authenticated', :'fn'), 'true');
select test.check('fn_anon', test.fn_priv('anon', :'fn'), 'false');
select test.check('fn_public', test.fn_public(:'fn'), 'false');
select test.check('fn_invoker', test.pg(format('select (not prosecdef)::text from pg_proc where oid = to_regprocedure(%L)', :'fn')), 'true');

select 'CRM IMPORT CHECKS DONE';
