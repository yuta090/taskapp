'use client'

import { useCallback, useMemo, useRef } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/client'
import { crmQueryKeys } from '@/lib/crm/queryKeys'
import type { SavedViewFilters, SavedViewSobject } from '@/lib/crm/savedViews'
import type { CrmSavedView } from '@/types/database'

// 読み込み中に毎レンダー新しい [] を返すと、呼び出し側の useMemo の依存が毎回変わるため共有定数にする
const EMPTY_VIEWS: CrmSavedView[] = []

export interface UseCrmSavedViewsOptions {
  spaceId: string
  orgId: string
  /** 本人の id。分からない間（null）は読まない */
  meId: string | null
  sobject: SavedViewSobject
  /** false の間は取りに行かない。既定 true */
  enabled?: boolean
}

export interface UseCrmSavedViewsResult {
  /** その種類の自分の見方（名前順） */
  views: CrmSavedView[]
  /** まだ一度も読めていない間 true（その間は保存させない） */
  isLoading: boolean
  /** 作る。DB が決める id が要るので、返ってきてから一覧に足し、読み直す（失敗は例外） */
  createView: (name: string, filters: SavedViewFilters) => Promise<CrmSavedView>
  /** 今の条件で上書きする。先に画面へ反映する。同じ行への書き込みは 1 本ずつ送り、全部終わったら DB が受けた値にそろえる（失敗は例外） */
  updateViewFilters: (id: string, filters: SavedViewFilters) => Promise<void>
  /** 消す。先に画面から消す。同じ行の上書きのあとに送り、失敗したら DB が受けた値で戻す（失敗は例外） */
  deleteView: (id: string) => Promise<void>
}

async function fetchViews(supabase: SupabaseClient, spaceId: string, userId: string): Promise<CrmSavedView[]> {
  // RLS でも自分の行しか見えないが、条件にも入れて索引（space_id, user_id, ...）を使う
  const { data, error } = await supabase
    .from('crm_saved_views')
    .select('*')
    .eq('space_id', spaceId)
    .eq('user_id', userId)
  if (error) throw error
  return (data ?? []) as CrmSavedView[]
}

const byName = (a: CrmSavedView, b: CrmSavedView) => a.name.localeCompare(b.name, 'ja')

/** 1 行への書き込みの途中の状態。最後の 1 本が終わったら、画面をこの行（DB が受けた値）にそろえる */
interface RowWrites {
  pending: number
  /** DB が最後に受けた行（書き込みを始めた時点の行から始まる） */
  confirmed: CrmSavedView
  deleted: boolean
  /** 前の書き込みが終わってから次を送るための鎖 */
  chain: Promise<unknown>
}

/**
 * 一覧の保存する見方（自分の分だけ）。space の全種類を 1 回で読み、種類で絞って返す。
 * 読めるのも書けるのも、その space の CRM を読める人の自分の行だけ（DB の RLS が確かめる）。
 */
export function useCrmSavedViews({ spaceId, orgId, meId, sobject, enabled = true }: UseCrmSavedViewsOptions): UseCrmSavedViewsResult {
  const queryClient = useQueryClient()

  const supabaseRef = useRef<ReturnType<typeof createClient> | null>(null)
  if (supabaseRef.current == null) supabaseRef.current = createClient()
  const supabase = supabaseRef.current as unknown as SupabaseClient

  const userId = meId ?? ''
  const queryKey = useMemo(() => crmQueryKeys.savedViews(spaceId, userId), [spaceId, userId])

  const { data, isPending } = useQuery<CrmSavedView[]>({
    queryKey,
    queryFn: () => fetchViews(supabase, spaceId, userId),
    enabled: enabled && !!spaceId && !!meId,
  })

  const all = meId ? (data ?? EMPTY_VIEWS) : EMPTY_VIEWS
  const views = useMemo(() => all.filter((v) => v.sobject === sobject).sort(byName), [all, sobject])
  const isLoading = !!meId && isPending

  const patchList = useCallback(
    (updater: (rows: CrmSavedView[]) => CrmSavedView[]) => {
      queryClient.setQueryData<CrmSavedView[]>(queryKey, (old) => updater(old ?? EMPTY_VIEWS))
    },
    [queryClient, queryKey]
  )

  const createView = useCallback(
    async (name: string, filters: SavedViewFilters): Promise<CrmSavedView> => {
      const { data: row, error } = await supabase
        .from('crm_saved_views')
        .insert({ space_id: spaceId, org_id: orgId, sobject, name, filters })
        .select('*')
        .single()
      if (error) throw error
      const created = row as CrmSavedView
      // 読めている一覧にはすぐ足す。そのうえで読み直す（読み込みの途中だったときは、その読み込みが作る前の一覧を
      // 返しうるので止めてから読み直す。まだ一度も読めていない間の読み込みは、止めないと読み直しに相乗りされる）
      if (queryClient.getQueryData(queryKey)) {
        patchList((rows) => (rows.some((r) => r.id === created.id) ? rows : [...rows, created]))
      }
      await queryClient.cancelQueries({ queryKey })
      void queryClient.invalidateQueries({ queryKey })
      return created
    },
    [orgId, patchList, queryClient, queryKey, sobject, spaceId, supabase]
  )

  // 行ごとの書き込みの途中の状態（上書き・消すを 1 本ずつ送り、終わった順に DB が受けた値を覚える）
  const writesRef = useRef(new Map<string, RowWrites>())

  const runWrite = useCallback(
    async (id: string, optimistic: (rows: CrmSavedView[]) => CrmSavedView[], send: (w: RowWrites) => Promise<void>) => {
      await queryClient.cancelQueries({ queryKey })
      const writes = writesRef.current
      let w = writes.get(id)
      if (!w) {
        const row = queryClient.getQueryData<CrmSavedView[]>(queryKey)?.find((r) => r.id === id)
        if (!row) return
        w = { pending: 0, confirmed: row, deleted: false, chain: Promise.resolve() }
        writes.set(id, w)
      }
      const state = w
      state.pending += 1
      patchList(optimistic)
      const run = state.chain.then(() => send(state))
      state.chain = run.catch(() => undefined)
      try {
        await run
      } finally {
        state.pending -= 1
        if (state.pending === 0) {
          writes.delete(id)
          // 画面を DB が受けた値にそろえる（消えたなら消したまま・消すのが失敗したなら戻す）
          const confirmed = state.confirmed
          patchList((rows) => {
            if (state.deleted) return rows.filter((r) => r.id !== id)
            return rows.some((r) => r.id === id) ? rows.map((r) => (r.id === id ? confirmed : r)) : [...rows, confirmed]
          })
        }
      }
    },
    [patchList, queryClient, queryKey]
  )

  const updateViewFilters = useCallback(
    (id: string, filters: SavedViewFilters): Promise<void> =>
      runWrite(
        id,
        (rows) => rows.map((r) => (r.id === id ? { ...r, filters } : r)),
        async (state) => {
          const { data: row, error } = await supabase
            .from('crm_saved_views')
            .update({ filters })
            .eq('id', id)
            .select('*')
            .single()
          if (error) throw error
          state.confirmed = (row as CrmSavedView | null) ?? { ...state.confirmed, filters }
        }
      ),
    [runWrite, supabase]
  )

  const deleteView = useCallback(
    (id: string): Promise<void> =>
      runWrite(
        id,
        (rows) => rows.filter((r) => r.id !== id),
        async (state) => {
          const { error } = await supabase.from('crm_saved_views').delete().eq('id', id)
          if (error) throw error
          state.deleted = true
        }
      ),
    [runWrite, supabase]
  )

  return useMemo(
    () => ({ views, isLoading, createView, updateViewFilters, deleteView }),
    [views, isLoading, createView, updateViewFilters, deleteView]
  )
}
