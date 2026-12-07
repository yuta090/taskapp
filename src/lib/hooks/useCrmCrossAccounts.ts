'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { focusManager, onlineManager, useIsRestoring, useQueries, useQueryClient } from '@tanstack/react-query'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/client'
import { crmQueryKeys } from '@/lib/crm/queryKeys'
import { isCrmEnabledForOrg } from '@/lib/crm/access'
import { groupCompanies, type CrossCompany, type CrossSpaceAccounts } from '@/lib/crm/crossAccounts'
import type { OpenActivitiesData } from '@/lib/crm/activityCache'
import { useCrmAccessMine, type CrmMyAccessRow } from '@/lib/hooks/useCrmAccess'
import { useCrmCrossSpaces } from '@/lib/hooks/useCrmCrossSpaces'
import { refetchAfter } from '@/lib/crm/fetchTracker'
import { useFetchEpoch, useSettledFetch } from '@/lib/hooks/useFetchEpoch'
import { getFetchTracker } from '@/lib/crm/fetchTracker'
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

/** 権限（自分のチェック）の確認の状態 */
export type CrmMineStatus = 'checking' | 'paused' | 'failed' | 'confirmed'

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

  // 基準時刻（epoch）以後に始まった取得の成功だけを確認として認める。確認できるまでは、手元（IndexedDB から復元）の
  // チェックを信じない。端末の時計や保存時刻は当てにしない（復元した値は保存時の時刻のまま・未来の時刻のこともある）。
  // - epoch は、開いた・復元が終わった・読み直した（retry）・タブに戻ったときに進める（取得の通し番号の値）。
  //   進めたとき、epoch より前に始まった進行中の取得は取り消して取り直し、後に始まったものには相乗りする。
  //   取り消された取得・setQueryData・復元は確認に数えない
  // - 復元の最中は取り直しを始めない。確認に成功したあとで復元が入ると、キャッシュのチェックが古い値に差し替わるため
  // - 対象の space は、確認できた取得の行で決める（キャッシュの値は使わない）。そのあと epoch が進んで取り直しが成功するたびに更新する
  //   （開いたままチェックを取り消された space を、すぐ外す）。取り直しの途中は、直前に確認できた行を使う。
  //   エラーは、まだ確認できた行が無いときの、最新の epoch 以後の取得の失敗だけで決める（古い取得の失敗は引きずらない）
  const isRestoring = useIsRestoring()
  const mine = useCrmAccessMine(orgId, { enabled: enabledForOrg, refreshOnOpen: true, fetchOnMountByCaller: true })
  const refetchMine = mine.refetch // observer に結び付いた関数で、同じ組織の間は変わらない
  const [attempt, setAttempt] = useState(0)
  const [spacesAttempt, setSpacesAttempt] = useState(0)
  const confirming = enabledForOrg && !!orgId && !isRestoring
  const { epoch: mineBaseEpoch, advance: advanceEpoch } = useFetchEpoch(queryClient, confirming ? `${orgId}:${attempt}` : null)
  // 再接続（offline→online）の epoch は、描画の時点ではなく、オフラインになった時点の通し番号にする。
  // オフラインの間は queryFn が実行されない（番号が振られない）ので、オフラインになったあとに振られた番号は必ず再接続後の通信。
  // LeftNav などが再接続の直後に始めた取得も、確認に使える（取り消して取り直さない）。epoch は戻らない（最大を取る）。
  // token は、epoch の値が変わらない再接続でも取り直しを起こすための印
  const [reconnect, setReconnect] = useState<{ epoch: number; token: number }>({ epoch: 0, token: 0 })
  const mineEpoch = Math.max(mineBaseEpoch, reconnect.epoch)
  const mineKey = crmQueryKeys.accessMine(orgId ?? '')
  // 開いた・復元が終わった・読み直した・タブに戻った、いずれの epoch でも、epoch 以後に始まった取得にする
  useEffect(() => {
    if (!confirming || !orgId) return
    void refetchAfter(queryClient, crmQueryKeys.accessMine(orgId), mineEpoch, (options) => refetchMine(options))
    // reconnect.token: 再接続のたびに（epoch が同じ値でも）取り直す
  }, [confirming, orgId, mineEpoch, reconnect.token, refetchMine, queryClient])
  // タブに戻ったときも epoch を進める（戻る前に始まった取得に相乗りすると、古いチェックで対象が決まる）
  useEffect(() => {
    if (!confirming) return
    return focusManager.subscribe((focused) => {
      if (focused) advanceEpoch()
    })
  }, [confirming, advanceEpoch])
  // 再接続でも epoch を進める（staleTime の内側でも権限を取り直す。自動の再取得は止めて epoch 側にそろえる）
  useEffect(() => {
    if (!confirming) return
    const tracker = getFetchTracker(queryClient)
    // 開いたときにすでにオフラインなら、その時点の番号を控える
    let offlineSeq: number | null = onlineManager.isOnline() ? null : tracker.seq()
    return onlineManager.subscribe((online) => {
      if (!online) {
        offlineSeq = tracker.seq()
        return
      }
      const epoch = offlineSeq ?? tracker.seq()
      offlineSeq = null
      setReconnect((prev) => ({ epoch: Math.max(prev.epoch, epoch), token: prev.token + 1 }))
    })
  }, [confirming, queryClient])
  const mineSettled = useSettledFetch(queryClient, mineKey)
  const mineFresh = confirming && mineSettled && mineSettled.start > mineEpoch ? mineSettled : undefined
  // 確認できた行（直前までの epoch で確認できたものを含む。復元・setQueryData は入らない）
  const [confirmedMine, setConfirmedMine] = useState<{ orgId: string; rows: readonly CrmMyAccessRow[] } | null>(null)
  if (confirmedMine && confirmedMine.orgId !== orgId) {
    setConfirmedMine(null)
  } else if (mineFresh?.ok && orgId) {
    const rows = (mineFresh.data as CrmMyAccessRow[] | undefined) ?? EMPTY_MINE_ROWS
    if (confirmedMine?.rows !== rows) setConfirmedMine({ orgId, rows })
  }
  const verifiedRows = confirmedMine && confirmedMine.orgId === orgId ? confirmedMine.rows : undefined
  const mineVerified = enabledForOrg && verifiedRows !== undefined
  // 権限の確認の状態。取得の最中・保留中は、前の結果（失敗の案内・0 件）より優先して決める。
  // 自動の再取得（再接続・タブに戻った）でも、手動の読み直しでも同じ。画面はこの値だけで分岐する
  // - 取得の最中 → checking / 保留中（オフラインなど）→ paused
  // - 止まっているとき: 今の epoch 以降に始まった取得が成功 → confirmed・失敗 → failed・まだ無い → checking
  // 一覧は直前に確認できた表のまま出し、案内だけこの値に従う
  const mineStatus: CrmMineStatus = !enabledForOrg
    ? 'confirmed'
    : mine.isFetching
      ? 'checking'
      : mine.isPaused
        ? 'paused'
        : mineFresh
          ? mineFresh.ok
            ? 'confirmed'
            : 'failed'
          : 'checking'
  // 初回の確認の失敗（確認できた表がまだ無い）は error 画面。上の mineStatus と同じ値から決める
  const mineFailed = enabledForOrg && !mineVerified && mineStatus === 'failed'

  // チェックのある space（サーバーから取れた行だけ。復元しただけの値・setQueryData で差し替わった値は使わない）
  const mineIds = useMemo(
    () => (mineVerified && verifiedRows && verifiedRows.length > 0 ? verifiedRows.map((r) => r.space_id) : EMPTY_IDS),
    [mineVerified, verifiedRows]
  )

  // space の名前と「対象にしてよいか」（この組織・アーカイブしていない）。読み込み中は info が null
  // （名前が無いので会社は出さないが、取引先の取得は待たない）
  // 組み合わせが変わったときも epoch を進める（新しい組み合わせの取得は、LeftNav などが先に始めたものに相乗りしない）。
  // mineEpoch が進んだとき（開いた・タブに戻った・読み直した）にも進む。読み直し（spacesAttempt）も同じ
  const mineIdsKey = useMemo(() => mineIds.slice().sort().join(','), [mineIds])
  // 組み合わせは mineBaseEpoch で決める（再接続の epoch で描画時点の番号に付け替えない）。再接続の epoch は最大を取る
  const { epoch: spacesBaseEpoch } = useFetchEpoch(queryClient, `${mineBaseEpoch}:${mineIdsKey}:${spacesAttempt}`)
  const spaces = useCrmCrossSpaces(orgId, mineIds, mineIds.length > 0, {
    epoch: Math.max(spacesBaseEpoch, reconnect.epoch),
    refetchToken: reconnect.token,
  })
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
    if (mineStatus === 'failed') setAttempt((n) => n + 1)
    if (spaces.isError) setSpacesAttempt((n) => n + 1)
    for (const s of states) {
      if (s.failed) jobs.push(queryClient.refetchQueries({ queryKey: crmQueryKeys.accounts(s.spaceId) }))
    }
    await Promise.all(jobs)
  }, [queryClient, mineStatus, spaces, states, setAttempt, setSpacesAttempt])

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
    /** 権限の確認の状態（今の epoch の取得だけで決まる。failed・checking の間、一覧は直前に確認できた内容のまま） */
    mineStatus,
    /** プロジェクト情報（space の名前）の取得が保留中（オフラインなど。再接続を待っている） */
    spacesPaused: spaces.isPaused,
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
  /** 商談がまだ確定していない（データが無い・取得中・保留中）。キャッシュの行があればそのまま出してよい */
  opportunitiesPending: boolean
  /** 未完了の ToDo がまだ確定していない（データが無い・取得中・保留中） */
  todosPending: boolean
  /** 失敗後の再試行中（取得中・保留中）。エラーと再試行ボタンは出さない */
  opportunitiesRetrying: boolean
  todosRetrying: boolean
  /** 取得が保留中（オフラインなど。接続を待っている） */
  opportunitiesPaused: boolean
  todosPaused: boolean
  /** 商談の取得に失敗した（ToDo の表示には影響しない） */
  opportunitiesError: boolean
  /** 未完了の ToDo の取得に失敗した（商談の表示には影響しない） */
  todosError: boolean
  /** どちらかが失敗した */
  isError: boolean
  /** 失敗した項目だけ取り直す */
  retry: (kind: 'opportunities' | 'todos') => void
}

/**
 * 会社の行を開いたとき、その会社にかかわる space の商談と未完了の ToDo を読む。
 * enabled=false の間は取りに行かない。キーは各 space の既存のキャッシュ（商談・未完了の ToDo の画面と共有）
 */
export function useCrmCompanyDetails(spaceIds: readonly string[], enabled: boolean) {
  const queryClient = useQueryClient()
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
        return { data, isError: r.isError, fetchStatus: r.fetchStatus, truncated: isListTruncated(data, CRM_OPPORTUNITIES_MAX_ROWS) }
      }),
  })
  const acts = useQueries({
    queries: ids.map((id) => ({
      queryKey: crmQueryKeys.openActivities(id),
      queryFn: () => fetchOpenActivities(supabase, id),
      enabled,
    })),
    combine: (results) =>
      results.map((r) => ({ data: r.data as OpenActivitiesData | undefined, isError: r.isError, fetchStatus: r.fetchStatus })),
  })

  return useMemo(() => {
    const map = new Map<string, CompanySpaceDetail>()
    ids.forEach((id, i) => {
      const o = opps[i]
      const a = acts[i]
      // 失敗後の再試行中（fetching・paused）は、エラーを出さず「再試行中」にする（isError は成功するまで残る）
      const opportunitiesRetrying = !!o?.isError && o.fetchStatus !== 'idle'
      const todosRetrying = !!a?.isError && a.fetchStatus !== 'idle'
      const opportunitiesError = !!o?.isError && !opportunitiesRetrying
      const todosError = !!a?.isError && !todosRetrying
      const opportunitiesPending = enabled && !opportunitiesError && (!o?.data || o.fetchStatus !== 'idle')
      const todosPending = enabled && !todosError && (!a?.data || a.fetchStatus !== 'idle')
      map.set(id, {
        opportunities: o?.data ?? EMPTY_OPPORTUNITIES,
        openActivities: a?.data?.rows ?? EMPTY_ACTIVITIES,
        opportunitiesTruncated: o?.truncated ?? false,
        openActivitiesTruncated: a?.data?.truncated ?? false,
        // 古いキャッシュが空でも、取得中・保留中は「なし」と確定させない。商談と ToDo は別々に返す（片方のキャッシュを隠さない）
        isPending: enabled && (opportunitiesPending || todosPending),
        opportunitiesPending,
        todosPending,
        opportunitiesError,
        todosError,
        opportunitiesRetrying,
        todosRetrying,
        opportunitiesPaused: o?.fetchStatus === 'paused',
        todosPaused: a?.fetchStatus === 'paused',
        isError: opportunitiesError || todosError,
        retry: (kind) =>
          // 連打しても、進行中の取得は取り消さない（cancelRefetch: false）
          void queryClient.refetchQueries(
            { queryKey: kind === 'opportunities' ? crmQueryKeys.opportunities(id) : crmQueryKeys.openActivities(id) },
            { cancelRefetch: false }
          ),
      })
    })
    return map
  }, [ids, opps, acts, enabled, queryClient])
}
