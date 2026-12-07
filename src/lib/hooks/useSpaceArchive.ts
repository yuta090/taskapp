'use client'

import { useCallback, useMemo, useRef } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { createClient } from '@/lib/supabase/client'
import type { SupabaseClient } from '@supabase/supabase-js'
import { useCurrentUser } from './useCurrentUser'
import { useSpaceRow, spaceQueryKey } from './useSpaceRow'
import { crmQueryKeys } from '@/lib/crm/queryKeys'

/**
 * スペースのアーカイブ状態を管理するフック。
 * 状態そのものは useSpaceRow（プロジェクト1行）から読む。
 */
export function useSpaceArchive(spaceId: string) {
  const queryClient = useQueryClient()
  const { user } = useCurrentUser()
  const { space } = useSpaceRow(spaceId)

  const supabaseRef = useRef<ReturnType<typeof createClient> | null>(null)
  if (supabaseRef.current == null) supabaseRef.current = createClient()
  const supabase = supabaseRef.current

  const invalidate = useCallback(async (archivedAt: string | null) => {
    // 横断の顧客一覧・LeftNav の「顧客（横断）」が数える space の名前の表は、取り直しを待たず、その場で書き換える
    // （取り直しが遅い・失敗しても、アーカイブした space が一覧に残らないように）。そのうえで古い印も付ける
    queryClient.setQueriesData<Array<{ id: string; archived_at: string | null }>>(
      { queryKey: crmQueryKeys.crossSpacesAll },
      (rows) => rows?.map((row) => (row.id === spaceId ? { ...row, archived_at: archivedAt } : row))
    )
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: spaceQueryKey(spaceId) }),
      queryClient.invalidateQueries({ queryKey: ['userSpaces'] }),
      queryClient.invalidateQueries({ queryKey: crmQueryKeys.crossSpacesAll }),
    ])
  }, [queryClient, spaceId])

  const archive = useCallback(async () => {
    if (!user) throw new Error('ログインが必要です')
    const archivedAt = new Date().toISOString()
    const { error } = await (supabase as SupabaseClient)
      .from('spaces')
      .update({ archived_at: archivedAt, archived_by: user.id })
      .eq('id', spaceId)
    if (error) throw error
    await invalidate(archivedAt)
  }, [supabase, spaceId, user, invalidate])

  const unarchive = useCallback(async () => {
    const { error } = await (supabase as SupabaseClient)
      .from('spaces')
      .update({ archived_at: null, archived_by: null })
      .eq('id', spaceId)
    if (error) throw error
    await invalidate(null)
  }, [supabase, spaceId, invalidate])

  return useMemo(() => ({
    isArchived: space?.archived_at !== null && space?.archived_at !== undefined,
    archivedAt: space?.archived_at ?? null,
    archive,
    unarchive,
  }), [space, archive, unarchive])
}
