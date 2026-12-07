'use client'

import { useCallback, useMemo, useRef, useSyncExternalStore } from 'react'
import { hashKey, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/client'
import { crmQueryKeys } from '@/lib/crm/queryKeys'
import type { SavedViewFilters, SavedViewSobject } from '@/lib/crm/savedViews'
import type { CrmSavedView } from '@/types/database'

// 読み込み中に毎レンダー新しい [] を返すと、呼び出し側の useMemo の依存が毎回変わるため共有定数にする
const EMPTY_VIEWS: CrmSavedView[] = []

export interface UseCrmSavedViewsOptions {
  spaceId: string
  orgId: string
  /** 本人の id。分からない間（null）は読まない */
  meId: string | null
  sobject: SavedViewSobject
  /** false の間は取りに行かない。既定 true */
  enabled?: boolean
}

export interface UseCrmSavedViewsResult {
  /** その種類の自分の見方（名前順） */
  views: CrmSavedView[]
  /** 読み込みの途中の間 true（その間は保存させない。失敗したら false になり isLoadingError が立つ） */
  isLoading: boolean
  /** 最後の読み込み（読み直しを含む）が失敗した間 true（「まだありません」と見分け、保存させない） */
  isLoadingError: boolean
  /** 読み直す（読み込みに失敗したあとの「読み直す」） */
  refetch: () => Promise<unknown>
  /** 作る。DB が決める id が要るので、返ってきてから一覧に足し、読み直す（失敗は例外） */
  createView: (name: string, filters: SavedViewFilters) => Promise<CrmSavedView>
  /** 今の条件で上書きする。先に画面へ反映する。同じ行への書き込みは 1 本ずつ送り、全部終わったら DB が受けた値にそろえる。0 件なら外したまま（どちらも例外） */
  updateViewFilters: (id: string, filters: SavedViewFilters) => Promise<void>
  /** 消す。先に画面から消す。同じ行の上書きのあとに送り、失敗したら DB が受けた値で戻す。0 件なら外したまま（どちらも例外） */
  deleteView: (id: string) => Promise<void>
}

async function fetchViews(supabase: SupabaseClient, spaceId: string, userId: string): Promise<CrmSavedView[]> {
  // RLS でも自分の行しか見えないが、条件にも入れて索引（space_id, user_id, ...）を使う
  const { data, error } = await supabase
    .from('crm_saved_views')
    .select('*')
    .eq('space_id', spaceId)
    .eq('user_id', userId)
  if (error) throw error
  return (data ?? []) as CrmSavedView[]
}

const byName = (a: CrmSavedView, b: CrmSavedView) => a.name.localeCompare(b.name, 'ja')

/** 1 行への書き込みの途中の状態。最後の 1 本が終わったら、画面をこの行（DB が受けた値）にそろえる */
interface RowWrites {
  pending: number
  /** DB が最後に受けた行（書き込みを始めた時点の行から始まる） */
  confirmed: CrmSavedView
  deleted: boolean
  /** 画面に出している値（楽観更新の最新。null は消した）。途中で読み直した一覧にも重ねる */
  shown: CrmSavedView | null
  /** 前の書き込みが終わってから次を送るための鎖 */
  chain: Promise<unknown>
}

/**
 * 行ごとの書き込みの途中の状態。QueryClient ごとに持つ（一覧を開き直してフックが作り直されても、
 * 前の書き込みが終わるまで次を送らないため）。キーは space・本人・行
 */
const writesByClient = new WeakMap<QueryClient, Map<string, RowWrites>>()

function writesFor(queryClient: QueryClient): Map<string, RowWrites> {
  let writes = writesByClient.get(queryClient)
  if (!writes) {
    writes = new Map()
    writesByClient.set(queryClient, writes)
  }
  return writes
}

/**
 * 最後の読み込み（読み直しを含む）が失敗したままか。QueryClient ごと・キーごとに持つ。
 * TanStack Query の isError は楽観更新の setQueryData でも解けるので、キャッシュの出来事から
 * 「読み込みの失敗」と「読み込みの結果がキャッシュに入った（setQueryData でない成功）」だけを拾う。
 * 止めた読み込みの応答は成功として入らないので、遅れて届いても失敗を消さない。
 * 購読は QueryClient ごとに 1 本で、画面を離れている間の読み込みの結果も拾う。キャッシュから消えたキーは捨てる
 */
interface LoadFailedStore {
  failed: Map<string, boolean>
  listeners: Set<() => void>
}

const loadFailedByClient = new WeakMap<QueryClient, LoadFailedStore>()

function loadFailedFor(queryClient: QueryClient): LoadFailedStore {
  let store = loadFailedByClient.get(queryClient)
  if (!store) {
    const created: LoadFailedStore = { failed: new Map(), listeners: new Set() }
    store = created
    loadFailedByClient.set(queryClient, created)
    queryClient.getQueryCache().subscribe((event) => {
      if (!isSavedViewsKey(event.query.queryKey)) return
      const hash = event.query.queryHash
      // キャッシュから消したあとに古いクエリの出来事が遅れて届くことがある。今キャッシュにあるクエリの出来事だけ拾う
      if (event.type !== 'removed' && queryClient.getQueryCache().get(hash) !== event.query) return
      if (event.type === 'removed') created.failed.delete(hash)
      else if (event.type === 'updated' && event.action.type === 'error') created.failed.set(hash, true)
      else if (event.type === 'updated' && event.action.type === 'success' && !event.action.manual) created.failed.set(hash, false)
      else return
      for (const listener of created.listeners) listener()
    })
  }
  return store
}

/** 保存する見方の一覧のキーか（['crm', 'saved-views', ...]） */
const isSavedViewsKey = (key: readonly unknown[]) => key[0] === 'crm' && key[1] === 'saved-views'

function useLoadFailed(queryClient: QueryClient, queryKey: readonly unknown[]): boolean {
  const hash = hashKey(queryKey)
  const store = loadFailedFor(queryClient)
  const subscribe = useCallback(
    (onChange: () => void) => {
      store.listeners.add(onChange)
      return () => {
        store.listeners.delete(onChange)
      }
    },
    [store]
  )
  const getSnapshot = useCallback(() => {
    const known = store.failed.get(hash)
    if (known !== undefined) return known
    return queryClient.getQueryCache().get(hash)?.state.status === 'error'
  }, [queryClient, store, hash])
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

const writesPrefix = (spaceId: string, userId: string) => `${spaceId}\u0000${userId}\u0000`

/** 読み直した一覧に、書き込みの途中の行の画面の値を重ねる（別の行の書き込みのあとの読み直しで、途中の変更を戻さない） */
function overlayPending(rows: CrmSavedView[], writes: Map<string, RowWrites>, prefix: string): CrmSavedView[] {
  let out = rows
  for (const [key, w] of writes) {
    if (!key.startsWith(prefix)) continue
    const id = key.slice(prefix.length)
    const shown = w.shown
    out = shown ? out.map((r) => (r.id === id ? shown : r)) : out.filter((r) => r.id !== id)
  }
  return out
}

/** 消した件数が 0 件だった（もう無い・RLS で消せない）ときの例外 */
export class SavedViewNotDeletedError extends Error {
  constructor() {
    super('見方を消せませんでした')
    this.name = 'SavedViewNotDeletedError'
  }
}

/** 上書きした件数が 0 件だった（別のタブで消した・RLS で書けない）ときの例外 */
export class SavedViewNotUpdatedError extends Error {
  constructor() {
    super('見方を上書きできませんでした')
    this.name = 'SavedViewNotUpdatedError'
  }
}

/**
 * 一覧の保存する見方（自分の分だけ）。space の全種類を 1 回で読み、種類で絞って返す。
 * 読めるのも書けるのも、その space の CRM を読める人の自分の行だけ（DB の RLS が確かめる）。
 */
export function useCrmSavedViews({ spaceId, orgId, meId, sobject, enabled = true }: UseCrmSavedViewsOptions): UseCrmSavedViewsResult {
  const queryClient = useQueryClient()

  const supabaseRef = useRef<ReturnType<typeof createClient> | null>(null)
  if (supabaseRef.current == null) supabaseRef.current = createClient()
  const supabase = supabaseRef.current as unknown as SupabaseClient

  const userId = meId ?? ''
  const queryKey = useMemo(() => crmQueryKeys.savedViews(spaceId, userId), [spaceId, userId])

  const { data, isPending, refetch: refetchQuery } = useQuery<CrmSavedView[]>({
    queryKey,
    queryFn: async () =>
      overlayPending(await fetchViews(supabase, spaceId, userId), writesFor(queryClient), writesPrefix(spaceId, userId)),
    enabled: enabled && !!spaceId && !!meId,
  })

  const all = meId ? (data ?? EMPTY_VIEWS) : EMPTY_VIEWS
  const views = useMemo(() => all.filter((v) => v.sobject === sobject).sort(byName), [all, sobject])
  // 最初の読み込みだけでなく読み直しの失敗も含める（空の一覧が残っていても「まだありません」と見せて保存させない）。
  const failed = useLoadFailed(queryClient, queryKey)
  // 読み直しを続けて押しても、進んでいる読み込みを止めずに待つ（止めても Supabase への通信は続くので無駄になる）
  const refetch = useCallback(() => refetchQuery({ cancelRefetch: false }), [refetchQuery])
  const isLoadingError = !!meId && failed
  const isLoading = !!meId && isPending && !failed

  const patchList = useCallback(
    (updater: (rows: CrmSavedView[]) => CrmSavedView[]) => {
      queryClient.setQueryData<CrmSavedView[]>(queryKey, (old) => updater(old ?? EMPTY_VIEWS))
    },
    [queryClient, queryKey]
  )

  const createView = useCallback(
    async (name: string, filters: SavedViewFilters): Promise<CrmSavedView> => {
      const { data: row, error } = await supabase
        .from('crm_saved_views')
        .insert({ space_id: spaceId, org_id: orgId, sobject, name, filters })
        .select('*')
        .single()
      if (error) throw error
      const created = row as CrmSavedView
      // 読めている一覧にはすぐ足す。そのうえで読み直す（読み込みの途中だったときは、その読み込みが作る前の一覧を
      // 返しうるので止めてから読み直す。まだ一度も読めていない間の読み込みは、止めないと読み直しに相乗りされる）
      if (queryClient.getQueryData(queryKey)) {
        patchList((rows) => (rows.some((r) => r.id === created.id) ? rows : [...rows, created]))
      }
      await queryClient.cancelQueries({ queryKey })
      void queryClient.invalidateQueries({ queryKey })
      return created
    },
    [orgId, patchList, queryClient, queryKey, sobject, spaceId, supabase]
  )

  const runWrite = useCallback(
    async (id: string, next: (row: CrmSavedView) => CrmSavedView | null, send: (w: RowWrites) => Promise<void>) => {
      await queryClient.cancelQueries({ queryKey })
      const writes = writesFor(queryClient)
      const writeKey = writesPrefix(spaceId, userId) + id
      let w = writes.get(writeKey)
      if (!w) {
        const row = queryClient.getQueryData<CrmSavedView[]>(queryKey)?.find((r) => r.id === id)
        if (!row) return
        w = { pending: 0, confirmed: row, deleted: false, shown: row, chain: Promise.resolve() }
        writes.set(writeKey, w)
      }
      const state = w
      state.pending += 1
      const shown = state.shown ? next(state.shown) : null
      state.shown = shown
      patchList((rows) => (shown ? rows.map((r) => (r.id === id ? shown : r)) : rows.filter((r) => r.id !== id)))
      const run = state.chain.then(() => send(state))
      state.chain = run.catch(() => undefined)
      try {
        await run
      } finally {
        state.pending -= 1
        if (state.pending === 0) {
          // 途中の読み直し（作成後など）は書き込みが DB に入る前の一覧を返しうるので止める。
          // 止めるのを待つ間に同じ行の書き込みが足されたら、そちらが終わったときにそろえる
          await queryClient.cancelQueries({ queryKey })
        }
        if (state.pending === 0 && writes.get(writeKey) === state) {
          writes.delete(writeKey)
          // 画面を DB が受けた値にそろえる（消えたなら消したまま・消すのが失敗したなら戻す）
          const confirmed = state.confirmed
          patchList((rows) => {
            if (state.deleted) return rows.filter((r) => r.id !== id)
            return rows.some((r) => r.id === id) ? rows.map((r) => (r.id === id ? confirmed : r)) : [...rows, confirmed]
          })
          // 書き込みが落ち着いた DB から読み直す
          void queryClient.invalidateQueries({ queryKey })
        }
      }
    },
    [patchList, queryClient, queryKey, spaceId, userId]
  )

  const updateViewFilters = useCallback(
    (id: string, filters: SavedViewFilters): Promise<void> =>
      runWrite(
        id,
        (row) => ({ ...row, filters }),
        async (state) => {
          const { data: row, error } = await supabase
            .from('crm_saved_views')
            .update({ filters })
            .eq('id', id)
            .select('*')
            .maybeSingle()
          if (error) throw error
          if (!row) {
            // RLS で書けないときもエラーにならず 0 件になる。もう無いか見えない行なので、すぐ一覧から外して知らせる
            // （後ろに上書きが並んでいても、それが終わるまで保存されていない条件を選ばせない）
            state.deleted = true
            state.shown = null
            // 途中の読み直しは、この行を重ねた古い一覧を入れうるので止めてから外す
            await queryClient.cancelQueries({ queryKey })
            patchList((rows) => rows.filter((r) => r.id !== id))
            throw new SavedViewNotUpdatedError()
          }
          // 後ろの上書きが通ったら（権限が戻ったなど）、DB が返した行で戻す
          state.deleted = false
          state.confirmed = row as CrmSavedView
        }
      ),
    [patchList, queryClient, queryKey, runWrite, supabase]
  )

  const deleteView = useCallback(
    (id: string): Promise<void> =>
      runWrite(
        id,
        () => null,
        async (state) => {
          // RLS で消せないときはエラーにならず 0 件になるので、件数で確かめる
          const { error, count } = await supabase.from('crm_saved_views').delete({ count: 'exact' }).eq('id', id)
          if (error) throw error
          if (count === 0) {
            // もう無いか見えない行。戻しても使えないので一覧から外したまま、消せなかったことは知らせる
            state.deleted = true
            throw new SavedViewNotDeletedError()
          }
          state.deleted = true
        }
      ),
    [runWrite, supabase]
  )

  return useMemo(
    () => ({ views, isLoading, isLoadingError, refetch, createView, updateViewFilters, deleteView }),
    [views, isLoading, isLoadingError, refetch, createView, updateViewFilters, deleteView]
  )
}
