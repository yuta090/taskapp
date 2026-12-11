import React from 'react'
import { beforeEach, describe, it, expect, vi } from 'vitest'
import { renderHook, waitFor, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { makeSupabaseMock, hasOp, opArgs, type RecordedCall } from './crmSupabaseMock'
import { crmQueryKeys } from '@/lib/crm/queryKeys'
import type { CrmLead, CrmLeadStatus } from '@/types/database'

const mocks = vi.hoisted(() => ({ client: null as unknown }))

vi.mock('@/lib/supabase/client', () => ({
  createClient: () => mocks.client,
}))

import { useCrmLeads } from '@/lib/hooks/useCrmLeads'
import { resetRowUpdateQueuesForTest } from '@/lib/crm/rowUpdateQueue'

// 前のテストで返事の来ない保存が、同じ行の待ち列を塞がないよう空にする
beforeEach(() => resetRowUpdateQueuesForTest())

const SPACE = 'space-1'
const ORG = 'org-1'

function lead(over: Partial<CrmLead> & { id: string }): CrmLead {
  return {
    space_id: SPACE,
    org_id: ORG,
    sf_id: null,
    custom_fields: {},
    created_by: 'user-me',
    updated_by: null,
    created_at: '2026-12-01T00:00:00+09:00',
    updated_at: '2026-12-01T00:00:00+09:00',
    last_name: '鈴木',
    first_name: null,
    name: '鈴木',
    last_name_kana: null,
    first_name_kana: null,
    company: '株式会社C',
    company_kana: null,
    title: null,
    email: null,
    phone: null,
    mobile_phone: null,
    phone_digits: ' ',
    website: null,
    status: '未対応',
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
    description: '',
    owner_id: null,
    is_converted: false,
    converted_date: null,
    converted_account_id: null,
    converted_contact_id: null,
    converted_opportunity_id: null,
    ...over,
  }
}

function status(api: string, sort: number, over: Partial<CrmLeadStatus> = {}): CrmLeadStatus {
  return {
    id: `ls-${api}`,
    space_id: SPACE,
    org_id: ORG,
    created_by: null,
    updated_by: null,
    created_at: '2026-01-01T00:00:00+09:00',
    updated_at: '2026-01-01T00:00:00+09:00',
    api_name: api,
    label: api,
    sort_order: sort,
    is_default: false,
    is_converted: false,
    ...over,
  }
}

const STATUSES = [
  status('未対応', 1, { is_default: true }),
  status('対応中', 2),
  status('取引開始済み', 3, { is_converted: true }),
]

function makeRows(n: number, from = 0): CrmLead[] {
  return Array.from({ length: n }, (_, i) => lead({ id: `lead-${from + i}`, last_name: `リード${from + i}`, name: `リード${from + i}` }))
}

function newClient() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  qc.setQueryData(crmQueryKeys.leadStatuses(SPACE), STATUSES)
  return qc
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

const render = (qc: QueryClient, opts: { spaceId?: string; includeConverted?: boolean; enabled?: boolean } = {}) =>
  renderHook(
    () =>
      useCrmLeads({
        spaceId: opts.spaceId ?? SPACE,
        orgId: ORG,
        meId: 'user-me',
        includeConverted: opts.includeConverted,
        enabled: opts.enabled,
      }),
    { wrapper: wrap(qc) }
  )

describe('useCrmLeads — 読み込み', () => {
  it('未変換のリードを 1000 件ずつ range で読み、全件をつなげる（更新の新しい順）', async () => {
    const pages = [makeRows(1000, 0), makeRows(1000, 1000), makeRows(10, 2000)]
    const mock = setup((call) => {
      const range = opArgs(call, 'range') as [number, number]
      return { data: pages[range[0] / 1000], error: null }
    })
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.leads).toHaveLength(2010))
    expect(mock.calls).toHaveLength(3)
    expect(mock.calls[0].table).toBe('crm_leads')
    const eqs = mock.calls[0].ops.filter((o) => o.op === 'eq').map((o) => o.args)
    expect(eqs).toEqual([['space_id', SPACE], ['is_converted', false]])
    expect(opArgs(mock.calls[0], 'range')).toEqual([0, 999])
    expect(mock.calls[0].ops.filter((o) => o.op === 'order').map((o) => o.args[0])).toEqual(['updated_at', 'id'])
  })

  it('5,000 件で打ち切る（それ以上は取りに行かない）', async () => {
    const mock = setup((call) => {
      const range = opArgs(call, 'range') as [number, number]
      return { data: makeRows(1000, range[0]), error: null }
    })
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.leads).toHaveLength(5000))
    expect(mock.calls).toHaveLength(5)
    expect(result.current.truncated).toBe(true)
  })

  it('ページの境目で 1 件重なって、重複を除くと 4,999 件になっても、5,000 件読んだので truncated を立てる', async () => {
    setup((call) => {
      const range = opArgs(call, 'range') as [number, number]
      // 2 ページ目からは 1 件前から返す（取得中に先頭側へ 1 件増えた）
      const start = range[0] === 0 ? 0 : range[0] - 1
      return { data: makeRows(1000, start), error: null }
    })
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.leads).toHaveLength(4999))
    expect(result.current.truncated).toBe(true)
  })

  it('取引開始済みは、includeConverted のときだけ読む', async () => {
    const mock = setup((call) => {
      const converted = (call.ops.find((o) => o.op === 'eq' && o.args[0] === 'is_converted')?.args[1] ?? null) as boolean | null
      return { data: converted ? [lead({ id: 'done', is_converted: true, status: '取引開始済み' })] : [lead({ id: 'open' })], error: null }
    })
    const qc = newClient()
    const first = render(qc)
    await waitFor(() => expect(first.result.current.leads).toHaveLength(1))
    const isConvertedCall = (c: RecordedCall) => c.ops.some((o) => o.op === 'eq' && o.args[0] === 'is_converted' && o.args[1] === true)
    expect(mock.calls.filter(isConvertedCall)).toHaveLength(0)
    expect(first.result.current.convertedLeads).toEqual([])

    const second = render(qc, { includeConverted: true })
    await waitFor(() => expect(second.result.current.convertedLeads.map((l) => l.id)).toEqual(['done']))
    const convertedCalls = mock.calls.filter(isConvertedCall)
    expect(convertedCalls).toHaveLength(1)
    expect(convertedCalls[0].ops.filter((o) => o.op === 'eq').map((o) => o.args)).toEqual([['space_id', SPACE], ['is_converted', true]])
  })

  it('キャッシュがあれば、読み込み中の表示にせず、すぐ返す', () => {
    setup(() => new Promise(() => {}))
    const qc = newClient()
    qc.setQueryData(crmQueryKeys.leads(SPACE), [lead({ id: 'cached' })])
    const { result } = render(qc)
    expect(result.current.isPending).toBe(false)
    expect(result.current.leads.map((l) => l.id)).toEqual(['cached'])
  })

  it('キャッシュが無い最初の 1 回だけ isPending。空配列は毎回同じ参照', () => {
    setup(() => new Promise(() => {}))
    const { result, rerender } = render(newClient())
    expect(result.current.isPending).toBe(true)
    const first = result.current.leads
    rerender()
    expect(result.current.leads).toBe(first)
  })

  it('space が無い・enabled が false のときは取りに行かない', () => {
    const mock = setup(() => ({ data: [], error: null }))
    render(newClient(), { spaceId: '' })
    render(newClient(), { enabled: false })
    expect(mock.calls).toHaveLength(0)
  })
})

describe('useCrmLeads — 作る（楽観的）', () => {
  it('通信の前に先頭へ出る。状況は既定、名前と電話の数字は DB と同じ形。DB の値だけ差し替わる', async () => {
    let release: (v: Result) => void = () => {}
    const mock = setup((call) => {
      if (hasOp(call, 'insert')) return new Promise((resolve) => { release = resolve })
      return { data: [lead({ id: 'old', last_name: '既存', name: '既存' })], error: null }
    })
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.leads).toHaveLength(1))

    let promise: Promise<CrmLead> | undefined
    act(() => {
      promise = result.current.createLead({ last_name: '山田', first_name: '花子', company: '株式会社D', phone: '03-1111-2222', owner_id: 'user-me' })
    })
    await waitFor(() => expect(result.current.leads.map((l) => l.name)).toEqual(['山田 花子', '既存']))
    const created = result.current.leads[0]
    expect(created).toMatchObject({ company: '株式会社D', status: '未対応', is_converted: false, owner_id: 'user-me', created_by: 'user-me', phone_digits: '0311112222 ' })

    await waitFor(() => expect(mock.calls.some((c) => hasOp(c, 'insert'))).toBe(true))
    const payload = opArgs(mock.calls.find((c) => hasOp(c, 'insert'))!, 'insert')![0] as Record<string, unknown>
    expect(payload).toMatchObject({ id: created.id, space_id: SPACE, org_id: ORG, last_name: '山田', first_name: '花子', company: '株式会社D' })
    // 書けない列・DB が入れる列は送らない（状況は渡さなければ DB が既定を入れる）
    for (const key of ['name', 'phone_digits', 'created_by', 'updated_at', 'is_converted', 'status']) expect(payload).not.toHaveProperty(key)

    release({ data: { ...created, status: '未対応', updated_at: '2030-01-01T00:00:00+09:00' }, error: null })
    await act(async () => { await promise })
    await waitFor(() => expect(result.current.leads[0]).toMatchObject({ id: created.id, updated_at: '2030-01-01T00:00:00+09:00' }))
  })

  it('姓も会社名も必須。空なら通信せず断る', async () => {
    const mock = setup(() => ({ data: [], error: null }))
    const { result } = render(newClient())
    await waitFor(() => expect(mock.calls).toHaveLength(1))
    await act(async () => {
      await expect(result.current.createLead({ last_name: '  ', company: '株式会社D' })).rejects.toThrow()
      await expect(result.current.createLead({ last_name: '山田', company: ' ' })).rejects.toThrow()
    })
    expect(mock.calls.some((c) => hasOp(c, 'insert'))).toBe(false)
  })

  it('失敗したら一覧から取り除き、エラーを投げる', async () => {
    setup((call) => (hasOp(call, 'insert') ? { data: null, error: new Error('rls') } : { data: [lead({ id: 'old' })], error: null }))
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.leads).toHaveLength(1))
    await act(async () => {
      await expect(result.current.createLead({ last_name: 'だめ', company: 'X' })).rejects.toThrow('rls')
    })
    expect(result.current.leads.map((l) => l.id)).toEqual(['old'])
  })
})

describe('useCrmLeads — 直す・消す（楽観的）', () => {
  it('直した値が通信の前に出る。失敗したら、その項目だけ元に戻る', async () => {
    const d = deferred()
    setup((call) => {
      if (hasOp(call, 'update')) return d.promise
      return { data: [lead({ id: 'a', title: '部長', phone: '03' }), lead({ id: 'b' })], error: null }
    })
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.leads).toHaveLength(2))
    const beforeUpdatedAt = result.current.leads.find((x) => x.id === 'a')?.updated_at

    let promise: Promise<void> | undefined
    act(() => {
      promise = result.current.updateLead('a', { title: '社長' })
      promise.catch(() => {})
    })
    await waitFor(() => expect(result.current.leads.find((x) => x.id === 'a')?.title).toBe('社長'))
    expect(result.current.leads[0].id).toBe('a')

    d.resolve({ data: null, error: new Error('boom') })
    await act(async () => { await expect(promise).rejects.toThrow('boom') })
    await waitFor(() => expect(result.current.leads.find((x) => x.id === 'a')?.title).toBe('部長'))
    expect(result.current.leads.find((x) => x.id === 'a')?.phone).toBe('03')
    // 先頭へ出すために書き換えた更新日時も戻す
    expect(result.current.leads.find((x) => x.id === 'a')?.updated_at).toBe(beforeUpdatedAt)
  })

  it('姓・名を直すと表示名も、電話を直すと電話の数字も、手元ですぐ作り直す', async () => {
    const d = deferred()
    setup((call) => {
      if (hasOp(call, 'update')) return d.promise
      return { data: [lead({ id: 'a', last_name: '田中', first_name: '太郎', name: '田中 太郎', mobile_phone: '090-1111-2222', phone_digits: ' 09011112222' })], error: null }
    })
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.leads).toHaveLength(1))
    act(() => { void result.current.updateLead('a', { last_name: '佐藤', phone: '03-1234-5678' }).catch(() => {}) })
    await waitFor(() => expect(result.current.leads[0]).toMatchObject({ name: '佐藤 太郎', phone_digits: '0312345678 09011112222' }))
  })

  it('空欄は null にし、送るのは直した項目だけ（name / phone_digits / is_converted は送らない）', async () => {
    const mock = setup((call) => (hasOp(call, 'update') ? { data: lead({ id: 'a' }), error: null } : { data: [lead({ id: 'a' })], error: null }))
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.leads).toHaveLength(1))
    await act(async () => { await result.current.updateLead('a', { website: '  ', company: ' 株式会社E ' }) })
    const payload = opArgs(mock.calls.find((c) => hasOp(c, 'update'))!, 'update')![0] as Record<string, unknown>
    expect(payload).toEqual({ website: null, company: '株式会社E' })
  })

  it('会社名・姓を空にする更新は通信せず断る', async () => {
    const mock = setup(() => ({ data: [lead({ id: 'a' })], error: null }))
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.leads).toHaveLength(1))
    await act(async () => {
      await expect(result.current.updateLead('a', { company: ' ' })).rejects.toThrow()
      await expect(result.current.updateLead('a', { last_name: '' })).rejects.toThrow()
    })
    expect(mock.calls.some((c) => hasOp(c, 'update'))).toBe(false)
  })

  it('取引開始済みのリード（未変換の一覧に無い行）は更新しない', async () => {
    const mock = setup(() => ({ data: [lead({ id: 'a' })], error: null }))
    const qc = newClient()
    const { result } = render(qc)
    await waitFor(() => expect(result.current.leads).toHaveLength(1))
    const spy = vi.spyOn(qc, 'invalidateQueries')
    await act(async () => {
      await expect(result.current.updateLead('gone', { title: 'x' })).rejects.toThrow()
    })
    expect(mock.calls.some((c) => hasOp(c, 'update'))).toBe(false)
    // 読み込み中の取得を止めたので、断るときも古い印を付ける（初回なら取り直す）
    const keys = spy.mock.calls.map((c) => JSON.stringify((c[0] as { queryKey: unknown }).queryKey))
    expect(keys).toContain(JSON.stringify(crmQueryKeys.leads(SPACE)))
  })

  it('消すと通信の前に消える。失敗したら元の位置へ戻る', async () => {
    const d = deferred()
    setup((call) => {
      if (hasOp(call, 'delete')) return d.promise
      return { data: [lead({ id: 'a' }), lead({ id: 'b' }), lead({ id: 'c' })], error: null }
    })
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.leads).toHaveLength(3))
    let promise: Promise<void> | undefined
    act(() => {
      promise = result.current.deleteLead('b')
      promise.catch(() => {})
    })
    await waitFor(() => expect(result.current.leads.map((l) => l.id)).toEqual(['a', 'c']))
    d.resolve({ data: null, error: new Error('nope') })
    await act(async () => { await expect(promise).rejects.toThrow('nope') })
    await waitFor(() => expect(result.current.leads.map((l) => l.id)).toEqual(['a', 'b', 'c']))
  })
})

describe('useCrmLeads — 取引の開始（変換）', () => {
  const RESULT = { account_id: 'acc-1', contact_id: 'con-1', opportunity_id: 'opp-1', account_created: true }

  it('rpc_crm_lead_convert を引数どおりに呼び、結果を返す', async () => {
    const mock = setup(() => ({ data: [lead({ id: 'a', company: '株式会社C' })], error: null }))
    mock.setRpc(() => ({ data: RESULT, error: null }))
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.leads).toHaveLength(1))
    let out: unknown
    await act(async () => {
      out = await result.current.convertLead('a', { accountId: null, accountName: '株式会社C', createOpportunity: true, opportunityName: '株式会社C-見積', ownerId: 'user-me' })
    })
    expect(out).toEqual(RESULT)
    expect(mock.rpcCalls).toEqual([
      {
        name: 'rpc_crm_lead_convert',
        args: { p_lead: 'a', p_account_id: null, p_account_name: '株式会社C', p_create_opportunity: true, p_opportunity_name: '株式会社C-見積', p_owner_id: 'user-me' },
      },
    ])
  })

  it('成功したら、手元のリードを取引開始済みにして作成先の ID を入れる。更新の再読み込みで一覧から消えても、取引開始済みの側に残る', async () => {
    let converted = false
    const mock = setup(() => ({ data: converted ? [] : [lead({ id: 'a' })], error: null }))
    mock.setRpc(() => {
      converted = true
      return { data: RESULT, error: null }
    })
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.leads).toHaveLength(1))
    await act(async () => {
      await result.current.convertLead('a', { accountId: null, accountName: '株式会社C', createOpportunity: true, opportunityName: null, ownerId: null })
    })
    const expected = {
      id: 'a',
      is_converted: true,
      status: '取引開始済み',
      converted_account_id: 'acc-1',
      converted_contact_id: 'con-1',
      converted_opportunity_id: 'opp-1',
    }
    await waitFor(() => expect(result.current.leads).toHaveLength(0))
    expect(result.current.convertedLeads).toEqual([expect.objectContaining(expected)])
  })

  it('取引先・責任者・商談・活動・リードのキャッシュを無効にする', async () => {
    const mock = setup(() => ({ data: [lead({ id: 'a' })], error: null }))
    mock.setRpc(() => ({ data: RESULT, error: null }))
    const qc = newClient()
    const spy = vi.spyOn(qc, 'invalidateQueries')
    const { result } = render(qc)
    await waitFor(() => expect(result.current.leads).toHaveLength(1))
    await act(async () => {
      await result.current.convertLead('a', { accountId: 'acc-9', createOpportunity: false, ownerId: null })
    })
    const keys = spy.mock.calls.map((c) => JSON.stringify((c[0] as { queryKey: unknown }).queryKey))
    for (const key of [
      crmQueryKeys.accounts(SPACE),
      crmQueryKeys.contacts(SPACE),
      crmQueryKeys.opportunities(SPACE),
      crmQueryKeys.activities(SPACE),
      crmQueryKeys.openActivities(SPACE),
      crmQueryKeys.leadsAll(SPACE),
    ]) {
      expect(keys).toContain(JSON.stringify(key))
    }
    // 手元のリードは書き換え済み。リード 5,000 件をすぐ取り直さず、古い印だけ付ける
    const leadCall = spy.mock.calls.find((c) => JSON.stringify((c[0] as { queryKey: unknown }).queryKey) === JSON.stringify(crmQueryKeys.leadsAll(SPACE)))
    expect(leadCall?.[0]).toMatchObject({ refetchType: 'none' })
  })

  it('既存の取引先を選んだとき・商談を作らないときは、その引数で呼ぶ（名前は送らない）', async () => {
    const mock = setup(() => ({ data: [lead({ id: 'a' })], error: null }))
    mock.setRpc(() => ({ data: { ...RESULT, opportunity_id: null, account_created: false }, error: null }))
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.leads).toHaveLength(1))
    await act(async () => {
      await result.current.convertLead('a', { accountId: 'acc-9', createOpportunity: false, ownerId: null })
    })
    expect(mock.rpcCalls[0].args).toEqual({
      p_lead: 'a',
      p_account_id: 'acc-9',
      p_account_name: null,
      p_create_opportunity: false,
      p_opportunity_name: null,
      p_owner_id: null,
    })
    expect(result.current.convertedLeads[0]).toMatchObject({ converted_opportunity_id: null })
  })

  it('失敗したらエラーをそのまま投げ、リードは変えない', async () => {
    const mock = setup(() => ({ data: [lead({ id: 'a' })], error: null }))
    mock.setRpc(() => ({ data: null, error: Object.assign(new Error('forbidden'), { code: '42501' }) }))
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.leads).toHaveLength(1))
    await act(async () => {
      await expect(
        result.current.convertLead('a', { accountId: null, accountName: 'X', createOpportunity: true, ownerId: null })
      ).rejects.toMatchObject({ code: '42501' })
    })
    expect(result.current.leads[0].is_converted).toBe(false)
    expect(result.current.convertedLeads).toEqual([])
  })
})

describe('useCrmLeads — 同じ行への保存の順番', () => {
  it('前の保存の返事を待ってから、まとめて変更を送る（並べて送ると、DB で後から確定した前の保存の値が残る）', async () => {
    const first = deferred()
    let updates = 0
    setup((call) => {
      if (hasOp(call, 'update')) {
        updates += 1
        return updates === 1 ? first.promise : { data: lead({ id: 'a', owner_id: 'C' }), error: null }
      }
      return { data: [lead({ id: 'a', owner_id: 'A' })], error: null }
    })
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.leads.map((r) => r.id)).toContain('a'))

    act(() => {
      result.current.updateLead('a', { owner_id: 'B' }).catch(() => {})
    })
    await waitFor(() => expect(updates).toBe(1))
    let bulk: Promise<void> | undefined
    act(() => {
      bulk = result.current.updateLead('a', { owner_id: 'C' }, { shouldSend: () => true })
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(updates).toBe(1)
    first.resolve({ data: lead({ id: 'a', owner_id: 'B' }), error: null })
    await act(async () => {
      await bulk
    })
    expect(updates).toBe(2)
    await waitFor(() => expect(result.current.leads.find((r) => r.id === 'a')?.owner_id).toBe('C'))
  })
})
