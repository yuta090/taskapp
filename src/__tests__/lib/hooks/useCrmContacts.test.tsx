import React from 'react'
import { beforeEach, describe, it, expect, vi } from 'vitest'
import { renderHook, waitFor, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { makeSupabaseMock, hasOp, opArgs, type RecordedCall } from './crmSupabaseMock'
import { crmQueryKeys } from '@/lib/crm/queryKeys'
import type { CrmContact } from '@/types/database'

const mocks = vi.hoisted(() => ({ client: null as unknown }))

vi.mock('@/lib/supabase/client', () => ({
  createClient: () => mocks.client,
}))

import { useCrmContacts } from '@/lib/hooks/useCrmContacts'
import { resetRowUpdateQueuesForTest } from '@/lib/crm/rowUpdateQueue'
import { SF_LOCKED_TEXT } from '@/lib/crm/sfLocked'

// 前のテストで返事の来ない保存が、同じ行の待ち列を塞がないよう空にする
beforeEach(() => resetRowUpdateQueuesForTest())

const SPACE = 'space-1'
const ORG = 'org-1'

function contact(over: Partial<CrmContact> & { id: string }): CrmContact {
  return {
    space_id: SPACE,
    org_id: ORG,
    sf_id: null,
    custom_fields: {},
    created_by: 'user-me',
    updated_by: null,
    created_at: '2026-01-01T00:00:00+09:00',
    updated_at: '2026-01-01T00:00:00+09:00',
    account_id: null,
    last_name: '田中',
    first_name: null,
    name: '田中',
    last_name_kana: null,
    first_name_kana: null,
    title: null,
    department: null,
    email: null,
    phone: null,
    mobile_phone: null,
    phone_digits: ' ',
    lead_source: null,
    description: '',
    owner_id: null,
    ...over,
  }
}

function makeRows(n: number, from = 0): CrmContact[] {
  return Array.from({ length: n }, (_, i) => contact({ id: `con-${from + i}`, last_name: `責任者${from + i}`, name: `責任者${from + i}` }))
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

function deferred() {
  let resolve: (v: Result) => void = () => {}
  const promise = new Promise<Result>((r) => { resolve = r })
  return { promise, resolve }
}

function setup(handler: (call: RecordedCall) => Result | Promise<Result>) {
  const mock = makeSupabaseMock(handler)
  mocks.client = mock.client
  return mock
}

const render = (qc: QueryClient, spaceId = SPACE) =>
  renderHook(() => useCrmContacts({ spaceId, orgId: ORG, meId: 'user-me' }), { wrapper: wrap(qc) })

describe('useCrmContacts — 読み込み', () => {
  it('1000 件ずつ range で読み、全件をつなげる（updated_at の新しい順）', async () => {
    const pages = [makeRows(1000, 0), makeRows(1000, 1000), makeRows(10, 2000)]
    const mock = setup((call) => {
      const range = opArgs(call, 'range') as [number, number]
      return { data: pages[range[0] / 1000], error: null }
    })
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.contacts).toHaveLength(2010))
    expect(mock.calls).toHaveLength(3)
    expect(mock.calls[0].table).toBe('crm_contacts')
    expect(opArgs(mock.calls[0], 'eq')).toEqual(['space_id', SPACE])
    expect(opArgs(mock.calls[0], 'range')).toEqual([0, 999])
    expect(mock.calls[0].ops.filter((o) => o.op === 'order').map((o) => o.args[0])).toEqual(['updated_at', 'id'])
  })

  it('10,000 件で打ち切る（それ以上は取りに行かない）', async () => {
    const mock = setup((call) => {
      const range = opArgs(call, 'range') as [number, number]
      return { data: makeRows(1000, range[0]), error: null }
    })
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.contacts).toHaveLength(10000))
    expect(mock.calls).toHaveLength(10)
    expect(result.current.truncated).toBe(true)
  })

  it('キャッシュがあれば、読み込み中の表示にせず、すぐ返す（取引先の画面から来たとき）', () => {
    setup(() => new Promise(() => {}))
    const qc = newClient()
    qc.setQueryData(crmQueryKeys.contacts(SPACE), [contact({ id: 'cached' })])
    const { result } = render(qc)
    expect(result.current.isPending).toBe(false)
    expect(result.current.contacts.map((c) => c.id)).toEqual(['cached'])
  })

  it('キャッシュが無い最初の 1 回だけ isPending になる', () => {
    setup(() => new Promise(() => {}))
    const { result } = render(newClient())
    expect(result.current.isPending).toBe(true)
    expect(result.current.contacts).toEqual([])
  })

  it('space が無いときは取りに行かない', () => {
    const mock = setup(() => ({ data: [], error: null }))
    render(newClient(), '')
    expect(mock.calls).toHaveLength(0)
  })

  it('読み込み中に毎回新しい空配列を返さない（参照が変わらない）', () => {
    setup(() => new Promise(() => {}))
    const { result, rerender } = render(newClient())
    const first = result.current.contacts
    rerender()
    expect(result.current.contacts).toBe(first)
  })
})

describe('useCrmContacts — 作る（楽観的）', () => {
  it('通信の前に先頭へ出る。名前と電話の数字は DB と同じ形で作り、DB の値だけ差し替わる', async () => {
    let release: (v: Result) => void = () => {}
    const mock = setup((call) => {
      if (hasOp(call, 'insert')) return new Promise((resolve) => { release = resolve })
      return { data: [contact({ id: 'old', last_name: '既存', name: '既存' })], error: null }
    })
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.contacts).toHaveLength(1))

    let promise: Promise<CrmContact> | undefined
    act(() => {
      promise = result.current.createContact({ last_name: '山田', first_name: '花子', account_id: 'acc-1', phone: '03-1111-2222', owner_id: 'user-me' })
    })
    await waitFor(() => expect(result.current.contacts.map((c) => c.name)).toEqual(['山田 花子', '既存']))
    const created = result.current.contacts[0]
    expect(created).toMatchObject({ account_id: 'acc-1', owner_id: 'user-me', created_by: 'user-me', phone_digits: '0311112222 ' })

    await waitFor(() => expect(mock.calls.some((c) => hasOp(c, 'insert'))).toBe(true))
    const payload = opArgs(mock.calls.find((c) => hasOp(c, 'insert'))!, 'insert')![0] as Record<string, unknown>
    expect(payload).toMatchObject({ id: created.id, space_id: SPACE, org_id: ORG, last_name: '山田', first_name: '花子', account_id: 'acc-1' })
    // 書けない列は送らない（name / phone_digits は DB が作る）
    for (const key of ['name', 'phone_digits', 'created_by', 'updated_at']) expect(payload).not.toHaveProperty(key)

    release({ data: { ...created, updated_at: '2030-01-01T00:00:00+09:00' }, error: null })
    await act(async () => { await promise })
    await waitFor(() => expect(result.current.contacts[0]).toMatchObject({ id: created.id, updated_at: '2030-01-01T00:00:00+09:00' }))
  })

  it('空の名・空白だけの項目は null にして送る', async () => {
    const mock = setup((call) => (hasOp(call, 'insert') ? { data: contact({ id: 'x' }), error: null } : { data: [], error: null }))
    const { result } = render(newClient())
    await waitFor(() => expect(mock.calls).toHaveLength(1))
    await act(async () => { await result.current.createContact({ last_name: ' 山田 ', first_name: '  ' }) })
    const payload = opArgs(mock.calls.find((c) => hasOp(c, 'insert'))!, 'insert')![0] as Record<string, unknown>
    expect(payload.last_name).toBe('山田')
    expect(payload.first_name).toBeNull()
  })

  it('失敗したら一覧から取り除き、エラーを投げる', async () => {
    setup((call) => (hasOp(call, 'insert') ? { data: null, error: new Error('rls') } : { data: [contact({ id: 'old' })], error: null }))
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.contacts).toHaveLength(1))
    await act(async () => {
      await expect(result.current.createContact({ last_name: 'だめ' })).rejects.toThrow('rls')
    })
    expect(result.current.contacts.map((c) => c.id)).toEqual(['old'])
  })

  it('姓が空なら通信せず断る', async () => {
    const mock = setup(() => ({ data: [], error: null }))
    const { result } = render(newClient())
    await waitFor(() => expect(mock.calls).toHaveLength(1))
    await act(async () => {
      await expect(result.current.createContact({ last_name: '   ' })).rejects.toThrow()
    })
    expect(mock.calls.some((c) => hasOp(c, 'insert'))).toBe(false)
  })
})

describe('useCrmContacts — 直す・消す（楽観的）', () => {
  it('直した値が通信の前に出る。失敗したら、その項目だけ元に戻る', async () => {
    const d = deferred()
    setup((call) => {
      if (hasOp(call, 'update')) return d.promise
      return { data: [contact({ id: 'a', title: '部長', phone: '03' }), contact({ id: 'b' })], error: null }
    })
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.contacts).toHaveLength(2))

    let promise: Promise<void> | undefined
    act(() => {
      promise = result.current.updateContact('a', { title: '社長' })
      promise.catch(() => {})
    })
    await waitFor(() => expect(result.current.contacts.find((x) => x.id === 'a')?.title).toBe('社長'))
    expect(result.current.contacts[0].id).toBe('a')

    d.resolve({ data: null, error: new Error('boom') })
    await act(async () => { await expect(promise).rejects.toThrow('boom') })
    await waitFor(() => expect(result.current.contacts.find((x) => x.id === 'a')?.title).toBe('部長'))
    expect(result.current.contacts.find((x) => x.id === 'a')?.phone).toBe('03')
  })

  it('姓・名を直すと、表示名も手元ですぐ作り直す（失敗したら表示名も戻る）', async () => {
    const d = deferred()
    setup((call) => {
      if (hasOp(call, 'update')) return d.promise
      return { data: [contact({ id: 'a', last_name: '田中', first_name: '太郎', name: '田中 太郎' })], error: null }
    })
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.contacts).toHaveLength(1))
    let promise: Promise<void> | undefined
    act(() => {
      promise = result.current.updateContact('a', { last_name: '佐藤' })
      promise.catch(() => {})
    })
    await waitFor(() => expect(result.current.contacts[0].name).toBe('佐藤 太郎'))
    d.resolve({ data: null, error: new Error('boom') })
    await act(async () => { await expect(promise).rejects.toThrow('boom') })
    await waitFor(() => expect(result.current.contacts[0]).toMatchObject({ last_name: '田中', name: '田中 太郎' }))
  })

  it('電話を直すと、電話の数字も手元ですぐ作り直す', async () => {
    const d = deferred()
    setup((call) => {
      if (hasOp(call, 'update')) return d.promise
      return { data: [contact({ id: 'a', phone: null, mobile_phone: '090-1111-2222', phone_digits: ' 09011112222' })], error: null }
    })
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.contacts).toHaveLength(1))
    act(() => { void result.current.updateContact('a', { phone: '03-1234-5678' }).catch(() => {}) })
    await waitFor(() => expect(result.current.contacts[0].phone_digits).toBe('0312345678 09011112222'))
  })

  it('送るのは直した項目だけ（name / phone_digits は送らない）', async () => {
    const mock = setup((call) => (hasOp(call, 'update') ? { data: contact({ id: 'a' }), error: null } : { data: [contact({ id: 'a' })], error: null }))
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.contacts).toHaveLength(1))
    await act(async () => { await result.current.updateContact('a', { last_name: '佐藤' }) })
    const payload = opArgs(mock.calls.find((c) => hasOp(c, 'update'))!, 'update')![0] as Record<string, unknown>
    expect(payload).toEqual({ last_name: '佐藤' })
  })

  it('成功したら、DB が決める値だけ取り込み、通信中に直した別の項目は消さない', async () => {
    const resolvers: Array<(v: Result) => void> = []
    setup((call) => {
      if (hasOp(call, 'update')) return new Promise((resolve) => { resolvers.push(resolve) })
      return { data: [contact({ id: 'a' })], error: null }
    })
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.contacts).toHaveLength(1))

    let p1: Promise<void> | undefined
    let p2: Promise<void> | undefined
    act(() => {
      p1 = result.current.updateContact('a', { title: '部長' })
      p2 = result.current.updateContact('a', { email: 'a@example.com' })
    })
    // 同じ行の保存は順に送る（2 つ目は 1 つ目の返事を待つ）
    await waitFor(() => expect(resolvers).toHaveLength(1))
    resolvers[0]({ data: contact({ id: 'a', title: '部長', email: null, updated_at: '2031-01-01T00:00:00+09:00' }), error: null })
    await act(async () => { await p1 })
    await waitFor(() => expect(resolvers).toHaveLength(2))
    await waitFor(() => expect(result.current.contacts[0].updated_at).toBe('2031-01-01T00:00:00+09:00'))
    expect(result.current.contacts[0].email).toBe('a@example.com')
    resolvers[1]({ data: contact({ id: 'a', email: 'a@example.com' }), error: null })
    await act(async () => { await p2 })
  })

  it('消すと通信の前に一覧から消える。失敗したら元の位置に戻る', async () => {
    const d = deferred()
    setup((call) => {
      if (hasOp(call, 'delete')) return d.promise
      return { data: [contact({ id: 'a' }), contact({ id: 'b' }), contact({ id: 'c' })], error: null }
    })
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.contacts).toHaveLength(3))
    let p: Promise<void> | undefined
    act(() => {
      p = result.current.deleteContact('b')
      p.catch(() => {})
    })
    await waitFor(() => expect(result.current.contacts.map((c) => c.id)).toEqual(['a', 'c']))
    d.resolve({ data: null, error: new Error('forbidden') })
    await act(async () => { await expect(p).rejects.toThrow('forbidden') })
    await waitFor(() => expect(result.current.contacts.map((c) => c.id)).toEqual(['a', 'b', 'c']))
  })

  it('Salesforce から同期している行の削除を DB が断ったら、日本語の案内で返して行を戻す', async () => {
    setup((call) => {
      if (hasOp(call, 'delete')) return { data: null, error: { code: '42501', message: 'crm_sf_locked: this record is synced from Salesforce' } }
      return { data: [contact({ id: 'a' }), contact({ id: 'b' })], error: null }
    })
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.contacts).toHaveLength(2))
    await act(async () => { await expect(result.current.deleteContact('b')).rejects.toThrow(SF_LOCKED_TEXT) })
    await waitFor(() => expect(result.current.contacts.map((c) => c.id)).toEqual(['a', 'b']))
  })
})

describe('useCrmContacts — 取得中に書いたとき、遅れて届いた取得結果で戻さない', () => {
  function setupWithSlowList(onWrite: (call: RecordedCall) => Result) {
    const list = deferred()
    const mock = setup((call) => {
      if (hasOp(call, 'delete') || hasOp(call, 'insert') || hasOp(call, 'update')) return onWrite(call)
      return list.promise
    })
    const qc = newClient()
    qc.setQueryData(crmQueryKeys.contacts(SPACE), [contact({ id: 'a' }), contact({ id: 'b' })])
    void qc.invalidateQueries({ queryKey: crmQueryKeys.contacts(SPACE), refetchType: 'none' })
    return { mock, qc, list }
  }

  it('取得中に削除しても、遅れて届いた取得結果で行が戻らない', async () => {
    const { mock, qc, list } = setupWithSlowList(() => ({ data: null, error: null }))
    const { result } = render(qc)
    await waitFor(() => expect(mock.calls).toHaveLength(1))
    await act(async () => { await result.current.deleteContact('b') })
    await waitFor(() => expect(result.current.contacts.map((c) => c.id)).toEqual(['a']))
    await act(async () => { list.resolve({ data: [contact({ id: 'a' }), contact({ id: 'b' })], error: null }) })
    await new Promise((r) => setTimeout(r, 50))
    expect(result.current.contacts.map((c) => c.id)).toEqual(['a'])
  })

  it('成功後は「古い」印だけ付け、全件の取り直しは走らせない', async () => {
    const mock = setup((call) => (hasOp(call, 'delete') ? { data: null, error: null } : { data: [contact({ id: 'a' }), contact({ id: 'b' })], error: null }))
    const qc = newClient()
    const { result } = render(qc)
    await waitFor(() => expect(result.current.contacts).toHaveLength(2))
    const before = mock.calls.length
    await act(async () => { await result.current.deleteContact('b') })
    expect(mock.calls.length).toBe(before + 1)
    expect(qc.getQueryState(crmQueryKeys.contacts(SPACE))?.isInvalidated).toBe(true)
  })

  it('消すと DB が商談の責任者の行も連鎖で消すので、手元の商談の責任者の一覧に「古い」印を付ける（取り直しは開いたときだけ）', async () => {
    const mock = setup((call) => (hasOp(call, 'delete') ? { data: null, error: null } : { data: [contact({ id: 'a' }), contact({ id: 'b' })], error: null }))
    const qc = newClient()
    const rolesKey = crmQueryKeys.opportunityContactRoles(SPACE, 'opp-1')
    qc.setQueryData(rolesKey, [{ id: 'r1', contact_id: 'b' }])
    const { result } = render(qc)
    await waitFor(() => expect(result.current.contacts).toHaveLength(2))
    const before = mock.calls.length
    await act(async () => { await result.current.deleteContact('b') })
    expect(qc.getQueryState(rolesKey)?.isInvalidated).toBe(true)
    // 開いていない商談の責任者は、その場で取りに行かない
    expect(mock.calls.length).toBe(before + 1)
  })

  it('消すのに失敗したときは、商談の責任者の一覧に触らない', async () => {
    setup((call) => (hasOp(call, 'delete') ? { data: null, error: { message: 'ng' } } : { data: [contact({ id: 'a' }), contact({ id: 'b' })], error: null }))
    const qc = newClient()
    const rolesKey = crmQueryKeys.opportunityContactRoles(SPACE, 'opp-1')
    qc.setQueryData(rolesKey, [{ id: 'r1', contact_id: 'b' }])
    const { result } = render(qc)
    await waitFor(() => expect(result.current.contacts).toHaveLength(2))
    await act(async () => { await result.current.deleteContact('b').catch(() => {}) })
    expect(qc.getQueryState(rolesKey)?.isInvalidated).toBe(false)
  })
})

describe('useCrmContacts — 最初の読み込み中に作ったとき', () => {
  it('止めた最初の読み込みを書いたあとに取り直し、一覧が作った行だけのまま残らない', async () => {
    let listCalls = 0
    const first = deferred()
    const mock = setup((call) => {
      if (hasOp(call, 'insert')) return { data: contact({ id: 'new' }), error: null }
      listCalls += 1
      if (listCalls === 1) return first.promise
      return { data: [contact({ id: 'new' }), contact({ id: 'a' }), contact({ id: 'b' })], error: null }
    })
    const { result } = render(newClient())
    await waitFor(() => expect(mock.calls).toHaveLength(1))
    await act(async () => { await result.current.createContact({ last_name: '新規' }) })
    await waitFor(() => expect(result.current.contacts.map((c) => c.id)).toEqual(['new', 'a', 'b']))
    expect(listCalls).toBe(2)
  })
})

describe('useCrmContacts — まとめて変更から呼ぶとき（requireRow）', () => {
  it('手元の一覧に無い行は、何も書かずに終わらせず、失敗にする（まとめて変更で成功と数えないように）', async () => {
    const mock = setup(() => ({ data: [], error: null }))
    const qc = newClient()
    const { result } = render(qc)
    await waitFor(() => expect(mock.calls.length).toBeGreaterThan(0))
    await expect(result.current.updateContact('missing', { owner_id: 'u2' }, { requireRow: true })).rejects.toThrow('一覧に無い行は変えられません')
    expect(mock.calls.some((c) => hasOp(c, 'update'))).toBe(false)
  })
})

describe('useCrmContacts — 同じ行への保存の順番', () => {
  it('前の保存の返事を待ってから、まとめて変更を送る（並べて送ると、DB で後から確定した前の保存の値が残る）', async () => {
    const first = deferred()
    let updates = 0
    setup((call) => {
      if (hasOp(call, 'update')) {
        updates += 1
        return updates === 1 ? first.promise : { data: contact({ id: 'a', owner_id: 'C' }), error: null }
      }
      return { data: [contact({ id: 'a', owner_id: 'A' })], error: null }
    })
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.contacts.map((r) => r.id)).toContain('a'))

    act(() => {
      result.current.updateContact('a', { owner_id: 'B' }).catch(() => {})
    })
    await waitFor(() => expect(updates).toBe(1))
    let bulk: Promise<void> | undefined
    act(() => {
      bulk = result.current.updateContact('a', { owner_id: 'C' }, { shouldSend: () => true })
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(updates).toBe(1)
    first.resolve({ data: contact({ id: 'a', owner_id: 'B' }), error: null })
    await act(async () => {
      await bulk
    })
    expect(updates).toBe(2)
    await waitFor(() => expect(result.current.contacts.find((r) => r.id === 'a')?.owner_id).toBe('C'))
  })
})
