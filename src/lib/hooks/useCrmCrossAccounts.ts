'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { focusManager, hashKey, useIsRestoring, useQueries, useQueryClient } from '@tanstack/react-query'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/client'
import { crmQueryKeys } from '@/lib/crm/queryKeys'
import { isCrmEnabledForOrg } from '@/lib/crm/access'
import { groupCompanies, type CrossCompany, type CrossSpaceAccounts } from '@/lib/crm/crossAccounts'
import type { OpenActivitiesData } from '@/lib/crm/activityCache'
import { useCrmAccessMine, type CrmMyAccessRow } from '@/lib/hooks/useCrmAccess'
import { useCrmCrossSpaces } from '@/lib/hooks/useCrmCrossSpaces'
import { getFetchTracker, refetchAfter } from '@/lib/crm/fetchTracker'
import { useFetchStamp } from '@/lib/hooks/useFetchStamp'
import { fetchAccounts, CRM_ACCOUNTS_MAX_ROWS } from '@/lib/hooks/useCrmAccounts'
import { isListTruncated, shareTruncatedMark } from '@/lib/crm/fetchTruncated'
import { fetchOpportunities, CRM_OPPORTUNITIES_MAX_ROWS } from '@/lib/hooks/useCrmOpportunities'
import { fetchOpenActivities } from '@/lib/hooks/useCrmActivities'
import type { CrmAccount, CrmActivity, CrmOpportunity } from '@/types/database'

// 読み込み中に毎レンダー新しい [] を返すと、呼び出し側の useMemo / useEffect の依存が毎回変わるため共有定数にする
const EMPTY_COMPANIES: CrossCompany[] = []
const EMPTY_IDS: string[] = []
const EMPTY_MINE_ROWS: readonly CrmMyAccessRow[] = []
const EMPTY_OPPORTUNITIES: CrmOpportunity[] = []
const EMPTY_ACTIVITIES: CrmActivity[] = []
/** 開いたあとの取り直しが別の取得に取って代わられたときの、取り直しの上限 */
const MAX_VERIFY_TRIES = 3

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
  /** 手元にある取引先（キャッシュ。空配列のこともある） */
  accounts: CrmAccount[] | undefined
  /**
   * 手元の取引先を出してよい。空でない配列は、取り直し中でも出す。
   * 空配列は、取り直しが終わるまで「空」と確定しない（キャッシュの空を、取得済みの空と区別する）
   */
  loaded: boolean
  /** 取得に失敗した（取り直し中は含めない）。手元の値があっても true */
  failed: boolean
  /**
   * 取引先の取得が上限（5,000 件）に達した（続きがありうる）。combine の中で、query の元の配列から読んだ真偽値。
   * combine の結果は前回と構造共有され、配列は前回のものに差し替わることがある（印は query の配列に付いている）
   */
  truncated: boolean
}

/**
 * プロジェクトをまたいで、顧客（取引先）を会社 1 行にまとめて読む（PR18・読むだけ）。
 * - 対象は「自分にチェックがある space」だけ（useCrmAccessMine）。この画面を開いたあと、フック自身が呼んだ取り直しが
 *   成功で返るまでは、復元したキャッシュ（別の端末で取り消されたチェック・その space の取引先）を出さず loading にする。
 *   端末の時計や保存時刻は当てにしない（時刻の比較では、時計が戻ったとき復元した値が通ってしまう）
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

  // 開くたびに取り直す（refreshOnOpen）。確認できるまでは、手元（IndexedDB から復元）のチェックを信じない。
  // 「確認できた」は、このフックが開いたあとに自分で呼んだ取り直しが、成功で返ったこと（組織が変われば確認し直す）。
  // 取得済みかどうかの印や時刻では、復元だけで通ってしまう（復元した値は保存時の時刻のまま・未来の時刻のこともある）。
  // - 復元の最中は取り直しを始めない。確認に成功したあとで復元が入ると、キャッシュのチェックが古い値に差し替わるため
  // - 対象の space は、サーバーから取れたチェックの行で決める（キャッシュの値は使わない）。確認に成功した取り直しの結果で始め、
  //   そのあと画面に戻ったときなどの取り直しが成功するたびに更新する（開いたままチェックを取り消された space を、すぐ外す）。
  //   復元・setQueryData は「サーバーから取れた」ではないので対象にしない
  const isRestoring = useIsRestoring()
  const mine = useCrmAccessMine(orgId, { enabled: enabledForOrg, refreshOnOpen: true, fetchOnMountByCaller: true })
  const refetchMine = mine.refetch // observer に結び付いた関数で、同じ組織の間は変わらない
  const [attempt, setAttempt] = useState(0)
  const [verify, setVerify] = useState<{ key: string; ok: boolean } | null>(null)
  const [serverRows, setServerRows] = useState<{ orgId: string; rows: readonly CrmMyAccessRow[] } | null>(null)
  const verifyKey = `${orgId ?? ''}:${attempt}`
  // 確認のきっかけ（開いた・復元が終わった・読み直す）の通し番号。これより後に始まった取得だけを確認として認める
  const mineStamp = useFetchStamp(queryClient, enabledForOrg && orgId && !isRestoring ? verifyKey : null)
  useEffect(() => {
    if (!enabledForOrg || !orgId || isRestoring) return
    let alive = true
    const key = `${orgId}:${attempt}`
    void (async () => {
      // 別の取り直し（画面に戻った・開いた直後の取得）に取って代わられたとき（結果がまだ取得中）は、数回まで取り直す
      for (let i = 0; i < MAX_VERIFY_TRIES; i++) {
        // きっかけより前に始まった取得（別の画面のもの）は取り消して取り直す。後に始まったもの（復元後の LeftNav の自動取得）は待つ
        const res = await refetchAfter(queryClient, crmQueryKeys.accessMine(orgId), mineStamp, (options) => refetchMine(options))
        if (!alive) return
        if (res.isFetching) continue
        if (res.isSuccess) setServerRows({ orgId, rows: res.data ?? EMPTY_MINE_ROWS })
        setVerify({ key, ok: res.isSuccess })
        return
      }
      if (alive) setVerify({ key, ok: false })
    })()
    return () => {
      alive = false
    }
  }, [enabledForOrg, orgId, attempt, refetchMine, isRestoring, queryClient, mineStamp])
  // タブに戻ったときも新しいきっかけ。進行中の取得が戻る前に始まったものなら、取り消して取り直す
  // （同じ取得に相乗りすると、戻る前の古いチェックで対象が決まる）。取れた行は、下の購読が持つ
  useEffect(() => {
    if (!enabledForOrg || !orgId || isRestoring) return
    return focusManager.subscribe((focused) => {
      if (!focused) return
      void refetchAfter(queryClient, crmQueryKeys.accessMine(orgId), getFetchTracker(queryClient).seq(), (options) => refetchMine(options))
    })
  }, [queryClient, enabledForOrg, orgId, isRestoring, refetchMine])
  // サーバーからの取得が成功するたびに、取れた行を持つ（開いたあとに始まった取得の成功だけ。manual は setQueryData の書き込み）
  useEffect(() => {
    if (!enabledForOrg || !orgId || isRestoring) return
    const hash = hashKey(crmQueryKeys.accessMine(orgId))
    const tracker = getFetchTracker(queryClient)
    return queryClient.getQueryCache().subscribe((event) => {
      if (event.type !== 'updated' || event.action.type !== 'success' || event.action.manual) return
      if (event.query.queryHash !== hash) return
      if (!tracker.succeededAfter(hash, mineStamp)) return
      const rows = (event.query.state.data as CrmMyAccessRow[] | undefined) ?? EMPTY_MINE_ROWS
      setServerRows((prev) => (prev?.orgId === orgId && prev.rows === rows ? prev : { orgId, rows }))
    })
  }, [queryClient, enabledForOrg, orgId, isRestoring, mineStamp])
  const mineVerified = enabledForOrg && verify?.key === verifyKey && verify.ok
  const mineFailed = enabledForOrg && verify?.key === verifyKey && !verify.ok
  const verifiedRows = serverRows?.orgId === orgId ? serverRows.rows : undefined

  // チェックのある space（サーバーから取れた行だけ。復元しただけの値・setQueryData で差し替わった値は使わない）
  const mineIds = useMemo(
    () => (mineVerified && verifiedRows && verifiedRows.length > 0 ? verifiedRows.map((r) => r.space_id) : EMPTY_IDS),
    [mineVerified, verifiedRows]
  )

  // space の名前と「対象にしてよいか」（この組織・アーカイブしていない）。読み込み中は info が null
  // （名前が無いので会社は出さないが、取引先の取得は待たない）
  const spaces = useCrmCrossSpaces(orgId, mineIds, mineIds.length > 0, { refreshOnOpen: true })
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
      structuralSharing: shareTruncatedMark,
    })),
    combine: (results): SpaceAccountsState[] =>
      results.map((r, i) => {
        // 取得中・止まっている（オフライン）間は idle でない
        const busy = r.fetchStatus !== 'idle'
        const accounts = r.data
        return {
          spaceId: targetIds[i],
          accounts,
          loaded: accounts !== undefined && (accounts.length > 0 || (!busy && !r.isError)),
          failed: r.isError && !busy,
          truncated: isListTruncated(accounts, CRM_ACCOUNTS_MAX_ROWS),
        }
      }),
  })
  const companies = useMemo(() => {
    if (!spaceInfo) return EMPTY_COMPANIES
    const loaded: CrossSpaceAccounts[] = []
    for (const state of states) {
      const info = spaceInfo.get(state.spaceId)
      if (state.accounts && state.loaded && info?.ok) loaded.push({ spaceId: state.spaceId, spaceName: info.name, accounts: state.accounts })
    }
    return loaded.length === 0 ? EMPTY_COMPANIES : groupCompanies(loaded)
  }, [states, spaceInfo])

  const failedCount = states.filter((s) => s.failed).length
  // 結果がまだ出ていない space（全体のエラー・空の表示は、これが 0 になってから決める）
  // 名前の表が前の組み合わせのもの（取得中）のあいだ、表に無い space（増えたチェック）は、名前が取れるまで確認中
  const unnamedCount = spaceInfo && spaces.isPlaceholder ? mineIds.filter((id) => !spaceInfo.has(id)).length : 0
  const pendingCount = states.filter((s) => !s.loaded && !s.failed).length + unnamedCount
  // 取引先の取得が上限（5,000 件）に達した space がある（続きがありうる）。
  // 印は取得した配列に付いていて、combine の中で読む（印が無い配列＝復元したキャッシュは配列の長さで決める）
  const truncated = states.some((s) => s.loaded && s.truncated)

  let status: CrmCrossStatus
  if (!enabledForOrg) status = 'disabled'
  else if (mineFailed || spaces.isError) status = 'error'
  else if (!mineVerified) status = 'loading'
  else if (mineIds.length === 0) status = 'noAccess'
  // 名前の表が前の組み合わせのもの（取得中）で、対象がまだ無いときは、noAccess とは言わず待つ
  else if (targetIds.length === 0 && !spaces.isPlaceholder) status = 'noAccess'
  else if (!spaceInfo || targetIds.length === 0) status = 'loading'
  else if (companies.length > 0) status = 'ready'
  else if (pendingCount > 0) status = 'loading'
  // 会社が 0 社で、結果が出そろった。全対象が成功したときだけ「取引先はまだありません」と確定し、
  // 失敗が 1 つでも残るなら空とは言わず error（読み直せる）にする
  else status = failedCount > 0 ? 'error' : 'ready'

  const retry = useCallback(async () => {
    const jobs: Array<Promise<unknown>> = []
    if (mineFailed) setAttempt((n) => n + 1)
    if (spaces.isError) jobs.push(spaces.retry())
    for (const s of states) {
      if (s.failed) jobs.push(queryClient.refetchQueries({ queryKey: crmQueryKeys.accounts(s.spaceId) }))
    }
    await Promise.all(jobs)
  }, [queryClient, mineFailed, spaces, states, setAttempt])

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
      structuralSharing: shareTruncatedMark,
      enabled,
    })),
    // 上限に達したか（印は query の元の配列に付いている）は、combine の中で真偽値にして返す
    combine: (results) =>
      results.map((r) => {
        const data = r.data as CrmOpportunity[] | undefined
        return { data, isError: r.isError, truncated: isListTruncated(data, CRM_OPPORTUNITIES_MAX_ROWS) }
      }),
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
        opportunitiesTruncated: o?.truncated ?? false,
        openActivitiesTruncated: a?.data?.truncated ?? false,
        isPending: enabled && (!o?.data || !a?.data) && !o?.isError && !a?.isError,
        isError: !!(o?.isError || a?.isError),
      })
    })
    return map
  }, [ids, opps, acts, enabled])
}
