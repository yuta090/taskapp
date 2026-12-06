import React from 'react'
import { describe, it, expect, vi } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { makeSupabaseMock, type MockResult } from './crmSupabaseMock'
import { crmQueryKeys } from '@/lib/crm/queryKeys'
import { pickCustomFieldValue } from '@/lib/crm/customFields'

const mocks = vi.hoisted(() => ({ client: null as unknown }))

vi.mock('@/lib/supabase/client', () => ({
  createClient: () => mocks.client,
}))

import { useCrmCustomFieldValue } from '@/lib/hooks/useCrmCustomFieldValue'

const SPACE = 'space-1'
const ID = 'acc-1'

interface Row {
  id: string
  custom_fields: Record<string, unknown>
  updated_at: string
}

function setup(initial: unknown) {
  const mock = makeSupabaseMock(() => ({ data: [], error: null }))
  mocks.client = mock.client
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const rows: Row[] = [{ id: ID, custom_fields: initial === undefined ? {} : { Rank__c: initial }, updated_at: 't0' }]
  qc.setQueryData(crmQueryKeys.accounts(SPACE), rows)
  const wrapper = ({ children }: { children: React.ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  const { result } = renderHook(() => useCrmCustomFieldValue({ spaceId: SPACE }), { wrapper })
  const shown = () => (qc.getQueryData<Row[]>(crmQueryKeys.accounts(SPACE)) ?? [])[0].custom_fields.Rank__c
  return { mock, qc, save: result.current, shown }
}

/** 呼ばれた順に、外から解決・失敗させられる RPC の返事 */
function deferredRpc(mock: ReturnType<typeof makeSupabaseMock>) {
  const pending: Array<{ value: unknown; settle: (r: MockResult) => void }> = []
  mock.setRpc(
    (_name, args) =>
      new Promise<MockResult>((resolve) => {
        const set = (args as { p_set: Record<string, unknown> }).p_set
        pending.push({ value: Object.values(set)[0], settle: resolve })
      })
  )
  return pending
}

const okRow = (value: unknown, at: string): MockResult => ({
  data: { id: ID, custom_fields: { Rank__c: value }, updated_at: at },
  error: null,
})
const ng = (message = 'custom_field_invalid: Rank__c: 文字で渡してください'): MockResult => ({
  data: null,
  error: { code: '22023', message },
})

const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve() })

describe('useCrmCustomFieldValue', () => {
  it('手元の一覧へ先に反映し、crm_merge_custom_fields を 1 回呼ぶ', async () => {
    const { mock, save, shown } = setup('A')
    const pending = deferredRpc(mock)
    let promise!: Promise<unknown>
    await act(async () => {
      promise = save('Account', ID, 'Rank__c', 'B')
      await Promise.resolve()
    })
    expect(shown()).toBe('B')
    await act(async () => {
      pending[0].settle(okRow('B', 't1'))
      await promise
    })
    expect(mock.rpcCalls).toHaveLength(1)
    expect(mock.rpcCalls[0]).toEqual({
      name: 'crm_merge_custom_fields',
      args: { p_space: SPACE, p_object: 'Account', p_id: ID, p_set: { Rank__c: 'B' }, p_remove: [] },
    })
    expect(shown()).toBe('B')
  })

  it('null は p_remove で消す', async () => {
    const { mock, save } = setup('A')
    mock.setRpc(() => okRow(null, 't1'))
    await act(async () => {
      await save('Account', ID, 'Rank__c', null)
    })
    expect(mock.rpcCalls[0].args).toMatchObject({ p_set: {}, p_remove: ['Rank__c'] })
  })

  it('1 回だけの失敗は、保存前の値へ戻して理由を返す', async () => {
    const { mock, save, shown } = setup('A')
    mock.setRpc(() => ng())
    let result: unknown
    await act(async () => {
      result = await save('Account', ID, 'Rank__c', 'B')
    })
    expect(result).toMatchObject({ ok: false })
    expect(shown()).toBe('A')
  })

  it('B→C と続けて保存しても、C は B の通信が終わるまで送らない（出した順に 1 つずつ）', async () => {
    const { mock, save, shown } = setup('A')
    const pending = deferredRpc(mock)
    const results: Array<{ ok: boolean }> = []
    await act(async () => {
      void save('Account', ID, 'Rank__c', 'B').then((r) => results.push(r))
      void save('Account', ID, 'Rank__c', 'C').then((r) => results.push(r))
      await Promise.resolve()
      await Promise.resolve()
    })
    await flush()
    // 画面は先に C になるが、通信は B だけ
    expect(shown()).toBe('C')
    expect(pending.map((p) => p.value)).toEqual(['B'])
    await flush()
    expect(pending).toHaveLength(1)
    await act(async () => { pending[0].settle(okRow('B', 't1')) })
    await flush()
    expect(pending.map((p) => p.value)).toEqual(['B', 'C'])
    await act(async () => { pending[1].settle(okRow('C', 't2')) })
    expect(results).toEqual([{ ok: true }, { ok: true }])
    expect(shown()).toBe('C')
  })

  it('B が失敗しても C は送られ、C が成功すれば値は C のまま（B の失敗は古い失敗）', async () => {
    const { mock, save, shown } = setup('A0')
    const pending = deferredRpc(mock)
    const results: Array<{ ok: boolean; stale?: boolean }> = []
    await act(async () => {
      void save('Account', ID, 'Rank__c', 'B').then((r) => results.push(r))
      void save('Account', ID, 'Rank__c', 'C').then((r) => results.push(r))
      await Promise.resolve()
      await Promise.resolve()
    })
    await flush()
    await act(async () => { pending[0].settle(ng()) })
    await flush()
    expect(shown()).toBe('C')
    expect(pending.map((p) => p.value)).toEqual(['B', 'C'])
    await act(async () => { pending[1].settle(okRow('C', 't2')) })
    expect(shown()).toBe('C')
    expect(results.map((r) => [r.ok, r.stale === true])).toEqual([[false, true], [true, false]])
  })

  it('最新の保存が失敗したら、最後に成功した値へ戻す（A 成功→B 失敗→C 失敗なら A）', async () => {
    const { mock, save, shown } = setup('A0')
    const pending = deferredRpc(mock)
    const results: Array<{ ok: boolean; stale?: boolean }> = []
    await act(async () => {
      void save('Account', ID, 'Rank__c', 'A').then((r) => results.push(r))
      void save('Account', ID, 'Rank__c', 'B').then((r) => results.push(r))
      void save('Account', ID, 'Rank__c', 'C').then((r) => results.push(r))
      await Promise.resolve()
      await Promise.resolve()
    })
    await flush()
    await act(async () => { pending[0].settle(okRow('A', 't1')) })
    await flush()
    await act(async () => { pending[1].settle(ng()) })
    await flush()
    expect(shown()).toBe('C')
    expect(pending.map((p) => p.value)).toEqual(['A', 'B', 'C'])
    await act(async () => { pending[2].settle(ng()) })
    expect(shown()).toBe('A')
    expect(results.map((r) => [r.ok, r.stale === true])).toEqual([[true, false], [false, true], [false, false]])
  })

  it('1 回も成功していなければ、最初の値へ戻す', async () => {
    const { mock, save, shown } = setup('A0')
    const pending = deferredRpc(mock)
    await act(async () => {
      void save('Account', ID, 'Rank__c', 'B')
      void save('Account', ID, 'Rank__c', 'C')
      await Promise.resolve()
      await Promise.resolve()
    })
    await flush()
    await act(async () => { pending[0].settle(ng()) })
    await flush()
    expect(shown()).toBe('C')
    await act(async () => { pending[1].settle(ng()) })
    expect(shown()).toBe('A0')
  })

  it('別の項目の保存は互いに待たず、巻き込まない', async () => {
    const { mock, qc, save } = setup('A')
    qc.setQueryData(crmQueryKeys.accounts(SPACE), [{ id: ID, custom_fields: { Rank__c: 'A', Other__c: 'x' }, updated_at: 't0' }])
    const pending = deferredRpc(mock)
    await act(async () => {
      void save('Account', ID, 'Rank__c', 'B')
      void save('Account', ID, 'Other__c', 'y')
      await Promise.resolve()
      await Promise.resolve()
    })
    await flush()
    // 項目が違えば、どちらも先に送る
    expect(pending).toHaveLength(2)
    await act(async () => { pending[1].settle(ng()) })
    const row = (qc.getQueryData<Row[]>(crmQueryKeys.accounts(SPACE)) ?? [])[0]
    expect(row.custom_fields).toEqual({ Rank__c: 'B', Other__c: 'x' })
    await act(async () => { pending[0].settle(okRow('B', 't1')) })
  })

  it('戻す先は、画面と同じく定義の名前のキーを先に読む（綴り違いのキーが並んでいても）', async () => {
    const { mock, qc, save } = setup('A')
    qc.setQueryData(crmQueryKeys.accounts(SPACE), [{ id: ID, custom_fields: { rank__c: 'old', Rank__c: 'A' }, updated_at: 't0' }])
    mock.setRpc(() => ng())
    await act(async () => {
      await save('Account', ID, 'Rank__c', 'B')
    })
    const row = (qc.getQueryData<Row[]>(crmQueryKeys.accounts(SPACE)) ?? [])[0]
    expect(row.custom_fields).toEqual({ Rank__c: 'A' })
  })

  it('定義の名前のキーが無く綴り違いが複数あるときも、戻す先は画面（pickCustomFieldValue）と同じ値', async () => {
    const { mock, qc, save } = setup('A')
    const fields = { rank__c: 'low', RANK__C: 'up' }
    qc.setQueryData(crmQueryKeys.accounts(SPACE), [{ id: ID, custom_fields: fields, updated_at: 't0' }])
    mock.setRpc(() => ng())
    await act(async () => {
      await save('Account', ID, 'Rank__c', 'B')
    })
    const row = (qc.getQueryData<Row[]>(crmQueryKeys.accounts(SPACE)) ?? [])[0]
    expect(row.custom_fields).toEqual({ Rank__c: pickCustomFieldValue(fields, 'Rank__c') })
  })

  it('行が無い（null が返る）ときも失敗として戻す', async () => {
    const { mock, save, shown } = setup('A')
    mock.setRpc(() => ({ data: null, error: null }))
    let result: unknown
    await act(async () => {
      result = await save('Account', ID, 'Rank__c', 'B')
    })
    expect(result).toMatchObject({ ok: false })
    expect(shown()).toBe('A')
  })
})
