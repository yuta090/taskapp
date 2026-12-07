'use client'

import { useCallback, useMemo, useRef } from 'react'
import { useQueries, useQueryClient } from '@tanstack/react-query'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/client'
import { crmQueryKeys } from '@/lib/crm/queryKeys'
import { isCrmEnabledForOrg } from '@/lib/crm/access'
import { groupCompanies, type CrossCompany, type CrossSpaceAccounts } from '@/lib/crm/crossAccounts'
import type { OpenActivitiesData } from '@/lib/crm/activityCache'
import { useCrmAccessMine } from '@/lib/hooks/useCrmAccess'
import { useUserSpaces } from '@/lib/hooks/useUserSpaces'
import { fetchAccounts } from '@/lib/hooks/useCrmAccounts'
import { fetchOpportunities } from '@/lib/hooks/useCrmOpportunities'
import { fetchOpenActivities } from '@/lib/hooks/useCrmActivities'
import type { CrmAccount, CrmActivity, CrmOpportunity } from '@/types/database'

// 読み込み中に毎レンダー新しい [] を返すと、呼び出し側の useMemo / useEffect の依存が毎回変わるため共有定数にする
const EMPTY_COMPANIES: CrossCompany[] = []
const EMPTY_IDS: string[] = []
const EMPTY_OPPORTUNITIES: CrmOpportunity[] = []
const EMPTY_ACTIVITIES: CrmActivity[] = []

export type CrmCrossStatus =
  /** 許可リストにない組織（何も取りに行かない） */
  | 'disabled'
  | 'loading'
  /** 何も読めなかった（自分のチェック・space の一覧・取引先のどれかの取得に失敗） */
  | 'error'
  /** チェックのある space が 1 つも無い */
  | 'noAccess'
  | 'ready'

interface SpaceAccountsState {
  spaceId: string
  accounts: CrmAccount[] | undefined
  failed: boolean
}

/**
 * プロジェクトをまたいで、顧客（取引先）を会社 1 行にまとめて読む（PR18・読むだけ）。
 * - 対象は「自分にチェックがある space」だけ（useCrmAccessMine）。space 名は useUserSpaces から
 * - space ごとの既存のキャッシュ crmQueryKeys.accounts(spaceId) を同じ queryFn（fetchAccounts）で読む。
 *   横断用の新しいクエリ・RPC は無い。集まるのは、その人の RLS を通った行だけ
 * - 許可リストにない組織では何も取りに行かない
 */
export function useCrmCrossAccounts(orgId: string | null) {
  const queryClient = useQueryClient()
  const enabledForOrg = isCrmEnabledForOrg(orgId)

  const supabaseRef = useRef<ReturnType<typeof createClient> | null>(null)
  if (supabaseRef.current == null) supabaseRef.current = createClient()
  const supabase = supabaseRef.current as unknown as SupabaseClient

  const mine = useCrmAccessMine(orgId, { enabled: enabledForOrg })
  // LeftNav と同じキャッシュ（includeArchived: true）を使う。アーカイブの除外はこちらで行う
  const userSpaces = useUserSpaces({ includeArchived: true })

  // space の一覧が手元に来たら、space ごとの名前と「対象にしてよいか」（この組織・アーカイブしていない）を作る。
  // 読み込み中は null（名前が無いので会社は出さないが、取引先の取得は待たない）。
  // userSpaces.spaces は読み込み中に毎回新しい配列になりうるので、中身が変わったときだけ作り直す
  const spacesKey = userSpaces.isPending
    ? ''
    : JSON.stringify(userSpaces.spaces.map((s) => [s.id, s.name, s.orgId, s.archivedAt]))
  const spaceInfo = useMemo(() => {
    if (!spacesKey) return null
    const map = new Map<string, { name: string; ok: boolean }>()
    for (const s of userSpaces.spaces) map.set(s.id, { name: s.name, ok: s.orgId === orgId && s.archivedAt === null })
    return map
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [spacesKey, orgId])

  // 取りに行く space。自分のチェックの space_id だけで始め（space の一覧を待たない）、
  // 一覧が来たら、アーカイブ済み・別の組織・一覧に無い space を外す
  const targetIds = useMemo(() => {
    if (!enabledForOrg || mine.rows.length === 0) return EMPTY_IDS
    const ids = mine.rows.map((r) => r.space_id)
    return spaceInfo ? ids.filter((id) => spaceInfo.get(id)?.ok) : ids
  }, [enabledForOrg, mine.rows, spaceInfo])

  const states = useQueries({
    queries: targetIds.map((id) => ({
      queryKey: crmQueryKeys.accounts(id),
      queryFn: () => fetchAccounts(supabase, id),
    })),
    combine: (results): SpaceAccountsState[] =>
      results.map((r, i) => ({
        spaceId: targetIds[i],
        accounts: r.data,
        failed: r.data === undefined && r.isError,
      })),
  })

  const companies = useMemo(() => {
    if (!spaceInfo) return EMPTY_COMPANIES
    const loaded: CrossSpaceAccounts[] = []
    for (const state of states) {
      const info = spaceInfo.get(state.spaceId)
      if (state.accounts && info?.ok) loaded.push({ spaceId: state.spaceId, spaceName: info.name, accounts: state.accounts })
    }
    return loaded.length === 0 ? EMPTY_COMPANIES : groupCompanies(loaded)
  }, [states, spaceInfo])

  const loadedCount = states.filter((s) => s.accounts).length
  const failedCount = states.filter((s) => s.failed).length

  let status: CrmCrossStatus
  if (!enabledForOrg) status = 'disabled'
  else if (mine.isLoadingError || userSpaces.isLoadingError) status = 'error'
  else if (mine.isPending || userSpaces.isPending) status = 'loading'
  else if (targetIds.length === 0) status = 'noAccess'
  else if (loadedCount > 0) status = 'ready'
  else if (failedCount > 0) status = 'error'
  else status = 'loading'

  const retry = useCallback(async () => {
    const jobs: Array<Promise<unknown>> = []
    if (orgId && mine.isLoadingError) jobs.push(queryClient.refetchQueries({ queryKey: crmQueryKeys.accessMine(orgId) }))
    if (userSpaces.isLoadingError) jobs.push(userSpaces.refetch())
    for (const s of states) {
      if (s.failed) jobs.push(queryClient.refetchQueries({ queryKey: crmQueryKeys.accounts(s.spaceId) }))
    }
    await Promise.all(jobs)
  }, [queryClient, orgId, mine.isLoadingError, userSpaces, states])

  return {
    status,
    companies,
    /** 一部の space だけ読めなかった（読めた分は出す） */
    hasError: failedCount > 0,
    /** 読んでいる space の数（チェックのある space の数） */
    spaceCount: targetIds.length,
    retry,
  }
}

export interface CompanySpaceDetail {
  opportunities: CrmOpportunity[]
  openActivities: CrmActivity[]
  isPending: boolean
  isError: boolean
}

/**
 * 会社の行を開いたとき、その会社にかかわる space の商談と未完了の ToDo を読む。
 * enabled=false の間は取りに行かない。キーは各 space の既存のキャッシュ（商談・未完了の ToDo の画面と共有）
 */
export function useCrmCompanyDetails(spaceIds: readonly string[], enabled: boolean) {
  const supabaseRef = useRef<ReturnType<typeof createClient> | null>(null)
  if (supabaseRef.current == null) supabaseRef.current = createClient()
  const supabase = supabaseRef.current as unknown as SupabaseClient

  const idsKey = spaceIds.join(',')
  const ids = useMemo(() => (idsKey ? idsKey.split(',') : []), [idsKey])

  const opps = useQueries({
    queries: ids.map((id) => ({
      queryKey: crmQueryKeys.opportunities(id),
      queryFn: () => fetchOpportunities(supabase, id),
      enabled,
    })),
    combine: (results) => results.map((r) => ({ data: r.data as CrmOpportunity[] | undefined, isError: r.isError })),
  })
  const acts = useQueries({
    queries: ids.map((id) => ({
      queryKey: crmQueryKeys.openActivities(id),
      queryFn: () => fetchOpenActivities(supabase, id),
      enabled,
    })),
    combine: (results) => results.map((r) => ({ data: r.data as OpenActivitiesData | undefined, isError: r.isError })),
  })

  return useMemo(() => {
    const map = new Map<string, CompanySpaceDetail>()
    ids.forEach((id, i) => {
      const o = opps[i]
      const a = acts[i]
      map.set(id, {
        opportunities: o?.data ?? EMPTY_OPPORTUNITIES,
        openActivities: a?.data?.rows ?? EMPTY_ACTIVITIES,
        isPending: enabled && (!o?.data || !a?.data) && !o?.isError && !a?.isError,
        isError: !!(o?.isError || a?.isError),
      })
    })
    return map
  }, [ids, opps, acts, enabled])
}
