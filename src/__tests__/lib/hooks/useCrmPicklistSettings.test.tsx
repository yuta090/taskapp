import React from 'react'
import { describe, it, expect, vi } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { makeSupabaseMock, type MockResult } from './crmSupabaseMock'
import { crmQueryKeys } from '@/lib/crm/queryKeys'
import type { PicklistKind } from '@/lib/crm/picklistSettings'

const mocks = vi.hoisted(() => ({ client: null as unknown }))

vi.mock('@/lib/supabase/client', () => ({
  createClient: () => mocks.client,
}))

import { useCrmPicklistSettings } from '@/lib/hooks/useCrmPicklistSettings'

const SPACE = 'space-1'

type Row = Record<string, unknown> & { id: string; api_name: string; label: string; sort_order: number; is_default: boolean }

const stage = (id: string, order: number, over: Partial<Row> = {}): Row => ({
  id,
  space_id: SPACE,
  api_name: id,
  label: id,
  sort_order: order,
  is_active: true,
  is_closed: false,
  is_won: false,
  is_post_win: false,
  is_default: false,
  default_probability: 50,
  forecast_category: 'Pipeline',
  updated_at: 't0',
  ...over,
})

const KEYS: Record<PicklistKind, (s: string) => readonly unknown[]> = {
  stage: crmQueryKeys.opportunityStages,
  lead_status: crmQueryKeys.leadStatuses,
  task_status: crmQueryKeys.taskStatuses,
}

function setup(kind: PicklistKind, rows: Row[], extra: (qc: QueryClient) => void = () => {}) {
  const mock = makeSupabaseMock(() => ({ data: rows, error: null }))
  mocks.client = mock.client
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  qc.setQueryData(KEYS[kind](SPACE), rows)
  extra(qc)
  const wrapper = ({ children }: { children: React.ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  const { result } = renderHook(() => useCrmPicklistSettings({ spaceId: SPACE, kind, enabled: false }), { wrapper })
  const cached = () => qc.getQueryData<Row[]>(KEYS[kind](SPACE)) ?? []
  const order = () => [...cached()].sort((a, b) => a.sort_order - b.sort_order).map((r) => r.id)
  return { mock, qc, result, cached, order }
}

const stages = () => [stage('a', 1, { is_default: true }), stage('b', 2), stage('c', 3)]

describe('useCrmPicklistSettings.moveRow', () => {
  it('並べ替えの RPC を 1 回だけ、全部の id を新しい順で渡して呼ぶ', async () => {
    const { mock, result, order } = setup('stage', stages())
    await act(async () => {
      await result.current.moveRow('b', 'up')
    })
    expect(mock.rpcCalls).toEqual([{ name: 'rpc_crm_stage_reorder', args: { p_space: SPACE, p_ids: ['b', 'a', 'c'] } }])
    expect(order()).toEqual(['b', 'a', 'c'])
  })

  it('リード状況・ToDo の状況はそれぞれの RPC を呼ぶ', async () => {
    const lead = setup('lead_status', stages())
    await act(async () => {
      await lead.result.current.moveRow('b', 'down')
    })
    expect(lead.mock.rpcCalls[0]).toEqual({ name: 'rpc_crm_lead_status_reorder', args: { p_space: SPACE, p_ids: ['a', 'c', 'b'] } })
    const task = setup('task_status', stages())
    await act(async () => {
      await task.result.current.moveRow('a', 'down')
    })
    expect(task.mock.rpcCalls[0]).toEqual({ name: 'rpc_crm_task_status_reorder', args: { p_space: SPACE, p_ids: ['b', 'a', 'c'] } })
  })

  it('端では何も呼ばない', async () => {
    const { mock, result } = setup('stage', stages())
    await act(async () => {
      await result.current.moveRow('a', 'up')
      await result.current.moveRow('c', 'down')
    })
    expect(mock.rpcCalls).toHaveLength(0)
  })

  it('先に画面へ反映し、失敗したら元の並びへ戻して例外を投げる', async () => {
    const { mock, result, order } = setup('stage', stages())
    let settle!: (r: MockResult) => void
    mock.setRpc(() => new Promise<MockResult>((resolve) => (settle = resolve)))
    let promise!: Promise<void>
    await act(async () => {
      promise = result.current.moveRow('c', 'up')
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(order()).toEqual(['a', 'c', 'b'])
    const caught = promise.catch((e) => e)
    await act(async () => {
      settle({ data: null, error: { code: '42501', message: 'denied' } })
      await caught
    })
    expect(await caught).toMatchObject({ code: '42501' })
    expect(order()).toEqual(['a', 'b', 'c'])
  })
})

describe('useCrmPicklistSettings.updateRow', () => {
  it('変える列だけを null でない値で渡し、先に画面へ反映する', async () => {
    const { mock, result, cached } = setup('stage', stages())
    let settle!: (r: MockResult) => void
    mock.setRpc(() => new Promise<MockResult>((resolve) => (settle = resolve)))
    let promise!: Promise<void>
    await act(async () => {
      promise = result.current.updateRow('b', { label: '提案', defaultProbability: 40 })
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(cached().find((r) => r.id === 'b')).toMatchObject({ label: '提案', default_probability: 40 })
    await act(async () => {
      settle({ data: { ...stage('b', 2), label: '提案', default_probability: 40, updated_at: 't1' }, error: null })
      await promise
    })
    expect(mock.rpcCalls[0]).toEqual({
      name: 'rpc_crm_stage_update',
      args: {
        p_id: 'b',
        p_api_name: null,
        p_label: '提案',
        p_is_active: null,
        p_is_closed: null,
        p_is_won: null,
        p_is_post_win: null,
        p_is_default: null,
        p_default_probability: 40,
        p_forecast_category: null,
      },
    })
    expect(cached().find((r) => r.id === 'b')?.updated_at).toBe('t1')
  })

  it('既定にすると、手元の今の既定は外れる（DB が入れ替える）', async () => {
    const { result, cached } = setup('stage', stages())
    await act(async () => {
      await result.current.updateRow('b', { isDefault: true })
    })
    expect(cached().filter((r) => r.is_default).map((r) => r.id)).toEqual(['b'])
  })

  it('失敗したら、この更新で変えた列だけ戻して例外を投げる（既定の入れ替えも戻る）', async () => {
    const { mock, result, cached } = setup('stage', stages())
    mock.setRpc(() => ({ data: null, error: { code: '22023', message: 'picklist: 既定は外せません' } }))
    let caught: unknown
    await act(async () => {
      await result.current.updateRow('b', { isDefault: true, label: '提案' }).catch((e) => (caught = e))
    })
    expect(caught).toMatchObject({ code: '22023' })
    expect(cached().find((r) => r.id === 'b')).toMatchObject({ label: 'b', is_default: false })
    expect(cached().find((r) => r.id === 'a')?.is_default).toBe(true)
  })

  it('リード状況・ToDo の状況は、その種類の引数名で呼ぶ', async () => {
    const lead = setup('lead_status', stages())
    await act(async () => {
      await lead.result.current.updateRow('b', { isConverted: true })
    })
    expect(lead.mock.rpcCalls[0]).toEqual({
      name: 'rpc_crm_lead_status_update',
      args: { p_id: 'b', p_api_name: null, p_label: null, p_is_default: null, p_is_converted: true },
    })
    const task = setup('task_status', stages())
    await act(async () => {
      await task.result.current.updateRow('b', { isClosed: true })
    })
    expect(task.mock.rpcCalls[0]).toEqual({
      name: 'rpc_crm_task_status_update',
      args: { p_id: 'b', p_api_name: null, p_label: null, p_is_default: null, p_is_closed: true },
    })
  })
})

describe('useCrmPicklistSettings.updateRow（名前の変更）', () => {
  const opp = (id: string, stageName: string, probability: number) => ({ id, stage_name: stageName, probability, forecast_category: 'Commit' })

  it('商談の stage_name だけ新しい名前に追従し、確度・売上予測分類は触らない', async () => {
    const { result, qc } = setup('stage', stages(), (client) => {
      client.setQueryData(crmQueryKeys.opportunities(SPACE), [opp('o1', 'b', 77), opp('o2', 'c', 20)])
    })
    await act(async () => {
      await result.current.updateRow('b', { apiName: '見積提示' })
    })
    expect(qc.getQueryData(crmQueryKeys.opportunities(SPACE))).toEqual([opp('o1', '見積提示', 77), opp('o2', 'c', 20)])
  })

  it('リード状況の名前の変更は、未変換・取引開始済みの両方のリードの status に追従する', async () => {
    const { result, qc } = setup('lead_status', stages(), (client) => {
      client.setQueryData(crmQueryKeys.leads(SPACE), [{ id: 'l1', status: 'b' }, { id: 'l2', status: 'a' }])
      client.setQueryData(crmQueryKeys.convertedLeads(SPACE), [{ id: 'l3', status: 'b' }])
    })
    await act(async () => {
      await result.current.updateRow('b', { apiName: '対応中' })
    })
    expect(qc.getQueryData(crmQueryKeys.leads(SPACE))).toEqual([{ id: 'l1', status: '対応中' }, { id: 'l2', status: 'a' }])
    expect(qc.getQueryData(crmQueryKeys.convertedLeads(SPACE))).toEqual([{ id: 'l3', status: '対応中' }])
  })

  it('ToDo の状況の名前の変更は、全件と未完了の ToDo の status に追従する', async () => {
    const { result, qc } = setup('task_status', stages(), (client) => {
      client.setQueryData(crmQueryKeys.activities(SPACE), [{ id: 't1', status: 'b' }])
      client.setQueryData(crmQueryKeys.openActivities(SPACE), [{ id: 't1', status: 'b' }])
    })
    await act(async () => {
      await result.current.updateRow('b', { apiName: '進行中' })
    })
    expect(qc.getQueryData(crmQueryKeys.activities(SPACE))).toEqual([{ id: 't1', status: '進行中' }])
    expect(qc.getQueryData(crmQueryKeys.openActivities(SPACE))).toEqual([{ id: 't1', status: '進行中' }])
  })

  it('失敗したら、商談側の名前も元に戻す', async () => {
    const { mock, result, qc } = setup('stage', stages(), (client) => {
      client.setQueryData(crmQueryKeys.opportunities(SPACE), [opp('o1', 'b', 77)])
    })
    mock.setRpc(() => ({ data: null, error: { code: '23505', message: 'picklist: 「見積提示」は既にあります' } }))
    let caught: unknown
    await act(async () => {
      await result.current.updateRow('b', { apiName: '見積提示' }).catch((e) => (caught = e))
    })
    expect(caught).toMatchObject({ code: '23505' })
    expect(qc.getQueryData(crmQueryKeys.opportunities(SPACE))).toEqual([opp('o1', 'b', 77)])
  })

  it('名前が同じなら商談には触らない', async () => {
    const { result, qc } = setup('stage', stages(), (client) => {
      client.setQueryData(crmQueryKeys.opportunities(SPACE), [opp('o1', 'b', 77)])
    })
    const before = qc.getQueryData(crmQueryKeys.opportunities(SPACE))
    await act(async () => {
      await result.current.updateRow('b', { apiName: 'b', label: '提案' })
    })
    expect(qc.getQueryData(crmQueryKeys.opportunities(SPACE))).toBe(before)
  })
})

describe('useCrmPicklistSettings.deleteRow', () => {
  it('先に画面から消し、失敗したら戻して例外を投げる', async () => {
    const { mock, result, order } = setup('stage', stages())
    mock.setRpc(() => ({ data: null, error: { code: '22023', message: 'picklist: 「b」は商談で使われているので消せません。無効にしてください' } }))
    let caught: unknown
    await act(async () => {
      await result.current.deleteRow('b').catch((e) => (caught = e))
    })
    expect(mock.rpcCalls[0]).toEqual({ name: 'rpc_crm_stage_delete', args: { p_id: 'b' } })
    expect(caught).toMatchObject({ code: '22023' })
    expect(order()).toEqual(['a', 'b', 'c'])
  })

  it('通ったら手元から消えたまま', async () => {
    const { result, order } = setup('lead_status', stages())
    await act(async () => {
      await result.current.deleteRow('c')
    })
    expect(order()).toEqual(['a', 'b'])
  })
})

describe('useCrmPicklistSettings.createRow', () => {
  it('フェーズを足す RPC を呼び、返ってきた行を一覧に足す', async () => {
    const { mock, result, order } = setup('stage', stages())
    const created = stage('d', 4, { api_name: '新規' })
    mock.setRpc(() => ({ data: created, error: null }))
    await act(async () => {
      await result.current.createRow({ apiName: '新規', label: '新規', defaultProbability: 30, forecastCategory: 'Pipeline' })
    })
    expect(mock.rpcCalls[0]).toEqual({
      name: 'rpc_crm_stage_create',
      args: {
        p_space: SPACE,
        p_api_name: '新規',
        p_label: '新規',
        p_default_probability: 30,
        p_is_closed: null,
        p_is_won: null,
        p_is_post_win: null,
        p_forecast_category: 'Pipeline',
        p_is_default: null,
        p_is_active: null,
      },
    })
    expect(order()).toEqual(['a', 'b', 'c', 'd'])
  })

  it('既定で足すと、手元の今の既定は外れる', async () => {
    const { mock, result, cached } = setup('task_status', stages())
    mock.setRpc(() => ({ data: stage('d', 4, { is_default: true }), error: null }))
    await act(async () => {
      await result.current.createRow({ apiName: 'd', label: 'd', isDefault: true, isClosed: false })
    })
    expect(mock.rpcCalls[0]).toEqual({
      name: 'rpc_crm_task_status_create',
      args: { p_space: SPACE, p_api_name: 'd', p_label: 'd', p_is_closed: false, p_is_default: true },
    })
    expect(cached().filter((r) => r.is_default).map((r) => r.id)).toEqual(['d'])
  })

  it('失敗したら例外を投げ、一覧は変えない', async () => {
    const { mock, result, order } = setup('lead_status', stages())
    mock.setRpc(() => ({ data: null, error: { code: '23505', message: 'picklist: 「d」は既にあります' } }))
    let caught: unknown
    await act(async () => {
      await result.current.createRow({ apiName: 'd', label: 'd' }).catch((e) => (caught = e))
    })
    expect(caught).toMatchObject({ code: '23505' })
    expect(order()).toEqual(['a', 'b', 'c'])
  })
})
