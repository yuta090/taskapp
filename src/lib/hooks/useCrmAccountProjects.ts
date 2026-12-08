'use client'

import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { hashKey, skipToken, useQuery, useQueryClient, type Query, type QueryClient } from '@tanstack/react-query'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/client'
import { TASKS_PAGE_SIZE } from '@/lib/supabase/queries'
import { readAllByCursor } from '@/lib/supabase/cursorPages'
import { crmQueryKeys } from '@/lib/crm/queryKeys'
import { refetchAfter } from '@/lib/crm/fetchTracker'
import { useSettledFetch } from '@/lib/hooks/useFetchEpoch'
import { localTimestamp } from '@/lib/crm/time'
import { CREATE_PROJECT_UNKNOWN_MESSAGE, createProjectFailureMessage, linkFailureMessage } from '@/lib/crm/accountProjects'
import {
  beginCandidateCheck,
  beginPendingLink,
  claimCandidateFetch,
  clearUnlinkedProject,
  discardUnlinkedProject,
  endCandidateFetch,
  getCreatingProject,
  getPendingLinkResult,
  getPendingLinks,
  getPendingRows,
  getUnlinkedProject,
  isCandidatesCheckFailed as readCandidatesCheckFailed,
  isCheckingCandidates as readCheckingCandidates,
  isPendingLink,
  setPendingLinkResult,
  setUnlinkedProject,
  subscribeAccountProjectsStore,
  trackCreatingProject,
  type UnlinkedProject,
} from '@/lib/crm/accountProjectsStore'
import type { CrmAccountProject, CrmAccountProjectInsert } from '@/types/database'

const TABLE = 'crm_account_projects'

const CHECKING_CANDIDATES_MESSAGE = 'プロジェクトの候補を確認しています。確認できてからもう一度お試しください'

// 読み込み中に毎レンダー新しい [] を返すと、呼び出し側の useMemo / useEffect の依存が毎回変わるため共有定数にする
const EMPTY_LINKS: CrmAccountProject[] = []
const EMPTY_ORG_ROWS: AccountProjectOrgRow[] = []
const EMPTY_IDS: ReadonlySet<string> = new Set()

/** DB が決める列。返事が来たら、これだけを手元の行へ取り込む */
const SERVER_OWNED_KEYS = ['updated_at', 'updated_by', 'created_by', 'created_at'] as const

function pickServerOwned(row: Partial<CrmAccountProject> | null | undefined): Partial<CrmAccountProject> {
  const out: Record<string, unknown> = {}
  if (!row) return out as Partial<CrmAccountProject>
  for (const key of SERVER_OWNED_KEYS) {
    if (row[key] !== undefined) out[key] = row[key]
  }
  return out as Partial<CrmAccountProject>
}

/**
 * 結んだ結果が分からない失敗か（通信が落ちて応答が無い・DB の一意制約違反）。
 * 応答が無いとき、supabase-js は例外にせず code が空のエラーを返すので、code の有無でも見分ける
 */
function isUnknownLinkOutcome(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code
  return code === '23505' || code == null || code === ''
}

/**
 * 結び直しが DB に確定して断られたときの code（結ぶ先のプロジェクトが無い 23503・権限が足りない 42501。それ以外は null）。
 * 通信の失敗や一意制約違反とは違い、結び直しを繰り返しても通らない
 */
function rejectedLinkCode(err: unknown): '23503' | '42501' | null {
  const code = (err as { code?: unknown } | null)?.code
  return code === '23503' || code === '42501' ? code : null
}

function toError(err: unknown, fallback: string): Error {
  if (err instanceof Error) return err
  const out = new Error((err as { message?: string } | null)?.message ?? fallback)
  const code = (err as { code?: unknown } | null)?.code
  if (code !== undefined) (out as Error & { code?: unknown }).code = code
  return out
}

/**
 * 作る API が 5xx を返した。確定した失敗は 4xx だけ。
 * 502・503・504 はゲートウェイが返したもの、500 も DB が作ったあとに応答だけが失われた場合に返るので、作ったあとだったかもしれない（結果が分からない）
 */
function isUnknownCreateStatus(status: number): boolean {
  return status >= 500
}

/** space の候補（useUserSpaces が includeArchived: true で読むキャッシュ）の正確なキー */
const candidatesKey = (userId: string) => ['userSpaces', userId, true] as const

/**
 * 候補をサーバーから取り直す。この取得の queryFn が実際に成功したときだけ「作る」の確認が済む（setQueryData・別のキーの取得では済まない）。
 * 取り消された取得は、キャッシュがあると取り消し前の値で fetchQuery が解決するので、解決しただけでは成功と見なさない
 * （キャッシュの成功（manual でない success）を、取得を始める前から見ておく）。
 * 失敗したままなら確認は残り、次に取引先のプロジェクトの節が開かれたとき（useCrmAccountProjects の mount）にもう一度取る。
 * generation は、呼ぶ前に claimCandidateFetch か beginCandidateCheck が返した世代（最新の世代の取得だけが、確認を解除できる）
 */
function fetchCandidatesFromServer(queryClient: QueryClient, userId: string, generation: number): void {
  const queryKey = candidatesKey(userId)
  const hash = hashKey(queryKey)
  let served = false
  const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
    if (event.type === 'updated' && event.query.queryHash === hash && event.action.type === 'success' && !event.action.manual) served = true
  })
  // 購読が無いと、fetchQuery は取得の関数を引き継がない（Missing queryFn）。キャッシュに残っている取得の関数を明示して渡す
  const existing = queryClient.getQueryCache().find({ queryKey, exact: true })?.options.queryFn
  queryClient.fetchQuery({ queryKey, ...(existing && existing !== skipToken ? { queryFn: existing } : {}), staleTime: 0 }).then(
    () => {
      unsubscribe()
      endCandidateFetch(queryClient, userId, generation, served)
    },
    () => {
      unsubscribe()
      endCandidateFetch(queryClient, userId, generation, false)
    }
  )
}

/**
 * 取引先ごとの一覧（['crm', 'account-projects', …]）のうち、サーバーから一度でも読めたもの（QueryClient ごと）。
 * queryFn が実際に成功したときだけ入れる（setQueryData の楽観行・その取り消しの [] では入れない）。
 * キャッシュが捨てられて新しい Query に変わったら、読めた印も無くなる
 */
const serverReadQueries = new WeakMap<QueryClient, WeakSet<Query>>()

function serverReadSet(queryClient: QueryClient): WeakSet<Query> {
  let set = serverReadQueries.get(queryClient)
  if (!set) {
    const mine = new WeakSet<Query>()
    set = mine
    serverReadQueries.set(queryClient, mine)
    queryClient.getQueryCache().subscribe((event) => {
      if (event.type !== 'updated' || event.action.type !== 'success' || event.action.manual) return
      if (event.query.queryKey[0] === 'crm' && event.query.queryKey[1] === 'account-projects') mine.add(event.query)
    })
  }
  return set
}

/**
 * 結んだ行を一覧へ入れる。楽観行（optimisticId）があればその位置に置き換え、無ければ末尾に足す。
 * 同じ id・同じプロジェクトの行は 1 つにする
 */
function placeRow(rows: CrmAccountProject[], optimisticId: string, row: CrmAccountProject): CrmAccountProject[] {
  const rest = rows.filter((r) => r.id === optimisticId || (r.id !== row.id && r.project_space_id !== row.project_space_id))
  return rest.some((r) => r.id === optimisticId) ? rest.map((r) => (r.id === optimisticId ? row : r)) : [...rest, row]
}

export interface UseCrmAccountProjectsOptions {
  /** 営業の space（取引先がある space） */
  spaceId: string
  orgId: string
  /** 結びつきを読む取引先。空の間は取りに行かない */
  accountId: string
  /** 作った人（楽観的な行の created_by に入れる） */
  meId?: string | null
  /** false の間は取りに行かない。既定 true */
  enabled?: boolean
}

/** プロジェクトを作って結ぶ操作の結果。失敗は message を、そのまま画面に出せる文で返す */
export type CreateProjectAndLinkResult =
  | { ok: true; project: { id: string; name: string } }
  /** createdProject は、プロジェクトは作れたが結べなかったときだけ入る（再試行は、これを渡して結ぶだけにする） */
  | { ok: false; message: string; createdProject?: { id: string; name: string }; linkRejected?: boolean; linkRejectedCode?: '23503' | '42501' }

export interface UseCrmAccountProjectsResult {
  links: CrmAccountProject[]
  /** 結ぶ操作の応答をまだ処理し終えていない行の id（この間は外せない。フックを作り直しても、取り直しで一覧に出ても残る） */
  pendingIds: ReadonlySet<string>
  /** 一度も取れていない（キャッシュも無い）間だけ true */
  isPending: boolean
  isLoadingError: boolean
  /** 一覧を取り直す（取得に失敗したときの「もう一度読み込む」から呼ぶ） */
  refetch: () => Promise<void>
  error: Error | null
  /**
   * 作ったかどうか分からない失敗のあと、space の候補をサーバーから取り直して確認できるまで true（userId ごとに画面をまたいで共有する）。
   * この間は「作る」を押せなくする（候補に作ったプロジェクトが出るのを待たずに作り直すと、二重に作ってしまう）
   */
  isCheckingCandidates: boolean
  /** 確認の取得が失敗して止まっている間 true（確認は残っている）。画面は「もう一度確認する」を出し、recheckCandidates で確認をやり直す */
  isCandidatesCheckFailed: boolean
  /** 候補の確認をやり直す（確認の取得が失敗して止まったときに、画面の「もう一度確認する」から呼ぶ） */
  recheckCandidates: () => Promise<void>
  /**
   * 作れたが結べなかったプロジェクト（userId × 営業 space × 取引先ごとに画面をまたいで共有する。無ければ null）。
   * ある間は、新しく作る操作を通さず、このプロジェクトへ結び直す操作だけにする。結べたら消える
   */
  unlinkedProject: UnlinkedProject | null
  /**
   * 「結び直す」の記録の今の値を、共有ストアから同期で読む（描画を待たない）。無ければ、または同じ組が確定した行として一覧にあれば null。
   * 非同期の応答の処理中に、props へ届くのが遅れた値でなく今の状態で判断するために使う
   */
  readUnlinkedProject: () => UnlinkedProject | null
  /** 「結び直す」の記録のプロジェクトへ結ぶ INSERT の応答をまだ処理し終えていない間 true（この間は取りやめられない。フックを作り直しても残る） */
  isRelinking: boolean
  /** 「結び直す」の記録を消して、新しく作れるようにする（作ったプロジェクトは消えない。画面から明示的に取りやめたときだけ呼ぶ。応答待ちの間は何もしない） */
  discardUnlinked: () => void
  /** 取引先に、同じ組織のプロジェクト（space）を結ぶ */
  linkProject: (projectSpaceId: string) => Promise<void>
  /** 結びつきを外す（プロジェクトそのものは消えない） */
  unlinkProject: (id: string) => Promise<void>
  /**
   * 空のプロジェクト（blank）を作って、この取引先に結ぶ。同じ取引先で作る最中の 2 回目の呼び出しは、API を呼ばず同じ結果を待つ
   * （別の取引先の呼び出しには、前の結果を返さない）。
   * 作れたあとは、space の一覧を古くする（LeftNav に出す。結べなかったときも同じ）。
   * existing を渡すと作らず、そのプロジェクトへ結ぶだけにする（作れたが結べなかった結果の再試行。すでに結んであれば成功を返す）
   */
  createProjectAndLink: (name: string, existing?: { id: string; name: string }) => Promise<CreateProjectAndLinkResult>
}

/** 画面の並び（created_at, id の昇順）。サーバーは id のカーソルで読むので、全件読んだあとに手元で並べ直す */
function byCreatedAtThenId<T extends { created_at: string; id: string }>(a: T, b: T): number {
  if (a.created_at !== b.created_at) return a.created_at < b.created_at ? -1 : 1
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

async function fetchLinks(supabase: SupabaseClient, spaceId: string, accountId: string): Promise<CrmAccountProject[]> {
  // PostgREST の上限 1,000 件で切れないよう全ページ読む。オフセットだと、ページ間で先頭側の行が消えたとき後ろの行を取りこぼすため、
  // 前ページ末尾の id を起点（カーソル）に読む（どこかのページが失敗したら、途中までは返さず全体を失敗にする）
  const fetchPage = async (after: string | null) => {
    let query = supabase
      .from(TABLE)
      .select('*')
      .eq('space_id', spaceId)
      .eq('account_id', accountId)
      .order('id', { ascending: true })
      .limit(TASKS_PAGE_SIZE)
    if (after !== null) query = query.gt('id', after)
    const res = await query
    if (res.error) throw res.error
    return (res.data ?? []) as CrmAccountProject[]
  }
  const rows = await readAllByCursor<CrmAccountProject>(fetchPage, (r) => r.id)
  return rows.sort(byCreatedAtThenId)
}

/**
 * 取引先 1 件のプロジェクトの結びつきを読む。
 * - space 全件ではなく開いた取引先の分だけ取る（1,000 件ずつ全ページ読む）
 * - 結ぶ・外すはどちらも楽観的（通信の前に画面へ反映し、失敗したらその分だけ戻す）。保存ボタンは無い
 * - 結んだ・外したあとは、LeftNav が読む一覧（組織ごと）も古くする
 * - 楽観的に足した行は、DB に入るまで外せない。外す delete が 0 行だったときは、一覧を取り直して DB に合わせる
 */
export function useCrmAccountProjects({
  spaceId,
  orgId,
  accountId,
  meId = null,
  enabled = true,
}: UseCrmAccountProjectsOptions): UseCrmAccountProjectsResult {
  const queryClient = useQueryClient()

  const supabaseRef = useRef<ReturnType<typeof createClient> | null>(null)
  if (supabaseRef.current == null) supabaseRef.current = createClient()
  const supabase = supabaseRef.current as unknown as SupabaseClient

  const queryKey = crmQueryKeys.accountProjects(spaceId, accountId)

  // 取得の成功を見張るのは、useQuery が取得を始める前から（始まったあとに入れると、最初の成功を取りこぼす）
  const readSet = serverReadSet(queryClient)
  const { data, error, fetchStatus, refetch: refetchLinks } = useQuery<CrmAccountProject[]>({
    queryKey,
    queryFn: () => fetchLinks(supabase, spaceId, accountId),
    enabled: enabled && !!spaceId && !!accountId,
  })
  // 空の表示（「まだありません」）を出してよいのは、サーバーから一度でも読めた一覧だけ。印が無い一覧は、エラーの有無・paused かどうかによらず、
  //   - 取得が走っている間（fetchStatus が fetching）は読み込み中
  //   - それ以外（idle・paused）は取得失敗（再読み込みを出す）
  // にする。結ぶのに失敗した楽観行の取り消しは [] を書いてエラーも消し、TanStack Query は次の取得失敗を isRefetchError と見なす。
  // 再取得が paused（オフライン）だと data: []・error: null・isPending: false のまま止まるので、状態ごとに塞がず印だけで決める。
  // 一度読めたあとの再取得の失敗は、読めた一覧を出したままにする
  const queryEntry = queryClient.getQueryCache().find({ queryKey, exact: true })
  const readFromServer = !!queryEntry && readSet.has(queryEntry)
  const queryOn = enabled && !!spaceId && !!accountId
  const awaitingRead = queryOn && !readFromServer
  const isLoadingError = awaitingRead && fetchStatus !== 'fetching'

  const fetchedLinks = data ?? EMPTY_LINKS
  // Inspector の effect の依存に入るので、毎回新しい関数にしない
  const refetch = useCallback(async () => {
    await refetchLinks()
  }, [refetchLinks])

  // 結ぶ操作の応答をまだ処理し終えていない結び付け（画面で「外す」を止める用）。一覧の行の印には頼らず、フックの外（QueryClient ごと）で持つ。
  // 別の書き込みの確定で取り直しが走って、その行が DB の一覧から出てきても、応答を処理し終えるまでは外せない
  const subscribeStore = useCallback((listener: () => void) => subscribeAccountProjectsStore(queryClient, listener), [queryClient])
  const pendingLinks = useSyncExternalStore(
    subscribeStore,
    () => getPendingLinks(queryClient, spaceId, accountId),
    () => getPendingLinks(queryClient, spaceId, accountId)
  )
  // 応答待ちの行（楽観行）は、取得結果とは別に持つ。取得が楽観行を含まない結果（中断のあとの空の成功など）で上書いても、応答が来るまで消えない。
  // 返す一覧は「取得結果 ＋ 応答待ちの行」で、同じプロジェクトは取得結果の行を優先し、応答待ちの行は末尾に足す
  const pendingRows = useSyncExternalStore(
    subscribeStore,
    () => getPendingRows(queryClient, spaceId, accountId),
    () => getPendingRows(queryClient, spaceId, accountId)
  )
  const links = useMemo(() => {
    if (pendingRows.size === 0) return fetchedLinks
    const have = new Set(fetchedLinks.map((r) => r.project_space_id))
    const extra = [...pendingRows.values()].filter((r) => !have.has(r.project_space_id))
    return extra.length === 0 ? fetchedLinks : [...fetchedLinks, ...extra]
  }, [fetchedLinks, pendingRows])
  // 楽観行（応答待ちの行を含む）があるあいだは行を出す（空の表示にはならない）。取り消しが書いた [] は「読めた」ではないので、行が無ければ読み込み中
  const isPending = awaitingRead && fetchStatus === 'fetching' && links.length === 0
  const pendingIds = useMemo<ReadonlySet<string>>(() => {
    const ids = links.filter((r) => isPendingLink(pendingLinks, r.id, r.project_space_id)).map((r) => r.id)
    return ids.length === 0 ? EMPTY_IDS : new Set(ids)
  }, [links, pendingLinks])

  const patchList = useCallback(
    (updater: (rows: CrmAccountProject[]) => CrmAccountProject[]) => {
      queryClient.setQueryData<CrmAccountProject[]>(queryKey, (old) => updater(old ?? EMPTY_LINKS))
    },
    // queryKey は spaceId・accountId から決まる
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queryClient, spaceId, accountId]
  )

  const readList = useCallback(
    () => queryClient.getQueryData<CrmAccountProject[]>(queryKey) ?? EMPTY_LINKS,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queryClient, spaceId, accountId]
  )

  // 確定した行だけ（応答待ちの結び付けに入っている組の行は、楽観行も取り直しで出た行も除く）。
  // 「すでに結んである」の判定と、結び直しの記録の解除は、確定した行だけで行う（INSERT が失敗すれば消える行で、記録を消さない）
  const confirmedRows = useCallback(
    (rows: CrmAccountProject[]) => {
      const pending = getPendingLinks(queryClient, spaceId, accountId)
      return pending.size === 0 ? rows : rows.filter((r) => !isPendingLink(pending, r.id, r.project_space_id))
    },
    [queryClient, spaceId, accountId]
  )

  // 書く前に、通信中の取得を止める（遅れて届いた古い一覧で、書いた結果を上書きさせない）
  const cancelInFlightList = useCallback(
    () => queryClient.cancelQueries({ queryKey }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queryClient, spaceId, accountId]
  )
  // 書き込みが確定したときの手順は 1 つ。
  // ① 確定前に始まった取得を捨てる（書き込みが DB に入る前の一覧が、あとから届いて確定した結果を戻さないため）
  // ② 確定した結果だけを手元の一覧へ反映する（apply が null なら反映せず、取り直しだけ行う）
  // ③ 取り直す（画面に出ているものだけ。確定後に始まる取得は DB の今の状態を返すので、そのまま使う。他の人の変更もここで入る）
  const settleWrite = useCallback(
    async (apply: ((rows: CrmAccountProject[]) => CrmAccountProject[]) | null): Promise<void> => {
      await queryClient.cancelQueries({ queryKey })
      if (apply) patchList(apply)
      void queryClient.invalidateQueries({ queryKey, refetchType: 'active' })
    },
    // queryKey は spaceId・accountId から決まる
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queryClient, spaceId, accountId, patchList]
  )
  // LeftNav の「取引先: 〇〇」は組織・プロジェクトごとの一覧から出す。書き込みが確定したら、そのプロジェクトの取得を止めてから古くする
  // （結果をまだ持たない初回の取得は、invalidate だけだと先行のリクエストを使い回し、書き込み前の一覧が届いてしまう）。
  // プロジェクトが分からないときは、組織のぶんをまとめて止める
  const markOrgStale = useCallback(
    async (projectSpaceId?: string | null) => {
      await queryClient.cancelQueries({
        queryKey: projectSpaceId ? crmQueryKeys.accountProjectsByProject(orgId, projectSpaceId) : crmQueryKeys.accountProjectsByOrg(orgId),
      })
      await queryClient.invalidateQueries({ queryKey: crmQueryKeys.accountProjectsByOrg(orgId) })
    },
    [queryClient, orgId]
  )

  // 結んだ結果が分からないとき、営業 space・取引先・プロジェクトを指定して対象の 1 行だけを DB から読む（一覧の件数に左右されない）。
  // 読めなかったときは「無かった」と同じに扱う（呼び出し側が元のエラーを返す）
  const findLinked = useCallback(
    async (projectSpaceId: string): Promise<CrmAccountProject | null> => {
      try {
        const { data, error } = await supabase
          .from(TABLE)
          .select('*')
          .eq('space_id', spaceId)
          .eq('account_id', accountId)
          .eq('project_space_id', projectSpaceId)
          .maybeSingle()
        if (error) return null
        return (data ?? null) as CrmAccountProject | null
      } catch {
        return null
      }
    },
    [supabase, spaceId, accountId]
  )

  const doLink = useCallback(
    async (projectSpaceId: string): Promise<void> => {
      const id = crypto.randomUUID()
      const now = localTimestamp()
      const payload: CrmAccountProjectInsert = {
        id,
        space_id: spaceId,
        org_id: orgId,
        account_id: accountId,
        project_space_id: projectSpaceId,
      }
      const optimistic: CrmAccountProject = {
        ...payload,
        id,
        created_by: meId,
        updated_by: null,
        created_at: now,
        updated_at: now,
      }

      // 応答を処理し終える（一覧へ反映するか、行を戻すまで）は、この組を外させない。成功・失敗・例外のどの出口でも解く
      const endPending = beginPendingLink(queryClient, spaceId, accountId, id, projectSpaceId, optimistic)
      try {
        await cancelInFlightList()
        patchList((rows) => [...rows, optimistic])

        let created: unknown
        try {
          const { data: createdRow, error: err } = await supabase.from(TABLE).insert(payload).select('*').single()
          if (err) throw err
          created = createdRow
          // INSERT が確定した。どの経路から結んでも、結び直しの記録は要らない
          clearUnlinkedProject(queryClient, meId ?? '', spaceId, accountId, projectSpaceId)
        } catch (err) {
          // 応答が無い・一意制約違反は、DB に入ったかどうか分からない（入ったあとに応答を失った・別の画面で先に結んだ）。
          // DB の一覧を見て、同じ取引先とプロジェクトの組があれば成功として扱う（結び直しで同じ失敗を繰り返さない）
          const found = isUnknownLinkOutcome(err) ? await findLinked(projectSpaceId) : null
          if (found) {
            // DB に結んである（結べた）ので、結び直しの記録は要らない
            clearUnlinkedProject(queryClient, meId ?? '', spaceId, accountId, projectSpaceId)
            await settleWrite((rows) => placeRow(rows, id, found))
            void markOrgStale(projectSpaceId)
            return
          }
          // エラー返却も通信の例外も同じ。楽観行を戻して取り直す（最初の読み込みを止めていたときも、空配列を確定させない）
          await settleWrite((rows) => rows.filter((r) => r.id !== id))
          throw toError(err, 'プロジェクトを結べませんでした')
        }

        const serverOwned = pickServerOwned(created as CrmAccountProject | null)
        const settled: CrmAccountProject = { ...payload, ...optimistic, ...serverOwned }
        // 返事を待つ間に取り直しが走って楽観行が消えていても、確定した行を足す
        await settleWrite((rows) => placeRow(rows, id, settled))
        void markOrgStale(projectSpaceId)
      } finally {
        endPending()
      }
    },
    [queryClient, spaceId, orgId, accountId, meId, supabase, patchList, cancelInFlightList, findLinked, settleWrite, markOrgStale]
  )

  const linkProject = useCallback(
    (projectSpaceId: string): Promise<void> => {
      // 同じ取引先×プロジェクトの応答待ちがあるときは、もう一度結ばない（INSERT が二重に走り、画面にも二重に出るため）。
      // 黙って成功扱いにせず、その INSERT の結果を待って同じ結果（成功・失敗）を返す
      const inflight = getPendingLinkResult(queryClient, spaceId, accountId, projectSpaceId)
      if (inflight) return inflight
      if (confirmedRows(readList()).some((r) => r.project_space_id === projectSpaceId)) return Promise.reject(new Error('このプロジェクトはすでに結んであります'))
      // 応答待ちの登録は、doLink を始める前に済ませる（doLink は最初の await より前にストアの購読者へ通知するので、
      // その通知から同じ組の linkProject が呼ばれても、この結果を共有できるように）。解除は処理全体のあとに、
      // 自分が置いたものだけ外す（最初の await より前で例外が出ても、拒否済みの結果を残さない）
      let resolve: () => void = () => {}
      let reject: (reason: unknown) => void = () => {}
      const result = new Promise<void>((res, rej) => {
        resolve = res
        reject = rej
      })
      const release = setPendingLinkResult(queryClient, spaceId, accountId, projectSpaceId, result)
      void (async () => {
        try {
          await doLink(projectSpaceId)
        } catch (err) {
          release()
          reject(err)
          return
        }
        release()
        resolve()
      })()
      return result
    },
    [queryClient, spaceId, accountId, readList, confirmedRows, doLink]
  )

  const unlinkProject = useCallback(
    async (id: string): Promise<void> => {
      // 追加の返事を待っている組（取引先 × プロジェクト）は外せない（delete が先に処理されて 0 行になり、あとから insert が入って食い違うため）。
      // 一覧の行の印ではなく、フックの外で持つ応答待ちで見る（別の書き込みの取り直しで、その行が一覧に出ていても止める）
      const target = readList().find((r) => r.id === id)
      if (isPendingLink(getPendingLinks(queryClient, spaceId, accountId), id, target?.project_space_id ?? '')) {
        throw new Error('追加の反映が済むまで外せません')
      }
      await cancelInFlightList()
      const rows = readList()
      const index = rows.findIndex((r) => r.id === id)
      const removed = index >= 0 ? rows[index] : null

      patchList((list) => list.filter((r) => r.id !== id))

      const { data: deleted, error: err } = await supabase.from(TABLE).delete().eq('id', id).select('id')
      if (err) {
        // 元の位置へ戻す（別の変更で件数が変わっていても範囲に収める）
        await settleWrite(
          removed
            ? (list) => {
                if (list.some((r) => r.id === id)) return list
                const next = [...list]
                next.splice(Math.min(index, next.length), 0, removed)
                return next
              }
            : null
        )
        throw toError(err, '外せませんでした')
      }
      // 0 行の delete は、権限が変わった・先に別の画面で外れた、のどちらか。反映せず、DB に合わせて取り直す
      if (Array.isArray(deleted) && deleted.length === 0) {
        await settleWrite(null)
      } else {
        await settleWrite((list) => (list.some((r) => r.id === id) ? list.filter((r) => r.id !== id) : list))
      }
      void markOrgStale(removed?.project_space_id)
    },
    [queryClient, spaceId, accountId, supabase, readList, patchList, cancelInFlightList, settleWrite, markOrgStale]
  )

  // 作ったかどうか分からない失敗のあと、space の候補（['userSpaces', userId, true]）をサーバーから取り直し、その fetchQuery が成功するまで「作る」を止める。
  // 確認の状態は userId ごとに画面をまたいで共有する（フックを作り直しても止まったまま）。取り直しが失敗したままなら、次に開かれたとき（mount）にもう一度取る
  const isCheckingCandidates = useSyncExternalStore(
    subscribeStore,
    () => readCheckingCandidates(queryClient, meId),
    () => false
  )
  const isCandidatesCheckFailed = useSyncExternalStore(
    subscribeStore,
    () => readCandidatesCheckFailed(queryClient, meId),
    () => false
  )
  useEffect(() => {
    if (!enabled || !meId || !isCheckingCandidates) return
    const generation = claimCandidateFetch(queryClient, meId)
    if (generation !== null) fetchCandidatesFromServer(queryClient, meId, generation)
  }, [queryClient, enabled, meId, isCheckingCandidates])

  // 確認の世代を取ったあと、候補をサーバーから取り直す（取り直しが終わるのは待たない）
  const fetchCandidatesChecked = useCallback(
    (userId: string, generation: number): void => {
      const query = queryClient.getQueryCache().find({ queryKey: candidatesKey(userId), exact: true })
      const queryFn = query?.options.queryFn
      if (!queryFn || queryFn === skipToken) {
        // 取り直す手段が無い（誰も候補を読んだことがない）。確認待ちのまま残し、次にフックが mount されたときの確認の取得で解除する
        endCandidateFetch(queryClient, userId, generation, false)
        void queryClient.invalidateQueries({ queryKey: ['userSpaces'] })
        return
      }
      fetchCandidatesFromServer(queryClient, userId, generation)
    },
    [queryClient]
  )

  // 候補（space の一覧）を取り直す手順は 1 つ。「作れたかどうか分からない」（check: true）も「作れた」も、ここを通る。
  // 確認待ち（どの取引先のものでも、この userId に残っているもの）があるときは、取り消した取得を新しい世代の確認として追跡し直す
  // （invalidate だけだと、取り直しが成功しても確認に引き継がれず、「確認しています」が残る）。無ければ従来どおり古くするだけ
  const refreshCandidates = useCallback(
    async ({ check }: { check: boolean }): Promise<void> => {
      // 誰が作ったか分からないときは、確認の記録を置く先が無い（次に使われるときに取り直すよう、古くしておく）
      if (!meId) {
        await queryClient.cancelQueries({ queryKey: ['userSpaces'] })
        void queryClient.invalidateQueries({ queryKey: ['userSpaces'], refetchType: 'active' })
        return
      }
      const spacesKey = ['userSpaces', meId]
      // 購読の有無・取得の有無にかかわらず、確認待ちを先に記録する（確認の取得が成功するまで「作る」を止める）
      const generation = check || readCheckingCandidates(queryClient, meId) ? beginCandidateCheck(queryClient, meId) : null
      // 初回の取得が走っているときは invalidate だけだと作る前のリクエストを使い回すので、取り消してから取り直す
      await queryClient.cancelQueries({ queryKey: spacesKey })
      if (generation === null) {
        void queryClient.invalidateQueries({ queryKey: spacesKey, refetchType: 'active' })
        return
      }
      // 候補は確認の取得で取り直す。ほかの space の一覧（キーが違うもの）は、従来どおり古くする
      const candidatesHash = hashKey(candidatesKey(meId))
      void queryClient.invalidateQueries({ queryKey: spacesKey, refetchType: 'active', predicate: (q) => q.queryHash !== candidatesHash })
      fetchCandidatesChecked(meId, generation)
    },
    [queryClient, meId, fetchCandidatesChecked]
  )

  const recheckCandidates = useCallback(() => refreshCandidates({ check: true }), [refreshCandidates])

  // 作っている最中の呼び出しは、userId × 営業 space × 取引先ごとにストアへ置く（別の取引先の呼び出しに、前の取引先向けの結果を返さない。
  // フックを作り直しても（別の画面へ行って同じ取引先を開き直す）残るので、2 本目の POST を出さない）

  // 作れたが結べなかったプロジェクト。画面を閉じても、開き直したときに「結び直す」を復元できるよう、ストアで持つ
  const unlinkedProject = useSyncExternalStore(
    subscribeStore,
    () => getUnlinkedProject(queryClient, meId ?? '', spaceId, accountId),
    () => null
  )
  // 確定した行として一覧に出た（取り直しで見えた）なら、結び直しの元は要らない。応答待ちの行（楽観行）では消さない
  useEffect(() => {
    if (unlinkedProject && confirmedRows(links).some((r) => r.project_space_id === unlinkedProject.id)) {
      clearUnlinkedProject(queryClient, meId ?? '', spaceId, accountId, unlinkedProject.id)
    }
  }, [queryClient, meId, spaceId, accountId, unlinkedProject, links, pendingLinks, confirmedRows])

  // 記録のプロジェクトへ結ぶ INSERT の応答待ちの間は、取りやめられない（応答が失敗したとき、取りやめた記録を戻してしまうため）
  const isRelinking = useMemo(
    () => unlinkedProject != null && isPendingLink(pendingLinks, '', unlinkedProject.id),
    [unlinkedProject, pendingLinks]
  )
  const readUnlinkedProject = useCallback((): UnlinkedProject | null => {
    const current = getUnlinkedProject(queryClient, meId ?? '', spaceId, accountId)
    if (current && confirmedRows(readList()).some((r) => r.project_space_id === current.id)) return null
    return current
  }, [queryClient, meId, spaceId, accountId, readList, confirmedRows])
  const discardUnlinked = useCallback(() => {
    const current = getUnlinkedProject(queryClient, meId ?? '', spaceId, accountId)
    if (current && isPendingLink(getPendingLinks(queryClient, spaceId, accountId), '', current.id)) return
    discardUnlinkedProject(queryClient, meId ?? '', spaceId, accountId)
  }, [queryClient, meId, spaceId, accountId])

  const createProjectAndLink = useCallback(
    (rawName: string, existing?: { id: string; name: string }): Promise<CreateProjectAndLinkResult> => {
      const inflight = getCreatingProject<CreateProjectAndLinkResult>(queryClient, meId ?? '', spaceId, accountId)
      if (inflight) return inflight
      // 作れたが結べていないプロジェクトがあるときは、新しく作らない（別のプロジェクトを作らせず、結び直しへ戻す）
      const unlinked = getUnlinkedProject(queryClient, meId ?? '', spaceId, accountId)
      if (!existing && unlinked) {
        return Promise.resolve({ ok: false, message: linkFailureMessage(unlinked.name), createdProject: unlinked })
      }
      // 候補を確認している間は作らない（画面でも止めているが、連打・別の経路からも作らせない）。結ぶだけの再試行は止めない
      if (!existing && readCheckingCandidates(queryClient, meId)) {
        return Promise.resolve({ ok: false, message: CHECKING_CANDIDATES_MESSAGE })
      }

      const run = async (): Promise<CreateProjectAndLinkResult> => {
        const name = rawName.trim()
        let project: { id: string; name: string }
        if (existing) {
          // 作成済みのプロジェクトへ結ぶだけ（再試行）。すでに結んであれば、何もせず成功にする
          project = existing
        } else {
          try {
            const res = await fetch('/api/spaces/create-with-preset', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ name, presetGenre: 'blank', orgId }),
            })
            // 5xx は、作ったあとだったかもしれないので、応答が無いときと同じに扱う（確定した失敗は 4xx だけ）
            if (isUnknownCreateStatus(res.status)) {
              await refreshCandidates({ check: true })
              return { ok: false, message: CREATE_PROJECT_UNKNOWN_MESSAGE }
            }
            // 本文が読めなくても、ここでは例外にしない（HTTP が成功なら、サーバーでは作られているかもしれない）
            const body = (await res.json().catch(() => null)) as { code?: string; space?: { id?: string; name?: string } } | null
            if (!res.ok) {
              return { ok: false, message: createProjectFailureMessage(res.status, body?.code) }
            }
            if (!body?.space?.id) {
              // 成功のステータスなのに、本文が途切れた・作った id が無い。作られたか分からないので、応答が無いときと同じに扱う
              await refreshCandidates({ check: true })
              return { ok: false, message: CREATE_PROJECT_UNKNOWN_MESSAGE }
            }
            project = { id: body.space.id, name: body.space.name ?? name }
          } catch {
            // 応答が無い。サーバーでは作られているかもしれない（作ったあとに応答を失った）ので、space の一覧を取り直して候補に出す。
            // 作成 API は何度呼んでも同じプロジェクトを返す作りではないため、勝手に再送せず、候補から選んで結ぶ案内を返す。
            // 取り直しが成功するまで「作る」は押せない
            await refreshCandidates({ check: true })
            return { ok: false, message: CREATE_PROJECT_UNKNOWN_MESSAGE }
          }

          // 作ったプロジェクトは、結べなくても space の一覧（LeftNav）に出す。
          // 候補の初回取得が進行中だと、invalidate だけでは作る前のリクエストを使い回すので、先に取り消してから古くする
          await refreshCandidates({ check: false })
        }

        // すでに結んである（取得結果か確定した行にある）なら、何もせず成功にする。
        // 作成 API の応答を待つ間に手動で結んで先に確定していた場合も同じ（linkProject は確定済みの行を重複として拒否するため）。
        // 同じ組の応答待ちがあるときは、下の linkProject がその結果を待って返す（成功なら ok: true、失敗なら結び直しの記録を残して ok: false）
        if (confirmedRows(readList()).some((r) => r.project_space_id === project.id)) {
          clearUnlinkedProject(queryClient, meId ?? '', spaceId, accountId, project.id)
          return { ok: true, project }
        }

        try {
          await linkProject(project.id)
        } catch (err) {
          // 画面を閉じていても結び直せるよう、作成済みのプロジェクトを残す（通信の失敗では消さない）。
          // 結び直し（existing）のときは、応答を待つ間に取りやめられた記録を復活させない（今も同じプロジェクトの記録があるときだけ更新する）
          if (!existing || getUnlinkedProject(queryClient, meId ?? '', spaceId, accountId)?.id === project.id) {
            setUnlinkedProject(queryClient, meId ?? '', spaceId, accountId, project)
          }
          const rejected = rejectedLinkCode(err)
          return {
            ok: false,
            message: linkFailureMessage(project.name),
            createdProject: project,
            ...(rejected ? { linkRejected: true, linkRejectedCode: rejected } : {}),
          }
        }
        clearUnlinkedProject(queryClient, meId ?? '', spaceId, accountId, project.id)
        return { ok: true, project }
      }

      // 応答の処理（結果不明なら、確認の開始）が済んだあとに外す
      return trackCreatingProject(queryClient, meId ?? '', spaceId, accountId, run())
    },
    [orgId, spaceId, accountId, meId, queryClient, linkProject, readList, confirmedRows, refreshCandidates]
  )

  return {
    links,
    pendingIds,
    isPending,
    isLoadingError,
    refetch,
    error: error ?? null,
    isCheckingCandidates,
    isCandidatesCheckFailed,
    recheckCandidates,
    unlinkedProject,
    isRelinking,
    readUnlinkedProject,
    discardUnlinked,
    linkProject,
    unlinkProject,
    createProjectAndLink,
  }
}

/** LeftNav が読む、組織内の結びつき 1 行（プロジェクトの下に「取引先: 〇〇」を出す） */
export interface AccountProjectOrgRow {
  id: string
  /** 取引先がある営業の space */
  spaceId: string
  accountId: string
  projectSpaceId: string
  /** 取引先の名前（取れなかったときは空） */
  accountName: string
}

interface OrgRowRaw {
  id: string
  created_at: string
  space_id: string
  account_id: string
  project_space_id: string
  crm_accounts: { name: string | null } | Array<{ name: string | null }> | null
}

async function fetchProjectRows(supabase: SupabaseClient, orgId: string, projectSpaceId: string): Promise<AccountProjectOrgRow[]> {
  // 取引先への外部キーは名前で指定する（同じ表を指す外部キーが複数あっても、どれを使うか迷わせない）。
  // (org_id, project_space_id) の索引で絞り、1000 件ずつ読む。オフセットだと、ページ間で先頭側の行が消えたとき
  // 後ろの行を取りこぼすため、前ページ末尾の id を起点（カーソル）にする。並びは全件読んだあとに手元で created_at, id にそろえる
  const fetchPage = async (after: string | null) => {
    let query = supabase
      .from(TABLE)
      .select('id, created_at, space_id, account_id, project_space_id, crm_accounts!crm_account_projects_account_fkey(name)')
      .eq('org_id', orgId)
      .eq('project_space_id', projectSpaceId)
      .order('id', { ascending: true })
      .limit(TASKS_PAGE_SIZE)
    if (after !== null) query = query.gt('id', after)
    const res = await query
    if (res.error) throw res.error
    return (res.data ?? []) as unknown as OrgRowRaw[]
  }
  const rows = (await readAllByCursor<OrgRowRaw>(fetchPage, (r) => r.id)).sort(byCreatedAtThenId)
  return rows.map((r) => {
    const account = Array.isArray(r.crm_accounts) ? r.crm_accounts[0] : r.crm_accounts
    return {
      id: r.id,
      spaceId: r.space_id,
      accountId: r.account_id,
      projectSpaceId: r.project_space_id,
      accountName: account?.name ?? '',
    }
  })
}

/**
 * 展開中のプロジェクト 1 件に結んだ取引先を読む（LeftNav が、プロジェクトの下に「取引先: 〇〇」を出す。組織全体は読まない）。
 * - 営業の画面を読めない人は RLS で 0 件になる。呼び出し側は、自分のチェックがある人だけ enabled にして、通信自体を避ける
 * - IDB には載せない（QueryProvider）。今のセッションで取得に成功した結果だけが出る
 * - confirmAfter（基準時刻 epoch）を渡すと、サーバーで読めたと確かめた行だけを rows に返す。
 *   epoch より後に始まって成功した取得の結果だけを使い（キャッシュの値・それより前に始まった取得の結果は使わない）、取得中（同じ epoch 内の invalidate による再取得を含む）・失敗中は空にする。
 *   epoch が進むたびに取り直す（権限が変わって読めなくなった行を、次の取得まで出し続けない）。null の間は何も出さず取りにも行かない。
 *   渡さなければ、キャッシュの値をそのまま返す
 */
export function useCrmAccountProjectsByProject(
  orgId: string | null,
  projectSpaceId: string | null,
  { enabled = true, confirmAfter }: { enabled?: boolean; confirmAfter?: number | null } = {}
) {
  const queryClient = useQueryClient()
  const supabaseRef = useRef<ReturnType<typeof createClient> | null>(null)
  if (supabaseRef.current == null) supabaseRef.current = createClient()
  const supabase = supabaseRef.current as unknown as SupabaseClient

  const active = !!orgId && !!projectSpaceId && enabled
  const queryKey = crmQueryKeys.accountProjectsByProject(orgId ?? '', projectSpaceId ?? '')
  const { data, isPending, isLoadingError, refetch, fetchStatus } = useQuery<AccountProjectOrgRow[]>({
    queryKey,
    queryFn: () => fetchProjectRows(supabase, orgId as string, projectSpaceId as string),
    enabled: active,
  })

  // epoch より後に始まった取得を起こす（進行中の取得が epoch より前に始まったものなら取り消して取り直す）
  const settled = useSettledFetch(queryClient, queryKey)
  useEffect(() => {
    if (!active || confirmAfter == null) return
    void refetchAfter(queryClient, crmQueryKeys.accountProjectsByProject(orgId as string, projectSpaceId as string), confirmAfter, (options) => refetch(options))
  }, [queryClient, active, confirmAfter, orgId, projectSpaceId, refetch])

  // 取得中は出さない（同じ epoch 内の invalidate による再取得でも、前回の成功の結果を出し続けない）。成功して idle に戻ったら、その最新の結果を出す
  const confirmed = confirmAfter != null && fetchStatus === 'idle' && !!settled && settled.ok && settled.start > confirmAfter
  const rows =
    confirmAfter === undefined
      ? (data ?? EMPTY_ORG_ROWS)
      : confirmed
        ? ((settled?.data as AccountProjectOrgRow[] | undefined) ?? EMPTY_ORG_ROWS)
        : EMPTY_ORG_ROWS

  return {
    rows,
    /** 一度も取れていない間だけ true */
    isPending: active && isPending && !data,
    isLoadingError,
  }
}
