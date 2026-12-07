'use client'

import { useCallback, useMemo, useRef } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/client'
import { crmQueryKeys } from '@/lib/crm/queryKeys'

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
 */
export function useCrmCrossSpaces(orgId: string | null, spaceIds: readonly string[], enabled: boolean) {
  const supabaseRef = useRef<ReturnType<typeof createClient> | null>(null)
  if (supabaseRef.current == null) supabaseRef.current = createClient()
  const supabase = supabaseRef.current as unknown as SupabaseClient

  // キーの並びを安定させる（チェックの返る順が変わっても取り直さない）
  const idsKey = useMemo(() => Array.from(new Set(spaceIds)).sort().join(','), [spaceIds])
  const ids = useMemo(() => (idsKey ? idsKey.split(',') : []), [idsKey])
  const active = !!orgId && enabled && ids.length > 0

  const { data, isLoadingError, refetch } = useQuery<CrossSpaceRow[]>({
    queryKey: crmQueryKeys.crossSpaces(orgId ?? '', ids),
    queryFn: async () => {
      const { data: rows, error } = await supabase.from('spaces').select('id, name, org_id, archived_at').in('id', ids)
      if (error) throw error
      return (rows ?? []) as CrossSpaceRow[]
    },
    enabled: active,
  })

  const info = useMemo(() => {
    if (!active || !data) return null
    const map = new Map<string, CrossSpaceInfo>()
    for (const row of data) map.set(row.id, { name: row.name, ok: row.org_id === orgId && row.archived_at == null })
    return map
  }, [active, data, orgId])

  const retry = useCallback(async () => {
    await refetch()
  }, [refetch])

  return { info, isLoadingError: active && isLoadingError, retry }
}
