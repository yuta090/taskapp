-- =============================================================================
-- CRM PR9（*_crm_search.sql: rpc_crm_search）の挙動検証
-- 前提: run_crm_search.sh が migrations（RED=1 のときは本 migration を除く）と crm_access_accounts_seed.sql を流し終えている。
-- 出力: PASS[label] / FAIL[label]。検索を呼ぶ文はすべて test.as を通す（失敗は 'error:<SQLSTATE>'）。
--
-- 節:
--   1) 準備（チェックの行・CRM の有効化・4 種類の行・別 space の行）
--   2) 権限のある人（編集・見るだけ）は自 space の 4 種類が出る。別 space の行は出ない
--   3) チェックの無い社内メンバー・相手先・anon は 0 行
--   4) 検索語（1 文字は空・前後の空白・% と _ と \ は文字そのもの・全角半角・ひらがなカタカナ・電話）
--   5) 種類ごとに上位 10 件・並び（前方一致が先）・未変換のリードだけ
--   6) 関数の権限（invoker・anon に付かない）
-- =============================================================================
set client_min_messages = notice;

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
\set A2 'e1000000-0000-0000-0000-000000000002'
\set A9 'e1000000-0000-0000-0000-000000000009'

-- 検索を呼んで、結果を「kind:title|kind:title|...」（返ってきた順）で返す。失敗は 'error:<SQLSTATE>'
create or replace function test.srch(p_role text, p_uid text, p_q text, p_space text default 'b1000000-0000-0000-0000-000000000001')
returns text language sql as $$
  select test.as(p_role, p_uid, format(
    'select coalesce(string_agg(kind || '':'' || title, ''|''), ''-'') from public.rpc_crm_search(%L::uuid, %L)', p_space, p_q))
$$;
-- 結果の件数
create or replace function test.srch_n(p_role text, p_uid text, p_q text, p_space text default 'b1000000-0000-0000-0000-000000000001')
returns text language sql as $$
  select test.as(p_role, p_uid, format('select count(*)::text from public.rpc_crm_search(%L::uuid, %L)', p_space, p_q))
$$;
-- 種類ごとの件数
create or replace function test.srch_kind_n(p_uid text, p_q text, p_kind text)
returns text language sql as $$
  select test.as('authenticated', p_uid, format(
    'select count(*)::text from public.rpc_crm_search(%L::uuid, %L) where kind = %L', 'b1000000-0000-0000-0000-000000000001', p_q, p_kind))
$$;

-- =============================================================================
-- 1) 準備
-- =============================================================================
select test.check('setup_access_rows', test.pg(format(
  'insert into public.crm_space_access (space_id, org_id, user_id, can_write) values (%L,%L,%L,true),(%L,%L,%L,false)',
  :'S1', :'O1', :'wr', :'S1', :'O1', :'ro')), 'rows:2');
select test.check('setup_enable_s1', test.as('authenticated', :'sadm', 'select public.rpc_crm_enable_space(''b1000000-0000-0000-0000-000000000001'')::text'), '');
select test.check('setup_enable_s2', test.as('authenticated', :'s2adm', 'select public.rpc_crm_enable_space(''b1000000-0000-0000-0000-000000000002'')::text'), '');
select test.check('setup_accounts', test.pg(format(
  'insert into public.crm_accounts (id, space_id, org_id, name, name_kana, phone, industry) values '
  '(%L,%L,%L,%L,%L,%L,%L),(%L,%L,%L,%L,null,null,null),(%L,%L,%L,%L,null,null,null),'
  '(%L,%L,%L,%L,null,null,null),(%L,%L,%L,%L,null,null,null)',
  :'A1', :'S1', :'O1', '山田商事', 'やまだしょうじ', '03-1234-5678', '製造',
  :'A2', :'S1', :'O1', '100% 商会',
  gen_random_uuid(), :'S1', :'O1', 'ab_cd 社',
  gen_random_uuid(), :'S1', :'O1', 'ABC Corporation',
  :'A9', :'S2', :'O1', '山田別 space 商事')), 'rows:5');
select test.check('setup_contacts', test.pg(format(
  'insert into public.crm_contacts (space_id, org_id, account_id, last_name, first_name, last_name_kana, email, phone) values '
  '(%L,%L,%L,%L,%L,%L,%L,%L),(%L,%L,null,%L,null,null,null,null)',
  :'S1', :'O1', :'A1', '山田', '太郎', 'ヤマダ', 'taro.yamada@example.invalid', '090-1111-2222',
  :'S1', :'O1', '鈴木')), 'rows:2');
select test.check('setup_leads', test.pg(format(
  'insert into public.crm_leads (space_id, org_id, last_name, first_name, company, email) values '
  '(%L,%L,%L,%L,%L,%L),(%L,%L,%L,%L,%L,null)',
  :'S1', :'O1', '佐藤', '花子', '花子商会', 'hanako@example.invalid',
  :'S1', :'O1', '山田', '次郎', '変換済み商会')), 'rows:2');
-- 取引開始済みにするには、状況も「取引開始済み」の状況に合わせる（トリガーが食い違いを断る）
select test.check('setup_lead_converted', test.pg(format(
  'update public.crm_leads set is_converted = true, converted_date = current_date, status = (select api_name from public.crm_lead_statuses where space_id = %L and is_converted limit 1) where company = ''変換済み商会''',
  :'S1')), 'rows:1');
select test.check('setup_opportunities', test.pg(format(
  'insert into public.crm_opportunities (space_id, org_id, account_id, name, stage_name) values (%L,%L,%L,%L,%L),(%L,%L,null,%L,%L)',
  :'S1', :'O1', :'A1', '山田商事 DX 導入', '見積提出',
  :'S1', :'O1', 'ネットワーク更新', '見積提出')), 'rows:2');
-- 別 space の行（どの種類も「山田」を含む）
select test.check('setup_other_space', test.pg(format(
  'insert into public.crm_contacts (space_id, org_id, account_id, last_name) values (%L,%L,%L,%L);'
  'insert into public.crm_leads (space_id, org_id, last_name, company) values (%L,%L,%L,%L);'
  'insert into public.crm_opportunities (space_id, org_id, account_id, name, stage_name) values (%L,%L,%L,%L,%L)',
  :'S2', :'O1', :'A9', '山田別 space 責任者',
  :'S2', :'O1', '山田別 space リード', '別社',
  :'S2', :'O1', :'A9', '山田別 space 商談', '見積提出')), 'rows:1');

-- =============================================================================
-- 2) 権限のある人は自 space の 4 種類が出る。別 space の行は出ない
-- =============================================================================
select test.check('wr_all_kinds', test.srch('authenticated', :'wr', '山田'),
  'account:山田商事|contact:山田 太郎|opportunity:山田商事 DX 導入');
select test.check('ro_all_kinds', test.srch('authenticated', :'ro', '山田'),
  'account:山田商事|contact:山田 太郎|opportunity:山田商事 DX 導入');
select test.check('wr_lead', test.srch('authenticated', :'wr', '花子'), 'lead:佐藤 花子');
select test.check('converted_lead_hidden', test.srch_n('authenticated', :'wr', '変換済み'), '0');
select test.check('converted_lead_hidden_by_name', test.srch_n('authenticated', :'wr', '山田 次郎'), '0');
select test.check('other_space_not_in_s1', test.srch_n('authenticated', :'wr', '別 space'), '0');
-- 別 space を指定しても、チェックが無いので 0 行（wr のチェックは S1 だけ）
select test.check('other_space_no_access', test.srch_n('authenticated', :'wr', '山田', :'S2'), '0');
select test.check('subtitle_extra', test.as('authenticated', :'wr', format(
  'select concat_ws(''/'', title, subtitle, extra) from public.rpc_crm_search(%L::uuid, %L) where kind = ''account''', :'S1', '山田商事')),
  '山田商事/03-1234-5678/製造');
select test.check('contact_subtitle_account', test.as('authenticated', :'wr', format(
  'select concat_ws(''/'', subtitle, extra) from public.rpc_crm_search(%L::uuid, %L) where kind = ''contact''', :'S1', '山田')),
  '山田商事/taro.yamada@example.invalid');

-- =============================================================================
-- 3) チェックの無い人・相手先・anon は 0 行（エラーにはしない。RLS が 0 行にする）
-- =============================================================================
select test.check('mem_no_check', test.srch_n('authenticated', :'mem', '山田'), '0');
select test.check('client_no_check', test.srch_n('authenticated', :'cl', '山田'), '0');
select test.check('anon_denied', test.srch_n('anon', null, '山田'), 'error:42501');

-- =============================================================================
-- 4) 検索語
-- =============================================================================
select test.check('one_char_empty', test.srch_n('authenticated', :'wr', '山'), '0');
select test.check('one_char_with_spaces_empty', test.srch_n('authenticated', :'wr', '  山  '), '0');
select test.check('empty_string', test.srch_n('authenticated', :'wr', ''), '0');
select test.check('null_query', test.as('authenticated', :'wr', 'select count(*)::text from public.rpc_crm_search(''b1000000-0000-0000-0000-000000000001''::uuid, null)'), '0');
select test.check('trimmed', test.srch('authenticated', :'wr', '  花子  '), 'lead:佐藤 花子');
select test.check('fullwidth_space_trimmed', test.srch('authenticated', :'wr', '　花子　'), 'lead:佐藤 花子');
-- % と _ と \ は文字そのもの（全件に当たらない）
select test.check('percent_literal', test.srch('authenticated', :'wr', '0% '), 'account:100% 商会');
select test.check('percent_percent', test.srch_n('authenticated', :'wr', '%%'), '0');
select test.check('percent_not_wildcard', test.srch_n('authenticated', :'wr', '%山'), '0');
select test.check('underscore_literal', test.srch('authenticated', :'wr', 'b_c'), 'account:ab_cd 社');
select test.check('underscore_not_wildcard', test.srch_n('authenticated', :'wr', 'a_c'), '0');
select test.check('backslash_literal', test.srch_n('authenticated', :'wr', '\山'), '0');
-- 大文字小文字・全角半角・かな
select test.check('case_insensitive', test.srch('authenticated', :'wr', 'abc corp'), 'account:ABC Corporation');
select test.check('fullwidth_ascii', test.srch('authenticated', :'wr', 'ＡＢＣ'), 'account:ABC Corporation');
select test.check('kana_hira_to_kata', test.srch_kind_n(:'wr', 'やまだ', 'contact'), '1');
select test.check('kana_kata_to_hira', test.srch_kind_n(:'wr', 'ヤマダショウジ', 'account'), '1');
-- メール・会社名
select test.check('email', test.srch('authenticated', :'wr', 'taro.yamada@'), 'contact:山田 太郎');
select test.check('company', test.srch('authenticated', :'wr', '花子商会'), 'lead:佐藤 花子');
-- 電話（数字だけ・ハイフン無しでも当たる）
select test.check('phone_digits', test.srch('authenticated', :'wr', '0312345678'), 'account:山田商事');
select test.check('phone_digits_contact', test.srch('authenticated', :'wr', '09011112222'), 'contact:山田 太郎');
select test.check('phone_with_hyphen', test.srch('authenticated', :'wr', '03-1234'), 'account:山田商事');

-- =============================================================================
-- 5) 種類ごとに上位 10 件・並び
-- =============================================================================
select test.check('setup_many_accounts', test.pg(format(
  'insert into public.crm_accounts (space_id, org_id, name, updated_at) select %L, %L, ''多数社'' || lpad(g::text, 2, ''0''), now() - (g || '' minutes'')::interval from generate_series(1, 14) g',
  :'S1', :'O1')), 'rows:14');
select test.check('limit_10_per_kind', test.srch_kind_n(:'wr', '多数社', 'account'), '10');
select test.check('limit_10_newest_first', test.as('authenticated', :'wr', format(
  'select string_agg(title, ''|'') from public.rpc_crm_search(%L::uuid, %L) where kind = ''account''', :'S1', '多数社')),
  '多数社01|多数社02|多数社03|多数社04|多数社05|多数社06|多数社07|多数社08|多数社09|多数社10');
-- 前方一致が先（新しさより優先）。「新しい 後方一致」は更新が新しいのに後ろに並ぶ
select test.check('setup_prefix_rows', test.pg(format(
  'insert into public.crm_accounts (space_id, org_id, name, updated_at) values (%L,%L,%L,now() + interval ''1 hour''),(%L,%L,%L,now() - interval ''1 day'')',
  :'S1', :'O1', '新しい 順位社', :'S1', :'O1', '順位社 古い')), 'rows:2');
select test.check('prefix_first', test.srch('authenticated', :'wr', '順位社'), 'account:順位社 古い|account:新しい 順位社');
select test.check('other_kinds_not_crowded_out', test.srch_kind_n(:'wr', '山田', 'opportunity'), '1');

-- =============================================================================
-- 6) 関数の権限
-- =============================================================================
\set fn 'public.rpc_crm_search(uuid,text)'
select test.check('fn_authenticated', test.fn_priv('authenticated', :'fn'), 'true');
select test.check('fn_anon', test.fn_priv('anon', :'fn'), 'false');
select test.check('fn_public', test.fn_public(:'fn'), 'false');
select test.check('fn_invoker', test.pg(format('select (not prosecdef)::text from pg_proc where oid = to_regprocedure(%L)', :'fn')), 'true');
select test.check('fn_stable', test.pg(format('select (provolatile = ''s'')::text from pg_proc where oid = to_regprocedure(%L)', :'fn')), 'true');
select test.check('fn_search_path_empty', test.pg(format('select coalesce((select option_value from pg_options_to_table(proconfig) where option_name = ''search_path''), ''-'') from pg_proc where oid = to_regprocedure(%L)', :'fn')), '""');

select 'CRM SEARCH CHECKS DONE';
