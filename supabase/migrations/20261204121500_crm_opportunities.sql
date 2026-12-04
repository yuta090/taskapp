-- =============================================================================
-- CRM PR3: 商談（SF の Opportunity）crm_opportunities と、フェーズの表 crm_opportunity_stages
--
-- 仕様: docs/spec/CRM_SPEC.md の 2-1（Opportunity の行）・2-2（PR3）・2-3・2-4、
--   .claude/handoffs/crm/crm-design.md の「フェーズの初期値」（Portal の 10 段）。
--   PR1（20261203130323_crm_access_accounts.sql）の crm_attach・判定の関数 3 つ・crm_touch・crm_assert_catalog を使う。
--   読む・書く人は取引先と同じ（crm_space_access にチェックがあり、今も社内であること）。
--   商談の削除は取引先と同じ「付けられる人で、編集のチェックもある人」だけ → crm_attach(…, 'manage')。
--   フェーズの表は読むだけ（設定画面は PR13）。authenticated には select しか付けない。
--
-- 節:
--   0) ロック（2 回目以降の適用で、既にある表を先に押さえる。初回は表が無いので何もしない）
--   1) crm_opportunity_stages（フェーズの表・列・索引）
--   2) crm_opportunities（商談の表・列・索引）
--   3) crm_opportunities_sync_stage（フェーズから完了・受注・確度を写すトリガー）
--   4) 取り付け（crm_attach）と列の grant
--   5) crm_seed_opportunity_stages（フェーズの初期値 10 段）と rpc_crm_enable_space への足し込み
--   6) すでに CRM を有効にした space へのフェーズの後追い投入
--   7) カタログの確認（crm_assert_catalog）
--
-- 冪等: create table / index は if not exists、関数は create or replace、取り付けと grant は付け直す。
--   フェーズの投入は on conflict do nothing（手で直した値を上書きしない）。何度流しても同じ形になる。
--
-- 当て方: 新しい表だけを作る。既存の表（spaces・crm_accounts）にはトリガーを付けない。外部キーを張るとき
--   spaces と crm_accounts を短い間ロックする（share row exclusive。読むのは止めない）。
--   rpc_crm_enable_space は create or replace で中身を置き換える（実行権は同じ形に付け直す）。
--
-- 依存: 20261203130323_crm_access_accounts.sql（crm_accounts・crm_attach・crm_assert_catalog・rpc_crm_enable_space）。
--
-- 不可逆な点: 適用そのものは既存の行を変えない（有効な space にフェーズの初期値が入るだけ）。
--   ロールバックで表を消すと商談・フェーズの手直しは戻らない（change_log の控えは残る）。
-- ロールバックは末尾の「ロールバック」節。
-- =============================================================================


-- =============================================================================
-- 節 0: ロック（既にある表だけ。取り付けのトリガーを付け直す前に押さえる。待つのは 3 秒まで）
-- =============================================================================

do $$
declare
  v_name text;
begin
  set local lock_timeout = '3s';
  foreach v_name in array array['crm_opportunity_stages', 'crm_opportunities'] loop
    if to_regclass('public.' || v_name) is not null then
      execute format('lock table public.%I in access exclusive mode', v_name);
    end if;
  end loop;
end $$;


-- =============================================================================
-- 節 1: フェーズの表（SF の OpportunityStage。space ごと）
--   商談の is_closed / is_won / 確度は、ここの属性を写す。値の文字列（日本語）を判定に使わない。
--   is_post_win: 受注後の手続き中（未完了のまま売上は立っている）。is_default: 新規の商談の既定（space に 1 つ）。
--   created_* / updated_* は crm_attach が要る列。名前（api_name）を変えたら商談が追従する（商談側の on update cascade）。
-- =============================================================================

create table if not exists public.crm_opportunity_stages (
  id                  uuid primary key default gen_random_uuid(),
  space_id            uuid not null,
  org_id              uuid not null,
  created_by          uuid default auth.uid() references auth.users (id) on delete set null,
  updated_by          uuid references auth.users (id) on delete set null,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  api_name            text not null check (char_length(api_name) between 1 and 80),
  label               text not null check (char_length(label) between 1 and 80),
  sort_order          int not null,
  is_active           boolean not null default true,
  is_closed           boolean not null default false,
  is_won              boolean not null default false,
  is_post_win         boolean not null default false,
  is_default          boolean not null default false,
  default_probability int not null check (default_probability between 0 and 100),
  forecast_category   text not null default 'Pipeline',
  constraint crm_opportunity_stages_space_fkey foreign key (space_id, org_id)
    references public.spaces (id, org_id) on delete cascade,
  constraint crm_opportunity_stages_space_api_key unique (space_id, api_name),
  constraint crm_opportunity_stages_won_is_closed check (is_closed or not is_won),
  constraint crm_opportunity_stages_post_win_open check (not (is_post_win and is_closed))
);

-- 新規の商談の既定のフェーズは、space に 1 つだけ
create unique index if not exists crm_opportunity_stages_one_default
  on public.crm_opportunity_stages (space_id) where is_default;

comment on table public.crm_opportunity_stages is
  'CRM の商談のフェーズ（SF の OpportunityStage）。space ごと。読めるのは商談と同じ人。書くのは service_role だけ（設定画面は PR13）';


-- =============================================================================
-- 節 2: 商談（SF の Opportunity）
--   <共通> の列: id・space_id・org_id・sf_id・custom_fields・created_by・updated_by・created_at・updated_at
--   account_id は SF どおり空可。入れるなら同じ space の取引先だけ（組み合わせ外部キー）。
--     商談がある取引先は消せない（on delete は既定の no action。restrict にしない:
--     space を消すときの連鎖削除が途中で止まらないように）。
--   stage_name はフェーズの表の api_name を指す（space 内。名前を変えたら追従）。渡さなければ既定のフェーズ（トリガー）。
--   close_date の既定は作成日 + 30 日（JST の日付）。is_closed / is_won はトリガーがフェーズから写す派生列。
-- =============================================================================

create table if not exists public.crm_opportunities (
  id                uuid primary key default gen_random_uuid(),
  space_id          uuid not null,
  org_id            uuid not null,
  sf_id             text,
  custom_fields     jsonb not null default '{}'::jsonb,
  created_by        uuid default auth.uid() references auth.users (id) on delete set null,
  updated_by        uuid references auth.users (id) on delete set null,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  account_id        uuid,
  name              text not null check (char_length(name) between 1 and 120),
  stage_name        text not null,
  amount            numeric(16, 2),
  close_date        date not null default ((now() at time zone 'Asia/Tokyo')::date + 30),
  probability       int check (probability between 0 and 100),
  forecast_category text,
  is_closed         boolean not null default false,
  is_won            boolean not null default false,
  type              text,
  lead_source       text,
  next_step         text,
  description       text not null default '' check (char_length(description) <= 32000),
  owner_id          uuid references auth.users (id) on delete set null,
  constraint crm_opportunities_space_fkey foreign key (space_id, org_id)
    references public.spaces (id, org_id) on delete cascade,
  constraint crm_opportunities_id_space_key unique (id, space_id),
  constraint crm_opportunities_account_fkey foreign key (account_id, space_id)
    references public.crm_accounts (id, space_id),
  constraint crm_opportunities_stage_fkey foreign key (space_id, stage_name)
    references public.crm_opportunity_stages (space_id, api_name) on update cascade
);

create index if not exists crm_opportunities_space_open_idx
  on public.crm_opportunities (space_id, close_date) where not is_closed;
create index if not exists crm_opportunities_space_closed_idx
  on public.crm_opportunities (space_id, updated_at desc) where is_closed;
-- 取引先の Inspector の「商談」で探すため。取引先を消すときの外部キーの確認にも使う
create index if not exists crm_opportunities_account_idx
  on public.crm_opportunities (account_id) where account_id is not null;
-- フェーズの名前を変えたときの追従（on update cascade）と、フェーズを消すときの使用中の確認のため
create index if not exists crm_opportunities_stage_idx
  on public.crm_opportunities (space_id, stage_name);
create unique index if not exists crm_opportunities_space_sf_id_key
  on public.crm_opportunities (space_id, sf_id) where sf_id is not null;

comment on table public.crm_opportunities is
  'CRM の商談（SF の Opportunity）。space 単位。読み書きは crm_space_access のチェックの人だけ（app_can_read_crm / app_can_write_crm）。削除は付けられる人だけ';


-- =============================================================================
-- 節 3: フェーズから派生列を写すトリガー（before insert or update）
--   - is_closed / is_won は、いつでもフェーズの属性と同じにする（service role が直接書いても食い違わない）。
--   - 作るとき stage_name が空なら、space の既定のフェーズを入れる。
--   - 確度・売上予測分類は、「作るとき」と「別のフェーズに付け替えたとき」にフェーズの既定値を入れる。
--     同じ文で明示した値（作るときは値あり・付け替えでは更新前と違う値）は残す。
--     フェーズの名前の変更に追従しただけ（元の名前のフェーズがもう無い）では動かさない。
--   - フェーズが無い・見つからないときは何もしない（空は not null、知らない名前は外部キーが 23503 で断る）。
--   invoker: 呼んだ人の権限で、フェーズの表を読む（編集のチェックのある人は読める）。実行権は誰にも付けない。
-- =============================================================================

create or replace function public.crm_opportunities_sync_stage()
  returns trigger
  language plpgsql
  set search_path = pg_catalog, public
as $$
declare
  v_stage   public.crm_opportunity_stages%rowtype;
  v_changed boolean;
begin
  if tg_op = 'INSERT' and new.stage_name is null then
    select s.api_name into new.stage_name
      from public.crm_opportunity_stages s
     where s.space_id = new.space_id and s.is_default
     limit 1;
  end if;

  if new.stage_name is null then
    return new;
  end if;

  select * into v_stage
    from public.crm_opportunity_stages s
   where s.space_id = new.space_id and s.api_name = new.stage_name;
  if not found then
    return new;
  end if;

  new.is_closed := v_stage.is_closed;
  new.is_won := v_stage.is_won;

  if tg_op = 'INSERT' then
    v_changed := true;
  else
    v_changed := new.stage_name is distinct from old.stage_name
      and exists (select 1 from public.crm_opportunity_stages s
                   where s.space_id = new.space_id and s.api_name = old.stage_name);
  end if;

  if v_changed then
    if tg_op = 'INSERT' then
      new.probability := coalesce(new.probability, v_stage.default_probability);
      new.forecast_category := coalesce(new.forecast_category, v_stage.forecast_category);
    else
      if new.probability is not distinct from old.probability then
        new.probability := v_stage.default_probability;
      end if;
      if new.forecast_category is not distinct from old.forecast_category then
        new.forecast_category := v_stage.forecast_category;
      end if;
    end if;
  end if;

  return new;
end;
$$;

comment on function public.crm_opportunities_sync_stage() is
  'トリガー（crm_opportunities・before insert or update）: フェーズの is_closed / is_won を写し、作る・付け替えるときに確度と売上予測分類の既定値を入れる';

revoke all on function public.crm_opportunities_sync_stage() from public, anon, authenticated, service_role;

create or replace trigger crm_opportunities_sync_stage
  before insert or update on public.crm_opportunities
  for each row execute function public.crm_opportunities_sync_stage();

-- ロールバック（節 3）: drop trigger if exists crm_opportunities_sync_stage on public.crm_opportunities;
--   drop function if exists public.crm_opportunities_sync_stage();


-- =============================================================================
-- 節 4: 取り付けと列の grant
--   商談の削除は 'manage'（付けられる人で、編集のチェックもある人だけ。取引先と同じ）。
--   フェーズの表も 'manage'（delete のポリシーだけ。table の grant は select しか付けないので、画面からは消せない）。
--   派生列（is_closed・is_won）と管理列（created_* / updated_*）は insert / update の grant に入れない。
-- =============================================================================

select public.crm_attach('public.crm_opportunity_stages'::regclass, 'manage');

grant select on table public.crm_opportunity_stages to authenticated;
grant select, insert, update, delete on table public.crm_opportunity_stages to service_role;

select public.crm_attach('public.crm_opportunities'::regclass, 'manage');

grant select, delete on table public.crm_opportunities to authenticated;
grant insert (
  id, space_id, org_id, sf_id, custom_fields,
  account_id, name, stage_name, amount, close_date, probability, forecast_category,
  type, lead_source, next_step, description, owner_id
) on table public.crm_opportunities to authenticated;
grant update (
  sf_id, custom_fields,
  account_id, name, stage_name, amount, close_date, probability, forecast_category,
  type, lead_source, next_step, description, owner_id
) on table public.crm_opportunities to authenticated;
grant select, insert, update, delete on table public.crm_opportunities to service_role;

-- ロールバック（節 4）: drop table if exists public.crm_opportunities; drop table if exists public.crm_opportunity_stages;


-- =============================================================================
-- 節 5: フェーズの初期値（Portal の 10 段）と、rpc_crm_enable_space への足し込み
--   出典: Portal の docs/estimation/07_default_values.md 3-1。API 名と表示名は同じ日本語（全角のかっこも 1 文字も変えない）。
--   売上予測分類は出典に無いので仮: 未完了は Pipeline・失注は Omitted・受注は Closed。
--   on conflict do nothing: 2 回目以降・手で直した space は上書きしない。
--   definer: authenticated にはフェーズの表の書き込み権が無いので、投入は definer の中でだけ行う。実行権は誰にも付けない
--   （rpc_crm_enable_space と、この migration の後追い投入だけが呼ぶ）。
-- =============================================================================

create or replace function public.crm_seed_opportunity_stages(p_space uuid, p_org uuid)
  returns void
  language plpgsql
  security definer
  set search_path = public
as $$
begin
  insert into public.crm_opportunity_stages
    (space_id, org_id, api_name, label, sort_order, is_closed, is_won, is_post_win, is_default, default_probability, forecast_category)
  select p_space, p_org, v.api_name, v.api_name, v.sort_order, v.is_closed, v.is_won, v.is_post_win, v.is_default,
         v.probability, v.forecast_category
    from (values
      (1,  '対応待ち',           false, false, false, false,  20, 'Pipeline'),
      (2,  '調査',               false, false, false, false,  20, 'Pipeline'),
      (3,  '初回面談/電話',      false, false, false, false,  30, 'Pipeline'),
      (4,  '見積提出',           false, false, false, true,   50, 'Pipeline'),
      (5,  '再提案',             false, false, false, false,  70, 'Pipeline'),
      (6,  '最終確認（内諾）',   false, false, false, false, 100, 'Pipeline'),
      (7,  'スケジュール調整',   false, false, true,  false, 100, 'Pipeline'),
      (8,  '社内手続き',         false, false, true,  false, 100, 'Pipeline'),
      (9,  '失注',               true,  false, false, false,   0, 'Omitted'),
      (10, '受注',               true,  true,  false, false, 100, 'Closed')
    ) as v (sort_order, api_name, is_closed, is_won, is_post_win, is_default, probability, forecast_category)
  on conflict do nothing;
end;
$$;

comment on function public.crm_seed_opportunity_stages(uuid, uuid) is
  'migration と rpc_crm_enable_space 専用: space に商談のフェーズの初期値 10 段を入れる（Portal の値）。既にあれば上書きしない';

revoke all on function public.crm_seed_opportunity_stages(uuid, uuid) from public, anon, authenticated, service_role;

-- rpc_crm_enable_space: PR1 の中身に、フェーズの投入を足す（空の space にも、何度呼んでも同じ結果）
create or replace function public.rpc_crm_enable_space(p_space uuid)
  returns void
  language plpgsql
  security definer
  set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_org uuid;
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;

  select s.org_id into v_org from public.spaces s where s.id = p_space;

  if v_org is null or public.app_can_manage_crm(p_space, v_org) is not true then
    raise exception 'forbidden' using errcode = '42501';
  end if;

  if public.mfa_satisfied() is not true then
    raise exception 'mfa required' using errcode = '42501';
  end if;

  insert into public.crm_space_access as a (space_id, org_id, user_id, can_write, granted_by)
  values (p_space, v_org, v_uid, true, v_uid)
  on conflict (space_id, user_id) do update
    set can_write = true, granted_by = excluded.granted_by, granted_at = now()
    where not a.can_write;

  -- 選択肢の初期値（PR3: 商談のフェーズ。PR4・PR5 でここに足す）
  perform public.crm_seed_opportunity_stages(p_space, v_org);
end;
$$;

comment on function public.rpc_crm_enable_space(uuid) is
  'CRM を使い始める（付けられる人・二要素認証済み）。呼んだ本人に編集のチェックを付け、選択肢の初期値（商談のフェーズ）を入れる。冪等';

revoke all on function public.rpc_crm_enable_space(uuid) from public, anon, authenticated, service_role;
grant execute on function public.rpc_crm_enable_space(uuid) to authenticated;

-- ロールバック（節 5）: rpc_crm_enable_space は PR1 の定義（フェーズの投入なし）に戻し、
--   drop function if exists public.crm_seed_opportunity_stages(uuid, uuid);


-- =============================================================================
-- 節 6: すでに CRM を有効にした space へのフェーズの後追い投入
--   チェックの行がある space（PR1・PR2 の時点で有効にした space）に、フェーズの初期値を入れる。on conflict do nothing。
-- =============================================================================

do $$
declare
  r record;
begin
  for r in select distinct a.space_id, a.org_id from public.crm_space_access a loop
    perform public.crm_seed_opportunity_stages(r.space_id, r.org_id);
  end loop;
end $$;


-- =============================================================================
-- 節 7: カタログの確認（public.crm_% の全表。1 つでも欠ければ migration ごと止める）
-- =============================================================================

select public.crm_assert_catalog();


-- =============================================================================
-- ロールバック（表を消すと商談の行・フェーズの手直しは戻らない。change_log の控えは残る）
--   drop table if exists public.crm_opportunities;
--   drop table if exists public.crm_opportunity_stages;
--   drop function if exists public.crm_opportunities_sync_stage();
--   drop function if exists public.crm_seed_opportunity_stages(uuid, uuid);
--   rpc_crm_enable_space は 20261203130323_crm_access_accounts.sql の定義で create or replace し直す
-- =============================================================================
