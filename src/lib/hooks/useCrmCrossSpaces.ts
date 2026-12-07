'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { focusManager, hashKey, useQuery, useQueryClient } from '@tanstack/react-query'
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
 * 開いたあとに始まった取得が成功するまでは、手元の値（LeftNav が先に取ったもの・復元したもの）を info にしない。
 * 確認が済んだ表だけを持ち、現在の組み合わせが確認できるまでは、直前に確認した表を使う（isPlaceholder。
 * 前の表に無い space は、名前が取れるまで info に無い）。確認した表が無ければ info は null。
 * 失敗は isError（手元の値が残っていても true）。LeftNav は既定のまま。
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
  const { data, isLoadingError, isError, dataUpdatedAt, refetch } = useQuery<CrossSpaceRow[]>({
    queryKey,
    queryFn: async () => {
      const { data: rows, error } = await supabase.from('spaces').select('id, name, org_id, archived_at').in('id', ids)
      if (error) throw error
      return (rows ?? []) as CrossSpaceRow[]
    },
    enabled: active,
    // 開いたとき・タブに戻ったときの取り直しは、下の effect が自分で行う（きっかけより前に始まった取得に相乗りしないため）
    ...(refreshOnOpen ? { refetchOnMount: false as const, refetchOnWindowFocus: false as const } : {}),
  })

  // 確認のきっかけ: 開いたとき（この画面がこの組織で始まったとき）とタブに戻ったとき。
  // きっかけより後に始まった取得の結果だけを確認として認める。進行中の取得が前に始まったものなら取り消して取り直し、
  // 後に始まったもの（この画面の自動取得など）なら新しく送らずそれを待つ
  const keyHash = hashKey(queryKey)
  const openStamp = useFetchStamp(queryClient, refreshOnOpen ? (orgId ?? '') : null)
  const confirmed =
    refreshOnOpen && active && data !== undefined && dataUpdatedAt >= 0 && getFetchTracker(queryClient).succeededAfter(keyHash, openStamp)
  // 確認が済んだ表（直前までの組み合わせのものを含む）。確認できていない現在の組み合わせの手元の値は入れない
  const [kept, setKept] = useState<{ orgId: string | null; data: CrossSpaceRow[] } | null>(null)
  if (refreshOnOpen) {
    if (!active) {
      if (kept) setKept(null)
    } else if (confirmed && data && (kept?.data !== data || kept.orgId !== orgId)) {
      setKept({ orgId, data })
    } else if (kept && kept.orgId !== orgId) {
      setKept(null)
    }
  }
  useEffect(() => {
    if (!refreshOnOpen || !active) return
    void refetchAfter(queryClient, queryKey, openStamp, (options) => refetch(options))
    // queryKey は keyHash から決まる
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshOnOpen, active, keyHash, openStamp, queryClient, refetch])
  useEffect(() => {
    if (!refreshOnOpen || !active) return
    return focusManager.subscribe((focused) => {
      if (!focused) return
      void refetchAfter(queryClient, queryKey, getFetchTracker(queryClient).seq(), (options) => refetch(options))
    })
    // queryKey は keyHash から決まる
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshOnOpen, active, keyHash, queryClient, refetch])

  const shown = refreshOnOpen ? (confirmed ? data : kept?.orgId === orgId ? kept.data : undefined) : data
  const isPlaceholder = refreshOnOpen && active && !confirmed && shown !== undefined

  const info = useMemo(() => {
    if (!active || !shown) return null
    const map = new Map<string, CrossSpaceInfo>()
    for (const row of shown) map.set(row.id, { name: row.name, ok: row.org_id === orgId && row.archived_at == null })
    return map
  }, [active, shown, orgId])

  const retry = useCallback(async () => {
    // 読み直しも新しいきっかけ。進行中の古い取得があれば取り消して取り直す
    await refetchAfter(queryClient, queryKey, getFetchTracker(queryClient).seq(), (options) => refetch(options))
    // queryKey は keyHash から決まる
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queryClient, keyHash, refetch])

  return {
    info,
    isLoadingError: active && isLoadingError,
    /** 取得に失敗した（手元の値が残っていても true） */
    isError: active && isError,
    /** info は、直前に確認した表（現在の組み合わせは、開いたあとの取得がまだ成功していない） */
    isPlaceholder,
    retry,
  }
}
