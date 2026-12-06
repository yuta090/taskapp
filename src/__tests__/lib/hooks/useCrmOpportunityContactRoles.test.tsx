import React from 'react'
import { describe, it, expect, vi } from 'vitest'
import { renderHook, waitFor, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { makeSupabaseMock, hasOp, opArgs, type RecordedCall } from './crmSupabaseMock'
import { crmQueryKeys } from '@/lib/crm/queryKeys'
import type { CrmOpportunityContactRole } from '@/types/database'

const mocks = vi.hoisted(() => ({ client: null as unknown }))

vi.mock('@/lib/supabase/client', () => ({
  createClient: () => mocks.client,
}))

import { useCrmOpportunityContactRoles } from '@/lib/hooks/useCrmOpportunityContactRoles'

const SPACE = 'space-1'
const ORG = 'org-1'
const OPP = 'opp-1'

function role(over: Partial<CrmOpportunityContactRole> & { id: string }): CrmOpportunityContactRole {
  return {
    space_id: SPACE,
    org_id: ORG,
    sf_id: null,
    custom_fields: {},
    created_by: 'user-me',
    updated_by: null,
    created_at: '2026-01-01T00:00:00+09:00',
    updated_at: '2026-01-01T00:00:00+09:00',
    opportunity_id: OPP,
    contact_id: `con-${over.id}`,
    role: null,
    is_primary: false,
    ...over,
  }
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

const isRead = (call: RecordedCall) => hasOp(call, 'select') && !hasOp(call, 'update') && !hasOp(call, 'insert')

/** 読み込みには rows を返し、書き込みは write の返事（既定は成功）を返す */
function setup(rows: CrmOpportunityContactRole[], write: (call: RecordedCall) => Result | Promise<Result> = () => ({ data: null, error: null })) {
  const mock = makeSupabaseMock((call) => (isRead(call) ? { data: rows, error: null } : write(call)))
  mocks.client = mock.client
  return mock
}

const render = (qc: QueryClient, opportunityId = OPP, enabled = true) =>
  renderHook(() => useCrmOpportunityContactRoles({ spaceId: SPACE, orgId: ORG, opportunityId, meId: 'user-me', enabled }), {
    wrapper: wrap(qc),
  })

const writes = (mock: ReturnType<typeof setup>) => mock.calls.filter((c) => !isRead(c))
const cached = (qc: QueryClient) => qc.getQueryData<CrmOpportunityContactRole[]>(crmQueryKeys.opportunityContactRoles(SPACE, OPP)) ?? []

describe('useCrmOpportunityContactRoles — 読み込み', () => {
  it('商談 1 件ぶんだけを、space と商談の id で絞って読む', async () => {
    const mock = setup([role({ id: 'a' }), role({ id: 'b' })])
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.roles).toHaveLength(2))
    expect(mock.calls).toHaveLength(1)
    expect(mock.calls[0].table).toBe('crm_opportunity_contact_roles')
    const eqs = mock.calls[0].ops.filter((o) => o.op === 'eq').map((o) => o.args)
    expect(eqs).toEqual([['space_id', SPACE], ['opportunity_id', OPP]])
  })

  it('商談が無い・enabled が false の間は取りに行かない', () => {
    const mock = setup([])
    render(newClient(), '')
    render(newClient(), OPP, false)
    expect(mock.calls).toHaveLength(0)
  })

  it('キャッシュがあれば、読み込み中の表示にせず、すぐ返す', () => {
    setup([])
    const qc = newClient()
    qc.setQueryData(crmQueryKeys.opportunityContactRoles(SPACE, OPP), [role({ id: 'cached' })])
    const { result } = render(qc)
    expect(result.current.isPending).toBe(false)
    expect(result.current.roles.map((r) => r.id)).toEqual(['cached'])
  })

  it('読み込み中に毎回新しい空配列を返さない（参照が変わらない）', () => {
    mocks.client = makeSupabaseMock(() => new Promise(() => {})).client
    const { result, rerender } = render(newClient())
    const first = result.current.roles
    rerender()
    expect(result.current.roles).toBe(first)
  })
})

describe('useCrmOpportunityContactRoles — 追加（楽観的）', () => {
  it('通信の前に末尾へ出る。DB の列だけ返事で差し替わる', async () => {
    const d = deferred()
    const mock = setup([role({ id: 'a' })], () => d.promise)
    const qc = newClient()
    const { result } = render(qc)
    await waitFor(() => expect(result.current.roles).toHaveLength(1))

    let p: Promise<unknown> = Promise.resolve()
    act(() => { p = result.current.addRole('con-new', 'Evaluator') })
    await waitFor(() => expect(result.current.roles).toHaveLength(2))
    const added = result.current.roles[1]
    expect(added).toMatchObject({ contact_id: 'con-new', role: 'Evaluator', is_primary: false, opportunity_id: OPP, space_id: SPACE, org_id: ORG, created_by: 'user-me' })

    await act(async () => {
      d.resolve({ data: { ...added, updated_at: '2026-02-02T00:00:00+09:00', created_by: 'srv' }, error: null })
      await p
    })
    await waitFor(() => expect(result.current.roles[1].updated_at).toBe('2026-02-02T00:00:00+09:00'))
    const w = writes(mock)[0]
    expect(w.table).toBe('crm_opportunity_contact_roles')
    expect(opArgs(w, 'insert')?.[0]).toMatchObject({
      id: added.id, space_id: SPACE, org_id: ORG, opportunity_id: OPP, contact_id: 'con-new', role: 'Evaluator', is_primary: false,
    })
  })

  it('役割を渡さなければ未設定（null）で作る', async () => {
    const mock = setup([])
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.isPending).toBe(false))
    await act(async () => { await result.current.addRole('con-x') })
    expect(opArgs(writes(mock)[0], 'insert')?.[0]).toMatchObject({ contact_id: 'con-x', role: null })
  })

  it('失敗したら行を消して、エラーを投げる', async () => {
    setup([role({ id: 'a' })], () => ({ data: null, error: { code: '23503', message: 'fk' } }))
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.roles).toHaveLength(1))
    let thrown: unknown
    await act(async () => { await result.current.addRole('con-new').catch((e) => { thrown = e }) })
    expect(thrown).toBeTruthy()
    await waitFor(() => expect(result.current.roles.map((r) => r.id)).toEqual(['a']))
  })

  it('すでにいる責任者は通信せずに断る', async () => {
    const mock = setup([role({ id: 'a', contact_id: 'con-1' })])
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.roles).toHaveLength(1))
    await act(async () => { await expect(result.current.addRole('con-1')).rejects.toThrow() })
    expect(writes(mock)).toHaveLength(0)
    await waitFor(() => expect(result.current.roles).toHaveLength(1))
  })
})

describe('useCrmOpportunityContactRoles — 役割を直す（楽観的）', () => {
  it('通信の前に手元の役割が変わり、role だけを送る。空にすると null', async () => {
    const d = deferred()
    const mock = setup([role({ id: 'a', role: 'Influencer' })], () => d.promise)
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.roles).toHaveLength(1))
    let p: Promise<void> = Promise.resolve()
    act(() => { p = result.current.setRole('a', 'Evaluator') })
    await waitFor(() => expect(result.current.roles[0].role).toBe('Evaluator'))
    await act(async () => { d.resolve({ data: role({ id: 'a', role: 'Evaluator', updated_at: '2026-03-03T00:00:00+09:00' }), error: null }); await p })
    expect(opArgs(writes(mock)[0], 'update')?.[0]).toEqual({ role: 'Evaluator' })
    expect(opArgs(writes(mock)[0], 'eq')).toEqual(['id', 'a'])
    await waitFor(() => expect(result.current.roles[0].updated_at).toBe('2026-03-03T00:00:00+09:00'))

    await act(async () => { await result.current.setRole('a', '') })
    expect(opArgs(writes(mock)[1], 'update')?.[0]).toEqual({ role: null })
    await waitFor(() => expect(result.current.roles[0].role).toBeNull())
  })

  it('失敗したら前の役割に戻す（ほかの行は触らない）', async () => {
    setup([role({ id: 'a', role: 'Influencer' }), role({ id: 'b', role: 'Other' })], () => ({ data: null, error: { message: 'ng' } }))
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.roles).toHaveLength(2))
    await act(async () => { await result.current.setRole('a', 'Evaluator').catch(() => {}) })
    await waitFor(() => expect(result.current.roles.map((r) => r.role)).toEqual(['Influencer', 'Other']))
  })
})

describe('useCrmOpportunityContactRoles — 主の付け替え（楽観的）', () => {
  const rows = () => [
    role({ id: 'a', is_primary: true }),
    role({ id: 'b' }),
    role({ id: 'c' }),
  ]
  const primaries = (r: { roles: CrmOpportunityContactRole[] }) => r.roles.filter((x) => x.is_primary).map((x) => x.id)

  it('通信の前に、今の主が外れて新しい行が主になる。送る順は「今の主を false → 新しい行を true」', async () => {
    const dA = deferred()
    const dB = deferred()
    const queue = [dA, dB]
    const mock = setup(rows(), () => queue.shift()!.promise)
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.roles).toHaveLength(3))

    let p: Promise<void> = Promise.resolve()
    act(() => { p = result.current.setPrimary('b', true) })
    await waitFor(() => expect(primaries(result.current)).toEqual(['b']))
    // 1 回目の返事が来るまで、2 回目は送らない（先に外さないと部分一意索引にぶつかる）
    expect(writes(mock)).toHaveLength(1)
    expect(opArgs(writes(mock)[0], 'update')?.[0]).toEqual({ is_primary: false })
    expect(opArgs(writes(mock)[0], 'eq')).toEqual(['id', 'a'])

    await act(async () => { dA.resolve({ data: role({ id: 'a' }), error: null }); await Promise.resolve() })
    await waitFor(() => expect(writes(mock)).toHaveLength(2))
    expect(opArgs(writes(mock)[1], 'update')?.[0]).toEqual({ is_primary: true })
    expect(opArgs(writes(mock)[1], 'eq')).toEqual(['id', 'b'])
    await act(async () => { dB.resolve({ data: role({ id: 'b', is_primary: true }), error: null }); await p })
    await waitFor(() => expect(primaries(result.current)).toEqual(['b']))
  })

  it('今の主が無ければ、新しい行を true にする 1 回だけ', async () => {
    const mock = setup([role({ id: 'a' }), role({ id: 'b' })])
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.roles).toHaveLength(2))
    await act(async () => { await result.current.setPrimary('b', true) })
    expect(writes(mock)).toHaveLength(1)
    expect(opArgs(writes(mock)[0], 'update')?.[0]).toEqual({ is_primary: true })
    await waitFor(() => expect(primaries(result.current)).toEqual(['b']))
  })

  it('主の印を外すだけなら 1 回（false）', async () => {
    const mock = setup(rows())
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.roles).toHaveLength(3))
    await act(async () => { await result.current.setPrimary('a', false) })
    expect(writes(mock)).toHaveLength(1)
    expect(opArgs(writes(mock)[0], 'update')?.[0]).toEqual({ is_primary: false })
    await waitFor(() => expect(primaries(result.current)).toEqual([]))
  })

  it('すでに主の行を主にしても通信しない', async () => {
    const mock = setup(rows())
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.roles).toHaveLength(3))
    await act(async () => { await result.current.setPrimary('a', true) })
    expect(writes(mock)).toHaveLength(0)
  })

  it('1 回目（今の主を外す）が失敗したら、全部元に戻す。2 回目は送らない', async () => {
    const mock = setup(rows(), () => ({ data: null, error: { message: 'ng' } }))
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.roles).toHaveLength(3))
    let thrown: unknown
    await act(async () => { await result.current.setPrimary('b', true).catch((e) => { thrown = e }) })
    expect(thrown).toBeTruthy()
    expect(writes(mock)).toHaveLength(1)
    await waitFor(() => expect(primaries(result.current)).toEqual(['a']))
  })

  it('2 回目（新しい行を true）が失敗したら、元の主に戻す（手元も DB も）', async () => {
    let n = 0
    const mock = setup(rows(), () => {
      n += 1
      return n === 2 ? { data: null, error: { message: 'ng' } } : { data: null, error: null }
    })
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.roles).toHaveLength(3))
    let thrown: unknown
    await act(async () => { await result.current.setPrimary('b', true).catch((e) => { thrown = e }) })
    expect(thrown).toBeTruthy()
    await waitFor(() => expect(primaries(result.current)).toEqual(['a']))
    // DB 側の主も戻すため、3 回目に「元の主を true」を送る
    expect(writes(mock)).toHaveLength(3)
    expect(opArgs(writes(mock)[2], 'update')?.[0]).toEqual({ is_primary: true })
    expect(opArgs(writes(mock)[2], 'eq')).toEqual(['id', 'a'])
  })

  it('主を外すだけの更新が失敗したら、主の印を戻す', async () => {
    setup(rows(), () => ({ data: null, error: { message: 'ng' } }))
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.roles).toHaveLength(3))
    await act(async () => { await result.current.setPrimary('a', false).catch(() => {}) })
    await waitFor(() => expect(primaries(result.current)).toEqual(['a']))
  })
})

describe('useCrmOpportunityContactRoles — 外す（楽観的）', () => {
  it('通信の前に消える。delete を id で送る', async () => {
    const d = deferred()
    const mock = setup([role({ id: 'a' }), role({ id: 'b' })], () => d.promise)
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.roles).toHaveLength(2))
    let p: Promise<void> = Promise.resolve()
    act(() => { p = result.current.removeRole('a') })
    await waitFor(() => expect(result.current.roles.map((r) => r.id)).toEqual(['b']))
    await act(async () => { d.resolve({ data: null, error: null }); await p })
    const w = writes(mock)[0]
    expect(hasOp(w, 'delete')).toBe(true)
    expect(opArgs(w, 'eq')).toEqual(['id', 'a'])
    await waitFor(() => expect(result.current.roles.map((r) => r.id)).toEqual(['b']))
  })

  it('失敗したら元の位置へ戻して、エラーを投げる', async () => {
    setup([role({ id: 'a' }), role({ id: 'b' }), role({ id: 'c' })], () => ({ data: null, error: { message: 'ng' } }))
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.roles).toHaveLength(3))
    let thrown: unknown
    await act(async () => { await result.current.removeRole('b').catch((e) => { thrown = e }) })
    expect(thrown).toBeTruthy()
    await waitFor(() => expect(result.current.roles.map((r) => r.id)).toEqual(['a', 'b', 'c']))
  })
})

describe('useCrmOpportunityContactRoles — 取得中に書いたとき、遅れて届いた取得結果で戻さない', () => {
  it('読み込みの途中で外しても、遅れて届いた一覧で復活しない', async () => {
    const read = deferred()
    const mock = makeSupabaseMock((call) => (isRead(call) ? read.promise : { data: null, error: null }))
    mocks.client = mock.client
    const qc = newClient()
    qc.setQueryData(crmQueryKeys.opportunityContactRoles(SPACE, OPP), [role({ id: 'a' }), role({ id: 'b' })])
    qc.invalidateQueries({ queryKey: crmQueryKeys.opportunityContactRoles(SPACE, OPP) })
    const { result } = render(qc)
    await act(async () => { await result.current.removeRole('a') })
    await act(async () => { read.resolve({ data: [role({ id: 'a' }), role({ id: 'b' })], error: null }); await Promise.resolve() })
    expect(cached(qc).map((r) => r.id)).toEqual(['b'])
  })
})
