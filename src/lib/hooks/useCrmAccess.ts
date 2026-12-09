'use client'

import { useCallback, useRef } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/client'
import { getCachedUser } from '@/lib/supabase/cached-auth'
import { readAllByCursor } from '@/lib/supabase/cursorPages'
import { TASKS_PAGE_SIZE } from '@/lib/supabase/queries'
import { crmQueryKeys } from '@/lib/crm/queryKeys'
import { beginSelfAccessChange, endSelfAccessChange, releaseSelfAccessHold } from '@/lib/crm/accountProjectsStore'
import { getFetchTracker } from '@/lib/crm/fetchTracker'
import type { CrmAccessLevel } from '@/lib/crm/access'

/** 自分のチェック 1 行（組織内のすべての space ぶんを 1 回で取る） */
export interface CrmMyAccessRow {
  space_id: string
  can_write: boolean
}

/** space のチェック 1 行（付けられる人が設定の節で見る） */
export interface CrmAccessRow {
  space_id: string
  org_id: string
  user_id: string
  can_write: boolean
}

// 読み込み中に毎レンダー新しい [] を返すと、呼び出し側の useMemo / useEffect の依存が毎回変わるため共有定数にする
const EMPTY_MINE: CrmMyAccessRow[] = []
const EMPTY_ROWS: CrmAccessRow[] = []

function errorOf(err: unknown, fallback: string): Error {
  if (err instanceof Error) return err
  const message = (err as { message?: string } | null)?.message
  return new Error(message || fallback)
}

/** 自分のチェックの一覧から、この space で見られるか・編集できるか（DB の app_can_read_crm / app_can_write_crm に対応） */
export function selectMyAccess(
  rows: readonly CrmMyAccessRow[] | undefined,
  spaceId: string | null | undefined
): { canRead: boolean; canWrite: boolean } {
  const row = spaceId ? rows?.find((r) => r.space_id === spaceId) : undefined
  return { canRead: !!row, canWrite: !!row?.can_write }
}

interface MineOptions {
  /** 許可リストに入っていない組織では取りに行かない */
  enabled?: boolean
  /**
   * 開いたとき・タブに戻ったときに必ず取り直す（マイタスクの「営業の ToDo」の欄。チェックを付けてもらった space の分を
   * すぐ出すため）。営業の画面・LeftNav は既定の取り直し方のまま
   */
  refreshOnOpen?: boolean
  /**
   * 開いたときとタブに戻ったときの取り直しを、呼び出し側が自分で行う（マウント時・フォーカス復帰の自動取得をしない）。
   * 手元の値があるときに、自動取得と呼び出し側の取り直しの 2 回が飛ぶのを避ける。進行中の古い取得に相乗りしないよう、
   * 呼び出し側が「きっかけより後に始まった取得」だけを使う（fetchTracker の refetchAfter）
   */
  fetchOnMountByCaller?: boolean
}

/**
 * 自分のチェック（この組織のすべての space ぶん）。
 * LeftNav の「営業」の入口と、営業の画面の「権限がありません」の出し分けに使う。
 * 取引先の読み込みはこれを待たない（権限が無ければ RLS が 0 件を返す）。
 */
export function useCrmAccessMine(
  orgId: string | null,
  { enabled = true, refreshOnOpen = false, fetchOnMountByCaller = false }: MineOptions = {}
) {
  const supabaseRef = useRef<ReturnType<typeof createClient> | null>(null)
  if (supabaseRef.current == null) supabaseRef.current = createClient()
  const supabase = supabaseRef.current as unknown as SupabaseClient

  const { data, dataUpdatedAt, isPending, isLoadingError, isError, fetchStatus, refetch } = useQuery<CrmMyAccessRow[]>({
    queryKey: crmQueryKeys.accessMine(orgId ?? ''),
    queryFn: async () => {
      const { user } = await getCachedUser(supabase)
      if (!user) throw new Error('ログインが必要です')
      // PostgREST の 1,000 件の上限で切れないよう、space_id のカーソルで全件読む（主キーが (space_id, user_id) で、user_id を絞るので space_id は一意）
      const fetchPage = async (after: string | null) => {
        let query = supabase
          .from('crm_space_access')
          .select('space_id, can_write')
          .eq('org_id', orgId)
          .eq('user_id', user.id)
          .order('space_id', { ascending: true })
          .limit(TASKS_PAGE_SIZE)
        if (after !== null) query = query.gt('space_id', after)
        const { data: rows, error } = await query
        if (error) throw error
        return (rows ?? []) as CrmMyAccessRow[]
      }
      return readAllByCursor<CrmMyAccessRow>(fetchPage, (r) => r.space_id)
    },
    enabled: !!orgId && enabled,
    ...(refreshOnOpen
      ? {
          refetchOnMount: fetchOnMountByCaller ? (false as const) : ('always' as const),
          refetchOnWindowFocus: fetchOnMountByCaller ? (false as const) : ('always' as const),
          // 呼び出し側が epoch で取り直す（再接続でも epoch を進める）ので、自動の再取得は二重になるため止める
          ...(fetchOnMountByCaller ? { refetchOnReconnect: false as const } : {}),
        }
      : {}),
  })

  return {
    rows: data ?? EMPTY_MINE,
    /** 一度も取れていない間だけ true（キャッシュがあれば false） */
    isPending: !!orgId && enabled && isPending && !data,
    /** オフラインなどで取得が止まっている（再開を待っている）間だけ true */
    isPaused: fetchStatus === 'paused',
    /** 取得の最中（通信している間）だけ true */
    isFetching: fetchStatus === 'fetching',
    isLoadingError,
    /**
     * 直近の取得が失敗している間は true（取り直しの失敗も含む。そのときも前回の rows は残る）。
     * 権限を伏せる側（LeftNav の取引先の行）は、これが true の間は rows を信じない。次に取れたら false に戻る
     */
    isError,
    /**
     * 最後に取れた（成功した）時刻（ms）。取れる前は 0。「開いたあとの確認が成功したか」の判定に使う
     * （確認中・オフラインで止まっている間は前回の時刻のまま）
     */
    dataUpdatedAt,
    /** 取り直す（成功・失敗の結果を返す）。開いたあとに 1 回取れたかの確認に使う */
    refetch,
  }
}

interface SpaceAccessOptions {
  spaceId: string
  orgId: string
  /** 自分の user_id（自分の行を変えたとき、自分のチェックの表にも同時に反映する） */
  meId: string | null
  /** 付けられる人で、許可リストの組織のときだけ true */
  enabled?: boolean
}

/**
 * space のチェックの一覧と、付け外し（設定の「営業」の節）。付け外しはすべて楽観的で、保存ボタンは無い。
 * 行が 1 つも無い space は「まだ使い始めていない」。
 */
export function useCrmSpaceAccess({ spaceId, orgId, meId, enabled = true }: SpaceAccessOptions) {
  const queryClient = useQueryClient()

  const supabaseRef = useRef<ReturnType<typeof createClient> | null>(null)
  if (supabaseRef.current == null) supabaseRef.current = createClient()
  const supabase = supabaseRef.current as unknown as SupabaseClient

  const spaceKey = crmQueryKeys.accessSpace(spaceId)
  const mineKey = crmQueryKeys.accessMine(orgId)

  const { data, isPending } = useQuery<CrmAccessRow[]>({
    queryKey: spaceKey,
    queryFn: async () => {
      const { data: rows, error } = await supabase
        .from('crm_space_access')
        .select('space_id, org_id, user_id, can_write')
        .eq('space_id', spaceId)
      if (error) throw error
      return (rows ?? []) as CrmAccessRow[]
    },
    enabled: !!spaceId && enabled,
  })

  const rows = data ?? EMPTY_ROWS

  /** 1 人ぶんの行を差し替える（null で行ごと消す）。自分の行なら mine の表も同じに */
  const writeRow = useCallback(
    (userId: string, row: CrmAccessRow | null) => {
      queryClient.setQueryData<CrmAccessRow[]>(spaceKey, (old) => {
        const rest = (old ?? EMPTY_ROWS).filter((r) => r.user_id !== userId)
        return row ? [...rest, row] : rest
      })
      if (userId === meId) {
        queryClient.setQueryData<CrmMyAccessRow[]>(mineKey, (old) => {
          const rest = (old ?? EMPTY_MINE).filter((r) => r.space_id !== spaceId)
          return row ? [...rest, { space_id: spaceId, can_write: row.can_write }] : rest
        })
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queryClient, spaceId, orgId, meId]
  )

  /**
   * 自分の権限を変えた（成功・失敗とも）あとの確認し直し。先に始まっていた権限の取得（変える前の値）は取り消し、
   * そのあとに始まる取得が成功するまで、LeftNav はこの space の取引先の行を伏せる（ストアの印。取得が成功すれば外れる）
   */
  const recheckMine = useCallback(async (): Promise<void> => {
    await queryClient.cancelQueries({ queryKey: mineKey, exact: true })
    const tracker = getFetchTracker(queryClient)
    const epoch = tracker.seq()
    endSelfAccessChange(queryClient, spaceId, epoch)
    // 取り直せない query（誰も読んでいない・無効）は触らない（queryFn が無い query を取りに行くとエラーが残る）。
    // 取り直しの完了は待たない（設定の操作を止めない）。成功したら伏せる印を外す
    void queryClient
      .refetchQueries(
        { queryKey: mineKey, exact: true, predicate: (q) => !!q.options.queryFn && !q.isDisabled() },
        { cancelRefetch: true }
      )
      .then(() => {
        const hash = queryClient.getQueryCache().find({ queryKey: mineKey, exact: true })?.queryHash
        const done = hash ? tracker.settled(hash) : undefined
        if (done?.ok && done.start > epoch) releaseSelfAccessHold(queryClient, spaceId, epoch)
      })
  }, [queryClient, mineKey, spaceId])

  const setLevel = useCallback(
    async (userId: string, next: CrmAccessLevel): Promise<void> => {
      const previous = queryClient.getQueryData<CrmAccessRow[]>(spaceKey)?.find((r) => r.user_id === userId) ?? null
      if (!previous && next === 'none') return
      if (previous && ((next === 'write') === previous.can_write) && next !== 'none') return

      const nextRow: CrmAccessRow | null =
        next === 'none' ? null : { space_id: spaceId, org_id: orgId, user_id: userId, can_write: next === 'write' }
      // 自分の権限を変える間は、LeftNav の取引先の行を伏せる（変える前に始まった権限の取得が、変えたあとに届いても出さない）
      const isSelf = !!meId && userId === meId
      if (isSelf) beginSelfAccessChange(queryClient, spaceId)
      try {
        writeRow(userId, nextRow)

        const table = supabase.from('crm_space_access')
        const result =
          next === 'none'
            ? await table.delete().eq('space_id', spaceId).eq('user_id', userId)
            : previous
              ? await table.update({ can_write: next === 'write' }).eq('space_id', spaceId).eq('user_id', userId)
              : await table.insert({ space_id: spaceId, org_id: orgId, user_id: userId, can_write: next === 'write' })

        if (result.error) {
          writeRow(userId, previous)
          throw errorOf(result.error, 'チェックを変えられませんでした')
        }
      } finally {
        if (isSelf) await recheckMine()
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queryClient, spaceId, orgId, meId, supabase, writeRow, recheckMine]
  )

  /** 営業機能を使い始める（rpc_crm_enable_space）。自分に編集のチェックが付く */
  const enableSpace = useCallback(async (): Promise<void> => {
    if (!meId) throw new Error('ログインが必要です')
    const previous = queryClient.getQueryData<CrmAccessRow[]>(spaceKey)?.find((r) => r.user_id === meId) ?? null
    writeRow(meId, { space_id: spaceId, org_id: orgId, user_id: meId, can_write: true })

    const { error } = await supabase.rpc('rpc_crm_enable_space', { p_space: spaceId })
    if (error) {
      writeRow(meId, previous)
      throw errorOf(error, '営業機能を使い始められませんでした')
    }
    // 画面に出した行は DB と同じ形なので取り直しは要らない（ほかの人の行が増えていた場合だけ、次の表示で揃う）
  }, [queryClient, spaceKey, spaceId, orgId, meId, supabase, writeRow])

  return {
    rows,
    /** 一度も取れていない間だけ true */
    isPending: !!spaceId && enabled && isPending && !data,
    setLevel,
    enableSpace,
  }
}
