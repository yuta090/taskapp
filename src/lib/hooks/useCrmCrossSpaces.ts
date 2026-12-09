'use client'

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { hashKey, useQuery, useQueryClient } from '@tanstack/react-query'
import type { QueryKey } from '@tanstack/react-query'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/client'
import { crmQueryKeys } from '@/lib/crm/queryKeys'
import { refetchAfter } from '@/lib/crm/fetchTracker'
import { useSettledFetch } from '@/lib/hooks/useFetchEpoch'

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

/** 確認済みの表（どの query のものか）と、いまも対象に残っている space */
interface Kept {
  orgId: string | null
  queryKey: QueryKey
  hash: string
  retained: string[]
}

const sameIds = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((id, i) => id === b[i])

/**
 * 横断の顧客一覧の対象にする space の名前と、対象にしてよいか（この組織・アーカイブしていない）。
 * チェックのある space の id 群を 1 本の select で読む。space_memberships（所属）は経由しない:
 * 所属していない社内メンバーも、チェックがあれば取引先を読めて、組織の space の行は読める（spaces の RLS）ため。
 * enabled=false の間は取りに行かず、info は null。
 * epoch（横断の顧客一覧）: 基準時刻。epoch 以後に始まった取得が成功するまでは、手元の値（LeftNav が先に取ったもの・
 * 復元したもの・前に同じ組み合わせで取ったもの）を info にしない。epoch を進める側（開いた・フォーカス復帰・読み直し・
 * 組み合わせが変わった）が決める。進めたとき、epoch より前に始まった進行中の取得は取り消して取り直し、後に始まったものには相乗りする。
 * 確認が済むまでは、直前に確認した表のうち、いまも対象に残っている space の行だけを使う（isPlaceholder。
 * 新しく入った space は、確認が済むまで info に無い）。確認した表が無ければ info は null。
 * isError は、最新の epoch 以後の取得が失敗したときだけ true（古い取得の失敗は引きずらない）。LeftNav は epoch なし（既定のまま）。
 */
export function useCrmCrossSpaces(
  orgId: string | null,
  spaceIds: readonly string[],
  enabled: boolean,
  { epoch, refetchToken = 0 }: { epoch?: number; refetchToken?: number } = {}
) {
  const supabaseRef = useRef<ReturnType<typeof createClient> | null>(null)
  if (supabaseRef.current == null) supabaseRef.current = createClient()
  const supabase = supabaseRef.current as unknown as SupabaseClient

  // キーの並びを安定させる（チェックの返る順が変わっても取り直さない）
  const idsKey = useMemo(() => Array.from(new Set(spaceIds)).sort().join(','), [spaceIds])
  const ids = useMemo(() => (idsKey ? idsKey.split(',') : []), [idsKey])
  const active = !!orgId && enabled && ids.length > 0
  const withEpoch = epoch !== undefined

  const queryClient = useQueryClient()
  const queryKey = crmQueryKeys.crossSpaces(orgId ?? '', ids)
  const keyHash = hashKey(queryKey)
  const { data, isLoadingError, isError, fetchStatus, refetch } = useQuery<CrossSpaceRow[]>({
    queryKey,
    queryFn: async () => {
      const { data: rows, error } = await supabase.from('spaces').select('id, name, org_id, archived_at').in('id', ids)
      if (error) throw error
      return (rows ?? []) as CrossSpaceRow[]
    },
    enabled: active,
    // epoch があるときの取得は、下の effect が epoch 以後に始まるように起こす（自動の再取得で古い取得に相乗りしない）
    ...(withEpoch ? { refetchOnMount: false as const, refetchOnWindowFocus: false as const, refetchOnReconnect: false as const } : {}),
  })

  // epoch が進んだ・組み合わせが変わったとき、epoch 以後に始まった取得にする
  useEffect(() => {
    if (!withEpoch || !active) return
    void refetchAfter(queryClient, queryKey, epoch, (options) => refetch(options))
    // queryKey は keyHash から決まる
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [withEpoch, active, keyHash, epoch, refetchToken, queryClient, refetch])

  // epoch 以後に始まった最新の取得の結果（これだけで、確認とエラーを決める）
  const settled = useSettledFetch(queryClient, queryKey)
  const fresh = withEpoch && active && settled && settled.start > epoch ? settled : undefined
  // 取得が終わった直後の描画で、useQuery の値より先に取得の終了が届くことがある。手元の値は QueryCache から直接読む
  const live = withEpoch ? (queryClient.getQueryData<CrossSpaceRow[]>(queryKey) ?? data) : data
  const confirmed = !!fresh && fresh.ok && live !== undefined

  // 確認済みの表。確認が済んだ表は、いまも対象に残っている space だけを保つ（外れた space は、再び入っても確認が済むまで出さない）
  const [kept, setKept] = useState<Kept | null>(null)
  if (withEpoch) {
    let next: Kept | null = kept
    if (!active || (kept && kept.orgId !== orgId)) next = null
    else if (confirmed) {
      if (!(kept && kept.hash === keyHash && sameIds(kept.retained, ids))) next = { orgId, queryKey, hash: keyHash, retained: ids }
    } else if (kept && kept.retained.some((id) => !ids.includes(id))) {
      const retained = kept.retained.filter((id) => ids.includes(id))
      next = retained.length > 0 ? { ...kept, retained } : null
    }
    if (next !== kept) setKept(next)
  }
  // 保っている表の中身は、その query の手元の値（アーカイブ・復元で書き換えた値）を読む
  // その query が現在の組み合わせのものでなくても、書き換わったら再描画する（購読する）
  const keptHash = withEpoch && kept ? kept.hash : null
  const keptKey = withEpoch && kept ? kept.queryKey : null
  const subscribeKept = useCallback(
    (onChange: () => void) =>
      queryClient.getQueryCache().subscribe((event) => {
        if (keptHash !== null && event.query.queryHash === keptHash) onChange()
      }),
    [queryClient, keptHash]
  )
  const keptData = useSyncExternalStore(
    subscribeKept,
    () => (keptKey ? queryClient.getQueryData<CrossSpaceRow[]>(keptKey) : undefined),
    () => undefined
  )
  const keptRetained = kept?.retained
  const keptRows = useMemo(() => (keptData && keptRetained ? keptData.filter((r) => keptRetained.includes(r.id)) : undefined), [keptData, keptRetained])
  const shown = withEpoch ? (confirmed ? live : keptRows) : data
  const isPlaceholder = withEpoch && active && !confirmed && shown !== undefined

  const info = useMemo(() => {
    if (!active || !shown) return null
    const map = new Map<string, CrossSpaceInfo>()
    for (const row of shown) map.set(row.id, { name: row.name, ok: row.org_id === orgId && row.archived_at == null })
    return map
  }, [active, shown, orgId])

  // 取得の最中・保留中は、前の失敗を引きずらない（失敗は、止まっていて今の epoch の取得が失敗のときだけ）
  const idle = fetchStatus === 'idle'
  return {
    info,
    isLoadingError: active && (withEpoch ? idle && !!fresh && !fresh.ok : isLoadingError),
    /** 止まっていて、最新の epoch 以後の取得が失敗した（epoch なしでは、取得の失敗。手元の値が残っていても true） */
    isError: active && (withEpoch ? idle && !!fresh && !fresh.ok : isError),
    /** 取得が保留中（オフラインなど。再接続を待っている） */
    isPaused: active && fetchStatus === 'paused',
    /** info は、直前に確認した表（現在の組み合わせは、epoch 以後に始まった取得がまだ成功していない） */
    isPlaceholder,
  }
}
