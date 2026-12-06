-- =============================================================================
-- CRM PR9: 横断検索（rpc_crm_search）
--
-- 営業の検索欄と「検索結果」ページが呼ぶ。1 つの space の中で、取引先・責任者・リード（未変換のみ）・商談を
-- 種類ごとに上位 10 件ずつ返す。
--   - invoker: 呼んだ人の RLS がそのまま効く。チェックの無い人・別の space・anon は 0 行（anon は実行権が無く 42501）。
--     それでも RLS だけに頼らず、どの表にも where space_id = p_space を付ける
--   - 検索語は前後の空白（全角を含む）を除いて 2 文字未満なら空。% _ \ は文字そのもの（エスケープする）
--   - 検索語は 4 通り（そのまま・全角半角をそろえた形・ひらがな・カタカナ）の OR で当てる。
--     手元の検索（accountSearch.ts）と同じく、全角半角・大文字小文字・かな種を無視するための取りこぼし防止（src/lib/crm/serverSearch.ts と同じ考え方）
--   - 当てる列: 名前・かな・会社名・メール・電話（電話の形の語は数字だけにして phone_digits でも当てる）
--   - 並び: 名前が検索語で始まるものを先 → 更新の新しい順
-- 返り値: kind（account / contact / lead / opportunity）・id・title（名前）・subtitle・extra（表に出す補足）
--   account: subtitle=電話 / extra=業種   contact: 取引先名 / メール   lead: 会社名 / メール   opportunity: 取引先名 / フェーズ
-- 冪等: create or replace function。権限は付け直す。表・列は触らない。
-- =============================================================================

create or replace function public.rpc_crm_search(p_space uuid, p_q text)
  returns table (kind text, id uuid, title text, subtitle text, extra text)
  language plpgsql
  stable
  security invoker
  set search_path = ''
as $$
declare
  v_q      text;
  v_nfkc   text;
  v_kata   text;
  v_hira   text;
  v_kata_c text;
  v_hira_c text;
  v_terms  text[];
  v_pats   text[];
  v_heads  text[];
  v_digits text;
begin
  -- 前後の空白（半角・タブ・改行・全角）を除いて 2 文字未満は空
  v_q := btrim(coalesce(p_q, ''), E' \t\r\n' || chr(12288));
  if p_space is null or char_length(v_q) < 2 then
    return;
  end if;

  -- 検索語の言い換え（そのまま・NFKC・ひらがな・カタカナ）。ァ-ヶ（U+30A1-30F6）⇔ ぁ-ゖ（U+3041-3096）
  v_nfkc := normalize(v_q, NFKC);
  select string_agg(chr(c), '' order by c), string_agg(chr(c - 96), '' order by c)
    into v_kata_c, v_hira_c
    from generate_series(12449, 12534) c;
  v_hira := translate(v_nfkc, v_kata_c, v_hira_c);
  v_kata := translate(v_nfkc, v_hira_c, v_kata_c);
  v_terms := array(select distinct t from unnest(array[v_q, v_nfkc, v_hira, v_kata]) t where t <> '');

  -- like の特殊文字（\ % _）は文字そのもの。ilike の既定のエスケープ文字は \
  v_heads := array(select replace(replace(replace(t, E'\\', E'\\\\'), '%', E'\\%'), '_', E'\\_') || '%' from unnest(v_terms) t);
  v_pats := array(select '%' || h from unnest(v_heads) h);

  -- 電話番号の形の語（数字・空白・ハイフン・括弧・+ だけ）は、数字だけにして phone_digits でも当てる
  if v_nfkc ~ '^[0-9[:space:]()+-]+$' then
    v_digits := regexp_replace(v_nfkc, '\D', '', 'g');
    if char_length(v_digits) < 2 then
      v_digits := null;
    end if;
  end if;

  return query
  (
    select 'account'::text, a.id, a.name, coalesce(a.phone, ''), coalesce(a.industry, '')
      from public.crm_accounts a
     where a.space_id = p_space
       and (a.name ilike any (v_pats)
         or a.name_kana ilike any (v_pats)
         or a.account_number ilike any (v_pats)
         or a.phone ilike any (v_pats)
         or (v_digits is not null and a.phone_digits like '%' || v_digits || '%'))
     order by (case when a.name ilike any (v_heads) then 0 else 1 end), a.updated_at desc, a.id
     limit 10
  )
  union all
  (
    select 'contact'::text, c.id, c.name, coalesce(ac.name, ''), coalesce(c.email, '')
      from public.crm_contacts c
      left join public.crm_accounts ac on ac.id = c.account_id and ac.space_id = p_space
     where c.space_id = p_space
       and (c.name ilike any (v_pats)
         or c.last_name ilike any (v_pats)
         or c.first_name ilike any (v_pats)
         or c.last_name_kana ilike any (v_pats)
         or c.first_name_kana ilike any (v_pats)
         or c.email ilike any (v_pats)
         or c.phone ilike any (v_pats)
         or c.mobile_phone ilike any (v_pats)
         or (v_digits is not null and c.phone_digits like '%' || v_digits || '%'))
     order by (case when c.name ilike any (v_heads) then 0 else 1 end), c.updated_at desc, c.id
     limit 10
  )
  union all
  (
    select 'lead'::text, l.id, l.name, coalesce(l.company, ''), coalesce(l.email, '')
      from public.crm_leads l
     where l.space_id = p_space
       and not l.is_converted
       and (l.name ilike any (v_pats)
         or l.last_name ilike any (v_pats)
         or l.first_name ilike any (v_pats)
         or l.last_name_kana ilike any (v_pats)
         or l.first_name_kana ilike any (v_pats)
         or l.company ilike any (v_pats)
         or l.company_kana ilike any (v_pats)
         or l.email ilike any (v_pats)
         or l.phone ilike any (v_pats)
         or l.mobile_phone ilike any (v_pats)
         or (v_digits is not null and l.phone_digits like '%' || v_digits || '%'))
     order by (case when l.name ilike any (v_heads) then 0 else 1 end), l.updated_at desc, l.id
     limit 10
  )
  union all
  (
    select 'opportunity'::text, o.id, o.name, coalesce(oa.name, ''), coalesce(o.stage_name, '')
      from public.crm_opportunities o
      left join public.crm_accounts oa on oa.id = o.account_id and oa.space_id = p_space
     where o.space_id = p_space
       and (o.name ilike any (v_pats)
         or o.next_step ilike any (v_pats))
     order by (case when o.name ilike any (v_heads) then 0 else 1 end), o.updated_at desc, o.id
     limit 10
  );
end $$;

revoke all on function public.rpc_crm_search(uuid, text) from public, anon, authenticated, service_role;
grant execute on function public.rpc_crm_search(uuid, text) to authenticated;

comment on function public.rpc_crm_search(uuid, text) is
  'CRM の横断検索（PR9）。invoker。1 つの space の取引先・責任者・リード（未変換）・商談を種類ごとに上位 10 件。2 文字未満は空';

-- ロールバック: drop function if exists public.rpc_crm_search(uuid, text);（表・列・索引は触っていない）
