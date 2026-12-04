'use client'

import { useCallback, useRef } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/client'
import { collectRemainingPages, TASKS_PAGE_SIZE } from '@/lib/supabase/queries'
import { crmQueryKeys } from '@/lib/crm/queryKeys'
import { localTimestamp } from '@/lib/crm/time'
import { nullIfBlank } from '@/lib/crm/contactFields'
import { activityAccountId, defaultTodoStatusOf, withDerivedActivity } from '@/lib/crm/activityFields'
import type {
  CrmActivity,
  CrmActivityInsert,
  CrmActivityUpdate,
  CrmContact,
  CrmOpportunity,
  CrmTaskStatus,
} from '@/types/database'

/**
 * 活動を読む上限。10,000 件までを手元に持ち、見方・絞り込みは手元の全件に対して行う。
 * これを超えるときは先頭（作った新しい順）の 10,000 件だけを出し、画面に断りを出す。
 */
export const CRM_ACTIVITIES_MAX_ROWS = 10000
const PAGE_SIZE = TASKS_PAGE_SIZE

// 読み込み中に毎レンダー新しい [] を返すと、呼び出し側の useMemo / useEffect の依存が毎回変わるため共有定数にする
const EMPTY_ACTIVITIES: CrmActivity[] = []

/** DB が決める列。更新が返ってきたら、これだけを手元の行へ取り込む（通信中に直した別の項目を消さないため） */
const SERVER_OWNED_KEYS = ['updated_at', 'updated_by', 'created_by', 'created_at', 'account_id', 'is_closed', 'completed_at'] as const

function pickServerOwned(row: Partial<CrmActivity> | null | undefined): Partial<CrmActivity> {
  const out: Record<string, unknown> = {}
  if (!row) return out as Partial<CrmActivity>
  for (const key of SERVER_OWNED_KEYS) {
    if (row[key] !== undefined) out[key] = row[key]
  }
  return out as Partial<CrmActivity>
}

/** 空欄を null にして保存する、任意の文字の項目（件名 subject・説明 description は別に扱う） */
const NULLABLE_TEXT_KEYS = ['priority', 'task_subtype', 'call_type', 'location'] as const

function normalizeText<T extends CrmActivityUpdate>(input: T): T {
  const out: Record<string, unknown> = { ...input }
  for (const key of NULLABLE_TEXT_KEYS) {
    if (typeof out[key] === 'string') out[key] = nullIfBlank(out[key] as string)
  }
  return out as T
}

/** 関連先が変わる更新か（手元の取引先を作り直す） */
const RELATION_KEYS = ['what_account_id', 'what_opportunity_id', 'who_contact_id'] as const

async function fetchActivities(supabase: SupabaseClient, spaceId: string): Promise<CrmActivity[]> {
  const fetchPage = (from: number, to: number) =>
    // 上限を超える分は取りに行かない（空で返して読み切り扱いにする）
    from >= CRM_ACTIVITIES_MAX_ROWS
      ? Promise.resolve({ data: [] as CrmActivity[], error: null })
      : supabase
          .from('crm_activities')
          .select('*')
          .eq('space_id', spaceId)
          .order('created_at', { ascending: false })
          .order('id', { ascending: true })
          .range(from, to)
          .then((res) => ({ data: (res.data ?? null) as CrmActivity[] | null, error: res.error }))

  const first = await fetchPage(0, PAGE_SIZE - 1)
  if (first.error) throw first.error
  const rows = await collectRemainingPages<CrmActivity>(first.data ?? [], fetchPage, PAGE_SIZE)
  return rows.slice(0, CRM_ACTIVITIES_MAX_ROWS)
}

export interface CreateTodoInput extends Partial<Omit<CrmActivityInsert, 'id' | 'space_id' | 'org_id' | 'subject' | 'sobject'>> {
  subject: string
}

export interface UseCrmActivitiesOptions {
  spaceId: string
  orgId: string
  /** 作った人（楽観的な行の created_by に入れる） */
  meId?: string | null
  /** false の間は取りに行かない（Inspector を開くまで待つ）。既定 true */
  enabled?: boolean
}

export interface UseCrmActivitiesResult {
  activities: CrmActivity[]
  /** 一度も取れていない（キャッシュも無い）間だけ true。2 回目以降の表示では false */
  isPending: boolean
  isLoadingError: boolean
  error: Error | null
  /** 上限（10,000 件）まで読んで、まだ続きがありうる */
  truncated: boolean
  createTodo: (input: CreateTodoInput) => Promise<CrmActivity>
  updateActivity: (id: string, patch: CrmActivityUpdate) => Promise<void>
  deleteActivity: (id: string) => Promise<void>
}

/**
 * space の活動を全件読む（1000 件ずつ range で・上限 10,000 件）。
 * - 読む条件は URL の spaceId だけ。自分のチェックを待たない（権限が無ければ RLS が 0 件を返す）
 * - 絞り込み（担当・関連先）はキーに入れず、呼び出し側が手元の全件に当てる
 * - 商談・取引先・責任者の Inspector の「活動」の節も、この全件から関連先ごとに絞る（関連先ごとに取り直さない）
 * - 作る・直す・消すはすべて楽観的（通信の前に画面へ反映し、失敗したらその分だけ戻す）
 * - 状況の属性は useCrmTaskStatuses のキャッシュから、取引先は商談・責任者のキャッシュから読む（手元の行を作るため）
 */
export function useCrmActivities({ spaceId, orgId, meId = null, enabled = true }: UseCrmActivitiesOptions): UseCrmActivitiesResult {
  const queryClient = useQueryClient()

  const supabaseRef = useRef<ReturnType<typeof createClient> | null>(null)
  if (supabaseRef.current == null) supabaseRef.current = createClient()
  const supabase = supabaseRef.current as unknown as SupabaseClient

  const queryKey = crmQueryKeys.activities(spaceId)

  const { data, isPending, isLoadingError, error } = useQuery<CrmActivity[]>({
    queryKey,
    queryFn: () => fetchActivities(supabase, spaceId),
    enabled: enabled && !!spaceId,
    // staleTime は既定（2 分）。タブを切り替えても取り直さない
  })

  const activities = data ?? EMPTY_ACTIVITIES

  const statusesNow = useCallback(
    () => queryClient.getQueryData<CrmTaskStatus[]>(crmQueryKeys.taskStatuses(spaceId)) ?? [],
    [queryClient, spaceId]
  )
  const accountOf = useCallback(
    (row: Pick<CrmActivity, 'what_account_id' | 'what_opportunity_id' | 'who_contact_id'>) =>
      activityAccountId(
        row,
        queryClient.getQueryData<CrmOpportunity[]>(crmQueryKeys.opportunities(spaceId)) ?? [],
        queryClient.getQueryData<CrmContact[]>(crmQueryKeys.contacts(spaceId)) ?? []
      ),
    [queryClient, spaceId]
  )

  const patchList = useCallback(
    (updater: (rows: CrmActivity[]) => CrmActivity[]) => {
      queryClient.setQueryData<CrmActivity[]>(queryKey, (old) => updater(old ?? EMPTY_ACTIVITIES))
    },
    // queryKey は spaceId から決まる
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queryClient, spaceId]
  )

  // 書く前に、通信中の一覧の取得を止める（遅れて届いた古い一覧で、書いた結果を上書きさせない）。
  // 戻り値は「一覧をまだ一度も読めていなかったか」。最初の読み込みを止めたときは、
  // 書き終えたあとに取り直さないと一覧が書いた行だけのまま残る
  const cancelInFlightList = useCallback(async (): Promise<boolean> => {
    const neverLoaded = queryClient.getQueryState(queryKey)?.data === undefined
    await queryClient.cancelQueries({ queryKey })
    return neverLoaded
    // queryKey は spaceId から決まる
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queryClient, spaceId])
  // 書き終えたら「古い」印を付ける。ふだんは 10,000 件の取り直しをここでは走らせない
  const markListStale = useCallback(
    (neverLoaded: boolean) =>
      queryClient.invalidateQueries({ queryKey, refetchType: neverLoaded ? 'active' : 'none' }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queryClient, spaceId]
  )

  const createTodo = useCallback(
    async (input: CreateTodoInput): Promise<CrmActivity> => {
      const subject = input.subject.trim()
      if (subject === '') throw new Error('件名を入力してください')

      const statusName = input.status ?? defaultTodoStatusOf(statusesNow())?.api_name
      if (!statusName) throw new Error('状況を読み込めていません。少し待ってからもう一度お試しください')

      const id = crypto.randomUUID()
      const now = localTimestamp()
      const payload: CrmActivityInsert = {
        ...normalizeText(input),
        subject,
        id,
        space_id: spaceId,
        org_id: orgId,
        sobject: 'Task',
        status: statusName,
      }

      const closed = statusesNow().find((s) => s.api_name === statusName)?.is_closed ?? false
      const optimistic: CrmActivity = {
        sf_id: null,
        custom_fields: {},
        description: '',
        owner_id: null,
        who_contact_id: null,
        who_lead_id: null,
        what_account_id: null,
        what_opportunity_id: null,
        activity_date: null,
        priority: null,
        task_subtype: null,
        call_type: null,
        is_reminder_set: false,
        reminder_at: null,
        start_at: null,
        end_at: null,
        is_all_day: false,
        location: null,
        ...payload,
        id,
        subject,
        status: statusName,
        account_id: accountOf({
          what_account_id: payload.what_account_id ?? null,
          what_opportunity_id: payload.what_opportunity_id ?? null,
          who_contact_id: payload.who_contact_id ?? null,
        }),
        is_closed: closed,
        completed_at: closed ? now : null,
        created_by: meId,
        updated_by: null,
        created_at: now,
        updated_at: now,
      } as CrmActivity

      const neverLoaded = await cancelInFlightList()
      patchList((rows) => [optimistic, ...rows])

      const { data: created, error: err } = await supabase
        .from('crm_activities')
        .insert(payload)
        .select('*')
        .single()

      if (err) {
        patchList((rows) => rows.filter((r) => r.id !== id))
        throw err instanceof Error ? err : new Error((err as { message?: string }).message ?? 'ToDo を作れませんでした')
      }

      const serverOwned = pickServerOwned(created as CrmActivity)
      patchList((rows) => rows.map((r) => (r.id === id ? { ...r, ...serverOwned } : r)))
      void markListStale(neverLoaded)
      return { ...optimistic, ...serverOwned }
    },
    [spaceId, orgId, meId, supabase, statusesNow, accountOf, patchList, cancelInFlightList, markListStale]
  )

  const updateActivity = useCallback(
    async (id: string, rawPatch: CrmActivityUpdate): Promise<void> => {
      const patch = normalizeText(rawPatch)
      if (typeof patch.subject === 'string') {
        patch.subject = patch.subject.trim()
        if (patch.subject === '') throw new Error('件名を入力してください')
      }
      const keys = Object.keys(patch) as Array<keyof CrmActivityUpdate>
      const neverLoaded = await cancelInFlightList()
      const current = queryClient.getQueryData<CrmActivity[]>(queryKey)?.find((r) => r.id === id)
      if (!current) return
      // 失敗したときに戻す、直す前の値（この項目だけ戻す。ほかの項目の変更は巻き込まない）。
      // 状況から作り直した完了・完了した時刻と、関連先から作り直した取引先も、一緒に戻す
      const previous: Partial<CrmActivity> = {}
      for (const key of keys) (previous as Record<string, unknown>)[key] = current[key as keyof CrmActivity]
      if ('status' in patch) {
        previous.is_closed = current.is_closed
        previous.completed_at = current.completed_at
      }
      const relationChanged = RELATION_KEYS.some((k) => k in patch)
      if (relationChanged) previous.account_id = current.account_id

      const statuses = statusesNow()
      const now = localTimestamp()
      // 並び（作った新しい順）は変えない。直した行をその場で差し替える
      patchList((rows) =>
        rows.map((r) => {
          if (r.id !== id) return r
          const next = withDerivedActivity(r, patch, statuses, now)
          if (relationChanged) {
            const account = accountOf(next)
            // 責任者を外しただけで他に関連先が無いときは、いまの取引先を残す（DB と同じ）
            next.account_id = account ?? (r.who_contact_id && !next.who_contact_id && !next.what_account_id && !next.what_opportunity_id ? r.account_id : null)
          }
          return { ...next, updated_at: now }
        })
      )

      const { data: updated, error: err } = await supabase
        .from('crm_activities')
        .update(patch)
        .eq('id', id)
        .select('*')
        .single()

      if (err) {
        patchList((rows) => rows.map((r) => (r.id === id ? ({ ...r, ...previous } as CrmActivity) : r)))
        throw err instanceof Error ? err : new Error((err as { message?: string }).message ?? '保存できませんでした')
      }

      const serverOwned = pickServerOwned(updated as CrmActivity)
      patchList((rows) => rows.map((r) => (r.id === id ? { ...r, ...serverOwned } : r)))
      void markListStale(neverLoaded)
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queryClient, spaceId, supabase, statusesNow, accountOf, patchList, cancelInFlightList, markListStale]
  )

  const deleteActivity = useCallback(
    async (id: string): Promise<void> => {
      const neverLoaded = await cancelInFlightList()
      const rows = queryClient.getQueryData<CrmActivity[]>(queryKey) ?? EMPTY_ACTIVITIES
      const index = rows.findIndex((r) => r.id === id)
      const removed = index >= 0 ? rows[index] : null

      patchList((list) => list.filter((r) => r.id !== id))

      const { error: err } = await supabase.from('crm_activities').delete().eq('id', id)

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
        throw err instanceof Error ? err : new Error((err as { message?: string }).message ?? '削除できませんでした')
      }

      void markListStale(neverLoaded)
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queryClient, spaceId, supabase, patchList, cancelInFlightList, markListStale]
  )

  return {
    activities,
    isPending: !!spaceId && isPending && !data,
    isLoadingError,
    error: error ?? null,
    truncated: activities.length >= CRM_ACTIVITIES_MAX_ROWS,
    createTodo,
    updateActivity,
    deleteActivity,
  }
}
