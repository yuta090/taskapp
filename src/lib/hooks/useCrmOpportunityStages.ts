'use client'

import { useMemo, useRef } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/client'
import { crmQueryKeys } from '@/lib/crm/queryKeys'
import { sortedStages } from '@/lib/crm/opportunityFields'
import type { CrmOpportunityStage } from '@/types/database'

// 読み込み中に毎レンダー新しい [] を返すと、呼び出し側の useMemo / useEffect の依存が毎回変わるため共有定数にする
const EMPTY_STAGES: CrmOpportunityStage[] = []

export interface UseCrmOpportunityStagesOptions {
  spaceId: string
  /** false の間は取りに行かない（取引先ページで Inspector を開くまで待つ）。既定 true */
  enabled?: boolean
}

export interface UseCrmOpportunityStagesResult {
  /** 無効なものも含む全フェーズ（sort_order 順）。無効になったフェーズの商談の表示・判定に使う */
  stages: CrmOpportunityStage[]
  /** 選べるフェーズ（有効なものだけ・sort_order 順）。フェーズの帯・選択肢に使う */
  activeStages: CrmOpportunityStage[]
  /** 一度も取れていない（キャッシュも無い）間だけ true */
  isPending: boolean
  isLoadingError: boolean
  error: Error | null
}

async function fetchStages(supabase: SupabaseClient, spaceId: string): Promise<CrmOpportunityStage[]> {
  const { data, error } = await supabase
    .from('crm_opportunity_stages')
    .select('*')
    .eq('space_id', spaceId)
    .order('sort_order', { ascending: true })
  if (error) throw error
  return sortedStages((data ?? []) as CrmOpportunityStage[])
}

/**
 * space の商談のフェーズを読む（読むだけ。10 件前後なのでページ分けしない）。
 * フェーズの編集は設定画面（別 PR）。商談の作成・更新のフックも、ここのキャッシュを読んで手元の行を作る。
 */
export function useCrmOpportunityStages({ spaceId, enabled = true }: UseCrmOpportunityStagesOptions): UseCrmOpportunityStagesResult {
  const supabaseRef = useRef<ReturnType<typeof createClient> | null>(null)
  if (supabaseRef.current == null) supabaseRef.current = createClient()
  const supabase = supabaseRef.current as unknown as SupabaseClient

  const { data, isPending, isLoadingError, error } = useQuery<CrmOpportunityStage[]>({
    queryKey: crmQueryKeys.opportunityStages(spaceId),
    queryFn: () => fetchStages(supabase, spaceId),
    enabled: enabled && !!spaceId,
  })

  const stages = useMemo(() => (data ? sortedStages(data) : EMPTY_STAGES), [data])
  const activeStages = useMemo(() => {
    const active = stages.filter((s) => s.is_active)
    return active.length === stages.length ? stages : active
  }, [stages])

  return {
    stages,
    activeStages,
    isPending: !!spaceId && isPending && !data,
    isLoadingError,
    error: error ?? null,
  }
}
