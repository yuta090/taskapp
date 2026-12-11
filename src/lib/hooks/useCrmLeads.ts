'use client'

import { useCallback, useMemo, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/client'
import { collectRemainingPages, TASKS_PAGE_SIZE } from '@/lib/supabase/queries'
import { crmQueryKeys } from '@/lib/crm/queryKeys'
import { isListTruncated, markTruncated, shareTruncatedMark } from '@/lib/crm/fetchTruncated'
import { localTimestamp } from '@/lib/crm/time'
import { buildContactName, buildContactPhoneDigits, nullIfBlank } from '@/lib/crm/contactFields'
import { convertedLeadStatusOf, defaultLeadStatusOf } from '@/lib/crm/leadFields'
import { todayJstYmd } from '@/lib/crm/followUp'
import type { CrmLead, CrmLeadInsert, CrmLeadStatus, CrmLeadUpdate } from '@/types/database'
import { CrmUpdateSkipped, type CrmUpdateOptions } from '@/lib/crm/bulkUpdate'
import { claimWrite, failWrite, pickFields, succeedWrite } from '@/lib/crm/pendingWrites'
import { sendRowUpdate } from '@/lib/crm/rowUpdateQueue'

/**
 * 未変換のリード・取引開始済みのリードを、それぞれ読む上限。5,000 件までを手元に持ち、
 * 絞り込みは手元の全件に対して行う。超えるときは更新の新しい 5,000 件だけを出し、画面に断りを出す。
 */
export const CRM_LEADS_MAX_ROWS = 5000
const PAGE_SIZE = TASKS_PAGE_SIZE

// 読み込み中に毎レンダー新しい [] を返すと、呼び出し側の useMemo / useEffect の依存が毎回変わるため共有定数にする
const EMPTY_LEADS: CrmLead[] = []

/** DB が決める列。更新が返ってきたら、これだけを手元の行へ取り込む（通信中に直した別の項目を消さないため） */
const SERVER_OWNED_KEYS = ['updated_at', 'updated_by', 'created_by', 'created_at', 'phone_digits', 'name', 'status'] as const

function pickServerOwned(row: Partial<CrmLead> | null | undefined, keys: readonly (keyof CrmLead)[] = SERVER_OWNED_KEYS): Partial<CrmLead> {
  const out: Record<string, unknown> = {}
  if (!row) return out as Partial<CrmLead>
  for (const key of keys) {
    if (row[key] !== undefined) out[key] = row[key]
  }
  return out as Partial<CrmLead>
}

/** 空欄を null にして保存する、任意の文字の項目（姓 last_name・会社名 company は別に扱う） */
const NULLABLE_TEXT_KEYS = [
  'first_name',
  'last_name_kana',
  'first_name_kana',
  'company_kana',
  'title',
  'email',
  'phone',
  'mobile_phone',
  'website',
  'lead_source',
  'industry',
  'rating',
] as const

function normalizeText<T extends CrmLeadUpdate>(input: T): T {
  const out: Record<string, unknown> = { ...input }
  for (const key of NULLABLE_TEXT_KEYS) {
    if (typeof out[key] === 'string') out[key] = nullIfBlank(out[key] as string)
  }
  return out as T
}

/** 手元の行へ patch を当てたとき、DB が作る列（name・phone_digits）も作り直す */
function withDerived(row: CrmLead, patch: CrmLeadUpdate): CrmLead {
  const next = { ...row, ...patch } as CrmLead
  if ('last_name' in patch || 'first_name' in patch) next.name = buildContactName(next.last_name, next.first_name)
  if ('phone' in patch || 'mobile_phone' in patch) next.phone_digits = buildContactPhoneDigits(next.phone, next.mobile_phone)
  return next
}

async function fetchLeads(supabase: SupabaseClient, spaceId: string, converted: boolean): Promise<CrmLead[]> {
  const fetchPage = (from: number, to: number) =>
    // 上限を超える分は取りに行かない（空で返して読み切り扱いにする）
    from >= CRM_LEADS_MAX_ROWS
      ? Promise.resolve({ data: [] as CrmLead[], error: null })
      : supabase
          .from('crm_leads')
          .select('*')
          .eq('space_id', spaceId)
          .eq('is_converted', converted)
          .order('updated_at', { ascending: false })
          .order('id', { ascending: true })
          .range(from, to)
          .then((res) => ({ data: (res.data ?? null) as CrmLead[] | null, error: res.error }))

  let fetchedCount = 0
  const countingFetch = async (from: number, to: number) => {
    const res = await fetchPage(from, to)
    fetchedCount += res.data?.length ?? 0
    return res
  }
  const first = await countingFetch(0, PAGE_SIZE - 1)
  if (first.error) throw first.error
  const rows = await collectRemainingPages<CrmLead>(first.data ?? [], countingFetch, PAGE_SIZE)
  // 上限に達したかは、重複を除く前の取得件数で決める（境目の重複 1 件で上限に見えなくならないように）
  return markTruncated(rows.slice(0, CRM_LEADS_MAX_ROWS), fetchedCount >= CRM_LEADS_MAX_ROWS)
}

export interface CreateLeadInput extends Partial<Omit<CrmLeadInsert, 'id' | 'space_id' | 'org_id' | 'last_name' | 'company' | 'status'>> {
  last_name: string
  company: string
}

/** 取引の開始の入力。取引先は「既存（accountId）」か「新しく作る（accountName。空ならリードの会社名）」 */
export interface ConvertLeadInput {
  accountId?: string | null
  accountName?: string | null
  createOpportunity: boolean
  opportunityName?: string | null
  ownerId?: string | null
}

export interface ConvertLeadResult {
  account_id: string
  contact_id: string
  opportunity_id: string | null
  account_created: boolean
}

export interface UseCrmLeadsOptions {
  spaceId: string
  orgId: string
  /** 作った人（楽観的な行の created_by に入れる） */
  meId?: string | null
  /** false の間は取りに行かない（Inspector を開くまで待つ）。既定 true */
  enabled?: boolean
  /** true の間だけ、取引開始済みのリードも読む（「取引開始済みも」のチェック）。既定 false */
  includeConverted?: boolean
}

export interface UseCrmLeadsResult {
  /** 未変換のリード */
  leads: CrmLead[]
  /** 取引開始済みのリード（includeConverted のときに読んだ分と、この画面で今変換した分） */
  convertedLeads: CrmLead[]
  /** 未変換の一覧を一度も取れていない（キャッシュも無い）間だけ true。2 回目以降の表示では false */
  isPending: boolean
  isLoadingError: boolean
  error: Error | null
  /** 上限（5,000 件）まで読んで、まだ続きがありうる */
  truncated: boolean
  createLead: (input: CreateLeadInput) => Promise<CrmLead>
  updateLead: (id: string, patch: CrmLeadUpdate, options?: CrmUpdateOptions) => Promise<void>
  deleteLead: (id: string) => Promise<void>
  convertLead: (id: string, input: ConvertLeadInput) => Promise<ConvertLeadResult>
}

/**
 * space のリードを読む（未変換は既定で全件・取引開始済みは「取引開始済みも」のときだけ。1000 件ずつ range・上限 5,000 件）。
 * - 読む条件は URL の spaceId だけ。自分のチェック（useCrmAccessMine）を待たない（権限が無ければ RLS が 0 件を返す）
 * - 絞り込み（担当・状況）はキーに入れず、呼び出し側が手元の全件に当てる
 * - 作る・直す・消すは楽観的（通信の前に画面へ反映し、失敗したらその分だけ戻す）
 * - 取引の開始（convertLead）は確定の操作。結果が返ってから手元のリードを取引開始済みにし、
 *   取引先・責任者・商談・活動・リードのキャッシュを無効にする
 */
export function useCrmLeads({ spaceId, orgId, meId = null, enabled = true, includeConverted = false }: UseCrmLeadsOptions): UseCrmLeadsResult {
  const queryClient = useQueryClient()

  const supabaseRef = useRef<ReturnType<typeof createClient> | null>(null)
  if (supabaseRef.current == null) supabaseRef.current = createClient()
  const supabase = supabaseRef.current as unknown as SupabaseClient

  const queryKey = crmQueryKeys.leads(spaceId)
  const convertedKey = crmQueryKeys.convertedLeads(spaceId)

  const { data, isPending, isLoadingError, error } = useQuery<CrmLead[]>({
    queryKey,
    queryFn: () => fetchLeads(supabase, spaceId, false),
    structuralSharing: shareTruncatedMark,
    enabled: enabled && !!spaceId,
    // staleTime は既定（2 分）。タブを切り替えても取り直さない
  })
  const { data: convertedData } = useQuery<CrmLead[]>({
    queryKey: convertedKey,
    queryFn: () => fetchLeads(supabase, spaceId, true),
    enabled: enabled && includeConverted && !!spaceId,
  })

  // 今この画面で変換したリード。変換のあとの取り直しで未変換の一覧から消えても、Inspector が開いたままで読めるように持つ
  const [justConverted, setJustConverted] = useState<CrmLead[]>(EMPTY_LEADS)

  const leads = data ?? EMPTY_LEADS
  const convertedLeads = useMemo(() => {
    if (justConverted.length === 0) return convertedData ?? EMPTY_LEADS
    const loaded = convertedData ?? EMPTY_LEADS
    const known = new Set(loaded.map((l) => l.id))
    return [...justConverted.filter((l) => !known.has(l.id)), ...loaded]
  }, [convertedData, justConverted])

  const patchList = useCallback(
    (updater: (rows: CrmLead[]) => CrmLead[]) => {
      queryClient.setQueryData<CrmLead[]>(queryKey, (old) => updater(old ?? EMPTY_LEADS))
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queryClient, spaceId])
  // 書き終えたら「古い」印を付ける。ふだんは 5,000 件の取り直しをここでは走らせない
  const markListStale = useCallback(
    (neverLoaded: boolean) =>
      queryClient.invalidateQueries({ queryKey, refetchType: neverLoaded ? 'active' : 'none' }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queryClient, spaceId]
  )

  const createLead = useCallback(
    async (input: CreateLeadInput): Promise<CrmLead> => {
      const lastName = input.last_name.trim()
      if (lastName === '') throw new Error('姓を入力してください')
      const company = input.company.trim()
      if (company === '') throw new Error('会社名を入力してください')

      const id = crypto.randomUUID()
      const now = localTimestamp()
      // 状況は渡さない（DB のトリガーが既定を入れる）。手元の行には、読めている既定の状況を仮に入れる
      const statuses = queryClient.getQueryData<CrmLeadStatus[]>(crmQueryKeys.leadStatuses(spaceId)) ?? []
      const payload: CrmLeadInsert = { ...normalizeText(input), last_name: lastName, company, id, space_id: spaceId, org_id: orgId }

      const optimistic: CrmLead = {
        sf_id: null,
        custom_fields: {},
        first_name: null,
        last_name_kana: null,
        first_name_kana: null,
        company_kana: null,
        title: null,
        email: null,
        phone: null,
        mobile_phone: null,
        website: null,
        lead_source: null,
        industry: null,
        rating: null,
        annual_revenue: null,
        number_of_employees: null,
        postal_code: null,
        state: null,
        city: null,
        street: null,
        country: null,
        owner_id: null,
        description: '',
        ...payload,
        id,
        status: defaultLeadStatusOf(statuses)?.api_name ?? '',
        is_converted: false,
        converted_date: null,
        converted_account_id: null,
        converted_contact_id: null,
        converted_opportunity_id: null,
        name: buildContactName(lastName, payload.first_name),
        phone_digits: buildContactPhoneDigits(payload.phone, payload.mobile_phone),
        created_by: meId,
        updated_by: null,
        created_at: now,
        updated_at: now,
      }

      const neverLoaded = await cancelInFlightList()
      patchList((rows) => [optimistic, ...rows])

      const { data: created, error: err } = await supabase
        .from('crm_leads')
        .insert(payload)
        .select('*')
        .single()

      if (err) {
        patchList((rows) => rows.filter((r) => r.id !== id))
        throw err instanceof Error ? err : new Error((err as { message?: string }).message ?? 'リードを作れませんでした')
      }

      const serverOwned = pickServerOwned(created as CrmLead)
      patchList((rows) => rows.map((r) => (r.id === id ? { ...r, ...serverOwned } : r)))
      void markListStale(neverLoaded)
      return { ...optimistic, ...serverOwned }
    },
    [spaceId, orgId, meId, supabase, queryClient, patchList, cancelInFlightList, markListStale]
  )

  const updateLead = useCallback(
    async (id: string, rawPatch: CrmLeadUpdate, { shouldSend }: CrmUpdateOptions = {}): Promise<void> => {
      const patch = normalizeText(rawPatch)
      if (typeof patch.last_name === 'string') {
        patch.last_name = patch.last_name.trim()
        if (patch.last_name === '') throw new Error('姓を入力してください')
      }
      if (typeof patch.company === 'string') {
        patch.company = patch.company.trim()
        if (patch.company === '') throw new Error('会社名を入力してください')
      }
      const keys = Object.keys(patch) as Array<keyof CrmLeadUpdate>
      const neverLoaded = await cancelInFlightList()
      // 取引開始済みのリードは未変換の一覧に無い。DB も更新を断る（読むだけ）
      const current = queryClient.getQueryData<CrmLead[]>(queryKey)?.find((r) => r.id === id)
      if (!current || current.is_converted) {
        // 読み込み中の取得を止めたので、断るときも古い印を付ける（初回なら取り直す）
        void markListStale(neverLoaded)
        throw new Error('取引開始済みのリードは更新できません')
      }
      if (shouldSend && !shouldSend()) {
        void markListStale(neverLoaded)
        throw new CrmUpdateSkipped()
      }
      // 失敗したときに戻す、直す前の値（この項目だけ戻す。ほかの項目の変更は巻き込まない）。
      // 表示名・電話の数字も、直した項目から作り直した分だけ一緒に戻す
      const previousOf = (base: CrmLead) => {
        const previous: Partial<CrmLead> = {}
        for (const key of keys) (previous as Record<string, unknown>)[key] = base[key as keyof CrmLead]
        if ('last_name' in patch || 'first_name' in patch) previous.name = base.name
        if ('phone' in patch || 'mobile_phone' in patch) previous.phone_digits = base.phone_digits
        // 先頭へ出すために書き換える更新日時も、失敗したら戻す
        previous.updated_at = base.updated_at
        return previous
      }

      const now = localTimestamp()
      // 直した行は先頭へ（読み込みの並び＝updated_at の新しい順に合わせる）
      // 手元へ入れた行（入れられたときだけ、失敗で戻す値を覚える）
      const appliedRef: { row: CrmLead | null } = { row: null }
      let writeToken: number | null = null
      const applyOptimistic = () => {
        patchList((rows) => {
          const target = rows.find((r) => r.id === id)
          if (!target) return rows
          const next = { ...withDerived(target, patch), updated_at: now }
          appliedRef.row = next
          writeToken = claimWrite('crm_leads', id, previousOf(target))
          return [next, ...rows.filter((r) => r.id !== id)]
        })
      }
      const revert = () => {
        if (writeToken === null) return
        const back = failWrite<CrmLead>('crm_leads', id, writeToken)
        patchList((rows) => rows.map((r) => (r.id === id ? { ...r, ...back } : r)))
      }

      // 同じ行の前の保存の返事を待ってから送る。まとめて変更は送る直前に確かめてから手元へ入れる
      const { data: updated, error: err } = await sendRowUpdate({
        key: `crm_leads:${id}`,
        shouldSend,
        apply: applyOptimistic,
        revert,
        send: () => supabase.from('crm_leads').update(patch).eq('id', id).select('*').single(),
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
      const confirmed = writeToken !== null ? pickFields(updated as CrmLead, succeedWrite('crm_leads', id, writeToken)) : {}

      const serverOwned = pickServerOwned(updated as CrmLead)
      patchList((rows) => rows.map((r) => (r.id === id ? { ...r, ...confirmed, ...serverOwned } : r)))
      void markListStale(neverLoaded)
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queryClient, spaceId, supabase, patchList, cancelInFlightList, markListStale]
  )

  const deleteLead = useCallback(
    async (id: string): Promise<void> => {
      const neverLoaded = await cancelInFlightList()
      const rows = queryClient.getQueryData<CrmLead[]>(queryKey) ?? EMPTY_LEADS
      const index = rows.findIndex((r) => r.id === id)
      const removed = index >= 0 ? rows[index] : null
      const convertedRows = queryClient.getQueryData<CrmLead[]>(convertedKey)
      const removedConverted = convertedRows?.find((r) => r.id === id) ?? null

      patchList((list) => list.filter((r) => r.id !== id))
      if (removedConverted) queryClient.setQueryData<CrmLead[]>(convertedKey, (old) => (old ?? EMPTY_LEADS).filter((r) => r.id !== id))

      const { error: err } = await supabase.from('crm_leads').delete().eq('id', id)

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
        if (removedConverted) {
          queryClient.setQueryData<CrmLead[]>(convertedKey, (old) => ((old ?? EMPTY_LEADS).some((r) => r.id === id) ? (old ?? EMPTY_LEADS) : [removedConverted, ...(old ?? EMPTY_LEADS)]))
        }
        throw err instanceof Error ? err : new Error((err as { message?: string }).message ?? '削除できませんでした')
      }

      setJustConverted((list) => (list.some((r) => r.id === id) ? list.filter((r) => r.id !== id) : list))
      void markListStale(neverLoaded)
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queryClient, spaceId, supabase, patchList, cancelInFlightList, markListStale]
  )

  const convertLead = useCallback(
    async (id: string, input: ConvertLeadInput): Promise<ConvertLeadResult> => {
      const { data: result, error: err } = await supabase.rpc('rpc_crm_lead_convert', {
        p_lead: id,
        p_account_id: input.accountId ?? null,
        p_account_name: input.accountId ? null : nullIfBlank(input.accountName),
        p_create_opportunity: input.createOpportunity,
        p_opportunity_name: input.createOpportunity ? nullIfBlank(input.opportunityName) : null,
        p_owner_id: input.ownerId ?? null,
      })
      // 画面でエラーコード（22023 / 23503 / 42501）の文言を分けるので、変えずにそのまま投げる
      if (err) throw err

      const done = result as ConvertLeadResult
      const statuses = queryClient.getQueryData<CrmLeadStatus[]>(crmQueryKeys.leadStatuses(spaceId)) ?? []
      const source =
        queryClient.getQueryData<CrmLead[]>(queryKey)?.find((r) => r.id === id) ?? null
      if (source) {
        const converted: CrmLead = {
          ...source,
          is_converted: true,
          status: convertedLeadStatusOf(statuses)?.api_name ?? source.status,
          converted_date: todayJstYmd(),
          converted_account_id: done.account_id,
          converted_contact_id: done.contact_id,
          converted_opportunity_id: done.opportunity_id ?? null,
          updated_at: localTimestamp(),
        }
        // 未変換の一覧からは外し、取引開始済みの側に移す（一覧は取り直さないので、ここで外す）
        patchList((rows) => rows.filter((r) => r.id !== id))
        setJustConverted((list) => [converted, ...list.filter((r) => r.id !== id)])
      }

      // 取引先・責任者・商談が増え、リードの活動は責任者へ移る。関係する一覧を古い扱いにして、見ている分は取り直す
      for (const key of [
        crmQueryKeys.accounts(spaceId),
        crmQueryKeys.contacts(spaceId),
        crmQueryKeys.opportunities(spaceId),
        crmQueryKeys.activities(spaceId),
        crmQueryKeys.openActivities(spaceId),
      ]) {
        void queryClient.invalidateQueries({ queryKey: key })
      }
      // リードは手元を書き換え済み。最大 5,000 件をすぐ取り直さず、古い印だけ付ける
      void queryClient.invalidateQueries({ queryKey: crmQueryKeys.leadsAll(spaceId), refetchType: 'none' })
      return done
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queryClient, spaceId, supabase, patchList]
  )

  return {
    leads,
    convertedLeads,
    isPending: !!spaceId && isPending && !data,
    isLoadingError,
    error: error ?? null,
    truncated: isListTruncated(data, CRM_LEADS_MAX_ROWS),
    createLead,
    updateLead,
    deleteLead,
    convertLead,
  }
}
