import React from 'react'
import { describe, it, expect, vi } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { makeSupabaseMock, type MockResult } from './crmSupabaseMock'
import { crmQueryKeys } from '@/lib/crm/queryKeys'
import type { CrmCustomFieldDef } from '@/types/database'

const mocks = vi.hoisted(() => ({ client: null as unknown }))

vi.mock('@/lib/supabase/client', () => ({
  createClient: () => mocks.client,
}))

import { useCrmCustomFieldDefs, useCrmCustomFieldDefsLoader } from '@/lib/hooks/useCrmCustomFieldDefs'

const SPACE = 'space-1'

const def = (id: string, sobject: string, sortOrder: number): CrmCustomFieldDef =>
  ({
    id,
    space_id: SPACE,
    sobject,
    api_name: `${id}__c`,
    label: id,
    data_type: 'text',
    picklist_values: [],
    sort_order: sortOrder,
    updated_at: 't0',
  }) as unknown as CrmCustomFieldDef

function setup(rows: CrmCustomFieldDef[]) {
  const mock = makeSupabaseMock(() => ({ data: rows, error: null }))
  mocks.client = mock.client
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  qc.setQueryData(crmQueryKeys.customFieldDefs(SPACE), rows)
  const wrapper = ({ children }: { children: React.ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  const { result } = renderHook(() => useCrmCustomFieldDefs({ spaceId: SPACE, enabled: false }), { wrapper })
  const order = (sobject: string) =>
    (qc.getQueryData<CrmCustomFieldDef[]>(crmQueryKeys.customFieldDefs(SPACE)) ?? [])
      .filter((r) => r.sobject === sobject)
      .sort((a, b) => a.sort_order - b.sort_order)
      .map((r) => r.id)
  return { mock, qc, result, order }
}

const rows = () => [def('a', 'Account', 1), def('b', 'Account', 2), def('c', 'Account', 3), def('x', 'Contact', 1)]

describe('useCrmCustomFieldDefs.moveDef', () => {
  it('並べ替えの RPC を 1 回だけ、同じ種類の id を新しい順で渡して呼ぶ', async () => {
    const { mock, result, order } = setup(rows())
    await act(async () => {
      await result.current.moveDef('b', 'up')
    })
    expect(mock.rpcCalls).toHaveLength(1)
    expect(mock.rpcCalls[0]).toEqual({
      name: 'rpc_crm_custom_field_def_reorder',
      args: { p_space: SPACE, p_sobject: 'Account', p_ids: ['b', 'a', 'c'] },
    })
    expect(order('Account')).toEqual(['b', 'a', 'c'])
    expect(order('Contact')).toEqual(['x'])
  })

  it('下へも動かせる。端では何も呼ばない', async () => {
    const { mock, result, order } = setup(rows())
    await act(async () => {
      await result.current.moveDef('c', 'down')
      await result.current.moveDef('a', 'up')
    })
    expect(mock.rpcCalls).toHaveLength(0)
    await act(async () => {
      await result.current.moveDef('a', 'down')
    })
    expect(mock.rpcCalls[0].args).toEqual({ p_space: SPACE, p_sobject: 'Account', p_ids: ['b', 'a', 'c'] })
    expect(order('Account')).toEqual(['b', 'a', 'c'])
  })

  it('先に画面へ反映し、失敗したら元の並びへ戻して例外を投げる', async () => {
    const { mock, result, order } = setup(rows())
    let settle!: (r: MockResult) => void
    mock.setRpc(() => new Promise<MockResult>((resolve) => (settle = resolve)))
    let promise!: Promise<void>
    await act(async () => {
      promise = result.current.moveDef('c', 'up')
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(order('Account')).toEqual(['a', 'c', 'b'])
    const caught = promise.catch((e) => e)
    await act(async () => {
      settle({ data: null, error: { code: '42501', message: 'denied' } })
      await caught
    })
    expect(await caught).toMatchObject({ code: '42501' })
    expect(order('Account')).toEqual(['a', 'b', 'c'])
  })
})

describe('useCrmCustomFieldDefsLoader', () => {
  function loaderSetup(rows: CrmCustomFieldDef[], cached: boolean, error: unknown = null) {
    const mock = makeSupabaseMock(() => ({ data: error ? null : rows, error }))
    mocks.client = mock.client
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    if (cached) qc.setQueryData(crmQueryKeys.customFieldDefs(SPACE), rows)
    const wrapper = ({ children }: { children: React.ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    const { result } = renderHook(() => useCrmCustomFieldDefsLoader(SPACE), { wrapper })
    return { mock, qc, result }
  }

  it('呼んだときに初めて取りに行き、同じ queryKey のキャッシュに入れる', async () => {
    const { mock, qc, result } = loaderSetup(rows(), false)
    expect(mock.calls).toHaveLength(0)
    const got = await result.current()
    expect(got.map((d) => d.id)).toEqual(['a', 'b', 'c', 'x'])
    expect(mock.calls).toHaveLength(1)
    expect(qc.getQueryData(crmQueryKeys.customFieldDefs(SPACE))).toEqual(got)
  })

  it('キャッシュが新しければ通信しない', async () => {
    const { mock, result } = loaderSetup(rows(), true)
    const got = await result.current()
    expect(got).toHaveLength(4)
    expect(mock.calls).toHaveLength(0)
  })

  it('取れなければ例外を投げる（空の定義として扱わない）', async () => {
    const { result } = loaderSetup(rows(), false, new Error('network'))
    await expect(result.current()).rejects.toThrow('network')
  })
})
