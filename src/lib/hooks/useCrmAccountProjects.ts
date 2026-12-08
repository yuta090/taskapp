'use client'

import { useCallback, useMemo, useRef } from 'react'
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/client'
import { collectRemainingPages, TASKS_PAGE_SIZE } from '@/lib/supabase/queries'
import { crmQueryKeys } from '@/lib/crm/queryKeys'
import { localTimestamp } from '@/lib/crm/time'
import { CREATE_PROJECT_UNKNOWN_MESSAGE, createProjectFailureMessage, linkFailureMessage } from '@/lib/crm/accountProjects'
import type { CrmAccountProject, CrmAccountProjectInsert } from '@/types/database'

const TABLE = 'crm_account_projects'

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

/**
 * 確定した書き込み（DB が受けた追加・外し）を、短い間だけ覚えておく。
 * 取得結果を一覧に反映するときは、常に「取得結果 ＋ 確定済みの追加 − 確定済みの外し」で合わせる
 * （書き込みの前に読み始めた取得が、あとから届いて、確定した結果を戻さないため）。
 * QueryClient とキーごとに持つ（フックのインスタンスでなく、画面を移っても残る）
 */
const SETTLED_TTL_MS = 60_000

interface SettledOps {
  adds: Map<string, { row: CrmAccountProject; at: number }>
  removes: Map<string, number>
}

const settledByClient = new WeakMap<QueryClient, Map<string, SettledOps>>()

function settledOpsFor(client: QueryClient, key: readonly unknown[]): SettledOps {
  let byKey = settledByClient.get(client)
  if (!byKey) {
    byKey = new Map()
    settledByClient.set(client, byKey)
  }
  const id = JSON.stringify(key)
  let ops = byKey.get(id)
  if (!ops) {
    ops = { adds: new Map(), removes: new Map() }
    byKey.set(id, ops)
  }
  const now = Date.now()
  for (const [k, v] of ops.adds) if (now - v.at > SETTLED_TTL_MS) ops.adds.delete(k)
  for (const [k, at] of ops.removes) if (now - at > SETTLED_TTL_MS) ops.removes.delete(k)
  return ops
}

function recordSettledAdd(client: QueryClient, key: readonly unknown[], row: CrmAccountProject) {
  const ops = settledOpsFor(client, key)
  ops.removes.delete(row.id)
  ops.adds.set(row.id, { row, at: Date.now() })
}

function recordSettledRemove(client: QueryClient, key: readonly unknown[], id: string) {
  const ops = settledOpsFor(client, key)
  ops.adds.delete(id)
  ops.removes.set(id, Date.now())
}

function isSettledRemoved(client: QueryClient, key: readonly unknown[], id: string): boolean {
  return settledOpsFor(client, key).removes.has(id)
}

/** 取得結果 ＋ 確定済みの追加 − 確定済みの外し */
function applySettled(client: QueryClient, key: readonly unknown[], fetched: CrmAccountProject[]): CrmAccountProject[] {
  const ops = settledOpsFor(client, key)
  if (ops.adds.size === 0 && ops.removes.size === 0) return fetched
  const kept = fetched.filter((r) => !ops.removes.has(r.id))
  const extra: CrmAccountProject[] = []
  for (const { row } of ops.adds.values()) {
    if (kept.some((r) => r.id === row.id || r.project_space_id === row.project_space_id)) continue
    extra.push(row)
  }
  return extra.length === 0 && kept.length === fetched.length ? fetched : [...kept, ...extra]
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
    queryFn: async () => applySettled(queryClient, queryKey, await fetchLinks(supabase, spaceId, accountId)),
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

  // 書く前に、通信中の取得を止める（遅れて届いた古い一覧で、書いた結果を上書きさせない）。
  // 戻り値は「一覧をまだ一度も読めていなかったか」。最初の読み込みを止めたときは書き終えたあとに取り直す
  const cancelInFlightList = useCallback(async (): Promise<boolean> => {
    const neverLoaded = queryClient.getQueryState(queryKey)?.data === undefined
    await queryClient.cancelQueries({ queryKey })
    return neverLoaded
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queryClient, spaceId, accountId])
  // 書き込みの返事が来たとき、いま走っている取得を止める。その取得は書き込みが DB に入る前に始まっていて、
  // 古い一覧を持って返事のあとに届き、確定した結果（結んだ行・外した行）を戻してしまうため。戻り値は「止めた取得があったか」
  const cancelRunningFetch = useCallback(async (): Promise<boolean> => {
    const running = queryClient.isFetching({ queryKey }) > 0
    if (running) await queryClient.cancelQueries({ queryKey })
    return running
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queryClient, spaceId, accountId])
  const markListStale = useCallback(
    (refetchNow: boolean) => queryClient.invalidateQueries({ queryKey, refetchType: refetchNow ? 'active' : 'none' }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queryClient, spaceId, accountId]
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

  // 結んだ結果が分からないとき、DB の一覧を読んで、同じ取引先とプロジェクトの組があるか確かめる。あれば、そのプロジェクトの行だけを
  // 手元の一覧へ取り込む（照合の取得は待つ間に古くなるので、一覧全体は置き換えない。別の確定行を消さず、外した行も戻さない）。
  // 読めなかったときは「無かった」と同じに扱う（呼び出し側が元のエラーを返す）
  const confirmLinked = useCallback(
    async (projectSpaceId: string, optimisticId: string): Promise<boolean> => {
      try {
        const fetched = await fetchLinks(supabase, spaceId, accountId)
        const found = fetched.find((r) => r.project_space_id === projectSpaceId)
        if (!found) return false
        await cancelRunningFetch()
        // 照合の間に外されていたら、取り込まない（外した行は復活させない）
        if (isSettledRemoved(queryClient, queryKey, found.id)) return true
        recordSettledAdd(queryClient, queryKey, found)
        patchList((rows) => {
          // 楽観行の位置に DB の行を置く（楽観行が無ければ末尾）。同じプロジェクトの行は 1 つにする
          const hadOptimistic = rows.some((r) => r.id === optimisticId)
          const rest = rows.filter((r) => r.id !== found.id && r.project_space_id !== projectSpaceId || r.id === optimisticId)
          return hadOptimistic ? rest.map((r) => (r.id === optimisticId ? found : r)) : [...rest, found]
        })
        return true
      } catch {
        return false
      }
    },
    // queryKey は spaceId・accountId から決まる
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queryClient, supabase, spaceId, accountId, cancelRunningFetch, patchList]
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

      const neverLoaded = await cancelInFlightList()
      patchList((rows) => [...rows, optimistic])

      let created: unknown
      try {
        const { data: createdRow, error: err } = await supabase.from(TABLE).insert(payload).select('*').single()
        if (err) throw err
        created = createdRow
      } catch (err) {
        // 応答が無い・一意制約違反は、DB に入ったかどうか分からない（入ったあとに応答を失った・別の画面で先に結んだ）。
        // DB の一覧を見て、同じ取引先とプロジェクトの組があれば成功として扱う（結び直しで同じ失敗を繰り返さない）
        if (isUnknownLinkOutcome(err) && (await confirmLinked(projectSpaceId, id))) {
          void markOrgStale(projectSpaceId)
          return
        }
        // エラー返却も通信の例外も同じ。楽観行を戻し、最初の読み込みを止めていたなら取り直す（空配列を確定させない）
        patchList((rows) => rows.filter((r) => r.id !== id))
        void markListStale(neverLoaded)
        throw toError(err, 'プロジェクトを結べませんでした')
      }

      const serverOwned = pickServerOwned(created as CrmAccountProject | null)
      const settled: CrmAccountProject = { ...payload, ...optimistic, ...serverOwned }
      delete (settled as CachedLink).__pending
      // 書き込みが DB に入る前に始まった取得は止めてから、確定した結果を反映する（止めた分は、確定のあとで取り直す）
      const cancelled = await cancelRunningFetch()
      // 返事を待つ間に取り直しが走ると楽観行は消えている。そのときは取り直して新しい行を見せる
      const stillCached = readList().some((r) => r.id === id)
      // 確定した追加として覚え、取得結果が先に届いて行が消えていても戻す（以後の取得にも「結んだ」ことを反映する）
      recordSettledAdd(queryClient, queryKey, settled)
      patchList((rows) =>
        rows.some((r) => r.id === id)
          ? rows.map((r) => {
              if (r.id !== id) return r
              const merged: CachedLink = { ...r, ...serverOwned }
              delete merged.__pending
              return merged
            })
          : [...rows, settled]
      )
      void markListStale(neverLoaded || !stillCached || cancelled)
      void markOrgStale(projectSpaceId)
    },
    // queryKey は spaceId・accountId から決まる
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [spaceId, orgId, accountId, meId, queryClient, supabase, readList, patchList, cancelInFlightList, cancelRunningFetch, confirmLinked, markListStale, markOrgStale]
  )

  const unlinkProject = useCallback(
    async (id: string): Promise<void> => {
      // 追加の返事を待っている行は外せない（delete が先に処理されて 0 行になり、あとから insert が入って食い違うため）
      if ((readList().find((r) => r.id === id) as CachedLink | undefined)?.__pending) throw new Error('追加の反映が済むまで外せません')
      const neverLoaded = await cancelInFlightList()
      const rows = readList()
      const index = rows.findIndex((r) => r.id === id)
      const removed = index >= 0 ? rows[index] : null

      patchList((list) => list.filter((r) => r.id !== id))

      const { data: deleted, error: err } = await supabase.from(TABLE).delete().eq('id', id).select('id')
      if (err) {
        if (removed) {
          // 元の位置へ戻す（別の変更で件数が変わっていても範囲に収める）
          patchList((list) => {
            if (list.some((r) => r.id === id)) return list
            const next = [...list]
            next.splice(Math.min(index, next.length), 0, removed)
            return next
          })
        }
        throw toError(err, '外せませんでした')
      }
      // 0 行の delete は、権限が変わった・先に別の画面で外れた、のどちらか。手元の一覧を DB に合わせて取り直す
      if (Array.isArray(deleted) && deleted.length === 0) {
        void queryClient.invalidateQueries({ queryKey })
      } else {
        // 外す前に始まった取得は止める（外す前の一覧が届いて、外した行が戻らないように）。止めた分は、確定のあとで取り直す
        const cancelled = await cancelRunningFetch()
        // 返事より先に外す前の一覧が届いて行が戻っていたら、確定した外しとして消し直す（以後の取得にも反映する）
        recordSettledRemove(queryClient, queryKey, id)
        patchList((list) => (list.some((r) => r.id === id) ? list.filter((r) => r.id !== id) : list))
        void markListStale(neverLoaded || cancelled)
      }
      void markOrgStale(removed?.project_space_id)
    },
    // queryKey は spaceId・accountId から決まる（readList などが依存で持っている）
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queryClient, supabase, readList, patchList, cancelInFlightList, cancelRunningFetch, markListStale, markOrgStale]
  )

  // 作っている最中の呼び出しは、取引先ごとに持つ（別の取引先の呼び出しに、前の取引先向けの結果を返さない）
  const creatingRef = useRef<Map<string, Promise<CreateProjectAndLinkResult>>>(new Map())

  const createProjectAndLink = useCallback(
    (rawName: string, existing?: { id: string; name: string }): Promise<CreateProjectAndLinkResult> => {
      const inflight = creatingRef.current.get(accountId)
      if (inflight) return inflight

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
            // 本文が読めなくても、ここでは例外にしない（HTTP が成功なら、サーバーでは作られているかもしれない）
            const body = (await res.json().catch(() => null)) as { code?: string; space?: { id?: string; name?: string } } | null
            if (!res.ok) {
              return { ok: false, message: createProjectFailureMessage(res.status, body?.code) }
            }
            if (!body?.space?.id) {
              // 成功のステータスなのに、本文が途切れた・作った id が無い。作られたか分からないので、応答が無いときと同じに扱う
              void queryClient.invalidateQueries({ queryKey: ['userSpaces'] })
              return { ok: false, message: CREATE_PROJECT_UNKNOWN_MESSAGE }
            }
            project = { id: body.space.id, name: body.space.name ?? name }
          } catch {
            // 応答が無い。サーバーでは作られているかもしれない（作ったあとに応答を失った）ので、space の一覧を取り直して候補に出す。
            // 作成 API は何度呼んでも同じプロジェクトを返す作りではないため、勝手に再送せず、候補から選んで結ぶ案内を返す
            void queryClient.invalidateQueries({ queryKey: ['userSpaces'] })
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
    [orgId, accountId, queryClient, linkProject, readList]
  )

  return {
    links,
    pendingIds,
    isPending: !!spaceId && !!accountId && isPending && !data,
    isLoadingError,
    error: error ?? null,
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
