'use client'

import { useCallback, useMemo, useRef } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/client'
import { crmQueryKeys } from '@/lib/crm/queryKeys'
import { isSameViewFilters, type SavedViewFilters, type SavedViewSobject } from '@/lib/crm/savedViews'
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
  /** 作る。DB が決める id が要るので、返ってきてから一覧に足す（失敗は例外） */
  createView: (name: string, filters: SavedViewFilters) => Promise<CrmSavedView>
  /** 今の条件で上書きする。先に画面へ反映し、失敗したら戻して例外 */
  updateViewFilters: (id: string, filters: SavedViewFilters) => Promise<void>
  /** 消す。先に画面から消し、失敗したら戻して例外 */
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

  const { data } = useQuery<CrmSavedView[]>({
    queryKey,
    queryFn: () => fetchViews(supabase, spaceId, userId),
    enabled: enabled && !!spaceId && !!meId,
  })

  const all = meId ? (data ?? EMPTY_VIEWS) : EMPTY_VIEWS
  const views = useMemo(() => all.filter((v) => v.sobject === sobject).sort(byName), [all, sobject])

  const patchList = useCallback(
    (updater: (rows: CrmSavedView[]) => CrmSavedView[]) => {
      queryClient.setQueryData<CrmSavedView[]>(queryKey, (old) => updater(old ?? EMPTY_VIEWS))
    },
    [queryClient, queryKey]
  )

  const createView = useCallback(
    async (name: string, filters: SavedViewFilters): Promise<CrmSavedView> => {
      await queryClient.cancelQueries({ queryKey })
      const { data: row, error } = await supabase
        .from('crm_saved_views')
        .insert({ space_id: spaceId, org_id: orgId, sobject, name, filters })
        .select('*')
        .single()
      if (error) throw error
      const created = row as CrmSavedView
      patchList((rows) => (rows.some((r) => r.id === created.id) ? rows : [...rows, created]))
      return created
    },
    [orgId, patchList, queryClient, queryKey, sobject, spaceId, supabase]
  )

  const updateViewFilters = useCallback(
    async (id: string, filters: SavedViewFilters): Promise<void> => {
      await queryClient.cancelQueries({ queryKey })
      const before = queryClient.getQueryData<CrmSavedView[]>(queryKey)?.find((r) => r.id === id)
      if (!before) return
      patchList((rows) => rows.map((r) => (r.id === id ? { ...r, filters } : r)))

      const { data: row, error } = await supabase
        .from('crm_saved_views')
        .update({ filters })
        .eq('id', id)
        .select('*')
        .single()
      if (error) {
        // 通信中にほかの上書きが来ていたら、そちらを消さない（react-query が行を複製するので中身で比べる）
        patchList((rows) => rows.map((r) => (r.id === id && isSameViewFilters(r.filters, filters) ? { ...r, filters: before.filters } : r)))
        throw error
      }
      const saved = row as CrmSavedView | null
      if (saved) patchList((rows) => rows.map((r) => (r.id === id && isSameViewFilters(r.filters, filters) ? { ...r, updated_at: saved.updated_at } : r)))
    },
    [patchList, queryClient, queryKey, supabase]
  )

  const deleteView = useCallback(
    async (id: string): Promise<void> => {
      await queryClient.cancelQueries({ queryKey })
      const before = queryClient.getQueryData<CrmSavedView[]>(queryKey)?.find((r) => r.id === id)
      if (!before) return
      patchList((rows) => rows.filter((r) => r.id !== id))

      const { error } = await supabase.from('crm_saved_views').delete().eq('id', id)
      if (error) {
        patchList((rows) => (rows.some((r) => r.id === id) ? rows : [...rows, before]))
        throw error
      }
    },
    [patchList, queryClient, queryKey, supabase]
  )

  return useMemo(
    () => ({ views, createView, updateViewFilters, deleteView }),
    [views, createView, updateViewFilters, deleteView]
  )
}
