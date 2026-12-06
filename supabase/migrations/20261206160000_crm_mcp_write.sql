-- =============================================================================
-- CRM PR11: 外の AI・CLI から営業データを 1 件ずつ書く（crm_upsert・crm_convert_lead・crm_delete）
--
--   節 1) mcp_crm_write_hits ＋ crm_consume_write_quota: 鍵ごとの書き込み回数の上限（1 分あたり 60 回。CRM の書く道具の合計）
--   節 2) _actor_can_manage_crm: app_can_manage_crm と同じ判定を p_actor で（削除の確認が使う）
--   節 3) crm_dry_run_delete / crm_confirm_delete: 1 件だけの削除の 2 段階確認（mcp_confirm_tokens を使う）
--   節 4) crm_merge_custom_fields: 独自の項目（custom_fields）の足し合わせを DB の中の 1 回の更新で行う（同時に書いても失われない）
--   節 5) crm_owner_eligible: 担当者にできる人（その space の営業データを使う設定があり、今も社内）
--   節 6) SF の Id は 15 / 18 文字どちらでも同じ行を指す: 照合用の索引 ＋ rpc_crm_import の照合
--
--   書き込みの本体（作る・直す）は TS 側が service role で直接 PostgREST に書く。ここで足すのは、
--   (a) 回数の数え方 (b) 削除の判定と 2 段階確認 だけ。第 1 層 mcp_authorize（md5 固定）と第 2 層 crm_authorize は変えない。
--   書いた人と経路（cli / mcp）は change_log_capture が x-agentpm-* ヘッダーから残す（service role のときだけ信用する既存の仕組み）。
--
--   削除の権限（RLS の _delete ポリシーと同じ）:
--     取引先・商談・リード … 編集のチェック かつ チェックを付けられる人（app_can_manage_crm 相当）
--     取引責任者・活動(Task)   … 編集のチェックだけ
--
-- 冪等: create table if not exists / create or replace function。権限は毎回 revoke → grant をやり直す。
-- 当て方: 先に migration、そのあとコード。新しい表と関数を足すだけで既存の行・関数は変えない
--   （api_keys への外部キーで api_keys を短い間ロックする）。
-- =============================================================================

-- =============================================================================
-- 節 1: 書き込み回数の上限
--   表 mcp_crm_write_hits(key_id, hit_at)  … 直近 60 秒の書き込みの数え。crm_ で始めない（crm_assert_catalog の対象外）。
--     行は関数だけが触る。上限に達すると行を足さないので、1 本の鍵あたり高々 limit 行しか残らない。鍵を消すと一緒に消える。
--   crm_consume_write_quota(key, limit)  … 1 回分を数える。上限に達していたら数えずに allowed=false と待ち時間を返す
--     同じ鍵の同時呼び出しは advisory lock で 1 本ずつ通す（数え漏れ・数えすぎを防ぐ）
-- =============================================================================

create table if not exists public.mcp_crm_write_hits (
  id      bigint generated always as identity primary key,
  key_id  uuid not null references public.api_keys (id) on delete cascade,
  hit_at  timestamptz not null default clock_timestamp()
);

create index if not exists mcp_crm_write_hits_key_hit_idx on public.mcp_crm_write_hits (key_id, hit_at);

alter table public.mcp_crm_write_hits enable row level security;
revoke all on table public.mcp_crm_write_hits from public, anon, authenticated, service_role;

comment on table public.mcp_crm_write_hits is
  'CRM の書く道具（crm_upsert・crm_convert_lead・crm_delete）の鍵ごとの直近 60 秒の回数。crm_consume_write_quota だけが触る';

create or replace function public.crm_consume_write_quota(p_key_id uuid, p_limit int default 60)
  returns jsonb
  language plpgsql
  volatile
  security definer
  set search_path = public
as $$
declare
  v_used   int;
  v_oldest timestamptz;
  v_retry  int;
begin
  if p_key_id is null or p_limit is null or p_limit < 1 then
    raise exception 'crm_consume_write_quota: key and a positive limit are required' using errcode = '22023';
  end if;

  -- 同じ鍵は 1 本ずつ（トランザクションの終わりで外れる）
  perform pg_advisory_xact_lock(hashtextextended('crm_write_quota:' || p_key_id::text, 0));

  delete from public.mcp_crm_write_hits
   where key_id = p_key_id and hit_at <= clock_timestamp() - interval '60 seconds';

  select count(*), min(hit_at) into v_used, v_oldest
    from public.mcp_crm_write_hits where key_id = p_key_id;

  if v_used >= p_limit then
    v_retry := greatest(1, ceil(extract(epoch from (v_oldest + interval '60 seconds' - clock_timestamp()))))::int;
    return jsonb_build_object('allowed', false, 'used', v_used, 'limit', p_limit, 'retry_after_seconds', v_retry);
  end if;

  insert into public.mcp_crm_write_hits (key_id, hit_at) values (p_key_id, clock_timestamp());
  return jsonb_build_object('allowed', true, 'used', v_used + 1, 'limit', p_limit, 'retry_after_seconds', 0);
end;
$$;

comment on function public.crm_consume_write_quota(uuid, int) is
  '鍵ごとの CRM 書き込みを 1 回数える（直近 60 秒・既定 60 回）。上限なら数えずに allowed=false と retry_after_seconds を返す。service_role だけ';

revoke all on function public.crm_consume_write_quota(uuid, int) from public, anon, authenticated, service_role;
grant execute on function public.crm_consume_write_quota(uuid, int) to service_role;

-- ロールバック（節 1）:
--   drop function if exists public.crm_consume_write_quota(uuid, int);
--   drop table if exists public.mcp_crm_write_hits;


-- =============================================================================
-- 節 2: _actor_can_manage_crm
--   app_can_manage_crm(p_space, p_org) と同じ判定を、呼んだ人（auth.uid()）ではなく p_actor で行う。
--   space がその組織のもの ＋（組織の owner / admin、または 組織の社内（owner / admin / member）でその space の admin）。
--   外からは呼べない（definer の関数の中からだけ使う）。
-- =============================================================================

create or replace function public._actor_can_manage_crm(p_actor uuid, p_space uuid, p_org uuid)
  returns boolean
  language sql
  stable
  security definer
  set search_path = public
as $$
  select p_actor is not null
     and exists (select 1 from public.spaces s where s.id = p_space and s.org_id = p_org)
     and ( exists (select 1 from public.org_memberships m
                    where m.org_id = p_org and m.user_id = p_actor and m.role in ('owner', 'admin'))
           or ( exists (select 1 from public.org_memberships m
                         where m.org_id = p_org and m.user_id = p_actor and m.role in ('owner', 'admin', 'member'))
                -- 役割が無いと NULL になるので、必ず真偽にする
                and coalesce((select sm.role from public.space_memberships sm
                               where sm.space_id = p_space and sm.user_id = p_actor) = 'admin', false) ) );
$$;

comment on function public._actor_can_manage_crm(uuid, uuid, uuid) is
  'app_can_manage_crm と同じ判定を p_actor で行う（crm_dry_run_delete / crm_confirm_delete が使う）。外からは呼べない';

revoke all on function public._actor_can_manage_crm(uuid, uuid, uuid) from public, anon, authenticated, service_role;

-- ロールバック（節 2。節 3 を外したあと）:
--   drop function if exists public._actor_can_manage_crm(uuid, uuid, uuid);


-- =============================================================================
-- 節 3: 削除の 2 段階確認（1 件だけ）
--   crm_dry_run_delete(key, actor, space, object, id)  … 判定して、確認トークン（5 分・1 回だけ）を返す。何も消さない
--   crm_confirm_delete(key, actor, token, space, object, expect_id) … トークン（と、指した space・種類・id が予告と同じこと）を確かめ、判定をもう一度して、1 件を消す
--   object は Account / Contact / Opportunity / Lead / Task。Task は crm_activities の sobject = 'Task'。
--   mcp_confirm_tokens を使う（action = 'crm_delete'・resource_type = 'crm_<小文字>'・resource_ids は 1 件）。
--     タスク用の mcp_confirm_delete は action を見ないので、CRM のトークンを渡されても何も消さない（resource_type が task でない）。
--   業務上の結果は jsonb の success / error で返す。error: not_found / forbidden / manage_required / invalid_token
--     引数が不正なら 22023。外部キーで消せないとき（商談を持つ取引先など）は 23503 のまま上へ出す（トークンは使い切らない）。
--   削除は change_log が（経路・本人つきで）残す。確認の時点でも判定をやり直すので、5 分の間に権限が外れたら消せない。
-- =============================================================================

create or replace function public.crm_dry_run_delete(
  p_key_id uuid, p_actor uuid, p_space uuid, p_object text, p_id uuid
)
  returns jsonb
  language plpgsql
  volatile
  security definer
  set search_path = public, extensions
as $$
declare
  v_org     uuid;
  v_table   text;
  v_extra   text := '';
  v_label   text;
  v_found   uuid;
  v_token   text;
begin
  if p_key_id is null or p_actor is null or p_space is null or p_id is null then
    raise exception 'crm_dry_run_delete: key, actor, space and id are required' using errcode = '22023';
  end if;

  v_table := case p_object
    when 'Account' then 'crm_accounts'
    when 'Contact' then 'crm_contacts'
    when 'Opportunity' then 'crm_opportunities'
    when 'Lead' then 'crm_leads'
    when 'Task' then 'crm_activities'
    else null end;
  if v_table is null then
    raise exception 'crm_dry_run_delete: unsupported object %', p_object using errcode = '22023';
  end if;
  if p_object = 'Task' then v_extra := ' and sobject = ''Task'''; end if;

  select s.org_id into v_org from public.spaces s where s.id = p_space;
  if v_org is null then
    return jsonb_build_object('success', false, 'error', 'not_found');
  end if;

  -- 権限は、対象の有無より先に確かめる（権限が無い人に、あるかないかを教えない）
  if not public._actor_can_write_crm(p_actor, p_space, v_org) then
    return jsonb_build_object('success', false, 'error', 'forbidden');
  end if;
  if p_object in ('Account', 'Opportunity', 'Lead') and not public._actor_can_manage_crm(p_actor, p_space, v_org) then
    return jsonb_build_object('success', false, 'error', 'manage_required');
  end if;

  execute format('select t.id, coalesce(to_jsonb(t)->>''name'', to_jsonb(t)->>''subject'', '''') from public.%I t where t.id = $1 and t.space_id = $2%s',
                 v_table, v_extra)
     into v_found, v_label using p_id, p_space;
  if v_found is null then
    return jsonb_build_object('success', false, 'error', 'not_found');
  end if;

  v_token := encode(gen_random_bytes(32), 'hex');
  insert into public.mcp_confirm_tokens (key_id, space_id, action, resource_type, resource_ids, affected_count, token_hash)
  values (p_key_id, p_space, 'crm_delete', 'crm_' || lower(p_object), array[p_id], 1,
          encode(digest(v_token, 'sha256'), 'hex'));

  return jsonb_build_object(
    'success', true, 'dry_run', true, 'object', p_object, 'id', p_id, 'label', v_label,
    'confirm_token', v_token, 'expires_in_seconds', 300);
end;
$$;

comment on function public.crm_dry_run_delete(uuid, uuid, uuid, text, uuid) is
  'CRM の 1 件削除の予告。判定（編集のチェック・取引先/商談/リードはさらに manage）をして確認トークンを返す。何も消さない。service_role だけ';

-- 引数を足したので、前の形（4 引数）は消す（同じ名前の関数が 2 つ残って、古い呼び方で space の確認を迂回されないように）
drop function if exists public.crm_confirm_delete(uuid, uuid, text, uuid);

create or replace function public.crm_confirm_delete(
  p_key_id uuid, p_actor uuid, p_confirm_token text, p_space uuid, p_object text, p_expect_id uuid default null
)
  returns jsonb
  language plpgsql
  volatile
  security definer
  set search_path = public, extensions
as $$
declare
  v_tok     record;
  v_org     uuid;
  v_object  text;
  v_table   text;
  v_extra   text := '';
  v_deleted int := 0;
begin
  if p_key_id is null or p_actor is null or p_confirm_token is null or p_space is null or p_object is null then
    raise exception 'crm_confirm_delete: key, actor, token, space and object are required' using errcode = '22023';
  end if;

  select * into v_tok
    from public.mcp_confirm_tokens
   where token_hash = encode(digest(p_confirm_token, 'sha256'), 'hex')
     and key_id = p_key_id
     and action = 'crm_delete'
     and used_at is null
     and expires_at > now()
   for update;
  if not found then
    return jsonb_build_object('success', false, 'error', 'invalid_token');
  end if;

  -- 呼んだ側が確認する space と種類が、予告したものと同じでなければ消さない（トークンも使わない）。
  -- 呼んだ側は、その space への権限を確かめたうえで来る。別の space のトークンでは確定できない
  if v_tok.space_id is distinct from p_space or v_tok.resource_type is distinct from 'crm_' || lower(p_object) then
    return jsonb_build_object('success', false, 'error', 'target_mismatch');
  end if;

  -- 呼んだ人が「この行を消す」と指した id が、予告した行と違えば消さない（トークンも使わない）。
  -- 予告を 2 つ並べて、トークンを取り違えた呼び出しで別の行が消えるのを防ぐ
  if p_expect_id is not null and v_tok.resource_ids[1] is distinct from p_expect_id then
    return jsonb_build_object('success', false, 'error', 'target_mismatch');
  end if;

  v_object := case v_tok.resource_type
    when 'crm_account' then 'Account'
    when 'crm_contact' then 'Contact'
    when 'crm_opportunity' then 'Opportunity'
    when 'crm_lead' then 'Lead'
    when 'crm_task' then 'Task'
    else null end;
  if v_object is null then
    return jsonb_build_object('success', false, 'error', 'invalid_token');
  end if;
  v_table := case v_object
    when 'Account' then 'crm_accounts'
    when 'Contact' then 'crm_contacts'
    when 'Opportunity' then 'crm_opportunities'
    when 'Lead' then 'crm_leads'
    else 'crm_activities' end;
  if v_object = 'Task' then v_extra := ' and sobject = ''Task'''; end if;

  -- 予告から 5 分の間に権限が外れていないか、もう一度確かめる
  select s.org_id into v_org from public.spaces s where s.id = v_tok.space_id;
  if v_org is null or not public._actor_can_write_crm(p_actor, v_tok.space_id, v_org) then
    return jsonb_build_object('success', false, 'error', 'forbidden');
  end if;
  if v_object in ('Account', 'Opportunity', 'Lead') and not public._actor_can_manage_crm(p_actor, v_tok.space_id, v_org) then
    return jsonb_build_object('success', false, 'error', 'manage_required');
  end if;

  execute format('delete from public.%I where id = $1 and space_id = $2%s', v_table, v_extra)
    using v_tok.resource_ids[1], v_tok.space_id;
  get diagnostics v_deleted = row_count;

  update public.mcp_confirm_tokens set used_at = now() where id = v_tok.id;

  return jsonb_build_object('success', true, 'deleted_count', v_deleted, 'object', v_object, 'id', v_tok.resource_ids[1]);
end;
$$;

comment on function public.crm_confirm_delete(uuid, uuid, text, uuid, text, uuid) is
  'CRM の 1 件削除の実行。確認トークン（その鍵・crm_delete・未使用・5 分以内）が、呼んだ側の言う space・種類（と p_expect_id の行）の予告であることと、判定をもう一度確かめて 1 件消す。service_role だけ';

revoke all on function public.crm_dry_run_delete(uuid, uuid, uuid, text, uuid) from public, anon, authenticated, service_role;
revoke all on function public.crm_confirm_delete(uuid, uuid, text, uuid, text, uuid) from public, anon, authenticated, service_role;
grant execute on function public.crm_dry_run_delete(uuid, uuid, uuid, text, uuid) to service_role;
grant execute on function public.crm_confirm_delete(uuid, uuid, text, uuid, text, uuid) to service_role;

-- ロールバック（節 3）:
--   drop function if exists public.crm_confirm_delete(uuid, uuid, text, uuid, text, uuid);
--   drop function if exists public.crm_dry_run_delete(uuid, uuid, uuid, text, uuid);
--   delete from public.mcp_confirm_tokens where action = 'crm_delete';


-- =============================================================================
-- 節 4: crm_merge_custom_fields
--   独自の項目（custom_fields）を「今の値に足す・消す」を DB の中の 1 回の UPDATE で行う。
--   TS が読んでから書き戻すと、同時に別の項目を書いた更新が黙って消える（後勝ち）ので、足し合わせは DB に寄せる。
--   invoker: 呼んだ service_role の権限で書く（列の権限・change_log の経路と本人の記録は、直接書くときと同じ）。
--   行は p_space と種類で絞る（別の space の行は動かさない）。Task は sobject = 'Task'・Lead は取引開始済みを除く。
--   戻りは更新後の行（jsonb）。対象が無ければ null。種類が不正なら 22023。
-- =============================================================================

create or replace function public.crm_merge_custom_fields(
  p_space uuid, p_object text, p_id uuid, p_set jsonb, p_remove text[]
)
  returns jsonb
  language plpgsql
  volatile
  security invoker
  set search_path = public
as $$
declare
  v_table text;
  v_extra text := '';
  v_row   jsonb;
begin
  if p_space is null or p_id is null then
    raise exception 'crm_merge_custom_fields: space and id are required' using errcode = '22023';
  end if;
  if p_set is not null and jsonb_typeof(p_set) <> 'object' then
    raise exception 'crm_merge_custom_fields: set must be a json object' using errcode = '22023';
  end if;

  v_table := case p_object
    when 'Account' then 'crm_accounts'
    when 'Contact' then 'crm_contacts'
    when 'Opportunity' then 'crm_opportunities'
    when 'Lead' then 'crm_leads'
    when 'Task' then 'crm_activities'
    else null end;
  if v_table is null then
    raise exception 'crm_merge_custom_fields: unsupported object %', p_object using errcode = '22023';
  end if;
  if p_object = 'Task' then v_extra := ' and t.sobject = ''Task'''; end if;
  if p_object = 'Lead' then v_extra := ' and not t.is_converted'; end if;

  execute format(
    'update public.%I t set custom_fields = (coalesce(t.custom_fields, ''{}''::jsonb) || coalesce($1, ''{}''::jsonb)) - coalesce($2, array[]::text[])
      where t.id = $3 and t.space_id = $4%s returning to_jsonb(t)', v_table, v_extra)
    into v_row using p_set, p_remove, p_id, p_space;
  return v_row;
end;
$$;

comment on function public.crm_merge_custom_fields(uuid, text, uuid, jsonb, text[]) is
  '独自の項目を今の値に足す・消す（DB の中の 1 回の UPDATE）。同じ space の行だけ。更新後の行を返し、無ければ null。service_role だけ';

revoke all on function public.crm_merge_custom_fields(uuid, text, uuid, jsonb, text[]) from public, anon, authenticated, service_role;
grant execute on function public.crm_merge_custom_fields(uuid, text, uuid, jsonb, text[]) to service_role;

-- ロールバック（節 4）:
--   drop function if exists public.crm_merge_custom_fields(uuid, text, uuid, jsonb, text[]);


-- =============================================================================
-- 節 5: crm_owner_eligible
--   担当者（OwnerId）にできる人か。その space の営業データを使う設定（crm_space_access）があり、いま社内であること。
--   リードの取引開始（rpc_crm_lead_convert_as）の担当者の確かめと同じ条件（space の役割が client / vendor になった人は外れる）。
-- =============================================================================

create or replace function public.crm_owner_eligible(p_space uuid, p_user uuid)
  returns boolean
  language sql
  stable
  security definer
  set search_path = public
as $$
  select p_user is not null
     and exists (select 1 from public.crm_space_access a
                  where a.space_id = p_space and a.user_id = p_user
                    and public._actor_is_space_internal(p_user, a.space_id, a.org_id));
$$;

comment on function public.crm_owner_eligible(uuid, uuid) is
  '担当者にできる人か（その space の営業データを使う設定があり、今も社内）。crm_upsert の OwnerId の確かめが使う。service_role だけ';

revoke all on function public.crm_owner_eligible(uuid, uuid) from public, anon, authenticated, service_role;
grant execute on function public.crm_owner_eligible(uuid, uuid) to service_role;

-- ロールバック（節 5）:
--   drop function if exists public.crm_owner_eligible(uuid, uuid);


-- =============================================================================
-- 節 6: SF の Id は 15 / 18 文字どちらでも同じ行を指す
--   SF の Id は 15 文字（大文字小文字を区別）と、その 15 文字に検査用の 3 文字を足した 18 文字がある。
--   同じ space の中で、15 / 18 文字の値は先頭 15 文字で照らす（それ以外の値は完全一致のまま）。
--   crm_upsert（TS）と取り込み（rpc_crm_import）が同じ決まりで引くので、15 文字で取り込んだ行を
--   18 文字の書き込みが二重に作らない。照合用の索引は、その式に合わせた式索引。
--   rpc_crm_import は PR6a の関数を、sf_id の照合 2 か所だけ変えて作り直す（invoker・権限・引数は同じ）。
-- =============================================================================

create index if not exists crm_accounts_space_sf_id15_idx on public.crm_accounts
  (space_id, (case when length(sf_id) in (15, 18) then left(sf_id, 15) else sf_id end)) where sf_id is not null;
create index if not exists crm_contacts_space_sf_id15_idx on public.crm_contacts
  (space_id, (case when length(sf_id) in (15, 18) then left(sf_id, 15) else sf_id end)) where sf_id is not null;
create index if not exists crm_opportunities_space_sf_id15_idx on public.crm_opportunities
  (space_id, (case when length(sf_id) in (15, 18) then left(sf_id, 15) else sf_id end)) where sf_id is not null;
create index if not exists crm_leads_space_sf_id15_idx on public.crm_leads
  (space_id, (case when length(sf_id) in (15, 18) then left(sf_id, 15) else sf_id end)) where sf_id is not null;
create index if not exists crm_activities_space_sf_id15_idx on public.crm_activities
  (space_id, (case when length(sf_id) in (15, 18) then left(sf_id, 15) else sf_id end)) where sf_id is not null;

create or replace function public.rpc_crm_import(
  p_space   uuid,
  p_sobject text,
  p_rows    jsonb,
  p_match   text default null,
  p_commit  boolean default false
)
  returns jsonb
  language plpgsql
  security invoker
  set search_path = pg_catalog, public
as $$
declare
  v_org       uuid;
  v_table     text;
  v_cols      text[];
  v_refs      text[];
  v_row       jsonb;
  v_data      jsonb;
  v_cf        jsonb;
  v_key       text;
  v_val       jsonb;
  v_ids       uuid[];
  v_id        uuid;
  v_ref_id    uuid;
  v_target    text;
  v_n         int := 0;
  v_inserted  int := 0;
  v_updated   int := 0;
  v_errors    jsonb := '[]'::jsonb;
  v_nerr      int := 0;
  v_committed boolean := false;
  v_set       text;
  v_ins_cols  text;
  v_ins_vals  text;
  v_state     text;
  v_msg       text;
  -- SF の Id は 15 文字（大文字小文字を区別）と 18 文字（その 15 文字＋検査用の 3 文字）が同じ行を指す。
  -- 15 / 18 文字の値は先頭 15 文字で、それ以外の値は完全一致で照らす（短い値が前方一致で混ざらない）
  v_sfmatch   constant text := 'sf_id is not null and (case when length(sf_id) in (15, 18) then left(sf_id, 15) else sf_id end) = (case when length($2) in (15, 18) then left($2, 15) else $2 end)';
begin
  -- 種類 → 表・書ける列・参照の鍵
  case p_sobject
    when 'Account' then
      v_table := 'crm_accounts';
      v_cols := array['name','name_kana','type','industry','rating','phone','website','account_number','account_source',
        'corporate_number','annual_revenue','number_of_employees','parent_id','billing_postal_code','billing_state',
        'billing_city','billing_street','billing_country','description','owner_id','archived_at'];
      v_refs := array['parent_ref'];
    when 'Contact' then
      v_table := 'crm_contacts';
      v_cols := array['account_id','last_name','first_name','last_name_kana','first_name_kana','title','department',
        'email','phone','mobile_phone','lead_source','description','owner_id'];
      v_refs := array['account_ref'];
    when 'Opportunity' then
      v_table := 'crm_opportunities';
      v_cols := array['account_id','name','stage_name','amount','close_date','probability','forecast_category','type',
        'lead_source','next_step','description','owner_id'];
      v_refs := array['account_ref'];
    when 'Lead' then
      v_table := 'crm_leads';
      v_cols := array['last_name','first_name','last_name_kana','first_name_kana','company','company_kana','title',
        'email','phone','mobile_phone','website','status','lead_source','industry','rating','annual_revenue',
        'number_of_employees','postal_code','state','city','street','country','description','owner_id'];
      v_refs := array[]::text[];
    when 'Task' then
      v_table := 'crm_activities';
      v_cols := array['subject','description','owner_id','who_contact_id','who_lead_id','what_account_id',
        'what_opportunity_id','activity_date','status','priority','task_subtype','call_type','is_reminder_set','reminder_at'];
      v_refs := array['what_account_ref','what_opportunity_ref','who_contact_ref','who_lead_ref'];
    else
      raise exception 'unknown sobject: %', p_sobject using errcode = '22023';
  end case;

  if p_match is not null and not (
       (p_match = 'name' and p_sobject in ('Account'))
    or (p_match = 'email' and p_sobject in ('Contact', 'Lead'))
    or (p_match = 'name_account' and p_sobject = 'Opportunity')
    or (p_match = 'subject_date' and p_sobject = 'Task')) then
    raise exception 'match % is not allowed for %', p_match, p_sobject using errcode = '22023';
  end if;

  if p_rows is null or jsonb_typeof(p_rows) <> 'array' then
    raise exception 'rows must be an array' using errcode = '22023';
  end if;
  if jsonb_array_length(p_rows) > 2000 then
    raise exception 'too many rows: % (max 2000)', jsonb_array_length(p_rows) using errcode = '22023';
  end if;

  select s.org_id into v_org from public.spaces s where s.id = p_space;
  if v_org is null or not public.app_can_write_crm(p_space, v_org) or not public.mfa_satisfied() then
    raise exception 'not allowed' using errcode = '42501';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('crm_import:' || p_space::text || ':' || p_sobject, 0));

  begin
    for v_row in select value from jsonb_array_elements(p_rows) loop
      v_n := v_n + 1;
      begin
        if jsonb_typeof(v_row) <> 'object' then
          raise exception 'row_not_object' using errcode = '22023';
        end if;

        -- 値が null の鍵は落とす（空のセルで消さない）
        v_data := coalesce((select jsonb_object_agg(e.key, e.value) from jsonb_each(v_row) e where jsonb_typeof(e.value) <> 'null'), '{}'::jsonb);

        v_cf := v_data -> 'custom_fields';
        if v_cf is not null and jsonb_typeof(v_cf) <> 'object' then
          raise exception 'custom_fields_not_object' using errcode = '22023';
        end if;

        -- 参照の解決（uuid → sf_id → 名前。同じ space の中だけ）
        foreach v_key in array v_refs loop
          continue when not (v_data ? v_key);
          v_val := v_data -> v_key;
          v_target := case v_key
            when 'parent_ref' then 'crm_accounts'
            when 'account_ref' then 'crm_accounts'
            when 'what_account_ref' then 'crm_accounts'
            when 'what_opportunity_ref' then 'crm_opportunities'
            when 'who_contact_ref' then 'crm_contacts'
            when 'who_lead_ref' then 'crm_leads' end;
          v_ids := null;
          if (v_val #>> '{}') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
            execute format('select array_agg(id) from public.%I where space_id = $1 and id = $2::uuid', v_target)
              into v_ids using p_space, v_val #>> '{}';
          end if;
          if v_ids is null then
            execute format('select array_agg(id) from public.%I where space_id = $1 and ' || v_sfmatch, v_target)
              into v_ids using p_space, v_val #>> '{}';
          end if;
          if v_ids is null then
            if v_target = 'crm_accounts' then
              select array_agg(id) into v_ids from public.crm_accounts where space_id = p_space and name = v_val #>> '{}';
            elsif v_target = 'crm_opportunities' then
              -- 商談名は取引先ごとに重なりうるので、同じ行の取引先があれば絞る
              select array_agg(o.id) into v_ids from public.crm_opportunities o
               where o.space_id = p_space and o.name = v_val #>> '{}'
                 and (not (v_data ? 'what_account_id') or o.account_id = (v_data ->> 'what_account_id')::uuid);
            elsif v_target in ('crm_contacts', 'crm_leads') then
              execute format('select array_agg(id) from public.%I where space_id = $1 and lower(email) = lower($2)', v_target)
                into v_ids using p_space, v_val #>> '{}';
            end if;
          end if;
          if v_ids is null then
            raise exception 'ref_not_found:%', v_key using errcode = 'P0002';
          elsif cardinality(v_ids) > 1 then
            raise exception 'ref_ambiguous:%', v_key using errcode = '21000';
          end if;
          v_data := v_data - v_key || jsonb_build_object(case v_key
            when 'parent_ref' then 'parent_id'
            when 'account_ref' then 'account_id'
            else replace(v_key, '_ref', '_id') end, v_ids[1]);
        end loop;

        -- 関連先（what）は 1 つだけ。商談を引けたら、絞り込みに使った取引先は外す（account_id はトリガーが商談から入れる）
        if v_data ? 'what_opportunity_id' and v_data ? 'what_account_id' then
          v_data := v_data - 'what_account_id';
        end if;

        -- 知らない列は断る（SF の項目は画面側で custom_fields に寄せてから送る）
        for v_key in select k from jsonb_object_keys(v_data) k loop
          if not (v_key = any (v_cols) or v_key in ('id', 'sf_id', 'custom_fields')) then
            raise exception 'unknown_column:%', v_key using errcode = '42703';
          end if;
        end loop;

        -- 照合
        v_id := null;
        v_ids := null;
        if v_data ? 'id' then
          execute format('select array_agg(id) from public.%I where space_id = $1 and id = $2::uuid', v_table)
            into v_ids using p_space, v_data ->> 'id';
          if v_ids is null then
            raise exception 'not_found' using errcode = 'P0002';
          end if;
        elsif v_data ? 'sf_id' then
          execute format('select array_agg(id) from public.%I where space_id = $1 and ' || v_sfmatch, v_table)
            into v_ids using p_space, v_data ->> 'sf_id';
        elsif p_match = 'name' then
          if not (v_data ? 'name') then raise exception 'match_value_missing' using errcode = '23502'; end if;
          select array_agg(id) into v_ids from public.crm_accounts where space_id = p_space and name = v_data ->> 'name';
        elsif p_match = 'email' then
          if not (v_data ? 'email') then raise exception 'match_value_missing' using errcode = '23502'; end if;
          execute format('select array_agg(id) from public.%I where space_id = $1 and lower(email) = lower($2)', v_table)
            into v_ids using p_space, v_data ->> 'email';
        elsif p_match = 'name_account' then
          if not (v_data ? 'name') then raise exception 'match_value_missing' using errcode = '23502'; end if;
          select array_agg(id) into v_ids from public.crm_opportunities
           where space_id = p_space and name = v_data ->> 'name'
             and account_id is not distinct from (v_data ->> 'account_id')::uuid;
        elsif p_match = 'subject_date' then
          if not (v_data ? 'subject') then raise exception 'match_value_missing' using errcode = '23502'; end if;
          select array_agg(id) into v_ids from public.crm_activities
           where space_id = p_space and sobject = 'Task' and subject = v_data ->> 'subject'
             and activity_date is not distinct from (v_data ->> 'activity_date')::date
             and what_account_id is not distinct from (v_data ->> 'what_account_id')::uuid
             and what_opportunity_id is not distinct from (v_data ->> 'what_opportunity_id')::uuid
             and who_contact_id is not distinct from (v_data ->> 'who_contact_id')::uuid;
        end if;
        if cardinality(v_ids) > 1 then
          raise exception 'match_ambiguous' using errcode = '21000';
        end if;
        v_id := v_ids[1];

        if v_id is not null then
          select string_agg(format('%1$I = r.%1$I', k), ', ') into v_set
            from jsonb_object_keys(v_data) k where k not in ('id', 'custom_fields');
          if v_cf is not null then
            v_set := concat_ws(', ', v_set, 'custom_fields = coalesce(t.custom_fields, ''{}''::jsonb) || $3');
          end if;
          if v_set is not null then
            execute format('update public.%I t set %s from jsonb_populate_record(null::public.%I, $1) r where t.id = $2',
                           v_table, v_set, v_table)
              using v_data - 'custom_fields', v_id, coalesce(v_cf, '{}'::jsonb);
          end if;
          v_updated := v_updated + 1;
        else
          select string_agg(format('%I', k), ', '), string_agg(format('r.%I', k), ', ')
            into v_ins_cols, v_ins_vals
            from jsonb_object_keys(v_data) k;
          execute format('insert into public.%I (space_id, org_id%s%s) select $1, $2%s%s from jsonb_populate_record(null::public.%I, $3) r',
                         v_table,
                         case when v_ins_cols is null then '' else ', ' || v_ins_cols end,
                         case when p_sobject = 'Task' then ', sobject' else '' end,
                         case when v_ins_vals is null then '' else ', ' || v_ins_vals end,
                         case when p_sobject = 'Task' then ', ''Task''' else '' end,
                         v_table)
            using p_space, v_org, v_data;
          v_inserted := v_inserted + 1;
        end if;
      exception when others then
        get stacked diagnostics v_state = returned_sqlstate, v_msg = message_text;
        v_nerr := v_nerr + 1;
        if v_nerr <= 200 then
          v_errors := v_errors || jsonb_build_object('row', v_n, 'code', v_state, 'message', v_msg);
        end if;
      end;
    end loop;

    if p_commit and v_nerr = 0 then
      v_committed := true;
    else
      raise exception 'crm_import_rollback' using errcode = 'XCRMR';
    end if;
  exception when sqlstate 'XCRMR' then
    v_committed := false;
  end;

  return jsonb_build_object('inserted', v_inserted, 'updated', v_updated, 'errors', v_errors, 'committed', v_committed);
end $$;

revoke all on function public.rpc_crm_import(uuid, text, jsonb, text, boolean) from public, anon, authenticated;
grant execute on function public.rpc_crm_import(uuid, text, jsonb, text, boolean) to authenticated;

comment on function public.rpc_crm_import(uuid, text, jsonb, text, boolean) is
  'CRM の取り込み（PR6a）。invoker。2,000 行まで・1 トランザクション。予行または失敗が 1 行でもあれば全部巻き戻す。SF の Id は 15 / 18 文字どちらでも同じ行を指す（PR11）';

-- ロールバック（節 6）: 索引を落とし、rpc_crm_import は 20261206102008_crm_import.sql の定義で作り直す
--   drop index if exists public.crm_accounts_space_sf_id15_idx, public.crm_contacts_space_sf_id15_idx,
--     public.crm_opportunities_space_sf_id15_idx, public.crm_leads_space_sf_id15_idx, public.crm_activities_space_sf_id15_idx;
