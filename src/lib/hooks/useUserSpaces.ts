'use client'

import { useCallback, useMemo, useRef } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { createClient } from '@/lib/supabase/client'
import { TASKS_PAGE_SIZE } from '@/lib/supabase/queries'
import type { SupabaseClient } from '@supabase/supabase-js'
import { useCurrentUser } from './useCurrentUser'

export interface UserSpace {
  id: string
  name: string
  orgId: string
  orgName: string
  role: 'admin' | 'editor' | 'viewer' | 'client' | 'vendor'
  archivedAt: string | null
  groupId: string | null
  sortOrder: number
}

// 取得中・失敗中に毎レンダー新しい [] を返すと、呼び出し側の useMemo / useEffect の依存が毎回変わるため共有定数にする
const EMPTY_SPACES: UserSpace[] = []

interface UseUserSpacesOptions {
  includeArchived?: boolean
}

/**
 * ユーザーが所属する全スペースを取得するフック
 */
export function useUserSpaces(options?: UseUserSpacesOptions) {
  const { includeArchived = false } = options ?? {}
  const queryClient = useQueryClient()
  const { user, loading: userLoading } = useCurrentUser()

  const supabaseRef = useRef<ReturnType<typeof createClient> | null>(null)
  if (supabaseRef.current == null) supabaseRef.current = createClient()
  const supabase = supabaseRef.current

  const queryKey = useMemo(
    () => ['userSpaces', user?.id, includeArchived] as const,
    [user?.id, includeArchived],
  )

  const { data, isLoading, isPending, isLoadingError, error: queryError } = useQuery<UserSpace[]>({
    queryKey,
    queryFn: async (): Promise<UserSpace[]> => {
      if (!user) return []

      // ユーザーのスペースメンバーシップを取得（PostgREST の上限 1,000 件で切れないよう全ページ読む）。
      // オフセットだと、ページ間で先頭側の所属が消えたとき後ろの行を取りこぼすため、
      // 前ページ末尾の space_id を起点（カーソル）に読む。どこかのページが失敗したら、途中までの結果は返さず全体を失敗にする
      const fetchPage = async (after: string | null) => {
        let query = (supabase as SupabaseClient)
          .from('space_memberships')
          .select(`
            role,
            space_id,
            spaces (
              id,
              name,
              org_id,
              archived_at,
              group_id,
              sort_order,
              organizations (
                id,
                name
              )
            )
          `)
          .eq('user_id', user.id)
          .order('space_id', { ascending: true })
          .limit(TASKS_PAGE_SIZE)
        if (after !== null) query = query.gt('space_id', after)
        const res = await query
        if (res.error) throw res.error
        return (res.data ?? []) as Array<Record<string, unknown>>
      }
      const memberships: Array<Record<string, unknown>> = []
      let cursor: string | null = null
      for (;;) {
        const page = await fetchPage(cursor)
        memberships.push(...page)
        if (page.length < TASKS_PAGE_SIZE) break
        cursor = String(page[page.length - 1].space_id)
      }

      const mapped = memberships.map((m: Record<string, unknown>) => {
        const space = m.spaces as {
          id: string
          name: string
          org_id: string
          archived_at: string | null
          group_id: string | null
          sort_order: number
          organizations?: { name: string } | null
        } | null
        return {
          id: space?.id || '',
          name: space?.name || '',
          orgId: space?.org_id || '',
          orgName: (space?.organizations as { name?: string } | null)?.name || 'Unknown',
          role: m.role as UserSpace['role'],
          archivedAt: space?.archived_at ?? null,
          groupId: space?.group_id ?? null,
          sortOrder: space?.sort_order ?? 0,
        }
      }) as UserSpace[]

      if (!includeArchived) {
        return mapped.filter((s) => s.archivedAt === null)
      }
      return mapped
    },
    enabled: !!user,
    // STRUCTUREティア(設定・接続構成): 実質固定だがwebhook起点の変化を陳腐化させないため
    // Infinityにはせず、mount時のサイレントSWR(背景refetch)は効かせる(freshness tiers)。
    staleTime: 5 * 60_000,
  })

  const refetch = useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey: ['userSpaces'] })
  }, [queryClient])

  return {
    spaces: data ?? EMPTY_SPACES,
    loading: userLoading || isLoading,
    // 「まだ取れていない」「失敗した」を区別したい呼び出し側(useCanEditSpace(s))向け。
    // 既存の loading の意味（画面のスケルトン表示用）はそのまま変えない。
    isPending: userLoading || isPending,
    // react-query の isLoadingError は「一度も取れないまま失敗した」ときだけ true。
    // 前回取れたデータがある状態で裏の取り直しだけ失敗した場合は false のまま
    // （その場合は data に前回分が残るので、呼び出し側は前回の役割を使い続けられる）。
    isLoadingError,
    error: queryError ? (queryError instanceof Error ? queryError.message : 'スペースの取得に失敗しました') : null,
    refetch,
  }
}
