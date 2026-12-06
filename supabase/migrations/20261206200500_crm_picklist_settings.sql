-- =============================================================================
-- CRM PR13: 選択肢の設定（フェーズ・リード状況・ToDo の状況の追加・直し・並べ替え・削除）
--
-- 仕様: .claude/handoffs/crm/crm-design.md（PR13・PR13 への宿題）。
--   3 つの表（crm_opportunity_stages / crm_lead_statuses / crm_task_statuses）を、設定画面から書けるようにする。
--   書くのは「付けられる人」（app_can_manage_crm）だけ。二要素認証を登録済みの人は確認済みであること。
--   画面（authenticated）は表を読むだけのまま（表の grant・ポリシーは変えない）。書くのは下の関数だけ（definer）。
--   各表に 作る・直す・消す・並べ替える の 4 つ（rpc_crm_stage_* / rpc_crm_lead_status_* / rpc_crm_task_status_*）。
--
-- 守る不変条件（直したあと、同じトランザクションの中で crm_picklist_check が確かめ、外れていれば 22023）:
--   フェーズ      既定がちょうど 1 つ。既定は有効で、完了していない（新規の商談・リードの変換が使う）
--   リード状況    既定がちょうど 1 つ。既定は取引開始済みでない（リードの is_converted と食い違うと作れないため）。
--                 取引開始済み（is_converted）が 1 つ以上（リードの変換が使う）
--   ToDo の状況   既定がちょうど 1 つ。既定は完了でない。完了（is_closed）が 1 つ以上（完了にするボタンが使う）
--   共通          名前（API 名）は space 内で一意。消せるのは使われていない値だけ。最後の 1 件と既定は消せない
--   使用中（その値を持つ商談・リード・ToDo が 1 件でもある）の値は、完了（is_closed）・受注（is_won）・
--   取引開始済み（is_converted）を変えられない（22023）。使われていなければ変えてよい（変える間は参照する表を短くロックする）
--
-- 名前（API 名）を変えたら、商談・リード・ToDo は外部キーの on update cascade で追従する。そのときの扱い:
--   - 確度・売上予測分類: 商談の crm_opportunities_sync_stage は「元の名前の値がもう無い」付け替えを追従とみなして動かさない
--     （PR3 から。ここでは変えない。DB テストで確かめる）
--   - updated_at / updated_by: 追従だけでは動かさない（節 3）。動かすと、全商談の更新日時が改名の時刻になり、
--     「直近 90 日に動いた商談」の見方に古い商談が混ざる
--   - change_log: 追従した行は、ふつうの更新として 1 行ずつ残る（誰が名前を変えたかも分かる）
--
-- 無効なフェーズ（PR3 からの宿題）: 無効にしたフェーズへ新しく付ける（作る・付け替える）ことを、
--   crm_opportunities_sync_stage が 22023 で断る。すでに付いている商談は、そのまま読める・ほかの列を直せる。
--   無効にできるのはフェーズだけ（リード状況・ToDo の状況には is_active の列が無い）。
--
-- ロックの順（12 の書く関数すべて同じ。入れ替えるとデッドロックになる）:
--   1 つ目 設定の鍵（crm_picklist_serialize: 同じ space・同じ表の設定どうしを 1 つずつにする）
--   2 つ目 参照する表（商談・リード・活動）の share row exclusive（書き込みだけ止める）
--   3 つ目 値の行の FOR UPDATE
--   付ける側（商談・リード・活動のトリガー）は、その表の行を書いてから、値の行を FOR SHARE で押さえる。
--   だから関数も「参照する表 → 値の行」の順に取る。
--   リードの変換（_crm_lead_convert_impl）は、リードの行を FOR UPDATE で取る。FOR UPDATE は表の ROW SHARE しか取らず、
--   設定側の SHARE ROW EXCLUSIVE と衝突しないので、そのまま取ると「変換: リードの行 → 状況の行」と
--   「設定: 状況の行 → リードの行（名前・表示名を変えたときの追従）」が逆順になり、デッドロックする。
--   だから変換も、リードの行を取る前に crm_leads の ROW EXCLUSIVE を取る（設定側が済むまでここで待つ。何も持たずに待つので循環しない）。
--   ほかの書き込み（商談・活動の挿入・更新）は、行を書く時点で表の ROW EXCLUSIVE を取るので、設定側と順番が合っている
--   （FOR UPDATE だけで取る経路は、変換のほかに無い。リードを FOR SHARE で読む活動のトリガーは、活動の表の ROW EXCLUSIVE を持ってから読む）。
--
-- 越境の確認: 新しく付けるトリガー（商談・リード・活動）は definer で値の表を読む。RLS の WITH CHECK はトリガーのあとに働くので、
--   そのまま読むと、権限の無い space・二要素認証が未確認の人に、フェーズの有無・有効無効が 23503 / 22023 の違いで漏れる。
--   そこで、作る（または space を変える）とき、呼んだ役割が authenticated / anon なら、値の表を読む前に
--   「その space に書ける人（app_can_write_crm）・二要素認証済み」を crm_picklist_assign_guard で確かめ、満たさなければ
--   RLS と同じ文の 42501 で断る。service_role（MCP・取り込み）・postgres と、確認済みの definer の内部処理は、そのまま通る
--   （役割は current_setting('role') で見る。definer の中でも、呼んだ人の役割のまま）。
--   既にある行を直すだけ（space を変えない更新）は、RLS の USING が先に絞るので、確認しない（改名の追従も通る）。
--
-- 並べ替えの古さ: *_reorder は、画面が見ていた並び（p_prev_ids）も受け取り、今の並びと違えば 40001 で断る
--   （省くと確かめない）。ほかの人が先に並べ替えた・足した・消した並びを、黙って上書きしない。
--
-- 使い始めるボタン（rpc_crm_enable_space）: 初期値は、その space のその表が空のときだけ入れる（節 2b）。
--
-- 節:
--   0) ロック（トリガーを触る 3 つの表を先に押さえる）
--   1) 内部の関数（権限の確認・不変条件・使用中の確認・名前の整え）
--   2) crm_opportunities_sync_stage: 無効なフェーズを新しく付けるのを断る（付けるあいだフェーズの行を FOR SHARE で押さえる）
--   2b) リード・活動のトリガー・リードの変換・使い始めるボタン: 値の行を押さえる／初期値を戻さない
--   3) 改名の追従で updated_at / updated_by を動かさないトリガー（商談・リード・活動）
--   4) 書く関数 12 個（フェーズ・リード状況・ToDo の状況 × 作る・直す・消す・並べ替える）
--   5) 表の説明の更新・カタログの確認
--
-- 冪等: 関数は create or replace、トリガーは create or replace、権限は毎回 revoke → grant をやり直す。
-- 当て方: 新しい関数を足し、商談のトリガー関数を差し替え、3 つの表にトリガーを付ける。既存の行は変えない。
--   3 つの表への書き込みを短く止める（share row exclusive。待たずに取りに行き〈nowait〉、取れなければ migration ごと失敗する。
--   失敗したら時間を置いて、もう一度当てる）。
--   先に migration、そのあとコード（コードが先だと、まだ無い関数を画面が呼ぶ）。
-- 不可逆な点: なし（ロールバックは末尾）。
-- =============================================================================


-- =============================================================================
-- 節 0: ロック
-- =============================================================================

do $$
declare
  v_name text;
begin
  set local lock_timeout = '3s';
  -- 取れなければ待たずに失敗する（nowait）。待つと、すでに押さえた表を持ったまま次の表を待つことになり、
  -- 逆の順に取る処理とデッドロックしうる（例: 商談の削除は、商談の表を押さえたあと、リードの外部キー
  -- （ON DELETE SET NULL）で crm_leads の更新を待つ。ここは crm_leads → crm_opportunities の順）。
  -- 失敗したら migration 全体が戻る（単一トランザクション）。時間を置いて、もう一度当てる（冪等）。
  -- 順番はリードの変換（リード → 商談 → 活動の順に書く）と同じにそろえてある
  -- （設定の関数は 1 つの表しか押さえないので、ほかの順序とは交わらない）
  foreach v_name in array array['crm_leads', 'crm_opportunities', 'crm_activities'] loop
    execute format('lock table public.%I in share row exclusive mode nowait', v_name);
  end loop;
end $$;


-- =============================================================================
-- 節 1: 内部の関数（実行権は誰にも付けない。書く関数（definer）の中からだけ呼ぶ）
-- =============================================================================

-- 付けられる人か（未ログイン・付けられない人・二要素認証が未確認は 42501）。space の組織の id を返す
create or replace function public.crm_picklist_authorize(p_space uuid)
  returns uuid
  language plpgsql
  security definer
  set search_path = pg_catalog, pg_temp
as $$
declare
  v_org uuid;
begin
  if auth.uid() is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;

  select s.org_id into v_org from public.spaces s where s.id = p_space;
  if v_org is null or public.app_can_manage_crm(p_space, v_org) is not true then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if public.mfa_satisfied() is not true then
    raise exception 'mfa required' using errcode = '42501';
  end if;
  return v_org;
end;
$$;

comment on function public.crm_picklist_authorize(uuid) is
  '選択肢の設定の関数が最初に呼ぶ: 付けられる人・二要素認証済みでなければ 42501。space の組織の id を返す。外からは呼べない';

revoke all on function public.crm_picklist_authorize(uuid) from public, anon, authenticated, service_role;


-- 名前・表示名を整える（前後の空白を除き、1〜80 文字）
create or replace function public.crm_picklist_text(p_text text, p_what text)
  returns text
  language plpgsql
  immutable
  set search_path = pg_catalog, pg_temp
as $$
declare
  v_text text := btrim(p_text, E' \t\r\n　');
begin
  if v_text is null or char_length(v_text) not between 1 and 80 then
    raise exception 'picklist: %は 1〜80 文字にしてください', p_what using errcode = '22023';
  end if;
  return v_text;
end;
$$;

revoke all on function public.crm_picklist_text(text, text) from public, anon, authenticated, service_role;


-- その値を持つ商談・リード・ToDo があるか（p_kind = stage / lead_status / task_status）
create or replace function public.crm_picklist_in_use(p_kind text, p_space uuid, p_api_name text)
  returns boolean
  language plpgsql
  stable
  set search_path = pg_catalog, pg_temp
as $$
begin
  if p_kind = 'stage' then
    return exists (select 1 from public.crm_opportunities o where o.space_id = p_space and o.stage_name = p_api_name);
  elsif p_kind = 'lead_status' then
    return exists (select 1 from public.crm_leads l where l.space_id = p_space and l.status = p_api_name);
  elsif p_kind = 'task_status' then
    return exists (select 1 from public.crm_activities a where a.space_id = p_space and a.status = p_api_name);
  end if;
  raise exception 'crm_picklist_in_use: unknown kind %', p_kind using errcode = '22023';
end;
$$;

revoke all on function public.crm_picklist_in_use(text, uuid, text) from public, anon, authenticated, service_role;


-- 完了・受注・取引開始済みを変える前に、参照する表を短くロックする（変えている間に、古い属性のまま
-- 商談・リード・ToDo が作られて食い違うのを防ぐ。書き込みだけを止め、読むのは止めない）
create or replace function public.crm_picklist_lock_users(p_kind text)
  returns void
  language plpgsql
  set search_path = pg_catalog, pg_temp
as $$
begin
  perform pg_catalog.set_config('lock_timeout', '3s', true);
  if p_kind = 'stage' then
    lock table public.crm_opportunities in share row exclusive mode;
  elsif p_kind = 'lead_status' then
    lock table public.crm_leads in share row exclusive mode;
  elsif p_kind = 'task_status' then
    lock table public.crm_activities in share row exclusive mode;
  else
    raise exception 'crm_picklist_lock_users: unknown kind %', p_kind using errcode = '22023';
  end if;
end;
$$;

revoke all on function public.crm_picklist_lock_users(text) from public, anon, authenticated, service_role;


-- 同じ space・種類を同時に直しても、並び順・既定が重ならないように順番に並べる
create or replace function public.crm_picklist_serialize(p_kind text, p_space uuid)
  returns void
  language sql
  set search_path = pg_catalog, pg_temp
as $$
  select pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('crm_picklist:' || p_kind || ':' || p_space::text, 0))
$$;

revoke all on function public.crm_picklist_serialize(text, uuid) from public, anon, authenticated, service_role;


-- 越境の確認（トリガーが値の表を読む前に呼ぶ）。画面（authenticated・anon）から来たなら、その space に書ける人・
-- 二要素認証済みでなければ、RLS の WITH CHECK と同じ 42501 で断る。service_role・postgres などは何もしない
create or replace function public.crm_picklist_assign_guard(p_space uuid, p_org uuid, p_table text)
  returns void
  language plpgsql
  set search_path = pg_catalog, pg_temp
as $$
begin
  if coalesce(pg_catalog.current_setting('role', true), '') in ('authenticated', 'anon') then
    if public.app_can_write_crm(p_space, p_org) is not true or public.mfa_satisfied() is not true then
      raise exception 'new row violates row-level security policy for table "%"', p_table using errcode = '42501';
    end if;
  end if;
end;
$$;

comment on function public.crm_picklist_assign_guard(uuid, uuid, text) is
  '商談・リード・活動のトリガーが値の表を読む前に呼ぶ: 画面から来たなら、その space に書ける・二要素認証済みでなければ RLS と同じ 42501。service_role・postgres は通す。外からは呼べない';

revoke all on function public.crm_picklist_assign_guard(uuid, uuid, text) from public, anon, authenticated, service_role;


-- 不変条件（直したあとに呼ぶ。外れていれば 22023。メッセージは picklist: で始まる）
create or replace function public.crm_picklist_check(p_kind text, p_space uuid)
  returns void
  language plpgsql
  set search_path = pg_catalog, pg_temp
as $$
declare
  v_defaults int;
  v_ok       boolean;
begin
  if p_kind = 'stage' then
    select count(*) into v_defaults from public.crm_opportunity_stages s where s.space_id = p_space and s.is_default;
    if v_defaults <> 1 then
      raise exception 'picklist: 新規の商談の既定のフェーズが、ちょうど 1 つ必要です' using errcode = '22023';
    end if;
    select s.is_active and not s.is_closed into v_ok
      from public.crm_opportunity_stages s where s.space_id = p_space and s.is_default;
    if v_ok is not true then
      raise exception 'picklist: 既定のフェーズは、有効で完了していないものにしてください（先に別のフェーズを既定にしてください）'
        using errcode = '22023';
    end if;

  elsif p_kind = 'lead_status' then
    select count(*) into v_defaults from public.crm_lead_statuses s where s.space_id = p_space and s.is_default;
    if v_defaults <> 1 then
      raise exception 'picklist: 新規のリードの既定の状況が、ちょうど 1 つ必要です' using errcode = '22023';
    end if;
    if exists (select 1 from public.crm_lead_statuses s where s.space_id = p_space and s.is_default and s.is_converted) then
      raise exception 'picklist: 既定の状況は「取引開始済み」にできません（先に別の状況を既定にしてください）' using errcode = '22023';
    end if;
    if not exists (select 1 from public.crm_lead_statuses s where s.space_id = p_space and s.is_converted) then
      raise exception 'picklist: 「取引開始済み」の状況が 1 つ必要です（リードの変換に使います）' using errcode = '22023';
    end if;

  elsif p_kind = 'task_status' then
    select count(*) into v_defaults from public.crm_task_statuses s where s.space_id = p_space and s.is_default;
    if v_defaults <> 1 then
      raise exception 'picklist: ToDo の既定の状況が、ちょうど 1 つ必要です' using errcode = '22023';
    end if;
    if exists (select 1 from public.crm_task_statuses s where s.space_id = p_space and s.is_default and s.is_closed) then
      raise exception 'picklist: 既定の状況は「完了」にできません（先に別の状況を既定にしてください）' using errcode = '22023';
    end if;
    if not exists (select 1 from public.crm_task_statuses s where s.space_id = p_space and s.is_closed) then
      raise exception 'picklist: 「完了」の状況が 1 つ必要です（ToDo を完了にするときに使います）' using errcode = '22023';
    end if;

  else
    raise exception 'crm_picklist_check: unknown kind %', p_kind using errcode = '22023';
  end if;
end;
$$;

revoke all on function public.crm_picklist_check(text, uuid) from public, anon, authenticated, service_role;


-- フェーズの属性の整合（表の check と同じ内容を、画面に出せる文で先に断る）
create or replace function public.crm_picklist_check_stage_attrs(
  p_is_closed boolean, p_is_won boolean, p_is_post_win boolean, p_probability int, p_forecast text
)
  returns void
  language plpgsql
  immutable
  set search_path = pg_catalog, pg_temp
as $$
begin
  if p_is_won and not p_is_closed then
    raise exception 'picklist: 受注にするには、完了にもしてください' using errcode = '22023';
  end if;
  if p_is_post_win and p_is_closed then
    raise exception 'picklist: 受注後の手続き中は、完了していないフェーズにだけ付けられます' using errcode = '22023';
  end if;
  if p_probability is null or p_probability not between 0 and 100 then
    raise exception 'picklist: 確度は 0〜100 にしてください' using errcode = '22023';
  end if;
  if p_forecast is null or p_forecast not in ('Omitted', 'Pipeline', 'BestCase', 'Commit', 'Closed') then
    raise exception 'picklist: 売上予測分類は Omitted / Pipeline / BestCase / Commit / Closed のどれかにしてください' using errcode = '22023';
  end if;
end;
$$;

revoke all on function public.crm_picklist_check_stage_attrs(boolean, boolean, boolean, int, text) from public, anon, authenticated, service_role;


-- =============================================================================
-- 節 2: 無効なフェーズを商談に新しく付けない（PR3 への宿題）／付けるあいだフェーズの行を押さえる
--   20261205033000_crm_opp_explicit_probability.sql の本体に、次の 2 つを足した（ほかは同じ）。
--   「新しく付ける」= 作るとき、または元のフェーズがまだ在るまま別のフェーズへ付け替えるとき（確度の入れ直しと同じ条件）。
--   名前の変更への追従（元の名前のフェーズがもう無い）は、新しく付けるのではないので、何も押さえず・何も断らない。
--   1) 無効なフェーズは 22023、無いフェーズは 23503 で断る（外部キーの確認は、この関数のあとなので間に合わない）
--   2) 新しく付けるときは、読んだフェーズの行を FOR SHARE で押さえる。無効化・名前の変更・削除の関数はその行を
--      FOR UPDATE で取るので、「無効でないと読んだあとに無効にされる」「読んだあとに消される・名前が変わる」が起きない
--      （外部キーの確認の FOR KEY SHARE は、行を直したあとに取られるので、これだけでは防げない）
--   definer: FOR SHARE は値の表への UPDATE 権限が要るので、呼んだ人の権限によらず、表の持ち主で動かす。実行権は誰にも付けない。
--   3) 値の表を読む前に crm_picklist_assign_guard（越境の確認。ヘッダー参照）。
--   search_path は pg_catalog, pg_temp（本文の表・関数は public. で修飾している）。
-- =============================================================================

create or replace function public.crm_opportunities_sync_stage()
  returns trigger
  language plpgsql
  security definer
  set search_path = pg_catalog, pg_temp
as $$
declare
  v_stage        public.crm_opportunity_stages%rowtype;
  v_assigning    boolean;
  v_set_prob     boolean := false;
  v_set_forecast boolean := false;
begin
  -- 値の表を読む前に、画面から来たなら書ける人かを確かめる（権限の無い space に、フェーズの有無・有効無効を漏らさない）
  if tg_op = 'INSERT' then
    perform public.crm_picklist_assign_guard(new.space_id, new.org_id, tg_table_name);
  elsif new.space_id is distinct from old.space_id then
    perform public.crm_picklist_assign_guard(new.space_id, new.org_id, tg_table_name);
  end if;

  -- 印は先に読んで消す（このあと途中で return しても、次の行・次の文に残さない）
  if tg_op = 'UPDATE' then
    v_set_prob := coalesce(current_setting('crm.opp_explicit_probability', true), '') = new.id::text;
    v_set_forecast := coalesce(current_setting('crm.opp_explicit_forecast_category', true), '') = new.id::text;
    if v_set_prob then
      perform set_config('crm.opp_explicit_probability', '', true);
    end if;
    if v_set_forecast then
      perform set_config('crm.opp_explicit_forecast_category', '', true);
    end if;
  end if;

  if tg_op = 'INSERT' then
    v_assigning := true;
  else
    v_assigning := new.stage_name is distinct from old.stage_name
      and exists (select 1 from public.crm_opportunity_stages s
                   where s.space_id = new.space_id and s.api_name = old.stage_name);
  end if;

  if tg_op = 'INSERT' and new.stage_name is null then
    select s.api_name into new.stage_name
      from public.crm_opportunity_stages s
     where s.space_id = new.space_id and s.is_default
     limit 1
       for share;
  end if;

  if new.stage_name is null then
    return new;
  end if;

  if v_assigning then
    select * into v_stage
      from public.crm_opportunity_stages s
     where s.space_id = new.space_id and s.api_name = new.stage_name
       for share;
  else
    select * into v_stage
      from public.crm_opportunity_stages s
     where s.space_id = new.space_id and s.api_name = new.stage_name;
  end if;
  if not found then
    if v_assigning then
      raise exception 'crm_opportunities: stage % not found', new.stage_name using errcode = '23503';
    end if;
    return new;
  end if;

  new.is_closed := v_stage.is_closed;
  new.is_won := v_stage.is_won;

  if v_assigning then
    if not v_stage.is_active then
      raise exception 'crm_opportunities: stage % is not active', new.stage_name using errcode = '22023';
    end if;

    if tg_op = 'INSERT' then
      new.probability := coalesce(new.probability, v_stage.default_probability);
      new.forecast_category := coalesce(new.forecast_category, v_stage.forecast_category);
    else
      if not v_set_prob then
        new.probability := v_stage.default_probability;
      end if;
      if not v_set_forecast then
        new.forecast_category := v_stage.forecast_category;
      end if;
    end if;
  end if;

  return new;
end;
$$;

comment on function public.crm_opportunities_sync_stage() is
  'トリガー（crm_opportunities・before insert or update）: フェーズの is_closed / is_won を写し、作る・付け替えるときに確度と売上予測分類の既定値を入れる（付け替えで列を SET に書いたら、その値を残す）。新しく付けるときはフェーズの行を FOR SHARE で押さえ、無効なら 22023、無ければ 23503 で断る。名前の変更への追従では何も動かさない';

revoke all on function public.crm_opportunities_sync_stage() from public, anon, authenticated, service_role;

-- ロールバック（節 2）: 20261205033000_crm_opp_explicit_probability.sql の節 2 の create or replace function をもう一度流す


-- =============================================================================
-- 節 2b: リード・活動・リードの変換・使い始めるボタンの書き直し（参照する値の行を押さえる／初期値を戻さない）
--   元の本体（20261205011000_crm_leads.sql・20261204125500_crm_activities.sql）に足したのは次の点だけ。
--   - crm_leads_sync_status / crm_activities_derive: 状況を新しく付けるとき（作る・元の状況がまだ在るまま付け替える）に、
--     値の行を FOR SHARE で押さえる。名前の変更への追従は押さえない。無い状況は、これまでどおり外部キーが 23503 で断る
--   - _crm_lead_convert_impl: 変換先の状況（取引開始済み）を読むときに FOR SHARE で押さえる
--     （読んだあとに消される・名前が変わる、で外部キーのエラーになるのを防ぐ）
--   - rpc_crm_enable_space: 初期値は「その space のその表に 1 行も無いとき」だけ入れる（表ごと）。
--     直した・消した初期値が、もう一度押されたときに戻ってこない。確認と投入は、設定の関数と同じ鍵（crm_picklist_serialize）の中で行う
-- =============================================================================

create or replace function public.crm_leads_sync_status()
  returns trigger
  language plpgsql
  security definer
  set search_path = pg_catalog, pg_temp
as $$
declare
  v_converted boolean;
  v_assigning boolean;
begin
  if tg_op = 'INSERT' then
    perform public.crm_picklist_assign_guard(new.space_id, new.org_id, tg_table_name);
  elsif new.space_id is distinct from old.space_id then
    perform public.crm_picklist_assign_guard(new.space_id, new.org_id, tg_table_name);
  end if;

  if tg_op = 'INSERT' then
    v_assigning := true;
  else
    v_assigning := new.status is distinct from old.status
      and exists (select 1 from public.crm_lead_statuses s
                   where s.space_id = new.space_id and s.api_name = old.status);
  end if;

  if tg_op = 'INSERT' and new.status is null then
    select s.api_name into new.status
      from public.crm_lead_statuses s
     where s.space_id = new.space_id and s.is_default
     limit 1
       for share;
  end if;

  if new.status is not null then
    if v_assigning then
      select s.is_converted into v_converted
        from public.crm_lead_statuses s
       where s.space_id = new.space_id and s.api_name = new.status
         for share;
    else
      select s.is_converted into v_converted
        from public.crm_lead_statuses s
       where s.space_id = new.space_id and s.api_name = new.status;
    end if;
    if found and v_converted is distinct from new.is_converted then
      raise exception 'crm_leads: status % does not match is_converted (%)', new.status, new.is_converted
        using errcode = '22023';
    end if;
  end if;

  return new;
end;
$$;

comment on function public.crm_leads_sync_status() is
  'トリガー（crm_leads・before insert or update of status, is_converted）: 既定の状況を入れ、状況と is_converted の食い違いを 22023 で断る。新しく付けるときは状況の行を FOR SHARE で押さえる';

revoke all on function public.crm_leads_sync_status() from public, anon, authenticated, service_role;

-- ロールバック（節 2b・リード）: 20261205011000_crm_leads.sql の節 3 の create or replace function public.crm_leads_sync_status をもう一度流す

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
  'トリガー（crm_activities・before insert or update）: account_id を関連先から、is_closed・completed_at を状況の表から入れる。Task の既定の状況も入れる。状況を新しく付けるときは状況の行を FOR SHARE で押さえる';

revoke all on function public.crm_activities_derive() from public, anon, authenticated, service_role;

-- ロールバック（節 2b・活動）: 20261204125500_crm_activities.sql の節 3 の create or replace function public.crm_activities_derive をもう一度流す

create or replace function public._crm_lead_convert_impl(
  p_actor uuid,
  p_lead uuid,
  p_account_id uuid,
  p_account_name text,
  p_create_opportunity boolean,
  p_opportunity_name text,
  p_owner_id uuid
)
  returns jsonb
  language plpgsql
  security definer
  set search_path = pg_catalog, pg_temp
as $$
declare
  v_lead        public.crm_leads%rowtype;
  v_owner       uuid;
  v_account     uuid;
  v_account_nm  text;
  v_created     boolean := false;
  v_contact     uuid;
  v_opportunity uuid;
  v_status      text;
begin
  -- 「変換してよいか」は呼び出し元（rpc_crm_lead_convert / rpc_crm_lead_convert_as）が確かめ済み
  -- リードの行を取る前に、表の ROW EXCLUSIVE を取る（設定側の SHARE ROW EXCLUSIVE と順番をそろえる。
  -- 設定側が名前・表示名を直している間は、何も持たずにここで待つ。ヘッダーのロックの順を参照）
  lock table public.crm_leads in row exclusive mode;
  select * into v_lead from public.crm_leads l where l.id = p_lead for update;
  if not found then
    raise exception 'lead not found' using errcode = 'P0002';
  end if;

  if v_lead.is_converted then
    raise exception 'lead already converted' using errcode = '22023';
  end if;

  select s.api_name into v_status
    from public.crm_lead_statuses s
   where s.space_id = v_lead.space_id and s.is_converted
   order by s.sort_order, s.api_name
   limit 1
     for share;
  if v_status is null then
    raise exception 'no converted lead status in this space' using errcode = '22023';
  end if;

  if p_owner_id is not null
     and not exists (select 1 from public.crm_space_access a
                      where a.space_id = v_lead.space_id and a.org_id = v_lead.org_id and a.user_id = p_owner_id
                        and public._actor_is_space_internal(p_owner_id, v_lead.space_id, v_lead.org_id)) then
    raise exception 'owner has no crm access in this space' using errcode = '22023';
  end if;
  v_owner := coalesce(p_owner_id, v_lead.owner_id, p_actor);

  -- 取引先: 既存（同じ space だけ）か新規
  if p_account_id is not null then
    select a.id, a.name into v_account, v_account_nm
      from public.crm_accounts a
     where a.id = p_account_id and a.space_id = v_lead.space_id;
    if v_account is null then
      raise exception 'account not found in this space' using errcode = '23503';
    end if;
  else
    v_account_nm := left(coalesce(nullif(btrim(p_account_name), ''), v_lead.company), 255);
    insert into public.crm_accounts (
      space_id, org_id, created_by, name, name_kana, industry, rating, phone, website, account_source,
      annual_revenue, number_of_employees,
      billing_postal_code, billing_state, billing_city, billing_street, billing_country, owner_id
    ) values (
      v_lead.space_id, v_lead.org_id, p_actor, v_account_nm,
      case when nullif(btrim(p_account_name), '') is null then v_lead.company_kana end,
      v_lead.industry, v_lead.rating, v_lead.phone, v_lead.website, v_lead.lead_source,
      v_lead.annual_revenue, v_lead.number_of_employees,
      v_lead.postal_code, v_lead.state, v_lead.city, v_lead.street, v_lead.country, v_owner
    )
    returning id into v_account;
    v_created := true;
  end if;

  -- 責任者
  insert into public.crm_contacts (
    space_id, org_id, created_by, account_id, last_name, first_name, last_name_kana, first_name_kana,
    title, email, phone, mobile_phone, lead_source, description, owner_id
  ) values (
    v_lead.space_id, v_lead.org_id, p_actor, v_account, v_lead.last_name, v_lead.first_name,
    v_lead.last_name_kana, v_lead.first_name_kana, v_lead.title, v_lead.email, v_lead.phone, v_lead.mobile_phone,
    v_lead.lead_source, v_lead.description, v_owner
  )
  returning id into v_contact;

  -- 商談（任意）。stage_name・close_date・確度は PR3 の既定（既定のフェーズ・作成日 + 30 日）に任せる
  if coalesce(p_create_opportunity, true) then
    insert into public.crm_opportunities (space_id, org_id, created_by, account_id, name, lead_source, owner_id)
    values (v_lead.space_id, v_lead.org_id, p_actor, v_account,
            left(coalesce(nullif(btrim(p_opportunity_name), ''), v_account_nm), 120), v_lead.lead_source, v_owner)
    returning id into v_opportunity;
  end if;

  -- リード
  update public.crm_leads
     set is_converted = true,
         status = v_status,
         converted_date = (now() at time zone 'Asia/Tokyo')::date,
         converted_account_id = v_account,
         converted_contact_id = v_contact,
         converted_opportunity_id = v_opportunity,
         updated_by = p_actor
   where id = v_lead.id;

  -- リードの活動を責任者へ（what が空なら取引先へ）
  update public.crm_activities t
     set who_lead_id = null,
         who_contact_id = v_contact,
         what_account_id = case when t.what_account_id is null and t.what_opportunity_id is null
                                then v_account else t.what_account_id end,
         updated_by = p_actor
   where t.space_id = v_lead.space_id and t.who_lead_id = v_lead.id;

  return jsonb_build_object(
    'account_id', v_account,
    'contact_id', v_contact,
    'opportunity_id', v_opportunity,
    'account_created', v_created
  );
end;
$$;

comment on function public._crm_lead_convert_impl(uuid, uuid, uuid, text, boolean, text, uuid) is
  'rpc_crm_lead_convert / rpc_crm_lead_convert_as の本体（取引先・責任者・商談を作り、リードを取引開始済みにし、活動を付け替える）。変換先の状況は FOR SHARE で押さえて読む。判定は呼び出し元。外からは呼べない';

revoke all on function public._crm_lead_convert_impl(uuid, uuid, uuid, text, boolean, text, uuid) from public, anon, authenticated, service_role;

-- ロールバック（節 2b・変換）: 20261205011000_crm_leads.sql の節 6 の create or replace function public._crm_lead_convert_impl をもう一度流す

create or replace function public.rpc_crm_enable_space(p_space uuid)
  returns void
  language plpgsql
  security definer
  set search_path = pg_catalog, pg_temp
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

  -- 選択肢の初期値（PR3: 商談のフェーズ、PR4: ToDo の状況、PR5: リード状況）。
  -- その space のその表に 1 行も無いときだけ入れる（設定画面で直した・消した初期値を戻さない）。
  -- 確認と投入は、設定の関数と同じ鍵の中で行う（表の種類は、いつも同じ順に取る）
  perform public.crm_picklist_serialize('stage', p_space);
  if not exists (select 1 from public.crm_opportunity_stages s where s.space_id = p_space) then
    perform public.crm_seed_opportunity_stages(p_space, v_org);
  end if;
  perform public.crm_picklist_serialize('lead_status', p_space);
  if not exists (select 1 from public.crm_lead_statuses s where s.space_id = p_space) then
    perform public.crm_seed_lead_statuses(p_space, v_org);
  end if;
  perform public.crm_picklist_serialize('task_status', p_space);
  if not exists (select 1 from public.crm_task_statuses s where s.space_id = p_space) then
    perform public.crm_seed_task_statuses(p_space, v_org);
  end if;
end;
$$;

comment on function public.rpc_crm_enable_space(uuid) is
  'CRM を使い始める（付けられる人・二要素認証済み）。呼んだ本人に編集のチェックを付け、選択肢の初期値（商談のフェーズ・ToDo の状況・リード状況）を、空の表にだけ入れる（直した・消した初期値は戻さない）。冪等';

revoke all on function public.rpc_crm_enable_space(uuid) from public, anon, authenticated, service_role;
grant execute on function public.rpc_crm_enable_space(uuid) to authenticated;

-- ロールバック（節 2b・使い始める）: 20261205011000_crm_leads.sql の節 6 の create or replace function public.rpc_crm_enable_space をもう一度流す


-- =============================================================================
-- 節 3: 名前の変更への追従で updated_at / updated_by を動かさない
--   商談の stage_name・リードの status・活動の status が、「元の名前の値がもう無い」付け替えになったとき
--   （= 値の表の api_name を変えた追従。ふつうの付け替えは元の値がまだ在る）だけ、crm_touch が入れた
--   updated_at / updated_by を元に戻す。crm_touch より後に動くよう、名前を crm_untouch… にしている
--   （同じ前の段のトリガーは名前の順に動く: crm_touch < crm_untouch_on_rename）。
--   tg_argv[0] = 行の列名、tg_argv[1] = 値の表。WHEN で付け替えのときだけ呼ぶので、ふつうの更新には効かない。
--   invoker: 値の表を読むだけ（編集のチェックのある人は読める。cascade は表の持ち主で動く）。
-- =============================================================================

create or replace function public.crm_untouch_on_rename()
  returns trigger
  language plpgsql
  set search_path = pg_catalog, public
as $$
declare
  v_old text := to_jsonb(old) ->> tg_argv[0];
  v_gone boolean;
begin
  execute format('select not exists (select 1 from public.%I s where s.space_id = $1 and s.api_name = $2)', tg_argv[1])
    into v_gone using old.space_id, v_old;
  if v_gone then
    new.updated_at := old.updated_at;
    new.updated_by := old.updated_by;
  end if;
  return new;
end;
$$;

comment on function public.crm_untouch_on_rename() is
  'トリガー（商談・リード・活動・before update of 状況の列）: 値の表の名前を変えた追従のときだけ、updated_at / updated_by を動かさない';

revoke all on function public.crm_untouch_on_rename() from public, anon, authenticated, service_role;

create or replace trigger crm_untouch_on_rename
  before update of stage_name on public.crm_opportunities
  for each row when (old.stage_name is distinct from new.stage_name)
  execute function public.crm_untouch_on_rename('stage_name', 'crm_opportunity_stages');

create or replace trigger crm_untouch_on_rename
  before update of status on public.crm_leads
  for each row when (old.status is distinct from new.status)
  execute function public.crm_untouch_on_rename('status', 'crm_lead_statuses');

create or replace trigger crm_untouch_on_rename
  before update of status on public.crm_activities
  for each row when (old.status is distinct from new.status)
  execute function public.crm_untouch_on_rename('status', 'crm_task_statuses');

-- ロールバック（節 3）: drop trigger if exists crm_untouch_on_rename on public.crm_opportunities;（leads・activities も同じ）
--   drop function if exists public.crm_untouch_on_rename();


-- =============================================================================
-- 節 4: 書く関数 12 個（definer）
--   共通: 未ログイン・付けられない人・二要素認証が未確認は 42501（行・space が無いのも同じ 42501。存在を教えない）。
--   そのあとで中身を確かめ、外れていれば 22023（メッセージは picklist: で始まる）。名前の重複は 23505。
--   「直す」は、渡さない（null）項目をそのままにする。既定にするのは is_default = true を渡す（今の既定は自動で外れる）。
--   既定を外すだけ（false）は断る（既定はちょうど 1 つ）。実行権は authenticated だけ（先に全員から外す）。
--   search_path は pg_catalog, pg_temp だけ（呼ぶ物はすべて public. を付ける）。
-- =============================================================================

-- ---- フェーズ ---------------------------------------------------------------

create or replace function public.rpc_crm_stage_create(
  p_space uuid,
  p_api_name text,
  p_label text default null,
  p_default_probability int default 50,
  p_is_closed boolean default false,
  p_is_won boolean default false,
  p_is_post_win boolean default false,
  p_forecast_category text default null,
  p_is_default boolean default false,
  p_is_active boolean default true
)
  returns public.crm_opportunity_stages
  language plpgsql
  security definer
  set search_path = pg_catalog, pg_temp
as $$
declare
  v_org      uuid;
  v_api      text;
  v_label    text;
  v_closed   boolean := coalesce(p_is_closed, false);
  v_won      boolean := coalesce(p_is_won, false);
  v_post     boolean := coalesce(p_is_post_win, false);
  v_forecast text;
  v_next     int;
  v_row      public.crm_opportunity_stages;
begin
  v_org := public.crm_picklist_authorize(p_space);

  v_api := public.crm_picklist_text(p_api_name, 'API 名');
  v_label := public.crm_picklist_text(coalesce(p_label, v_api), '表示名');
  v_forecast := coalesce(p_forecast_category,
                         case when v_closed and v_won then 'Closed' when v_closed then 'Omitted' else 'Pipeline' end);
  perform public.crm_picklist_check_stage_attrs(v_closed, v_won, v_post, coalesce(p_default_probability, 50), v_forecast);

  perform public.crm_picklist_serialize('stage', p_space);
  perform public.crm_picklist_lock_users('stage');

  if not exists (select 1 from public.crm_opportunity_stages s where s.space_id = p_space) then
    raise exception 'picklist: 営業機能を使い始めてから、フェーズを追加してください' using errcode = '22023';
  end if;
  if exists (select 1 from public.crm_opportunity_stages s where s.space_id = p_space and s.api_name = v_api) then
    raise exception 'picklist: 「%」は既にあります', v_api using errcode = '23505';
  end if;

  select coalesce(max(s.sort_order), 0) + 1 into v_next from public.crm_opportunity_stages s where s.space_id = p_space;

  if coalesce(p_is_default, false) then
    update public.crm_opportunity_stages s set is_default = false where s.space_id = p_space and s.is_default;
  end if;

  insert into public.crm_opportunity_stages
    (space_id, org_id, created_by, api_name, label, sort_order, is_active, is_closed, is_won, is_post_win, is_default,
     default_probability, forecast_category)
  values
    (p_space, v_org, auth.uid(), v_api, v_label, v_next, coalesce(p_is_active, true), v_closed, v_won, v_post,
     coalesce(p_is_default, false), coalesce(p_default_probability, 50), v_forecast)
  returning * into v_row;

  perform public.crm_picklist_check('stage', p_space);
  return v_row;
end;
$$;

comment on function public.rpc_crm_stage_create(uuid, text, text, int, boolean, boolean, boolean, text, boolean, boolean) is
  '商談のフェーズを足す（付けられる人・二要素認証済み）。並びは最後。既定にするなら今の既定は外れる。名前の重複は 23505、中身の誤り・不変条件に反する変更は 22023';

revoke all on function public.rpc_crm_stage_create(uuid, text, text, int, boolean, boolean, boolean, text, boolean, boolean) from public, anon, authenticated, service_role;
grant execute on function public.rpc_crm_stage_create(uuid, text, text, int, boolean, boolean, boolean, text, boolean, boolean) to authenticated;


create or replace function public.rpc_crm_stage_update(
  p_id uuid,
  p_api_name text default null,
  p_label text default null,
  p_is_active boolean default null,
  p_is_closed boolean default null,
  p_is_won boolean default null,
  p_is_post_win boolean default null,
  p_is_default boolean default null,
  p_default_probability int default null,
  p_forecast_category text default null
)
  returns public.crm_opportunity_stages
  language plpgsql
  security definer
  set search_path = pg_catalog, pg_temp
as $$
declare
  v_old      public.crm_opportunity_stages;
  v_api      text;
  v_label    text;
  v_closed   boolean;
  v_won      boolean;
  v_post     boolean;
  v_prob     int;
  v_forecast text;
  v_row      public.crm_opportunity_stages;
begin
  select * into v_old from public.crm_opportunity_stages s where s.id = p_id;
  if not found then
    perform public.crm_picklist_authorize(null);
    raise exception 'forbidden' using errcode = '42501';
  end if;
  perform public.crm_picklist_authorize(v_old.space_id);

  perform public.crm_picklist_serialize('stage', v_old.space_id);
  perform public.crm_picklist_lock_users('stage');
  select * into v_old from public.crm_opportunity_stages s where s.id = p_id for update;
  if not found then
    raise exception 'forbidden' using errcode = '42501';
  end if;

  v_api := case when p_api_name is null then v_old.api_name else public.crm_picklist_text(p_api_name, 'API 名') end;
  v_label := case when p_label is null then v_old.label else public.crm_picklist_text(p_label, '表示名') end;
  v_closed := coalesce(p_is_closed, v_old.is_closed);
  v_won := coalesce(p_is_won, v_old.is_won);
  v_post := coalesce(p_is_post_win, v_old.is_post_win);
  v_prob := coalesce(p_default_probability, v_old.default_probability);
  v_forecast := coalesce(p_forecast_category, v_old.forecast_category);
  -- 属性を直さないときは、前からの値（古い仮の値など）をそのまま通す
  if p_is_closed is not null or p_is_won is not null or p_is_post_win is not null
     or p_default_probability is not null or p_forecast_category is not null then
    perform public.crm_picklist_check_stage_attrs(v_closed, v_won, v_post, v_prob, v_forecast);
  end if;

  if v_api <> v_old.api_name
     and exists (select 1 from public.crm_opportunity_stages s where s.space_id = v_old.space_id and s.api_name = v_api) then
    raise exception 'picklist: 「%」は既にあります', v_api using errcode = '23505';
  end if;

  if v_closed is distinct from v_old.is_closed or v_won is distinct from v_old.is_won then
    if public.crm_picklist_in_use('stage', v_old.space_id, v_old.api_name) then
      raise exception 'picklist: 「%」は商談で使われているので、完了・受注は変えられません', v_old.api_name using errcode = '22023';
    end if;
  end if;

  if p_is_default is false and v_old.is_default then
    raise exception 'picklist: 既定は外せません。別のフェーズを既定にしてください' using errcode = '22023';
  end if;
  if p_is_default is true and not v_old.is_default then
    update public.crm_opportunity_stages s set is_default = false where s.space_id = v_old.space_id and s.is_default;
  end if;

  update public.crm_opportunity_stages s
     set api_name = v_api,
         label = v_label,
         is_active = coalesce(p_is_active, s.is_active),
         is_closed = v_closed,
         is_won = v_won,
         is_post_win = v_post,
         is_default = coalesce(p_is_default, s.is_default),
         default_probability = v_prob,
         forecast_category = v_forecast
   where s.id = p_id
  returning * into v_row;

  perform public.crm_picklist_check('stage', v_old.space_id);
  return v_row;
end;
$$;

comment on function public.rpc_crm_stage_update(uuid, text, text, boolean, boolean, boolean, boolean, boolean, int, text) is
  '商談のフェーズを直す（付けられる人・二要素認証済み）。渡さない（null）項目はそのまま。API 名を変えると商談が追従する（確度・更新日時は動かさない）。使われているフェーズの完了・受注は変えられない（22023）';

revoke all on function public.rpc_crm_stage_update(uuid, text, text, boolean, boolean, boolean, boolean, boolean, int, text) from public, anon, authenticated, service_role;
grant execute on function public.rpc_crm_stage_update(uuid, text, text, boolean, boolean, boolean, boolean, boolean, int, text) to authenticated;


create or replace function public.rpc_crm_stage_delete(p_id uuid)
  returns void
  language plpgsql
  security definer
  set search_path = pg_catalog, pg_temp
as $$
declare
  v_row public.crm_opportunity_stages;
begin
  select * into v_row from public.crm_opportunity_stages s where s.id = p_id;
  if not found then
    perform public.crm_picklist_authorize(null);
    raise exception 'forbidden' using errcode = '42501';
  end if;
  perform public.crm_picklist_authorize(v_row.space_id);

  perform public.crm_picklist_serialize('stage', v_row.space_id);
  perform public.crm_picklist_lock_users('stage');
  select * into v_row from public.crm_opportunity_stages s where s.id = p_id for update;
  if not found then
    raise exception 'forbidden' using errcode = '42501';
  end if;

  if (select count(*) from public.crm_opportunity_stages s where s.space_id = v_row.space_id) <= 1 then
    raise exception 'picklist: 最後の 1 件のフェーズは消せません' using errcode = '22023';
  end if;
  if v_row.is_default then
    raise exception 'picklist: 既定のフェーズは消せません。先に別のフェーズを既定にしてください' using errcode = '22023';
  end if;
  if public.crm_picklist_in_use('stage', v_row.space_id, v_row.api_name) then
    raise exception 'picklist: 「%」は商談で使われているので消せません。無効にしてください', v_row.api_name using errcode = '22023';
  end if;

  delete from public.crm_opportunity_stages s where s.id = p_id;
  perform public.crm_picklist_check('stage', v_row.space_id);
end;
$$;

comment on function public.rpc_crm_stage_delete(uuid) is
  '商談のフェーズを消す（付けられる人・二要素認証済み）。消せるのは使われていないフェーズだけ。既定と最後の 1 件は消せない（22023）';

revoke all on function public.rpc_crm_stage_delete(uuid) from public, anon, authenticated, service_role;
grant execute on function public.rpc_crm_stage_delete(uuid) to authenticated;


create or replace function public.rpc_crm_stage_reorder(p_space uuid, p_ids uuid[], p_prev_ids uuid[] default null)
  returns setof public.crm_opportunity_stages
  language plpgsql
  security definer
  set search_path = pg_catalog, pg_temp
as $$
declare
  v_cur   uuid[];
  v_given uuid[];
begin
  perform public.crm_picklist_authorize(p_space);
  if p_ids is null then
    raise exception 'picklist: 並べ替えるフェーズの id を渡してください' using errcode = '22023';
  end if;

  perform public.crm_picklist_serialize('stage', p_space);
  perform public.crm_picklist_lock_users('stage');

  -- その space のフェーズを 1 回ずつ全部渡したときだけ並べ替える（足りない・多い・重複・別の space の id は 22023）
  -- 画面が見ていた並び（p_prev_ids）が今の並びと違えば、ほかの人が先に並べ替えている。上書きせず 40001 で断る
  if p_prev_ids is not null
     and p_prev_ids is distinct from (select array_agg(s.id order by s.sort_order, s.api_name) from public.crm_opportunity_stages s where s.space_id = p_space) then
    raise exception 'picklist: ほかの操作で並びが変わっています。読み込み直してからもう一度並べ替えてください' using errcode = '40001';
  end if;

  select array_agg(s.id order by s.id) into v_cur from public.crm_opportunity_stages s where s.space_id = p_space;
  select array_agg(x order by x) into v_given from unnest(p_ids) x;
  if v_cur is distinct from v_given then
    raise exception 'picklist: 並べ替えには、フェーズを 1 つずつ全部渡してください' using errcode = '22023';
  end if;

  return query
    with moved as (
      update public.crm_opportunity_stages s
         set sort_order = t.ord::integer
        from unnest(p_ids) with ordinality as t(id, ord)
       where s.id = t.id and s.space_id = p_space
      returning s.*
    )
    select m.* from moved m order by m.sort_order;
end;
$$;

comment on function public.rpc_crm_stage_reorder(uuid, uuid[], uuid[]) is
  'フェーズの並びを 1 回で入れ替える（付けられる人・二要素認証済み）。その space の id を 1 回ずつ全部、並べたい順に渡す。外れは 22023。p_prev_ids（画面が見ていた並び）を渡すと、今の並びと違うときは 40001 で断る。新しい順で返す';

revoke all on function public.rpc_crm_stage_reorder(uuid, uuid[], uuid[]) from public, anon, authenticated, service_role;
grant execute on function public.rpc_crm_stage_reorder(uuid, uuid[], uuid[]) to authenticated;


-- ---- リード状況 ---------------------------------------------------------------

create or replace function public.rpc_crm_lead_status_create(
  p_space uuid,
  p_api_name text,
  p_label text default null,
  p_is_converted boolean default false,
  p_is_default boolean default false
)
  returns public.crm_lead_statuses
  language plpgsql
  security definer
  set search_path = pg_catalog, pg_temp
as $$
declare
  v_org   uuid;
  v_api   text;
  v_label text;
  v_next  int;
  v_row   public.crm_lead_statuses;
begin
  v_org := public.crm_picklist_authorize(p_space);

  v_api := public.crm_picklist_text(p_api_name, 'API 名');
  v_label := public.crm_picklist_text(coalesce(p_label, v_api), '表示名');

  perform public.crm_picklist_serialize('lead_status', p_space);
  perform public.crm_picklist_lock_users('lead_status');

  if not exists (select 1 from public.crm_lead_statuses s where s.space_id = p_space) then
    raise exception 'picklist: 営業機能を使い始めてから、リード状況を追加してください' using errcode = '22023';
  end if;
  if exists (select 1 from public.crm_lead_statuses s where s.space_id = p_space and s.api_name = v_api) then
    raise exception 'picklist: 「%」は既にあります', v_api using errcode = '23505';
  end if;

  select coalesce(max(s.sort_order), 0) + 1 into v_next from public.crm_lead_statuses s where s.space_id = p_space;

  if coalesce(p_is_default, false) then
    update public.crm_lead_statuses s set is_default = false where s.space_id = p_space and s.is_default;
  end if;

  insert into public.crm_lead_statuses (space_id, org_id, created_by, api_name, label, sort_order, is_default, is_converted)
  values (p_space, v_org, auth.uid(), v_api, v_label, v_next, coalesce(p_is_default, false), coalesce(p_is_converted, false))
  returning * into v_row;

  perform public.crm_picklist_check('lead_status', p_space);
  return v_row;
end;
$$;

comment on function public.rpc_crm_lead_status_create(uuid, text, text, boolean, boolean) is
  'リード状況を足す（付けられる人・二要素認証済み）。並びは最後。既定にするなら今の既定は外れる。名前の重複は 23505、不変条件に反する変更は 22023';

revoke all on function public.rpc_crm_lead_status_create(uuid, text, text, boolean, boolean) from public, anon, authenticated, service_role;
grant execute on function public.rpc_crm_lead_status_create(uuid, text, text, boolean, boolean) to authenticated;


create or replace function public.rpc_crm_lead_status_update(
  p_id uuid,
  p_api_name text default null,
  p_label text default null,
  p_is_default boolean default null,
  p_is_converted boolean default null
)
  returns public.crm_lead_statuses
  language plpgsql
  security definer
  set search_path = pg_catalog, pg_temp
as $$
declare
  v_old       public.crm_lead_statuses;
  v_api       text;
  v_label     text;
  v_converted boolean;
  v_row       public.crm_lead_statuses;
begin
  select * into v_old from public.crm_lead_statuses s where s.id = p_id;
  if not found then
    perform public.crm_picklist_authorize(null);
    raise exception 'forbidden' using errcode = '42501';
  end if;
  perform public.crm_picklist_authorize(v_old.space_id);

  perform public.crm_picklist_serialize('lead_status', v_old.space_id);
  perform public.crm_picklist_lock_users('lead_status');
  select * into v_old from public.crm_lead_statuses s where s.id = p_id for update;
  if not found then
    raise exception 'forbidden' using errcode = '42501';
  end if;

  v_api := case when p_api_name is null then v_old.api_name else public.crm_picklist_text(p_api_name, 'API 名') end;
  v_label := case when p_label is null then v_old.label else public.crm_picklist_text(p_label, '表示名') end;
  v_converted := coalesce(p_is_converted, v_old.is_converted);

  if v_api <> v_old.api_name
     and exists (select 1 from public.crm_lead_statuses s where s.space_id = v_old.space_id and s.api_name = v_api) then
    raise exception 'picklist: 「%」は既にあります', v_api using errcode = '23505';
  end if;

  if v_converted is distinct from v_old.is_converted then
    if public.crm_picklist_in_use('lead_status', v_old.space_id, v_old.api_name) then
      raise exception 'picklist: 「%」はリードで使われているので、取引開始済みは変えられません', v_old.api_name using errcode = '22023';
    end if;
  end if;

  if p_is_default is false and v_old.is_default then
    raise exception 'picklist: 既定は外せません。別の状況を既定にしてください' using errcode = '22023';
  end if;
  if p_is_default is true and not v_old.is_default then
    update public.crm_lead_statuses s set is_default = false where s.space_id = v_old.space_id and s.is_default;
  end if;

  update public.crm_lead_statuses s
     set api_name = v_api,
         label = v_label,
         is_default = coalesce(p_is_default, s.is_default),
         is_converted = v_converted
   where s.id = p_id
  returning * into v_row;

  perform public.crm_picklist_check('lead_status', v_old.space_id);
  return v_row;
end;
$$;

comment on function public.rpc_crm_lead_status_update(uuid, text, text, boolean, boolean) is
  'リード状況を直す（付けられる人・二要素認証済み）。渡さない（null）項目はそのまま。API 名を変えるとリードが追従する。使われている状況の取引開始済みは変えられない（22023）';

revoke all on function public.rpc_crm_lead_status_update(uuid, text, text, boolean, boolean) from public, anon, authenticated, service_role;
grant execute on function public.rpc_crm_lead_status_update(uuid, text, text, boolean, boolean) to authenticated;


create or replace function public.rpc_crm_lead_status_delete(p_id uuid)
  returns void
  language plpgsql
  security definer
  set search_path = pg_catalog, pg_temp
as $$
declare
  v_row public.crm_lead_statuses;
begin
  select * into v_row from public.crm_lead_statuses s where s.id = p_id;
  if not found then
    perform public.crm_picklist_authorize(null);
    raise exception 'forbidden' using errcode = '42501';
  end if;
  perform public.crm_picklist_authorize(v_row.space_id);

  perform public.crm_picklist_serialize('lead_status', v_row.space_id);
  perform public.crm_picklist_lock_users('lead_status');
  select * into v_row from public.crm_lead_statuses s where s.id = p_id for update;
  if not found then
    raise exception 'forbidden' using errcode = '42501';
  end if;

  if (select count(*) from public.crm_lead_statuses s where s.space_id = v_row.space_id) <= 1 then
    raise exception 'picklist: 最後の 1 件のリード状況は消せません' using errcode = '22023';
  end if;
  if v_row.is_default then
    raise exception 'picklist: 既定の状況は消せません。先に別の状況を既定にしてください' using errcode = '22023';
  end if;
  if public.crm_picklist_in_use('lead_status', v_row.space_id, v_row.api_name) then
    raise exception 'picklist: 「%」はリードで使われているので消せません。使っているリードの状況を先に変えてください', v_row.api_name
      using errcode = '22023';
  end if;

  delete from public.crm_lead_statuses s where s.id = p_id;
  perform public.crm_picklist_check('lead_status', v_row.space_id);
end;
$$;

comment on function public.rpc_crm_lead_status_delete(uuid) is
  'リード状況を消す（付けられる人・二要素認証済み）。消せるのは使われていない状況だけ。既定・最後の 1 件・最後の取引開始済みは消せない（22023）';

revoke all on function public.rpc_crm_lead_status_delete(uuid) from public, anon, authenticated, service_role;
grant execute on function public.rpc_crm_lead_status_delete(uuid) to authenticated;


create or replace function public.rpc_crm_lead_status_reorder(p_space uuid, p_ids uuid[], p_prev_ids uuid[] default null)
  returns setof public.crm_lead_statuses
  language plpgsql
  security definer
  set search_path = pg_catalog, pg_temp
as $$
declare
  v_cur   uuid[];
  v_given uuid[];
begin
  perform public.crm_picklist_authorize(p_space);
  if p_ids is null then
    raise exception 'picklist: 並べ替えるリード状況の id を渡してください' using errcode = '22023';
  end if;

  perform public.crm_picklist_serialize('lead_status', p_space);
  perform public.crm_picklist_lock_users('lead_status');

  -- 画面が見ていた並び（p_prev_ids）が今の並びと違えば、ほかの人が先に並べ替えている。上書きせず 40001 で断る
  if p_prev_ids is not null
     and p_prev_ids is distinct from (select array_agg(s.id order by s.sort_order, s.api_name) from public.crm_lead_statuses s where s.space_id = p_space) then
    raise exception 'picklist: ほかの操作で並びが変わっています。読み込み直してからもう一度並べ替えてください' using errcode = '40001';
  end if;

  select array_agg(s.id order by s.id) into v_cur from public.crm_lead_statuses s where s.space_id = p_space;
  select array_agg(x order by x) into v_given from unnest(p_ids) x;
  if v_cur is distinct from v_given then
    raise exception 'picklist: 並べ替えには、リード状況を 1 つずつ全部渡してください' using errcode = '22023';
  end if;

  return query
    with moved as (
      update public.crm_lead_statuses s
         set sort_order = t.ord::integer
        from unnest(p_ids) with ordinality as t(id, ord)
       where s.id = t.id and s.space_id = p_space
      returning s.*
    )
    select m.* from moved m order by m.sort_order;
end;
$$;

comment on function public.rpc_crm_lead_status_reorder(uuid, uuid[], uuid[]) is
  'リード状況の並びを 1 回で入れ替える（付けられる人・二要素認証済み）。その space の id を 1 回ずつ全部、並べたい順に渡す。外れは 22023。p_prev_ids（画面が見ていた並び）を渡すと、今の並びと違うときは 40001 で断る。新しい順で返す';

revoke all on function public.rpc_crm_lead_status_reorder(uuid, uuid[], uuid[]) from public, anon, authenticated, service_role;
grant execute on function public.rpc_crm_lead_status_reorder(uuid, uuid[], uuid[]) to authenticated;


-- ---- ToDo の状況 --------------------------------------------------------------

create or replace function public.rpc_crm_task_status_create(
  p_space uuid,
  p_api_name text,
  p_label text default null,
  p_is_closed boolean default false,
  p_is_default boolean default false
)
  returns public.crm_task_statuses
  language plpgsql
  security definer
  set search_path = pg_catalog, pg_temp
as $$
declare
  v_org   uuid;
  v_api   text;
  v_label text;
  v_next  int;
  v_row   public.crm_task_statuses;
begin
  v_org := public.crm_picklist_authorize(p_space);

  v_api := public.crm_picklist_text(p_api_name, 'API 名');
  v_label := public.crm_picklist_text(coalesce(p_label, v_api), '表示名');

  perform public.crm_picklist_serialize('task_status', p_space);
  perform public.crm_picklist_lock_users('task_status');

  if not exists (select 1 from public.crm_task_statuses s where s.space_id = p_space) then
    raise exception 'picklist: 営業機能を使い始めてから、ToDo の状況を追加してください' using errcode = '22023';
  end if;
  if exists (select 1 from public.crm_task_statuses s where s.space_id = p_space and s.api_name = v_api) then
    raise exception 'picklist: 「%」は既にあります', v_api using errcode = '23505';
  end if;

  select coalesce(max(s.sort_order), 0) + 1 into v_next from public.crm_task_statuses s where s.space_id = p_space;

  if coalesce(p_is_default, false) then
    update public.crm_task_statuses s set is_default = false where s.space_id = p_space and s.is_default;
  end if;

  insert into public.crm_task_statuses (space_id, org_id, created_by, api_name, label, sort_order, is_default, is_closed)
  values (p_space, v_org, auth.uid(), v_api, v_label, v_next, coalesce(p_is_default, false), coalesce(p_is_closed, false))
  returning * into v_row;

  perform public.crm_picklist_check('task_status', p_space);
  return v_row;
end;
$$;

comment on function public.rpc_crm_task_status_create(uuid, text, text, boolean, boolean) is
  'ToDo の状況を足す（付けられる人・二要素認証済み）。並びは最後。既定にするなら今の既定は外れる。名前の重複は 23505、不変条件に反する変更は 22023';

revoke all on function public.rpc_crm_task_status_create(uuid, text, text, boolean, boolean) from public, anon, authenticated, service_role;
grant execute on function public.rpc_crm_task_status_create(uuid, text, text, boolean, boolean) to authenticated;


create or replace function public.rpc_crm_task_status_update(
  p_id uuid,
  p_api_name text default null,
  p_label text default null,
  p_is_default boolean default null,
  p_is_closed boolean default null
)
  returns public.crm_task_statuses
  language plpgsql
  security definer
  set search_path = pg_catalog, pg_temp
as $$
declare
  v_old    public.crm_task_statuses;
  v_api    text;
  v_label  text;
  v_closed boolean;
  v_row    public.crm_task_statuses;
begin
  select * into v_old from public.crm_task_statuses s where s.id = p_id;
  if not found then
    perform public.crm_picklist_authorize(null);
    raise exception 'forbidden' using errcode = '42501';
  end if;
  perform public.crm_picklist_authorize(v_old.space_id);

  perform public.crm_picklist_serialize('task_status', v_old.space_id);
  perform public.crm_picklist_lock_users('task_status');
  select * into v_old from public.crm_task_statuses s where s.id = p_id for update;
  if not found then
    raise exception 'forbidden' using errcode = '42501';
  end if;

  v_api := case when p_api_name is null then v_old.api_name else public.crm_picklist_text(p_api_name, 'API 名') end;
  v_label := case when p_label is null then v_old.label else public.crm_picklist_text(p_label, '表示名') end;
  v_closed := coalesce(p_is_closed, v_old.is_closed);

  if v_api <> v_old.api_name
     and exists (select 1 from public.crm_task_statuses s where s.space_id = v_old.space_id and s.api_name = v_api) then
    raise exception 'picklist: 「%」は既にあります', v_api using errcode = '23505';
  end if;

  if v_closed is distinct from v_old.is_closed then
    if public.crm_picklist_in_use('task_status', v_old.space_id, v_old.api_name) then
      raise exception 'picklist: 「%」は ToDo で使われているので、完了は変えられません', v_old.api_name using errcode = '22023';
    end if;
  end if;

  if p_is_default is false and v_old.is_default then
    raise exception 'picklist: 既定は外せません。別の状況を既定にしてください' using errcode = '22023';
  end if;
  if p_is_default is true and not v_old.is_default then
    update public.crm_task_statuses s set is_default = false where s.space_id = v_old.space_id and s.is_default;
  end if;

  update public.crm_task_statuses s
     set api_name = v_api,
         label = v_label,
         is_default = coalesce(p_is_default, s.is_default),
         is_closed = v_closed
   where s.id = p_id
  returning * into v_row;

  perform public.crm_picklist_check('task_status', v_old.space_id);
  return v_row;
end;
$$;

comment on function public.rpc_crm_task_status_update(uuid, text, text, boolean, boolean) is
  'ToDo の状況を直す（付けられる人・二要素認証済み）。渡さない（null）項目はそのまま。API 名を変えると ToDo が追従する。使われている状況の完了は変えられない（22023）';

revoke all on function public.rpc_crm_task_status_update(uuid, text, text, boolean, boolean) from public, anon, authenticated, service_role;
grant execute on function public.rpc_crm_task_status_update(uuid, text, text, boolean, boolean) to authenticated;


create or replace function public.rpc_crm_task_status_delete(p_id uuid)
  returns void
  language plpgsql
  security definer
  set search_path = pg_catalog, pg_temp
as $$
declare
  v_row public.crm_task_statuses;
begin
  select * into v_row from public.crm_task_statuses s where s.id = p_id;
  if not found then
    perform public.crm_picklist_authorize(null);
    raise exception 'forbidden' using errcode = '42501';
  end if;
  perform public.crm_picklist_authorize(v_row.space_id);

  perform public.crm_picklist_serialize('task_status', v_row.space_id);
  perform public.crm_picklist_lock_users('task_status');
  select * into v_row from public.crm_task_statuses s where s.id = p_id for update;
  if not found then
    raise exception 'forbidden' using errcode = '42501';
  end if;

  if (select count(*) from public.crm_task_statuses s where s.space_id = v_row.space_id) <= 1 then
    raise exception 'picklist: 最後の 1 件の ToDo の状況は消せません' using errcode = '22023';
  end if;
  if v_row.is_default then
    raise exception 'picklist: 既定の状況は消せません。先に別の状況を既定にしてください' using errcode = '22023';
  end if;
  if public.crm_picklist_in_use('task_status', v_row.space_id, v_row.api_name) then
    raise exception 'picklist: 「%」は ToDo で使われているので消せません。使っている ToDo の状況を先に変えてください', v_row.api_name
      using errcode = '22023';
  end if;

  delete from public.crm_task_statuses s where s.id = p_id;
  perform public.crm_picklist_check('task_status', v_row.space_id);
end;
$$;

comment on function public.rpc_crm_task_status_delete(uuid) is
  'ToDo の状況を消す（付けられる人・二要素認証済み）。消せるのは使われていない状況だけ。既定・最後の 1 件・最後の完了は消せない（22023）';

revoke all on function public.rpc_crm_task_status_delete(uuid) from public, anon, authenticated, service_role;
grant execute on function public.rpc_crm_task_status_delete(uuid) to authenticated;


create or replace function public.rpc_crm_task_status_reorder(p_space uuid, p_ids uuid[], p_prev_ids uuid[] default null)
  returns setof public.crm_task_statuses
  language plpgsql
  security definer
  set search_path = pg_catalog, pg_temp
as $$
declare
  v_cur   uuid[];
  v_given uuid[];
begin
  perform public.crm_picklist_authorize(p_space);
  if p_ids is null then
    raise exception 'picklist: 並べ替える ToDo の状況の id を渡してください' using errcode = '22023';
  end if;

  perform public.crm_picklist_serialize('task_status', p_space);
  perform public.crm_picklist_lock_users('task_status');

  -- 画面が見ていた並び（p_prev_ids）が今の並びと違えば、ほかの人が先に並べ替えている。上書きせず 40001 で断る
  if p_prev_ids is not null
     and p_prev_ids is distinct from (select array_agg(s.id order by s.sort_order, s.api_name) from public.crm_task_statuses s where s.space_id = p_space) then
    raise exception 'picklist: ほかの操作で並びが変わっています。読み込み直してからもう一度並べ替えてください' using errcode = '40001';
  end if;

  select array_agg(s.id order by s.id) into v_cur from public.crm_task_statuses s where s.space_id = p_space;
  select array_agg(x order by x) into v_given from unnest(p_ids) x;
  if v_cur is distinct from v_given then
    raise exception 'picklist: 並べ替えには、ToDo の状況を 1 つずつ全部渡してください' using errcode = '22023';
  end if;

  return query
    with moved as (
      update public.crm_task_statuses s
         set sort_order = t.ord::integer
        from unnest(p_ids) with ordinality as t(id, ord)
       where s.id = t.id and s.space_id = p_space
      returning s.*
    )
    select m.* from moved m order by m.sort_order;
end;
$$;

comment on function public.rpc_crm_task_status_reorder(uuid, uuid[], uuid[]) is
  'ToDo の状況の並びを 1 回で入れ替える（付けられる人・二要素認証済み）。その space の id を 1 回ずつ全部、並べたい順に渡す。外れは 22023。p_prev_ids（画面が見ていた並び）を渡すと、今の並びと違うときは 40001 で断る。新しい順で返す';

revoke all on function public.rpc_crm_task_status_reorder(uuid, uuid[], uuid[]) from public, anon, authenticated, service_role;
grant execute on function public.rpc_crm_task_status_reorder(uuid, uuid[], uuid[]) to authenticated;

-- ロールバック（節 4）:
--   drop function if exists public.rpc_crm_stage_create(uuid, text, text, int, boolean, boolean, boolean, text, boolean, boolean);
--   drop function if exists public.rpc_crm_stage_update(uuid, text, text, boolean, boolean, boolean, boolean, boolean, int, text);
--   drop function if exists public.rpc_crm_stage_delete(uuid);
--   drop function if exists public.rpc_crm_stage_reorder(uuid, uuid[], uuid[]);
--   drop function if exists public.rpc_crm_lead_status_create(uuid, text, text, boolean, boolean);
--   drop function if exists public.rpc_crm_lead_status_update(uuid, text, text, boolean, boolean);
--   drop function if exists public.rpc_crm_lead_status_delete(uuid);
--   drop function if exists public.rpc_crm_lead_status_reorder(uuid, uuid[], uuid[]);
--   drop function if exists public.rpc_crm_task_status_create(uuid, text, text, boolean, boolean);
--   drop function if exists public.rpc_crm_task_status_update(uuid, text, text, boolean, boolean);
--   drop function if exists public.rpc_crm_task_status_delete(uuid);
--   drop function if exists public.rpc_crm_task_status_reorder(uuid, uuid[], uuid[]);
--   節 1 の内部の関数（crm_picklist_*）も drop function if exists で消す。


-- =============================================================================
-- 節 5: 表の説明の更新・カタログの確認
-- =============================================================================

comment on table public.crm_opportunity_stages is
  'CRM の商談のフェーズ（SF の OpportunityStage）。space ごと。読めるのは商談と同じ人。書くのは設定画面の関数 rpc_crm_stage_*（付けられる人だけ）';
comment on table public.crm_lead_statuses is
  'CRM のリード状況（SF の LeadStatus）。space ごと。読めるのはリードと同じ人。書くのは設定画面の関数 rpc_crm_lead_status_*（付けられる人だけ）';
comment on table public.crm_task_statuses is
  'CRM の ToDo の状況（SF の TaskStatus）。space ごと。読めるのは活動と同じ人。書くのは設定画面の関数 rpc_crm_task_status_*（付けられる人だけ）';

select public.crm_assert_catalog();
