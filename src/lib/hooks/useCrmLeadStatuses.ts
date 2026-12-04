'use client'

import { useMemo, useRef } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/client'
import { crmQueryKeys } from '@/lib/crm/queryKeys'
import { convertedLeadStatusOf, defaultLeadStatusOf, sortedLeadStatuses } from '@/lib/crm/leadFields'
import type { CrmLeadStatus } from '@/types/database'

// 読み込み中に毎レンダー新しい [] を返すと、呼び出し側の useMemo / useEffect の依存が毎回変わるため共有定数にする
const EMPTY_STATUSES: CrmLeadStatus[] = []

export interface UseCrmLeadStatusesOptions {
  spaceId: string
  /** false の間は取りに行かない。既定 true */
  enabled?: boolean
}

export interface UseCrmLeadStatusesResult {
  /** 全状況（sort_order 順） */
  statuses: CrmLeadStatus[]
  /** 新規のリードの既定の状況（is_default）。読めていなければ null */
  defaultStatus: CrmLeadStatus | null
  /** 取引開始済みの状況（is_converted）。読めていなければ null */
  convertedStatus: CrmLeadStatus | null
  /** api_name → 表示名 */
  statusLabels: Map<string, string>
  /** 一度も取れていない（キャッシュも無い）間だけ true */
  isPending: boolean
  isLoadingError: boolean
  error: Error | null
}

async function fetchStatuses(supabase: SupabaseClient, spaceId: string): Promise<CrmLeadStatus[]> {
  const { data, error } = await supabase
    .from('crm_lead_statuses')
    .select('*')
    .eq('space_id', spaceId)
    .order('sort_order', { ascending: true })
  if (error) throw error
  return sortedLeadStatuses((data ?? []) as CrmLeadStatus[])
}

/**
 * space のリード状況を読む（読むだけ。4 件前後なのでページ分けしない）。
 * 状況の編集は設定画面（別 PR）。リードの作成のフックも、ここのキャッシュを読んで手元の行を作る。
 */
export function useCrmLeadStatuses({ spaceId, enabled = true }: UseCrmLeadStatusesOptions): UseCrmLeadStatusesResult {
  const supabaseRef = useRef<ReturnType<typeof createClient> | null>(null)
  if (supabaseRef.current == null) supabaseRef.current = createClient()
  const supabase = supabaseRef.current as unknown as SupabaseClient

  const { data, isPending, isLoadingError, error } = useQuery<CrmLeadStatus[]>({
    queryKey: crmQueryKeys.leadStatuses(spaceId),
    queryFn: () => fetchStatuses(supabase, spaceId),
    enabled: enabled && !!spaceId,
  })

  const statuses = useMemo(() => (data ? sortedLeadStatuses(data) : EMPTY_STATUSES), [data])
  const defaultStatus = useMemo(() => defaultLeadStatusOf(statuses), [statuses])
  const convertedStatus = useMemo(() => convertedLeadStatusOf(statuses), [statuses])
  const statusLabels = useMemo(() => new Map(statuses.map((s) => [s.api_name, s.label])), [statuses])

  return {
    statuses,
    defaultStatus,
    convertedStatus,
    statusLabels,
    isPending: !!spaceId && isPending && !data,
    isLoadingError,
    error: error ?? null,
  }
}
