-- =============================================================================
-- CRM PR20: Salesforce の接続（crm_sf_connections）と人の対応（crm_sf_user_map）
--
-- 仕様: .claude/handoffs/crm/crm-design.md（1-9）・.claude/handoffs/crm/pr20-sf-connection-decision.md（Fable 裁定）
--
-- crm_sf_connections（space ごとに 1 行）
--   持つもの: SF の組織 ID（18 桁）・instance_url・ログイン先・承認した SF ユーザー・暗号化した refresh token・つないだ人・状態。
--   アクセストークンは持たない（実行のたびに取り直す）。平文のトークンの列は作らない。
--   暗号と復号は src/lib/crm/sf/tokenStore.ts だけが、encrypt_system_secret / decrypt_system_secret（service role）で行う。
--   unique (org_id, sf_org_id): 1 つの SF 組織は、組織の中の 1 つの space にだけつなげる（別 space の重複は 23505 で断る）。
--   sf_org_id は 18 桁だけを受ける（15 桁と混ざると unique と「前と違えば断る」をすり抜けるため。コードで 18 桁にそろえる）。
--
-- crm_sf_user_map（space の中の TaskApp の人 ↔ SF のユーザー）
--
-- 権限（2 表とも）:
--   crm_attach を通す（RLS・標準の 4 ポリシー・mfa・crm_touch・change_log）。読めるのは CRM を読める人（app_can_read_crm）。
--   authenticated には、秘密でない列の select だけを列指定で grant する。insert / update / delete は grant しない
--   （ポリシーはあるが権限が無いので書けない）。書くのは service role のルート（つなぐ・切る・同期）だけ。
--   refresh_token_encrypted は authenticated に grant しない（select * も 42501 になる）。
--   トークンの列を返す definer 関数・ビューは作らない。Realtime の publication に入れない。
--   change_log では列名が encrypted で終わるので [redacted] になる。
--   conn_id・token_version・refresh_lock_until・refresh_lock_owner・refresh_sent_at（接続の識別子・Refresh Token Rotation の世代番号・借りの期限と持ち主）も authenticated に grant しない。
--
-- 冪等: create table if not exists・add column if not exists・制約は名前つき・crm_attach と grant は毎回やり直す。
-- 当て方: 新しい表を作るだけ。既存の表・行は変えない。migration とコードの順番は問わない（コードが先でも表が無いだけ）。
-- 不可逆な点: なし。
-- ロールバック:
--   drop table if exists public.crm_sf_user_map;
--   drop table if exists public.crm_sf_connections;
-- =============================================================================

do $$
begin
  set local lock_timeout = '3s';
  if to_regclass('public.crm_sf_connections') is not null then
    execute 'lock table public.crm_sf_connections in access exclusive mode';
  end if;
  if to_regclass('public.crm_sf_user_map') is not null then
    execute 'lock table public.crm_sf_user_map in access exclusive mode';
  end if;
end $$;


-- =============================================================================
-- 節 1: crm_sf_connections
-- =============================================================================

create table if not exists public.crm_sf_connections (
  space_id                uuid primary key,
  org_id                  uuid not null,
  sf_org_id               text not null,
  sf_user_id              text not null,
  instance_url            text not null,
  login_host              text not null,
  refresh_token_encrypted text not null,
  status                  text not null default 'active',
  last_error_code         text,
  connected_by            uuid references auth.users (id) on delete set null,
  connected_at            timestamptz not null default now(),
  updated_at              timestamptz not null default now(),
  updated_by              uuid references auth.users (id) on delete set null,
  constraint crm_sf_connections_space_fkey foreign key (space_id, org_id)
    references public.spaces (id, org_id) on delete cascade,
  constraint crm_sf_connections_org_sf_org_key unique (org_id, sf_org_id),
  constraint crm_sf_connections_status_check check (status in ('active', 'needs_reauth')),
  constraint crm_sf_connections_sf_org_id_check check (sf_org_id ~ '^00D[A-Za-z0-9]{15}$'),
  constraint crm_sf_connections_sf_user_id_check check (sf_user_id ~ '^005[A-Za-z0-9]{15}$'),
  constraint crm_sf_connections_instance_url_check
    check (instance_url ~ '^https://[a-z0-9-]+(\.[a-z0-9-]+)*\.salesforce\.com$'),
  constraint crm_sf_connections_login_host_check
    check (login_host ~ '^((login|test)\.salesforce\.com|[a-z0-9-]+(\.[a-z0-9-]+)?\.my\.salesforce\.com)$'),
  constraint crm_sf_connections_last_error_code_check
    check (last_error_code is null or last_error_code ~ '^[a-z_]{1,40}$'),
  constraint crm_sf_connections_token_check check (char_length(refresh_token_encrypted) > 0)
);

-- Salesforce の External Client App は Refresh Token Rotation が必須。古い refresh token を再利用すると最新のものまで失効する。
-- conn_id: 行を作るたびに新しく発行する識別子。切断のあとに作り直した行は token_version が 1 に戻るので、
--   条件付きの書き込みは conn_id と token_version の両方で絞る（つなぎ直しの update では conn_id を変えない）。
-- token_version: トークンを書き換えるたびに 1 増やす世代番号（暗号文を比較条件にしないため）。
-- refresh_lock_until / refresh_lock_owner: 更新を送る前に取る「借り」の期限と持ち主（同じ接続の更新を 1 本に絞る）。
-- どれも（refresh_sent_at も）authenticated に grant しない（下の列指定の grant に入れない）。
alter table public.crm_sf_connections add column if not exists conn_id uuid not null default gen_random_uuid();
alter table public.crm_sf_connections add column if not exists token_version bigint not null default 1;
alter table public.crm_sf_connections add column if not exists refresh_lock_until timestamptz;
alter table public.crm_sf_connections add column if not exists refresh_lock_owner uuid;
-- refresh_sent_at: SF へ更新を送る直前に付ける印（crm_sf_begin_refresh）。結果が分かったら外す。
--   印が残ったまま借りが切れた行は、結果の分からない世代なので、古いトークンを二度と送らず needs_reauth（refresh_unknown）にする。
alter table public.crm_sf_connections add column if not exists refresh_sent_at timestamptz;

-- 更新の「借り」を取る。期限は DB の now() で判定する（アプリの時計に依らない）。取れたら true。
--   送信の印（refresh_sent_at）がある行には借りを渡さない。印が残ったまま借りが切れた行は、
--   結果の分からない世代なので needs_reauth（refresh_unknown）にして false を返す。
-- service role のルートだけが呼ぶ。
create or replace function public.crm_sf_acquire_refresh_lock(
  p_space uuid, p_conn uuid, p_version bigint, p_owner uuid, p_seconds int
) returns boolean
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  n int;
begin
  if p_owner is null or p_seconds is null or p_seconds < 1 or p_seconds > 300 then
    raise exception 'invalid lock arguments';
  end if;
  update public.crm_sf_connections
     set status = 'needs_reauth',
         last_error_code = 'refresh_unknown',
         refresh_lock_until = null,
         refresh_lock_owner = null,
         refresh_sent_at = null
   where space_id = p_space
     and conn_id = p_conn
     and token_version = p_version
     and status = 'active'
     and refresh_sent_at is not null
     and (refresh_lock_until is null or refresh_lock_until < now());
  get diagnostics n = row_count;
  if n > 0 then
    return false;
  end if;
  update public.crm_sf_connections
     set refresh_lock_until = now() + make_interval(secs => p_seconds),
         refresh_lock_owner = p_owner
   where space_id = p_space
     and conn_id = p_conn
     and token_version = p_version
     and status = 'active'
     and refresh_sent_at is null
     and (refresh_lock_until is null or refresh_lock_until < now());
  get diagnostics n = row_count;
  return n = 1;
end;
$$;
revoke all on function public.crm_sf_acquire_refresh_lock(uuid, uuid, bigint, uuid, int) from public, anon, authenticated;
grant execute on function public.crm_sf_acquire_refresh_lock(uuid, uuid, bigint, uuid, int) to service_role;

-- SF へ送る直前に印（refresh_sent_at）を付ける。持ち主・世代・conn_id が合い、借りが DB の now() でまだ有効で、
-- 印が無く、active のときだけ true。SF へ送るのは true のときだけ。service role のルートだけが呼ぶ。
create or replace function public.crm_sf_begin_refresh(
  p_space uuid, p_conn uuid, p_version bigint, p_owner uuid
) returns boolean
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  n int;
begin
  update public.crm_sf_connections
     set refresh_sent_at = now()
   where space_id = p_space
     and conn_id = p_conn
     and token_version = p_version
     and status = 'active'
     and refresh_lock_owner = p_owner
     and refresh_lock_until > now()
     and refresh_sent_at is null;
  get diagnostics n = row_count;
  return n = 1;
end;
$$;
revoke all on function public.crm_sf_begin_refresh(uuid, uuid, bigint, uuid) from public, anon, authenticated;
grant execute on function public.crm_sf_begin_refresh(uuid, uuid, bigint, uuid) to service_role;

comment on table public.crm_sf_connections is
  'CRM の Salesforce の接続（space ごとに 1 行）。refresh_token_encrypted は authenticated に grant しない。書くのは service role のルートだけ';

select public.crm_attach('public.crm_sf_connections'::regclass, 'manage');

grant select (space_id, org_id, sf_org_id, sf_user_id, instance_url, login_host, status, last_error_code,
              connected_by, connected_at, updated_at, updated_by)
  on table public.crm_sf_connections to authenticated;
grant select, insert, update, delete on table public.crm_sf_connections to service_role;


-- =============================================================================
-- 節 2: crm_sf_user_map
-- =============================================================================

create table if not exists public.crm_sf_user_map (
  space_id    uuid not null,
  org_id      uuid not null,
  user_id     uuid not null references auth.users (id) on delete cascade,
  sf_user_id  text not null,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  updated_by  uuid references auth.users (id) on delete set null,
  constraint crm_sf_user_map_pkey primary key (space_id, user_id),
  constraint crm_sf_user_map_space_fkey foreign key (space_id, org_id)
    references public.spaces (id, org_id) on delete cascade,
  constraint crm_sf_user_map_sf_user_key unique (space_id, sf_user_id),
  constraint crm_sf_user_map_sf_user_id_check check (sf_user_id ~ '^005[A-Za-z0-9]{15}$')
);

comment on table public.crm_sf_user_map is
  'CRM の Salesforce 同期: space の中の TaskApp の人と SF のユーザーの対応。書くのは service role のルートだけ';

select public.crm_attach('public.crm_sf_user_map'::regclass, 'manage');

grant select (space_id, org_id, user_id, sf_user_id, created_at, updated_at, updated_by)
  on table public.crm_sf_user_map to authenticated;
grant select, insert, update, delete on table public.crm_sf_user_map to service_role;


-- =============================================================================
-- 節 3: カタログの確認
-- =============================================================================

select public.crm_assert_catalog();
