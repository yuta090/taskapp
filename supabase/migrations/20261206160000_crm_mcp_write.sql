-- =============================================================================
-- CRM PR11: 外の AI・CLI から営業データを 1 件ずつ書く（crm_upsert・crm_convert_lead・crm_delete）
--
--   節 1) mcp_crm_write_hits ＋ crm_consume_write_quota: 鍵ごとの書き込み回数の上限（1 分あたり 60 回。CRM の書く道具の合計）
--   節 2) _actor_can_manage_crm: app_can_manage_crm と同じ判定を p_actor で（削除の確認が使う）
--   節 3) crm_dry_run_delete / crm_confirm_delete: 1 件だけの削除の 2 段階確認（mcp_confirm_tokens を使う）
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
--   crm_confirm_delete(key, actor, token, expect_id)   … トークン（と指した id が予告と同じこと）を確かめ、判定をもう一度して、1 件を消す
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

create or replace function public.crm_confirm_delete(p_key_id uuid, p_actor uuid, p_confirm_token text, p_expect_id uuid default null)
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
  if p_key_id is null or p_actor is null or p_confirm_token is null then
    raise exception 'crm_confirm_delete: key, actor and token are required' using errcode = '22023';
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

comment on function public.crm_confirm_delete(uuid, uuid, text, uuid) is
  'CRM の 1 件削除の実行。確認トークン（その鍵・crm_delete・未使用・5 分以内）と判定をもう一度確かめて 1 件消す。p_expect_id があれば、予告した行と同じときだけ消す。service_role だけ';

revoke all on function public.crm_dry_run_delete(uuid, uuid, uuid, text, uuid) from public, anon, authenticated, service_role;
revoke all on function public.crm_confirm_delete(uuid, uuid, text, uuid) from public, anon, authenticated, service_role;
grant execute on function public.crm_dry_run_delete(uuid, uuid, uuid, text, uuid) to service_role;
grant execute on function public.crm_confirm_delete(uuid, uuid, text, uuid) to service_role;

-- ロールバック（節 3）:
--   drop function if exists public.crm_confirm_delete(uuid, uuid, text, uuid);
--   drop function if exists public.crm_dry_run_delete(uuid, uuid, uuid, text, uuid);
--   delete from public.mcp_confirm_tokens where action = 'crm_delete';
