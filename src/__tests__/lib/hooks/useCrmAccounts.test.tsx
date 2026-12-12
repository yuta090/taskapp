import React from 'react'
import { beforeEach, describe, it, expect, vi } from 'vitest'
import { renderHook, waitFor, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { makeSupabaseMock, hasOp, opArgs, type RecordedCall } from './crmSupabaseMock'
import { crmQueryKeys } from '@/lib/crm/queryKeys'
import type { CrmAccount } from '@/types/database'

const mocks = vi.hoisted(() => ({ client: null as unknown }))

vi.mock('@/lib/supabase/client', () => ({
  createClient: () => mocks.client,
}))
vi.mock('@/lib/supabase/cached-auth', () => ({
  getCachedUser: async () => ({ user: { id: 'user-me' }, error: null }),
}))

import { useCrmAccounts, useCrmAccountById } from '@/lib/hooks/useCrmAccounts'
import { resetRowUpdateQueuesForTest } from '@/lib/crm/rowUpdateQueue'

// 前のテストで返事の来ない保存が、同じ行の待ち列を塞がないよう空にする
beforeEach(() => resetRowUpdateQueuesForTest())
import { CrmUpdateSkipped } from '@/lib/crm/bulkUpdate'
import { SF_LOCKED_TEXT } from '@/lib/crm/sfLocked'

const SPACE = 'space-1'
const ORG = 'org-1'

function account(over: Partial<CrmAccount> & { id: string }): CrmAccount {
  return {
    space_id: SPACE,
    org_id: ORG,
    sf_id: null,
    custom_fields: {},
    created_by: 'user-me',
    updated_by: null,
    created_at: '2026-01-01T00:00:00+09:00',
    updated_at: '2026-01-01T00:00:00+09:00',
    name: '取引先',
    name_kana: null,
    type: null,
    industry: null,
    rating: null,
    phone: null,
    phone_digits: '',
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
    description: '',
    owner_id: null,
    archived_at: null,
    ...over,
  }
}

function makeRows(n: number, from = 0): CrmAccount[] {
  return Array.from({ length: n }, (_, i) => account({ id: `acc-${from + i}`, name: `取引先${from + i}` }))
}

function newClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } })
}

function wrap(qc: QueryClient) {
  return function Wrapper({ children }: { children: React.ReactNode }) {
    return <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  }
}

type Result = { data: unknown; error: unknown }

/** 通信を好きなときに返せるようにする（返すまでの「楽観的な表示」を確かめるため） */
function deferred() {
  let resolve: (v: Result) => void = () => {}
  const promise = new Promise<Result>((r) => { resolve = r })
  return { promise, resolve }
}

function setup(handler: (call: RecordedCall) => { data: unknown; error: unknown } | Promise<{ data: unknown; error: unknown }>) {
  const mock = makeSupabaseMock(handler)
  mocks.client = mock.client
  return mock
}

describe('useCrmAccounts — 読み込み', () => {
  it('1000 件ずつ range で読み、全件をつなげる（updated_at の新しい順）', async () => {
    const pages = [makeRows(1000, 0), makeRows(1000, 1000), makeRows(10, 2000)]
    const mock = setup((call) => {
      const range = opArgs(call, 'range') as [number, number]
      return { data: pages[range[0] / 1000], error: null }
    })
    const qc = newClient()
    const { result } = renderHook(() => useCrmAccounts({ spaceId: SPACE, orgId: ORG, meId: 'user-me' }), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.accounts).toHaveLength(2010))
    expect(mock.calls).toHaveLength(3)
    expect(mock.calls[0].table).toBe('crm_accounts')
    expect(opArgs(mock.calls[0], 'eq')).toEqual(['space_id', SPACE])
    expect(opArgs(mock.calls[0], 'range')).toEqual([0, 999])
    const orders = mock.calls[0].ops.filter((o) => o.op === 'order').map((o) => o.args[0])
    expect(orders).toEqual(['updated_at', 'id'])
  })

  it('5,000 件で打ち切る（それ以上は取りに行かない）', async () => {
    const mock = setup((call) => {
      const range = opArgs(call, 'range') as [number, number]
      return { data: makeRows(1000, range[0]), error: null }
    })
    const qc = newClient()
    const { result } = renderHook(() => useCrmAccounts({ spaceId: SPACE, orgId: ORG, meId: 'user-me' }), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.accounts).toHaveLength(5000))
    expect(mock.calls).toHaveLength(5)
    expect(result.current.truncated).toBe(true)
  })

  it('キャッシュがあれば、読み込み中の表示にせず、すぐ返す（2 回目以降）', async () => {
    setup(() => new Promise(() => {})) // 通信は返ってこない
    const qc = newClient()
    qc.setQueryData(crmQueryKeys.accounts(SPACE), [account({ id: 'cached', name: '前回の取引先' })])
    const { result } = renderHook(() => useCrmAccounts({ spaceId: SPACE, orgId: ORG, meId: 'user-me' }), { wrapper: wrap(qc) })
    expect(result.current.isPending).toBe(false)
    expect(result.current.accounts.map((a) => a.id)).toEqual(['cached'])
  })

  it('キャッシュが無い最初の 1 回だけ isPending になる', async () => {
    setup(() => new Promise(() => {}))
    const qc = newClient()
    const { result } = renderHook(() => useCrmAccounts({ spaceId: SPACE, orgId: ORG, meId: 'user-me' }), { wrapper: wrap(qc) })
    expect(result.current.isPending).toBe(true)
    expect(result.current.accounts).toEqual([])
  })

  it('space が無いときは取りに行かない', () => {
    const mock = setup(() => ({ data: [], error: null }))
    const qc = newClient()
    renderHook(() => useCrmAccounts({ spaceId: '', orgId: ORG, meId: 'user-me' }), { wrapper: wrap(qc) })
    expect(mock.calls).toHaveLength(0)
  })

  it('読み込み中に毎回新しい空配列を返さない（参照が変わらない）', () => {
    setup(() => new Promise(() => {}))
    const qc = newClient()
    const { result, rerender } = renderHook(() => useCrmAccounts({ spaceId: SPACE, orgId: ORG, meId: 'user-me' }), { wrapper: wrap(qc) })
    const first = result.current.accounts
    rerender()
    expect(result.current.accounts).toBe(first)
  })
})

describe('useCrmAccounts — 作る（楽観的）', () => {
  it('通信の前に一覧の先頭へ出て、DB の値（更新日時など）だけ差し替わる', async () => {
    let release: (v: { data: unknown; error: unknown }) => void = () => {}
    const mock = setup((call) => {
      if (hasOp(call, 'insert')) return new Promise((resolve) => { release = resolve })
      return { data: [account({ id: 'old', name: '既存' })], error: null }
    })
    const qc = newClient()
    const { result } = renderHook(() => useCrmAccounts({ spaceId: SPACE, orgId: ORG, meId: 'user-me' }), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.accounts).toHaveLength(1))

    let promise: Promise<CrmAccount> | undefined
    act(() => {
      promise = result.current.createAccount({ name: '新しい取引先', owner_id: 'user-me' })
    })
    // まだ通信は終わっていないが、もう先頭に出ている
    await waitFor(() => expect(result.current.accounts.map((a) => a.name)).toEqual(['新しい取引先', '既存']))
    const created = result.current.accounts[0]
    expect(created.owner_id).toBe('user-me')
    expect(created.created_by).toBe('user-me')

    await waitFor(() => expect(mock.calls.some((c) => hasOp(c, 'insert'))).toBe(true))
    const insertCall = mock.calls.find((c) => hasOp(c, 'insert'))!
    const payload = opArgs(insertCall, 'insert')![0] as Record<string, unknown>
    expect(payload).toMatchObject({ id: created.id, space_id: SPACE, org_id: ORG, name: '新しい取引先', owner_id: 'user-me' })
    // 書けない列は送らない
    expect(payload).not.toHaveProperty('created_by')
    expect(payload).not.toHaveProperty('updated_at')
    expect(payload).not.toHaveProperty('phone_digits')

    release({ data: { ...created, updated_at: '2030-01-01T00:00:00+09:00', phone_digits: '0312' }, error: null })
    await act(async () => { await promise })
    await waitFor(() =>
      expect(result.current.accounts[0]).toMatchObject({ id: created.id, updated_at: '2030-01-01T00:00:00+09:00', name: '新しい取引先' })
    )
  })

  it('失敗したら一覧から取り除き、エラーを投げる', async () => {
    setup((call) => {
      if (hasOp(call, 'insert')) return { data: null, error: new Error('rls') }
      return { data: [account({ id: 'old' })], error: null }
    })
    const qc = newClient()
    const { result } = renderHook(() => useCrmAccounts({ spaceId: SPACE, orgId: ORG, meId: 'user-me' }), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.accounts).toHaveLength(1))
    await act(async () => {
      await expect(result.current.createAccount({ name: 'だめな取引先' })).rejects.toThrow('rls')
    })
    expect(result.current.accounts.map((a) => a.id)).toEqual(['old'])
  })

  it('名前が空なら通信せず断る', async () => {
    const mock = setup(() => ({ data: [], error: null }))
    const qc = newClient()
    const { result } = renderHook(() => useCrmAccounts({ spaceId: SPACE, orgId: ORG, meId: 'user-me' }), { wrapper: wrap(qc) })
    await waitFor(() => expect(mock.calls).toHaveLength(1))
    await act(async () => {
      await expect(result.current.createAccount({ name: '   ' })).rejects.toThrow()
    })
    expect(mock.calls.some((c) => hasOp(c, 'insert'))).toBe(false)
  })
})

describe('useCrmAccounts — 直す・アーカイブ・消す（楽観的）', () => {
  it('直した値が通信の前に出る。失敗したら、その項目だけ元に戻る', async () => {
    const d = deferred()
    setup((call) => {
      if (hasOp(call, 'update')) return d.promise
      return { data: [account({ id: 'a', name: '元の名前', phone: '03' }), account({ id: 'b', name: 'B' })], error: null }
    })
    const qc = newClient()
    const { result } = renderHook(() => useCrmAccounts({ spaceId: SPACE, orgId: ORG, meId: 'user-me' }), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.accounts).toHaveLength(2))

    let promise: Promise<void> | undefined
    act(() => {
      promise = result.current.updateAccount('a', { name: '新しい名前' })
      promise.catch(() => {})
    })
    await waitFor(() => expect(result.current.accounts.find((x) => x.id === 'a')?.name).toBe('新しい名前'))
    // 直した行は先頭に上がる（updated_at の新しい順）
    expect(result.current.accounts[0].id).toBe('a')

    d.resolve({ data: null, error: new Error('boom') })
    await act(async () => {
      await expect(promise).rejects.toThrow('boom')
    })
    await waitFor(() => expect(result.current.accounts.find((x) => x.id === 'a')?.name).toBe('元の名前'))
    expect(result.current.accounts.find((x) => x.id === 'a')?.phone).toBe('03') // 触っていない項目はそのまま
  })

  it('成功したら、DB が決める値（更新日時・電話の数字）だけ取り込み、通信中に直した別の項目は消さない', async () => {
    const resolvers: Array<(v: { data: unknown; error: unknown }) => void> = []
    setup((call) => {
      if (hasOp(call, 'update')) return new Promise((resolve) => { resolvers.push(resolve) })
      return { data: [account({ id: 'a', name: '元' })], error: null }
    })
    const qc = newClient()
    const { result } = renderHook(() => useCrmAccounts({ spaceId: SPACE, orgId: ORG, meId: 'user-me' }), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.accounts).toHaveLength(1))

    let p1: Promise<void> | undefined
    let p2: Promise<void> | undefined
    act(() => {
      p1 = result.current.updateAccount('a', { name: '名前を直した' })
      p2 = result.current.updateAccount('a', { phone: '03-1111-2222' })
    })
    // 同じ行の保存は順に送る（2 つ目は 1 つ目の返事を待つ）。手元の表示は 2 つとも先に入る
    await waitFor(() => expect(resolvers).toHaveLength(1))
    expect(result.current.accounts[0].phone).toBe('03-1111-2222')
    // 1 つ目の通信が返る。返ってきた行は「名前だけ直した」時点の古い電話を持っている
    resolvers[0]({ data: account({ id: 'a', name: '名前を直した', phone: null, updated_at: '2031-01-01T00:00:00+09:00' }), error: null })
    await act(async () => { await p1 })
    await waitFor(() => expect(resolvers).toHaveLength(2))
    await waitFor(() => expect(result.current.accounts[0].updated_at).toBe('2031-01-01T00:00:00+09:00'))
    expect(result.current.accounts[0].phone).toBe('03-1111-2222')
    resolvers[1]({ data: account({ id: 'a', name: '名前を直した', phone: '03-1111-2222', phone_digits: '0311112222' }), error: null })
    await act(async () => { await p2 })
    await waitFor(() => expect(result.current.accounts[0].phone_digits).toBe('0311112222'))
  })

  it('アーカイブは archived_at を入れる。戻すと null', async () => {
    const mock = setup((call) => {
      // DB は書いた値を返す
      if (hasOp(call, 'update')) return { data: account({ id: 'a', ...(opArgs(call, 'update')![0] as Partial<CrmAccount>) }), error: null }
      return { data: [account({ id: 'a' })], error: null }
    })
    const qc = newClient()
    const { result } = renderHook(() => useCrmAccounts({ spaceId: SPACE, orgId: ORG, meId: 'user-me' }), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.accounts).toHaveLength(1))

    let p: Promise<void> | undefined
    act(() => { p = result.current.archiveAccount('a', true) })
    await waitFor(() => expect(result.current.accounts[0].archived_at).toEqual(expect.any(String)))
    await act(async () => { await p })
    const upd = mock.calls.find((c) => hasOp(c, 'update'))!
    expect((opArgs(upd, 'update')![0] as { archived_at: unknown }).archived_at).toEqual(expect.any(String))

    await act(async () => { await result.current.archiveAccount('a', false) })
    await waitFor(() => expect(result.current.accounts[0].archived_at).toBeNull())
  })

  it('消すと通信の前に一覧から消える。失敗したら元の位置に戻る', async () => {
    const d = deferred()
    setup((call) => {
      if (hasOp(call, 'delete')) return d.promise
      return { data: [account({ id: 'a' }), account({ id: 'b' }), account({ id: 'c' })], error: null }
    })
    const qc = newClient()
    const { result } = renderHook(() => useCrmAccounts({ spaceId: SPACE, orgId: ORG, meId: 'user-me' }), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.accounts).toHaveLength(3))

    let p: Promise<void> | undefined
    act(() => {
      p = result.current.deleteAccount('b')
      p.catch(() => {})
    })
    await waitFor(() => expect(result.current.accounts.map((a) => a.id)).toEqual(['a', 'c']))
    d.resolve({ data: null, error: new Error('forbidden') })
    await act(async () => {
      await expect(p).rejects.toThrow('forbidden')
    })
    await waitFor(() => expect(result.current.accounts.map((a) => a.id)).toEqual(['a', 'b', 'c']))
  })

  it('Salesforce から同期している行の書き換えを DB が断ったら、英語のまま出さず日本語の案内で返す', async () => {
    setup((call) => {
      if (hasOp(call, 'update')) return { data: null, error: { code: '42501', message: 'crm_sf_locked: this record is synced from Salesforce' } }
      return { data: [account({ id: 'a', name: '元の名前' })], error: null }
    })
    const qc = newClient()
    const { result } = renderHook(() => useCrmAccounts({ spaceId: SPACE, orgId: ORG, meId: 'user-me' }), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.accounts).toHaveLength(1))
    await act(async () => {
      await expect(result.current.updateAccount('a', { name: '新しい名前' })).rejects.toThrow(SF_LOCKED_TEXT)
    })
    await waitFor(() => expect(result.current.accounts[0].name).toBe('元の名前'))
  })
})

describe('useCrmAccounts — 取得中に書いたとき、遅れて届いた取得結果で戻さない', () => {
  /** 一覧の取得を好きなときに返せるようにして、保存の復元直後に取得が走っている状態を作る */
  function setupWithSlowList(onWrite: (call: RecordedCall) => { data: unknown; error: unknown }) {
    const list = deferred()
    const mock = setup((call) => {
      if (hasOp(call, 'delete') || hasOp(call, 'insert') || hasOp(call, 'update')) return onWrite(call)
      return list.promise
    })
    const qc = newClient()
    qc.setQueryData(crmQueryKeys.accounts(SPACE), [account({ id: 'a' }), account({ id: 'b' })])
    // 復元後に「古い」印が付いた状態（マウントで取り直しが走る）
    void qc.invalidateQueries({ queryKey: crmQueryKeys.accounts(SPACE), refetchType: 'none' })
    return { mock, qc, list }
  }

  it('取得中に削除しても、遅れて届いた取得結果で行が戻らない', async () => {
    const { mock, qc, list } = setupWithSlowList(() => ({ data: null, error: null }))
    const { result } = renderHook(() => useCrmAccounts({ spaceId: SPACE, orgId: ORG, meId: 'user-me' }), { wrapper: wrap(qc) })
    await waitFor(() => expect(mock.calls).toHaveLength(1)) // 取得が始まっている

    await act(async () => { await result.current.deleteAccount('b') })
    await waitFor(() => expect(result.current.accounts.map((a) => a.id)).toEqual(['a']))

    // 削除より前の状態の一覧が、あとから届く
    await act(async () => { list.resolve({ data: [account({ id: 'a' }), account({ id: 'b' })], error: null }) })
    await new Promise((r) => setTimeout(r, 50))
    expect(result.current.accounts.map((a) => a.id)).toEqual(['a'])
  })

  it('取得中に作っても、遅れて届いた取得結果で作った行が消えない', async () => {
    const { mock, qc, list } = setupWithSlowList(() => ({ data: account({ id: 'new' }), error: null }))
    const { result } = renderHook(() => useCrmAccounts({ spaceId: SPACE, orgId: ORG, meId: 'user-me' }), { wrapper: wrap(qc) })
    await waitFor(() => expect(mock.calls).toHaveLength(1))

    await act(async () => { await result.current.createAccount({ name: '新しい取引先' }) })
    await waitFor(() => expect(result.current.accounts).toHaveLength(3))

    await act(async () => { list.resolve({ data: [account({ id: 'a' }), account({ id: 'b' })], error: null }) })
    await new Promise((r) => setTimeout(r, 50))
    expect(result.current.accounts).toHaveLength(3)
  })

  it('取得中に直しても、遅れて届いた取得結果で元の値に戻らない', async () => {
    const { mock, qc, list } = setupWithSlowList(() => ({ data: account({ id: 'a', name: '直した' }), error: null }))
    const { result } = renderHook(() => useCrmAccounts({ spaceId: SPACE, orgId: ORG, meId: 'user-me' }), { wrapper: wrap(qc) })
    await waitFor(() => expect(mock.calls).toHaveLength(1))

    await act(async () => { await result.current.updateAccount('a', { name: '直した' }) })
    await waitFor(() => expect(result.current.accounts.find((r) => r.id === 'a')?.name).toBe('直した'))

    await act(async () => { list.resolve({ data: [account({ id: 'a' }), account({ id: 'b' })], error: null }) })
    await new Promise((r) => setTimeout(r, 50))
    expect(result.current.accounts.find((r) => r.id === 'a')?.name).toBe('直した')
  })

  it('成功後は「古い」印だけ付け、5,000 件の取り直しは走らせない', async () => {
    const mock = setup((call) => {
      if (hasOp(call, 'delete')) return { data: null, error: null }
      return { data: [account({ id: 'a' }), account({ id: 'b' })], error: null }
    })
    const qc = newClient()
    const { result } = renderHook(() => useCrmAccounts({ spaceId: SPACE, orgId: ORG, meId: 'user-me' }), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.accounts).toHaveLength(2))
    const before = mock.calls.length

    await act(async () => { await result.current.deleteAccount('b') })

    expect(mock.calls.length).toBe(before + 1) // 消す通信の1本だけ。一覧は取り直さない
    expect(qc.getQueryState(crmQueryKeys.accounts(SPACE))?.isInvalidated).toBe(true)
  })
})

describe('useCrmAccounts — 最初の読み込み中に作ったとき', () => {
  it('止めた最初の読み込みを書いたあとに取り直し、一覧が作った行だけのまま残らない', async () => {
    let listCalls = 0
    const first = deferred()
    const mock = setup((call) => {
      if (hasOp(call, 'insert')) return { data: account({ id: 'new' }), error: null }
      listCalls += 1
      if (listCalls === 1) return first.promise // 最初の読み込みは止まったまま
      return { data: [account({ id: 'new' }), account({ id: 'a' }), account({ id: 'b' })], error: null }
    })
    const qc = newClient()
    const { result } = renderHook(() => useCrmAccounts({ spaceId: SPACE, orgId: ORG, meId: 'user-me' }), { wrapper: wrap(qc) })
    await waitFor(() => expect(mock.calls).toHaveLength(1))

    await act(async () => { await result.current.createAccount({ name: '新しい取引先' }) })

    await waitFor(() => expect(result.current.accounts.map((a) => a.id)).toEqual(['new', 'a', 'b']))
    expect(listCalls).toBe(2)
  })
})

describe('useCrmAccounts — 取引先を消したとき、その責任者も手元の一覧から消す', () => {
  const conRow = (id: string, account_id: string | null) => ({ id, account_id })

  it('成功したら、責任者の全件キャッシュから、その取引先の責任者だけを外す（DB は cascade で消す）', async () => {
    setup((call) => {
      if (hasOp(call, 'delete')) return { data: null, error: null }
      return { data: [account({ id: 'a' }), account({ id: 'b' })], error: null }
    })
    const qc = newClient()
    qc.setQueryData(crmQueryKeys.contacts(SPACE), [conRow('c1', 'a'), conRow('c2', 'b'), conRow('c3', null)])
    const { result } = renderHook(() => useCrmAccounts({ spaceId: SPACE, orgId: ORG, meId: 'user-me' }), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.accounts).toHaveLength(2))

    await act(async () => { await result.current.deleteAccount('a') })

    const left = qc.getQueryData<Array<{ id: string }>>(crmQueryKeys.contacts(SPACE))
    expect(left?.map((c) => c.id)).toEqual(['c2', 'c3'])
  })

  it('失敗したら、責任者はそのまま（まだ消えていない）', async () => {
    setup((call) => {
      if (hasOp(call, 'delete')) return { data: null, error: new Error('forbidden') }
      return { data: [account({ id: 'a' })], error: null }
    })
    const qc = newClient()
    qc.setQueryData(crmQueryKeys.contacts(SPACE), [conRow('c1', 'a')])
    const { result } = renderHook(() => useCrmAccounts({ spaceId: SPACE, orgId: ORG, meId: 'user-me' }), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.accounts).toHaveLength(1))
    await act(async () => { await expect(result.current.deleteAccount('a')).rejects.toThrow('forbidden') })
    expect(qc.getQueryData<unknown[]>(crmQueryKeys.contacts(SPACE))).toHaveLength(1)
  })

  it('責任者をまだ読んでいなければ、何も作らない', async () => {
    setup((call) => (hasOp(call, 'delete') ? { data: null, error: null } : { data: [account({ id: 'a' })], error: null }))
    const qc = newClient()
    const { result } = renderHook(() => useCrmAccounts({ spaceId: SPACE, orgId: ORG, meId: 'user-me' }), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.accounts).toHaveLength(1))
    await act(async () => { await result.current.deleteAccount('a') })
    expect(qc.getQueryData(crmQueryKeys.contacts(SPACE))).toBeUndefined()
  })

  it('活動の一覧: 取引先と責任者を消すと、取引先を外した商談の ToDo は残り、責任者だけ外れる', async () => {
    setup((call) => (hasOp(call, 'delete') ? { data: null, error: null } : { data: [account({ id: 'a' })], error: null }))
    const qc = newClient()
    qc.setQueryData(crmQueryKeys.contacts(SPACE), [conRow('c1', 'a')])
    const todos = [
      { id: 't-free', what_opportunity_id: 'o-free', what_account_id: null, who_contact_id: 'c1', account_id: null },
      { id: 't-acc', what_opportunity_id: null, what_account_id: 'a', who_contact_id: null, account_id: 'a' },
    ]
    qc.setQueryData(crmQueryKeys.activities(SPACE), todos)
    qc.setQueryData(crmQueryKeys.openActivities(SPACE), { rows: todos, truncated: false })
    const { result } = renderHook(() => useCrmAccounts({ spaceId: SPACE, orgId: ORG, meId: 'user-me' }), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.accounts).toHaveLength(1))

    await act(async () => { await result.current.deleteAccount('a') })

    const expected = [expect.objectContaining({ id: 't-free', who_contact_id: null })]
    expect(qc.getQueryData(crmQueryKeys.activities(SPACE))).toEqual(expected)
    expect(qc.getQueryData<{ rows: unknown[] }>(crmQueryKeys.openActivities(SPACE))?.rows).toEqual(expected)
  })
})

describe('useCrmAccounts — LeftNav に出す結びつき（取引先名・取引先とプロジェクトの結び）への反映', () => {
  const byProjectKey = crmQueryKeys.accountProjectsByProject(ORG, 'proj-1')
  const byAccountKey = crmQueryKeys.accountProjects(SPACE, 'a')

  function setupRows(updated?: CrmAccount) {
    return setup((call) => {
      if (hasOp(call, 'delete')) return { data: null, error: null }
      if (hasOp(call, 'update')) return { data: updated ?? account({ id: 'a' }), error: null }
      return { data: [account({ id: 'a' }), account({ id: 'b' })], error: null }
    })
  }

  it('取引先の名前の変更が確定したら、LeftNav 用の結びつき（組織内のプロジェクトごと）を古くする', async () => {
    setupRows(account({ id: 'a', name: '新しい名前' }))
    const qc = newClient()
    qc.setQueryData(byProjectKey, [{ id: 'l1', spaceId: SPACE, accountId: 'a', projectSpaceId: 'proj-1', accountName: '旧名' }])
    const { result } = renderHook(() => useCrmAccounts({ spaceId: SPACE, orgId: ORG, meId: 'user-me' }), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.accounts).toHaveLength(2))
    expect(qc.getQueryState(byProjectKey)?.isInvalidated).toBe(false)

    await act(async () => { await result.current.updateAccount('a', { name: '新しい名前' }) })

    expect(qc.getQueryState(byProjectKey)?.isInvalidated).toBe(true)
  })

  it('取引先の名前の変更が確定したら、確定前に始まった LeftNav 用の取得（初回で結果なし）は止める。旧名の応答が後から届いても入れない', async () => {
    setupRows(account({ id: 'a', name: '新しい名前' }))
    const qc = newClient()
    let resolveStale: (rows: unknown[]) => void = () => {}
    void qc.fetchQuery({ queryKey: byProjectKey, queryFn: () => new Promise<unknown[]>((r) => { resolveStale = r }) }).catch(() => {})
    const { result } = renderHook(() => useCrmAccounts({ spaceId: SPACE, orgId: ORG, meId: 'user-me' }), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.accounts).toHaveLength(2))
    expect(qc.getQueryState(byProjectKey)?.fetchStatus).toBe('fetching')

    await act(async () => { await result.current.updateAccount('a', { name: '新しい名前' }) })
    await waitFor(() => expect(qc.getQueryState(byProjectKey)?.fetchStatus).toBe('idle'))
    await act(async () => { resolveStale([{ id: 'l1', accountName: '旧名' }]); await Promise.resolve() })
    expect(qc.getQueryData(byProjectKey)).toBeUndefined()
  })

  it('取引先の削除が確定したら、確定前に始まった LeftNav 用の取得（初回で結果なし）は止める。削除前の応答が後から届いても入れない', async () => {
    setupRows()
    const qc = newClient()
    let resolveStale: (rows: unknown[]) => void = () => {}
    void qc.fetchQuery({ queryKey: byProjectKey, queryFn: () => new Promise<unknown[]>((r) => { resolveStale = r }) }).catch(() => {})
    const { result } = renderHook(() => useCrmAccounts({ spaceId: SPACE, orgId: ORG, meId: 'user-me' }), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.accounts).toHaveLength(2))
    expect(qc.getQueryState(byProjectKey)?.fetchStatus).toBe('fetching')

    await act(async () => { await result.current.deleteAccount('a') })
    await waitFor(() => expect(qc.getQueryState(byProjectKey)?.fetchStatus).toBe('idle'))
    await act(async () => { resolveStale([{ id: 'l1', accountId: 'a', accountName: '取引先' }]); await Promise.resolve() })
    expect(qc.getQueryData(byProjectKey)).toBeUndefined()
  })

  it('名前以外の変更では、LeftNav 用の結びつきを取り直さない', async () => {
    setupRows(account({ id: 'a', owner_id: 'x' }))
    const qc = newClient()
    qc.setQueryData(byProjectKey, [])
    const { result } = renderHook(() => useCrmAccounts({ spaceId: SPACE, orgId: ORG, meId: 'user-me' }), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.accounts).toHaveLength(2))

    await act(async () => { await result.current.updateAccount('a', { owner_id: 'x' }) })

    expect(qc.getQueryState(byProjectKey)?.isInvalidated).toBe(false)
  })

  it('取引先の削除が確定したら、その取引先の結びつきのキャッシュを捨て、LeftNav 用の結びつきを古くする（ほかの取引先は残す）', async () => {
    setupRows()
    const qc = newClient()
    qc.setQueryData(byProjectKey, [{ id: 'l1', spaceId: SPACE, accountId: 'a', projectSpaceId: 'proj-1', accountName: '取引先' }])
    qc.setQueryData(byAccountKey, [{ id: 'l1' }])
    qc.setQueryData(crmQueryKeys.accountProjects(SPACE, 'b'), [{ id: 'l2' }])
    const { result } = renderHook(() => useCrmAccounts({ spaceId: SPACE, orgId: ORG, meId: 'user-me' }), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.accounts).toHaveLength(2))

    await act(async () => { await result.current.deleteAccount('a') })

    expect(qc.getQueryData(byAccountKey)).toBeUndefined()
    expect(qc.getQueryData(crmQueryKeys.accountProjects(SPACE, 'b'))).toEqual([{ id: 'l2' }])
    expect(qc.getQueryState(byProjectKey)?.isInvalidated).toBe(true)
  })

  it('取引先の削除が確定したら、その取引先の個別取得のキャッシュを捨て、通信中の個別取得は止める（同じ URL で、消えた取引先を出さない）', async () => {
    setupRows()
    const qc = newClient()
    const byIdKey = crmQueryKeys.search('account-by-id', SPACE, 'a')
    const otherKey = crmQueryKeys.search('account-by-id', SPACE, 'b')
    qc.setQueryData(otherKey, account({ id: 'b' }))
    // 削除の返事より前に始まった個別取得（まだ消える前の行を持って返ってくる）
    let resolveFetch: (row: CrmAccount) => void = () => {}
    void qc.fetchQuery({ queryKey: byIdKey, queryFn: () => new Promise<CrmAccount>((r) => { resolveFetch = r }) }).catch(() => {})
    const { result } = renderHook(() => useCrmAccounts({ spaceId: SPACE, orgId: ORG, meId: 'user-me' }), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.accounts).toHaveLength(2))
    expect(qc.getQueryState(byIdKey)?.fetchStatus).toBe('fetching')

    await act(async () => { await result.current.deleteAccount('a') })
    await act(async () => { resolveFetch(account({ id: 'a' })) })

    expect(qc.getQueryState(byIdKey)).toBeUndefined()
    expect(qc.getQueryData(byIdKey)).toBeUndefined()
    expect(qc.getQueryData(otherKey)).toEqual(account({ id: 'b' }))
  })

  it('取引先の名前の変更が確定したら、その取引先の個別取得のキャッシュを古くする（名前以外では古くしない）', async () => {
    setupRows(account({ id: 'a', name: '新しい名前' }))
    const qc = newClient()
    const byIdKey = crmQueryKeys.search('account-by-id', SPACE, 'a')
    qc.setQueryData(byIdKey, account({ id: 'a', name: '旧名' }))
    const { result } = renderHook(() => useCrmAccounts({ spaceId: SPACE, orgId: ORG, meId: 'user-me' }), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.accounts).toHaveLength(2))

    await act(async () => { await result.current.updateAccount('a', { owner_id: 'x' }) })
    expect(qc.getQueryState(byIdKey)?.isInvalidated).toBe(false)

    await act(async () => { await result.current.updateAccount('a', { name: '新しい名前' }) })
    expect(qc.getQueryState(byIdKey)?.isInvalidated).toBe(true)
  })

  it('削除が失敗したら、結びつきのキャッシュはそのまま', async () => {
    setup((call) => (hasOp(call, 'delete') ? { data: null, error: new Error('forbidden') } : { data: [account({ id: 'a' })], error: null }))
    const qc = newClient()
    qc.setQueryData(byProjectKey, [])
    qc.setQueryData(byAccountKey, [{ id: 'l1' }])
    const { result } = renderHook(() => useCrmAccounts({ spaceId: SPACE, orgId: ORG, meId: 'user-me' }), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.accounts).toHaveLength(1))
    await act(async () => { await expect(result.current.deleteAccount('a')).rejects.toThrow('forbidden') })
    expect(qc.getQueryData(byAccountKey)).toEqual([{ id: 'l1' }])
    expect(qc.getQueryState(byProjectKey)?.isInvalidated).toBe(false)
  })
})

describe('useCrmAccountById — 一覧（上限 5,000 件）に無い取引先を 1 件だけ読む', () => {
  function setupOne(row: CrmAccount | null, error: unknown = null) {
    const mock = makeSupabaseMock(() => ({ data: row, error }))
    mocks.client = mock.client
    return mock
  }

  it('営業の space と取引先の id で 1 行だけ読む', async () => {
    const mock = setupOne(account({ id: 'far', name: '一覧の外の取引先' }))
    const { result } = renderHook(() => useCrmAccountById(SPACE, 'far'), { wrapper: wrap(newClient()) })
    await waitFor(() => expect(result.current.account?.name).toBe('一覧の外の取引先'))
    const call = mock.calls[0]
    expect(call.table).toBe('crm_accounts')
    expect(call.ops.filter((o) => o.op === 'eq').map((o) => o.args)).toEqual([
      ['space_id', SPACE],
      ['id', 'far'],
    ])
    expect(hasOp(call, 'range')).toBe(false)
  })

  it('取引先の id が空の間は読まない', async () => {
    const mock = setupOne(account({ id: 'x' }))
    const { result } = renderHook(() => useCrmAccountById(SPACE, ''), { wrapper: wrap(newClient()) })
    await new Promise((r) => setTimeout(r, 20))
    expect(mock.calls).toHaveLength(0)
    expect(result.current.account).toBeNull()
  })

  it('見つからなければ null（権限が無い・消えた）', async () => {
    const mock = setupOne(null)
    const { result } = renderHook(() => useCrmAccountById(SPACE, 'gone'), { wrapper: wrap(newClient()) })
    await waitFor(() => expect(mock.calls).toHaveLength(1))
    await waitFor(() => expect(result.current.isPending).toBe(false))
    expect(result.current.account).toBeNull()
  })

  it('一覧の全件キャッシュには入れない（サーバー検索と同じ、保存しない枝に置く）', async () => {
    setupOne(account({ id: 'far' }))
    const qc = newClient()
    const { result } = renderHook(() => useCrmAccountById(SPACE, 'far'), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.account).not.toBeNull())
    expect(qc.getQueryData(crmQueryKeys.accounts(SPACE))).toBeUndefined()
    expect(crmQueryKeys.search('account-by-id', SPACE, 'far')[1]).toBe('search')
  })
})

describe('useCrmAccounts — まとめて変更から呼ぶとき（requireRow）', () => {
  it('手元の一覧に無い行は、何も書かずに終わらせず、失敗にする（まとめて変更で成功と数えないように）', async () => {
    const mock = setup(() => ({ data: [], error: null }))
    const qc = newClient()
    const { result } = renderHook(() => useCrmAccounts({ spaceId: SPACE, orgId: ORG, meId: 'user-me' }), { wrapper: wrap(qc) })
    await waitFor(() => expect(mock.calls.length).toBeGreaterThan(0))
    await expect(result.current.updateAccount('missing', { name: 'x' }, { requireRow: true })).rejects.toThrow('一覧に無い行は変えられません')
    expect(mock.calls.some((c) => hasOp(c, 'update'))).toBe(false)
  })
})

describe('useCrmAccounts — 同じ行の変更が重なったとき', () => {
  it('先に送った変更が後から失敗しても、あとの変更（成功済み）を前の値で消さない', async () => {
    const first = deferred()
    let updates = 0
    setup((call) => {
      if (hasOp(call, 'update')) {
        updates += 1
        return updates === 1 ? first.promise : { data: account({ id: 'a', owner_id: 'C' }), error: null }
      }
      return { data: [account({ id: 'a', owner_id: 'A' })], error: null }
    })
    const qc = newClient()
    const { result } = renderHook(() => useCrmAccounts({ spaceId: SPACE, orgId: ORG, meId: 'user-me' }), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.accounts).toHaveLength(1))

    let b: Promise<void> | undefined
    act(() => {
      b = result.current.updateAccount('a', { owner_id: 'B' })
      b.catch(() => {})
    })
    await waitFor(() => expect(updates).toBe(1))
    // あとの変更は前の返事を待ってから送られる（順に送る）
    let later: Promise<void> | undefined
    act(() => {
      later = result.current.updateAccount('a', { owner_id: 'C' })
    })
    first.resolve({ data: null, error: new Error('boom') })
    await act(async () => {
      await expect(b).rejects.toThrow('boom')
      await later
    })
    expect(updates).toBe(2)
    await waitFor(() => expect(result.current.accounts[0].owner_id).toBe('C'))
  })
})

describe('useCrmAccounts — 同じ行の変更が重なったとき（同じ値）', () => {
  it('先に送った変更が後から失敗しても、同じ値で成功したあとの変更を消さない', async () => {
    const first = deferred()
    let updates = 0
    setup((call) => {
      if (hasOp(call, 'update')) {
        updates += 1
        return updates === 1 ? first.promise : { data: account({ id: 'a', owner_id: 'B' }), error: null }
      }
      return { data: [account({ id: 'a', owner_id: 'A' })], error: null }
    })
    const qc = newClient()
    const { result } = renderHook(() => useCrmAccounts({ spaceId: SPACE, orgId: ORG, meId: 'user-me' }), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.accounts).toHaveLength(1))

    let b: Promise<void> | undefined
    act(() => {
      b = result.current.updateAccount('a', { owner_id: 'B' })
      b.catch(() => {})
    })
    await waitFor(() => expect(updates).toBe(1))
    // あとの変更は前の返事を待ってから送られる（順に送る）
    let later: Promise<void> | undefined
    act(() => {
      later = result.current.updateAccount('a', { owner_id: 'B' })
    })
    first.resolve({ data: null, error: new Error('boom') })
    await act(async () => {
      await expect(b).rejects.toThrow('boom')
      await later
    })
    expect(updates).toBe(2)
    expect(result.current.accounts[0].owner_id).toBe('B')
  })
})

describe('useCrmAccounts — まとめて変更から呼ぶとき（shouldSend）', () => {
  it('送る直前に shouldSend が false なら、書かずに CrmUpdateSkipped で断り、表示も変えない', async () => {
    const mock = setup(() => ({ data: [account({ id: 'a', owner_id: 'A' })], error: null }))
    const qc = newClient()
    const { result } = renderHook(() => useCrmAccounts({ spaceId: SPACE, orgId: ORG, meId: 'user-me' }), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.accounts).toHaveLength(1))
    await act(async () => {
      await expect(result.current.updateAccount('a', { owner_id: 'B' }, { shouldSend: () => false })).rejects.toBeInstanceOf(CrmUpdateSkipped)
    })
    expect(mock.calls.some((c) => hasOp(c, 'update'))).toBe(false)
    expect(result.current.accounts[0].owner_id).toBe('A')
  })
})

describe('useCrmAccounts — 同じ行への保存の順番', () => {
  it('前の保存の返事を待ってから、まとめて変更を送る（並べて送ると、DB で後から確定した前の保存の値が残る）', async () => {
    const first = deferred()
    let updates = 0
    setup((call) => {
      if (hasOp(call, 'update')) {
        updates += 1
        return updates === 1 ? first.promise : { data: account({ id: 'a', owner_id: 'C' }), error: null }
      }
      return { data: [account({ id: 'a', owner_id: 'A' })], error: null }
    })
    const { result } = renderHook(() => useCrmAccounts({ spaceId: SPACE, orgId: ORG, meId: 'user-me' }), { wrapper: wrap(newClient()) })
    await waitFor(() => expect(result.current.accounts.map((r) => r.id)).toContain('a'))

    act(() => {
      result.current.updateAccount('a', { owner_id: 'B' }).catch(() => {})
    })
    await waitFor(() => expect(updates).toBe(1))
    let bulk: Promise<void> | undefined
    act(() => {
      bulk = result.current.updateAccount('a', { owner_id: 'C' }, { shouldSend: () => true })
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(updates).toBe(1)
    first.resolve({ data: account({ id: 'a', owner_id: 'B' }), error: null })
    await act(async () => {
      await bulk
    })
    expect(updates).toBe(2)
    await waitFor(() => expect(result.current.accounts.find((r) => r.id === 'a')?.owner_id).toBe('C'))
  })
})

describe('useCrmAccounts — 通信中に一覧を読み直したとき', () => {
  it('読み直した古い値で楽観更新が上書きされても、成功したら返事の値（DB に入った値）に直す', async () => {
    const first = deferred()
    setup((call) => {
      if (hasOp(call, 'update')) return first.promise
      return { data: [account({ id: 'a', owner_id: 'A' })], error: null }
    })
    const qc = newClient()
    const { result } = renderHook(() => useCrmAccounts({ spaceId: SPACE, orgId: ORG, meId: 'user-me' }), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.accounts).toHaveLength(1))

    let p: Promise<void> | undefined
    act(() => {
      p = result.current.updateAccount('a', { owner_id: 'B' })
    })
    await waitFor(() => expect(result.current.accounts[0].owner_id).toBe('B'))
    // 画面に戻ったときの読み直しが、DB に入る前の古い担当を持ってくる
    act(() => {
      qc.setQueryData(crmQueryKeys.accounts(SPACE), [account({ id: 'a', owner_id: 'A' })])
    })
    await waitFor(() => expect(result.current.accounts[0].owner_id).toBe('A'))
    first.resolve({ data: account({ id: 'a', owner_id: 'B' }), error: null })
    await act(async () => {
      await p
    })
    await waitFor(() => expect(result.current.accounts[0].owner_id).toBe('B'))
  })
})

describe('useCrmAccounts — 保存の返事より後に古い一覧が届くとき', () => {
  it('成功を入れる前に通信中の読み直しを止め、遅れて届いた古い一覧で戻さない', async () => {
    const save = deferred()
    const refetch = deferred()
    let lists = 0
    setup((call) => {
      if (hasOp(call, 'update')) return save.promise
      lists += 1
      return lists === 1 ? { data: [account({ id: 'a', owner_id: 'A' })], error: null } : refetch.promise
    })
    const qc = newClient()
    const { result } = renderHook(() => useCrmAccounts({ spaceId: SPACE, orgId: ORG, meId: 'user-me' }), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.accounts).toHaveLength(1))

    let p: Promise<void> | undefined
    act(() => {
      p = result.current.updateAccount('a', { owner_id: 'B' })
    })
    await waitFor(() => expect(result.current.accounts[0].owner_id).toBe('B'))
    // 画面に戻ったときの読み直しが、保存の返事を待つ間に始まる
    act(() => {
      void qc.refetchQueries({ queryKey: crmQueryKeys.accounts(SPACE) }).catch(() => {})
    })
    await waitFor(() => expect(lists).toBe(2))
    save.resolve({ data: account({ id: 'a', owner_id: 'B' }), error: null })
    await act(async () => {
      await p
    })
    // 読み直しは DB に入る前の古い担当を持って、返事より後に届く
    await act(async () => {
      refetch.resolve({ data: [account({ id: 'a', owner_id: 'A' })], error: null })
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(result.current.accounts[0].owner_id).toBe('B')
  })
})
