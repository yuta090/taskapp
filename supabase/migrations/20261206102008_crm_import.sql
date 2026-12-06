-- =============================================================================
-- CRM PR6a: CSV の取り込み（rpc_crm_import）と照合用の索引
--
-- 取り込み画面だけが呼ぶ。1 回 2,000 行まで・1 トランザクション。
--   - invoker: 呼んだ人の RLS と列の grant がそのまま効く（書けない列は 42501 でその行の失敗になる）
--   - 予行（p_commit = false）でも同じ処理を最後まで流し、件数と失敗を数えてから全部巻き戻す
--   - 確定でも、失敗が 1 行でもあれば全部巻き戻す（committed = false で返す）
--   - 行の形は表の列名（SF の項目名からの変換は src/lib/crm/sf/fromSf.ts）。特別な鍵:
--       id（uuid。同じ space に無ければ not_found）・sf_id・custom_fields（今の値に足し合わせる）・
--       *_ref（参照。uuid → sf_id → 名前の順に同じ space の中で引く）
--   - 値が null の列は書かない（空のセルで既存の値を消さない）
--   - 照合: id → sf_id → p_match（name / email / name_account / subject_date）。どれも無ければ新規
--     同じファイルの中で同じキーが 2 回出たら、2 行目は 1 行目の上書きになる（同じトランザクションの中で引くため）
--   - 同じ space・同じ種類の取り込みは advisory lock で 1 本ずつ流す（同時に押しても二重にならない）
-- 返り値: { inserted, updated, errors: [{row, code, message}]（先頭 200 件）, committed }
-- =============================================================================

-- 照合用の索引（名前・メール）
create index if not exists crm_accounts_space_name_idx on public.crm_accounts (space_id, name);
create index if not exists crm_opportunities_space_name_idx on public.crm_opportunities (space_id, name);
create index if not exists crm_contacts_space_email_idx on public.crm_contacts (space_id, lower(email)) where email is not null;
create index if not exists crm_leads_space_email_idx on public.crm_leads (space_id, lower(email)) where email is not null;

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
            execute format('select array_agg(id) from public.%I where space_id = $1 and sf_id = $2', v_target)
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
          execute format('select array_agg(id) from public.%I where space_id = $1 and sf_id = $2', v_table)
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
  'CRM の取り込み（PR6a）。invoker。2,000 行まで・1 トランザクション。予行または失敗が 1 行でもあれば全部巻き戻す';
