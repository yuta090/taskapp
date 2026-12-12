'use client'

import { useCallback, useRef } from 'react'
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/client'
import { collectRemainingPages, TASKS_PAGE_SIZE } from '@/lib/supabase/queries'
import { crmQueryKeys } from '@/lib/crm/queryKeys'
import { markTruncated, shareTruncatedMark } from '@/lib/crm/fetchTruncated'
import { syncActivitiesAfterAccountDelete } from '@/lib/crm/activityCache'
import { localTimestamp } from '@/lib/crm/time'
import type { CrmAccount, CrmAccountInsert, CrmAccountUpdate, CrmContact } from '@/types/database'
import { CRM_ROW_MISSING_MESSAGE, CrmUpdateSkipped, type CrmUpdateOptions } from '@/lib/crm/bulkUpdate'
import { claimWrite, failWrite, pickFields, succeedWrite } from '@/lib/crm/pendingWrites'
import { sendRowUpdate } from '@/lib/crm/rowUpdateQueue'
import { sfLockedText } from '@/lib/crm/sfLocked'

/**
 * 取引先を読む上限。5,000 件までを手元に持ち、検索・絞り込みは手元の全件に対して行う。
 * これを超えるときは先頭（更新の新しい順）の 5,000 件だけを出し、画面に断りを出す。
 */
export const CRM_ACCOUNTS_MAX_ROWS = 5000
const PAGE_SIZE = TASKS_PAGE_SIZE

// 読み込み中に毎レンダー新しい [] を返すと、呼び出し側の useMemo / useEffect の依存が毎回変わるため共有定数にする
const EMPTY_ACCOUNTS: CrmAccount[] = []

/** DB が決める列。更新が返ってきたら、これだけを手元の行へ取り込む（通信中に直した別の項目を消さないため） */
const SERVER_OWNED_KEYS = ['updated_at', 'updated_by', 'created_by', 'created_at', 'phone_digits'] as const

/**
 * LeftNav の「取引先: 〇〇」の一覧（取引先名を埋め込んで持つ）を、取引先の改名・削除が確定したあとに取り直す。
 * 確定前に始まった取得は止めてから古くする（結果をまだ持たない初回の取得は、invalidate だけだと先行のリクエストを使い回し、
 * 旧名・消えた取引先へのリンクが届いてしまう）
 */
async function refreshLeftNavLinks(queryClient: QueryClient, orgId: string): Promise<void> {
  await queryClient.cancelQueries({ queryKey: crmQueryKeys.accountProjectsByOrg(orgId) })
  await queryClient.invalidateQueries({ queryKey: crmQueryKeys.accountProjectsByOrg(orgId) })
}

function pickServerOwned(row: Partial<CrmAccount> | null | undefined): Partial<CrmAccount> {
  const out: Record<string, unknown> = {}
  if (!row) return out as Partial<CrmAccount>
  for (const key of SERVER_OWNED_KEYS) {
    if (row[key] !== undefined) out[key] = row[key]
  }
  return out as Partial<CrmAccount>
}

/**
 * 返す配列には、上限（5,000 件）に達したかの印を付ける（ページ間の重複を除く前の取得件数で決める。
 * 配列の長さで決めると、境界の重複 1 件で上限未満に見えるため。isListTruncated で読む）
 */
export async function fetchAccounts(supabase: SupabaseClient, spaceId: string): Promise<CrmAccount[]> {
  const fetchPage = (from: number, to: number) =>
    // 上限を超える分は取りに行かない（空で返して読み切り扱いにする）
    from >= CRM_ACCOUNTS_MAX_ROWS
      ? Promise.resolve({ data: [] as CrmAccount[], error: null })
      : supabase
          .from('crm_accounts')
          .select('*')
          .eq('space_id', spaceId)
          .order('updated_at', { ascending: false })
          .order('id', { ascending: true })
          .range(from, to)
          .then((res) => ({ data: (res.data ?? null) as CrmAccount[] | null, error: res.error }))

  let fetchedCount = 0
  const countingFetch = async (from: number, to: number) => {
    const res = await fetchPage(from, to)
    fetchedCount += res.data?.length ?? 0
    return res
  }
  const first = await countingFetch(0, PAGE_SIZE - 1)
  if (first.error) throw first.error
  const rows = await collectRemainingPages<CrmAccount>(first.data ?? [], countingFetch, PAGE_SIZE)
  return markTruncated(rows.slice(0, CRM_ACCOUNTS_MAX_ROWS), fetchedCount >= CRM_ACCOUNTS_MAX_ROWS)
}

export interface CreateAccountInput extends Partial<Omit<CrmAccountInsert, 'id' | 'space_id' | 'org_id' | 'name'>> {
  name: string
}

export interface UseCrmAccountByIdResult {
  /** 読めた 1 行。読み込み中・見つからない（権限が無い・消えた）ときは null */
  account: CrmAccount | null
  isPending: boolean
}

/**
 * 全件の一覧（上限 5,000 件）に入りきらない取引先を、営業の space と取引先の id で 1 件だけ読む
 * （LeftNav の「取引先: 〇〇」から開いたとき、一覧に無い取引先を出すため）。accountId が空の間は読まない。
 * 先頭が 'search' のキーに置くので、一覧のキャッシュには入らず、永続もしない。読むだけで、編集・削除は呼び出し側が出さない。
 */
export function useCrmAccountById(spaceId: string, accountId: string): UseCrmAccountByIdResult {
  const supabaseRef = useRef<ReturnType<typeof createClient> | null>(null)
  if (supabaseRef.current == null) supabaseRef.current = createClient()
  const supabase = supabaseRef.current as unknown as SupabaseClient

  const active = !!spaceId && !!accountId
  const { data, isPending } = useQuery<CrmAccount | null>({
    queryKey: crmQueryKeys.search('account-by-id', spaceId, accountId),
    queryFn: async () => {
      const { data: row, error } = await supabase
        .from('crm_accounts')
        .select('*')
        .eq('space_id', spaceId)
        .eq('id', accountId)
        .maybeSingle()
      if (error) throw error
      return (row ?? null) as CrmAccount | null
    },
    enabled: active,
  })

  return { account: data ?? null, isPending: active && isPending }
}

export interface UseCrmAccountsOptions {
  spaceId: string
  orgId: string
  /** 作った人（楽観的な行の created_by に入れる） */
  meId?: string | null
}

export interface UseCrmAccountsResult {
  accounts: CrmAccount[]
  /** 一度も取れていない（キャッシュも無い）間だけ true。2 回目以降の表示では false */
  isPending: boolean
  isLoadingError: boolean
  error: Error | null
  /** 上限（5,000 件）まで読んで、まだ続きがありうる */
  truncated: boolean
  createAccount: (input: CreateAccountInput) => Promise<CrmAccount>
  updateAccount: (id: string, patch: CrmAccountUpdate, options?: CrmUpdateOptions) => Promise<void>
  archiveAccount: (id: string, archived: boolean) => Promise<void>
  deleteAccount: (id: string) => Promise<void>
}

/**
 * space の取引先を全件読む（1000 件ずつ range で・上限 5,000 件）。
 * - 読む条件は URL の spaceId だけ。自分のチェック（useCrmAccessMine）を待たない（権限が無ければ RLS が 0 件を返す）
 * - 絞り込み（担当・検索語）はキーに入れず、呼び出し側が手元の全件に当てる
 * - 作る・直す・アーカイブ・消すはすべて楽観的（通信の前に画面へ反映し、失敗したらその分だけ戻す）
 */
export function useCrmAccounts({ spaceId, orgId, meId = null }: UseCrmAccountsOptions): UseCrmAccountsResult {
  const queryClient = useQueryClient()

  const supabaseRef = useRef<ReturnType<typeof createClient> | null>(null)
  if (supabaseRef.current == null) supabaseRef.current = createClient()
  const supabase = supabaseRef.current as unknown as SupabaseClient

  const queryKey = crmQueryKeys.accounts(spaceId)

  const { data, isPending, isLoadingError, error } = useQuery<CrmAccount[]>({
    queryKey,
    queryFn: () => fetchAccounts(supabase, spaceId),
    structuralSharing: shareTruncatedMark,
    enabled: !!spaceId,
    // staleTime は既定（2 分）。タブを切り替えても取り直さない
  })

  const accounts = data ?? EMPTY_ACCOUNTS

  const patchList = useCallback(
    (updater: (rows: CrmAccount[]) => CrmAccount[]) => {
      queryClient.setQueryData<CrmAccount[]>(queryKey, (old) => updater(old ?? EMPTY_ACCOUNTS))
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
  // 書き終えたら「古い」印を付ける。ふだんは 5,000 件の取り直しをここでは走らせない
  const markListStale = useCallback(
    (neverLoaded: boolean) =>
      queryClient.invalidateQueries({ queryKey, refetchType: neverLoaded ? 'active' : 'none' }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queryClient, spaceId]
  )

  const createAccount = useCallback(
    async (input: CreateAccountInput): Promise<CrmAccount> => {
      const name = input.name.trim()
      if (name === '') throw new Error('取引先名を入力してください')

      const id = crypto.randomUUID()
      const now = localTimestamp()
      const payload: CrmAccountInsert = { ...input, name, id, space_id: spaceId, org_id: orgId }

      const optimistic: CrmAccount = {
        sf_id: null,
        custom_fields: {},
        name_kana: null,
        type: null,
        industry: null,
        rating: null,
        phone: null,
        website: null,
        account_number: null,
        account_source: null,
        corporate_number: null,
        annual_revenue: null,
        number_of_employees: null,
        parent_id: null,
        billing_postal_code: null,
        billing_state: null,
        billing_city: null,
        billing_street: null,
        billing_country: null,
        owner_id: null,
        archived_at: null,
        description: '',
        ...payload,
        id,
        phone_digits: (payload.phone ?? '').replace(/\D/g, ''),
        created_by: meId,
        updated_by: null,
        created_at: now,
        updated_at: now,
      }

      const neverLoaded = await cancelInFlightList()
      patchList((rows) => [optimistic, ...rows])

      const { data: created, error: err } = await supabase
        .from('crm_accounts')
        .insert(payload)
        .select('*')
        .single()

      if (err) {
        patchList((rows) => rows.filter((r) => r.id !== id))
        throw err instanceof Error ? err : new Error((err as { message?: string }).message ?? '取引先を作れませんでした')
      }

      const serverOwned = pickServerOwned(created as CrmAccount)
      patchList((rows) => rows.map((r) => (r.id === id ? { ...r, ...serverOwned } : r)))
      void markListStale(neverLoaded)
      return { ...optimistic, ...serverOwned }
    },
    [spaceId, orgId, meId, supabase, patchList, cancelInFlightList, markListStale]
  )

  const updateAccount = useCallback(
    async (id: string, patch: CrmAccountUpdate, { requireRow = false, shouldSend }: CrmUpdateOptions = {}): Promise<void> => {
      const keys = Object.keys(patch) as Array<keyof CrmAccountUpdate>
      const neverLoaded = await cancelInFlightList()
      const current = queryClient.getQueryData<CrmAccount[]>(queryKey)?.find((r) => r.id === id)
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
      // 失敗したときに戻す、直す前の値（この項目だけ戻す。ほかの項目の変更は巻き込まない）
      const previousOf = (base: CrmAccount) => {
        const previous: Partial<CrmAccount> = {}
        for (const key of keys) (previous as Record<string, unknown>)[key] = base[key as keyof CrmAccount]
        return previous
      }

      const now = localTimestamp()
      // 手元へ入れた行（入れられたときだけ、失敗で戻す値を覚える）
      const appliedRef: { row: CrmAccount | null } = { row: null }
      // 直した行は先頭へ（読み込みの並び＝updated_at の新しい順に合わせる）
      let writeToken: number | null = null
      const applyOptimistic = () => {
        patchList((rows) => {
          const target = rows.find((r) => r.id === id)
          if (!target) return rows
          const next = { ...target, ...patch, updated_at: now } as CrmAccount
          appliedRef.row = next
          writeToken = claimWrite('crm_accounts', id, previousOf(target))
          return [next, ...rows.filter((r) => r.id !== id)]
        })
      }
      const revert = () => {
        if (writeToken === null) return
        const back = failWrite<CrmAccount>('crm_accounts', id, writeToken)
        patchList((rows) => rows.map((r) => (r.id === id ? { ...r, ...back } : r)))
      }

      // 同じ行の前の保存の返事を待ってから送る。まとめて変更は送る直前に確かめてから手元へ入れる
      const { data: updated, error: err } = await sendRowUpdate({
        key: `crm_accounts:${id}`,
        shouldSend,
        apply: applyOptimistic,
        revert,
        send: () => supabase.from('crm_accounts').update(patch).eq('id', id).select('*').single(),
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
      const confirmed = writeToken !== null ? pickFields(updated as CrmAccount, succeedWrite('crm_accounts', id, writeToken)) : {}

      const serverOwned = pickServerOwned(updated as CrmAccount)
      patchList((rows) => rows.map((r) => (r.id === id ? { ...r, ...confirmed, ...serverOwned } : r)))
      void markListStale(neverLoaded)
      // LeftNav の「取引先: 〇〇」は取引先の名前を結びつきの一覧に埋め込んで持つ。名前が変わったら、旧名を出し続けないよう古くする
      if (keys.includes('name')) {
        void refreshLeftNavLinks(queryClient, orgId)
        // 一覧に無い取引先を 1 件だけ読んだ結果（useCrmAccountById）にも旧名が残るため、同じく古くする
        void queryClient.invalidateQueries({ queryKey: crmQueryKeys.search('account-by-id', spaceId, id) })
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queryClient, spaceId, orgId, supabase, patchList, cancelInFlightList, markListStale]
  )

  const archiveAccount = useCallback(
    (id: string, archived: boolean) => updateAccount(id, { archived_at: archived ? localTimestamp() : null }),
    [updateAccount]
  )

  const deleteAccount = useCallback(
    async (id: string): Promise<void> => {
      const neverLoaded = await cancelInFlightList()
      const rows = queryClient.getQueryData<CrmAccount[]>(queryKey) ?? EMPTY_ACCOUNTS
      const index = rows.findIndex((r) => r.id === id)
      const removed = index >= 0 ? rows[index] : null

      patchList((list) => list.filter((r) => r.id !== id))

      const { error: err } = await supabase.from('crm_accounts').delete().eq('id', id)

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

      // DB は取引先を消すと責任者も一緒に消す（on delete cascade）。手元の責任者の全件からも外す
      // （まだ読んでいなければ何もしない。setQueryData に関数を渡すと、無い値から配列を作らない）
      const cachedContacts = queryClient.getQueryData<CrmContact[]>(crmQueryKeys.contacts(spaceId))
      queryClient.setQueryData<CrmContact[] | undefined>(crmQueryKeys.contacts(spaceId), (old) =>
        old ? old.filter((c) => c.account_id !== id) : old
      )
      // 取引先・その商談・その責任者につく活動も、DB が一緒に消す。消えた責任者を持つ残りの活動は、責任者だけ外れる
      // （責任者の一覧を読んでいなくて分からないときは undefined を渡し、活動の一覧を取り直す印を付ける）
      syncActivitiesAfterAccountDelete(
        queryClient,
        spaceId,
        id,
        cachedContacts ? cachedContacts.filter((c) => c.account_id === id).map((c) => c.id) : undefined
      )
      void markListStale(neverLoaded)
      // DB は取引先を消すと、その取引先の結びつきも一緒に消す（on delete cascade）。消えた取引先の結びつきは捨て、
      // LeftNav 用の一覧（取引先名を埋め込んで持つ）は、消えた取引先へのリンクを出し続けないよう古くする
      queryClient.removeQueries({ queryKey: crmQueryKeys.accountProjects(spaceId, id) })
      // 個別取得（useCrmAccountById）も同じ。削除の確定前に始まった取得が、消える前の行を持ったまま残らないよう、止めてから捨てる
      const byIdKey = crmQueryKeys.search('account-by-id', spaceId, id)
      void queryClient.cancelQueries({ queryKey: byIdKey })
      queryClient.removeQueries({ queryKey: byIdKey })
      void refreshLeftNavLinks(queryClient, orgId)
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queryClient, spaceId, orgId, supabase, patchList, cancelInFlightList, markListStale]
  )

  return {
    accounts,
    isPending: !!spaceId && isPending && !data,
    isLoadingError,
    error: error ?? null,
    truncated: accounts.length >= CRM_ACCOUNTS_MAX_ROWS,
    createAccount,
    updateAccount,
    archiveAccount,
    deleteAccount,
  }
}
