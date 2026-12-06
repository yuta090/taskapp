import React from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { makeSupabaseMock } from './crmSupabaseMock'
import { crmQueryKeys } from '@/lib/crm/queryKeys'

/**
 * 営業の横断検索（rpc_crm_search）。
 * 2 文字未満は通信しない・space と検索語を渡す・種類ごとにまとめる・30 秒は取り直さない・エラーは isError。
 */

const mocks = vi.hoisted(() => ({ client: null as unknown }))

vi.mock('@/lib/supabase/client', () => ({
  createClient: () => mocks.client,
}))

import { useCrmSearch } from '@/lib/hooks/useCrmSearch'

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

const HITS = [
  { kind: 'account', id: 'a1', title: '山田商事', subtitle: '03-0000-0000', extra: '製造' },
  { kind: 'opportunity', id: 'o1', title: '山田商事 DX', subtitle: '山田商事', extra: '見積提出' },
]

beforeEach(() => {
  mocks.client = null
})

describe('useCrmSearch', () => {
  it('2 文字未満（空白を除く）は通信しない', () => {
    const mock = makeSupabaseMock(() => ({ data: [], error: null }))
    mocks.client = mock.client
    const { result } = renderHook(() => useCrmSearch('space-1', ' 山 '), { wrapper: wrapper(makeClient()) })
    expect(mock.rpcCalls).toHaveLength(0)
    expect(result.current.grouped).toBeUndefined()
    expect(result.current.isLoading).toBe(false)
  })

  it('spaceId が空なら通信しない', () => {
    const mock = makeSupabaseMock(() => ({ data: [], error: null }))
    mocks.client = mock.client
    renderHook(() => useCrmSearch('', '山田'), { wrapper: wrapper(makeClient()) })
    expect(mock.rpcCalls).toHaveLength(0)
  })

  it('rpc_crm_search を space と前後の空白を除いた検索語で呼び、種類ごとにまとめる', async () => {
    const mock = makeSupabaseMock(() => ({ data: [], error: null }))
    mock.setRpc(() => ({ data: HITS, error: null }))
    mocks.client = mock.client
    const { result } = renderHook(() => useCrmSearch('space-1', '  山田 '), { wrapper: wrapper(makeClient()) })

    expect(result.current.isLoading).toBe(true)
    await waitFor(() => expect(result.current.grouped).toBeDefined())
    expect(mock.rpcCalls).toEqual([{ name: 'rpc_crm_search', args: { p_space: 'space-1', p_q: '山田' } }])
    expect(result.current.grouped?.account.map((h) => h.id)).toEqual(['a1'])
    expect(result.current.grouped?.opportunity.map((h) => h.id)).toEqual(['o1'])
    expect(result.current.grouped?.contact).toEqual([])
    expect(result.current.isLoading).toBe(false)
  })

  it('結果のキャッシュは [crm, search, spaceId, 検索語]', async () => {
    const mock = makeSupabaseMock(() => ({ data: [], error: null }))
    mock.setRpc(() => ({ data: HITS, error: null }))
    mocks.client = mock.client
    const client = makeClient()
    const { result } = renderHook(() => useCrmSearch('space-1', '山田'), { wrapper: wrapper(client) })
    await waitFor(() => expect(result.current.grouped).toBeDefined())
    expect(client.getQueryData(crmQueryKeys.globalSearch('space-1', '山田'))).toEqual(HITS)
  })

  it('同じ検索語を 30 秒以内にもう一度使っても取り直さない', async () => {
    const mock = makeSupabaseMock(() => ({ data: [], error: null }))
    mock.setRpc(() => ({ data: HITS, error: null }))
    mocks.client = mock.client
    const client = makeClient()
    const first = renderHook(() => useCrmSearch('space-1', '山田'), { wrapper: wrapper(client) })
    await waitFor(() => expect(first.result.current.grouped).toBeDefined())
    first.unmount()
    const second = renderHook(() => useCrmSearch('space-1', '山田'), { wrapper: wrapper(client) })
    expect(second.result.current.grouped?.account).toHaveLength(1)
    expect(mock.rpcCalls).toHaveLength(1)
  })

  it('RPC が失敗したら isError', async () => {
    const mock = makeSupabaseMock(() => ({ data: [], error: null }))
    mock.setRpc(() => ({ data: null, error: { message: 'boom', code: '42501' } }))
    mocks.client = mock.client
    const { result } = renderHook(() => useCrmSearch('space-1', '山田'), { wrapper: wrapper(makeClient()) })
    await waitFor(() => expect(result.current.isError).toBe(true))
    expect(result.current.grouped).toBeUndefined()
  })
})
