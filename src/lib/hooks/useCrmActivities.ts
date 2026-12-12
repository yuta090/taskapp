'use client'

import { useCallback, useRef } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/client'
import { collectRemainingPages, TASKS_PAGE_SIZE } from '@/lib/supabase/queries'
import { crmQueryKeys } from '@/lib/crm/queryKeys'
import { isListTruncated, markTruncated, shareTruncatedMark } from '@/lib/crm/fetchTruncated'
import type { OpenActivitiesData } from '@/lib/crm/activityCache'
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
import { CRM_ROW_MISSING_MESSAGE, CrmUpdateSkipped, type CrmUpdateOptions } from '@/lib/crm/bulkUpdate'
import { claimWrite, failWrite, pickFields, succeedWrite } from '@/lib/crm/pendingWrites'
import { sendRowUpdate } from '@/lib/crm/rowUpdateQueue'

/**
 * 活動を読む上限。10,000 件までを手元に持ち、見方・絞り込みは手元の全件に対して行う。
 * これを超えるときは先頭（作った新しい順）の 10,000 件だけを出し、画面に断りを出す。
 */
export const CRM_ACTIVITIES_MAX_ROWS = 10000
/**
 * 未完了の ToDo だけを読む上限（全件とは別。部分索引 crm_activities_open_idx で読む）。
 * 超えるときは抜け漏れの判定が当てにならないので、画面は判定を出さず断りを出す。
 */
export const CRM_OPEN_ACTIVITIES_MAX_ROWS = 10000
const PAGE_SIZE = TASKS_PAGE_SIZE

// 読み込み中に毎レンダー新しい [] を返すと、呼び出し側の useMemo / useEffect の依存が毎回変わるため共有定数にする
const EMPTY_ACTIVITIES: CrmActivity[] = []

/** 書く前に、全件・未完了の一覧がそれぞれ未読み込みだったか（書き終えたあとの取り直しの要否） */
interface NeverLoaded {
  all: boolean
  open: boolean
}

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

  let fetchedCount = 0
  const countingFetch = async (from: number, to: number) => {
    const res = await fetchPage(from, to)
    fetchedCount += res.data?.length ?? 0
    return res
  }
  const first = await countingFetch(0, PAGE_SIZE - 1)
  if (first.error) throw first.error
  const rows = await collectRemainingPages<CrmActivity>(first.data ?? [], countingFetch, PAGE_SIZE)
  // 上限に達したかは、重複を除く前の取得件数で決める（境目の重複 1 件で上限に見えなくならないように）
  return markTruncated(rows.slice(0, CRM_ACTIVITIES_MAX_ROWS), fetchedCount >= CRM_ACTIVITIES_MAX_ROWS)
}

/** 未完了の一覧の並び: 期日の早い順（期日なしは後ろ）、同じ日は id。部分索引 (space_id, activity_date) の並びに合わせる */
function compareOpen(a: CrmActivity, b: CrmActivity): number {
  if (a.activity_date !== b.activity_date) {
    if (a.activity_date == null) return 1
    if (b.activity_date == null) return -1
    return a.activity_date < b.activity_date ? -1 : 1
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

/** 手元の行が未完了の一覧に入る条件（読む条件と同じ: Task で、閉じていない） */
const isOpenTask = (row: CrmActivity): boolean => row.sobject === 'Task' && !row.is_closed

export async function fetchOpenActivities(supabase: SupabaseClient, spaceId: string): Promise<OpenActivitiesData> {
  const fetchPage = (from: number, to: number) =>
    from >= CRM_OPEN_ACTIVITIES_MAX_ROWS
      ? Promise.resolve({ data: [] as CrmActivity[], error: null })
      : supabase
          .from('crm_activities')
          .select('*')
          .eq('space_id', spaceId)
          .eq('sobject', 'Task')
          .eq('is_closed', false)
          .order('activity_date', { ascending: true, nullsFirst: false })
          .order('id', { ascending: true })
          .range(from, to)
          .then((res) => ({ data: (res.data ?? null) as CrmActivity[] | null, error: res.error }))

  // 上限に達したかは、ページ間の重複を除く前の件数で決める
  // （取得中に行が増えてページ境界で重複すると、除いた後は上限未満に見える）
  let fetchedCount = 0
  const countingFetch = async (from: number, to: number) => {
    const res = await fetchPage(from, to)
    fetchedCount += res.data?.length ?? 0
    return res
  }
  const first = await countingFetch(0, PAGE_SIZE - 1)
  if (first.error) throw first.error
  const rows = await collectRemainingPages<CrmActivity>(first.data ?? [], countingFetch, PAGE_SIZE)
  return {
    rows: rows.slice(0, CRM_OPEN_ACTIVITIES_MAX_ROWS),
    truncated: fetchedCount >= CRM_OPEN_ACTIVITIES_MAX_ROWS,
  }
}

export interface CreateTodoInput extends Partial<Omit<CrmActivityInsert, 'id' | 'space_id' | 'org_id' | 'subject' | 'sobject'>> {
  subject: string
}

/** 行動（Event）を作る入力。開始と終了は必須（DB の check 制約）。状況・期日などは持たない */
export interface CreateEventInput
  extends Partial<Omit<CrmActivityInsert, 'id' | 'space_id' | 'org_id' | 'subject' | 'sobject' | 'start_at' | 'end_at' | 'status'>> {
  subject: string
  /** 開始（時差つきの文字列。UTC に変換しない） */
  start_at: string
  end_at: string
}

export interface UseCrmActivitiesOptions {
  spaceId: string
  orgId: string
  /** 作った人（楽観的な行の created_by に入れる） */
  meId?: string | null
  /** false の間は取りに行かない（Inspector を開くまで待つ）。既定 true */
  enabled?: boolean
  /**
   * 未完了の ToDo だけの一覧も読む（既定 false）。抜け漏れの判定と ToDo タブの「未完了」は、
   * 全件に入らない古い未完了も数えるため、全件ではなくこちらを使う。書き込みは常に両方へ反映する
   */
  withOpen?: boolean
  /**
   * 全件を読む（既定 true）。未完了の一覧だけで足りる画面（ダッシュボード）は false にして、10,000 件の取得を省く。
   * false のときは書き込みを使わない（書き込みは全件のキャッシュも直すため、書いた行だけの全件ができてしまう）
   */
  withAll?: boolean
}

export interface UseCrmActivitiesResult {
  activities: CrmActivity[]
  /** 一度も取れていない（キャッシュも無い）間だけ true。2 回目以降の表示では false */
  isPending: boolean
  isLoadingError: boolean
  error: Error | null
  /** 上限（10,000 件）まで読んで、まだ続きがありうる */
  truncated: boolean
  /** 未完了の ToDo だけ（withOpen のときだけ読む。期日の早い順） */
  openActivities: CrmActivity[]
  /** 未完了の一覧を一度も取れていない（キャッシュも無い）間だけ true */
  openPending: boolean
  openLoadingError: boolean
  /** 未完了の一覧が上限（10,000 件）まで読んで、まだ続きがありうる。true の間は抜け漏れの判定を出さない */
  openTruncated: boolean
  createTodo: (input: CreateTodoInput) => Promise<CrmActivity>
  createEvent: (input: CreateEventInput) => Promise<CrmActivity>
  updateActivity: (id: string, patch: CrmActivityUpdate, options?: CrmUpdateOptions) => Promise<void>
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
export function useCrmActivities({
  spaceId,
  orgId,
  meId = null,
  enabled = true,
  withOpen = false,
  withAll = true,
}: UseCrmActivitiesOptions): UseCrmActivitiesResult {
  const queryClient = useQueryClient()

  const supabaseRef = useRef<ReturnType<typeof createClient> | null>(null)
  if (supabaseRef.current == null) supabaseRef.current = createClient()
  const supabase = supabaseRef.current as unknown as SupabaseClient

  const queryKey = crmQueryKeys.activities(spaceId)

  const { data, isPending, isLoadingError, error } = useQuery<CrmActivity[]>({
    queryKey,
    queryFn: () => fetchActivities(supabase, spaceId),
    structuralSharing: shareTruncatedMark,
    enabled: enabled && withAll && !!spaceId,
    // staleTime は既定（2 分）。タブを切り替えても取り直さない
  })

  const activities = data ?? EMPTY_ACTIVITIES

  const openKey = crmQueryKeys.openActivities(spaceId)
  const {
    data: openData,
    isPending: openIsPending,
    isLoadingError: openLoadingError,
  } = useQuery<OpenActivitiesData>({
    queryKey: openKey,
    queryFn: () => fetchOpenActivities(supabase, spaceId),
    enabled: enabled && withOpen && !!spaceId,
  })
  const openActivities = openData?.rows ?? EMPTY_ACTIVITIES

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

  // 未完了の一覧へ、1 行の変化を当てる。読んでいないとき（キャッシュが無いとき）は作らない
  // （書いた行だけの一覧が、読み込み済みの顔で出ないように。あとで読めば最新が来る）。
  // row が null なら取り除く。未完了の Task なら期日の並びの位置へ入れ、そうでなければ外す
  const patchOpen = useCallback(
    (id: string, row: CrmActivity | null) => {
      // 切れたかどうかの印（truncated）は引き継ぐ。変わるのは取り直したときだけ
      queryClient.setQueryData<OpenActivitiesData>(openKey, (old) => {
        if (!old) return old
        const rest = old.rows.filter((r) => r.id !== id)
        if (!row || !isOpenTask(row)) return rest.length === old.rows.length ? old : { ...old, rows: rest }
        return { ...old, rows: [...rest, row].sort(compareOpen) }
      })
    },
    // openKey は spaceId から決まる
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queryClient, spaceId]
  )
  // 直す前の行（全件を先に、無ければ未完了の一覧から）
  const findRow = useCallback(
    (id: string): CrmActivity | undefined =>
      queryClient.getQueryData<CrmActivity[]>(queryKey)?.find((r) => r.id === id) ??
      queryClient.getQueryData<OpenActivitiesData>(openKey)?.rows.find((r) => r.id === id),
    // queryKey・openKey は spaceId から決まる
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queryClient, spaceId]
  )
  // 1 行を差し替える（全件と未完了の一覧の両方。行が無ければ何もしない）。差し替えたあとの行を返す
  const replaceRow = useCallback(
    (id: string, mapper: (r: CrmActivity) => CrmActivity): CrmActivity | undefined => {
      const base = findRow(id)
      if (!base) return undefined
      // mapper は 1 回だけ呼ぶ（呼んだ側は mapper の中で保存を登録するので、2 回呼ぶと 1 回の保存を二重に覚える）。
      // base は全件の一覧の行そのもの（全件に無いときは未完了の一覧の行で、全件の map は何も替えない）
      const next = mapper(base)
      queryClient.setQueryData<CrmActivity[]>(queryKey, (old) => (old ? old.map((r) => (r.id === id ? next : r)) : old))
      patchOpen(id, next)
      return next
    },
    // queryKey は spaceId から決まる
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queryClient, spaceId, findRow, patchOpen]
  )

  // 書く前に、通信中の一覧の取得を止める（遅れて届いた古い一覧で、書いた結果を上書きさせない）。
  // 戻り値は「一覧をまだ一度も読めていなかったか」（全件・未完了の別々）。最初の読み込みを止めたときは、
  // 書き終えたあとに取り直さないと一覧が書いた行だけのまま残る
  const cancelInFlightList = useCallback(async (): Promise<NeverLoaded> => {
    const neverLoaded: NeverLoaded = {
      all: queryClient.getQueryState(queryKey)?.data === undefined,
      open: queryClient.getQueryState(openKey)?.data === undefined,
    }
    await Promise.all([queryClient.cancelQueries({ queryKey }), queryClient.cancelQueries({ queryKey: openKey })])
    return neverLoaded
    // queryKey・openKey は spaceId から決まる
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queryClient, spaceId])
  // 書き終えたら「古い」印を付ける。ふだんは 10,000 件の取り直しをここでは走らせない
  const markListStale = useCallback(
    (neverLoaded: NeverLoaded) =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey, refetchType: neverLoaded.all ? 'active' : 'none' }),
        queryClient.invalidateQueries({ queryKey: openKey, refetchType: neverLoaded.open ? 'active' : 'none' }),
        // マイタスクの「営業の ToDo」の欄（組織・本人ごとのキー）。自分の担当・未完了だけなので軽い。
        // 先に通信中の取得を止める（書く前に始まった取得が遅れて届くと、「古い」印が消えて古い行が残るため）
        queryClient
          .cancelQueries({ queryKey: crmQueryKeys.myOpenTodosAll })
          .then(() => queryClient.invalidateQueries({ queryKey: crmQueryKeys.myOpenTodosAll })),
      ]),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queryClient, spaceId]
  )

  // ToDo と行動の作成の共通部分。行動は状況を持たず（既定も入れない）、完了にもならず、未完了の一覧にも入らない
  const createActivity = useCallback(
    async (sobject: 'Task' | 'Event', input: CreateTodoInput | CreateEventInput): Promise<CrmActivity> => {
      const subject = input.subject.trim()
      if (subject === '') throw new Error('件名を入力してください')

      // 状況は、選ばれたときだけ送る。選ばれなければ送らず、DB のトリガーが今の既定の状況を入れる
      // （手元の既定は古いことがある。別の人が既定を変えたあとも、古い既定を送って断られないため）。
      // 手元の行には、読めている既定の状況を仮に入れ、返事が来たら DB が決めた値に差し替える
      const chosenStatus = sobject === 'Task' ? ((input as CreateTodoInput).status ?? null) : null
      let statusName: string | null = null
      if (sobject === 'Task') {
        statusName = chosenStatus ?? defaultTodoStatusOf(statusesNow())?.api_name ?? null
      } else {
        const event = input as CreateEventInput
        if (!event.start_at || !event.end_at) throw new Error('開始と終了を入力してください')
      }

      const id = crypto.randomUUID()
      const now = localTimestamp()
      const payload: CrmActivityInsert = {
        ...normalizeText(input),
        subject,
        id,
        space_id: spaceId,
        org_id: orgId,
        sobject,
        ...(chosenStatus ? { status: chosenStatus } : {}),
      }

      const closed = sobject === 'Task' ? (statusesNow().find((s) => s.api_name === statusName)?.is_closed ?? false) : false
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
      patchOpen(id, optimistic)

      const { data: created, error: err } = await supabase
        .from('crm_activities')
        .insert(payload)
        .select('*')
        .single()

      if (err) {
        patchOpen(id, null)
        if (neverLoaded.all) {
          // 最初の読み込みを止めていたら、全件を読み込む前に戻して取り直す（書いた行を外した空の一覧が、
          // 読み込み済みの顔で残らないように。取り直しの間は読み込み中、失敗すれば読み込みの失敗になる）
          void queryClient.resetQueries({ queryKey, exact: true })
        } else {
          // 一覧が無い（別の作成の失敗で、読み込む前に戻した）なら作らない。空の一覧を読み込み済みの顔で出さないため
          queryClient.setQueryData<CrmActivity[]>(queryKey, (old) => (old ? old.filter((r) => r.id !== id) : old))
        }
        if (neverLoaded.open) void markListStale({ all: false, open: true })
        const fallback = sobject === 'Task' ? 'ToDo を作れませんでした' : '行動を作れませんでした'
        throw err instanceof Error ? err : new Error((err as { message?: string }).message ?? fallback)
      }

      // 更新時刻などに加え、選ばれなかった状況は DB が決めた値を取り込む（通信中に状況を直していたら、その値を残す）
      const serverOwned = pickServerOwned(created as CrmActivity)
      const serverStatus = (created as CrmActivity).status
      const adoptStatus = sobject === 'Task' && !chosenStatus && serverStatus !== undefined
      replaceRow(id, (r) => ({ ...r, ...serverOwned, ...(adoptStatus && r.status === optimistic.status ? { status: serverStatus } : {}) }))
      const saved: CrmActivity = { ...optimistic, ...serverOwned, ...(adoptStatus ? { status: serverStatus } : {}) }
      // 保存した行が一覧に無い（別の作成の失敗で、最初の読み込みからやり直した）なら、その一覧も取り直す。
      // 一覧がまだ無いときの取得は、通信中のものに相乗りする（その取得は保存の前に読んでいるかもしれない）ので、
      // 止めてから取り直す。未完了の一覧も同じ。
      // 一覧に行があっても、取得が通信中なら保存の前に読んだ結果で行を消すかもしれないので、同じく止めて取り直す
      const fetching = (key: readonly unknown[]) => queryClient.getQueryState(key)?.fetchStatus === 'fetching'
      const redoAll =
        fetching(queryKey) || !(queryClient.getQueryData<CrmActivity[]>(queryKey)?.some((r) => r.id === id) ?? false)
      const redoOpen =
        isOpenTask(saved) &&
        (fetching(openKey) ||
          !(queryClient.getQueryData<OpenActivitiesData>(openKey)?.rows.some((r) => r.id === id) ?? false))
      await Promise.all([
        redoAll ? queryClient.cancelQueries({ queryKey, exact: true }) : undefined,
        redoOpen ? queryClient.cancelQueries({ queryKey: openKey, exact: true }) : undefined,
      ])
      void markListStale({ all: neverLoaded.all || redoAll, open: neverLoaded.open || redoOpen })
      return saved
    },
    // queryKey は spaceId から決まる
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queryClient, spaceId, orgId, meId, supabase, statusesNow, accountOf, patchList, patchOpen, replaceRow, cancelInFlightList, markListStale]
  )

  const createTodo = useCallback((input: CreateTodoInput) => createActivity('Task', input), [createActivity])
  const createEvent = useCallback((input: CreateEventInput) => createActivity('Event', input), [createActivity])

  const updateActivity = useCallback(
    async (id: string, rawPatch: CrmActivityUpdate, { requireRow = false, shouldSend }: CrmUpdateOptions = {}): Promise<void> => {
      const patch = normalizeText(rawPatch)
      if (typeof patch.subject === 'string') {
        patch.subject = patch.subject.trim()
        if (patch.subject === '') throw new Error('件名を入力してください')
      }
      const keys = Object.keys(patch) as Array<keyof CrmActivityUpdate>
      const neverLoaded = await cancelInFlightList()
      const current = findRow(id)
      if (!current) {
        // まとめて変更からは、一覧に無い行を「変えられた」と数えないよう失敗にする
        if (requireRow) {
          void markListStale(neverLoaded)
          throw new Error(CRM_ROW_MISSING_MESSAGE)
        }
        return
      }
      if (shouldSend && !shouldSend()) {
        void markListStale(neverLoaded)
        throw new CrmUpdateSkipped()
      }
      // 失敗したときに戻す、直す前の値（この項目だけ戻す。ほかの項目の変更は巻き込まない）。
      // 状況から作り直した完了・完了した時刻と、関連先から作り直した取引先も、一緒に戻す
      const relationChanged = RELATION_KEYS.some((k) => k in patch)
      const previousOf = (base: CrmActivity) => {
        const previous: Partial<CrmActivity> = {}
        for (const key of keys) (previous as Record<string, unknown>)[key] = base[key as keyof CrmActivity]
        if ('status' in patch) {
          previous.is_closed = base.is_closed
          previous.completed_at = base.completed_at
        }
        if (relationChanged) previous.account_id = base.account_id
        return previous
      }

      const statuses = statusesNow()
      const now = localTimestamp()
      // 並び（作った新しい順）は変えない。直した行をその場で差し替える（未完了の一覧は、完了にすると外れ、戻すと入る）
      // 手元へ入れた行（入れられたときだけ、失敗で戻す値を覚える）
      const appliedRef: { row: CrmActivity | null } = { row: null }
      let writeToken: number | null = null
      const applyOptimistic = () => {
        replaceRow(id, (r) => {
          const next = withDerivedActivity(r, patch, statuses, now)
          if (relationChanged) {
            const account = accountOf(next)
            // 責任者を外しただけで他に関連先が無いときは、いまの取引先を残す（DB と同じ）
            next.account_id = account ?? (r.who_contact_id && !next.who_contact_id && !next.what_account_id && !next.what_opportunity_id ? r.account_id : null)
          }
          const row = { ...next, updated_at: now }
          appliedRef.row = row
          writeToken = claimWrite('crm_activities', id, previousOf(r))
          return row
        })
      }
      const revert = () => {
        if (writeToken === null) return
        const back = failWrite<CrmActivity>('crm_activities', id, writeToken)
        replaceRow(id, (r) => ({ ...r, ...back }))
      }

      // 同じ行の前の保存の返事を待ってから送る。まとめて変更は送る直前に確かめてから手元へ入れる
      const { data: updated, error: err } = await sendRowUpdate({
        key: `crm_activities:${id}`,
        shouldSend,
        apply: applyOptimistic,
        revert,
        send: () => supabase.from('crm_activities').update(patch).eq('id', id).select('*').single(),
      })

      if (err) {
        revert()
        throw err instanceof Error ? err : new Error((err as { message?: string }).message ?? '保存できませんでした')
      }
      // 成功を入れる前に、通信中の一覧の取得を止める。DB に入る前に始まった読み直しが返事より後に届くと、
      // 古い値で一覧を戻してしまう（「古い」印は残るので、次に画面へ戻ったときに読み直す）
      await cancelInFlightList()
      // この保存で書いた項目は、返ってきた値（DB に入った値）を取り込む。通信中の読み直しで古い値に
      // 上書きされていても直す（あとの返事待ちの保存が触っている項目は、その楽観更新を残す）
      const confirmed = writeToken !== null ? pickFields(updated as CrmActivity, succeedWrite('crm_activities', id, writeToken)) : {}

      const serverOwned = pickServerOwned(updated as CrmActivity)
      replaceRow(id, (r) => ({ ...r, ...confirmed, ...serverOwned }))
      void markListStale(neverLoaded)
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queryClient, spaceId, supabase, statusesNow, accountOf, findRow, replaceRow, cancelInFlightList, markListStale]
  )

  const deleteActivity = useCallback(
    async (id: string): Promise<void> => {
      const neverLoaded = await cancelInFlightList()
      const rows = queryClient.getQueryData<CrmActivity[]>(queryKey) ?? EMPTY_ACTIVITIES
      const index = rows.findIndex((r) => r.id === id)
      const removed = findRow(id) ?? null

      patchList((list) => list.filter((r) => r.id !== id))
      patchOpen(id, null)

      const { error: err } = await supabase.from('crm_activities').delete().eq('id', id)

      if (err) {
        if (removed) {
          // 元の位置へ戻す（別の変更で件数が変わっていても範囲に収める）
          if (index >= 0) {
            patchList((list) => {
              if (list.some((r) => r.id === id)) return list
              const next = [...list]
              next.splice(Math.min(index, next.length), 0, removed)
              return next
            })
          }
          patchOpen(id, removed)
        }
        throw err instanceof Error ? err : new Error((err as { message?: string }).message ?? '削除できませんでした')
      }

      void markListStale(neverLoaded)
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queryClient, spaceId, supabase, patchList, patchOpen, findRow, cancelInFlightList, markListStale]
  )

  return {
    activities,
    isPending: withAll && !!spaceId && isPending && !data,
    isLoadingError,
    error: error ?? null,
    truncated: isListTruncated(data, CRM_ACTIVITIES_MAX_ROWS),
    openActivities,
    openPending: withOpen && !!spaceId && openIsPending && !openData,
    openLoadingError,
    openTruncated: openData?.truncated ?? false,
    createTodo,
    createEvent,
    updateActivity,
    deleteActivity,
  }
}
