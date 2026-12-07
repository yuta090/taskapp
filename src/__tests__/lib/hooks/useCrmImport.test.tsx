import React from 'react'
import { describe, it, expect, vi } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { makeSupabaseMock } from './crmSupabaseMock'
import { crmQueryKeys } from '@/lib/crm/queryKeys'

const mocks = vi.hoisted(() => ({ client: null as unknown }))
vi.mock('@/lib/supabase/client', () => ({ createClient: () => mocks.client }))

import { useCrmImport } from '@/lib/hooks/useCrmImport'

const SPACE = 'space-1'

function setup(rpc: (name: string, args: unknown) => { data: unknown; error: unknown }) {
  const mock = makeSupabaseMock(() => ({ data: [], error: null }))
  mock.setRpc(rpc)
  mocks.client = mock.client
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const invalidate = vi.spyOn(qc, 'invalidateQueries')
  const wrapper = ({ children }: { children: React.ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  const hook = renderHook(() => useCrmImport(SPACE), { wrapper })
  return { mock, invalidate, hook }
}

describe('useCrmImport', () => {
  it('予行: p_commit=false で RPC を呼び、返り値を整えて返す。一覧は古くしない', async () => {
    const { mock, invalidate, hook } = setup(() => ({
      data: { inserted: 2, updated: 1, errors: [], committed: false },
      error: null,
    }))
    let result
    await act(async () => {
      result = await hook.result.current.run({ sobject: 'Account', rows: [{ name: 'A' }], match: 'name', commit: false })
    })
    expect(mock.rpcCalls).toEqual([
      {
        name: 'rpc_crm_import',
        args: { p_space: SPACE, p_sobject: 'Account', p_rows: [{ name: 'A' }], p_match: 'name', p_commit: false },
      },
    ])
    expect(result).toEqual({ inserted: 2, updated: 1, errors: [], committed: false })
    expect(invalidate).not.toHaveBeenCalled()
  })

  it('照合なしは p_match=null で送る', async () => {
    const { mock, hook } = setup(() => ({ data: { inserted: 1, updated: 0, errors: [], committed: false }, error: null }))
    await act(async () => {
      await hook.result.current.run({ sobject: 'Lead', rows: [{ last_name: 'x' }], match: null, commit: false })
    })
    expect((mock.rpcCalls[0].args as { p_match: unknown }).p_match).toBeNull()
  })

  it('確定して取り込めたら、その種類の一覧を古くする', async () => {
    const { invalidate, hook } = setup(() => ({ data: { inserted: 1, updated: 0, errors: [], committed: true }, error: null }))
    await act(async () => {
      await hook.result.current.run({ sobject: 'Task', rows: [{ subject: 'x' }], match: null, commit: true })
    })
    const keys = invalidate.mock.calls.map((c) => (c[0] as { queryKey: unknown }).queryKey)
    expect(keys).toEqual([crmQueryKeys.activities(SPACE), crmQueryKeys.openActivities(SPACE), crmQueryKeys.myOpenTodosAll])
  })

  it('確定でも取り込めなかった（失敗の行がある）なら、一覧は古くしない', async () => {
    const { invalidate, hook } = setup(() => ({
      data: { inserted: 0, updated: 0, errors: [{ row: 1, code: '22P02', message: 'x' }], committed: false },
      error: null,
    }))
    await act(async () => {
      await hook.result.current.run({ sobject: 'Account', rows: [{ name: 'A' }], match: null, commit: true })
    })
    expect(invalidate).not.toHaveBeenCalled()
  })

  it('確定が通信エラーで終わったら（保存されたか分からない）、成功時と同じく一覧を古くする', async () => {
    const { invalidate, hook } = setup(() => ({ data: null, error: { message: 'Failed to fetch' } }))
    await expect(
      hook.result.current.run({ sobject: 'Task', rows: [{ subject: 'x' }], match: null, commit: true })
    ).rejects.toThrow()
    const keys = invalidate.mock.calls.map((c) => (c[0] as { queryKey: unknown }).queryKey)
    expect(keys).toEqual([crmQueryKeys.activities(SPACE), crmQueryKeys.openActivities(SPACE), crmQueryKeys.myOpenTodosAll])
  })

  it('RPC が例外を投げた（通信が切れた）確定でも一覧を古くし、元の例外をそのまま投げる', async () => {
    const boom = new TypeError('Failed to fetch')
    const { invalidate, hook } = setup(() => {
      throw boom
    })
    await expect(
      hook.result.current.run({ sobject: 'Task', rows: [{ subject: 'x' }], match: null, commit: true })
    ).rejects.toBe(boom)
    const keys = invalidate.mock.calls.map((c) => (c[0] as { queryKey: unknown }).queryKey)
    expect(keys).toEqual([crmQueryKeys.activities(SPACE), crmQueryKeys.openActivities(SPACE), crmQueryKeys.myOpenTodosAll])
  })

  it('RPC が例外を投げた予行は、一覧を古くしない', async () => {
    const { invalidate, hook } = setup(() => {
      throw new TypeError('Failed to fetch')
    })
    await expect(
      hook.result.current.run({ sobject: 'Task', rows: [{ subject: 'x' }], match: null, commit: false })
    ).rejects.toThrow('Failed to fetch')
    expect(invalidate).not.toHaveBeenCalled()
  })

  it('予行が通信エラーで終わっても、一覧は古くしない（何も保存していない）', async () => {
    const { invalidate, hook } = setup(() => ({ data: null, error: { message: 'Failed to fetch' } }))
    await expect(
      hook.result.current.run({ sobject: 'Task', rows: [{ subject: 'x' }], match: null, commit: false })
    ).rejects.toThrow()
    expect(invalidate).not.toHaveBeenCalled()
  })

  it('RPC が例外を返したら、日本語の文で投げる', async () => {
    const { hook } = setup(() => ({ data: null, error: { code: '42501', message: 'not allowed' } }))
    await expect(
      hook.result.current.run({ sobject: 'Account', rows: [], match: null, commit: false })
    ).rejects.toThrow('取り込みの権限がありません（編集のチェックが要ります）')
  })
})
