'use client'

import { useRef } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/client'
import { crmQueryKeys } from '@/lib/crm/queryKeys'
import { groupSearchHits, isGlobalSearchQuery, trimSearchQuery, type CrmSearchHit } from '@/lib/crm/globalSearch'

/** 同じ検索語は 30 秒のあいだ取り直さない（開き直し・戻るで通信しない） */
const SEARCH_STALE_MS = 30 * 1000

/**
 * 営業の横断検索（rpc_crm_search）。取引先・責任者・リード（未変換）・商談を種類ごとに上位 10 件。
 * invoker の RPC なので、チェックの無い人・別の space は 0 行になる（エラーにはならない）。
 * 呼び出し側が 250ms の待ちを済ませた検索語を渡す。2 文字未満は通信しない。
 * 打ち直しのたびに空欄へ戻らないよう、前の結果を出したまま裏で取り直す。
 */
export function useCrmSearch(spaceId: string, rawQuery: string) {
  const supabaseRef = useRef<ReturnType<typeof createClient> | null>(null)
  if (supabaseRef.current == null) supabaseRef.current = createClient()
  const supabase = supabaseRef.current as unknown as SupabaseClient

  const query = trimSearchQuery(rawQuery)
  const enabled = !!spaceId && isGlobalSearchQuery(query)

  const result = useQuery<CrmSearchHit[]>({
    queryKey: crmQueryKeys.globalSearch(spaceId, query),
    queryFn: async () => {
      const { data, error } = await supabase.rpc('rpc_crm_search', { p_space: spaceId, p_q: query })
      if (error) throw error
      return (data ?? []) as CrmSearchHit[]
    },
    enabled,
    staleTime: SEARCH_STALE_MS,
    placeholderData: (previous) => previous,
    // 打鍵の切れ目ごとに別キーが生まれるので、使い終わったら早めに捨てる
    gcTime: 5 * 60 * 1000,
  })

  return {
    /** 種類ごとの結果。まだ取れていない・検索語が短いときは undefined */
    grouped: enabled && result.data ? groupSearchHits(result.data) : undefined,
    /** 検索語が条件を満たし、結果をまだ受け取っていない（初回の読み込み中） */
    isLoading: enabled && result.isPending,
    /** 前の検索語の結果を出している間 true */
    isPlaceholderData: result.isPlaceholderData,
    isFetching: result.isFetching,
    isError: enabled && result.isError,
  }
}
