-- =============================================================================
-- CRM PR10b: 外の AI からの OAuth 接続（/api/mcp/crm）
--
--   節 1) oauth_authorization_codes に resource_kind・allowed_space_ids（同意で選んだ口と space を引換券に持たせる）
--   節 2) api_keys の検査（OAuth の鍵に営業データの印があるときは、space の範囲が必須）
--   節 3) rpc_validate_oauth_token の返り値に crm_enabled・issued_via を足す
--   節 4) rpc_api_key_set_crm_enabled: OAuth の鍵は印を付けるのも外すのも断る（印は作ったときから変わらない）
--   節 5) app_list_readable_crm_spaces: 本人が CRM を読める space を 1 回で返す（同意画面の N+1 をやめる）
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

-- =============================================================================
-- 節 4: rpc_api_key_set_crm_enabled（20261206142500_crm_mcp_read.sql の節 3 を置き換える）
--   OAuth で作られた鍵（issued_via が 'manual' 以外）は、付ける・外すの両方を 42501 で断る。
--   印は同意画面を通って作られたときから変わらない。外せると、営業データ用の OAuth の鍵が
--   タスクの口（/api/mcp。印が真の OAuth の鍵だけを断っている）に通ってしまう。外したいときは接続を取り消す。
--   手で発行した鍵（manual）は今までどおり、付けるときは鍵の範囲の space で CRM のチェックを持つこと・外すのは常に可。
--   他人の鍵と無い鍵は同じ 42501（鍵の有無を漏らさない）。
-- =============================================================================

create or replace function public.rpc_api_key_set_crm_enabled(p_key uuid, p_enabled boolean)
  returns void
  language plpgsql
  security definer
  set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_key public.api_keys%rowtype;
  v_ok boolean;
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;

  if p_enabled is null then
    raise exception 'enabled is required' using errcode = '22023';
  end if;

  if public.mfa_satisfied() is not true then
    raise exception 'mfa required' using errcode = '42501';
  end if;

  select * into v_key from public.api_keys k where k.id = p_key for update;
  if not found or v_key.user_id is distinct from v_uid then
    raise exception 'forbidden' using errcode = '42501';
  end if;

  -- OAuth の鍵の印は動かさない（付ける・外すの両方）。同意画面を通る口だけが作り、取り消しで止める
  if v_key.issued_via is distinct from 'manual' then
    raise exception 'oauth key not allowed' using errcode = '42501';
  end if;

  if p_enabled then
    if v_key.scope = 'space' then
      v_ok := v_key.space_id is not null
              and public.app_can_read_crm(v_key.space_id, v_key.org_id) is true;
    else
      select exists (
               select 1
                 from public.crm_space_access a
                where a.user_id = v_uid
                  and a.org_id = v_key.org_id
                  and (v_key.allowed_space_ids is null or a.space_id = any (v_key.allowed_space_ids))
                  and public.app_can_read_crm(a.space_id, a.org_id) is true
             )
        into v_ok;
    end if;

    if v_ok is not true then
      raise exception 'forbidden' using errcode = '42501';
    end if;
  end if;

  update public.api_keys set crm_enabled = p_enabled where id = p_key;
end;
$$;

comment on function public.rpc_api_key_set_crm_enabled(uuid, boolean) is
  '鍵の「営業データを扱う」の印を付け外しする（自分の鍵だけ・二要素認証済み）。手で発行した鍵（issued_via=manual）だけ。付けるときは鍵の範囲の space で CRM のチェックを持っていること。OAuth の鍵は付けるのも外すのも断る（印は作ったときから変わらない。外したいときは接続を取り消す）';

revoke all on function public.rpc_api_key_set_crm_enabled(uuid, boolean) from public, anon, authenticated, service_role;
grant execute on function public.rpc_api_key_set_crm_enabled(uuid, boolean) to authenticated;

-- ロールバック（節 4）: 20261206142500_crm_mcp_read.sql の節 3 の create or replace function と revoke / grant を流し直す。

-- =============================================================================
-- 節 5: app_list_readable_crm_spaces
--   本人（auth.uid()）が今 CRM を読める space を 1 回で返す。同意画面が space ごとに app_can_read_crm を呼ぶ
--   N+1 をやめるための関数。判定は app_can_read_crm と同じ（crm_space_access に行がある ＋ app_is_space_internal）。
--   上限 50 件（src/lib/mcp/oauth/consent.ts の MAX_CRM_CONSENT_SPACES と同じ値）。名前順。
--   引数を取らず auth.uid() だけで絞る（他人の分は引けない）。実行できるのは authenticated だけ。
-- =============================================================================

create or replace function public.app_list_readable_crm_spaces()
  returns table (space_id uuid, org_id uuid, name text)
  language sql
  stable
  security definer
  set search_path = public
as $$
  select s.id, s.org_id, s.name
    from public.crm_space_access a
    join public.spaces s on s.id = a.space_id and s.org_id = a.org_id
   where a.user_id = auth.uid()
     and public.app_is_space_internal(s.id, s.org_id)
   order by s.name, s.id
   limit 50;
$$;

comment on function public.app_list_readable_crm_spaces() is
  '本人（auth.uid()）が今 CRM を読める space（crm_space_access に行がある ＋ app_is_space_internal）を、id・org・名前つきで 1 回で返す（最大 50 件）。同意画面用';

revoke all on function public.app_list_readable_crm_spaces() from public, anon, authenticated, service_role;
grant execute on function public.app_list_readable_crm_spaces() to authenticated;

-- ロールバック（節 5）: drop function if exists public.app_list_readable_crm_spaces();
