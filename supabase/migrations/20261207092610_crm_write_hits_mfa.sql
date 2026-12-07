-- =============================================================================
-- mcp_crm_write_hits に二要素認証の RESTRICTIVE ポリシーを足す
--
--   20261206160000_crm_mcp_write.sql で作った表に、全 RLS 表に付ける mfa_required_when_enrolled が無かった
--   （scripts/verify-migrations-from-scratch.sh の検査に当たる）。
--   この表は crm_consume_write_quota（security definer）だけが読み書きし、利用者には権限もポリシーも無い。
--   今は誰も読めないので実害は無いが、あとで権限やポリシーを足したときに二要素認証を素通りさせないため付けておく。
--   表の権限は変えない。
--
-- 戻し方（ロック待ちで CRM の書き込みを止めないよう、上限を付けて 1 トランザクションで）:
--   begin;
--   set local lock_timeout = '3s';
--   drop policy if exists mfa_required_when_enrolled on public.mcp_crm_write_hits;
--   commit;
-- =============================================================================

-- drop/create policy は表を access exclusive でロックする。この表は CRM の書き込みのたびに使うので、
-- 長く待たせず 3 秒で諦める（失敗したら当て直す。単一トランザクションなので半分だけ当たることは無い）
set local lock_timeout = '3s';

drop policy if exists mfa_required_when_enrolled on public.mcp_crm_write_hits;
create policy mfa_required_when_enrolled on public.mcp_crm_write_hits as restrictive for all to authenticated
  using ((select public.mfa_satisfied())) with check ((select public.mfa_satisfied()));
