import React from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, waitFor, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { makeSupabaseMock, hasOp, opArgs, type RecordedCall } from './crmSupabaseMock'
import { crmQueryKeys } from '@/lib/crm/queryKeys'
import type { CrmOpportunity, CrmOpportunityStage } from '@/types/database'

const mocks = vi.hoisted(() => ({ client: null as unknown }))

vi.mock('@/lib/supabase/client', () => ({
  createClient: () => mocks.client,
}))

import { useCrmOpportunities, resetOpportunityUpdateQueuesForTest } from '@/lib/hooks/useCrmOpportunities'
import { CrmUpdateSkipped } from '@/lib/crm/bulkUpdate'

beforeEach(() => resetOpportunityUpdateQueuesForTest())

const SPACE = 'space-1'
const ORG = 'org-1'

function stage(over: Partial<CrmOpportunityStage> & { api_name: string; sort_order: number }): CrmOpportunityStage {
  return {
    id: `st-${over.api_name}`,
    space_id: SPACE,
    org_id: ORG,
    created_by: null,
    updated_by: null,
    created_at: '2026-01-01T00:00:00+09:00',
    updated_at: '2026-01-01T00:00:00+09:00',
    label: over.api_name,
    is_active: true,
    is_closed: false,
    is_won: false,
    is_post_win: false,
    is_default: false,
    default_probability: 20,
    forecast_category: 'Pipeline',
    ...over,
  }
}

const STAGES: CrmOpportunityStage[] = [
  stage({ api_name: '対応待ち', sort_order: 10, default_probability: 20 }),
  stage({ api_name: '見積提出', sort_order: 40, is_default: true, default_probability: 50 }),
  stage({ api_name: '受注', sort_order: 100, is_closed: true, is_won: true, default_probability: 100, forecast_category: 'Closed' }),
  stage({ api_name: '失注', sort_order: 90, is_closed: true, default_probability: 0, forecast_category: 'Omitted' }),
]

function opp(over: Partial<CrmOpportunity> & { id: string }): CrmOpportunity {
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
    name: '商談',
    stage_name: '見積提出',
    amount: null,
    close_date: '2026-12-31',
    probability: 50,
    forecast_category: 'Pipeline',
    is_closed: false,
    is_won: false,
    type: null,
    lead_source: null,
    next_step: null,
    description: '',
    owner_id: null,
    ...over,
  }
}

function makeRows(n: number, from = 0): CrmOpportunity[] {
  return Array.from({ length: n }, (_, i) => opp({ id: `opp-${from + i}`, name: `商談${from + i}` }))
}

function newClient(withStages = true) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  if (withStages) qc.setQueryData(crmQueryKeys.opportunityStages(SPACE), STAGES)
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

const render = (qc: QueryClient, spaceId = SPACE) =>
  renderHook(() => useCrmOpportunities({ spaceId, orgId: ORG, meId: 'user-me' }), { wrapper: wrap(qc) })

describe('useCrmOpportunities — 読み込み', () => {
  it('1000 件ずつ range で読み、全件をつなげる（updated_at の新しい順）', async () => {
    const pages = [makeRows(1000, 0), makeRows(1000, 1000), makeRows(10, 2000)]
    const mock = setup((call) => {
      const range = opArgs(call, 'range') as [number, number]
      return { data: pages[range[0] / 1000], error: null }
    })
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.opportunities).toHaveLength(2010))
    expect(mock.calls).toHaveLength(3)
    expect(mock.calls[0].table).toBe('crm_opportunities')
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
    await waitFor(() => expect(result.current.opportunities).toHaveLength(10000))
    expect(mock.calls).toHaveLength(10)
    expect(result.current.truncated).toBe(true)
  })

  it('ページの境目で 1 件重なって、重複を除くと 9,999 件になっても、10,000 件読んだので truncated を立てる', async () => {
    setup((call) => {
      const range = opArgs(call, 'range') as [number, number]
      // 2 ページ目からは 1 件前から返す（取得中に先頭側へ 1 件増えた）
      const start = range[0] === 0 ? 0 : range[0] - 1
      return { data: makeRows(1000, start), error: null }
    })
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.opportunities).toHaveLength(9999))
    expect(result.current.truncated).toBe(true)
  })

  it('キャッシュがあれば、読み込み中の表示にせず、すぐ返す', () => {
    setup(() => new Promise(() => {}))
    const qc = newClient()
    qc.setQueryData(crmQueryKeys.opportunities(SPACE), [opp({ id: 'cached' })])
    const { result } = render(qc)
    expect(result.current.isPending).toBe(false)
    expect(result.current.opportunities.map((c) => c.id)).toEqual(['cached'])
  })

  it('キャッシュが無い最初の 1 回だけ isPending になる', () => {
    setup(() => new Promise(() => {}))
    const { result } = render(newClient())
    expect(result.current.isPending).toBe(true)
    expect(result.current.opportunities).toEqual([])
  })

  it('space が無いとき・enabled が false のときは取りに行かない', () => {
    const mock = setup(() => ({ data: [], error: null }))
    render(newClient(), '')
    renderHook(() => useCrmOpportunities({ spaceId: SPACE, orgId: ORG, enabled: false }), { wrapper: wrap(newClient()) })
    expect(mock.calls).toHaveLength(0)
  })

  it('読み込み中に毎回新しい空配列を返さない（参照が変わらない）', () => {
    setup(() => new Promise(() => {}))
    const { result, rerender } = render(newClient())
    const first = result.current.opportunities
    rerender()
    expect(result.current.opportunities).toBe(first)
  })
})

describe('useCrmOpportunities — 作る（楽観的）', () => {
  it('通信の前に先頭へ出る。フェーズは既定、確度・予想区分はフェーズの既定、完了予定日は 30 日後で作る', async () => {
    let release: (v: Result) => void = () => {}
    const mock = setup((call) => {
      if (hasOp(call, 'insert')) return new Promise((resolve) => { release = resolve })
      return { data: [opp({ id: 'old', name: '既存' })], error: null }
    })
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.opportunities).toHaveLength(1))

    let promise: Promise<CrmOpportunity> | undefined
    act(() => {
      promise = result.current.createOpportunity({ name: '新規の商談', account_id: 'acc-1', owner_id: 'user-me' })
    })
    await waitFor(() => expect(result.current.opportunities.map((c) => c.name)).toEqual(['新規の商談', '既存']))
    const created = result.current.opportunities[0]
    expect(created).toMatchObject({
      account_id: 'acc-1',
      owner_id: 'user-me',
      created_by: 'user-me',
      stage_name: '見積提出',
      probability: 50,
      forecast_category: 'Pipeline',
      is_closed: false,
      is_won: false,
    })
    expect(created.close_date).toMatch(/^\d{4}-\d{2}-\d{2}$/)

    await waitFor(() => expect(mock.calls.some((c) => hasOp(c, 'insert'))).toBe(true))
    const payload = opArgs(mock.calls.find((c) => hasOp(c, 'insert'))!, 'insert')![0] as Record<string, unknown>
    expect(payload).toMatchObject({ id: created.id, space_id: SPACE, org_id: ORG, name: '新規の商談', close_date: created.close_date })
    // フェーズは選ばれなかったので送らない（既定は DB が入れる）。書けない列も送らない（is_closed / is_won は DB のトリガーが作る）
    for (const key of ['stage_name', 'is_closed', 'is_won', 'created_by', 'updated_at', 'probability', 'forecast_category']) expect(payload).not.toHaveProperty(key)

    release({ data: { ...created, updated_at: '2030-01-01T00:00:00+09:00' }, error: null })
    await act(async () => { await promise })
    await waitFor(() => expect(result.current.opportunities[0]).toMatchObject({ id: created.id, updated_at: '2030-01-01T00:00:00+09:00' }))
  })

  it('フェーズを選んで作ると、そのフェーズの属性（受注なら完了・受注）で手元の行を作る', async () => {
    // 返事は DB のトリガーが決めた値（受注なら完了・受注）
    setup((call) => (hasOp(call, 'insert') ? { data: opp({ id: 'x', stage_name: '受注', is_closed: true, is_won: true, probability: 100, forecast_category: 'Closed' }), error: null } : { data: [], error: null }))
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.isPending).toBe(false))
    act(() => { void result.current.createOpportunity({ name: '済み', stage_name: '受注' }).catch(() => {}) })
    await waitFor(() => expect(result.current.opportunities[0]).toMatchObject({ stage_name: '受注', is_closed: true, is_won: true, probability: 100, forecast_category: 'Closed' }))
  })

  it('空白だけの項目は null にして送り、名前は前後の空白を取る', async () => {
    const mock = setup((call) => (hasOp(call, 'insert') ? { data: opp({ id: 'x' }), error: null } : { data: [], error: null }))
    const { result } = render(newClient())
    await waitFor(() => expect(mock.calls).toHaveLength(1))
    await act(async () => { await result.current.createOpportunity({ name: ' 商談 ', next_step: '  ', type: ' 新規 ' }) })
    const payload = opArgs(mock.calls.find((c) => hasOp(c, 'insert'))!, 'insert')![0] as Record<string, unknown>
    expect(payload.name).toBe('商談')
    expect(payload.next_step).toBeNull()
    expect(payload.type).toBe('新規')
  })

  it('失敗したら一覧から取り除き、エラーを投げる', async () => {
    setup((call) => (hasOp(call, 'insert') ? { data: null, error: new Error('rls') } : { data: [opp({ id: 'old' })], error: null }))
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.opportunities).toHaveLength(1))
    await act(async () => {
      await expect(result.current.createOpportunity({ name: 'だめ' })).rejects.toThrow('rls')
    })
    expect(result.current.opportunities.map((c) => c.id)).toEqual(['old'])
  })

  it('商談名が空なら通信せず断る', async () => {
    const mock = setup(() => ({ data: [], error: null }))
    const { result } = render(newClient())
    await waitFor(() => expect(mock.calls).toHaveLength(1))
    await act(async () => {
      await expect(result.current.createOpportunity({ name: '   ' })).rejects.toThrow()
    })
    expect(mock.calls.some((c) => hasOp(c, 'insert'))).toBe(false)
  })

  it('フェーズを選んだときは、そのフェーズを送る', async () => {
    const mock = setup((call) => (hasOp(call, 'insert') ? { data: opp({ id: 'x', stage_name: '受注' }), error: null } : { data: [], error: null }))
    const { result } = render(newClient())
    await waitFor(() => expect(mock.calls).toHaveLength(1))
    await act(async () => { await result.current.createOpportunity({ name: '商談', stage_name: '受注' }) })
    const payload = opArgs(mock.calls.find((c) => hasOp(c, 'insert'))!, 'insert')![0] as Record<string, unknown>
    expect(payload.stage_name).toBe('受注')
  })

  it('手元の既定のフェーズが古くても、古い既定は送らず、返ってきた行（DB が決めた既定）を画面に出す', async () => {
    // 手元は「見積提出」が既定。別の人が既定を「対応待ち」に変えたあと
    const mock = setup((call) =>
      hasOp(call, 'insert')
        ? { data: opp({ id: 'x', stage_name: '対応待ち', probability: 20, forecast_category: 'Pipeline' }), error: null }
        : { data: [], error: null }
    )
    const { result } = render(newClient())
    await waitFor(() => expect(mock.calls).toHaveLength(1))
    let created: CrmOpportunity | undefined
    await act(async () => { created = await result.current.createOpportunity({ name: '商談' }) })
    const payload = opArgs(mock.calls.find((c) => hasOp(c, 'insert'))!, 'insert')![0] as Record<string, unknown>
    expect(payload).not.toHaveProperty('stage_name')
    const id = payload.id as string
    await waitFor(() => expect(result.current.opportunities.find((o) => o.id === id)).toMatchObject({ stage_name: '対応待ち', probability: 20, forecast_category: 'Pipeline' }))
    expect(created).toMatchObject({ stage_name: '対応待ち', probability: 20 })
  })

  it('フェーズを読めていなくても、通信して作る（既定は DB が入れる）', async () => {
    const mock = setup((call) =>
      hasOp(call, 'insert')
        ? { data: opp({ id: 'x', stage_name: '見積提出', probability: 50 }), error: null }
        : { data: [], error: null }
    )
    const { result } = render(newClient(false))
    await waitFor(() => expect(mock.calls).toHaveLength(1))
    await act(async () => { await result.current.createOpportunity({ name: '商談' }) })
    const insert = mock.calls.find((c) => hasOp(c, 'insert'))!
    expect(opArgs(insert, 'insert')![0]).not.toHaveProperty('stage_name')
    const id = (opArgs(insert, 'insert')![0] as { id: string }).id
    await waitFor(() => expect(result.current.opportunities.find((o) => o.id === id)).toMatchObject({ stage_name: '見積提出', probability: 50 }))
  })

  it('作った返事の確度・予想区分（DB が決めた値）を画面に出す。通信中に直した確度は上書きしない', async () => {
    const d = deferred()
    const mock = setup((call) => (hasOp(call, 'insert') ? d.promise : { data: [], error: null }))
    const { result } = render(newClient())
    await waitFor(() => expect(mock.calls).toHaveLength(1))
    let promise: Promise<CrmOpportunity> | undefined
    act(() => { promise = result.current.createOpportunity({ name: '商談' }) })
    await waitFor(() => expect(result.current.opportunities).toHaveLength(1))
    const created = result.current.opportunities[0]
    // 手元の見込み（50）と DB の値（35 / Commit）がずれている。返事の前に、確度だけ自分で直す
    act(() => { void result.current.updateOpportunity(created.id, { probability: 80 }).catch(() => {}) })
    await waitFor(() => expect(result.current.opportunities[0].probability).toBe(80))
    d.resolve({ data: { ...created, probability: 35, forecast_category: 'Commit', updated_at: '2030-01-01T00:00:00+09:00' }, error: null })
    await act(async () => { await promise })
    // 直した確度は残り、直していない予想区分は DB の値になる
    await waitFor(() => expect(result.current.opportunities[0]).toMatchObject({ probability: 80, forecast_category: 'Commit' }))
  })

  it('作った返事の確度（DB が決めた値）を、直していなければ画面に出す', async () => {
    setup((call) =>
      hasOp(call, 'insert')
        ? { data: opp({ id: 'x', probability: 35, forecast_category: 'Commit' }), error: null }
        : { data: [], error: null }
    )
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.isPending).toBe(false))
    await act(async () => { await result.current.createOpportunity({ name: '商談' }) })
    await waitFor(() => expect(result.current.opportunities[0]).toMatchObject({ probability: 35, forecast_category: 'Commit' }))
  })
})

describe('useCrmOpportunities — 直す・消す（楽観的）', () => {
  it('直した値が通信の前に出る。失敗したら、その項目だけ元に戻る', async () => {
    const d = deferred()
    setup((call) => {
      if (hasOp(call, 'update')) return d.promise
      return { data: [opp({ id: 'a', next_step: '連絡', amount: 100 }), opp({ id: 'b' })], error: null }
    })
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.opportunities).toHaveLength(2))

    let promise: Promise<void> | undefined
    act(() => {
      promise = result.current.updateOpportunity('a', { next_step: '見積を送る' })
      promise.catch(() => {})
    })
    await waitFor(() => expect(result.current.opportunities.find((x) => x.id === 'a')?.next_step).toBe('見積を送る'))
    expect(result.current.opportunities[0].id).toBe('a')

    d.resolve({ data: null, error: new Error('boom') })
    await act(async () => { await expect(promise).rejects.toThrow('boom') })
    await waitFor(() => expect(result.current.opportunities.find((x) => x.id === 'a')?.next_step).toBe('連絡'))
    expect(result.current.opportunities.find((x) => x.id === 'a')?.amount).toBe(100)
  })

  it('フェーズを変えると、完了・受注・確度・予想区分も手元ですぐ変わる。失敗したらまとめて戻る', async () => {
    const d = deferred()
    setup((call) => {
      if (hasOp(call, 'update')) return d.promise
      return { data: [opp({ id: 'a', stage_name: '見積提出', probability: 50 })], error: null }
    })
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.opportunities).toHaveLength(1))
    let promise: Promise<void> | undefined
    act(() => {
      promise = result.current.updateOpportunity('a', { stage_name: '受注' })
      promise.catch(() => {})
    })
    await waitFor(() =>
      expect(result.current.opportunities[0]).toMatchObject({ stage_name: '受注', is_closed: true, is_won: true, probability: 100, forecast_category: 'Closed' })
    )
    d.resolve({ data: null, error: new Error('boom') })
    await act(async () => { await expect(promise).rejects.toThrow('boom') })
    await waitFor(() =>
      expect(result.current.opportunities[0]).toMatchObject({ stage_name: '見積提出', is_closed: false, is_won: false, probability: 50, forecast_category: 'Pipeline' })
    )
  })

  it('フェーズと確度を一緒に直すときは、確度は直した値のまま（フェーズの既定で上書きしない）', async () => {
    setup((call) => (hasOp(call, 'update') ? new Promise(() => {}) : { data: [opp({ id: 'a' })], error: null }))
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.opportunities).toHaveLength(1))
    act(() => { void result.current.updateOpportunity('a', { stage_name: '対応待ち', probability: 35 }).catch(() => {}) })
    await waitFor(() => expect(result.current.opportunities[0]).toMatchObject({ stage_name: '対応待ち', probability: 35 }))
  })

  it('同じフェーズを選び直しても確度は変えない', async () => {
    setup((call) => (hasOp(call, 'update') ? new Promise(() => {}) : { data: [opp({ id: 'a', probability: 65 })], error: null }))
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.opportunities).toHaveLength(1))
    act(() => { void result.current.updateOpportunity('a', { stage_name: '見積提出' }).catch(() => {}) })
    await waitFor(() => expect(result.current.opportunities[0].stage_name).toBe('見積提出'))
    expect(result.current.opportunities[0].probability).toBe(65)
  })

  it('送るのは直した項目だけ（is_closed / is_won は送らない）', async () => {
    const mock = setup((call) => (hasOp(call, 'update') ? { data: opp({ id: 'a' }), error: null } : { data: [opp({ id: 'a' })], error: null }))
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.opportunities).toHaveLength(1))
    await act(async () => { await result.current.updateOpportunity('a', { stage_name: '受注' }) })
    const payload = opArgs(mock.calls.find((c) => hasOp(c, 'update'))!, 'update')![0] as Record<string, unknown>
    expect(payload).toEqual({ stage_name: '受注' })
  })

  it('フェーズを変えた返事の確度・予想区分（DB が決めた値）を画面に出す', async () => {
    // 手元のフェーズの既定（受注=100）は古く、DB は 90 を決めた
    setup((call) =>
      hasOp(call, 'update')
        ? { data: opp({ id: 'a', stage_name: '受注', is_closed: true, is_won: true, probability: 90, forecast_category: 'Closed' }), error: null }
        : { data: [opp({ id: 'a' })], error: null }
    )
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.opportunities).toHaveLength(1))
    await act(async () => { await result.current.updateOpportunity('a', { stage_name: '受注' }) })
    await waitFor(() =>
      expect(result.current.opportunities[0]).toMatchObject({ stage_name: '受注', probability: 90, forecast_category: 'Closed', is_closed: true, is_won: true })
    )
  })

  it('フェーズを変えた返事が遅れて届いても、通信中に直した確度は上書きしない', async () => {
    const d = deferred()
    setup((call) => (hasOp(call, 'update') && (opArgs(call, 'update')![0] as Record<string, unknown>).stage_name ? d.promise : hasOp(call, 'update') ? new Promise(() => {}) : { data: [opp({ id: 'a' })], error: null }))
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.opportunities).toHaveLength(1))
    let p1: Promise<void> | undefined
    act(() => { p1 = result.current.updateOpportunity('a', { stage_name: '受注' }) })
    await waitFor(() => expect(result.current.opportunities[0].stage_name).toBe('受注'))
    act(() => { void result.current.updateOpportunity('a', { probability: 75 }).catch(() => {}) })
    await waitFor(() => expect(result.current.opportunities[0].probability).toBe(75))
    d.resolve({ data: opp({ id: 'a', stage_name: '受注', is_closed: true, is_won: true, probability: 90, forecast_category: 'Closed' }), error: null })
    await act(async () => { await p1 })
    await waitFor(() => expect(result.current.opportunities[0]).toMatchObject({ probability: 75, forecast_category: 'Closed' }))
  })

  it('同じ商談の更新は操作順に送る（フェーズ変更の保存中に直した確度を、DB でフェーズの既定へ戻させない）', async () => {
    const resolvers: Array<(v: Result) => void> = []
    const mock = setup((call) => {
      if (hasOp(call, 'update')) return new Promise((resolve) => { resolvers.push(resolve) })
      return { data: [opp({ id: 'a' })], error: null }
    })
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.opportunities).toHaveLength(1))
    let p1: Promise<void> | undefined
    let p2: Promise<void> | undefined
    act(() => { p1 = result.current.updateOpportunity('a', { stage_name: '受注' }) })
    await waitFor(() => expect(resolvers).toHaveLength(1))
    act(() => { p2 = result.current.updateOpportunity('a', { probability: 75 }) })
    await waitFor(() => expect(result.current.opportunities[0].probability).toBe(75))
    // フェーズ変更の返事が来るまで、確度の更新は送らない
    await new Promise((r) => setTimeout(r, 20))
    expect(resolvers).toHaveLength(1)
    resolvers[0]({ data: opp({ id: 'a', stage_name: '受注', is_closed: true, is_won: true, probability: 90, forecast_category: 'Closed' }), error: null })
    await act(async () => { await p1 })
    await waitFor(() => expect(resolvers).toHaveLength(2))
    const updates = mock.calls.filter((c) => hasOp(c, 'update')).map((c) => opArgs(c, 'update')![0])
    expect(updates).toEqual([{ stage_name: '受注' }, { probability: 75 }])
    resolvers[1]({ data: opp({ id: 'a', stage_name: '受注', is_closed: true, is_won: true, probability: 75, forecast_category: 'Closed' }), error: null })
    await act(async () => { await p2 })
    expect(result.current.opportunities[0]).toMatchObject({ stage_name: '受注', probability: 75 })
  })

  it('送り終えていない更新があるあいだは、再読み込み・タブを閉じる前に確認を出す', async () => {
    const resolvers: Array<(v: Result) => void> = []
    setup((call) => {
      if (hasOp(call, 'update')) return new Promise((resolve) => { resolvers.push(resolve) })
      return { data: [opp({ id: 'a' })], error: null }
    })
    const fire = () => {
      const ev = new Event('beforeunload', { cancelable: true })
      window.dispatchEvent(ev)
      return ev.defaultPrevented
    }
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.opportunities).toHaveLength(1))
    expect(fire()).toBe(false)
    let p1: Promise<void> | undefined
    let p2: Promise<void> | undefined
    act(() => { p1 = result.current.updateOpportunity('a', { stage_name: '受注' }) })
    await waitFor(() => expect(resolvers).toHaveLength(1))
    act(() => { p2 = result.current.updateOpportunity('a', { probability: 75 }) })
    expect(fire()).toBe(true)
    resolvers[0]({ data: opp({ id: 'a', stage_name: '受注', probability: 90 }), error: null })
    await act(async () => { await p1 })
    await waitFor(() => expect(resolvers).toHaveLength(2))
    // 先の更新が終わっても、後の更新が通信中のあいだは確認を出したまま
    expect(fire()).toBe(true)
    resolvers[1]({ data: opp({ id: 'a', stage_name: '受注', probability: 75 }), error: null })
    await act(async () => { await p2 })
    await waitFor(() => expect(fire()).toBe(false))
  })

  it('前の更新が失敗しても、続く同じ商談の更新は送る', async () => {
    const resolvers: Array<(v: Result) => void> = []
    setup((call) => {
      if (hasOp(call, 'update')) return new Promise((resolve) => { resolvers.push(resolve) })
      return { data: [opp({ id: 'a' })], error: null }
    })
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.opportunities).toHaveLength(1))
    let p1: Promise<void> | undefined
    let p2: Promise<void> | undefined
    act(() => {
      p1 = result.current.updateOpportunity('a', { next_step: 'x' })
      p1.catch(() => {})
    })
    await waitFor(() => expect(resolvers).toHaveLength(1))
    act(() => { p2 = result.current.updateOpportunity('a', { probability: 75 }) })
    resolvers[0]({ data: null, error: new Error('forbidden') })
    await act(async () => { await expect(p1).rejects.toThrow('forbidden') })
    await waitFor(() => expect(resolvers).toHaveLength(2))
    resolvers[1]({ data: opp({ id: 'a', probability: 75 }), error: null })
    await act(async () => { await p2 })
    expect(result.current.opportunities[0].probability).toBe(75)
  })

  it('フェーズをもう一度変えていたら、前の更新の返事の完了・受注・確度は取り込まない', async () => {
    const d1 = deferred()
    const d2 = deferred()
    setup((call) => {
      if (hasOp(call, 'update')) return (opArgs(call, 'update')![0] as Record<string, unknown>).stage_name === '受注' ? d1.promise : d2.promise
      return { data: [opp({ id: 'a' })], error: null }
    })
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.opportunities).toHaveLength(1))
    let p1: Promise<void> | undefined
    let p2: Promise<void> | undefined
    act(() => { p1 = result.current.updateOpportunity('a', { stage_name: '受注' }) })
    await waitFor(() => expect(result.current.opportunities[0].stage_name).toBe('受注'))
    act(() => { p2 = result.current.updateOpportunity('a', { stage_name: '対応待ち' }) })
    await waitFor(() => expect(result.current.opportunities[0].stage_name).toBe('対応待ち'))
    d1.resolve({ data: opp({ id: 'a', stage_name: '受注', is_closed: true, is_won: true, probability: 100, forecast_category: 'Closed' }), error: null })
    await act(async () => { await p1 })
    expect(result.current.opportunities[0]).toMatchObject({ stage_name: '対応待ち', is_closed: false, is_won: false, probability: 20, forecast_category: 'Pipeline' })
    d2.resolve({ data: opp({ id: 'a', stage_name: '対応待ち', probability: 20 }), error: null })
    await act(async () => { await p2 })
  })

  it('商談名を空にする更新は通信せず断る', async () => {
    const mock = setup(() => ({ data: [opp({ id: 'a' })], error: null }))
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.opportunities).toHaveLength(1))
    await act(async () => { await expect(result.current.updateOpportunity('a', { name: '  ' })).rejects.toThrow() })
    expect(mock.calls.some((c) => hasOp(c, 'update'))).toBe(false)
  })

  it('成功したら、DB が決める値（更新時刻・完了・受注）だけ取り込み、通信中に直した別の項目は消さない', async () => {
    const resolvers: Array<(v: Result) => void> = []
    setup((call) => {
      if (hasOp(call, 'update')) return new Promise((resolve) => { resolvers.push(resolve) })
      return { data: [opp({ id: 'a' })], error: null }
    })
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.opportunities).toHaveLength(1))

    let p1: Promise<void> | undefined
    let p2: Promise<void> | undefined
    act(() => {
      p1 = result.current.updateOpportunity('a', { stage_name: '受注' })
      p2 = result.current.updateOpportunity('a', { next_step: '請求' })
    })
    // 同じ商談の更新は操作順に 1 件ずつ送る。1 件目の返事が来るまで 2 件目は送らない
    await waitFor(() => expect(resolvers).toHaveLength(1))
    resolvers[0]({ data: opp({ id: 'a', stage_name: '受注', is_closed: true, is_won: true, next_step: null, updated_at: '2031-01-01T00:00:00+09:00' }), error: null })
    await act(async () => { await p1 })
    await waitFor(() => expect(resolvers).toHaveLength(2))
    await waitFor(() => expect(result.current.opportunities[0].updated_at).toBe('2031-01-01T00:00:00+09:00'))
    expect(result.current.opportunities[0]).toMatchObject({ next_step: '請求', is_closed: true, is_won: true })
    resolvers[1]({ data: opp({ id: 'a', next_step: '請求' }), error: null })
    await act(async () => { await p2 })
  })

  it('消すと通信の前に一覧から消える。失敗したら元の位置に戻る', async () => {
    const d = deferred()
    setup((call) => {
      if (hasOp(call, 'delete')) return d.promise
      return { data: [opp({ id: 'a' }), opp({ id: 'b' }), opp({ id: 'c' })], error: null }
    })
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.opportunities).toHaveLength(3))
    let p: Promise<void> | undefined
    act(() => {
      p = result.current.deleteOpportunity('b')
      p.catch(() => {})
    })
    await waitFor(() => expect(result.current.opportunities.map((c) => c.id)).toEqual(['a', 'c']))
    d.resolve({ data: null, error: new Error('forbidden') })
    await act(async () => { await expect(p).rejects.toThrow('forbidden') })
    await waitFor(() => expect(result.current.opportunities.map((c) => c.id)).toEqual(['a', 'b', 'c']))
  })
})

describe('useCrmOpportunities — 取得中に書いたとき、遅れて届いた取得結果で戻さない', () => {
  it('取得中に削除しても、遅れて届いた取得結果で行が戻らない', async () => {
    const list = deferred()
    const mock = setup((call) => (hasOp(call, 'delete') ? { data: null, error: null } : list.promise))
    const qc = newClient()
    qc.setQueryData(crmQueryKeys.opportunities(SPACE), [opp({ id: 'a' }), opp({ id: 'b' })])
    void qc.invalidateQueries({ queryKey: crmQueryKeys.opportunities(SPACE), refetchType: 'none' })
    const { result } = render(qc)
    await waitFor(() => expect(mock.calls).toHaveLength(1))
    await act(async () => { await result.current.deleteOpportunity('b') })
    await waitFor(() => expect(result.current.opportunities.map((c) => c.id)).toEqual(['a']))
    await act(async () => { list.resolve({ data: [opp({ id: 'a' }), opp({ id: 'b' })], error: null }) })
    await new Promise((r) => setTimeout(r, 50))
    expect(result.current.opportunities.map((c) => c.id)).toEqual(['a'])
  })

  it('成功後は「古い」印だけ付け、全件の取り直しは走らせない', async () => {
    const mock = setup((call) => (hasOp(call, 'delete') ? { data: null, error: null } : { data: [opp({ id: 'a' }), opp({ id: 'b' })], error: null }))
    const qc = newClient()
    const { result } = render(qc)
    await waitFor(() => expect(result.current.opportunities).toHaveLength(2))
    const before = mock.calls.length
    await act(async () => { await result.current.deleteOpportunity('b') })
    expect(mock.calls.length).toBe(before + 1)
    expect(qc.getQueryState(crmQueryKeys.opportunities(SPACE))?.isInvalidated).toBe(true)
  })

  it('最初の読み込み中に作ったときは、書いたあとに取り直す（一覧が作った行だけのまま残らない）', async () => {
    let listCalls = 0
    const first = deferred()
    const mock = setup((call) => {
      if (hasOp(call, 'insert')) return { data: opp({ id: 'new' }), error: null }
      listCalls += 1
      if (listCalls === 1) return first.promise
      return { data: [opp({ id: 'new' }), opp({ id: 'a' }), opp({ id: 'b' })], error: null }
    })
    const { result } = render(newClient())
    await waitFor(() => expect(mock.calls).toHaveLength(1))
    await act(async () => { await result.current.createOpportunity({ name: '新規' }) })
    await waitFor(() => expect(result.current.opportunities.map((c) => c.id)).toEqual(['new', 'a', 'b']))
    expect(listCalls).toBe(2)
  })
})

describe('useCrmOpportunities — まとめて変更から呼ぶとき（requireRow）', () => {
  it('手元の一覧に無い行は、何も書かずに終わらせず、失敗にする（まとめて変更で成功と数えないように）', async () => {
    const mock = setup(() => ({ data: [], error: null }))
    const qc = newClient()
    const { result } = render(qc)
    await waitFor(() => expect(mock.calls.length).toBeGreaterThan(0))
    await expect(result.current.updateOpportunity('missing', { owner_id: 'u2' }, { requireRow: true })).rejects.toThrow('一覧に無い行は変えられません')
    expect(mock.calls.some((c) => hasOp(c, 'update'))).toBe(false)
  })
})

describe('useCrmOpportunities — まとめて変更から呼ぶとき（shouldSend）', () => {
  it('前の保存の返事を待つ間に shouldSend が false になったら、送らずに CrmUpdateSkipped で断り、表示も変えない', async () => {
    const first = deferred()
    let updates = 0
    setup((call) => {
      if (hasOp(call, 'update')) {
        updates += 1
        return first.promise
      }
      return { data: [opp({ id: 'p', owner_id: 'A' })], error: null }
    })
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.opportunities).toHaveLength(1))

    let send = true
    let inspector: Promise<void> | undefined
    let bulk: Promise<void> | undefined
    act(() => {
      inspector = result.current.updateOpportunity('p', { name: '個別の保存' })
      inspector.catch(() => {})
    })
    await waitFor(() => expect(updates).toBe(1))
    act(() => {
      bulk = result.current.updateOpportunity('p', { owner_id: 'C' }, { shouldSend: () => send })
      bulk.catch(() => {})
    })
    // 待っている間は、まだ手元へ入れない（入れると、この変更で絞り込みから外れた行を「外された」と見分けられない）
    expect(result.current.opportunities[0].owner_id).toBe('A')
    send = false
    first.resolve({ data: opp({ id: 'p', owner_id: 'A', name: '個別の保存' }), error: null })
    await act(async () => {
      await expect(bulk).rejects.toBeInstanceOf(CrmUpdateSkipped)
    })
    expect(updates).toBe(1)
    expect(result.current.opportunities[0].owner_id).toBe('A')
  })

  it('前の保存が失敗したら、待っていたまとめて変更は送らない（前の保存の値を見て選んだ行のため）', async () => {
    const first = deferred()
    let updates = 0
    setup((call) => {
      if (hasOp(call, 'update')) {
        updates += 1
        return first.promise
      }
      return { data: [opp({ id: 'p', owner_id: 'A' })], error: null }
    })
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.opportunities).toHaveLength(1))

    let bulk: Promise<void> | undefined
    act(() => {
      result.current.updateOpportunity('p', { name: '検索に合う名前' }).catch(() => {})
    })
    await waitFor(() => expect(updates).toBe(1))
    act(() => {
      bulk = result.current.updateOpportunity('p', { owner_id: 'C' }, { shouldSend: () => true })
      bulk.catch(() => {})
    })
    // まとめて変更が待ち列に並ぶまで待ってから、前の保存を失敗させる
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
    first.resolve({ data: null, error: new Error('boom') })
    await act(async () => {
      await expect(bulk).rejects.toBeInstanceOf(CrmUpdateSkipped)
    })
    expect(updates).toBe(1)
    expect(result.current.opportunities[0].owner_id).toBe('A')
  })

  it('待ち列から出て送る直前に shouldSend を確かめ、そのときはまだ自分の変更を手元へ入れていない。通れば入れて送る', async () => {
    const first = deferred()
    let updates = 0
    setup((call) => {
      if (hasOp(call, 'update')) {
        updates += 1
        return updates === 1 ? first.promise : { data: opp({ id: 'p', owner_id: 'C', name: '個別の保存' }), error: null }
      }
      return { data: [opp({ id: 'p', owner_id: 'A' })], error: null }
    })
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.opportunities).toHaveLength(1))

    const ownerSeen: Array<string | null> = []
    let bulk: Promise<void> | undefined
    act(() => {
      result.current.updateOpportunity('p', { name: '個別の保存' }).catch(() => {})
    })
    await waitFor(() => expect(updates).toBe(1))
    act(() => {
      bulk = result.current.updateOpportunity(
        'p',
        { owner_id: 'C' },
        {
          shouldSend: () => {
            ownerSeen.push(result.current.opportunities[0].owner_id)
            return true
          },
        }
      )
    })
    first.resolve({ data: opp({ id: 'p', owner_id: 'A', name: '個別の保存' }), error: null })
    await act(async () => {
      await bulk
    })
    expect(updates).toBe(2)
    expect(ownerSeen.length).toBeGreaterThan(0)
    expect(ownerSeen.every((o) => o === 'A')).toBe(true)
    await waitFor(() => expect(result.current.opportunities[0].owner_id).toBe('C'))
  })
})

describe('useCrmOpportunities — 通信中に一覧を読み直したとき', () => {
  it('読み直した古いフェーズで楽観更新が上書きされても、成功したら返事の値（フェーズと DB が決めた値）に直す', async () => {
    const first = deferred()
    setup((call) => {
      if (hasOp(call, 'update')) return first.promise
      return { data: [opp({ id: 'p' })], error: null }
    })
    const qc = newClient()
    const { result } = render(qc)
    await waitFor(() => expect(result.current.opportunities).toHaveLength(1))

    let p: Promise<void> | undefined
    act(() => {
      p = result.current.updateOpportunity('p', { stage_name: '受注' })
    })
    await waitFor(() => expect(result.current.opportunities[0].stage_name).toBe('受注'))
    // 画面に戻ったときの読み直しが、DB に入る前の古いフェーズを持ってくる
    act(() => {
      qc.setQueryData(crmQueryKeys.opportunities(SPACE), [opp({ id: 'p' })])
    })
    await waitFor(() => expect(result.current.opportunities[0].stage_name).toBe('見積提出'))
    first.resolve({
      data: opp({ id: 'p', stage_name: '受注', is_closed: true, is_won: true, probability: 100, forecast_category: 'Closed' }),
      error: null,
    })
    await act(async () => {
      await p
    })
    await waitFor(() => expect(result.current.opportunities[0].stage_name).toBe('受注'))
    expect(result.current.opportunities[0]).toMatchObject({ is_closed: true, is_won: true, probability: 100, forecast_category: 'Closed' })
  })
})
