'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/client'
import { collectRemainingPages, TASKS_PAGE_SIZE } from '@/lib/supabase/queries'
import { crmQueryKeys } from '@/lib/crm/queryKeys'
import { localTimestamp } from '@/lib/crm/time'
import { CREATE_PROJECT_UNKNOWN_MESSAGE, createProjectFailureMessage, linkFailureMessage } from '@/lib/crm/accountProjects'
import type { CrmAccountProject, CrmAccountProjectInsert } from '@/types/database'

const TABLE = 'crm_account_projects'

const CHECKING_CANDIDATES_MESSAGE = 'プロジェクトの候補を確認しています。確認できてからもう一度お試しください'

// 読み込み中に毎レンダー新しい [] を返すと、呼び出し側の useMemo / useEffect の依存が毎回変わるため共有定数にする
const EMPTY_LINKS: CrmAccountProject[] = []
const EMPTY_ORG_ROWS: AccountProjectOrgRow[] = []
const EMPTY_IDS: ReadonlySet<string> = new Set()

/**
 * キャッシュに入れる行。楽観的に足して DB の返事をまだ待っている行だけ __pending を持つ
 * （フックのインスタンスでなく QueryClient 側で持つので、画面を移って同じ取引先を開き直しても外せない）
 */
type CachedLink = CrmAccountProject & { __pending?: true }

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

function toError(err: unknown, fallback: string): Error {
  return err instanceof Error ? err : new Error((err as { message?: string } | null)?.message ?? fallback)
}

/** 作る API が 502・503・504 を返した。ゲートウェイが返したもので、作ったあとだったかもしれない（結果が分からない） */
function isGatewayStatus(status: number): boolean {
  return status === 502 || status === 503 || status === 504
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
  | { ok: false; message: string; createdProject?: { id: string; name: string } }

export interface UseCrmAccountProjectsResult {
  links: CrmAccountProject[]
  /** 楽観的に足して、DB に入るのをまだ待っている行の id（この間は外せない。フックを作り直しても残る） */
  pendingIds: ReadonlySet<string>
  /** 一度も取れていない（キャッシュも無い）間だけ true */
  isPending: boolean
  isLoadingError: boolean
  error: Error | null
  /**
   * 作ったかどうか分からない失敗のあと、space の候補を取り直している間（取り直しが成功するまで）true。
   * この間は「作る」を押せなくする（候補に作ったプロジェクトが出るのを待たずに作り直すと、二重に作ってしまう）
   */
  isCheckingCandidates: boolean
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

async function fetchLinks(supabase: SupabaseClient, spaceId: string, accountId: string): Promise<CrmAccountProject[]> {
  const { data, error } = await supabase
    .from(TABLE)
    .select('*')
    .eq('space_id', spaceId)
    .eq('account_id', accountId)
    .order('created_at', { ascending: true })
    .order('id', { ascending: true })
  if (error) throw error
  return (data ?? []) as CrmAccountProject[]
}

/**
 * 取引先 1 件のプロジェクトの結びつきを読む。
 * - 取引先ごとに数件なので、space 全件ではなく開いた取引先の分だけ取る（ページングなし）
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

  const { data, isPending, isLoadingError, error } = useQuery<CrmAccountProject[]>({
    queryKey,
    queryFn: () => fetchLinks(supabase, spaceId, accountId),
    enabled: enabled && !!spaceId && !!accountId,
  })

  const links = data ?? EMPTY_LINKS

  // 楽観的に足して、DB の返事をまだ待っている行（画面で「外す」を止める用）。キャッシュの行の印から出す
  const pendingIds = useMemo<ReadonlySet<string>>(() => {
    const ids = links.filter((r) => (r as CachedLink).__pending).map((r) => r.id)
    return ids.length === 0 ? EMPTY_IDS : new Set(ids)
  }, [links])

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

  // 結んだ結果が分からないとき、DB の一覧を読んで、同じ取引先とプロジェクトの組があればその行を返す。
  // 読めなかったときは「無かった」と同じに扱う（呼び出し側が元のエラーを返す）
  const findLinked = useCallback(
    async (projectSpaceId: string): Promise<CrmAccountProject | null> => {
      try {
        const fetched = await fetchLinks(supabase, spaceId, accountId)
        return fetched.find((r) => r.project_space_id === projectSpaceId) ?? null
      } catch {
        return null
      }
    },
    [supabase, spaceId, accountId]
  )

  const linkProject = useCallback(
    async (projectSpaceId: string): Promise<void> => {
      if (readList().some((r) => r.project_space_id === projectSpaceId)) throw new Error('このプロジェクトはすでに結んであります')

      const id = crypto.randomUUID()
      const now = localTimestamp()
      const payload: CrmAccountProjectInsert = {
        id,
        space_id: spaceId,
        org_id: orgId,
        account_id: accountId,
        project_space_id: projectSpaceId,
      }
      const optimistic: CachedLink = {
        ...payload,
        id,
        created_by: meId,
        updated_by: null,
        created_at: now,
        updated_at: now,
        __pending: true,
      }

      await cancelInFlightList()
      patchList((rows) => [...rows, optimistic])

      let created: unknown
      try {
        const { data: createdRow, error: err } = await supabase.from(TABLE).insert(payload).select('*').single()
        if (err) throw err
        created = createdRow
      } catch (err) {
        // 応答が無い・一意制約違反は、DB に入ったかどうか分からない（入ったあとに応答を失った・別の画面で先に結んだ）。
        // DB の一覧を見て、同じ取引先とプロジェクトの組があれば成功として扱う（結び直しで同じ失敗を繰り返さない）
        const found = isUnknownLinkOutcome(err) ? await findLinked(projectSpaceId) : null
        if (found) {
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
      delete (settled as CachedLink).__pending
      // 返事を待つ間に取り直しが走って楽観行が消えていても、確定した行を足す
      await settleWrite((rows) => placeRow(rows, id, settled))
      void markOrgStale(projectSpaceId)
    },
    [spaceId, orgId, accountId, meId, supabase, readList, patchList, cancelInFlightList, findLinked, settleWrite, markOrgStale]
  )

  const unlinkProject = useCallback(
    async (id: string): Promise<void> => {
      // 追加の返事を待っている行は外せない（delete が先に処理されて 0 行になり、あとから insert が入って食い違うため）
      if ((readList().find((r) => r.id === id) as CachedLink | undefined)?.__pending) throw new Error('追加の反映が済むまで外せません')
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
    [supabase, readList, patchList, cancelInFlightList, settleWrite, markOrgStale]
  )

  // 作ったかどうか分からない失敗のあと、space の候補（['userSpaces']）を取り直し、成功するまで「作る」を止める。
  // 取り直しが失敗したままでも解けるよう、どこかで ['userSpaces'] の取得が成功したときにも解く
  // （確認の始めに、先に走っていた取得は取り消してあるので、そのあとに成功した取得は必ず確認の後に始まったもの）
  const [isCheckingCandidates, setIsCheckingCandidates] = useState(false)
  const checkingRef = useRef(false)
  const stopWatchingRef = useRef<(() => void) | null>(null)
  useEffect(
    () => () => {
      stopWatchingRef.current?.()
      stopWatchingRef.current = null
    },
    []
  )
  const checkCandidates = useCallback(async (): Promise<void> => {
    // 取り直せる候補の取得が 1 つも無ければ待つものは無い。次に使われるときに取り直すよう、古くだけしておく
    const refetchable = queryClient.getQueryCache().findAll({ queryKey: ['userSpaces'] }).some((q) => !q.isDisabled() && !!q.options.queryFn)
    if (!refetchable) {
      void queryClient.invalidateQueries({ queryKey: ['userSpaces'] })
      return
    }
    checkingRef.current = true
    setIsCheckingCandidates(true)
    // 初回の取得が走っているときは invalidate だけだと作る前のリクエストを使い回すので、取り消してから取り直す
    await queryClient.cancelQueries({ queryKey: ['userSpaces'] })
    stopWatchingRef.current?.()
    const stop = queryClient.getQueryCache().subscribe((event) => {
      if (event.type !== 'updated' || event.action.type !== 'success' || event.query.queryKey[0] !== 'userSpaces') return
      stop()
      if (stopWatchingRef.current === stop) stopWatchingRef.current = null
      checkingRef.current = false
      setIsCheckingCandidates(false)
    })
    stopWatchingRef.current = stop
    // 取り直しが終わるのは待たない（画面を「作っています」のまま止めない）。失敗した間は止めたまま、あとで取得が成功したとき（上の購読）に解く
    void queryClient.refetchQueries({ queryKey: ['userSpaces'] }).catch(() => {})
  }, [queryClient])

  // 作っている最中の呼び出しは、取引先ごとに持つ（別の取引先の呼び出しに、前の取引先向けの結果を返さない）
  const creatingRef = useRef<Map<string, Promise<CreateProjectAndLinkResult>>>(new Map())

  const createProjectAndLink = useCallback(
    (rawName: string, existing?: { id: string; name: string }): Promise<CreateProjectAndLinkResult> => {
      const inflight = creatingRef.current.get(accountId)
      if (inflight) return inflight
      // 候補を確認している間は作らない（画面でも止めているが、連打・別の経路からも作らせない）。結ぶだけの再試行は止めない
      if (!existing && checkingRef.current) {
        return Promise.resolve({ ok: false, message: CHECKING_CANDIDATES_MESSAGE })
      }

      const run = async (): Promise<CreateProjectAndLinkResult> => {
        const name = rawName.trim()
        let project: { id: string; name: string }
        if (existing) {
          // 作成済みのプロジェクトへ結ぶだけ（再試行）。すでに結んであれば、何もせず成功にする
          project = existing
          if (readList().some((r) => r.project_space_id === project.id)) return { ok: true, project }
        } else {
          try {
            const res = await fetch('/api/spaces/create-with-preset', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ name, presetGenre: 'blank', orgId }),
            })
            // 502・503・504 は、ゲートウェイが返したもの。作ったあとだったかもしれないので、応答が無いときと同じに扱う
            if (isGatewayStatus(res.status)) {
              await checkCandidates()
              return { ok: false, message: CREATE_PROJECT_UNKNOWN_MESSAGE }
            }
            // 本文が読めなくても、ここでは例外にしない（HTTP が成功なら、サーバーでは作られているかもしれない）
            const body = (await res.json().catch(() => null)) as { code?: string; space?: { id?: string; name?: string } } | null
            if (!res.ok) {
              return { ok: false, message: createProjectFailureMessage(res.status, body?.code) }
            }
            if (!body?.space?.id) {
              // 成功のステータスなのに、本文が途切れた・作った id が無い。作られたか分からないので、応答が無いときと同じに扱う
              await checkCandidates()
              return { ok: false, message: CREATE_PROJECT_UNKNOWN_MESSAGE }
            }
            project = { id: body.space.id, name: body.space.name ?? name }
          } catch {
            // 応答が無い。サーバーでは作られているかもしれない（作ったあとに応答を失った）ので、space の一覧を取り直して候補に出す。
            // 作成 API は何度呼んでも同じプロジェクトを返す作りではないため、勝手に再送せず、候補から選んで結ぶ案内を返す。
            // 取り直しが成功するまで「作る」は押せない
            await checkCandidates()
            return { ok: false, message: CREATE_PROJECT_UNKNOWN_MESSAGE }
          }

          // 作ったプロジェクトは、結べなくても space の一覧（LeftNav）に出す。useUserSpaces の refetch と同じ無効化
          void queryClient.invalidateQueries({ queryKey: ['userSpaces'] })
        }

        try {
          await linkProject(project.id)
        } catch {
          return { ok: false, message: linkFailureMessage(project.name), createdProject: project }
        }
        return { ok: true, project }
      }

      const promise = run().finally(() => {
        creatingRef.current.delete(accountId)
      })
      creatingRef.current.set(accountId, promise)
      return promise
    },
    [orgId, accountId, queryClient, linkProject, readList, checkCandidates]
  )

  return {
    links,
    pendingIds,
    isPending: !!spaceId && !!accountId && isPending && !data,
    isLoadingError,
    error: error ?? null,
    isCheckingCandidates,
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
  space_id: string
  account_id: string
  project_space_id: string
  crm_accounts: { name: string | null } | Array<{ name: string | null }> | null
}

async function fetchProjectRows(supabase: SupabaseClient, orgId: string, projectSpaceId: string): Promise<AccountProjectOrgRow[]> {
  // 取引先への外部キーは名前で指定する（同じ表を指す外部キーが複数あっても、どれを使うか迷わせない）。
  // (org_id, project_space_id) の索引で絞り、1000 件ずつ range で読む（API の既定の上限を超えても欠けない）
  const fetchPage = (from: number, to: number) =>
    supabase
      .from(TABLE)
      .select('id, space_id, account_id, project_space_id, crm_accounts!crm_account_projects_account_fkey(name)')
      .eq('org_id', orgId)
      .eq('project_space_id', projectSpaceId)
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .range(from, to)
      .then((res) => ({ data: (res.data ?? null) as unknown as OrgRowRaw[] | null, error: res.error }))

  const first = await fetchPage(0, TASKS_PAGE_SIZE - 1)
  if (first.error) throw first.error
  const rows = await collectRemainingPages<OrgRowRaw>(first.data ?? [], fetchPage, TASKS_PAGE_SIZE)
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
 */
export function useCrmAccountProjectsByProject(
  orgId: string | null,
  projectSpaceId: string | null,
  { enabled = true }: { enabled?: boolean } = {}
) {
  const supabaseRef = useRef<ReturnType<typeof createClient> | null>(null)
  if (supabaseRef.current == null) supabaseRef.current = createClient()
  const supabase = supabaseRef.current as unknown as SupabaseClient

  const active = !!orgId && !!projectSpaceId && enabled
  const { data, isPending, isLoadingError } = useQuery<AccountProjectOrgRow[]>({
    queryKey: crmQueryKeys.accountProjectsByProject(orgId ?? '', projectSpaceId ?? ''),
    queryFn: () => fetchProjectRows(supabase, orgId as string, projectSpaceId as string),
    enabled: active,
  })

  return {
    rows: data ?? EMPTY_ORG_ROWS,
    /** 一度も取れていない間だけ true */
    isPending: active && isPending && !data,
    isLoadingError,
  }
}
