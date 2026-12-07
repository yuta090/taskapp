'use client'

import { useCallback, useEffect, useMemo, useRef } from 'react'
import { focusManager, keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/client'
import { crmQueryKeys } from '@/lib/crm/queryKeys'
import { getFetchTracker, refetchAfter } from '@/lib/crm/fetchTracker'
import { useFetchStamp } from '@/lib/hooks/useFetchStamp'

interface CrossSpaceRow {
  id: string
  name: string
  org_id: string
  archived_at: string | null
}

export interface CrossSpaceInfo {
  name: string
  /** この組織の、アーカイブしていない space（横断の顧客一覧の対象にしてよい） */
  ok: boolean
}

/**
 * 横断の顧客一覧の対象にする space の名前と、対象にしてよいか（この組織・アーカイブしていない）。
 * チェックのある space の id 群を 1 本の select で読む。space_memberships（所属）は経由しない:
 * 所属していない社内メンバーも、チェックがあれば取引先を読めて、組織の space の行は読める（spaces の RLS）ため。
 * enabled=false の間は取りに行かず、info は null。
 * refreshOnOpen（横断の顧客一覧）: 開いたときとタブに戻ったときに必ず取り直す（別のタブでのアーカイブを、手元の新しい値で見落とさない）。
 * 失敗は isError（手元の値が残っていても true）。space の組み合わせが変わった間は前の表を使う（isPlaceholder。
 * 前の表に無い space は、名前が取れるまで info に無い）。LeftNav は既定のまま。
 */
export function useCrmCrossSpaces(
  orgId: string | null,
  spaceIds: readonly string[],
  enabled: boolean,
  { refreshOnOpen = false }: { refreshOnOpen?: boolean } = {}
) {
  const supabaseRef = useRef<ReturnType<typeof createClient> | null>(null)
  if (supabaseRef.current == null) supabaseRef.current = createClient()
  const supabase = supabaseRef.current as unknown as SupabaseClient

  // キーの並びを安定させる（チェックの返る順が変わっても取り直さない）
  const idsKey = useMemo(() => Array.from(new Set(spaceIds)).sort().join(','), [spaceIds])
  const ids = useMemo(() => (idsKey ? idsKey.split(',') : []), [idsKey])
  const active = !!orgId && enabled && ids.length > 0

  const queryClient = useQueryClient()
  const queryKey = crmQueryKeys.crossSpaces(orgId ?? '', ids)
  const { data, isLoadingError, isError, isPlaceholderData, refetch } = useQuery<CrossSpaceRow[]>({
    queryKey,
    queryFn: async () => {
      const { data: rows, error } = await supabase.from('spaces').select('id, name, org_id, archived_at').in('id', ids)
      if (error) throw error
      return (rows ?? []) as CrossSpaceRow[]
    },
    enabled: active,
    ...(refreshOnOpen
      ? // タブに戻ったときの取り直しは、下の effect が自分で行う（きっかけより前に始まった取得を取り消すため）
        { refetchOnMount: 'always' as const, refetchOnWindowFocus: false as const, placeholderData: keepPreviousData }
      : {}),
  })

  // 開いたとき（この組み合わせが対象になったとき）とタブに戻ったときに、きっかけより後に始まった取得の結果を使う。
  // 手元の値が新しくても取り直し、別の画面（LeftNav など）がきっかけより前に始めた取得が進行中なら取り消して取り直す。
  // きっかけより後に始まった取得（この画面の自動取得）が進行中なら、新しく送らずそれを待つ
  const keyHash = JSON.stringify(queryKey)
  const stamp = useFetchStamp(queryClient, refreshOnOpen && active ? keyHash : null)
  useEffect(() => {
    if (!refreshOnOpen || !active) return
    void refetchAfter(queryClient, queryKey, stamp, (options) => refetch(options))
    // queryKey は keyHash から決まる
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshOnOpen, active, keyHash, stamp, queryClient, refetch])
  useEffect(() => {
    if (!refreshOnOpen || !active) return
    return focusManager.subscribe((focused) => {
      if (!focused) return
      void refetchAfter(queryClient, queryKey, getFetchTracker(queryClient).seq(), (options) => refetch(options))
    })
    // queryKey は keyHash から決まる
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshOnOpen, active, keyHash, queryClient, refetch])

  const info = useMemo(() => {
    if (!active || !data) return null
    const map = new Map<string, CrossSpaceInfo>()
    for (const row of data) map.set(row.id, { name: row.name, ok: row.org_id === orgId && row.archived_at == null })
    return map
  }, [active, data, orgId])

  const retry = useCallback(async () => {
    await refetch()
  }, [refetch])

  return {
    info,
    isLoadingError: active && isLoadingError,
    /** 取得に失敗した（手元の値が残っていても true） */
    isError: active && isError,
    /** info は space の組み合わせが変わる前の表（新しい組み合わせの取得中） */
    isPlaceholder: active && isPlaceholderData,
    retry,
  }
}
