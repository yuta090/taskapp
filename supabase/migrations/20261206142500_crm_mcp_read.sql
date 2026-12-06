-- =============================================================================
-- CRM PR10a: SF 形式の MCP / CLI（読むだけ）のための鍵の判定
--
--   節 1) api_keys.crm_enabled（「営業データを扱う」の印。既定は false）
--   節 2) crm_authorize（鍵・人・space・操作を1回で確かめる。service_role だけが呼べる）
--   節 3) rpc_api_key_set_crm_enabled（印を付け外しする。付けられるのは、その space にチェックがある本人だけ）
--
--   第1層の mcp_authorize は変えない（定義を md5 で固定している）。CRM のツールは、mcp_authorize のあとに
--   crm_authorize を必ず呼ぶ（第2層）。crm_authorize は service_role（auth.uid() が null）で呼ばれるので、
--   auth.uid() を読む app_can_read_crm / app_is_space_internal は使わず、p_user_id で同じ判定を書き直している。
--
-- 冪等: add column if not exists / create or replace。権限は毎回 revoke → grant をやり直す。
-- =============================================================================

-- =============================================================================
-- 節 1: api_keys.crm_enabled
--   既存の鍵は全部 false（CRM は使えない）。書き換えは節 3 の RPC だけ（authenticated は api_keys に書けない）。
-- =============================================================================

do $$
begin
  set local lock_timeout = '3s';
  lock table public.api_keys in access exclusive mode;
  alter table public.api_keys add column if not exists crm_enabled boolean not null default false;
end $$;

comment on column public.api_keys.crm_enabled is
  '「営業データを扱う」の印。true の鍵だけ CRM の MCP / CLI（crm_describe・crm_query）が使える。付け外しは rpc_api_key_set_crm_enabled';

-- ロールバック（節 1）: alter table public.api_keys drop column if exists crm_enabled;

-- =============================================================================
-- 節 2: crm_authorize
--   戻り値: jsonb { allowed: boolean, reason: text, can_write: boolean }
--   reason は短い英語の符号（呼ぶ側が日本語にする）:
--     bad_action / user_required / key_invalid / user_mismatch / key_not_crm / action_not_allowed /
--     space_not_allowed / not_internal / no_crm_access / read_only
--   確かめる順番は下のとおり。1つでも外れたら、そこで allowed=false を返す。
-- =============================================================================

create or replace function public.crm_authorize(
  p_key_id uuid,
  p_user_id uuid,
  p_space_id uuid,
  p_action text
)
  returns jsonb
  language plpgsql
  stable
  security definer
  set search_path = public
as $$
declare
  v_key public.api_keys%rowtype;
  v_org uuid;
  v_write boolean;
begin
  if p_action is null or p_action not in ('read', 'write') then
    return jsonb_build_object('allowed', false, 'reason', 'bad_action', 'can_write', false);
  end if;

  if p_user_id is null or p_key_id is null or p_space_id is null then
    return jsonb_build_object('allowed', false, 'reason', 'user_required', 'can_write', false);
  end if;

  select * into v_key from public.api_keys k where k.id = p_key_id;
  if not found
     or v_key.is_active is not true
     or (v_key.expires_at is not null and v_key.expires_at <= now()) then
    return jsonb_build_object('allowed', false, 'reason', 'key_invalid', 'can_write', false);
  end if;

  -- 鍵の持ち主（user_id）と、呼んだ人が同じであること（mcp_authorize と同じく、発行した本人 created_by でもあること）。持ち主のいない鍵は CRM に使えない
  if v_key.user_id is null or v_key.user_id <> p_user_id or v_key.user_id is distinct from v_key.created_by then
    return jsonb_build_object('allowed', false, 'reason', 'user_mismatch', 'can_write', false);
  end if;

  if v_key.crm_enabled is not true then
    return jsonb_build_object('allowed', false, 'reason', 'key_not_crm', 'can_write', false);
  end if;

  if not (p_action = any (v_key.allowed_actions)) then
    return jsonb_build_object('allowed', false, 'reason', 'action_not_allowed', 'can_write', false);
  end if;

  -- space は鍵の組織のもの。space の鍵はその space だけ。allowed_space_ids があれば、その中だけ
  select s.org_id into v_org from public.spaces s where s.id = p_space_id;
  if v_org is null or v_org <> v_key.org_id
     or (v_key.scope = 'space' and v_key.space_id is distinct from p_space_id)
     or (v_key.allowed_space_ids is not null and not (p_space_id = any (v_key.allowed_space_ids))) then
    return jsonb_build_object('allowed', false, 'reason', 'space_not_allowed', 'can_write', false);
  end if;

  -- 今も社内であること（組織の役割が owner / admin / member で、space の役割が client / vendor でない）
  if not exists (
       select 1 from public.org_memberships m
        where m.org_id = v_org and m.user_id = p_user_id and m.role in ('owner', 'admin', 'member')
     )
     or exists (
       select 1 from public.space_memberships sm
        where sm.space_id = p_space_id and sm.user_id = p_user_id and sm.role in ('client', 'vendor')
     ) then
    return jsonb_build_object('allowed', false, 'reason', 'not_internal', 'can_write', false);
  end if;

  -- その space の CRM にチェックがあること（書くなら編集のチェック）
  select a.can_write into v_write
    from public.crm_space_access a
   where a.space_id = p_space_id and a.org_id = v_org and a.user_id = p_user_id;
  if not found then
    return jsonb_build_object('allowed', false, 'reason', 'no_crm_access', 'can_write', false);
  end if;
  if p_action = 'write' and v_write is not true then
    return jsonb_build_object('allowed', false, 'reason', 'read_only', 'can_write', false);
  end if;

  return jsonb_build_object('allowed', true, 'reason', 'ok', 'can_write', v_write);
end;
$$;

comment on function public.crm_authorize(uuid, uuid, uuid, text) is
  'CRM の MCP / CLI の第2層の判定（service_role だけ）。鍵が有効・crm_enabled・持ち主一致・space の範囲・今も社内・crm_space_access のチェックを確かめる';

revoke all on function public.crm_authorize(uuid, uuid, uuid, text) from public, anon, authenticated, service_role;
grant execute on function public.crm_authorize(uuid, uuid, uuid, text) to service_role;

-- ロールバック（節 2）: drop function if exists public.crm_authorize(uuid, uuid, uuid, text);

-- =============================================================================
-- 節 3: rpc_api_key_set_crm_enabled
--   自分の鍵だけ。付けるとき（p_enabled = true）は、その鍵の範囲の space のどれかで CRM のチェックを持っていること
--   （space の鍵はその space、組織・ユーザーの鍵は allowed_space_ids があればその中、無ければ組織の全 space）。
--   外すときはチェックを問わない（自分の鍵なら外せる）。
--   他人の鍵と、無い鍵は同じ 42501（鍵の有無を漏らさない）。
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

  if p_enabled then
    -- OAuth で作られた鍵（外部チャットの接続）には、この画面の口から付けない。
    -- OAuth の鍵の CRM 化は別の口（同意画面を通す /api/mcp/crm）で行う。外すのは常に許す
    if v_key.issued_via is distinct from 'manual' then
      raise exception 'oauth key not allowed' using errcode = '42501';
    end if;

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
  '鍵の「営業データを扱う」の印を付け外しする（自分の鍵だけ・二要素認証済み）。付けるときは、手で発行した鍵（issued_via=manual）で、鍵の範囲の space で CRM のチェックを持っていること。OAuth の鍵には付けられない（外すのは可）';

revoke all on function public.rpc_api_key_set_crm_enabled(uuid, boolean) from public, anon, authenticated, service_role;
grant execute on function public.rpc_api_key_set_crm_enabled(uuid, boolean) to authenticated;

-- ロールバック（節 3）: drop function if exists public.rpc_api_key_set_crm_enabled(uuid, boolean);
