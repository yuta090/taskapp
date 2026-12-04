'use client'

import { useMemo, useRef } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/client'
import { crmQueryKeys } from '@/lib/crm/queryKeys'
import { closedStatusOf, defaultTodoStatusOf, sortedStatuses } from '@/lib/crm/activityFields'
import type { CrmTaskStatus } from '@/types/database'

// 読み込み中に毎レンダー新しい [] を返すと、呼び出し側の useMemo / useEffect の依存が毎回変わるため共有定数にする
const EMPTY_STATUSES: CrmTaskStatus[] = []

export interface UseCrmTaskStatusesOptions {
  spaceId: string
  /** false の間は取りに行かない。既定 true */
  enabled?: boolean
}

export interface UseCrmTaskStatusesResult {
  /** 全状況（sort_order 順） */
  statuses: CrmTaskStatus[]
  /** 状況を渡さない ToDo の既定（is_default）。読めていなければ null */
  defaultStatus: CrmTaskStatus | null
  /** ワンクリックで完了にするときの状況（先頭の is_closed）。読めていなければ null */
  closedStatus: CrmTaskStatus | null
  /** api_name → 表示名 */
  statusLabels: Map<string, string>
  /** 一度も取れていない（キャッシュも無い）間だけ true */
  isPending: boolean
  isLoadingError: boolean
  error: Error | null
}

async function fetchStatuses(supabase: SupabaseClient, spaceId: string): Promise<CrmTaskStatus[]> {
  const { data, error } = await supabase
    .from('crm_task_statuses')
    .select('*')
    .eq('space_id', spaceId)
    .order('sort_order', { ascending: true })
  if (error) throw error
  return sortedStatuses((data ?? []) as CrmTaskStatus[])
}

/**
 * space の ToDo の状況を読む（読むだけ。5 件前後なのでページ分けしない）。
 * 状況の編集は設定画面（別 PR）。ToDo の作成・更新のフックも、ここのキャッシュを読んで手元の行を作る。
 */
export function useCrmTaskStatuses({ spaceId, enabled = true }: UseCrmTaskStatusesOptions): UseCrmTaskStatusesResult {
  const supabaseRef = useRef<ReturnType<typeof createClient> | null>(null)
  if (supabaseRef.current == null) supabaseRef.current = createClient()
  const supabase = supabaseRef.current as unknown as SupabaseClient

  const { data, isPending, isLoadingError, error } = useQuery<CrmTaskStatus[]>({
    queryKey: crmQueryKeys.taskStatuses(spaceId),
    queryFn: () => fetchStatuses(supabase, spaceId),
    enabled: enabled && !!spaceId,
  })

  const statuses = useMemo(() => (data ? sortedStatuses(data) : EMPTY_STATUSES), [data])
  const defaultStatus = useMemo(() => defaultTodoStatusOf(statuses), [statuses])
  const closedStatus = useMemo(() => closedStatusOf(statuses), [statuses])
  const statusLabels = useMemo(() => new Map(statuses.map((s) => [s.api_name, s.label])), [statuses])

  return {
    statuses,
    defaultStatus,
    closedStatus,
    statusLabels,
    isPending: !!spaceId && isPending && !data,
    isLoadingError,
    error: error ?? null,
  }
}
