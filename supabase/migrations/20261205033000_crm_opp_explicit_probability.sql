-- =============================================================================
-- CRM: 商談のフェーズを変えるとき、確度・売上予測分類を「送ったら残す」にする
--
-- 不具合: crm_opportunities_sync_stage は、フェーズを変える更新で
--   「確度が前と同じ値なら、送られなかった」とみなして既定値で上書きしていた。
--   そのため、前と同じ確度を明示して送っても既定値に戻った（売上予測分類も同じ）。
--   PR6（CSV の取り込み）・PR10（AI から書く）で行をまるごと送る前に直す（crm-design.md の PR13 への宿題）。
--
-- 直し方: 「送ったかどうか」は値では分からないので、UPDATE OF（列が SET に書かれたら、値が同じでも動く）の
--   トリガーで印を付ける。印は行の id をトランザクション内の設定（set_config の第 3 引数 true）に入れ、
--   本体のトリガー crm_opportunities_sync_stage が読んで、その場で消す。
--   BEFORE ROW のトリガーは名前の順に 1 行ずつ動くので、印（crm_opportunities_explicit_*）は
--   本体（crm_opportunities_sync_stage）より先に、同じ行について動く。複数行の更新でも行ごとに正しい。
--   画面（useCrmOpportunities）はもともと「patch に probability が無ければ既定値」で楽観表示しており、DB がそれに合う。
--
-- 節:
--   0) ロック（アプリが読み書きしている表のトリガーを差し替えるため、先に押さえる）
--   1) 印を付ける関数とトリガー 2 つ
--   2) crm_opportunities_sync_stage を「印があれば残す」に差し替え
--   3) カタログの確認
-- =============================================================================

-- 節 0: ロック（本番の適用は 1 トランザクション。do の中に書くのは、ほかの CRM の migration と同じ形にそろえるため）
do $$
begin
  lock table public.crm_opportunities in access exclusive mode;
end $$;


-- =============================================================================
-- 節 1: 印を付ける
--   tg_argv[0] は 'probability' か 'forecast_category'。設定の名前は crm.opp_explicit_<列名>。
--   invoker: 書くのはトランザクション内の設定だけ。実行権は誰にも付けない（トリガーからだけ動く）。
-- =============================================================================

create or replace function public.crm_opportunities_mark_explicit()
  returns trigger
  language plpgsql
  set search_path = pg_catalog, public
as $$
begin
  perform set_config('crm.opp_explicit_' || tg_argv[0], new.id::text, true);
  return new;
end;
$$;

comment on function public.crm_opportunities_mark_explicit() is
  'トリガー（crm_opportunities・before update of 確度 / 売上予測分類）: その列が SET に書かれた行の id を印として残す。crm_opportunities_sync_stage が読んで消す';

revoke all on function public.crm_opportunities_mark_explicit() from public, anon, authenticated, service_role;

create or replace trigger crm_opportunities_explicit_forecast
  before update of forecast_category on public.crm_opportunities
  for each row execute function public.crm_opportunities_mark_explicit('forecast_category');

create or replace trigger crm_opportunities_explicit_probability
  before update of probability on public.crm_opportunities
  for each row execute function public.crm_opportunities_mark_explicit('probability');

-- ロールバック（節 1）: drop trigger if exists crm_opportunities_explicit_forecast on public.crm_opportunities;
--   drop trigger if exists crm_opportunities_explicit_probability on public.crm_opportunities;
--   drop function if exists public.crm_opportunities_mark_explicit();
--   （節 2 も 20261204121500_crm_opportunities.sql の節 3 の本体に戻す）


-- =============================================================================
-- 節 2: 本体の差し替え（変えたのは UPDATE の確度・売上予測分類の扱いと、印の読み取り・消去だけ）
-- =============================================================================

create or replace function public.crm_opportunities_sync_stage()
  returns trigger
  language plpgsql
  set search_path = pg_catalog, public
as $$
declare
  v_stage        public.crm_opportunity_stages%rowtype;
  v_changed      boolean;
  v_set_prob     boolean := false;
  v_set_forecast boolean := false;
begin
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
  'トリガー（crm_opportunities・before insert or update）: フェーズの is_closed / is_won を写し、作る・付け替えるときに確度と売上予測分類の既定値を入れる（付け替えで列を SET に書いたら、その値を残す）';

revoke all on function public.crm_opportunities_sync_stage() from public, anon, authenticated, service_role;

-- ロールバック（節 2）: 20261204121500_crm_opportunities.sql の節 3 の create or replace function をもう一度流す


-- 節 3: カタログの確認
select public.crm_assert_catalog();
