import React from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { makeSupabaseMock, type RecordedCall } from './crmSupabaseMock'
import { crmQueryKeys } from '@/lib/crm/queryKeys'

/**
 * 読み込みの上限を超えた space のサーバー検索。
 * 上限内では呼ばない（enabled=false）・全件の一覧のキャッシュとは別・201 件取って 200 件に切る。
 */

const mocks = vi.hoisted(() => ({ client: null as unknown }))

vi.mock('@/lib/supabase/client', () => ({
  createClient: () => mocks.client,
}))

import { useCrmServerSearch } from '@/lib/hooks/useCrmServerSearch'

function wrapper(client: QueryClient) {
  const Wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  )
  Wrapper.displayName = 'QueryWrapper'
  return Wrapper
}

function makeClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } })
}

function argsOf(call: RecordedCall, op: string): unknown[][] {
  return call.ops.filter((o) => o.op === op).map((o) => o.args)
}

function rows(n: number) {
  return Array.from({ length: n }, (_, i) => ({ id: `r${i}` }))
}

beforeEach(() => {
  mocks.client = null
})

describe('useCrmServerSearch', () => {
  it('enabled=false のときは通信しない', () => {
    const mock = makeSupabaseMock(() => ({ data: [], error: null }))
    mocks.client = mock.client
    renderHook(() => useCrmServerSearch('accounts', 'space-1', '山田', { enabled: false }), {
      wrapper: wrapper(makeClient()),
    })
    expect(mock.calls).toHaveLength(0)
  })

  it('検索語が 2 文字未満なら enabled=true でも通信しない', () => {
    const mock = makeSupabaseMock(() => ({ data: [], error: null }))
    mocks.client = mock.client
    renderHook(() => useCrmServerSearch('accounts', 'space-1', '山', { enabled: true }), {
      wrapper: wrapper(makeClient()),
    })
    expect(mock.calls).toHaveLength(0)
  })

  it('space で絞り、検索語を or の ilike にして、更新の新しい順に 201 件まで取る', async () => {
    const mock = makeSupabaseMock(() => ({ data: rows(3), error: null }))
    mocks.client = mock.client
    const { result } = renderHook(() => useCrmServerSearch('accounts', 'space-1', '山田', { enabled: true }), {
      wrapper: wrapper(makeClient()),
    })

    await waitFor(() => expect(result.current.data).toHaveLength(3))
    const call = mock.calls[0]
    expect(call.table).toBe('crm_accounts')
    expect(argsOf(call, 'eq')).toContainEqual(['space_id', 'space-1'])
    const orArg = argsOf(call, 'or')[0][0] as string
    expect(orArg).toContain('name.ilike.*山田*')
    expect(argsOf(call, 'order')).toContainEqual(['updated_at', { ascending: false }])
    expect(argsOf(call, 'limit')).toEqual([[201]])
  })

  it('201 件返ってきたら 200 件に切って hasMore を立てる', async () => {
    const mock = makeSupabaseMock(() => ({ data: rows(201), error: null }))
    mocks.client = mock.client
    const { result } = renderHook(() => useCrmServerSearch('contacts', 'space-1', '山田', { enabled: true }), {
      wrapper: wrapper(makeClient()),
    })

    await waitFor(() => expect(result.current.data).toHaveLength(200))
    expect(result.current.hasMore).toBe(true)
  })

  it('200 件ちょうどなら hasMore は立てない', async () => {
    const mock = makeSupabaseMock(() => ({ data: rows(200), error: null }))
    mocks.client = mock.client
    const { result } = renderHook(() => useCrmServerSearch('contacts', 'space-1', '山田', { enabled: true }), {
      wrapper: wrapper(makeClient()),
    })

    await waitFor(() => expect(result.current.data).toHaveLength(200))
    expect(result.current.hasMore).toBe(false)
  })

  it('リードは取引開始済みを含めないとき is_converted=false で絞る', async () => {
    const mock = makeSupabaseMock(() => ({ data: [], error: null }))
    mocks.client = mock.client
    renderHook(() => useCrmServerSearch('leads', 'space-1', '山田', { enabled: true, includeConverted: false }), {
      wrapper: wrapper(makeClient()),
    })

    await waitFor(() => expect(mock.calls).toHaveLength(1))
    expect(mock.calls[0].table).toBe('crm_leads')
    expect(argsOf(mock.calls[0], 'eq')).toContainEqual(['is_converted', false])
  })

  it('リードで取引開始済みも含めるときは is_converted で絞らない', async () => {
    const mock = makeSupabaseMock(() => ({ data: [], error: null }))
    mocks.client = mock.client
    renderHook(() => useCrmServerSearch('leads', 'space-1', '山田', { enabled: true, includeConverted: true }), {
      wrapper: wrapper(makeClient()),
    })

    await waitFor(() => expect(mock.calls).toHaveLength(1))
    expect(argsOf(mock.calls[0], 'eq')).not.toContainEqual(['is_converted', false])
  })

  it('商談は取引先の id を account_id.in で足す', async () => {
    const mock = makeSupabaseMock(() => ({ data: [], error: null }))
    mocks.client = mock.client
    const id = '11111111-2222-3333-4444-555555555555'
    renderHook(() => useCrmServerSearch('opportunities', 'space-1', '山田', { enabled: true, accountIds: [id] }), {
      wrapper: wrapper(makeClient()),
    })

    await waitFor(() => expect(mock.calls).toHaveLength(1))
    expect(argsOf(mock.calls[0], 'or')[0][0]).toContain(`account_id.in.(${id})`)
  })

  it('全件の一覧のキャッシュとは別に持つ（検索しても全件を壊さない）', async () => {
    const client = makeClient()
    client.setQueryData(crmQueryKeys.accounts('space-1'), [{ id: 'cached' }])
    const mock = makeSupabaseMock(() => ({ data: rows(1), error: null }))
    mocks.client = mock.client
    const { result } = renderHook(() => useCrmServerSearch('accounts', 'space-1', '山田', { enabled: true }), {
      wrapper: wrapper(client),
    })

    await waitFor(() => expect(result.current.data).toHaveLength(1))
    expect(client.getQueryData(crmQueryKeys.accounts('space-1'))).toEqual([{ id: 'cached' }])
  })

  it('取り直している間は前の結果を出したままにする', async () => {
    const mock = makeSupabaseMock(() => ({ data: rows(2), error: null }))
    mocks.client = mock.client
    const { result, rerender } = renderHook(
      ({ q }: { q: string }) => useCrmServerSearch('accounts', 'space-1', q, { enabled: true }),
      { wrapper: wrapper(makeClient()), initialProps: { q: '山田' } }
    )
    await waitFor(() => expect(result.current.data).toHaveLength(2))

    rerender({ q: '山田商' })
    expect(result.current.data).toHaveLength(2)
  })

  it('通信が失敗したら isError を返す', async () => {
    const mock = makeSupabaseMock(() => ({ data: null, error: new Error('boom') }))
    mocks.client = mock.client
    const { result } = renderHook(() => useCrmServerSearch('accounts', 'space-1', '山田', { enabled: true }), {
      wrapper: wrapper(makeClient()),
    })

    await waitFor(() => expect(result.current.isError).toBe(true))
  })
})
