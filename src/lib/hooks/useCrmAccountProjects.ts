'use client'

import { useCallback, useRef } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/client'
import { crmQueryKeys } from '@/lib/crm/queryKeys'
import { localTimestamp } from '@/lib/crm/time'
import { createProjectFailureMessage, linkFailureMessage } from '@/lib/crm/accountProjects'
import type { CrmAccountProject, CrmAccountProjectInsert } from '@/types/database'

const TABLE = 'crm_account_projects'

// 読み込み中に毎レンダー新しい [] を返すと、呼び出し側の useMemo / useEffect の依存が毎回変わるため共有定数にする
const EMPTY_LINKS: CrmAccountProject[] = []
const EMPTY_ORG_ROWS: AccountProjectOrgRow[] = []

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

function toError(err: unknown, fallback: string): Error {
  return err instanceof Error ? err : new Error((err as { message?: string } | null)?.message ?? fallback)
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
  | { ok: false; message: string }

export interface UseCrmAccountProjectsResult {
  links: CrmAccountProject[]
  /** 一度も取れていない（キャッシュも無い）間だけ true */
  isPending: boolean
  isLoadingError: boolean
  error: Error | null
  /** 取引先に、同じ組織のプロジェクト（space）を結ぶ */
  linkProject: (projectSpaceId: string) => Promise<void>
  /** 結びつきを外す（プロジェクトそのものは消えない） */
  unlinkProject: (id: string) => Promise<void>
  /**
   * 空のプロジェクト（blank）を作って、この取引先に結ぶ。作る最中の 2 回目の呼び出しは、API を呼ばず同じ結果を待つ。
   * 作れたあとは、space の一覧を古くする（LeftNav に出す。結べなかったときも同じ）
   */
  createProjectAndLink: (name: string) => Promise<CreateProjectAndLinkResult>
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
 * - 結んだ・外したあとは、LeftNav が読む組織ごとの一覧も古くする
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
  const markListStale = useCallback(
    (neverLoaded: boolean) => queryClient.invalidateQueries({ queryKey, refetchType: neverLoaded ? 'active' : 'none' }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queryClient, spaceId, accountId]
  )
  // LeftNav の「取引先: 〇〇」は組織ごとの一覧から出す。結んだ・外したら、その一覧を取り直す
  const markOrgStale = useCallback(
    () => queryClient.invalidateQueries({ queryKey: crmQueryKeys.accountProjectsByOrg(orgId) }),
    [queryClient, orgId]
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
      const optimistic: CrmAccountProject = {
        ...payload,
        id,
        created_by: meId,
        updated_by: null,
        created_at: now,
        updated_at: now,
      }

      const neverLoaded = await cancelInFlightList()
      patchList((rows) => [...rows, optimistic])

      const { data: created, error: err } = await supabase.from(TABLE).insert(payload).select('*').single()
      if (err) {
        patchList((rows) => rows.filter((r) => r.id !== id))
        throw toError(err, 'プロジェクトを結べませんでした')
      }

      const serverOwned = pickServerOwned(created as CrmAccountProject | null)
      patchList((rows) => rows.map((r) => (r.id === id ? { ...r, ...serverOwned } : r)))
      void markListStale(neverLoaded)
      void markOrgStale()
    },
    [spaceId, orgId, accountId, meId, supabase, readList, patchList, cancelInFlightList, markListStale, markOrgStale]
  )

  const unlinkProject = useCallback(
    async (id: string): Promise<void> => {
      const neverLoaded = await cancelInFlightList()
      const rows = readList()
      const index = rows.findIndex((r) => r.id === id)
      const removed = index >= 0 ? rows[index] : null

      patchList((list) => list.filter((r) => r.id !== id))

      const { error: err } = await supabase.from(TABLE).delete().eq('id', id)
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
      void markListStale(neverLoaded)
      void markOrgStale()
    },
    [supabase, readList, patchList, cancelInFlightList, markListStale, markOrgStale]
  )

  const creatingRef = useRef<Promise<CreateProjectAndLinkResult> | null>(null)

  const createProjectAndLink = useCallback(
    (rawName: string): Promise<CreateProjectAndLinkResult> => {
      if (creatingRef.current) return creatingRef.current

      const run = async (): Promise<CreateProjectAndLinkResult> => {
        const name = rawName.trim()
        let project: { id: string; name: string }
        try {
          const res = await fetch('/api/spaces/create-with-preset', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name, presetGenre: 'blank', orgId }),
          })
          const body = (await res.json().catch(() => null)) as { code?: string; space?: { id?: string; name?: string } } | null
          if (!res.ok || !body?.space?.id) {
            return { ok: false, message: createProjectFailureMessage(res.status, body?.code) }
          }
          project = { id: body.space.id, name: body.space.name ?? name }
        } catch {
          return { ok: false, message: createProjectFailureMessage(0, null) }
        }

        // 作ったプロジェクトは、結べなくても space の一覧（LeftNav）に出す。useUserSpaces の refetch と同じ無効化
        void queryClient.invalidateQueries({ queryKey: ['userSpaces'] })

        try {
          await linkProject(project.id)
        } catch {
          return { ok: false, message: linkFailureMessage(project.name) }
        }
        return { ok: true, project }
      }

      const promise = run().finally(() => {
        creatingRef.current = null
      })
      creatingRef.current = promise
      return promise
    },
    [orgId, queryClient, linkProject]
  )

  return {
    links,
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

async function fetchOrgRows(supabase: SupabaseClient, orgId: string): Promise<AccountProjectOrgRow[]> {
  // 取引先への外部キーは名前で指定する（同じ表を指す外部キーが複数あっても、どれを使うか迷わせない）
  const { data, error } = await supabase
    .from(TABLE)
    .select('id, space_id, account_id, project_space_id, crm_accounts!crm_account_projects_account_fkey(name)')
    .eq('org_id', orgId)
    .order('created_at', { ascending: true })
    .order('id', { ascending: true })
  if (error) throw error
  return ((data ?? []) as unknown as OrgRowRaw[]).map((r) => {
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
 * 組織内の取引先とプロジェクトの結びつきを、組織ごとに 1 回だけ読む（LeftNav のプロジェクトごとに取りに行かない）。
 * 営業の画面を読めない人は、RLS で 0 件になる。読めない間は何も出さず、キャッシュ（永続）があれば最初から出る。
 */
export function useCrmAccountProjectsByOrg(orgId: string | null, { enabled = true }: { enabled?: boolean } = {}) {
  const supabaseRef = useRef<ReturnType<typeof createClient> | null>(null)
  if (supabaseRef.current == null) supabaseRef.current = createClient()
  const supabase = supabaseRef.current as unknown as SupabaseClient

  const { data, isPending, isLoadingError } = useQuery<AccountProjectOrgRow[]>({
    queryKey: crmQueryKeys.accountProjectsByOrg(orgId ?? ''),
    queryFn: () => fetchOrgRows(supabase, orgId as string),
    enabled: !!orgId && enabled,
  })

  return {
    rows: data ?? EMPTY_ORG_ROWS,
    /** 一度も取れていない間だけ true（キャッシュがあれば false） */
    isPending: !!orgId && enabled && isPending && !data,
    isLoadingError,
  }
}
