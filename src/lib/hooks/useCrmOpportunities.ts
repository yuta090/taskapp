'use client'

import { useCallback, useRef } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/client'
import { collectRemainingPages, TASKS_PAGE_SIZE } from '@/lib/supabase/queries'
import { crmQueryKeys } from '@/lib/crm/queryKeys'
import { recordOpportunitiesTruncated } from '@/lib/crm/fetchTruncated'
import { syncActivitiesAfterAccountMove, syncActivitiesAfterOpportunityDelete } from '@/lib/crm/activityCache'
import { localTimestamp } from '@/lib/crm/time'
import { nullIfBlank } from '@/lib/crm/contactFields'
import { defaultCloseDate, defaultStageOf } from '@/lib/crm/opportunityFields'
import type {
  CrmOpportunity,
  CrmOpportunityInsert,
  CrmOpportunityStage,
  CrmOpportunityUpdate,
} from '@/types/database'
import { CRM_ROW_MISSING_MESSAGE, CrmUpdateSkipped, type CrmUpdateOptions } from '@/lib/crm/bulkUpdate'
import { claimWrite, failWrite, pickFields, succeedWrite } from '@/lib/crm/pendingWrites'
import { resetRowUpdateQueuesForTest, sendRowUpdate } from '@/lib/crm/rowUpdateQueue'

/**
 * 商談を読む上限。10,000 件までを手元に持ち、見方・検索・絞り込みは手元の全件に対して行う。
 * これを超えるときは先頭（更新の新しい順）の 10,000 件だけを出し、画面に断りを出す。
 */
export const CRM_OPPORTUNITIES_MAX_ROWS = 10000
const PAGE_SIZE = TASKS_PAGE_SIZE

// 読み込み中に毎レンダー新しい [] を返すと、呼び出し側の useMemo / useEffect の依存が毎回変わるため共有定数にする
const EMPTY_OPPORTUNITIES: CrmOpportunity[] = []

/** DB が決める列。更新が返ってきたら、これだけを手元の行へ取り込む（通信中に直した別の項目を消さないため） */
const SERVER_OWNED_KEYS = ['updated_at', 'updated_by', 'created_by', 'created_at'] as const

function pickServerOwned(row: Partial<CrmOpportunity> | null | undefined): Partial<CrmOpportunity> {
  const out: Record<string, unknown> = {}
  if (!row) return out as Partial<CrmOpportunity>
  for (const key of SERVER_OWNED_KEYS) {
    if (row[key] !== undefined) out[key] = row[key]
  }
  return out as Partial<CrmOpportunity>
}

/**
 * フェーズから DB のトリガーが決める値（完了・受注・確度・予想区分、作るときの既定のフェーズ）を、
 * 返ってきた行から手元へ取り込む。applied は、通信の前に手元へ入れた行。
 * 通信中にフェーズを直し直していたら、その更新の返事が値を持ってくるので、この返事は何も取り込まない。
 * 確度・予想区分は、通信中に直した値を消さないよう、手元がまだ applied のままのときだけ取り込む。
 */
function mergeStageDerived(
  row: CrmOpportunity,
  server: Partial<CrmOpportunity> | null | undefined,
  applied: CrmOpportunity,
  opts: { adoptStageName: boolean; adoptPicklistValues: boolean }
): CrmOpportunity {
  if (!server || row.stage_name !== applied.stage_name) return row
  const next: CrmOpportunity = { ...row }
  if (opts.adoptStageName && server.stage_name !== undefined) next.stage_name = server.stage_name
  if (server.is_closed !== undefined) next.is_closed = server.is_closed
  if (server.is_won !== undefined) next.is_won = server.is_won
  if (opts.adoptPicklistValues) {
    if (server.probability !== undefined && row.probability === applied.probability) next.probability = server.probability
    if (server.forecast_category !== undefined && row.forecast_category === applied.forecast_category) {
      next.forecast_category = server.forecast_category
    }
  }
  return next
}

/** テスト用: 前のテストで返事の来ない更新が列を塞がないよう空にする（待ち列は CRM の表で共通） */
export function resetOpportunityUpdateQueuesForTest(): void {
  resetRowUpdateQueuesForTest()
}

/** 空欄を null にして保存する、任意の文字の項目（商談名 name は別に扱う） */
const NULLABLE_TEXT_KEYS = ['type', 'lead_source', 'next_step'] as const

function normalizeText<T extends CrmOpportunityUpdate>(input: T): T {
  const out: Record<string, unknown> = { ...input }
  for (const key of NULLABLE_TEXT_KEYS) {
    if (typeof out[key] === 'string') out[key] = nullIfBlank(out[key] as string)
  }
  return out as T
}

/**
 * フェーズを変えたとき、DB のトリガーが決める値（完了・受注・確度・予想区分）を手元でも同じに作る。
 * 確度と予想区分は、同じ更新で直していないときだけフェーズの既定へ変える（DB と同じ）。
 */
function withDerived(row: CrmOpportunity, patch: CrmOpportunityUpdate, stages: readonly CrmOpportunityStage[]): CrmOpportunity {
  const next = { ...row, ...patch } as CrmOpportunity
  if (patch.stage_name === undefined) return next
  const stage = stages.find((s) => s.api_name === patch.stage_name)
  if (!stage) return next
  next.is_closed = stage.is_closed
  next.is_won = stage.is_won
  if (patch.stage_name !== row.stage_name) {
    if (!('probability' in patch)) next.probability = stage.default_probability
    if (!('forecast_category' in patch)) next.forecast_category = stage.forecast_category
  }
  return next
}

/** @param onFetched は fetchAccounts と同じ（重複を除く前の取得件数で、上限（10,000 件）に達したかを知らせる） */
export async function fetchOpportunities(
  supabase: SupabaseClient,
  spaceId: string,
  onFetched?: (truncated: boolean) => void
): Promise<CrmOpportunity[]> {
  const fetchPage = (from: number, to: number) =>
    // 上限を超える分は取りに行かない（空で返して読み切り扱いにする）
    from >= CRM_OPPORTUNITIES_MAX_ROWS
      ? Promise.resolve({ data: [] as CrmOpportunity[], error: null })
      : supabase
          .from('crm_opportunities')
          .select('*')
          .eq('space_id', spaceId)
          .order('updated_at', { ascending: false })
          .order('id', { ascending: true })
          .range(from, to)
          .then((res) => ({ data: (res.data ?? null) as CrmOpportunity[] | null, error: res.error }))

  let fetchedCount = 0
  const countingFetch = async (from: number, to: number) => {
    const res = await fetchPage(from, to)
    fetchedCount += res.data?.length ?? 0
    return res
  }
  const first = await countingFetch(0, PAGE_SIZE - 1)
  if (first.error) throw first.error
  const rows = await collectRemainingPages<CrmOpportunity>(first.data ?? [], countingFetch, PAGE_SIZE)
  onFetched?.(fetchedCount >= CRM_OPPORTUNITIES_MAX_ROWS)
  return rows.slice(0, CRM_OPPORTUNITIES_MAX_ROWS)
}

export interface CreateOpportunityInput extends Partial<Omit<CrmOpportunityInsert, 'id' | 'space_id' | 'org_id' | 'name'>> {
  name: string
}

export interface UseCrmOpportunitiesOptions {
  spaceId: string
  orgId: string
  /** 作った人（楽観的な行の created_by に入れる） */
  meId?: string | null
  /** false の間は取りに行かない（取引先ページで Inspector を開くまで待つ）。既定 true */
  enabled?: boolean
}

export interface UseCrmOpportunitiesResult {
  opportunities: CrmOpportunity[]
  /** 一度も取れていない（キャッシュも無い）間だけ true。2 回目以降の表示では false */
  isPending: boolean
  isLoadingError: boolean
  error: Error | null
  /** 上限（10,000 件）まで読んで、まだ続きがありうる */
  truncated: boolean
  createOpportunity: (input: CreateOpportunityInput) => Promise<CrmOpportunity>
  updateOpportunity: (id: string, patch: CrmOpportunityUpdate, options?: CrmUpdateOptions) => Promise<void>
  deleteOpportunity: (id: string) => Promise<void>
}

/**
 * space の商談を全件読む（1000 件ずつ range で・上限 10,000 件）。
 * - 読む条件は URL の spaceId だけ。自分のチェック（useCrmAccessMine）を待たない（権限が無ければ RLS が 0 件を返す）
 * - 絞り込み（見方・担当・検索語）はキーに入れず、呼び出し側が手元の全件に当てる
 * - 取引先の Inspector の「商談」の節も、この全件から取引先ごとに絞る（取引先ごとに取り直さない）
 * - 作る・直す・消すはすべて楽観的（通信の前に画面へ反映し、失敗したらその分だけ戻す）
 * - フェーズの属性は useCrmOpportunityStages のキャッシュから読む（手元の行の完了・受注・確度を作るため）
 */
export function useCrmOpportunities({ spaceId, orgId, meId = null, enabled = true }: UseCrmOpportunitiesOptions): UseCrmOpportunitiesResult {
  const queryClient = useQueryClient()

  const supabaseRef = useRef<ReturnType<typeof createClient> | null>(null)
  if (supabaseRef.current == null) supabaseRef.current = createClient()
  const supabase = supabaseRef.current as unknown as SupabaseClient

  const queryKey = crmQueryKeys.opportunities(spaceId)

  const { data, isPending, isLoadingError, error } = useQuery<CrmOpportunity[]>({
    queryKey,
    queryFn: () => fetchOpportunities(supabase, spaceId, (t) => recordOpportunitiesTruncated(queryClient, spaceId, t)),
    enabled: enabled && !!spaceId,
    // staleTime は既定（2 分）。タブを切り替えても取り直さない
  })

  const opportunities = data ?? EMPTY_OPPORTUNITIES

  const stagesNow = useCallback(
    () => queryClient.getQueryData<CrmOpportunityStage[]>(crmQueryKeys.opportunityStages(spaceId)) ?? [],
    [queryClient, spaceId]
  )

  const patchList = useCallback(
    (updater: (rows: CrmOpportunity[]) => CrmOpportunity[]) => {
      queryClient.setQueryData<CrmOpportunity[]>(queryKey, (old) => updater(old ?? EMPTY_OPPORTUNITIES))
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

  const createOpportunity = useCallback(
    async (input: CreateOpportunityInput): Promise<CrmOpportunity> => {
      const name = input.name.trim()
      if (name === '') throw new Error('商談名を入力してください')

      // フェーズを選ばれたときだけ送る。選ばれなければ送らず、DB のトリガーが今の既定のフェーズを入れる
      // （手元の既定は古いことがある。別の人が既定を変えたあとも、古い既定を送って分類がずれたり断られたりしないため）。
      // 手元の行には、読めている既定のフェーズを仮に入れ、返事が来たら DB が決めた値に差し替える
      const stages = stagesNow()
      const stageName = input.stage_name ?? defaultStageOf(stages)?.api_name ?? ''
      const stage = stages.find((s) => s.api_name === stageName)

      const id = crypto.randomUUID()
      const now = localTimestamp()
      // 完了予定日は決めて送る（確度・予想区分はフェーズの既定を DB が入れるので送らない）
      const payload: CrmOpportunityInsert = {
        ...normalizeText(input),
        name,
        id,
        space_id: spaceId,
        org_id: orgId,
        close_date: input.close_date ?? defaultCloseDate(),
      }

      const optimistic: CrmOpportunity = {
        sf_id: null,
        custom_fields: {},
        account_id: null,
        amount: null,
        type: null,
        lead_source: null,
        next_step: null,
        owner_id: null,
        description: '',
        ...payload,
        id,
        name,
        stage_name: stageName,
        close_date: payload.close_date as string,
        probability: payload.probability ?? stage?.default_probability ?? null,
        forecast_category: payload.forecast_category ?? stage?.forecast_category ?? null,
        is_closed: stage?.is_closed ?? false,
        is_won: stage?.is_won ?? false,
        created_by: meId,
        updated_by: null,
        created_at: now,
        updated_at: now,
      }

      const neverLoaded = await cancelInFlightList()
      patchList((rows) => [optimistic, ...rows])

      const { data: created, error: err } = await supabase
        .from('crm_opportunities')
        .insert(payload)
        .select('*')
        .single()

      if (err) {
        patchList((rows) => rows.filter((r) => r.id !== id))
        throw err instanceof Error ? err : new Error((err as { message?: string }).message ?? '商談を作れませんでした')
      }

      // 更新時刻などに加え、フェーズから DB が決めた値（既定のフェーズ・確度・予想区分・完了・受注）も取り込む。
      // 通信中に直した項目は消さない
      const serverOwned = pickServerOwned(created as CrmOpportunity)
      const server = created as CrmOpportunity
      const derivedOpts = { adoptStageName: input.stage_name === undefined, adoptPicklistValues: true }
      patchList((rows) =>
        rows.map((r) => (r.id === id ? mergeStageDerived({ ...r, ...serverOwned }, server, optimistic, derivedOpts) : r))
      )
      void markListStale(neverLoaded)
      return mergeStageDerived({ ...optimistic, ...serverOwned }, server, optimistic, derivedOpts)
    },
    [spaceId, orgId, meId, supabase, stagesNow, patchList, cancelInFlightList, markListStale]
  )

  const updateOpportunity = useCallback(
    async (id: string, rawPatch: CrmOpportunityUpdate, { requireRow = false, shouldSend }: CrmUpdateOptions = {}): Promise<void> => {
      const patch = normalizeText(rawPatch)
      if (typeof patch.name === 'string') {
        patch.name = patch.name.trim()
        if (patch.name === '') throw new Error('商談名を入力してください')
      }
      const keys = Object.keys(patch) as Array<keyof CrmOpportunityUpdate>
      const neverLoaded = await cancelInFlightList()
      const current = queryClient.getQueryData<CrmOpportunity[]>(queryKey)?.find((r) => r.id === id)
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
      const stages = stagesNow()
      // 通信の前に手元へ入れた行（返事の取り込みで、通信中に直した値を消さないための比べ元）
      const appliedRef: { row: CrmOpportunity | null } = { row: null }
      let writeToken: number | null = null
      // 手元へ入れる。失敗したときに戻す直す前の値は、入れる直前の行から取る（この項目だけ戻す。
      // フェーズから作り直した完了・受注・確度・予想区分も一緒に戻す）。同じ行への保存が重なったときの
      // 戻す値は送った順で決める（値の見比べでは、同じ値を入れた後の保存を消してしまう）
      const applyOptimistic = () => {
        const now = localTimestamp()
        // 直した行は先頭へ（読み込みの並び＝updated_at の新しい順に合わせる）
        patchList((rows) => {
          const target = rows.find((r) => r.id === id)
          if (!target) return rows
          const previous: Partial<CrmOpportunity> = {}
          for (const key of keys) (previous as Record<string, unknown>)[key] = target[key as keyof CrmOpportunity]
          if ('stage_name' in patch) {
            previous.is_closed = target.is_closed
            previous.is_won = target.is_won
            previous.probability = target.probability
            previous.forecast_category = target.forecast_category
          }
          const next = { ...withDerived(target, patch, stages), updated_at: now }
          appliedRef.row = next
          writeToken = claimWrite('crm_opportunities', id, previous)
          return [next, ...rows.filter((r) => r.id !== id)]
        })
      }
      const revert = () => {
        if (writeToken === null) return
        const back = failWrite<CrmOpportunity>('crm_opportunities', id, writeToken)
        patchList((rows) => rows.map((r) => (r.id === id ? { ...r, ...back } : r)))
      }

      // 同じ商談の前の保存の返事を待ってから送る（並べて送ると、フェーズ変更のトリガーが後から確度を戻すなど
      // DB で順が入れ替わる）。まとめて変更は送る直前に確かめてから手元へ入れる
      const { data: updated, error: err } = await sendRowUpdate({
        key: `crm_opportunities:${id}`,
        shouldSend,
        apply: applyOptimistic,
        revert,
        send: () => supabase.from('crm_opportunities').update(patch).eq('id', id).select('*').single(),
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
      const confirmed = writeToken !== null ? pickFields(updated as CrmOpportunity, succeedWrite('crm_opportunities', id, writeToken)) : {}

      // 更新時刻などに加え、フェーズから DB が決めた値（確度・予想区分・完了・受注）も取り込む。
      // 確度・予想区分はフェーズを直したときだけ（ほかの更新の返事で、別の更新の確度を戻さない）
      const serverOwned = pickServerOwned(updated as CrmOpportunity)
      const server = updated as CrmOpportunity
      const derivedOpts = { adoptStageName: false, adoptPicklistValues: 'stage_name' in patch }
      const applied = appliedRef.row
      patchList((rows) =>
        rows.map((r) => {
          if (r.id !== id) return r
          const merged = { ...r, ...confirmed, ...serverOwned } as CrmOpportunity
          return applied ? mergeStageDerived(merged, server, applied, derivedOpts) : merged
        })
      )
      // 取引先を付け替えたら、ぶら下がる活動の取引先も DB が直す。手元の活動の一覧も合わせる
      if ('account_id' in patch) syncActivitiesAfterAccountMove(queryClient, spaceId, { opportunityId: id }, patch.account_id ?? null)
      void markListStale(neverLoaded)
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queryClient, spaceId, supabase, stagesNow, patchList, cancelInFlightList, markListStale]
  )

  const deleteOpportunity = useCallback(
    async (id: string): Promise<void> => {
      const neverLoaded = await cancelInFlightList()
      const rows = queryClient.getQueryData<CrmOpportunity[]>(queryKey) ?? EMPTY_OPPORTUNITIES
      const index = rows.findIndex((r) => r.id === id)
      const removed = index >= 0 ? rows[index] : null

      patchList((list) => list.filter((r) => r.id !== id))

      const { error: err } = await supabase.from('crm_opportunities').delete().eq('id', id)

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

      // その商談の活動も、DB が一緒に消す
      syncActivitiesAfterOpportunityDelete(queryClient, spaceId, id)
      void markListStale(neverLoaded)
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queryClient, spaceId, supabase, patchList, cancelInFlightList, markListStale]
  )

  return {
    opportunities,
    isPending: !!spaceId && isPending && !data,
    isLoadingError,
    error: error ?? null,
    truncated: opportunities.length >= CRM_OPPORTUNITIES_MAX_ROWS,
    createOpportunity,
    updateOpportunity,
    deleteOpportunity,
  }
}
