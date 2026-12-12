-- =============================================================================
-- CRM PR21b: Salesforce 取り込みの確定・書き込み・links・読むだけのトリガー
--
-- 仕様: .claude/handoffs/crm/pr21b-apply-design.md（第5版）・pr21-sf-import-decision.md（Fable 裁定）
--
-- 節:
--   0) ロック
--   1) sf_id の一意制約を先頭 15 桁にする（取引先・責任者）
--   2) crm_sf_links（SF の行と TaskApp の行のつながり）と監査で base を伏せる
--   3) crm_sf_apply_ctx（書き込み中の印。読むだけのトリガーを通す）
--   4) 設定・実行・接続に足す列と、接続が変わったときに確定を外すトリガー
--   5) rpc_crm_sf_save_settings を直す（排他・revision・新しい承認の列も外す）
--   6) rpc_crm_sf_confirm（確定）
--   7) zz_crm_sf_guard（読むだけのトリガー）
--   8) crm_sf_apply（書き込み）
--   9) 実行の取り出し（claim）
--  10) カタログの確認
--
-- ロックの順番（確定・書き込み・設定の保存で共通）:
--   advisory crm_sf:<space> → advisory crm_import:<space>:Account → crm_import:<space>:Contact → 接続の行 → 設定の行
--   接続の差し替え・切断は、接続の行 → （トリガーで）設定の行 の順になり、上とそろう。
--
-- 冪等: 列は add column if not exists・関数とトリガーは create or replace・制約は名前つき。
-- 当て方: 先頭で関係する表を access exclusive でロックする（3 秒待って取れなければ止まる。何も変わらないので流し直す）。
--   1) の一意インデックスは、本番に先頭 15 桁が重なる行があると作れずに止まる。流す前に確かめる。
-- 不可逆な点: なし（列・表・関数を足し、一意インデックスを替えるだけ）。
-- ロールバック: 末尾の「ロールバック」節。
-- =============================================================================

do $$
declare
  v_name text;
begin
  set local lock_timeout = '3s';
  foreach v_name in array array['crm_accounts', 'crm_contacts', 'crm_activities', 'crm_custom_field_defs',
                                'crm_sf_connections', 'crm_sf_sync_settings', 'crm_sf_sync_runs', 'crm_sf_links'] loop
    if to_regclass('public.' || v_name) is not null then
      execute format('lock table public.%I in access exclusive mode', v_name);
    end if;
  end loop;
end $$;


-- =============================================================================
-- 節 1: sf_id の一意制約を先頭 15 桁にする
--   15 桁と 18 桁で同じ SF のレコードを指す行を 2 行作れなくする（大文字小文字は区別したまま）。
-- =============================================================================

--   式は 20261206160000_crm_mcp_write.sql 節 6 の照合（crm_upsert・rpc_crm_import）と同じ:
--   15・18 桁の値は先頭 15 桁、それ以外の値（SF の ID ではない）は値のまま比べる。
--   同じ式の索引（*_space_sf_id15_idx）はこの一意キーに置き換わるので消す。
create unique index if not exists crm_accounts_space_sf_id15_key
  on public.crm_accounts (space_id, (case when length(sf_id) in (15, 18) then left(sf_id, 15) else sf_id end)) where sf_id is not null;
drop index if exists public.crm_accounts_space_sf_id_key;
drop index if exists public.crm_accounts_space_sf_id15_idx;

create unique index if not exists crm_contacts_space_sf_id15_key
  on public.crm_contacts (space_id, (case when length(sf_id) in (15, 18) then left(sf_id, 15) else sf_id end)) where sf_id is not null;
drop index if exists public.crm_contacts_space_sf_id_key;
drop index if exists public.crm_contacts_space_sf_id15_idx;


-- =============================================================================
-- 節 2: crm_sf_links
--   1 行の TaskApp の行に links は 1 本（主キー）。1 つの SF の ID は space で 1 本（一意）。
--   書くのは crm_sf_apply（definer）だけ。DML は誰にも付けない。authenticated は base 以外を読める（manage の RLS）。
--   base: 前回そろえた SF の値（承認した SF の項目名だけ）。監査（change_log）では伏せる。
-- =============================================================================

create table if not exists public.crm_sf_links (
  space_id      uuid not null,
  org_id        uuid not null,
  sf_org_id     text not null,
  sobject       text not null,
  local_id      uuid not null,
  sf_id         text not null,
  base          jsonb not null default '{}'::jsonb,
  sf_modstamp   timestamptz,
  sf_deleted    boolean not null default false,
  pending_refs  jsonb not null default '{}'::jsonb,
  last_error    text,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  updated_by    uuid references auth.users (id) on delete set null,
  constraint crm_sf_links_pkey primary key (space_id, sobject, local_id),
  constraint crm_sf_links_sf_id_key unique (space_id, sf_id),
  constraint crm_sf_links_space_fkey foreign key (space_id, org_id)
    references public.spaces (id, org_id) on delete cascade,
  constraint crm_sf_links_sf_org_id_check check (sf_org_id ~ '^00D[A-Za-z0-9]{15}$'),
  constraint crm_sf_links_sobject_check check (sobject in ('Account', 'Contact')),
  constraint crm_sf_links_sf_id_check check (sf_id ~ '^[A-Za-z0-9]{18}$'),
  constraint crm_sf_links_base_check check (jsonb_typeof(base) = 'object'),
  constraint crm_sf_links_pending_check check (jsonb_typeof(pending_refs) = 'object'),
  constraint crm_sf_links_last_error_check check (last_error is null or last_error ~ '^[a-z_]{1,40}$')
);

comment on table public.crm_sf_links is
  'CRM の Salesforce 同期: SF の行と TaskApp の行（取引先・責任者）のつながり。書くのは crm_sf_apply だけ';

create index if not exists crm_sf_links_local_idx on public.crm_sf_links (space_id, local_id);
create index if not exists crm_sf_links_pending_idx on public.crm_sf_links (space_id, sobject)
  where pending_refs <> '{}'::jsonb;

select public.crm_attach('public.crm_sf_links'::regclass, 'manage');
-- 読み取りも manage の人だけ（標準の select は CRM を読める人全員）
drop policy if exists crm_sf_links_select on public.crm_sf_links;
create policy crm_sf_links_select on public.crm_sf_links for select to authenticated
  using (public.app_can_read_crm(space_id, org_id) and public.app_can_manage_crm(space_id, org_id));

revoke all on table public.crm_sf_links from public, anon, authenticated, service_role;
grant select (space_id, org_id, sf_org_id, sobject, local_id, sf_id, sf_modstamp, sf_deleted, pending_refs,
              last_error, created_at, updated_at, updated_by)
  on table public.crm_sf_links to authenticated;
grant select on table public.crm_sf_links to service_role;

-- 参照の整合: local_id の行が同じ space の該当する表にあり、その行を for key share でロックできること
create or replace function public.crm_sf_links_check_local()
  returns trigger
  language plpgsql
  security definer
  set search_path = public, pg_temp
as $$
begin
  if new.sobject = 'Account' then
    perform 1 from public.crm_accounts a where a.id = new.local_id and a.space_id = new.space_id for key share;
  else
    perform 1 from public.crm_contacts c where c.id = new.local_id and c.space_id = new.space_id for key share;
  end if;
  if not found then
    raise exception 'crm_sf_links: local row not found' using errcode = '23503';
  end if;
  return null;
end;
$$;

revoke all on function public.crm_sf_links_check_local() from public, anon, authenticated, service_role;

drop trigger if exists crm_sf_links_check_local on public.crm_sf_links;
create constraint trigger crm_sf_links_check_local
  after insert or update of local_id, sobject, space_id on public.crm_sf_links
  for each row execute function public.crm_sf_links_check_local();

-- 取引先・責任者の行が消えたら、その行の links も消す
create or replace function public.crm_sf_links_drop_local()
  returns trigger
  language plpgsql
  security definer
  set search_path = public, pg_temp
as $$
begin
  delete from public.crm_sf_links l
   where l.space_id = old.space_id
     and l.sobject = case tg_table_name when 'crm_accounts' then 'Account' else 'Contact' end
     and l.local_id = old.id;
  return null;
end;
$$;

revoke all on function public.crm_sf_links_drop_local() from public, anon, authenticated, service_role;

create or replace trigger crm_sf_links_drop_local after delete on public.crm_accounts
  for each row execute function public.crm_sf_links_drop_local();
create or replace trigger crm_sf_links_drop_local after delete on public.crm_contacts
  for each row execute function public.crm_sf_links_drop_local();

-- 監査で base を伏せる（変換前の SF の値が入るため）。中身は 20260926091821_change_log.sql と同じで、(b) の一覧に 1 行足しただけ
create or replace function public.change_log_redact(p_table text, p_row jsonb, p_op char)
  returns jsonb
  language plpgsql
  immutable
  set search_path = pg_catalog, public
as $$
declare
  v_out jsonb := '{}'::jsonb;
  v_key text;
  v_val jsonb;
  v_new jsonb;
  v_text text;
begin
  if p_row is null or jsonb_typeof(p_row) <> 'object' then
    return public.change_log_redact_value(p_row);
  end if;

  for v_key, v_val in select key, value from jsonb_each(p_row)
  loop
    if v_val = 'null'::jsonb then
      v_new := v_val;

    -- (a) 列名の形 / (b) 表ごとの明示の一覧
    elsif public.change_log_is_secret_key(v_key) or (p_table, v_key) in (
      ('api_keys', 'key_hash'),
      ('channel_accounts', 'credentials_encrypted'),
      ('crm_sf_links', 'base'),
      ('integration_connections', 'access_token'),
      ('integration_connections', 'access_token_encrypted'),
      ('integration_connections', 'refresh_token'),
      ('integration_connections', 'refresh_token_encrypted'),
      ('integration_sinks', 'secret_encrypted'),
      ('invites', 'token'),
      ('org_ai_config', 'api_key_encrypted'),
      ('slack_workspaces', 'bot_token_encrypted')
    ) then
      v_new := '"[redacted]"'::jsonb;

    -- (c) 大きい本文（元の値の長さと md5）
    elsif p_op in ('I', 'U') and (p_table, v_key) in (
      ('wiki_pages', 'body'),
      ('meetings', 'minutes_md'),
      ('meetings', 'summary_body'),
      ('meeting_transcripts', 'raw_text'),
      ('meeting_transcripts', 'normalized_text'),
      ('meeting_drafts', 'draft_json'),
      ('blog_posts', 'body_md')
    ) then
      v_text := case when jsonb_typeof(v_val) = 'string' then v_val #>> '{}' else v_val::text end;
      v_new := jsonb_build_object('len', length(v_text), 'md5', md5(v_text));

    else
      v_new := public.change_log_redact_value(v_val);
      -- webhook の送り先 URL（integration_sinks.config の url）は、それ自体が合言葉を含むことがある
      if p_table = 'integration_sinks' and v_key = 'config' and jsonb_typeof(v_new) = 'object' and v_new ? 'url' then
        v_new := jsonb_set(v_new, '{url}', '"[redacted]"'::jsonb);
      end if;
    end if;

    v_out := v_out || jsonb_build_object(v_key, v_new);
  end loop;

  return v_out;
end;
$$;

revoke all on function public.change_log_redact(text, jsonb, char) from public, anon, authenticated;


-- =============================================================================
-- 節 3: crm_sf_apply_ctx（書き込み中の印）
--   crm_sf_apply が書く前に txid_current() の行を入れ、終わる前に消す。読むだけのトリガーは、
--   いまのトランザクションと space が一致する行があるときだけ通す。DML は誰にも付けない（definer の関数だけが書く）。
-- =============================================================================

create table if not exists public.crm_sf_apply_ctx (
  txid        bigint primary key,
  run_id      uuid not null,
  space_id    uuid not null,
  org_id      uuid not null,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  updated_by  uuid references auth.users (id) on delete set null,
  constraint crm_sf_apply_ctx_space_fkey foreign key (space_id, org_id)
    references public.spaces (id, org_id) on delete cascade
);

comment on table public.crm_sf_apply_ctx is
  'CRM の Salesforce 同期: crm_sf_apply が書いている間だけある印（同じトランザクションの中で入れて消す）。誰にも DML を付けない';

select public.crm_attach('public.crm_sf_apply_ctx'::regclass, 'manage');
revoke all on table public.crm_sf_apply_ctx from public, anon, authenticated, service_role;


-- =============================================================================
-- 節 4: 設定・実行・接続に足す列
-- =============================================================================

alter table public.crm_sf_sync_settings add column if not exists revision int not null default 0;
alter table public.crm_sf_sync_settings add column if not exists approved_run_id uuid;
alter table public.crm_sf_sync_settings add column if not exists approved_map jsonb;
alter table public.crm_sf_sync_settings add column if not exists approved_generation int;
alter table public.crm_sf_sync_settings add column if not exists paused_at timestamptz;
alter table public.crm_sf_sync_settings add column if not exists retry_ids jsonb not null default '{}'::jsonb;
-- 確定し直したあとの次の 1 回だけ、安全弁の判定を飛ばす（安全弁で止まった同期を、確定し直して再開できるように）。
-- rpc_crm_sf_confirm が true にし、crm_sf_apply が done にしたとき false に戻す。画面には読ませず・書かせない（下の grant select に入れない）
alter table public.crm_sf_sync_settings add column if not exists valve_bypass_once boolean not null default false;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'crm_sf_sync_settings_retry_check') then
    alter table public.crm_sf_sync_settings add constraint crm_sf_sync_settings_retry_check
      check (jsonb_typeof(retry_ids) = 'object');
  end if;
  if not exists (select 1 from pg_constraint where conname = 'crm_sf_sync_settings_approved_map_check') then
    alter table public.crm_sf_sync_settings add constraint crm_sf_sync_settings_approved_map_check
      check (approved_map is null or jsonb_typeof(approved_map) = 'object');
  end if;
end $$;

grant select (revision, approved_run_id, approved_map, approved_generation, paused_at)
  on table public.crm_sf_sync_settings to authenticated;

alter table public.crm_sf_sync_runs add column if not exists settings_revision int;
alter table public.crm_sf_sync_runs add column if not exists logic_version int;
alter table public.crm_sf_sync_runs add column if not exists claim_token uuid;
alter table public.crm_sf_sync_runs add column if not exists resolved_map jsonb;
alter table public.crm_sf_sync_runs add column if not exists generation int;
-- 書き込みを終えた実行者（送り直しで結果を返すのは、この人にだけ）
alter table public.crm_sf_sync_runs add column if not exists applied_by uuid;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'crm_sf_sync_runs_resolved_map_check') then
    alter table public.crm_sf_sync_runs add constraint crm_sf_sync_runs_resolved_map_check
      check (resolved_map is null or jsonb_typeof(resolved_map) = 'object');
  end if;
end $$;

grant select (settings_revision, logic_version, generation) on table public.crm_sf_sync_runs to authenticated;

-- 画面の「最後の予行」「最後の同期」と cron は、space・組織・mode ごとの最新 1 件を読む。
-- 同期は 15 分ごとに行が増えるので、mode まで入れた索引で、たまにしか走らない予行の 1 件目へ直接届くようにする
create index if not exists crm_sf_sync_runs_space_org_mode_created_idx
  on public.crm_sf_sync_runs (space_id, sf_org_id, mode, created_at desc);

alter table public.crm_sf_connections add column if not exists generation int not null default 1;
grant select (generation) on table public.crm_sf_connections to authenticated;

-- 予行・書き込みの照合の版。予行の作りを変えたら上げる（古い予行の run では確定できなくなる）。TS の SF_LOGIC_VERSION と同じ値
create or replace function public.crm_sf_logic_version()
  returns int
  language sql
  immutable
  set search_path = pg_catalog
as $$ select 2 $$;

revoke all on function public.crm_sf_logic_version() from public, anon, authenticated, service_role;
grant execute on function public.crm_sf_logic_version() to service_role;

-- 実行の記録を作るとき、設定の revision と接続の世代を DB が入れる（TS の値は使わない）
create or replace function public.crm_sf_runs_stamp()
  returns trigger
  language plpgsql
  security definer
  set search_path = public, pg_temp
as $$
begin
  new.settings_revision := (select s.revision from public.crm_sf_sync_settings s where s.space_id = new.space_id);
  new.generation := (select c.generation from public.crm_sf_connections c where c.space_id = new.space_id);
  new.claim_token := null;
  return new;
end;
$$;

revoke all on function public.crm_sf_runs_stamp() from public, anon, authenticated, service_role;

create or replace trigger crm_sf_runs_stamp before insert on public.crm_sf_sync_runs
  for each row execute function public.crm_sf_runs_stamp();

-- revision・世代・claim_token は、作ったあと TS から書き換えさせない（claim は crm_sf_claim_run だけが入れる）
create or replace function public.crm_sf_runs_freeze()
  returns trigger
  language plpgsql
  set search_path = public, pg_temp
as $$
begin
  if new.settings_revision is distinct from old.settings_revision
     or new.generation is distinct from old.generation
     or (new.claim_token is distinct from old.claim_token and current_setting('crm_sf.claiming', true) is distinct from 'on') then
    raise exception 'crm_sf_sync_runs: settings_revision / generation / claim_token cannot be changed' using errcode = '42501';
  end if;
  return new;
end;
$$;

revoke all on function public.crm_sf_runs_freeze() from public, anon, authenticated, service_role;

create or replace trigger crm_sf_runs_freeze before update on public.crm_sf_sync_runs
  for each row execute function public.crm_sf_runs_freeze();

-- 接続の世代: OAuth で作る・差し替える（connected_at・sf_user_id・connected_by が変わる）たびに 1 足す。
--   トークンの更新では変えない。世代は DB だけが決める（TS からの値は捨てる）
create or replace function public.crm_sf_connections_generation()
  returns trigger
  language plpgsql
  set search_path = public, pg_temp
as $$
begin
  if tg_op = 'INSERT' then
    new.generation := 1;
  elsif new.connected_at is distinct from old.connected_at
        or new.sf_user_id is distinct from old.sf_user_id
        or new.connected_by is distinct from old.connected_by then
    new.generation := old.generation + 1;
  else
    new.generation := old.generation;
  end if;
  return new;
end;
$$;

revoke all on function public.crm_sf_connections_generation() from public, anon, authenticated, service_role;

create or replace trigger crm_sf_connections_generation before insert or update on public.crm_sf_connections
  for each row execute function public.crm_sf_connections_generation();

-- 接続が変わったら確定を外す。insert / delete（組織が変わりうる）ではカーソルと retry_ids も空にする。
--   locked_columns は消さない（読むだけのトリガーが使う）
create or replace function public.crm_sf_connections_unconfirm()
  returns trigger
  language plpgsql
  security definer
  set search_path = public, pg_temp
as $$
declare
  v_space uuid := coalesce(new.space_id, old.space_id);
  v_reset boolean := tg_op in ('INSERT', 'DELETE');
begin
  update public.crm_sf_sync_settings s
     set state = 'unconfirmed',
         approved_by = null,
         approved_at = null,
         approved_fingerprint = null,
         approved_run_id = null,
         approved_map = null,
         approved_generation = null,
         cursors = case when v_reset then '{}'::jsonb else s.cursors end,
         retry_ids = case when v_reset then '{}'::jsonb else s.retry_ids end
   where s.space_id = v_space;
  return null;
end;
$$;

revoke all on function public.crm_sf_connections_unconfirm() from public, anon, authenticated, service_role;

create or replace trigger crm_sf_connections_unconfirm_ins after insert or delete on public.crm_sf_connections
  for each row execute function public.crm_sf_connections_unconfirm();
create or replace trigger crm_sf_connections_unconfirm_upd after update on public.crm_sf_connections
  for each row when (old.generation is distinct from new.generation)
  execute function public.crm_sf_connections_unconfirm();


-- =============================================================================
-- 節 5: rpc_crm_sf_save_settings を直す
--   21a からの変更: 排他のロック（節 0 の順番）・設定が変わったら revision を 1 足す・新しい承認の列も外す。
-- =============================================================================

-- 排他のロックを順番どおりに取る（advisory 3 つ）。接続と設定の行は呼び出し側が取る
create or replace function public.crm_sf_lock_space(p_space uuid)
  returns void
  language plpgsql
  set search_path = pg_catalog, pg_temp
as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('crm_sf:' || p_space::text, 0));
  perform pg_advisory_xact_lock(hashtextextended('crm_import:' || p_space::text || ':Account', 0));
  perform pg_advisory_xact_lock(hashtextextended('crm_import:' || p_space::text || ':Contact', 0));
end;
$$;

revoke all on function public.crm_sf_lock_space(uuid) from public, anon, authenticated, service_role;

create or replace function public.rpc_crm_sf_save_settings(
  p_space uuid,
  p_direction text,
  p_objects jsonb,
  p_field_map jsonb,
  p_conflict_winner text
) returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_org uuid;
  v_old public.crm_sf_sync_settings%rowtype;
  v_exists boolean;
  v_changed boolean := false;
  v_cursors jsonb;
  v_obj text;
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;

  select s.org_id into v_org from public.spaces s where s.id = p_space;

  if v_org is null
     or public.app_can_manage_crm(p_space, v_org) is not true
     or public.app_can_write_crm(p_space, v_org) is not true then
    raise exception 'forbidden' using errcode = '42501';
  end if;

  if public.mfa_satisfied() is not true then
    raise exception 'mfa required' using errcode = '42501';
  end if;

  -- 入力の形。ルート（src/lib/crm/sf-sync/settings.ts の parseSettingsInput）と同じ規則
  if p_direction is distinct from 'import' then
    raise exception 'direction not supported' using errcode = '22023';
  end if;
  if p_conflict_winner is null or p_conflict_winner not in ('salesforce', 'taskapp') then
    raise exception 'invalid conflict_winner' using errcode = '22023';
  end if;
  if p_objects is null or jsonb_typeof(p_objects) <> 'array'
     or jsonb_array_length(p_objects) < 1 or jsonb_array_length(p_objects) > 2
     or exists (select 1 from jsonb_array_elements(p_objects) e
                 where jsonb_typeof(e) <> 'string' or (e #>> '{}') not in ('Account', 'Contact'))
     or (select count(distinct e #>> '{}') from jsonb_array_elements(p_objects) e) <> jsonb_array_length(p_objects) then
    raise exception 'invalid objects' using errcode = '22023';
  end if;
  if p_field_map is null or jsonb_typeof(p_field_map) <> 'object'
     or exists (select 1 from jsonb_object_keys(p_field_map) k where not p_objects @> to_jsonb(k::text)) then
    raise exception 'invalid field_map' using errcode = '22023';
  end if;
  for v_obj in select e #>> '{}' from jsonb_array_elements(p_objects) e loop
    if jsonb_typeof(p_field_map -> v_obj) is distinct from 'array'
       or jsonb_array_length(p_field_map -> v_obj) > 200
       or exists (select 1 from jsonb_array_elements(p_field_map -> v_obj) e
                   where jsonb_typeof(e) <> 'string' or (e #>> '{}') !~ '^[A-Za-z][A-Za-z0-9_]{0,79}$')
       or (select count(distinct e #>> '{}') from jsonb_array_elements(p_field_map -> v_obj) e)
            <> jsonb_array_length(p_field_map -> v_obj)
       or not (p_field_map -> v_obj) @> to_jsonb(case v_obj when 'Account' then 'Name' else 'LastName' end) then
      raise exception 'invalid field_map' using errcode = '22023';
    end if;
  end loop;

  -- 確定・書き込みと直列にする（節 0 の順番）
  perform public.crm_sf_lock_space(p_space);

  -- つながっていない space には保存しない
  perform 1 from public.crm_sf_connections c where c.space_id = p_space and c.org_id = v_org for share;
  if not found then
    raise exception 'not connected' using errcode = 'P0002';
  end if;

  select * into v_old from public.crm_sf_sync_settings where space_id = p_space for update;
  v_exists := found;

  if not v_exists then
    insert into public.crm_sf_sync_settings
      (space_id, org_id, direction, objects, field_map, conflict_winner, state, updated_by, revision)
    values (p_space, v_org, p_direction, p_objects, p_field_map, p_conflict_winner, 'unconfirmed', v_uid, 1);
    return false;
  end if;

  v_changed := v_old.direction is distinct from p_direction
            or v_old.objects is distinct from p_objects
            or v_old.field_map is distinct from p_field_map
            or v_old.conflict_winner is distinct from p_conflict_winner;

  if not v_changed then
    return false;
  end if;

  -- 項目の対応が変わったオブジェクトは、カーソルを最初に戻す
  v_cursors := v_old.cursors;
  for v_obj in select o from unnest(array['Account', 'Contact']) o loop
    if (v_old.field_map -> v_obj) is distinct from (p_field_map -> v_obj) then
      v_cursors := v_cursors - v_obj;
    end if;
  end loop;

  update public.crm_sf_sync_settings
     set direction = p_direction,
         objects = p_objects,
         field_map = p_field_map,
         conflict_winner = p_conflict_winner,
         cursors = v_cursors,
         revision = v_old.revision + 1,
         approved_by = null,
         approved_at = null,
         approved_fingerprint = null,
         approved_run_id = null,
         approved_map = null,
         approved_generation = null,
         state = 'unconfirmed',
         updated_by = v_uid
   where space_id = p_space;
  return true;
end;
$$;

comment on function public.rpc_crm_sf_save_settings(uuid, text, jsonb, jsonb, text) is
  'CRM の Salesforce 同期の設定を保存する（付けられる人・編集のチェックあり・二要素認証済み）。21a は取り込みだけ。変えたら revision を足して確定を外す。戻り値は確定を外したか';

revoke all on function public.rpc_crm_sf_save_settings(uuid, text, jsonb, jsonb, text) from public, anon, authenticated, service_role;
grant execute on function public.rpc_crm_sf_save_settings(uuid, text, jsonb, jsonb, text) to authenticated;


-- =============================================================================
-- 節 6: rpc_crm_sf_confirm（確定）
--   対応表（approved_map / resolved_map）の形:
--     {"Account": {"columns": [...], "custom": [{"key", "def_id", "type"}], "refs": [...], "sf_fields": [...]}, "Contact": {...}}
--   columns・refs は下の一覧の列だけ。sf_fields は SF の API 名の形。
-- =============================================================================

-- 取り込みで書ける列（値）。参照の列（parent_id / account_id）は refs、sf_id・custom_fields は別に扱う
create or replace function public.crm_sf_value_columns(p_obj text)
  returns text[]
  language sql
  immutable
  set search_path = pg_catalog
as $$
  select case p_obj
    when 'Account' then array['name', 'name_kana', 'type', 'industry', 'rating', 'phone', 'website', 'account_number',
                              'account_source', 'corporate_number', 'annual_revenue', 'number_of_employees',
                              'billing_postal_code', 'billing_state', 'billing_city', 'billing_street', 'billing_country',
                              'description', 'owner_id']
    when 'Contact' then array['last_name', 'first_name', 'last_name_kana', 'first_name_kana', 'title', 'department',
                              'email', 'phone', 'mobile_phone', 'lead_source', 'description', 'owner_id']
  end
$$;

create or replace function public.crm_sf_ref_columns(p_obj text)
  returns text[]
  language sql
  immutable
  set search_path = pg_catalog
as $$
  select case p_obj when 'Account' then array['parent_id'] when 'Contact' then array['account_id'] end
$$;

revoke all on function public.crm_sf_value_columns(text) from public, anon, authenticated, service_role;
revoke all on function public.crm_sf_ref_columns(text) from public, anon, authenticated, service_role;

-- 対応表の形を確かめる（対象のオブジェクトだけ・列は一覧の中だけ・重複なし）
create or replace function public.crm_sf_map_valid(p_map jsonb, p_objects jsonb)
  returns boolean
  language plpgsql
  immutable
  set search_path = pg_catalog, public
as $$
declare
  v_obj text;
  v_m jsonb;
begin
  if p_map is null or jsonb_typeof(p_map) <> 'object' or p_objects is null or jsonb_typeof(p_objects) <> 'array' then
    return false;
  end if;
  if exists (select 1 from jsonb_object_keys(p_map) k where not p_objects @> to_jsonb(k::text)) then
    return false;
  end if;
  for v_obj in select e #>> '{}' from jsonb_array_elements(p_objects) e loop
    v_m := p_map -> v_obj;
    if v_m is null or jsonb_typeof(v_m) <> 'object'
       or jsonb_typeof(v_m -> 'columns') is distinct from 'array'
       or jsonb_typeof(v_m -> 'custom') is distinct from 'array'
       or jsonb_typeof(v_m -> 'refs') is distinct from 'array'
       or jsonb_typeof(v_m -> 'sf_fields') is distinct from 'array' then
      return false;
    end if;
    if exists (select 1 from jsonb_array_elements(v_m -> 'columns') e
                where jsonb_typeof(e) <> 'string' or not ((e #>> '{}') = any (public.crm_sf_value_columns(v_obj))))
       or (select count(distinct e) from jsonb_array_elements(v_m -> 'columns') e) <> jsonb_array_length(v_m -> 'columns') then
      return false;
    end if;
    if exists (select 1 from jsonb_array_elements(v_m -> 'refs') e
                where jsonb_typeof(e) <> 'string' or not ((e #>> '{}') = any (public.crm_sf_ref_columns(v_obj))))
       or (select count(distinct e) from jsonb_array_elements(v_m -> 'refs') e) <> jsonb_array_length(v_m -> 'refs') then
      return false;
    end if;
    if exists (select 1 from jsonb_array_elements(v_m -> 'sf_fields') e
                where jsonb_typeof(e) <> 'string' or (e #>> '{}') !~ '^[A-Za-z][A-Za-z0-9_]{0,79}$') then
      return false;
    end if;
    if exists (select 1 from jsonb_array_elements(v_m -> 'custom') e
                where jsonb_typeof(e) <> 'object'
                   or jsonb_typeof(e -> 'key') is distinct from 'string'
                   or not pg_input_is_valid(e ->> 'def_id', 'uuid')
                   or jsonb_typeof(e -> 'type') is distinct from 'string')
       or (select count(distinct lower(e ->> 'key')) from jsonb_array_elements(v_m -> 'custom') e)
            <> jsonb_array_length(v_m -> 'custom') then
      return false;
    end if;
  end loop;
  return true;
end;
$$;

revoke all on function public.crm_sf_map_valid(jsonb, jsonb) from public, anon, authenticated, service_role;

-- 対応表から、読むだけのトリガーが守る列を作る（{"Account": {"columns": [...列・参照・sf_id], "custom": [キー]}}）
create or replace function public.crm_sf_locked_from_map(p_map jsonb)
  returns jsonb
  language sql
  immutable
  set search_path = pg_catalog
as $$
  select coalesce(jsonb_object_agg(o.key, jsonb_build_object(
           'columns', (select coalesce(jsonb_agg(distinct c), '[]'::jsonb)
                         from (select jsonb_array_elements_text(o.value -> 'columns') c
                               union all select jsonb_array_elements_text(o.value -> 'refs')
                               union all select 'sf_id') x),
           'custom', (select coalesce(jsonb_agg(e ->> 'key'), '[]'::jsonb) from jsonb_array_elements(o.value -> 'custom') e))),
         '{}'::jsonb)
    from jsonb_each(p_map) o
$$;

revoke all on function public.crm_sf_locked_from_map(jsonb) from public, anon, authenticated, service_role;

create or replace function public.rpc_crm_sf_confirm(p_space uuid, p_run uuid)
  returns void
  language plpgsql
  security definer
  set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_org uuid;
  v_conn public.crm_sf_connections%rowtype;
  v_set public.crm_sf_sync_settings%rowtype;
  v_run public.crm_sf_sync_runs%rowtype;
  v_bf jsonb;
  v_obj text;
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;
  select s.org_id into v_org from public.spaces s where s.id = p_space;
  if v_org is null
     or public.app_can_manage_crm(p_space, v_org) is not true
     or public.app_can_write_crm(p_space, v_org) is not true then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if public.mfa_satisfied() is not true then
    raise exception 'mfa required' using errcode = '42501';
  end if;

  perform public.crm_sf_lock_space(p_space);

  select * into v_conn from public.crm_sf_connections c where c.space_id = p_space and c.org_id = v_org for update;
  if not found or v_conn.status <> 'active' then
    raise exception 'crm_sf_confirm: not connected' using errcode = 'P0002';
  end if;
  select * into v_set from public.crm_sf_sync_settings s where s.space_id = p_space for update;
  if not found then
    raise exception 'crm_sf_confirm: no settings' using errcode = 'P0002';
  end if;
  if v_set.direction <> 'import' then
    raise exception 'crm_sf_confirm: direction not supported' using errcode = '22023';
  end if;

  select * into v_run from public.crm_sf_sync_runs r
   where r.id = p_run and r.space_id = p_space and r.org_id = v_org
     and r.mode = 'dry' and r.state = 'done';
  if not found
     or v_run.settings_revision is distinct from v_set.revision
     or v_run.logic_version is distinct from public.crm_sf_logic_version()
     or v_run.created_at < now() - interval '24 hours'
     or (v_set.paused_at is not null and v_run.created_at <= v_set.paused_at)
     or v_run.generation is distinct from v_conn.generation
     or v_run.sf_org_id is distinct from v_conn.sf_org_id
     or v_run.conn_id is distinct from v_conn.conn_id
     or v_run.fingerprint is null
     or exists (select 1 from public.crm_sf_sync_runs r2
                 where r2.space_id = p_space and r2.mode = 'dry' and r2.state = 'done'
                   and r2.id <> v_run.id and r2.created_at > v_run.created_at) then
    raise exception 'crm_sf_confirm: run is not confirmable' using errcode = '22023';
  end if;
  if not public.crm_sf_map_valid(v_run.resolved_map, v_set.objects) then
    raise exception 'crm_sf_confirm: resolved_map is invalid' using errcode = '22023';
  end if;

  -- 取り込みを始める時刻（この組織で初めて確定したときだけ）。これより前に SF で作られた行は安全弁で数えない
  v_bf := coalesce(v_set.backfill_until -> v_conn.sf_org_id, '{}'::jsonb);
  for v_obj in select e #>> '{}' from jsonb_array_elements(v_set.objects) e loop
    if not v_bf ? v_obj then
      v_bf := v_bf || jsonb_build_object(v_obj, now());
    end if;
  end loop;

  update public.crm_sf_sync_settings s
     set approved_run_id = v_run.id,
         approved_fingerprint = v_run.fingerprint,
         approved_by = v_uid,
         approved_at = now(),
         approved_generation = v_conn.generation,
         approved_map = v_run.resolved_map,
         locked_columns = s.locked_columns || jsonb_build_object(v_conn.sf_org_id, public.crm_sf_locked_from_map(v_run.resolved_map)),
         backfill_until = s.backfill_until || jsonb_build_object(v_conn.sf_org_id, v_bf),
         valve_bypass_once = true,
         state = 'confirmed',
         updated_by = v_uid
   where s.space_id = p_space;
end;
$$;

comment on function public.rpc_crm_sf_confirm(uuid, uuid) is
  'CRM の Salesforce 同期を確定する（付けられる人・編集のチェックあり・二要素認証済み）。いまの設定・接続で作った最新の予行だけを確定できる';

revoke all on function public.rpc_crm_sf_confirm(uuid, uuid) from public, anon, authenticated, service_role;
grant execute on function public.rpc_crm_sf_confirm(uuid, uuid) to authenticated;


-- =============================================================================
-- 節 7: zz_crm_sf_guard（読むだけのトリガー）
--   守る対象: いまの接続の組織の link があり（sf_deleted でない）、設定の向きが import の行。設定の state は問わない。
--   守る列: locked_columns[link の組織] の列と custom のキー、それに id・space_id・sf_id。
--   削除: 守る対象は断る。取引先の削除は、下の責任者と（parent_id を守っているときは）子の取引先も確かめる。
--   depth > 1: 削除は通す（起点の削除は depth 1 で確かめ済み）。更新は同じ検査をする。
--     例外は、外部キーの set null で parent_id / owner_id が null になり、元の参照先がもう無いときだけ。
--   crm_sf_apply の書き込み中（crm_sf_apply_ctx にいまのトランザクションの行がある）は通す。
-- =============================================================================

create or replace function public.crm_sf_protected(p_space uuid, p_obj text, p_id uuid)
  returns jsonb
  language plpgsql
  stable
  security definer
  set search_path = public, pg_temp
as $$
declare
  v_sf_org text;
  v_locked jsonb;
begin
  select c.sf_org_id into v_sf_org from public.crm_sf_connections c where c.space_id = p_space;
  if v_sf_org is null then
    return null;
  end if;
  if not exists (select 1 from public.crm_sf_sync_settings s where s.space_id = p_space and s.direction = 'import') then
    return null;
  end if;
  if not exists (select 1 from public.crm_sf_links l
                  where l.space_id = p_space and l.sobject = p_obj and l.local_id = p_id
                    and l.sf_org_id = v_sf_org and not l.sf_deleted) then
    return null;
  end if;
  select s.locked_columns -> v_sf_org -> p_obj into v_locked from public.crm_sf_sync_settings s where s.space_id = p_space;
  return coalesce(v_locked, jsonb_build_object('columns', '["sf_id"]'::jsonb, 'custom', '[]'::jsonb));
end;
$$;

revoke all on function public.crm_sf_protected(uuid, text, uuid) from public, anon, authenticated, service_role;

create or replace function public.crm_sf_guard()
  returns trigger
  language plpgsql
  security definer
  set search_path = public, pg_temp
as $$
declare
  v_obj text := case tg_table_name when 'crm_accounts' then 'Account' else 'Contact' end;
  v_prot jsonb;
  v_col text;
  v_old jsonb;
  v_new jsonb;
  v_id uuid;
begin
  if exists (select 1 from public.crm_sf_apply_ctx x where x.txid = txid_current() and x.space_id = old.space_id) then
    return coalesce(new, old);
  end if;

  if tg_op = 'DELETE' then
    if pg_trigger_depth() > 1 then
      return old;
    end if;
    if public.crm_sf_protected(old.space_id, v_obj, old.id) is not null then
      raise exception 'crm_sf_locked: this record is synced from Salesforce' using errcode = '42501';
    end if;
    if tg_table_name = 'crm_accounts' then
      -- 連鎖で消える責任者・parent_id が外れる子の取引先を、先にロックしてから確かめる
      for v_id in select c.id from public.crm_contacts c where c.space_id = old.space_id and c.account_id = old.id for update loop
        if public.crm_sf_protected(old.space_id, 'Contact', v_id) is not null then
          raise exception 'crm_sf_locked: a contact of this account is synced from Salesforce' using errcode = '42501';
        end if;
      end loop;
      for v_id in select a.id from public.crm_accounts a where a.space_id = old.space_id and a.parent_id = old.id for update loop
        v_prot := public.crm_sf_protected(old.space_id, 'Account', v_id);
        if v_prot is not null and (v_prot -> 'columns') ? 'parent_id' then
          raise exception 'crm_sf_locked: a child account of this account is synced from Salesforce' using errcode = '42501';
        end if;
      end loop;
    end if;
    return old;
  end if;

  v_prot := public.crm_sf_protected(old.space_id, v_obj, old.id);
  if v_prot is null then
    return new;
  end if;

  v_old := to_jsonb(old);
  v_new := to_jsonb(new);
  for v_col in
    select x from unnest(array['id', 'space_id', 'sf_id']) x
    union
    select jsonb_array_elements_text(v_prot -> 'columns')
  loop
    if (v_old -> v_col) is distinct from (v_new -> v_col) then
      -- 外部キーの set null（参照先が消えた）だけは通す
      if pg_trigger_depth() > 1 and (v_new -> v_col) = 'null'::jsonb
         and ((v_col = 'parent_id' and tg_table_name = 'crm_accounts'
               and not exists (select 1 from public.crm_accounts a where a.id = (v_old ->> 'parent_id')::uuid))
              or (v_col = 'owner_id'
               and not exists (select 1 from auth.users u where u.id = (v_old ->> 'owner_id')::uuid))) then
        continue;
      end if;
      raise exception 'crm_sf_locked: % is synced from Salesforce', v_col using errcode = '42501';
    end if;
  end loop;

  for v_col in select jsonb_array_elements_text(v_prot -> 'custom') loop
    if (old.custom_fields -> v_col) is distinct from (new.custom_fields -> v_col) then
      raise exception 'crm_sf_locked: % is synced from Salesforce', v_col using errcode = '42501';
    end if;
  end loop;

  return new;
end;
$$;

comment on function public.crm_sf_guard() is
  'トリガー（取引先・責任者の before update / delete）: Salesforce から取り込んでいる行の、同期している列の変更と削除を断る';

revoke all on function public.crm_sf_guard() from public, anon, authenticated, service_role;

create or replace trigger zz_crm_sf_guard before update or delete on public.crm_accounts
  for each row execute function public.crm_sf_guard();
create or replace trigger zz_crm_sf_guard before update or delete on public.crm_contacts
  for each row execute function public.crm_sf_guard();


-- =============================================================================
-- 節 7b: 活動の取引先を責任者から引くときは、責任者の行を押さえる
--   書き込み（や手での付け替え）が責任者の取引先を変えている最中に活動を足すと、変わる前の取引先が入ったまま残る
--   （付け替えの側は、まだ見えない活動を動かせない）。足すとき・責任者を替えたときだけ、責任者の行を for share で
--   押さえ、付け替えのコミットを待ってから取引先を読む。責任者が同じままの更新は押さえない（付け替えの側が直す。
--   押さえると、付け替えがその活動を待つ間に、活動の側が責任者を待って行き詰まる）。
--   本体は 20261206200500_crm_picklist_settings.sql の定義に、この押さえだけを足したもの。
-- =============================================================================

create or replace function public.crm_activities_derive()
  returns trigger
  language plpgsql
  security definer
  set search_path = pg_catalog, pg_temp
as $$
declare
  v_account   uuid;
  v_closed    boolean := false;
  v_assigning boolean;
begin
  if tg_op = 'INSERT' then
    perform public.crm_picklist_assign_guard(new.space_id, new.org_id, tg_table_name);
  elsif new.space_id is distinct from old.space_id then
    perform public.crm_picklist_assign_guard(new.space_id, new.org_id, tg_table_name);
  end if;

  if new.who_contact_id is not null and new.what_account_id is null and new.what_opportunity_id is null
     and (tg_op = 'INSERT' or new.who_contact_id is distinct from old.who_contact_id) then
    perform 1 from public.crm_contacts c where c.id = new.who_contact_id and c.space_id = new.space_id for share;
  end if;

  v_account := public.crm_activity_account(new.space_id, new.what_account_id, new.what_opportunity_id, new.who_contact_id);
  if v_account is null and tg_op = 'UPDATE'
     and old.who_contact_id is not null and new.who_contact_id is null
     and new.what_account_id is null and new.what_opportunity_id is null then
    v_account := old.account_id;
  end if;
  new.account_id := v_account;

  if new.sobject = 'Task' then
    if tg_op = 'INSERT' then
      v_assigning := true;
    else
      v_assigning := new.status is distinct from old.status
        and exists (select 1 from public.crm_task_statuses s
                     where s.space_id = new.space_id and s.api_name = old.status);
    end if;

    if tg_op = 'INSERT' and new.status is null then
      select s.api_name into new.status
        from public.crm_task_statuses s
       where s.space_id = new.space_id and s.is_default
       limit 1
         for share;
    end if;
    if new.status is not null then
      if v_assigning then
        select s.is_closed into v_closed
          from public.crm_task_statuses s
         where s.space_id = new.space_id and s.api_name = new.status
           for share;
      else
        select s.is_closed into v_closed
          from public.crm_task_statuses s
         where s.space_id = new.space_id and s.api_name = new.status;
      end if;
      v_closed := coalesce(v_closed, false);
    end if;
  end if;

  new.is_closed := v_closed;
  if v_closed then
    new.completed_at := coalesce(new.completed_at, now());
  else
    new.completed_at := null;
  end if;

  return new;
end;
$$;

comment on function public.crm_activities_derive() is
  'トリガー（crm_activities・before insert or update）: account_id を関連先から、is_closed・completed_at を状況の表から入れる。Task の既定の状況も入れる。状況を新しく付けるときは状況の行を FOR SHARE で押さえる。責任者から取引先を引く活動を足す・責任者を替えるときは、責任者の行を FOR SHARE で押さえる';

revoke all on function public.crm_activities_derive() from public, anon, authenticated, service_role;


-- =============================================================================
-- 節 7c: SF の ID の検査（予行の normalizeSfId と同じ決まり）
--   18 桁で、接頭辞が合い、末尾 3 文字が先頭 15 桁から計算した値と一致すること（書き込みは 18 桁だけを受ける）。
-- =============================================================================

create or replace function public.crm_sf_id_ok(p_id text, p_prefix text)
  returns boolean
  language sql
  immutable
  set search_path = pg_catalog
as $$
  select coalesce(p_id ~ ('^' || p_prefix || '[A-Za-z0-9]{' || (18 - length(p_prefix))::text || '}$')
    and right(p_id, 3) = (
      select string_agg(substr('ABCDEFGHIJKLMNOPQRSTUVWXYZ012345',
               1 + (select coalesce(sum(case when ascii(substr(p_id, c * 5 + i + 1, 1)) between 65 and 90 then 1 << i else 0 end), 0)
                      from generate_series(0, 4) i)::int, 1), '' order by c)
        from generate_series(0, 2) c), false)
$$;

comment on function public.crm_sf_id_ok(text, text) is
  'CRM の Salesforce 同期: 18 桁の SF の ID か（接頭辞・末尾 3 文字の検査）。crm_sf_apply の中だけで使う';

revoke all on function public.crm_sf_id_ok(text, text) from public, anon, authenticated, service_role;


-- =============================================================================
-- 節 8: crm_sf_apply（書き込み）
--   呼べるのは service_role で、見出しの経路が connector、実行者（x-agentpm-actor-id）が確定した人のときだけ。
--   payload:
--     {"fingerprint", "sf_org_id", "conn_id",
--      "cursors": {"Account": "<読み終えた位置>", ...},
--      "reread": {"Account": [<retry_ids から読み直した SF の ID>], ...},
--      "rows": [{"sobject", "sf_id"(18 桁), "modstamp", "created", "deleted",
--                "values": {列: 値}, "custom": {キー: 値}, "refs": {列: SF の ID または null}, "base": {SF の項目名: 値}}]}
--   戻り値: {"status": "done" | "stopped", "reason"?, "counts": {...}}
--   失敗（例外）したときは何も残らない。run は TS が failed にする。
-- =============================================================================

create or replace function public.crm_sf_apply(p_run uuid, p_token uuid, p_payload jsonb)
  returns jsonb
  language plpgsql
  security definer
  set search_path = public, pg_temp
as $$
declare
  v_claims jsonb;
  v_headers jsonb;
  v_actor uuid;
  v_run public.crm_sf_sync_runs%rowtype;
  v_set public.crm_sf_sync_settings%rowtype;
  v_conn public.crm_sf_connections%rowtype;
  v_map jsonb;
  v_obj text;
  v_m jsonb;
  v_e jsonb;
  v_r record;
  v_lk public.crm_sf_links%rowtype;
  v_cand uuid;
  v_local uuid;
  v_status text;
  v_cur jsonb;
  v_newrow jsonb;
  v_k text;
  v_changed boolean;
  v_refs_res jsonb;
  v_pending jsonb;
  v_target uuid;
  v_count int := 0;
  v_linked int;
  v_limit int;
  v_act int := 0;
  v_act_after int;
  v_retry jsonb;
  v_retry_obj jsonb;
  v_counts jsonb;
  v_bf timestamptz;
  v_owner uuid;
begin
  -- 1) 呼び出し元
  v_claims := nullif(current_setting('request.jwt.claims', true), '')::jsonb;
  v_headers := nullif(current_setting('request.headers', true), '')::jsonb;
  if v_claims is null or v_claims ->> 'role' is distinct from 'service_role'
     or v_headers is null or v_headers ->> 'x-agentpm-channel' is distinct from 'connector'
     or not pg_input_is_valid(v_headers ->> 'x-agentpm-actor-id', 'uuid') then
    raise exception 'crm_sf_apply: forbidden' using errcode = '42501';
  end if;
  v_actor := (v_headers ->> 'x-agentpm-actor-id')::uuid;
  if p_token is null then
    raise exception 'crm_sf_apply: run is not claimed' using errcode = '22023';
  end if;

  if p_payload is null or jsonb_typeof(p_payload) <> 'object' or jsonb_typeof(p_payload -> 'rows') is distinct from 'array' then
    raise exception 'crm_sf_apply: payload_invalid' using errcode = '22023';
  end if;
  if jsonb_array_length(p_payload -> 'rows') > 2000 then
    raise exception 'crm_sf_apply: payload_too_large' using errcode = '22023';
  end if;

  select * into v_run from public.crm_sf_sync_runs r where r.id = p_run;
  if not found then
    raise exception 'crm_sf_apply: run not found' using errcode = 'P0002';
  end if;

  -- 2) ロック（節 0 の順番）と run。space の行を先に押さえる（space の削除が連鎖で接続の行を待ち、
  --    こちらが ctx の外部キーで space の行を待つ、という行き詰まりを避ける）
  perform 1 from public.spaces sp where sp.id = v_run.space_id for key share;
  perform public.crm_sf_lock_space(v_run.space_id);
  select * into v_conn from public.crm_sf_connections c where c.space_id = v_run.space_id for update;
  select * into v_set from public.crm_sf_sync_settings s where s.space_id = v_run.space_id for update;
  select * into v_run from public.crm_sf_sync_runs r where r.id = p_run for update;

  if v_run.state = 'done' and v_run.mode = 'apply' and v_run.claim_token = p_token then
    if v_run.applied_by is distinct from v_actor then
      raise exception 'crm_sf_apply: forbidden' using errcode = '42501';
    end if;
    return jsonb_build_object('status', 'done', 'counts', v_run.counts, 'replayed', true);
  end if;
  if v_run.mode <> 'apply' or v_run.state <> 'running' or v_run.claim_token is distinct from p_token then
    raise exception 'crm_sf_apply: run is not claimed' using errcode = '22023';
  end if;

  -- 3) 設定と接続
  if v_set.space_id is null or v_set.state <> 'confirmed' or v_set.direction <> 'import'
     or v_set.approved_fingerprint is distinct from (p_payload ->> 'fingerprint')
     or v_run.settings_revision is distinct from v_set.revision
     or v_conn.space_id is null or v_conn.status <> 'active'
     or v_conn.sf_org_id is distinct from v_run.sf_org_id or v_conn.sf_org_id is distinct from (p_payload ->> 'sf_org_id')
     or v_conn.conn_id is distinct from v_run.conn_id or v_conn.conn_id::text is distinct from (p_payload ->> 'conn_id')
     or v_conn.generation is distinct from v_set.approved_generation
     or v_conn.generation is distinct from v_run.generation then
    raise exception 'crm_sf_apply: settings_changed' using errcode = '22023';
  end if;
  if v_actor is distinct from v_set.approved_by then
    raise exception 'crm_sf_apply: forbidden' using errcode = '42501';
  end if;

  -- 4) 許可した人がいまも社内で書ける人か
  if v_set.approved_by is null
     or public._actor_is_space_internal(v_set.approved_by, v_set.space_id, v_set.org_id) is not true
     or not exists (select 1 from public.crm_space_access a
                     where a.space_id = v_set.space_id and a.org_id = v_set.org_id and a.user_id = v_set.approved_by and a.can_write) then
    update public.crm_sf_sync_runs set state = 'stopped', stop_reason = 'approval_revoked', finished_at = now(), heartbeat_at = now()
     where id = p_run;
    update public.crm_sf_sync_settings set state = 'paused', paused_at = now() where space_id = v_set.space_id;
    return jsonb_build_object('status', 'stopped', 'reason', 'approval_revoked', 'counts', '{}'::jsonb);
  end if;

  -- 5) payload の検査（承認した対応表に照らす）とカスタム項目の定義のロック
  v_map := v_set.approved_map;
  if not public.crm_sf_map_valid(v_map, v_set.objects) then
    raise exception 'crm_sf_apply: approved_map invalid' using errcode = '22023';
  end if;
  for v_obj, v_m in select key, value from jsonb_each(v_map) loop
    for v_e in select jsonb_array_elements(v_m -> 'custom') loop
      perform 1 from public.crm_custom_field_defs d
       where d.id = (v_e ->> 'def_id')::uuid and d.space_id = v_set.space_id and d.sobject = v_obj
         and d.api_name = (v_e ->> 'key') and d.data_type = (v_e ->> 'type')
       for share;
      if not found then
        update public.crm_sf_sync_runs set state = 'stopped', stop_reason = 'custom_def_changed', finished_at = now(), heartbeat_at = now()
         where id = p_run;
        update public.crm_sf_sync_settings set state = 'unconfirmed', approved_by = null, approved_at = null,
               approved_fingerprint = null, approved_run_id = null, approved_map = null, approved_generation = null
         where space_id = v_set.space_id;
        return jsonb_build_object('status', 'stopped', 'reason', 'custom_def_changed', 'counts', '{}'::jsonb);
      end if;
    end loop;
  end loop;

  drop table if exists pg_temp.crm_sf_plan;
  create temp table crm_sf_plan (
    sobject text not null,
    sf_id text not null,
    modstamp timestamptz,
    created timestamptz,
    deleted boolean not null default false,
    vals jsonb not null default '{}',
    cust jsonb not null default '{}',
    refs jsonb not null default '{}',
    base jsonb,
    local_id uuid,
    is_new boolean not null default false,
    has_link boolean not null default false,
    status text not null default 'pending',
    changed boolean not null default false,
    refs_res jsonb not null default '{}',
    pending jsonb not null default '{}',
    from_pending boolean not null default false,
    primary key (sobject, sf_id)
  ) on commit drop;

  for v_e in select jsonb_array_elements(p_payload -> 'rows') loop
    v_obj := v_e ->> 'sobject';
    v_m := v_map -> v_obj;
    if v_m is null
       or not public.crm_sf_id_ok(v_e ->> 'sf_id', case v_obj when 'Account' then '001' else '003' end)
       or not coalesce(jsonb_typeof(v_e -> 'modstamp') = 'string' and pg_input_is_valid(v_e ->> 'modstamp', 'timestamptz'), false)
       or (v_e ? 'created' and v_e ->> 'created' is not null and not pg_input_is_valid(v_e ->> 'created', 'timestamptz'))
       or jsonb_typeof(coalesce(v_e -> 'values', '{}')) <> 'object'
       or jsonb_typeof(coalesce(v_e -> 'custom', '{}')) <> 'object'
       or jsonb_typeof(coalesce(v_e -> 'refs', '{}')) <> 'object'
       or jsonb_typeof(coalesce(v_e -> 'base', '{}')) <> 'object'
       or octet_length(coalesce(v_e -> 'base', '{}')::text) > 16384
       or exists (select 1 from jsonb_object_keys(coalesce(v_e -> 'values', '{}')) k where not (v_m -> 'columns') ? k)
       or exists (select 1 from jsonb_object_keys(coalesce(v_e -> 'refs', '{}')) k where not (v_m -> 'refs') ? k)
       or exists (select 1 from jsonb_each(coalesce(v_e -> 'refs', '{}')) x
                   where x.value <> 'null'::jsonb and (jsonb_typeof(x.value) <> 'string' or not public.crm_sf_id_ok(x.value #>> '{}', '001')))
       or exists (select 1 from jsonb_object_keys(coalesce(v_e -> 'base', '{}')) k where not (v_m -> 'sf_fields') ? k)
       or exists (select 1 from jsonb_object_keys(coalesce(v_e -> 'custom', '{}')) k
                   where not exists (select 1 from jsonb_array_elements(v_m -> 'custom') c where c ->> 'key' = k)) then
      raise exception 'crm_sf_apply: payload_invalid' using errcode = '22023';
    end if;
    -- 同じ sf_id は新しい modstamp の方（同じなら後に届いた方）
    insert into crm_sf_plan as p (sobject, sf_id, modstamp, created, deleted, vals, cust, refs, base)
    values (v_obj, v_e ->> 'sf_id', (v_e ->> 'modstamp')::timestamptz, (v_e ->> 'created')::timestamptz,
            coalesce((v_e ->> 'deleted')::boolean, false), coalesce(v_e -> 'values', '{}'), coalesce(v_e -> 'custom', '{}'),
            coalesce(v_e -> 'refs', '{}'), coalesce(v_e -> 'base', '{}'))
    on conflict (sobject, sf_id) do update
      set modstamp = excluded.modstamp, created = excluded.created, deleted = excluded.deleted, vals = excluded.vals,
          cust = excluded.cust, refs = excluded.refs, base = excluded.base
      where excluded.modstamp >= p.modstamp;
  end loop;

  -- 前回解けなかった参照も解き直す（今回届いていない行だけ。refs から外れた参照は捨てる）
  insert into crm_sf_plan (sobject, sf_id, refs, local_id, has_link, from_pending, base)
  select l.sobject, l.sf_id,
         coalesce((select jsonb_object_agg(x.key, x.value) from jsonb_each(l.pending_refs) x
                    where (v_map -> l.sobject -> 'refs') ? x.key), '{}'),
         l.local_id, true, true, null
    from public.crm_sf_links l
   where l.space_id = v_set.space_id and l.sf_org_id = v_conn.sf_org_id and l.pending_refs <> '{}'::jsonb
     and not l.sf_deleted and v_map ? l.sobject
  on conflict (sobject, sf_id) do nothing;

  -- 6) 照合（取引先 → 責任者の順）
  for v_r in select * from crm_sf_plan order by case sobject when 'Account' then 0 else 1 end, sf_id loop
    v_status := 'update';
    v_local := null;
    select * into v_lk from public.crm_sf_links l where l.space_id = v_set.space_id and l.sf_id = v_r.sf_id;
    if found then
      if v_lk.sf_org_id <> v_conn.sf_org_id then
        v_status := 'other_org';
      elsif v_lk.sobject <> v_r.sobject then
        v_status := 'id_conflict';
      else
        v_local := v_lk.local_id;
        if v_r.sobject = 'Account' then
          select a.id into v_cand from public.crm_accounts a
           where a.space_id = v_set.space_id and (case when length(a.sf_id) in (15, 18) then left(a.sf_id, 15) else a.sf_id end) = left(v_r.sf_id, 15);
        else
          select c.id into v_cand from public.crm_contacts c
           where c.space_id = v_set.space_id and (case when length(c.sf_id) in (15, 18) then left(c.sf_id, 15) else c.sf_id end) = left(v_r.sf_id, 15);
        end if;
        if v_cand is not null and v_cand <> v_local then
          v_status := 'id_conflict';
        elsif not v_r.from_pending and v_lk.sf_modstamp is not null and v_r.modstamp < v_lk.sf_modstamp then
          v_status := 'stale';
        end if;
      end if;
    else
      v_lk := null;
      if v_r.sobject = 'Account' then
        select a.id into v_cand from public.crm_accounts a
         where a.space_id = v_set.space_id and (case when length(a.sf_id) in (15, 18) then left(a.sf_id, 15) else a.sf_id end) = left(v_r.sf_id, 15);
      else
        select c.id into v_cand from public.crm_contacts c
         where c.space_id = v_set.space_id and (case when length(c.sf_id) in (15, 18) then left(c.sf_id, 15) else c.sf_id end) = left(v_r.sf_id, 15);
      end if;
      if v_cand is not null then
        if exists (select 1 from public.crm_sf_links l
                    where l.space_id = v_set.space_id and l.sobject = v_r.sobject and l.local_id = v_cand) then
          v_status := case when exists (select 1 from public.crm_sf_links l
                                          where l.space_id = v_set.space_id and l.sobject = v_r.sobject
                                            and l.local_id = v_cand and l.sf_org_id <> v_conn.sf_org_id)
                           then 'other_org' else 'id_conflict' end;
        else
          v_local := v_cand;
        end if;
      elsif v_r.deleted then
        v_status := 'noop';
      else
        v_local := gen_random_uuid();
        v_status := 'create';
      end if;
    end if;

    -- 候補の行をロックする（計画を立ててからコミットまで、通常の編集を割り込ませない）。
    -- link の無い候補は sf_id の一致も条件に入れる: 読んだあと・ロックの前に別の人が sf_id を変えていたら、
    -- ロックを待ったあとの行では一致しないので、その行には書かない（id_conflict。次の回に読み直す）
    if v_status = 'update' then
      if v_r.sobject = 'Account' then
        perform 1 from public.crm_accounts a where a.id = v_local and a.space_id = v_set.space_id
           and (v_lk.space_id is not null
                or (case when length(a.sf_id) in (15, 18) then left(a.sf_id, 15) else a.sf_id end) = left(v_r.sf_id, 15))
           for update;
      else
        perform 1 from public.crm_contacts c where c.id = v_local and c.space_id = v_set.space_id
           and (v_lk.space_id is not null
                or (case when length(c.sf_id) in (15, 18) then left(c.sf_id, 15) else c.sf_id end) = left(v_r.sf_id, 15))
           for update;
      end if;
      if not found then
        v_status := 'id_conflict';
      end if;
    end if;

    update crm_sf_plan p
       set local_id = v_local, status = v_status, is_new = (v_status = 'create'), has_link = (v_lk.space_id is not null)
     where p.sobject = v_r.sobject and p.sf_id = v_r.sf_id;
  end loop;

  -- 担当者: crm_owner_eligible を通らない人は書かない（いまの値のまま）
  for v_r in select * from crm_sf_plan where status in ('create', 'update') and vals ? 'owner_id' loop
    if v_r.vals -> 'owner_id' <> 'null'::jsonb then
      if not pg_input_is_valid(v_r.vals ->> 'owner_id', 'uuid')
         or public.crm_owner_eligible(v_set.space_id, (v_r.vals ->> 'owner_id')::uuid) is not true then
        update crm_sf_plan set vals = vals - 'owner_id' where sobject = v_r.sobject and sf_id = v_r.sf_id;
      end if;
    end if;
  end loop;

  -- 型の確かめ（行の型に入らない値の行は写さない）
  for v_r in select * from crm_sf_plan where status in ('create', 'update') and vals <> '{}'::jsonb loop
    begin
      if v_r.sobject = 'Account' then
        perform jsonb_populate_record(null::public.crm_accounts, v_r.vals);
      else
        perform jsonb_populate_record(null::public.crm_contacts, v_r.vals);
      end if;
    exception when others then
      update crm_sf_plan set status = 'invalid' where sobject = v_r.sobject and sf_id = v_r.sf_id;
    end;
  end loop;

  -- 参照の解決（いまの組織の link か、今回の計画から）。解けない参照は pending に入れ、列はいまの値のまま
  for v_r in select * from crm_sf_plan where status in ('create', 'update') and refs <> '{}'::jsonb loop
    v_refs_res := '{}';
    v_pending := '{}';
    for v_k, v_e in select key, value from jsonb_each(v_r.refs) loop
      if v_e = 'null'::jsonb then
        v_refs_res := v_refs_res || jsonb_build_object(v_k, null);
        continue;
      end if;
      select l.local_id into v_target from public.crm_sf_links l
       where l.space_id = v_set.space_id and l.sobject = 'Account' and l.sf_org_id = v_conn.sf_org_id
         and l.sf_id = (v_e #>> '{}');
      if v_target is null then
        select p.local_id into v_target from crm_sf_plan p
         where p.sobject = 'Account' and p.sf_id = (v_e #>> '{}') and p.status in ('create', 'update');
      end if;
      if v_target is null then
        v_pending := v_pending || jsonb_build_object(v_k, v_e);
      else
        v_refs_res := v_refs_res || jsonb_build_object(v_k, v_target);
      end if;
      v_target := null;
    end loop;
    update crm_sf_plan set refs_res = v_refs_res, pending = v_pending where sobject = v_r.sobject and sf_id = v_r.sf_id;
  end loop;
  -- pending から来た行は、解けなかった参照を残し、解けた参照だけを書く
  update crm_sf_plan set status = 'noop' where from_pending and status = 'update' and refs_res = '{}'::jsonb;

  -- 保存する形にそろえる（description の null は ''。custom の null は「キーを消す」なので、無いキーと同じに比べる）
  update crm_sf_plan set vals = jsonb_set(vals, '{description}', to_jsonb(coalesce(vals ->> 'description', '')))
   where vals ? 'description';

  -- 変わるかどうか（値・custom・参照・削除の印）
  for v_r in select * from crm_sf_plan where status = 'update' loop
    if v_r.sobject = 'Account' then
      select to_jsonb(a) into v_cur from public.crm_accounts a where a.id = v_r.local_id;
      select to_jsonb(x) into v_newrow from jsonb_populate_record(
        (select a from public.crm_accounts a where a.id = v_r.local_id), v_r.vals) x;
    else
      select to_jsonb(c) into v_cur from public.crm_contacts c where c.id = v_r.local_id;
      select to_jsonb(x) into v_newrow from jsonb_populate_record(
        (select c from public.crm_contacts c where c.id = v_r.local_id), v_r.vals) x;
    end if;
    v_changed := exists (select 1 from jsonb_object_keys(v_r.vals) k where (v_cur -> k) is distinct from (v_newrow -> k))
              or exists (select 1 from jsonb_each(v_r.cust) x where coalesce(v_cur -> 'custom_fields' -> x.key, 'null'::jsonb) is distinct from x.value)
              or exists (select 1 from jsonb_each(v_r.refs_res) x where (v_cur -> x.key) is distinct from x.value)
              or (not v_r.from_pending and (v_cur ->> 'sf_id') is distinct from v_r.sf_id)
              or (v_r.has_link and not v_r.from_pending
                  and (select l.sf_deleted from public.crm_sf_links l
                        where l.space_id = v_set.space_id and l.sobject = v_r.sobject and l.local_id = v_r.local_id)
                      is distinct from v_r.deleted)
              or (not v_r.has_link and v_r.deleted);
    update crm_sf_plan set changed = v_changed where sobject = v_r.sobject and sf_id = v_r.sf_id;
  end loop;
  update crm_sf_plan set changed = true where status = 'create';

  -- 7) 安全弁
  select count(*) into v_linked from public.crm_sf_links l
   where l.space_id = v_set.space_id and l.sf_org_id = v_conn.sf_org_id and not l.sf_deleted;
  v_limit := greatest(100, ceil(v_linked * 0.2)::int);

  for v_r in select * from crm_sf_plan where changed loop
    if v_r.status = 'create' then
      v_bf := (v_set.backfill_until -> v_conn.sf_org_id ->> v_r.sobject)::timestamptz;
      if v_bf is not null and v_r.created is not null and v_r.created <= v_bf then
        continue;
      end if;
    end if;
    v_count := v_count + 1;
  end loop;

  -- 責任者の取引先が変わるとき、ぶら下がる活動の取引先も変わる。活動の行をロックしてから数える
  drop table if exists pg_temp.crm_sf_act;
  create temp table crm_sf_act (id uuid primary key, account_id uuid) on commit drop;
  insert into crm_sf_act (id, account_id)
  select a.id, a.account_id
    from public.crm_activities a
    join crm_sf_plan p on p.sobject = 'Contact' and p.status = 'update' and p.refs_res ? 'account_id'
                      and a.who_contact_id = p.local_id
   where a.space_id = v_set.space_id
     for update of a;
  select count(*) into v_act
    from public.crm_activities a
    join crm_sf_act s on s.id = a.id
    join crm_sf_plan p on p.sobject = 'Contact' and p.status = 'update' and a.who_contact_id = p.local_id
   where a.what_account_id is null and a.what_opportunity_id is null
     and a.account_id is distinct from (p.refs_res ->> 'account_id')::uuid;
  v_count := v_count + v_act;

  -- 写せなかった行（手元で直せるもの）は次の回に読み直す
  v_retry := '{}';
  for v_obj in select e #>> '{}' from jsonb_array_elements(v_set.objects) e loop
    select coalesce(jsonb_agg(distinct x), '[]'::jsonb) into v_retry_obj
      from (
        select jsonb_array_elements_text(coalesce(v_set.retry_ids -> v_obj, '[]')) x
        except
        select p.sf_id from crm_sf_plan p where p.sobject = v_obj and not p.from_pending
        except
        select jsonb_array_elements_text(coalesce(p_payload -> 'reread' -> v_obj, '[]'))
        union
        select p.sf_id from crm_sf_plan p
         where p.sobject = v_obj and not p.from_pending
           and (p.status in ('id_conflict', 'other_org') or p.pending <> '{}'::jsonb)
      ) t;
    if jsonb_array_length(v_retry_obj) > 200 then
      v_counts := jsonb_build_object('unmappable', jsonb_array_length(v_retry_obj));
      update public.crm_sf_sync_runs set state = 'stopped', stop_reason = 'too_many_unmappable', counts = v_counts,
             finished_at = now(), heartbeat_at = now() where id = p_run;
      update public.crm_sf_sync_settings set state = 'paused', paused_at = now() where space_id = v_set.space_id;
      return jsonb_build_object('status', 'stopped', 'reason', 'too_many_unmappable', 'counts', v_counts);
    end if;
    v_retry := v_retry || jsonb_build_object(v_obj, v_retry_obj);
  end loop;

  v_counts := jsonb_build_object(
    'created', (select count(*) from crm_sf_plan where status = 'create'),
    'updated', (select count(*) from crm_sf_plan where status = 'update' and changed),
    'unchanged', (select count(*) from crm_sf_plan where status = 'update' and not changed),
    'stale', (select count(*) from crm_sf_plan where status = 'stale'),
    'id_conflict', (select count(*) from crm_sf_plan where status = 'id_conflict'),
    'other_org', (select count(*) from crm_sf_plan where status = 'other_org'),
    'invalid', (select count(*) from crm_sf_plan where status = 'invalid'),
    'pending_refs', (select count(*) from crm_sf_plan where pending <> '{}'::jsonb),
    'activities_moved', v_act,
    'counted', v_count,
    'limit', v_limit);

  if v_count > v_limit and not v_set.valve_bypass_once then
    update public.crm_sf_sync_runs set state = 'stopped', stop_reason = 'safety_valve', counts = v_counts,
           finished_at = now(), heartbeat_at = now() where id = p_run;
    update public.crm_sf_sync_settings set state = 'paused', paused_at = now() where space_id = v_set.space_id;
    return jsonb_build_object('status', 'stopped', 'reason', 'safety_valve', 'counts', v_counts);
  end if;

  -- 8) 書く
  insert into public.crm_sf_apply_ctx (txid, run_id, space_id, org_id) values (txid_current(), p_run, v_set.space_id, v_set.org_id);

  -- 取引先（作成。parent_id はあとで入れる）
  insert into public.crm_accounts (id, space_id, org_id, sf_id, custom_fields, name, name_kana, type, industry, rating, phone,
                                   website, account_number, account_source, corporate_number, annual_revenue,
                                   number_of_employees, billing_postal_code, billing_state, billing_city, billing_street,
                                   billing_country, description, owner_id, created_by, updated_by)
  select p.local_id, v_set.space_id, v_set.org_id, p.sf_id, p.cust, r.name, r.name_kana, r.type, r.industry, r.rating, r.phone,
         r.website, r.account_number, r.account_source, r.corporate_number, r.annual_revenue,
         r.number_of_employees, r.billing_postal_code, r.billing_state, r.billing_city, r.billing_street,
         r.billing_country, coalesce(r.description, ''), r.owner_id, v_actor, v_actor
    from crm_sf_plan p
    cross join lateral jsonb_populate_record(null::public.crm_accounts, p.vals) r
   where p.sobject = 'Account' and p.status = 'create';

  -- 取引先（更新）
  update public.crm_accounts t
     set sf_id = case when p.from_pending then t.sf_id else p.sf_id end,
         custom_fields = t.custom_fields || p.cust,
         name = case when p.vals ? 'name' then r.name else t.name end,
         name_kana = case when p.vals ? 'name_kana' then r.name_kana else t.name_kana end,
         type = case when p.vals ? 'type' then r.type else t.type end,
         industry = case when p.vals ? 'industry' then r.industry else t.industry end,
         rating = case when p.vals ? 'rating' then r.rating else t.rating end,
         phone = case when p.vals ? 'phone' then r.phone else t.phone end,
         website = case when p.vals ? 'website' then r.website else t.website end,
         account_number = case when p.vals ? 'account_number' then r.account_number else t.account_number end,
         account_source = case when p.vals ? 'account_source' then r.account_source else t.account_source end,
         corporate_number = case when p.vals ? 'corporate_number' then r.corporate_number else t.corporate_number end,
         annual_revenue = case when p.vals ? 'annual_revenue' then r.annual_revenue else t.annual_revenue end,
         number_of_employees = case when p.vals ? 'number_of_employees' then r.number_of_employees else t.number_of_employees end,
         billing_postal_code = case when p.vals ? 'billing_postal_code' then r.billing_postal_code else t.billing_postal_code end,
         billing_state = case when p.vals ? 'billing_state' then r.billing_state else t.billing_state end,
         billing_city = case when p.vals ? 'billing_city' then r.billing_city else t.billing_city end,
         billing_street = case when p.vals ? 'billing_street' then r.billing_street else t.billing_street end,
         billing_country = case when p.vals ? 'billing_country' then r.billing_country else t.billing_country end,
         description = case when p.vals ? 'description' then coalesce(r.description, '') else t.description end,
         owner_id = case when p.vals ? 'owner_id' then r.owner_id else t.owner_id end,
         updated_by = v_actor
    from crm_sf_plan p
    cross join lateral jsonb_populate_record(null::public.crm_accounts, p.vals) r
   where p.sobject = 'Account' and p.status = 'update' and p.changed and t.id = p.local_id;

  -- 責任者（作成・更新）。取引先は上で作り終えている
  insert into public.crm_contacts (id, space_id, org_id, sf_id, custom_fields, account_id, last_name, first_name,
                                   last_name_kana, first_name_kana, title, department, email, phone, mobile_phone,
                                   lead_source, description, owner_id, created_by, updated_by)
  select p.local_id, v_set.space_id, v_set.org_id, p.sf_id, p.cust, (p.refs_res ->> 'account_id')::uuid, r.last_name,
         r.first_name, r.last_name_kana, r.first_name_kana, r.title, r.department, r.email, r.phone, r.mobile_phone,
         r.lead_source, coalesce(r.description, ''), r.owner_id, v_actor, v_actor
    from crm_sf_plan p
    cross join lateral jsonb_populate_record(null::public.crm_contacts, p.vals) r
   where p.sobject = 'Contact' and p.status = 'create';

  update public.crm_contacts t
     set sf_id = case when p.from_pending then t.sf_id else p.sf_id end,
         custom_fields = t.custom_fields || p.cust,
         account_id = case when p.refs_res ? 'account_id' then (p.refs_res ->> 'account_id')::uuid else t.account_id end,
         last_name = case when p.vals ? 'last_name' then r.last_name else t.last_name end,
         first_name = case when p.vals ? 'first_name' then r.first_name else t.first_name end,
         last_name_kana = case when p.vals ? 'last_name_kana' then r.last_name_kana else t.last_name_kana end,
         first_name_kana = case when p.vals ? 'first_name_kana' then r.first_name_kana else t.first_name_kana end,
         title = case when p.vals ? 'title' then r.title else t.title end,
         department = case when p.vals ? 'department' then r.department else t.department end,
         email = case when p.vals ? 'email' then r.email else t.email end,
         phone = case when p.vals ? 'phone' then r.phone else t.phone end,
         mobile_phone = case when p.vals ? 'mobile_phone' then r.mobile_phone else t.mobile_phone end,
         lead_source = case when p.vals ? 'lead_source' then r.lead_source else t.lead_source end,
         description = case when p.vals ? 'description' then coalesce(r.description, '') else t.description end,
         owner_id = case when p.vals ? 'owner_id' then r.owner_id else t.owner_id end,
         updated_by = v_actor
    from crm_sf_plan p
    cross join lateral jsonb_populate_record(null::public.crm_contacts, p.vals) r
   where p.sobject = 'Contact' and p.status = 'update' and p.changed and t.id = p.local_id;

  -- 取引先の parent_id（作成した取引先も含めて、最後に入れる）
  update public.crm_accounts t
     set parent_id = (p.refs_res ->> 'parent_id')::uuid, updated_by = v_actor
    from crm_sf_plan p
   where p.sobject = 'Account' and p.status in ('create', 'update') and p.refs_res ? 'parent_id'
     and t.id = p.local_id and t.parent_id is distinct from (p.refs_res ->> 'parent_id')::uuid;

  -- links（作る・直す）
  insert into public.crm_sf_links as l (space_id, org_id, sf_org_id, sobject, local_id, sf_id, base, sf_modstamp, sf_deleted,
                                        pending_refs, last_error, updated_by)
  select v_set.space_id, v_set.org_id, v_conn.sf_org_id, p.sobject, p.local_id, p.sf_id, coalesce(p.base, '{}'), p.modstamp,
         p.deleted, p.pending, null, v_actor
    from crm_sf_plan p
   where p.status in ('create', 'update') and not p.from_pending
  on conflict (space_id, sobject, local_id) do update
    set sf_id = excluded.sf_id,
        base = excluded.base,
        sf_modstamp = excluded.sf_modstamp,
        sf_deleted = excluded.sf_deleted,
        pending_refs = case when excluded.sf_deleted then '{}'::jsonb
                       else (l.pending_refs - (select coalesce(array_agg(k), '{}') from jsonb_object_keys(
                          (select p2.refs from crm_sf_plan p2 where p2.sobject = excluded.sobject and p2.sf_id = excluded.sf_id)) k))
                       || excluded.pending_refs end,
        last_error = null,
        updated_by = excluded.updated_by;

  -- pending から来た行: 解けた参照を外す
  update public.crm_sf_links l
     set pending_refs = (l.pending_refs - (select coalesce(array_agg(k), '{}') from jsonb_object_keys(p.refs_res) k)),
         updated_by = v_actor
    from crm_sf_plan p
   where p.from_pending and p.status = 'update' and l.space_id = v_set.space_id and l.sobject = p.sobject and l.local_id = p.local_id;

  -- 確定した対応表に無い参照は、pending_refs から外す（対応表から外した参照を、あとで古い値のまま結び直さない）
  update public.crm_sf_links l
     set pending_refs = coalesce((select jsonb_object_agg(x.key, x.value) from jsonb_each(l.pending_refs) x
                                   where coalesce((v_map -> l.sobject -> 'refs') ? x.key, false)), '{}'::jsonb),
         updated_by = v_actor
   where l.space_id = v_set.space_id and l.sf_org_id = v_conn.sf_org_id and l.pending_refs <> '{}'::jsonb
     and exists (select 1 from jsonb_object_keys(l.pending_refs) k where not coalesce((v_map -> l.sobject -> 'refs') ? k, false));

  -- 活動の付け替えが数えた数を超えていないか（超えていたら全部取り消す）
  select count(*) into v_act_after
    from public.crm_activities a join crm_sf_act s on s.id = a.id
   where a.account_id is distinct from s.account_id;
  if v_act_after > v_act then
    raise exception 'crm_sf_apply: activities moved beyond the counted number' using errcode = 'P0001';
  end if;

  delete from public.crm_sf_apply_ctx where txid = txid_current();

  -- 9) retry_ids とカーソル、10) 完了
  update public.crm_sf_sync_settings s
     set retry_ids = v_retry,
         valve_bypass_once = false,
         cursors = s.cursors || coalesce((select jsonb_object_agg(x.key, x.value) from jsonb_each(coalesce(p_payload -> 'cursors', '{}')) x
                                          where v_set.objects ? x.key and jsonb_typeof(x.value) = 'string'
                                            and length(x.value #>> '{}') <= 64), '{}')
   where s.space_id = v_set.space_id;

  update public.crm_sf_sync_runs
     set state = 'done', counts = v_counts, applied_by = v_actor, finished_at = now(), heartbeat_at = now()
   where id = p_run;

  return jsonb_build_object('status', 'done', 'counts', v_counts);
end;
$$;

comment on function public.crm_sf_apply(uuid, uuid, jsonb) is
  'CRM の Salesforce 取り込みを書き込む（service role・経路 connector・実行者は確定した人だけ）。データ・カーソル・完了を 1 つのコミットに入れる';

revoke all on function public.crm_sf_apply(uuid, uuid, jsonb) from public, anon, authenticated, service_role;
grant execute on function public.crm_sf_apply(uuid, uuid, jsonb) to service_role;


-- =============================================================================
-- 節 9: 実行の取り出し（claim）
--   queued の run を running にし、claim_token を入れる（DB の時刻）。取れたら true。
-- =============================================================================

create or replace function public.crm_sf_claim_run(p_run uuid, p_token uuid)
  returns boolean
  language plpgsql
  security definer
  set search_path = public, pg_temp
as $$
declare
  n int;
begin
  if p_token is null then
    raise exception 'crm_sf_claim_run: token required' using errcode = '22023';
  end if;
  perform set_config('crm_sf.claiming', 'on', true);
  update public.crm_sf_sync_runs
     set state = 'running', claim_token = p_token, started_at = now(), heartbeat_at = now()
   where id = p_run and state = 'queued';
  get diagnostics n = row_count;
  perform set_config('crm_sf.claiming', 'off', true);
  return n = 1;
end;
$$;

revoke all on function public.crm_sf_claim_run(uuid, uuid) from public, anon, authenticated, service_role;
grant execute on function public.crm_sf_claim_run(uuid, uuid) to service_role;


-- =============================================================================
-- 節 9b: 定期の同期（pg_cron が 15 分ごとに /api/cron/crm-sf-sync を呼ぶ）
--   呼び先の URL は Vault の cron_connector_crm_sf_sync_url。未設定なら app_invoke_connector が警告だけ出して何もしない。
--   cron.job に無いときだけ登録する。pg_cron が無い環境では何もしない。
-- =============================================================================

do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron')
     and to_regprocedure('public.app_invoke_connector(text)') is not null then
    if not exists (select 1 from cron.job where jobname = 'crm-sf-sync') then
      perform cron.schedule('crm-sf-sync', '*/15 * * * *', $cron$select public.app_invoke_connector('crm_sf_sync')$cron$);
    end if;
  end if;
end $$;


-- =============================================================================
-- 節 10: カタログの確認
-- =============================================================================

select public.crm_assert_catalog();

-- =============================================================================
-- ロールバック
--   select cron.unschedule('crm-sf-sync');
--   drop function if exists public.crm_sf_claim_run(uuid, uuid);
--   drop function if exists public.crm_sf_apply(uuid, uuid, jsonb);
--   drop trigger if exists zz_crm_sf_guard on public.crm_accounts; drop trigger if exists zz_crm_sf_guard on public.crm_contacts;
--   drop function if exists public.crm_sf_guard(); drop function if exists public.crm_sf_protected(uuid, text, uuid);
--   drop function if exists public.rpc_crm_sf_confirm(uuid, uuid);
--   drop function if exists public.crm_sf_locked_from_map(jsonb); drop function if exists public.crm_sf_map_valid(jsonb, jsonb);
--   drop function if exists public.crm_sf_value_columns(text); drop function if exists public.crm_sf_ref_columns(text);
--   （rpc_crm_sf_save_settings は 20261210224930 の定義を流し直す）
--   drop function if exists public.crm_sf_lock_space(uuid);
--   drop trigger if exists crm_sf_connections_unconfirm_ins / _upd / crm_sf_connections_generation on public.crm_sf_connections;
--   drop trigger if exists crm_sf_runs_stamp / crm_sf_runs_freeze on public.crm_sf_sync_runs; と各関数
--   drop table if exists public.crm_sf_apply_ctx; drop table if exists public.crm_sf_links;
--   drop trigger if exists crm_sf_links_drop_local on public.crm_accounts / public.crm_contacts;
--   （change_log_redact は 20260926091821 の定義を流し直す）
--   列（revision 等）は残してよい。一意インデックスは (space_id, sf_id) を作り直してから 15 桁の方を消す。
--   *_space_sf_id15_idx は 20261206160000_crm_mcp_write.sql 節 6 の create index を流し直す。
--   drop function if exists public.crm_sf_id_ok(text, text);
--   （crm_activities_derive は 20261206200500_crm_picklist_settings.sql の定義を流し直す）
-- =============================================================================
