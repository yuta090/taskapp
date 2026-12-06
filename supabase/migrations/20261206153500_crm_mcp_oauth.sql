-- =============================================================================
-- CRM PR10b: 外の AI からの OAuth 接続（/api/mcp/crm）
--
--   節 1) oauth_authorization_codes に resource_kind・allowed_space_ids（同意で選んだ口と space を引換券に持たせる）
--   節 2) api_keys の検査（OAuth の鍵に営業データの印があるときは、space の範囲が必須）
--   節 3) rpc_validate_oauth_token の返り値に crm_enabled・issued_via を足す
--
--   Fable 裁定（.claude/handoffs/crm/pr10-oauth-decision.md）: CRM は別の口・別の接続・別の鍵。
--   OAuth の接続 1 本は口 1 つにだけ通す。api_keys.crm_enabled（印）は PR10a で作成済み。
--   第 1 層 mcp_authorize と第 2 層 crm_authorize は変えない（OAuth の鍵も印が真なら crm_authorize が通す）。
--
-- 冪等: add column if not exists / drop constraint if exists → add constraint / drop function if exists → create。
--   権限は毎回 revoke → grant をやり直す。
-- 当て方: 先に migration、そのあとコード（古いコードは増えた列を読まないので壊れない）。
--   rpc_validate_oauth_token は同じトランザクションの中で drop → create する（途中の隙間は外から見えない）。
-- =============================================================================

-- =============================================================================
-- 節 1: oauth_authorization_codes
--   resource_kind … 'tasks'（既定。今までの接続）か 'crm'（営業データ）。
--   allowed_space_ids … crm のときに同意画面で選んだ space。crm では 1 件以上必須、tasks では持たない。
--   既存の行は 'tasks'・null になる（意味が変わらない）。
-- =============================================================================

do $$
begin
  set local lock_timeout = '3s';
  lock table public.oauth_authorization_codes in access exclusive mode;

  alter table public.oauth_authorization_codes
    add column if not exists resource_kind text not null default 'tasks';
  alter table public.oauth_authorization_codes
    add column if not exists allowed_space_ids uuid[];

  alter table public.oauth_authorization_codes drop constraint if exists oauth_codes_resource_kind;
  alter table public.oauth_authorization_codes
    add constraint oauth_codes_resource_kind check (resource_kind in ('tasks', 'crm'));

  alter table public.oauth_authorization_codes drop constraint if exists oauth_codes_crm_spaces;
  alter table public.oauth_authorization_codes
    add constraint oauth_codes_crm_spaces check (
      (resource_kind = 'tasks' and allowed_space_ids is null)
      or (resource_kind = 'crm' and allowed_space_ids is not null and cardinality(allowed_space_ids) >= 1)
    );
end $$;

comment on column public.oauth_authorization_codes.resource_kind is
  '同意した口。tasks=/api/mcp（タスク等）・crm=/api/mcp/crm（営業データ）。OAuth の接続 1 本は口 1 つにだけ通す';
comment on column public.oauth_authorization_codes.allowed_space_ids is
  'resource_kind=crm のとき、同意画面で選んだ space（1 件以上）。引換券を替えるときに api_keys.allowed_space_ids へ写す';

-- ロールバック（節 1）:
--   alter table public.oauth_authorization_codes drop constraint if exists oauth_codes_crm_spaces;
--   alter table public.oauth_authorization_codes drop constraint if exists oauth_codes_resource_kind;
--   alter table public.oauth_authorization_codes drop column if exists allowed_space_ids;
--   alter table public.oauth_authorization_codes drop column if exists resource_kind;

-- =============================================================================
-- 節 2: api_keys の検査
--   OAuth で作った鍵（issued_via='oauth'）が営業データの印（crm_enabled）を持つなら、space の範囲
--   （allowed_space_ids）が 1 件以上あること。範囲の無い OAuth の CRM 鍵（＝本人がチェックを持つ全 space）を作らせない。
--   今ある行は印が全部 false なので、検査に落ちる行は無い。
-- =============================================================================

do $$
begin
  set local lock_timeout = '3s';
  lock table public.api_keys in access exclusive mode;

  alter table public.api_keys drop constraint if exists api_keys_oauth_crm_spaces;
  alter table public.api_keys
    add constraint api_keys_oauth_crm_spaces check (
      not (issued_via = 'oauth' and crm_enabled)
      or (allowed_space_ids is not null and cardinality(allowed_space_ids) >= 1)
    );
end $$;

-- ロールバック（節 2）: alter table public.api_keys drop constraint if exists api_keys_oauth_crm_spaces;

-- =============================================================================
-- 節 3: rpc_validate_oauth_token
--   返り値に crm_enabled（印）と issued_via を足す。列の並びは末尾に足すだけ（今の 7 列はそのまま）。
--   呼ぶのは packages/mcp-server/src/config.ts の resolveAuthContextFromOAuthToken だけ（名前で読む）。
--   returns table の形が変わるので drop → create。実行権は service_role だけに付け直す。
-- =============================================================================

drop function if exists public.rpc_validate_oauth_token(text);

create function public.rpc_validate_oauth_token(p_token_hash text)
returns table (
  org_id uuid,
  space_id uuid,
  key_id uuid,
  user_id uuid,
  scope text,
  allowed_space_ids uuid[],
  allowed_actions text[],
  crm_enabled boolean,
  issued_via text
)
language plpgsql
security definer
set search_path to 'public'
as $function$
begin
  return query
  select
    ak.org_id,
    ak.space_id,
    ak.id,
    ak.user_id,
    ak.scope,
    ak.allowed_space_ids,
    ak.allowed_actions,
    ak.crm_enabled,
    ak.issued_via
  from public.oauth_tokens ot
  join public.api_keys ak on ak.id = ot.api_key_id
  where ot.token_hash = p_token_hash
    and ot.kind = 'access'
    and ot.revoked_at is null
    and ot.expires_at > now()
    and ak.is_active = true
    and (ak.expires_at is null or ak.expires_at > now());

  -- 最後に使われた時刻を残す（放置された接続を片づけるため）
  update public.oauth_clients c
     set last_used_at = now()
    from public.oauth_tokens ot
   where ot.token_hash = p_token_hash
     and c.client_id = ot.client_id;
end;
$function$;

comment on function public.rpc_validate_oauth_token(text) is
  'OAuth の合鍵（控え）から鍵の行を引く（service_role だけ）。crm_enabled（営業データの印）と issued_via を返す。口ごとの判定（/api/mcp は印が真の OAuth 鍵を断り、/api/mcp/crm は印が偽の鍵を断る）は呼ぶ側';

revoke all on function public.rpc_validate_oauth_token(text) from public, anon, authenticated, service_role;
grant execute on function public.rpc_validate_oauth_token(text) to service_role;

-- ロールバック（節 3）: 前の定義（20260917210222_oauth_authorization_server.sql の 7 列）に戻す。
--   drop function if exists public.rpc_validate_oauth_token(text);
--   そのうえで 20260917210222 の節 5 の create or replace function と revoke / grant を流し直す。
