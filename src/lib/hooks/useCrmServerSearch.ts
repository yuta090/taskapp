'use client'

import { useRef } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/client'
import { crmQueryKeys } from '@/lib/crm/queryKeys'
import {
  buildCrmSearchFilter,
  CRM_SEARCH_LIMIT,
  CRM_SEARCH_TARGETS,
  type CrmSearchKind,
} from '@/lib/crm/serverSearch'
import type { CrmAccount, CrmContact, CrmLead, CrmOpportunity } from '@/types/database'

export interface CrmSearchRowByKind {
  accounts: CrmAccount
  contacts: CrmContact
  leads: CrmLead
  opportunities: CrmOpportunity
}

export interface UseCrmServerSearchOptions {
  /** 上限を超えた space で、検索語を打っている間だけ true（それ以外は通信しない） */
  enabled: boolean
  /** リード: 取引開始済みも探すか。false の間は未変換だけ。既定 false */
  includeConverted?: boolean
  /** 商談・責任者: 取引先名が検索語に当たった取引先の id（その取引先の商談も出す） */
  accountIds?: readonly string[]
}

interface SearchPage<T> {
  rows: T[]
  hasMore: boolean
}

async function fetchSearch<K extends CrmSearchKind>(
  supabase: SupabaseClient,
  kind: K,
  spaceId: string,
  query: string,
  options: UseCrmServerSearchOptions
): Promise<SearchPage<CrmSearchRowByKind[K]>> {
  const filter = buildCrmSearchFilter(kind, query, { accountIds: options.accountIds })
  if (!filter) return { rows: [], hasMore: false }

  let builder = supabase.from(CRM_SEARCH_TARGETS[kind].table).select('*').eq('space_id', spaceId)
  if (kind === 'leads' && !options.includeConverted) builder = builder.eq('is_converted', false)
  // 200 件を超えるか見分けるため 1 件多く取る
  const { data, error } = await builder
    .or(filter)
    .order('updated_at', { ascending: false })
    .order('id', { ascending: true })
    .limit(CRM_SEARCH_LIMIT + 1)
  if (error) throw error

  const all = (data ?? []) as CrmSearchRowByKind[K][]
  return { rows: all.slice(0, CRM_SEARCH_LIMIT), hasMore: all.length > CRM_SEARCH_LIMIT }
}

/**
 * 読み込みの上限を超えた space 向けの、サーバー側の検索（取引先・責任者・リード・商談）。
 * 手元に無い古い行も探せるようにするためのもので、上限内の space では呼ばない（手元で絞るほうが速い）。
 * 全件の一覧とはキャッシュを分ける。更新の新しい順に 200 件まで（201 件取って hasMore を出す）。
 * 手本はファイル一覧の useFileSearch。
 */
export function useCrmServerSearch<K extends CrmSearchKind>(
  kind: K,
  spaceId: string,
  query: string,
  options: UseCrmServerSearchOptions
) {
  const supabaseRef = useRef<ReturnType<typeof createClient> | null>(null)
  if (supabaseRef.current == null) supabaseRef.current = createClient()
  const supabase = supabaseRef.current as unknown as SupabaseClient

  const scope = [options.includeConverted ? 'converted' : '', [...(options.accountIds ?? [])].sort().join('|')]
    .filter(Boolean)
    .join(':')
  const enabled = options.enabled && !!spaceId && buildCrmSearchFilter(kind, query) != null

  const result = useQuery<SearchPage<CrmSearchRowByKind[K]>>({
    queryKey: crmQueryKeys.search(kind, spaceId, query, scope),
    queryFn: () => fetchSearch(supabase, kind, spaceId, query, options),
    enabled,
    // 打ち直しのたびに空欄へ戻らないよう、前の結果を出したまま裏で取り直す
    placeholderData: (previous) => previous,
    // 打鍵の切れ目ごとに別キーが生まれるので、使い終わったら早めに捨てる
    gcTime: 5 * 60 * 1000,
  })

  return {
    data: result.data?.rows,
    /** 該当が 200 件を超えて、出しきれていない */
    hasMore: result.data?.hasMore ?? false,
    /** まだ「前の検索語の結果」を出している状態。この間の hasMore は前の語のもの */
    isPlaceholderData: result.isPlaceholderData,
    isFetching: result.isFetching,
    isError: result.isError,
  }
}
