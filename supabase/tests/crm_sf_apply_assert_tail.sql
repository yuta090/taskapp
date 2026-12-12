-- =============================================================================
-- CRM PR21b の検証（後半）: 同時実行の検査のあとに流す。space を消すので最後に回す
-- 前提: crm_sf_apply_assert.sql の test スキーマの補助関数が残っている
-- =============================================================================
\set S1 'b1000000-0000-0000-0000-000000000001'

-- =============================================================================
-- 10) 監査・space の削除・カタログ
-- =============================================================================
select test.check('audit_base_redacted', test.pg(
  'select count(*)::text from public.change_log where table_name = ''crm_sf_links'' and (new_row ->> ''base'') is distinct from ''[redacted]'' and new_row ? ''base'''), '0');
select test.check('audit_links_logged', test.pg(
  'select (count(*) > 0)::text from public.change_log where table_name = ''crm_sf_links'''), 'true');
select test.check('space_delete', test.pg(format('delete from public.spaces where id = %L', :'S1')), 'rows:1');
select test.check('space_delete_links', test.pg(format('select count(*)::text from public.crm_sf_links where space_id = %L', :'S1')), '0');
select test.check('catalog', test.pg('select public.crm_assert_catalog()::text'), '');

\echo CRM SF APPLY TAIL DONE
