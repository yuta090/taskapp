'use client'

import { useCallback, useRef } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/client'
import { collectRemainingPages, TASKS_PAGE_SIZE } from '@/lib/supabase/queries'
import { crmQueryKeys } from '@/lib/crm/queryKeys'
import { syncActivitiesAfterAccountMove, syncActivitiesAfterContactDelete } from '@/lib/crm/activityCache'
import { localTimestamp } from '@/lib/crm/time'
import { buildContactName, buildContactPhoneDigits, nullIfBlank } from '@/lib/crm/contactFields'
import type { CrmContact, CrmContactInsert, CrmContactUpdate } from '@/types/database'
import { CRM_ROW_MISSING_MESSAGE, CrmUpdateSkipped, type CrmUpdateOptions } from '@/lib/crm/bulkUpdate'
import { claimWrite, failWrite, pickFields, succeedWrite } from '@/lib/crm/pendingWrites'
import { sendRowUpdate } from '@/lib/crm/rowUpdateQueue'
import { sfLockedText } from '@/lib/crm/sfLocked'

/**
 * 責任者を読む上限。10,000 件までを手元に持ち、検索・絞り込みは手元の全件に対して行う。
 * これを超えるときは先頭（更新の新しい順）の 10,000 件だけを出し、画面に断りを出す。
 */
export const CRM_CONTACTS_MAX_ROWS = 10000
const PAGE_SIZE = TASKS_PAGE_SIZE

// 読み込み中に毎レンダー新しい [] を返すと、呼び出し側の useMemo / useEffect の依存が毎回変わるため共有定数にする
const EMPTY_CONTACTS: CrmContact[] = []

/** DB が決める列。更新が返ってきたら、これだけを手元の行へ取り込む（通信中に直した別の項目を消さないため） */
const SERVER_OWNED_KEYS = ['updated_at', 'updated_by', 'created_by', 'created_at', 'phone_digits', 'name'] as const

function pickServerOwned(row: Partial<CrmContact> | null | undefined): Partial<CrmContact> {
  const out: Record<string, unknown> = {}
  if (!row) return out as Partial<CrmContact>
  for (const key of SERVER_OWNED_KEYS) {
    if (row[key] !== undefined) out[key] = row[key]
  }
  return out as Partial<CrmContact>
}

/** 空欄を null にして保存する、任意の文字の項目（姓 last_name は別に扱う） */
const NULLABLE_TEXT_KEYS = [
  'first_name',
  'last_name_kana',
  'first_name_kana',
  'title',
  'department',
  'email',
  'phone',
  'mobile_phone',
  'lead_source',
] as const

function normalizeText<T extends CrmContactUpdate>(input: T): T {
  const out: Record<string, unknown> = { ...input }
  for (const key of NULLABLE_TEXT_KEYS) {
    if (typeof out[key] === 'string') out[key] = nullIfBlank(out[key] as string)
  }
  return out as T
}

/** 手元の行へ patch を当てたとき、DB が作る列（name・phone_digits）も作り直す */
function withDerived(row: CrmContact, patch: CrmContactUpdate): CrmContact {
  const next = { ...row, ...patch } as CrmContact
  if ('last_name' in patch || 'first_name' in patch) next.name = buildContactName(next.last_name, next.first_name)
  if ('phone' in patch || 'mobile_phone' in patch) next.phone_digits = buildContactPhoneDigits(next.phone, next.mobile_phone)
  return next
}

async function fetchContacts(supabase: SupabaseClient, spaceId: string): Promise<CrmContact[]> {
  const fetchPage = (from: number, to: number) =>
    // 上限を超える分は取りに行かない（空で返して読み切り扱いにする）
    from >= CRM_CONTACTS_MAX_ROWS
      ? Promise.resolve({ data: [] as CrmContact[], error: null })
      : supabase
          .from('crm_contacts')
          .select('*')
          .eq('space_id', spaceId)
          .order('updated_at', { ascending: false })
          .order('id', { ascending: true })
          .range(from, to)
          .then((res) => ({ data: (res.data ?? null) as CrmContact[] | null, error: res.error }))

  const first = await fetchPage(0, PAGE_SIZE - 1)
  if (first.error) throw first.error
  const rows = await collectRemainingPages<CrmContact>(first.data ?? [], fetchPage, PAGE_SIZE)
  return rows.slice(0, CRM_CONTACTS_MAX_ROWS)
}

export interface CreateContactInput extends Partial<Omit<CrmContactInsert, 'id' | 'space_id' | 'org_id' | 'last_name'>> {
  last_name: string
}

export interface UseCrmContactsOptions {
  spaceId: string
  orgId: string
  /** 作った人（楽観的な行の created_by に入れる） */
  meId?: string | null
  /** false の間は取りに行かない（取引先ページで Inspector を開くまで待つ）。既定 true */
  enabled?: boolean
}

export interface UseCrmContactsResult {
  contacts: CrmContact[]
  /** 一度も取れていない（キャッシュも無い）間だけ true。2 回目以降の表示では false */
  isPending: boolean
  isLoadingError: boolean
  error: Error | null
  /** 上限（10,000 件）まで読んで、まだ続きがありうる */
  truncated: boolean
  createContact: (input: CreateContactInput) => Promise<CrmContact>
  updateContact: (id: string, patch: CrmContactUpdate, options?: CrmUpdateOptions) => Promise<void>
  deleteContact: (id: string) => Promise<void>
}

/**
 * space の責任者を全件読む（1000 件ずつ range で・上限 10,000 件）。
 * - 読む条件は URL の spaceId だけ。自分のチェック（useCrmAccessMine）を待たない（権限が無ければ RLS が 0 件を返す）
 * - 絞り込み（担当・検索語）はキーに入れず、呼び出し側が手元の全件に当てる
 * - 取引先の Inspector の「責任者」の節も、この全件から取引先ごとに絞る（取引先ごとに取り直さない）
 * - 作る・直す・消すはすべて楽観的（通信の前に画面へ反映し、失敗したらその分だけ戻す）
 */
export function useCrmContacts({ spaceId, orgId, meId = null, enabled = true }: UseCrmContactsOptions): UseCrmContactsResult {
  const queryClient = useQueryClient()

  const supabaseRef = useRef<ReturnType<typeof createClient> | null>(null)
  if (supabaseRef.current == null) supabaseRef.current = createClient()
  const supabase = supabaseRef.current as unknown as SupabaseClient

  const queryKey = crmQueryKeys.contacts(spaceId)

  const { data, isPending, isLoadingError, error } = useQuery<CrmContact[]>({
    queryKey,
    queryFn: () => fetchContacts(supabase, spaceId),
    enabled: enabled && !!spaceId,
    // staleTime は既定（2 分）。タブを切り替えても取り直さない
  })

  const contacts = data ?? EMPTY_CONTACTS

  const patchList = useCallback(
    (updater: (rows: CrmContact[]) => CrmContact[]) => {
      queryClient.setQueryData<CrmContact[]>(queryKey, (old) => updater(old ?? EMPTY_CONTACTS))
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

  const createContact = useCallback(
    async (input: CreateContactInput): Promise<CrmContact> => {
      const lastName = input.last_name.trim()
      if (lastName === '') throw new Error('姓を入力してください')

      const id = crypto.randomUUID()
      const now = localTimestamp()
      const payload: CrmContactInsert = { ...normalizeText(input), last_name: lastName, id, space_id: spaceId, org_id: orgId }

      const optimistic: CrmContact = {
        sf_id: null,
        custom_fields: {},
        account_id: null,
        first_name: null,
        last_name_kana: null,
        first_name_kana: null,
        title: null,
        department: null,
        email: null,
        phone: null,
        mobile_phone: null,
        lead_source: null,
        owner_id: null,
        description: '',
        ...payload,
        id,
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
        .from('crm_contacts')
        .insert(payload)
        .select('*')
        .single()

      if (err) {
        patchList((rows) => rows.filter((r) => r.id !== id))
        throw err instanceof Error ? err : new Error((err as { message?: string }).message ?? '責任者を作れませんでした')
      }

      const serverOwned = pickServerOwned(created as CrmContact)
      patchList((rows) => rows.map((r) => (r.id === id ? { ...r, ...serverOwned } : r)))
      void markListStale(neverLoaded)
      return { ...optimistic, ...serverOwned }
    },
    [spaceId, orgId, meId, supabase, patchList, cancelInFlightList, markListStale]
  )

  const updateContact = useCallback(
    async (id: string, rawPatch: CrmContactUpdate, { requireRow = false, shouldSend }: CrmUpdateOptions = {}): Promise<void> => {
      const patch = normalizeText(rawPatch)
      if (typeof patch.last_name === 'string') {
        patch.last_name = patch.last_name.trim()
        if (patch.last_name === '') throw new Error('姓を入力してください')
      }
      const keys = Object.keys(patch) as Array<keyof CrmContactUpdate>
      const neverLoaded = await cancelInFlightList()
      const current = queryClient.getQueryData<CrmContact[]>(queryKey)?.find((r) => r.id === id)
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
      // 表示名・電話の数字も、直した項目から作り直した分だけ一緒に戻す
      const previousOf = (base: CrmContact) => {
        const previous: Partial<CrmContact> = {}
        for (const key of keys) (previous as Record<string, unknown>)[key] = base[key as keyof CrmContact]
        if ('last_name' in patch || 'first_name' in patch) previous.name = base.name
        if ('phone' in patch || 'mobile_phone' in patch) previous.phone_digits = base.phone_digits
        return previous
      }

      const now = localTimestamp()
      // 直した行は先頭へ（読み込みの並び＝updated_at の新しい順に合わせる）
      // 手元へ入れた行（入れられたときだけ、失敗で戻す値を覚える）
      const appliedRef: { row: CrmContact | null } = { row: null }
      let writeToken: number | null = null
      const applyOptimistic = () => {
        patchList((rows) => {
          const target = rows.find((r) => r.id === id)
          if (!target) return rows
          const next = { ...withDerived(target, patch), updated_at: now }
          appliedRef.row = next
          writeToken = claimWrite('crm_contacts', id, previousOf(target))
          return [next, ...rows.filter((r) => r.id !== id)]
        })
      }
      const revert = () => {
        if (writeToken === null) return
        const back = failWrite<CrmContact>('crm_contacts', id, writeToken)
        patchList((rows) => rows.map((r) => (r.id === id ? { ...r, ...back } : r)))
      }

      // 同じ行の前の保存の返事を待ってから送る。まとめて変更は送る直前に確かめてから手元へ入れる
      const { data: updated, error: err } = await sendRowUpdate({
        key: `crm_contacts:${id}`,
        shouldSend,
        apply: applyOptimistic,
        revert,
        send: () => supabase.from('crm_contacts').update(patch).eq('id', id).select('*').single(),
      })

      if (err) {
        revert()
        throw err instanceof Error ? err : new Error(sfLockedText(err) ?? (err as { message?: string }).message ?? '保存できませんでした')
      }
      // 成功を入れる前に、通信中の一覧の取得を止める。DB に入る前に始まった読み直しが返事より後に届くと、
      // 古い値で一覧を戻してしまう（「古い」印は残るので、次に画面へ戻ったときに読み直す）
      await cancelInFlightList()
      // この保存で書いた項目は、返ってきた値（DB に入った値）を取り込む。通信中の読み直しで古い値に
      // 上書きされていても直す（あとの返事待ちの保存が触っている項目は、その楽観更新を残す）
      const confirmed = writeToken !== null ? pickFields(updated as CrmContact, succeedWrite('crm_contacts', id, writeToken)) : {}

      // name / phone_digits は、通信中に別の項目を直していても取り込んで害がない
      // （姓・名・電話を同時に直した場合のみ後から来た返事が古い可能性があるが、最後の返事で必ず揃う）
      const serverOwned = pickServerOwned(updated as CrmContact)
      patchList((rows) => rows.map((r) => (r.id === id ? { ...r, ...confirmed, ...serverOwned } : r)))
      // 取引先を付け替えたら、ぶら下がる活動の取引先も DB が直す。手元の活動の一覧も合わせる
      if ('account_id' in patch) syncActivitiesAfterAccountMove(queryClient, spaceId, { contactId: id }, patch.account_id ?? null)
      void markListStale(neverLoaded)
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queryClient, spaceId, supabase, patchList, cancelInFlightList, markListStale]
  )

  const deleteContact = useCallback(
    async (id: string): Promise<void> => {
      const neverLoaded = await cancelInFlightList()
      const rows = queryClient.getQueryData<CrmContact[]>(queryKey) ?? EMPTY_CONTACTS
      const index = rows.findIndex((r) => r.id === id)
      const removed = index >= 0 ? rows[index] : null

      patchList((list) => list.filter((r) => r.id !== id))

      const { error: err } = await supabase.from('crm_contacts').delete().eq('id', id)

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
        throw err instanceof Error ? err : new Error(sfLockedText(err) ?? (err as { message?: string }).message ?? '削除できませんでした')
      }

      // 活動は残り、責任者だけ外れる（DB の on delete set null）
      syncActivitiesAfterContactDelete(queryClient, spaceId, id)
      // 商談の責任者の行も DB が連鎖で消す。手元の商談ごとの一覧に「古い」印を付ける（開いたときに取り直す）
      void queryClient.invalidateQueries({ queryKey: crmQueryKeys.opportunityContactRolesAll(spaceId), refetchType: 'none' })
      void markListStale(neverLoaded)
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queryClient, spaceId, supabase, patchList, cancelInFlightList, markListStale]
  )

  return {
    contacts,
    isPending: !!spaceId && isPending && !data,
    isLoadingError,
    error: error ?? null,
    truncated: contacts.length >= CRM_CONTACTS_MAX_ROWS,
    createContact,
    updateContact,
    deleteContact,
  }
}
