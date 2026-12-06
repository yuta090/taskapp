'use client'

import { useCallback, useMemo, useRef } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/client'
import { crmQueryKeys } from '@/lib/crm/queryKeys'
import { sortCustomFieldDefs, type CustomFieldDataType, type CustomFieldSobject } from '@/lib/crm/customFields'
import { localTimestamp } from '@/lib/crm/time'
import { DEFAULT_STALE_TIME_MS } from '@/lib/query/constants'
import type { CrmCustomFieldDef } from '@/types/database'

// 読み込み中に毎レンダー新しい [] を返すと、呼び出し側の useMemo / useEffect の依存が毎回変わるため共有定数にする
const EMPTY_DEFS: CrmCustomFieldDef[] = []

export interface CreateCustomFieldDefInput {
  sobject: CustomFieldSobject
  apiName: string
  label: string
  dataType: CustomFieldDataType
  /** 選択リストのときだけ */
  picklistValues?: string[]
}

export interface UpdateCustomFieldDefPatch {
  label?: string
  picklistValues?: string[]
}

export interface UseCrmCustomFieldDefsOptions {
  spaceId: string
  /** false の間は取りに行かない。既定 true */
  enabled?: boolean
}

export interface UseCrmCustomFieldDefsResult {
  /** 全種類の定義（種類ごとに sort_order 順） */
  defs: CrmCustomFieldDef[]
  /** 種類ごとの定義（sort_order 順） */
  defsOf: (sobject: CustomFieldSobject) => CrmCustomFieldDef[]
  /** 一度も取れていない（キャッシュも無い）間だけ true */
  isPending: boolean
  isLoadingError: boolean
  error: Error | null
  /** 作る。DB が決める id・並びが要るので、返ってきてから一覧に足す（失敗は例外） */
  createDef: (input: CreateCustomFieldDefInput) => Promise<CrmCustomFieldDef>
  /** 表示名・選択肢を直す。先に画面へ反映し、失敗したら戻して例外 */
  updateDef: (id: string, patch: UpdateCustomFieldDefPatch) => Promise<void>
  /** 消す（入っている値は各行に残る）。先に画面から消し、失敗したら戻して例外 */
  deleteDef: (id: string) => Promise<void>
  /** 同じ種類の中で 1 つ上げる・下げる。先に画面へ反映し、失敗したら戻して例外 */
  moveDef: (id: string, direction: 'up' | 'down') => Promise<void>
}

async function fetchDefs(supabase: SupabaseClient, spaceId: string): Promise<CrmCustomFieldDef[]> {
  const { data, error } = await supabase
    .from('crm_custom_field_defs')
    .select('*')
    .eq('space_id', spaceId)
    .order('sort_order', { ascending: true })
    .order('api_name', { ascending: true })
  if (error) throw error
  return (data ?? []) as CrmCustomFieldDef[]
}

/**
 * 定義を「押したときに」取る関数を返す（一覧を開いただけでは通信しない）。
 * useCrmCustomFieldDefs と同じ queryKey・staleTime なので、キャッシュが新しければ通信せず、取れるまで待つ。失敗は例外。
 */
export function useCrmCustomFieldDefsLoader(spaceId: string): () => Promise<CrmCustomFieldDef[]> {
  const queryClient = useQueryClient()
  return useCallback(
    () =>
      queryClient.fetchQuery<CrmCustomFieldDef[]>({
        queryKey: crmQueryKeys.customFieldDefs(spaceId),
        queryFn: () => fetchDefs(createClient() as unknown as SupabaseClient, spaceId),
        staleTime: DEFAULT_STALE_TIME_MS,
      }),
    [queryClient, spaceId]
  )
}

/**
 * space のカスタム項目の定義を読む（全種類・全件。種類ごとに 100 個までなのでページ分けしない）。
 * 作る・直す・消す・並べ替えは付けられる人だけ（DB の rpc_crm_custom_field_def_* が確かめる）。
 */
export function useCrmCustomFieldDefs({ spaceId, enabled = true }: UseCrmCustomFieldDefsOptions): UseCrmCustomFieldDefsResult {
  const queryClient = useQueryClient()

  const supabaseRef = useRef<ReturnType<typeof createClient> | null>(null)
  if (supabaseRef.current == null) supabaseRef.current = createClient()
  const supabase = supabaseRef.current as unknown as SupabaseClient

  const queryKey = crmQueryKeys.customFieldDefs(spaceId)

  const { data, isPending, isLoadingError, error } = useQuery<CrmCustomFieldDef[]>({
    queryKey,
    queryFn: () => fetchDefs(supabase, spaceId),
    enabled: enabled && !!spaceId,
  })

  const defs = data ?? EMPTY_DEFS

  const defsOf = useCallback(
    (sobject: CustomFieldSobject) => sortCustomFieldDefs(defs.filter((d) => d.sobject === sobject)),
    [defs]
  )

  const patchList = useCallback(
    (updater: (rows: CrmCustomFieldDef[]) => CrmCustomFieldDef[]) => {
      queryClient.setQueryData<CrmCustomFieldDef[]>(queryKey, (old) => updater(old ?? EMPTY_DEFS))
    },
    // queryKey は spaceId から決まる
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queryClient, spaceId]
  )

  const cancelInFlightList = useCallback(
    () => queryClient.cancelQueries({ queryKey }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queryClient, spaceId]
  )

  const createDef = useCallback(
    async (input: CreateCustomFieldDefInput): Promise<CrmCustomFieldDef> => {
      await cancelInFlightList()
      const { data: row, error: rpcError } = await supabase.rpc('rpc_crm_custom_field_def_create', {
        p_space: spaceId,
        p_sobject: input.sobject,
        p_api_name: input.apiName,
        p_label: input.label,
        p_data_type: input.dataType,
        p_picklist_values: input.dataType === 'picklist' ? (input.picklistValues ?? []) : null,
      })
      if (rpcError) throw rpcError
      const created = row as CrmCustomFieldDef
      patchList((rows) => (rows.some((r) => r.id === created.id) ? rows : [...rows, created]))
      return created
    },
    [cancelInFlightList, patchList, spaceId, supabase]
  )

  const updateDef = useCallback(
    async (id: string, patch: UpdateCustomFieldDefPatch): Promise<void> => {
      await cancelInFlightList()
      const before = queryClient.getQueryData<CrmCustomFieldDef[]>(queryKey)?.find((r) => r.id === id)
      if (!before) return
      const optimistic: Partial<CrmCustomFieldDef> = { updated_at: localTimestamp() }
      if (patch.label !== undefined) optimistic.label = patch.label
      if (patch.picklistValues !== undefined) optimistic.picklist_values = patch.picklistValues
      patchList((rows) => rows.map((r) => (r.id === id ? { ...r, ...optimistic } : r)))

      const { data: row, error: rpcError } = await supabase.rpc('rpc_crm_custom_field_def_update', {
        p_id: id,
        p_label: patch.label ?? null,
        p_picklist_values: patch.picklistValues ?? null,
        p_sort_order: null,
      })
      if (rpcError) {
        // 通信中に直した別の項目を消さないよう、この更新で変えた列だけ戻す
        const revert: Partial<CrmCustomFieldDef> = { updated_at: before.updated_at }
        if (patch.label !== undefined) revert.label = before.label
        if (patch.picklistValues !== undefined) revert.picklist_values = before.picklist_values
        patchList((rows) => rows.map((r) => (r.id === id ? { ...r, ...revert } : r)))
        throw rpcError
      }
      const saved = row as CrmCustomFieldDef | null
      if (saved) patchList((rows) => rows.map((r) => (r.id === id ? { ...r, updated_at: saved.updated_at, updated_by: saved.updated_by } : r)))
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [cancelInFlightList, patchList, queryClient, spaceId, supabase]
  )

  const deleteDef = useCallback(
    async (id: string): Promise<void> => {
      await cancelInFlightList()
      const before = queryClient.getQueryData<CrmCustomFieldDef[]>(queryKey)?.find((r) => r.id === id)
      if (!before) return
      patchList((rows) => rows.filter((r) => r.id !== id))

      const { error: rpcError } = await supabase.rpc('rpc_crm_custom_field_def_delete', { p_id: id })
      if (rpcError) {
        patchList((rows) => (rows.some((r) => r.id === id) ? rows : [...rows, before]))
        throw rpcError
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [cancelInFlightList, patchList, queryClient, spaceId, supabase]
  )

  const moveDef = useCallback(
    async (id: string, direction: 'up' | 'down'): Promise<void> => {
      await cancelInFlightList()
      const all = queryClient.getQueryData<CrmCustomFieldDef[]>(queryKey) ?? EMPTY_DEFS
      const me = all.find((r) => r.id === id)
      if (!me) return
      const siblings = sortCustomFieldDefs(all.filter((r) => r.sobject === me.sobject))
      const index = siblings.findIndex((r) => r.id === id)
      const target = direction === 'up' ? index - 1 : index + 1
      if (!siblings[target]) return

      // 同じ種類の id を新しい順に並べて、1 回の RPC で並べ替える（DB は 1 から振り直す。途中で止まって半端な並びにならない）
      const ids = siblings.map((r) => r.id)
      ;[ids[index], ids[target]] = [ids[target], ids[index]]
      const before = new Map(siblings.map((r) => [r.id, r.sort_order]))
      const orderOf = new Map(ids.map((rid, i) => [rid, i + 1]))
      patchList((rows) => rows.map((r) => (orderOf.has(r.id) ? { ...r, sort_order: orderOf.get(r.id) as number } : r)))

      const { error: rpcError } = await supabase.rpc('rpc_crm_custom_field_def_reorder', {
        p_space: spaceId,
        p_sobject: me.sobject,
        p_ids: ids,
      })
      if (rpcError) {
        patchList((rows) => rows.map((r) => (before.has(r.id) ? { ...r, sort_order: before.get(r.id) as number } : r)))
        void queryClient.invalidateQueries({ queryKey })
        throw rpcError
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [cancelInFlightList, patchList, queryClient, spaceId, supabase]
  )

  return useMemo(
    () => ({
      defs,
      defsOf,
      isPending: !!spaceId && isPending && !data,
      isLoadingError,
      error: error ?? null,
      createDef,
      updateDef,
      deleteDef,
      moveDef,
    }),
    [defs, defsOf, spaceId, isPending, data, isLoadingError, error, createDef, updateDef, deleteDef, moveDef]
  )
}
