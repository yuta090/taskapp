'use client'

import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { isCancelledError, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/client'
import { crmQueryKeys } from '@/lib/crm/queryKeys'
import { fetchPicklistRows, PICKLIST_TABLES as TABLES } from '@/lib/crm/picklistFetch'
import { PICKLIST_KINDS, sortPicklistRows, swapWithPartner, type PicklistKind } from '@/lib/crm/picklistSettings'
import { localTimestamp } from '@/lib/crm/time'
import type { CrmLeadStatus, CrmOpportunityStage, CrmTaskStatus } from '@/types/database'

export type PicklistRow = CrmOpportunityStage | CrmLeadStatus | CrmTaskStatus

// 読み込み中に毎レンダー新しい [] を返すと、呼び出し側の useMemo / useEffect の依存が毎回変わるため共有定数にする
const EMPTY_ROWS: PicklistRow[] = []

/** 作るときの入力。種類に無い項目（リード状況の isClosed など）は渡しても使わない */
export interface CreatePicklistRowInput {
  apiName: string
  label: string
  isDefault?: boolean
  /** フェーズ・ToDo の状況 */
  isClosed?: boolean
  /** フェーズ */
  isWon?: boolean
  isPostWin?: boolean
  isActive?: boolean
  defaultProbability?: number
  forecastCategory?: string
  /** リード状況 */
  isConverted?: boolean
}

/** 直すときの入力。渡した項目だけ変える（null で消す項目は無い） */
export type UpdatePicklistRowPatch = Partial<Omit<CreatePicklistRowInput, 'apiName' | 'label'>> & {
  apiName?: string
  label?: string
}

export interface UseCrmPicklistSettingsOptions {
  spaceId: string
  kind: PicklistKind
  /** false の間は取りに行かない。既定 true */
  enabled?: boolean
  /** true なら、ほかの 2 種類の一覧も先に取っておく（設定画面のタブを切り替えたとき、すぐ出すため）。既定 false */
  prefetchOthers?: boolean
}

export interface UseCrmPicklistSettingsResult {
  /** 無効なものも含む全件（sort_order 順） */
  rows: PicklistRow[]
  /** 一度も取れていない（キャッシュも無い）間だけ true */
  isPending: boolean
  isLoadingError: boolean
  /** 取り直しに失敗した（手元の一覧は未保存の並びかもしれない。画面は一覧を隠し、取り直せるようにする） */
  isRefetchError: boolean
  /** 一覧を取り直す */
  refetch: () => void
  /** 同じ順位の行を改名したあと、DB の並びで取り直すまで true（並べ替えを止める。タブを切り替えても残る） */
  moveBlocked: boolean
  error: Error | null
  /** 足す。DB が決める id・並びが要るので、返ってきてから一覧に足す（失敗は例外） */
  createRow: (input: CreatePicklistRowInput) => Promise<PicklistRow>
  /** 直す。先に画面へ反映し、失敗したら戻して例外 */
  updateRow: (id: string, patch: UpdatePicklistRowPatch) => Promise<void>
  /** 消す（使われていないものだけ）。先に画面から消し、失敗したら戻して例外 */
  deleteRow: (id: string) => Promise<void>
  /** 1 つ上げる・下げる。先に画面へ反映する。送る並びは前の保存が終わってから DB で読み直す。失敗したら例外（画面は取り直して DB に合わせる） */
  moveRow: (id: string, direction: 'up' | 'down', neighborId: string) => Promise<void>
}

const RPC_PREFIX: Record<PicklistKind, string> = {
  stage: 'rpc_crm_stage',
  lead_status: 'rpc_crm_lead_status',
  task_status: 'rpc_crm_task_status',
}

/** 直す入力 → 表の列 */
const PATCH_COLUMNS: Record<keyof UpdatePicklistRowPatch, string> = {
  apiName: 'api_name',
  label: 'label',
  isActive: 'is_active',
  isClosed: 'is_closed',
  isWon: 'is_won',
  isPostWin: 'is_post_win',
  isDefault: 'is_default',
  defaultProbability: 'default_probability',
  forecastCategory: 'forecast_category',
  isConverted: 'is_converted',
}

/** 種類ごとに、更新の RPC に渡す入力の項目（DB の引数と同じ） */
const UPDATE_FIELDS: Record<PicklistKind, ReadonlyArray<keyof UpdatePicklistRowPatch>> = {
  stage: ['apiName', 'label', 'isActive', 'isClosed', 'isWon', 'isPostWin', 'isDefault', 'defaultProbability', 'forecastCategory'],
  lead_status: ['apiName', 'label', 'isDefault', 'isConverted'],
  task_status: ['apiName', 'label', 'isDefault', 'isClosed'],
}

const CREATE_FIELDS: Record<PicklistKind, ReadonlyArray<keyof CreatePicklistRowInput>> = {
  stage: ['apiName', 'label', 'defaultProbability', 'isClosed', 'isWon', 'isPostWin', 'forecastCategory', 'isDefault', 'isActive'],
  lead_status: ['apiName', 'label', 'isConverted', 'isDefault'],
  task_status: ['apiName', 'label', 'isClosed', 'isDefault'],
}

/** 入力の項目名 → RPC の引数名（isClosed → p_is_closed） */
function argName(field: string): string {
  return `p_${PATCH_COLUMNS[field as keyof UpdatePicklistRowPatch]}`
}

/** 名前を変えたあとに取り直す、その名前を持つ手元の一覧（キーの先頭。リードは未変換・取引開始済みの両方に当たる） */
function renameTargets(kind: PicklistKind, spaceId: string): ReadonlyArray<readonly unknown[]> {
  switch (kind) {
    case 'stage':
      return [crmQueryKeys.opportunities(spaceId), crmQueryKeys.searchOf('opportunities', spaceId), crmQueryKeys.globalSearchAll(spaceId)]
    case 'lead_status':
      return [crmQueryKeys.leadsAll(spaceId), crmQueryKeys.searchOf('leads', spaceId)]
    case 'task_status':
      return [crmQueryKeys.activities(spaceId), crmQueryKeys.openActivities(spaceId)]
  }
}

/** 設定画面だけが読み書きする一覧のキー（楽観更新はここにだけ入れる） */
function queryKeyOf(kind: PicklistKind, spaceId: string): readonly unknown[] {
  return crmQueryKeys.picklistSettings(kind, spaceId)
}

/** ほかの画面（商談・リード・ToDo）が読む一覧のキー。書き換えず、保存が通ったら取り直させるだけ */
function sharedKeyOf(kind: PicklistKind, spaceId: string): readonly unknown[] {
  switch (kind) {
    case 'stage':
      return crmQueryKeys.opportunityStages(spaceId)
    case 'lead_status':
      return crmQueryKeys.leadStatuses(spaceId)
    case 'task_status':
      return crmQueryKeys.taskStatuses(spaceId)
  }
}

/** 同じ space・同じ種類の保存の記録（保存が 1 つも残っていなくなったら捨てる） */
interface SaveQueue {
  /** 最後に出した保存の番号 */
  seq: number
  /** 出したが、まだ終わっていない保存の数 */
  pending: number
  /** それまでに出した保存が全部終わると解ける（次の保存は、これを待ってから送る） */
  tail: Promise<void>
}
const saveQueues = new Map<string, SaveQueue>()
/** 同じ space・同じ種類で、保存を出した回数（キューが空になっても残す）。取り直しの最中に新しい保存が入ったかを知るため */
const saveEpochs = new Map<string, number>()

interface SaveSlot {
  /** 前の保存の通信が終わると解ける */
  previous: Promise<void>
  /** もっと新しい保存が出ていないか（失敗したとき、画面を戻してよいのは一番新しい保存だけ） */
  isNewest: () => boolean
  /** 終わりを知らせる。この種類の保存が全部終わったら true */
  finish: () => boolean
}

/** 保存に番号を付け、前の保存の終わりを待つ印を作る。await の前（呼ばれた順）に呼ぶ */
function takeSlot(key: string): SaveSlot {
  let queue = saveQueues.get(key)
  if (!queue) {
    queue = { seq: 0, pending: 0, tail: Promise.resolve() }
    saveQueues.set(key, queue)
  }
  const q = queue
  const mySeq = ++q.seq
  saveEpochs.set(key, (saveEpochs.get(key) ?? 0) + 1)
  q.pending += 1
  const previous = q.tail
  let release!: () => void
  const mine = new Promise<void>((resolve) => {
    release = resolve
  })
  // 自分が先に終わっても（何も送らずに戻っても）、前の保存が終わるまでは解けない（あとの保存が追い越さないため）
  q.tail = Promise.all([previous, mine]).then(() => undefined)
  let finished = false
  return {
    previous,
    isNewest: () => mySeq === q.seq,
    finish: () => {
      if (finished) return false
      finished = true
      release()
      q.pending -= 1
      if (q.pending === 0) {
        if (saveQueues.get(key) === q) saveQueues.delete(key)
        return true
      }
      return false
    },
  }
}

/**
 * 同じ順位（sort_order）の行の API 名を変えると、DB の並び（sort_order, api_name の順）が、画面に出ている並びとずれる。
 * DB の並びで一覧を取り直すまで、並べ替えを止める。space・種類ごと（queryClient ごと）に持ち、タブを切り替えても残る。
 */
interface RenameBlock {
  /** 出したが、まだ終わっていない改名の数 */
  pending: number
  /** 最後の改名が終わった時刻（成功でも失敗でも） */
  endedAt: number
}
const renameBlocks = new WeakMap<QueryClient, Map<string, RenameBlock>>()
const renameBlockListeners = new Set<() => void>()

function blocksOf(queryClient: QueryClient): Map<string, RenameBlock> {
  let blocks = renameBlocks.get(queryClient)
  if (!blocks) {
    blocks = new Map()
    renameBlocks.set(queryClient, blocks)
  }
  return blocks
}

function notifyRenameBlock() {
  for (const listener of [...renameBlockListeners]) listener()
}

/** 改名をキューに入れた時点で止める。返す関数は、その改名が終わったとき（成功でも失敗でも）に呼ぶ */
function beginRenameBlock(queryClient: QueryClient, queueKey: string): () => void {
  const blocks = blocksOf(queryClient)
  const block = blocks.get(queueKey) ?? { pending: 0, endedAt: 0 }
  block.pending += 1
  blocks.set(queueKey, block)
  notifyRenameBlock()
  return () => {
    block.pending -= 1
    block.endedAt = Date.now()
    notifyRenameBlock()
  }
}

/**
 * 並べ替えを止めているか。次の 3 つがそろったときに解ける。
 * 保存が 1 つも残っていない・最後の改名が終わったあとに一覧を DB から取れている（取れた時刻が改名の終わり以後で、取り直しの印が残っていない）・直近の取り直しが失敗していない。
 * タブを戻したときの自動の取り直し・競合のあとの取り直し・再試行・保存が済んだあとの取り直しのどれでも解ける
 */
function isRenameBlocked(queryClient: QueryClient, queueKey: string, queryKey: readonly unknown[]): boolean {
  const block = blocksOf(queryClient).get(queueKey)
  if (!block) return false
  if (block.pending > 0 || saveQueues.has(queueKey)) return true
  const state = queryClient.getQueryState(queryKey)
  return !(state && state.status === 'success' && !state.isInvalidated && state.dataUpdatedAt >= block.endedAt)
}

function releaseRenameBlockIfFresh(queryClient: QueryClient, queueKey: string, queryKey: readonly unknown[]) {
  const blocks = blocksOf(queryClient)
  if (blocks.has(queueKey) && !isRenameBlocked(queryClient, queueKey, queryKey)) blocks.delete(queueKey)
}

/**
 * 押した行の隣が、保存の直前には変わっていた（DB の 40001 と同じ出し方で画面に出す）。
 * 「最新の並びを表示しました」と言えるのは、保存が全部終わり、一覧の取り直しが成功したときだけ
 */
function moveConflictError(shownLatest: boolean): Error & { code: string } {
  const text = shownLatest ? 'ほかの人が並びを変えました。最新の並びを表示しました' : 'ほかの人が並びを変えました。もう一度並べ替えてください'
  return Object.assign(new Error(`picklist: ${text}`), { code: '40001' })
}

async function fetchRows(supabase: SupabaseClient, kind: PicklistKind, spaceId: string): Promise<PicklistRow[]> {
  return sortPicklistRows(await fetchPicklistRows<PicklistRow>(supabase, kind, spaceId))
}

/**
 * space の選択肢（商談のフェーズ・リードの状況・ToDo の状況）を、設定画面のために読み・書く。
 * 読み書きするのは、設定画面だけのキャッシュ（crmQueryKeys.picklistSettings）。楽観更新はすべてここにだけ入れる。
 * 商談・リード・ToDo の画面が読むキャッシュ（useCrmOpportunityStages など）は書き換えず、保存が通るたびに取り直させる
 * （保存が断られる前の既定・有効の値で、閉じたフェーズの商談などを作らないため）。
 * 書けるのは付けられる人だけ（DB の rpc_crm_*_create / update / delete / reorder が確かめる）。
 * 同じ space・同じ種類の保存は、出した順に 1 つずつ送る（画面は待たずに先に反映する）。失敗して画面を戻すのは、一番新しい保存だけ。
 * 保存が全部終わったら、成功でも失敗でも選択肢の一覧を取り直して DB に合わせる。
 * 名前（API 名）を変えると、DB は使っている商談・リード・ToDo の値を外部キーの cascade で新しい名前にする。
 * 手元の一覧は先に書き換えず、名前の変更が通ったあとに取り直す。
 * 同じ順位の行の名前を変えたら、DB の並びで取り直すまで並べ替えを止める（moveBlocked）。
 */
export function useCrmPicklistSettings({
  spaceId,
  kind,
  enabled = true,
  prefetchOthers = false,
}: UseCrmPicklistSettingsOptions): UseCrmPicklistSettingsResult {
  const queryClient = useQueryClient()

  const supabaseRef = useRef<ReturnType<typeof createClient> | null>(null)
  if (supabaseRef.current == null) supabaseRef.current = createClient()
  const supabase = supabaseRef.current as unknown as SupabaseClient

  const queryKey = queryKeyOf(kind, spaceId)
  const sharedKey = sharedKeyOf(kind, spaceId)

  const { data, isPending, isLoadingError, isRefetchError, refetch, error } = useQuery<PicklistRow[]>({
    queryKey,
    queryFn: () => fetchRows(supabase, kind, spaceId),
    enabled: enabled && !!spaceId,
  })

  // 開いたとき、ほかの 2 種類の一覧も先に取っておく（一覧の取得は通常の取得と同じ。失敗しても何も起きず、タブを開いたときに取り直す）
  const shouldPrefetch = prefetchOthers && enabled && !!spaceId
  useEffect(() => {
    if (!shouldPrefetch) return
    for (const other of PICKLIST_KINDS) {
      if (other === kind) continue
      void queryClient.prefetchQuery({ queryKey: queryKeyOf(other, spaceId), queryFn: () => fetchRows(supabase, other, spaceId) })
    }
  }, [shouldPrefetch, kind, spaceId, queryClient, supabase])

  const rows = useMemo(() => (data ? sortPicklistRows(data) : EMPTY_ROWS), [data])

  const patchList = useCallback(
    (updater: (rows: PicklistRow[]) => PicklistRow[]) => {
      queryClient.setQueryData<PicklistRow[]>(queryKey, (old) => updater(old ?? EMPTY_ROWS))
    },
    // queryKey は kind・spaceId から決まる
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queryClient, kind, spaceId]
  )

  const cancelInFlightList = useCallback(
    () => queryClient.cancelQueries({ queryKey }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queryClient, kind, spaceId]
  )

  const queueKey = `${spaceId}:${kind}`

  /** 保存が通ったあと、ほかの画面（商談・リード・ToDo）が読む一覧を取り直させる（その一覧は書き換えない） */
  const invalidateShared = useCallback(
    () => void queryClient.invalidateQueries({ queryKey: sharedKey }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queryClient, kind, spaceId]
  )

  // 並べ替えを止めているか（space・種類ごと。取り直せたら、一覧の変化を受けて解ける）
  const moveBlocked = useSyncExternalStore(
    useCallback(
      (onChange: () => void) => {
        const listener = () => {
          releaseRenameBlockIfFresh(queryClient, queueKey, queryKey)
          onChange()
        }
        renameBlockListeners.add(listener)
        const unsubscribe = queryClient.getQueryCache().subscribe(() => {
          if (blocksOf(queryClient).has(queueKey)) listener()
        })
        return () => {
          renameBlockListeners.delete(listener)
          unsubscribe()
        }
      },
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [queryClient, queueKey]
    ),
    () => isRenameBlocked(queryClient, queueKey, queryKey),
    () => false
  )

  /** 保存が全部終わったとき、選択肢の一覧を DB に合わせ直す */
  const settle = useCallback(
    (slot: SaveSlot, refetch = true): boolean => {
      const drained = slot.finish()
      if (drained && refetch) void queryClient.invalidateQueries({ queryKey })
      return drained
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queryClient, kind, spaceId]
  )

  /**
   * 並べ替えが競合で送られなかったあとの始末。必ず例外を投げる。
   * 「最新の並びを表示しました」と言うのは、保存が全部終わって（後ろに保存が残っていない）、一覧の取り直しが成功したときだけ。
   * 後ろの保存があるとき・取り直しが後ろの保存に取り消されたときは、その保存が終わったときの取り直しで合うので、そう言わない。
   * 取り直しが失敗したときは、その失敗を投げる（画面は一覧を隠して取り直しを促す）
   */
  const finishConflict = useCallback(
    async (drained: boolean): Promise<never> => {
      if (!drained) throw moveConflictError(false)
      const epoch = saveEpochs.get(queueKey)
      try {
        await queryClient.fetchQuery({ queryKey, queryFn: () => fetchRows(supabase, kind, spaceId), staleTime: 0 })
      } catch (fetchError) {
        if (isCancelledError(fetchError)) throw moveConflictError(false)
        throw fetchError
      }
      // 取り直しの最中に新しい保存が入ると、取り直しは取り消され（前の一覧のまま返る）、その保存の画面が先に出ている。最新を見せたとは言えない
      if (saveEpochs.get(queueKey) !== epoch) throw moveConflictError(false)
      throw moveConflictError(true)
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queryClient, queueKey, kind, spaceId, supabase]
  )

  const createRow = useCallback(
    async (input: CreatePicklistRowInput): Promise<PicklistRow> => {
      const slot = takeSlot(queueKey)
      try {
        await cancelInFlightList()
        await slot.previous
        const args: Record<string, unknown> = { p_space: spaceId }
        for (const field of CREATE_FIELDS[kind]) args[argName(field)] = input[field] ?? null
        const { data: row, error: rpcError } = await supabase.rpc(`${RPC_PREFIX[kind]}_create`, args)
        if (rpcError) throw rpcError
        const created = row as PicklistRow
        patchList((list) => {
          // 既定で足したときは、DB が今の既定を外している
          const base = created.is_default ? list.map((r) => (r.is_default ? { ...r, is_default: false } : r)) : list
          if (base.some((r) => r.id === created.id)) return base
          // 追加した行は、画面に出ている並びの末尾に入れる（順位は画面の最大値 + 1）。
          // DB の順位をそのまま入れると、通信中に楽観更新で振り直した順位とぶつかり、画面と DB の並びがずれる
          const top = base.reduce((max, r) => Math.max(max, r.sort_order), 0)
          return [...base, { ...created, sort_order: base.length > 0 ? top + 1 : created.sort_order }]
        })
        invalidateShared()
        return created
      } finally {
        settle(slot)
      }
    },
    [cancelInFlightList, invalidateShared, kind, patchList, queueKey, settle, spaceId, supabase]
  )

  const updateRow = useCallback(
    async (id: string, patch: UpdatePicklistRowPatch): Promise<void> => {
      // 同じ順位の行の名前を変えるなら、キューに入れた時点（RPC を送る前）から並べ替えを止める
      const entryRows = queryClient.getQueryData<PicklistRow[]>(queryKey) ?? EMPTY_ROWS
      const entryBefore = entryRows.find((r) => r.id === id)
      const endRenameBlock =
        entryBefore && patch.apiName !== undefined && patch.apiName !== entryBefore.api_name && entryRows.some((r) => r.id !== id && r.sort_order === entryBefore.sort_order)
          ? beginRenameBlock(queryClient, queueKey)
          : null
      const slot = takeSlot(queueKey)
      try {
        await cancelInFlightList()
        const current = queryClient.getQueryData<PicklistRow[]>(queryKey) ?? EMPTY_ROWS
        const before = current.find((r) => r.id === id)
        if (!before) return

        // この更新で変える列だけ、前の値を控える（通信中に直した別の列を戻さないため）
        const fields = UPDATE_FIELDS[kind].filter((f) => patch[f] !== undefined)
        const optimistic: Record<string, unknown> = { updated_at: localTimestamp() }
        const revert: Record<string, unknown> = { updated_at: before.updated_at }
        for (const f of fields) {
          const column = PATCH_COLUMNS[f]
          optimistic[column] = patch[f]
          revert[column] = (before as unknown as Record<string, unknown>)[column]
        }
        // 既定にすると、DB が今の既定を外す
        const demotedIds = patch.isDefault === true ? current.filter((r) => r.id !== id && r.is_default).map((r) => r.id) : []
        const renamed = patch.apiName !== undefined && patch.apiName !== before.api_name
        patchList((list) =>
          list.map((r) => {
            if (r.id === id) return { ...r, ...optimistic } as PicklistRow
            return demotedIds.includes(r.id) ? ({ ...r, is_default: false } as PicklistRow) : r
          })
        )

        await slot.previous
        const args: Record<string, unknown> = { p_id: id }
        for (const f of UPDATE_FIELDS[kind]) args[argName(f)] = patch[f] ?? null
        const { data: row, error: rpcError } = await supabase.rpc(`${RPC_PREFIX[kind]}_update`, args)
        if (rpcError) {
          // もっと新しい保存が出ているときは戻さない（その保存の画面を壊さない。最後の取り直しで DB に合う）
          if (slot.isNewest()) {
            patchList((list) =>
              list.map((r) => {
                if (r.id === id) return { ...r, ...revert } as PicklistRow
                return demotedIds.includes(r.id) ? ({ ...r, is_default: true } as PicklistRow) : r
              })
            )
          }
          throw rpcError
        }
        // もっと新しい保存が出ているときは、返ってきた行で上書きしない（その保存が先に反映した画面を、古い値で戻さないため）
        const saved = row as PicklistRow | null
        if (saved && slot.isNewest()) patchList((list) => list.map((r) => (r.id === id ? ({ ...r, ...saved } as PicklistRow) : r)))
        // ほかの画面の一覧（既定・有効・名前など）を取り直させる。DB は使っている商談・リード・ToDo の値も新しい名前にしたので、その一覧も取り直す
        invalidateShared()
        if (renamed) {
          for (const key of renameTargets(kind, spaceId)) void queryClient.invalidateQueries({ queryKey: key })
        }
      } finally {
        // 改名の終わりの時刻を残してから、保存の終わり（取り直し）を知らせる
        endRenameBlock?.()
        settle(slot)
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [cancelInFlightList, invalidateShared, kind, patchList, queryClient, queueKey, settle, spaceId, supabase]
  )

  const deleteRow = useCallback(
    async (id: string): Promise<void> => {
      const slot = takeSlot(queueKey)
      try {
        await cancelInFlightList()
        const before = queryClient.getQueryData<PicklistRow[]>(queryKey)?.find((r) => r.id === id)
        if (!before) return
        patchList((list) => list.filter((r) => r.id !== id))

        await slot.previous
        const { error: rpcError } = await supabase.rpc(`${RPC_PREFIX[kind]}_delete`, { p_id: id })
        if (rpcError) {
          if (slot.isNewest()) patchList((list) => (list.some((r) => r.id === id) ? list : [...list, before]))
          throw rpcError
        }
        invalidateShared()
      } finally {
        settle(slot)
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [cancelInFlightList, invalidateShared, kind, patchList, queryClient, queueKey, settle, spaceId, supabase]
  )

  const moveRow = useCallback(
    async (id: string, direction: 'up' | 'down', neighborId: string): Promise<void> => {
      // 同じ順位の行を改名して、DB の並びで取り直すまでの間は、何も送らず・画面も動かさずに終わる
      releaseRenameBlockIfFresh(queryClient, queueKey, queryKey)
      if (isRenameBlocked(queryClient, queueKey, queryKey)) return
      const slot = takeSlot(queueKey)
      let conflict = false
      try {
        await cancelInFlightList()
        // 画面には押した時点ですぐ反映する（見せるだけ）。入れ替える相手は、画面が描いた並びから決めて渡されたものだけを使い、ここで決め直さない。
        // 同じ順位の行でも画面が動くよう、並びの中で 2 つの id を入れ替え、全行の sort_order を 1 から振り直す（DB の reorder と同じ）
        const current = queryClient.getQueryData<PicklistRow[]>(queryKey) ?? EMPTY_ROWS
        const shownIds = swapWithPartner(
          sortPicklistRows(current).map((r) => r.id),
          id,
          neighborId,
          direction
        )
        if (shownIds) {
          const orderOf = new Map(shownIds.map((rid, i) => [rid, i + 1]))
          patchList((list) => list.map((r) => (orderOf.has(r.id) ? { ...r, sort_order: orderOf.get(r.id) as number } : r)))
        }

        // 前の保存（足す・消す・並べ替える）が終わってから、DB の今の並びを読む。
        // 手元の一覧は、あとの保存の先取り（消した行が無い）や失敗した並びを含むので、送る並びには使わない
        await slot.previous
        const { data: dbRows, error: readError } = await supabase
          .from(TABLES[kind])
          .select('id')
          .eq('space_id', spaceId)
          .order('sort_order', { ascending: true })
          .order('api_name', { ascending: true })
        if (readError) throw readError
        const seenIds = ((dbRows ?? []) as Array<{ id: string }>).map((r) => r.id)
        // 押した相手が今も指の方向に隣り合っているときだけ、その 2 行を入れ替える。
        // 別の人が先に並べ替えていたら、別の行と入れ替えてしまわないよう、送らずに競合とする
        const ids = swapWithPartner(seenIds, id, neighborId, direction)
        if (!ids) {
          // 送らずに競合として扱う。一覧の取り直しは、保存が全部終わったあと（下）で行う
          conflict = true
          return
        }

        // 全件の id を新しい順に並べて、1 回の RPC で並べ替える（DB は 1 から振り直す。途中で止まって半端な並びにならない）
        // 読んだ並び（p_prev_ids）も渡す。そのあいだにほかの人が並べ替えた・足した・消したなら、DB が 40001 で断る
        const { error: rpcError } = await supabase.rpc(`${RPC_PREFIX[kind]}_reorder`, {
          p_space: spaceId,
          p_ids: ids,
          p_prev_ids: seenIds,
        })
        // 失敗したときは前の並びに戻さない（前の値は古いことがある）。保存が全部終わったとき、DB の並びに取り直す
        if (rpcError) throw rpcError
        invalidateShared()
      } finally {
        const drained = settle(slot, !conflict)
        if (conflict) await finishConflict(drained)
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [cancelInFlightList, finishConflict, invalidateShared, kind, patchList, queryClient, queueKey, settle, spaceId, supabase]
  )

  return useMemo(
    () => ({
      rows,
      isPending: !!spaceId && isPending && !data,
      isLoadingError,
      isRefetchError,
      refetch: () => void refetch(),
      moveBlocked,
      error: error ?? null,
      createRow,
      updateRow,
      deleteRow,
      moveRow,
    }),
    [rows, spaceId, isPending, data, isLoadingError, isRefetchError, refetch, moveBlocked, error, createRow, updateRow, deleteRow, moveRow]
  )
}
