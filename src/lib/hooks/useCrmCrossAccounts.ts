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
import { useCrmCrossSpaces } from '@/lib/hooks/useCrmCrossSpaces'
import { fetchAccounts, CRM_ACCOUNTS_MAX_ROWS } from '@/lib/hooks/useCrmAccounts'
import { fetchOpportunities, CRM_OPPORTUNITIES_MAX_ROWS } from '@/lib/hooks/useCrmOpportunities'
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
  /** 何も読めなかった（自分のチェック・space の名前・取引先のどれかの取得に失敗。取引先は全対象の結果が出たあとで決める） */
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
 * - 対象は「自分にチェックがある space」だけ（useCrmAccessMine）。この画面を開いてから自分のチェックの取得が
 *   1 回成功するまでは、復元したキャッシュ（別の端末で取り消されたチェック・その space の取引先）を出さず loading にする
 * - space の名前・アーカイブ状態は、チェックの space_id 群を 1 本の select で読む（所属していない社内メンバーも読める）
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

  // 開くたびに取り直す（refreshOnOpen）。取れるまでは、手元（IndexedDB から復元）のチェックを信じない
  const mine = useCrmAccessMine(orgId, { enabled: enabledForOrg, refreshOnOpen: true })
  const mineVerified = enabledForOrg && mine.isFetchedAfterMount && !mine.isError && !mine.isPending
  const mineFailed = enabledForOrg && mine.isFetchedAfterMount && mine.isError

  // チェックのある space（取れた直後の分だけ。復元しただけの値は使わない）
  const mineIds = useMemo(
    () => (mineVerified && mine.rows.length > 0 ? mine.rows.map((r) => r.space_id) : EMPTY_IDS),
    [mineVerified, mine.rows]
  )

  // space の名前と「対象にしてよいか」（この組織・アーカイブしていない）。読み込み中は info が null
  // （名前が無いので会社は出さないが、取引先の取得は待たない）
  const spaces = useCrmCrossSpaces(orgId, mineIds, mineIds.length > 0)
  const spaceInfo = spaces.info

  // 取りに行く space。自分のチェックの space_id だけで始め（space の名前を待たない）、
  // 名前が来たら、アーカイブ済み・別の組織・一覧に無い space を外す
  const targetIds = useMemo(
    () => (spaceInfo ? mineIds.filter((id) => spaceInfo.get(id)?.ok) : mineIds),
    [mineIds, spaceInfo]
  )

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
  // 結果がまだ出ていない space（全体のエラー・空の表示は、これが 0 になってから決める）
  const pendingCount = states.length - loadedCount - failedCount
  // 取引先の取得が上限（5,000 件）に達した space がある（続きがありうる）
  const truncated = states.some((s) => s.accounts && s.accounts.length >= CRM_ACCOUNTS_MAX_ROWS)

  let status: CrmCrossStatus
  if (!enabledForOrg) status = 'disabled'
  else if (mineFailed || mine.isLoadingError || spaces.isLoadingError) status = 'error'
  else if (!mineVerified) status = 'loading'
  else if (mineIds.length === 0 || targetIds.length === 0) status = 'noAccess'
  else if (!spaceInfo) status = 'loading'
  else if (loadedCount > 0 && (companies.length > 0 || pendingCount === 0)) status = 'ready'
  else if (pendingCount > 0) status = 'loading'
  else status = 'error'

  const retry = useCallback(async () => {
    const jobs: Array<Promise<unknown>> = []
    if (orgId && (mine.isError || mine.isLoadingError)) jobs.push(queryClient.refetchQueries({ queryKey: crmQueryKeys.accessMine(orgId) }))
    if (spaces.isLoadingError) jobs.push(spaces.retry())
    for (const s of states) {
      if (s.failed) jobs.push(queryClient.refetchQueries({ queryKey: crmQueryKeys.accounts(s.spaceId) }))
    }
    await Promise.all(jobs)
  }, [queryClient, orgId, mine.isError, mine.isLoadingError, spaces, states])

  return {
    status,
    companies,
    /** 一部の space だけ読めなかった（読めた分は出す） */
    hasError: failedCount > 0,
    /** 読めた分を出している間、ほかの space がまだ取得中 */
    isLoadingMore: status === 'ready' && pendingCount > 0,
    /** 一部の space で取引先が上限（5,000 件）に達した。会社の数は全件ではない */
    truncated,
    /** 読んでいる space の数（チェックのある space の数） */
    spaceCount: targetIds.length,
    retry,
  }
}

export interface CompanySpaceDetail {
  opportunities: CrmOpportunity[]
  openActivities: CrmActivity[]
  /** 商談が上限（10,000 件）に達した。見つからなくても「ない」とは言えない */
  opportunitiesTruncated: boolean
  /** 未完了の ToDo が上限（10,000 件）に達した。見つからなくても「ない」とは言えない */
  openActivitiesTruncated: boolean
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
        opportunitiesTruncated: (o?.data?.length ?? 0) >= CRM_OPPORTUNITIES_MAX_ROWS,
        openActivitiesTruncated: a?.data?.truncated ?? false,
        isPending: enabled && (!o?.data || !a?.data) && !o?.isError && !a?.isError,
        isError: !!(o?.isError || a?.isError),
      })
    })
    return map
  }, [ids, opps, acts, enabled])
}
