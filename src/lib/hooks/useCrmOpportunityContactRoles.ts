'use client'

import { useCallback, useRef } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/client'
import { crmQueryKeys } from '@/lib/crm/queryKeys'
import { localTimestamp } from '@/lib/crm/time'
import { nullIfBlank } from '@/lib/crm/contactFields'
import type { CrmOpportunityContactRole, CrmOpportunityContactRoleInsert } from '@/types/database'

const TABLE = 'crm_opportunity_contact_roles'

// 読み込み中に毎レンダー新しい [] を返すと、呼び出し側の useMemo / useEffect の依存が毎回変わるため共有定数にする
const EMPTY_ROLES: CrmOpportunityContactRole[] = []

/** DB が決める列。返事が来たら、これだけを手元の行へ取り込む（通信中に直した別の項目を消さないため） */
const SERVER_OWNED_KEYS = ['updated_at', 'updated_by', 'created_by', 'created_at'] as const

function pickServerOwned(row: Partial<CrmOpportunityContactRole> | null | undefined): Partial<CrmOpportunityContactRole> {
  const out: Record<string, unknown> = {}
  if (!row) return out as Partial<CrmOpportunityContactRole>
  for (const key of SERVER_OWNED_KEYS) {
    if (row[key] !== undefined) out[key] = row[key]
  }
  return out as Partial<CrmOpportunityContactRole>
}

function toError(err: unknown, fallback: string): Error {
  return err instanceof Error ? err : new Error((err as { message?: string } | null)?.message ?? fallback)
}

export interface UseCrmOpportunityContactRolesOptions {
  spaceId: string
  orgId: string
  /** 責任者を読む商談。空の間は取りに行かない */
  opportunityId: string
  /** 作った人（楽観的な行の created_by に入れる） */
  meId?: string | null
  /** false の間は取りに行かない。既定 true */
  enabled?: boolean
}

export interface UseCrmOpportunityContactRolesResult {
  roles: CrmOpportunityContactRole[]
  /** 一度も取れていない（キャッシュも無い）間だけ true */
  isPending: boolean
  isLoadingError: boolean
  error: Error | null
  /** 責任者（取引先の担当者）を商談に付ける。役割は未設定でもよい */
  addRole: (contactId: string, role?: string | null) => Promise<void>
  /** 役割を直す。空文字は未設定（null）にする */
  setRole: (id: string, role: string) => Promise<void>
  /** 主を付ける・外す。付けるときは今の主を先に外す（主は商談に 1 人だけ） */
  setPrimary: (id: string, isPrimary: boolean) => Promise<void>
  removeRole: (id: string) => Promise<void>
}

async function fetchRoles(supabase: SupabaseClient, spaceId: string, opportunityId: string): Promise<CrmOpportunityContactRole[]> {
  const { data, error } = await supabase
    .from(TABLE)
    .select('*')
    .eq('space_id', spaceId)
    .eq('opportunity_id', opportunityId)
    .order('created_at', { ascending: true })
    .order('id', { ascending: true })
  if (error) throw error
  return (data ?? []) as CrmOpportunityContactRole[]
}

/**
 * 商談 1 件の責任者（SF の OpportunityContactRole）を読む。
 * - 商談ごとに数件なので、space 全件ではなく開いた商談の分だけ取る（ページングなし）
 * - 付ける・役割を直す・主を付け替える・外すはすべて楽観的（通信の前に画面へ反映し、失敗したらその分だけ戻す）
 */
export function useCrmOpportunityContactRoles({
  spaceId,
  orgId,
  opportunityId,
  meId = null,
  enabled = true,
}: UseCrmOpportunityContactRolesOptions): UseCrmOpportunityContactRolesResult {
  const queryClient = useQueryClient()

  const supabaseRef = useRef<ReturnType<typeof createClient> | null>(null)
  if (supabaseRef.current == null) supabaseRef.current = createClient()
  const supabase = supabaseRef.current as unknown as SupabaseClient

  const queryKey = crmQueryKeys.opportunityContactRoles(spaceId, opportunityId)

  const { data, isPending, isLoadingError, error } = useQuery<CrmOpportunityContactRole[]>({
    queryKey,
    queryFn: () => fetchRoles(supabase, spaceId, opportunityId),
    enabled: enabled && !!spaceId && !!opportunityId,
  })

  const roles = data ?? EMPTY_ROLES

  const patchList = useCallback(
    (updater: (rows: CrmOpportunityContactRole[]) => CrmOpportunityContactRole[]) => {
      queryClient.setQueryData<CrmOpportunityContactRole[]>(queryKey, (old) => updater(old ?? EMPTY_ROLES))
    },
    // queryKey は spaceId・opportunityId から決まる
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queryClient, spaceId, opportunityId]
  )

  const readList = useCallback(
    () => queryClient.getQueryData<CrmOpportunityContactRole[]>(queryKey) ?? EMPTY_ROLES,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queryClient, spaceId, opportunityId]
  )

  // 書く前に、通信中の取得を止める（遅れて届いた古い一覧で、書いた結果を上書きさせない）。
  // 戻り値は「一覧をまだ一度も読めていなかったか」。最初の読み込みを止めたときは書き終えたあとに取り直す
  const cancelInFlightList = useCallback(async (): Promise<boolean> => {
    const neverLoaded = queryClient.getQueryState(queryKey)?.data === undefined
    await queryClient.cancelQueries({ queryKey })
    return neverLoaded
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queryClient, spaceId, opportunityId])
  const markListStale = useCallback(
    (neverLoaded: boolean) => queryClient.invalidateQueries({ queryKey, refetchType: neverLoaded ? 'active' : 'none' }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queryClient, spaceId, opportunityId]
  )

  /** 1 行の列を更新する。失敗は例外で返し、成功したら DB が決めた列だけ手元へ取り込む */
  const updateRow = useCallback(
    async (id: string, patch: { role?: string | null; is_primary?: boolean }): Promise<void> => {
      const { data: updated, error: err } = await supabase.from(TABLE).update(patch).eq('id', id).select('*').single()
      if (err) throw toError(err, '保存できませんでした')
      const serverOwned = pickServerOwned(updated as CrmOpportunityContactRole | null)
      patchList((rows) => rows.map((r) => (r.id === id ? { ...r, ...serverOwned } : r)))
    },
    [supabase, patchList]
  )

  const addRole = useCallback(
    async (contactId: string, role?: string | null): Promise<void> => {
      if (readList().some((r) => r.contact_id === contactId)) throw new Error('この責任者はすでに追加されています')

      const id = crypto.randomUUID()
      const now = localTimestamp()
      const payload: CrmOpportunityContactRoleInsert = {
        id,
        space_id: spaceId,
        org_id: orgId,
        opportunity_id: opportunityId,
        contact_id: contactId,
        role: nullIfBlank(role ?? ''),
        is_primary: false,
      }
      const optimistic: CrmOpportunityContactRole = {
        sf_id: null,
        custom_fields: {},
        ...payload,
        id,
        role: payload.role ?? null,
        is_primary: false,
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
        throw toError(err, '責任者を追加できませんでした')
      }

      const serverOwned = pickServerOwned(created as CrmOpportunityContactRole | null)
      patchList((rows) => rows.map((r) => (r.id === id ? { ...r, ...serverOwned } : r)))
      void markListStale(neverLoaded)
    },
    [spaceId, orgId, opportunityId, meId, supabase, readList, patchList, cancelInFlightList, markListStale]
  )

  const setRole = useCallback(
    async (id: string, rawRole: string): Promise<void> => {
      const role = nullIfBlank(rawRole)
      const neverLoaded = await cancelInFlightList()
      const current = readList().find((r) => r.id === id)
      if (!current) return
      const previous = current.role

      patchList((rows) => rows.map((r) => (r.id === id ? { ...r, role } : r)))
      try {
        await updateRow(id, { role })
      } catch (e) {
        patchList((rows) => rows.map((r) => (r.id === id ? { ...r, role: previous } : r)))
        throw e
      }
      void markListStale(neverLoaded)
    },
    [readList, patchList, updateRow, cancelInFlightList, markListStale]
  )

  const setPrimary = useCallback(
    async (id: string, isPrimary: boolean): Promise<void> => {
      const neverLoaded = await cancelInFlightList()
      const rows = readList()
      const target = rows.find((r) => r.id === id)
      if (!target || target.is_primary === isPrimary) return
      // 主は商談に 1 人だけ。付けるときは、今の主を先に外す
      const old = isPrimary ? rows.find((r) => r.is_primary && r.id !== id) : undefined

      const setFlags = (flags: Record<string, boolean>) =>
        patchList((list) => list.map((r) => (r.id in flags ? { ...r, is_primary: flags[r.id] } : r)))
      const before: Record<string, boolean> = { [id]: target.is_primary }
      const after: Record<string, boolean> = { [id]: isPrimary }
      if (old) {
        before[old.id] = true
        after[old.id] = false
      }

      setFlags(after)
      try {
        // 1 回目: 今の主を外す（先に外さないと、主が 1 人だけの部分一意索引にぶつかる）
        if (old) await updateRow(old.id, { is_primary: false })
      } catch (e) {
        setFlags(before)
        throw e
      }
      try {
        // 2 回目: 対象の行の主を付ける・外す
        await updateRow(id, { is_primary: isPrimary })
      } catch (e) {
        setFlags(before)
        // 1 回目で外した主を、DB でも元に戻す（戻せなかったときは次の取得で DB の状態に揃う）
        if (old) {
          const { error: restoreErr } = await supabase.from(TABLE).update({ is_primary: true }).eq('id', old.id)
          if (restoreErr) void queryClient.invalidateQueries({ queryKey })
        }
        throw e
      }
      void markListStale(neverLoaded)
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queryClient, spaceId, opportunityId, supabase, readList, patchList, updateRow, cancelInFlightList, markListStale]
  )

  const removeRole = useCallback(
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
    },
    [supabase, readList, patchList, cancelInFlightList, markListStale]
  )

  return {
    roles,
    isPending: !!spaceId && !!opportunityId && isPending && !data,
    isLoadingError,
    error: error ?? null,
    addRole,
    setRole,
    setPrimary,
    removeRole,
  }
}
