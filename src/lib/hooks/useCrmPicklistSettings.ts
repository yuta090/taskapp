'use client'

import { useCallback, useMemo, useRef } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/client'
import { crmQueryKeys } from '@/lib/crm/queryKeys'
import { moveId, renameColumn, sortPicklistRows, type PicklistKind } from '@/lib/crm/picklistSettings'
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
}

export interface UseCrmPicklistSettingsResult {
  /** 無効なものも含む全件（sort_order 順） */
  rows: PicklistRow[]
  /** 一度も取れていない（キャッシュも無い）間だけ true */
  isPending: boolean
  isLoadingError: boolean
  error: Error | null
  /** 足す。DB が決める id・並びが要るので、返ってきてから一覧に足す（失敗は例外） */
  createRow: (input: CreatePicklistRowInput) => Promise<PicklistRow>
  /** 直す。先に画面へ反映し、失敗したら戻して例外 */
  updateRow: (id: string, patch: UpdatePicklistRowPatch) => Promise<void>
  /** 消す（使われていないものだけ）。先に画面から消し、失敗したら戻して例外 */
  deleteRow: (id: string) => Promise<void>
  /** 1 つ上げる・下げる。先に画面へ反映し、失敗したら戻して例外 */
  moveRow: (id: string, direction: 'up' | 'down') => Promise<void>
}

const TABLES: Record<PicklistKind, string> = {
  stage: 'crm_opportunity_stages',
  lead_status: 'crm_lead_statuses',
  task_status: 'crm_task_statuses',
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

/** 名前を変えたときに追従させる手元の一覧（キーの先頭。リードは未変換・取引開始済みの両方に当たる）と、行の中の列 */
function renameTargets(kind: PicklistKind, spaceId: string): Array<{ queryKey: readonly unknown[]; column: string }> {
  switch (kind) {
    case 'stage':
      return [{ queryKey: crmQueryKeys.opportunities(spaceId), column: 'stage_name' }]
    case 'lead_status':
      return [{ queryKey: crmQueryKeys.leadsAll(spaceId), column: 'status' }]
    case 'task_status':
      return [
        { queryKey: crmQueryKeys.activities(spaceId), column: 'status' },
        { queryKey: crmQueryKeys.openActivities(spaceId), column: 'status' },
      ]
  }
}

function queryKeyOf(kind: PicklistKind, spaceId: string): readonly unknown[] {
  switch (kind) {
    case 'stage':
      return crmQueryKeys.opportunityStages(spaceId)
    case 'lead_status':
      return crmQueryKeys.leadStatuses(spaceId)
    case 'task_status':
      return crmQueryKeys.taskStatuses(spaceId)
  }
}

async function fetchRows(supabase: SupabaseClient, kind: PicklistKind, spaceId: string): Promise<PicklistRow[]> {
  const { data, error } = await supabase
    .from(TABLES[kind])
    .select('*')
    .eq('space_id', spaceId)
    .order('sort_order', { ascending: true })
  if (error) throw error
  return sortPicklistRows((data ?? []) as PicklistRow[])
}

/**
 * space の選択肢（商談のフェーズ・リードの状況・ToDo の状況）を、設定画面のために読み・書く。
 * 読むキャッシュは、商談・リード・ToDo の画面が読むもの（useCrmOpportunityStages など）と同じなので、直した結果は画面にすぐ出る。
 * 書けるのは付けられる人だけ（DB の rpc_crm_*_create / update / delete / reorder が確かめる）。
 * 名前（API 名）を変えると、DB は使っている商談・リード・ToDo の値を外部キーの cascade で新しい名前にするので、手元の一覧も同じに直す。
 */
export function useCrmPicklistSettings({ spaceId, kind, enabled = true }: UseCrmPicklistSettingsOptions): UseCrmPicklistSettingsResult {
  const queryClient = useQueryClient()

  const supabaseRef = useRef<ReturnType<typeof createClient> | null>(null)
  if (supabaseRef.current == null) supabaseRef.current = createClient()
  const supabase = supabaseRef.current as unknown as SupabaseClient

  const queryKey = queryKeyOf(kind, spaceId)

  const { data, isPending, isLoadingError, error } = useQuery<PicklistRow[]>({
    queryKey,
    queryFn: () => fetchRows(supabase, kind, spaceId),
    enabled: enabled && !!spaceId,
  })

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

  const followRename = useCallback(
    (from: string, to: string) => {
      for (const { queryKey: key, column } of renameTargets(kind, spaceId)) {
        queryClient.setQueriesData<unknown>({ queryKey: key }, (old: unknown) =>
          Array.isArray(old) ? renameColumn(old as Array<Record<string, unknown>>, column, from, to) : old
        )
      }
    },
    [queryClient, kind, spaceId]
  )

  const createRow = useCallback(
    async (input: CreatePicklistRowInput): Promise<PicklistRow> => {
      await cancelInFlightList()
      const args: Record<string, unknown> = { p_space: spaceId }
      for (const field of CREATE_FIELDS[kind]) args[argName(field)] = input[field] ?? null
      const { data: row, error: rpcError } = await supabase.rpc(`${RPC_PREFIX[kind]}_create`, args)
      if (rpcError) throw rpcError
      const created = row as PicklistRow
      patchList((list) => {
        // 既定で足したときは、DB が今の既定を外している
        const base = created.is_default ? list.map((r) => (r.is_default ? { ...r, is_default: false } : r)) : list
        return base.some((r) => r.id === created.id) ? base : [...base, created]
      })
      return created
    },
    [cancelInFlightList, kind, patchList, spaceId, supabase]
  )

  const updateRow = useCallback(
    async (id: string, patch: UpdatePicklistRowPatch): Promise<void> => {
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
      if (renamed) followRename(before.api_name, patch.apiName as string)

      const args: Record<string, unknown> = { p_id: id }
      for (const f of UPDATE_FIELDS[kind]) args[argName(f)] = patch[f] ?? null
      const { data: row, error: rpcError } = await supabase.rpc(`${RPC_PREFIX[kind]}_update`, args)
      if (rpcError) {
        patchList((list) =>
          list.map((r) => {
            if (r.id === id) return { ...r, ...revert } as PicklistRow
            return demotedIds.includes(r.id) ? ({ ...r, is_default: true } as PicklistRow) : r
          })
        )
        if (renamed) followRename(patch.apiName as string, before.api_name)
        throw rpcError
      }
      const saved = row as PicklistRow | null
      if (saved) patchList((list) => list.map((r) => (r.id === id ? ({ ...r, ...saved } as PicklistRow) : r)))
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [cancelInFlightList, followRename, kind, patchList, queryClient, spaceId, supabase]
  )

  const deleteRow = useCallback(
    async (id: string): Promise<void> => {
      await cancelInFlightList()
      const before = queryClient.getQueryData<PicklistRow[]>(queryKey)?.find((r) => r.id === id)
      if (!before) return
      patchList((list) => list.filter((r) => r.id !== id))

      const { error: rpcError } = await supabase.rpc(`${RPC_PREFIX[kind]}_delete`, { p_id: id })
      if (rpcError) {
        patchList((list) => (list.some((r) => r.id === id) ? list : [...list, before]))
        throw rpcError
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [cancelInFlightList, kind, patchList, queryClient, spaceId, supabase]
  )

  const moveRow = useCallback(
    async (id: string, direction: 'up' | 'down'): Promise<void> => {
      await cancelInFlightList()
      const sorted = sortPicklistRows(queryClient.getQueryData<PicklistRow[]>(queryKey) ?? EMPTY_ROWS)
      const ids = moveId(
        sorted.map((r) => r.id),
        id,
        direction
      )
      if (!ids) return

      // 全件の id を新しい順に並べて、1 回の RPC で並べ替える（DB は 1 から振り直す。途中で止まって半端な並びにならない）
      const before = new Map(sorted.map((r) => [r.id, r.sort_order]))
      const orderOf = new Map(ids.map((rid, i) => [rid, i + 1]))
      patchList((list) => list.map((r) => (orderOf.has(r.id) ? { ...r, sort_order: orderOf.get(r.id) as number } : r)))

      const { error: rpcError } = await supabase.rpc(`${RPC_PREFIX[kind]}_reorder`, { p_space: spaceId, p_ids: ids })
      if (rpcError) {
        patchList((list) => list.map((r) => (before.has(r.id) ? { ...r, sort_order: before.get(r.id) as number } : r)))
        void queryClient.invalidateQueries({ queryKey })
        throw rpcError
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [cancelInFlightList, kind, patchList, queryClient, spaceId, supabase]
  )

  return useMemo(
    () => ({
      rows,
      isPending: !!spaceId && isPending && !data,
      isLoadingError,
      error: error ?? null,
      createRow,
      updateRow,
      deleteRow,
      moveRow,
    }),
    [rows, spaceId, isPending, data, isLoadingError, error, createRow, updateRow, deleteRow, moveRow]
  )
}
