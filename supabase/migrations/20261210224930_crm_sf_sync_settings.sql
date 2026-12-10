-- =============================================================================
-- CRM PR21a: Salesforce 同期の設定（crm_sf_sync_settings）と実行の記録（crm_sf_sync_runs）
--
-- 仕様: .claude/handoffs/crm/pr21-sf-import-decision.md（Fable 裁定。「21a の範囲」）
--
-- 21a は「読み取り＋設定＋予行」だけ。crm_ の行（取引先・責任者など）は 1 行も書かない。
--   links（crm_sf_links）・選択肢の対応（crm_sf_picklist_map）・書き込みの関数（crm_sf_apply）・読むだけのトリガーは 21b 以降で作る。
--
-- crm_sf_sync_settings（space ごとに 1 行）
--   向き・対象オブジェクト・項目の対応・残す側・確定の記録・カーソル。
--   locked_columns / fingerprint_version / backfill_until は 21b が使う（21a では空のまま持つだけ）。
--   direction は表の check では 3 値を許すが、保存する関数は 21a の間 'import' だけ受ける。
--   設定を変えたら確定（approved_*）を外して state を unconfirmed に戻す（21b の確定の前提）。
-- crm_sf_sync_runs（予行・本番の実行の記録）
--   unique (space_id) where state in ('queued','running'): 1 つの space で同時に動くのは 1 本だけ（23505 は「実行中」）。
--   予行（mode = 'dry'）もここへ行を作る。予行が書くのはこの表だけ。
--
-- 権限（2 表とも）:
--   crm_attach を通す（RLS・標準の 4 ポリシー・mfa・crm_touch・change_log）。読めるのは CRM を読める人（app_can_read_crm）。
--   ただし runs の change_log は、心拍（heartbeat_at だけの更新）を控えない（節 2）。
--   authenticated には select だけを列指定で grant する（insert / update / delete は grant しないので書けない）。
--   書くのは、設定は rpc_crm_sf_save_settings（definer・authenticated が呼ぶ）、runs は service role のルートだけ。
--   Realtime の publication には入れない。
--
-- 冪等: create table if not exists・制約は名前つき・crm_attach と grant は毎回やり直す。
-- 当て方: 新しい表と関数を作るだけ。既存の表・行は変えない。migration とコードの順番は問わない。
-- 不可逆な点: なし。
-- ロールバック:
--   drop function if exists public.rpc_crm_sf_save_settings(uuid, text, jsonb, jsonb, text);
--   drop table if exists public.crm_sf_sync_runs;   （change_log_capture_update のトリガーも表と一緒に消える）
--   drop table if exists public.crm_sf_sync_settings;
-- =============================================================================

do $$
begin
  set local lock_timeout = '3s';
  if to_regclass('public.crm_sf_sync_settings') is not null then
    execute 'lock table public.crm_sf_sync_settings in access exclusive mode';
  end if;
  if to_regclass('public.crm_sf_sync_runs') is not null then
    execute 'lock table public.crm_sf_sync_runs in access exclusive mode';
  end if;
end $$;


-- =============================================================================
-- 節 1: crm_sf_sync_settings
-- =============================================================================

create table if not exists public.crm_sf_sync_settings (
  space_id             uuid primary key,
  org_id               uuid not null,
  direction            text not null default 'import',
  objects              jsonb not null default '["Account","Contact"]'::jsonb,
  field_map            jsonb not null default '{}'::jsonb,
  conflict_winner      text not null default 'salesforce',
  sync_interval_minutes int not null default 15,
  approved_by          uuid references auth.users (id) on delete set null,
  approved_at          timestamptz,
  approved_fingerprint text,
  state                text not null default 'unconfirmed',
  cursors              jsonb not null default '{}'::jsonb,
  locked_columns       jsonb not null default '{}'::jsonb,
  fingerprint_version  int not null default 1,
  backfill_until       jsonb not null default '{}'::jsonb,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  updated_by           uuid references auth.users (id) on delete set null,
  constraint crm_sf_sync_settings_space_fkey foreign key (space_id, org_id)
    references public.spaces (id, org_id) on delete cascade,
  constraint crm_sf_sync_settings_direction_check check (direction in ('import', 'export', 'both')),
  constraint crm_sf_sync_settings_winner_check check (conflict_winner in ('salesforce', 'taskapp')),
  constraint crm_sf_sync_settings_state_check check (state in ('unconfirmed', 'confirmed', 'paused')),
  constraint crm_sf_sync_settings_interval_check check (sync_interval_minutes between 5 and 1440),
  constraint crm_sf_sync_settings_objects_check check (jsonb_typeof(objects) = 'array'),
  constraint crm_sf_sync_settings_field_map_check check (jsonb_typeof(field_map) = 'object'),
  constraint crm_sf_sync_settings_cursors_check check (jsonb_typeof(cursors) = 'object'),
  constraint crm_sf_sync_settings_locked_check check (jsonb_typeof(locked_columns) = 'object'),
  constraint crm_sf_sync_settings_backfill_check check (jsonb_typeof(backfill_until) = 'object'),
  constraint crm_sf_sync_settings_fp_version_check check (fingerprint_version >= 1),
  constraint crm_sf_sync_settings_fingerprint_check
    check (approved_fingerprint is null or approved_fingerprint ~ '^[0-9a-f]{64}$')
);

comment on table public.crm_sf_sync_settings is
  'CRM の Salesforce 同期: space ごとの設定（向き・対象・項目の対応・残す側・確定の記録）。保存は rpc_crm_sf_save_settings だけ';

select public.crm_attach('public.crm_sf_sync_settings'::regclass, 'manage');

grant select (space_id, org_id, direction, objects, field_map, conflict_winner, sync_interval_minutes,
              approved_by, approved_at, approved_fingerprint, state, cursors, locked_columns,
              fingerprint_version, backfill_until, created_at, updated_at, updated_by)
  on table public.crm_sf_sync_settings to authenticated;
grant select, insert, update, delete on table public.crm_sf_sync_settings to service_role;


-- =============================================================================
-- 節 2: crm_sf_sync_runs
-- =============================================================================

create table if not exists public.crm_sf_sync_runs (
  id            uuid primary key default gen_random_uuid(),
  space_id      uuid not null,
  org_id        uuid not null,
  mode          text not null,
  state         text not null default 'queued',
  heartbeat_at  timestamptz not null default now(),
  started_at    timestamptz,
  finished_at   timestamptz,
  fingerprint   text,
  sf_org_id     text,
  conn_id       uuid,
  counts        jsonb not null default '{}'::jsonb,
  stop_reason   text,
  requested_by  uuid references auth.users (id) on delete set null,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  updated_by    uuid references auth.users (id) on delete set null,
  constraint crm_sf_sync_runs_space_fkey foreign key (space_id, org_id)
    references public.spaces (id, org_id) on delete cascade,
  constraint crm_sf_sync_runs_mode_check check (mode in ('dry', 'apply')),
  constraint crm_sf_sync_runs_state_check
    check (state in ('queued', 'running', 'done', 'stopped', 'failed', 'abandoned')),
  constraint crm_sf_sync_runs_counts_check check (jsonb_typeof(counts) = 'object'),
  constraint crm_sf_sync_runs_fingerprint_check check (fingerprint is null or fingerprint ~ '^[0-9a-f]{64}$'),
  constraint crm_sf_sync_runs_sf_org_id_check check (sf_org_id is null or sf_org_id ~ '^00D[A-Za-z0-9]{15}$'),
  constraint crm_sf_sync_runs_stop_reason_check check (stop_reason is null or stop_reason ~ '^[a-z_]{1,40}$')
);

-- conn_id・sf_org_id: 実行を始めた時点の接続（crm_sf_connections.conn_id と SF の組織 ID）。切断・再接続で組織が入れ替わっても、
--   旧組織の結果を新しい組織のものとして残さないための基準（実行中と完了の直前にいまの接続と照合する）。
alter table public.crm_sf_sync_runs add column if not exists conn_id uuid;

comment on table public.crm_sf_sync_runs is
  'CRM の Salesforce 同期: 予行（dry）と本番（apply）の実行の記録。同時に動くのは space ごとに 1 本（部分一意インデックス）';

-- 同時の実行を 1 本に絞る。23505 は「実行中」として扱う
create unique index if not exists crm_sf_sync_runs_one_active
  on public.crm_sf_sync_runs (space_id) where state in ('queued', 'running');
-- 画面が「最後の予行」を引く・cron が止まった実行を探す
create index if not exists crm_sf_sync_runs_space_created_idx
  on public.crm_sf_sync_runs (space_id, created_at desc);

select public.crm_attach('public.crm_sf_sync_runs'::regclass, 'manage');

-- change_log: 心拍（heartbeat_at だけの更新）は控えない。
--   予行は SF を呼ぶたびに心拍を打つので、そのまま控えると 1 回の予行で change_log が数十行増える。
--   始まり（insert）・状態や結果が変わった更新・削除は、これまでどおり控える（誰が予行を押したかの記録になる）。
--   crm_attach が付けた change_log_capture（insert / update / delete）を、insert / delete だけに絞り直し、
--   update は heartbeat_at と updated_at 以外が変わったときだけ動く別のトリガーにする。
--   どちらも change_log_capture 関数を呼ぶので、crm_assert_catalog の「change_log_capture のトリガーがある」を満たす。
--   データの行（crm_accounts など）の change_log とは別の表で、予行はそちらへ何も書かない。
create or replace trigger change_log_capture
  after insert or delete on public.crm_sf_sync_runs
  for each row execute function public.change_log_capture('id');
create or replace trigger change_log_capture_update
  after update on public.crm_sf_sync_runs
  for each row
  when ((to_jsonb(old) - 'heartbeat_at' - 'updated_at') is distinct from (to_jsonb(new) - 'heartbeat_at' - 'updated_at'))
  execute function public.change_log_capture('id');

grant select (id, space_id, org_id, mode, state, heartbeat_at, started_at, finished_at, fingerprint,
              sf_org_id, conn_id, counts, stop_reason, requested_by, created_at, updated_at, updated_by)
  on table public.crm_sf_sync_runs to authenticated;
grant select, insert, update, delete on table public.crm_sf_sync_runs to service_role;


-- =============================================================================
-- 節 3: 設定を保存する関数
--   呼べる人: 組織の owner / admin または社内でその space の admin（app_can_manage_crm）で、編集のチェックもあり
--   （app_can_write_crm）、二要素認証が済んでいる人。つながっていない space には保存できない。
--   21a は向きが 'import' のときだけ受ける。対象は Account・Contact を 1 つ以上。
--   項目の対応は {"Account": ["Name", ...], "Contact": [...]}（選んだ対象ごと。SF の API 名の配列で、必須の項目を含む）。
--   入力の規則はルートの parseSettingsInput と同じ（ルートを通らずに直接呼んでも、同じ規則で断る）。実行権は authenticated に付けたまま。
--   向き・対象・項目の対応・残す側が変わったら、確定（approved_*）を外して state を unconfirmed に戻す。
--   項目の対応が変わったオブジェクトは、カーソルを最初に戻す。戻り値は「確定を外したか」。
-- =============================================================================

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

  -- 入力の形。ルート（src/lib/crm/sf-sync/settings.ts の parseSettingsInput）と同じ規則。
  --   ルートを通らずにこの関数を直接呼んでも、同じ規則で断る（最後の砦）。
  --   21a は取り込みだけ。対象は Account・Contact を 1 つ以上（重複なし）。
  --   項目の対応は、選んだ対象ごとに 1 つずつ（選んでいない対象の項目は入れない）。項目名は API 名の形（80 字まで）で、
  --   1 対象 200 個まで・重複なし・必須の項目（Account は Name・Contact は LastName）を含む。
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

  -- つながっていない space には保存しない
  if not exists (select 1 from public.crm_sf_connections c where c.space_id = p_space and c.org_id = v_org) then
    raise exception 'not connected' using errcode = 'P0002';
  end if;

  select * into v_old from public.crm_sf_sync_settings where space_id = p_space for update;
  v_exists := found;

  if not v_exists then
    insert into public.crm_sf_sync_settings
      (space_id, org_id, direction, objects, field_map, conflict_winner, state, updated_by)
    values (p_space, v_org, p_direction, p_objects, p_field_map, p_conflict_winner, 'unconfirmed', v_uid);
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
         approved_by = null,
         approved_at = null,
         approved_fingerprint = null,
         state = 'unconfirmed',
         updated_by = v_uid
   where space_id = p_space;
  return true;
end;
$$;

comment on function public.rpc_crm_sf_save_settings(uuid, text, jsonb, jsonb, text) is
  'CRM の Salesforce 同期の設定を保存する（付けられる人・編集のチェックあり・二要素認証済み）。21a は取り込みだけ。変えたら確定を外す。戻り値は確定を外したか';

revoke all on function public.rpc_crm_sf_save_settings(uuid, text, jsonb, jsonb, text) from public, anon, authenticated, service_role;
grant execute on function public.rpc_crm_sf_save_settings(uuid, text, jsonb, jsonb, text) to authenticated;


-- =============================================================================
-- 節 4: カタログの確認
-- =============================================================================

select public.crm_assert_catalog();
