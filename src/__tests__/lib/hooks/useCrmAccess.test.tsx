import React from 'react'
import { describe, it, expect, vi } from 'vitest'
import { renderHook, waitFor, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { makeSupabaseMock, hasOp, opArgs, type RecordedCall } from './crmSupabaseMock'
import { crmQueryKeys } from '@/lib/crm/queryKeys'

const mocks = vi.hoisted(() => ({ client: null as unknown }))

vi.mock('@/lib/supabase/client', () => ({
  createClient: () => mocks.client,
}))
vi.mock('@/lib/supabase/cached-auth', () => ({
  getCachedUser: async () => ({ user: { id: 'user-me' }, error: null }),
}))

import { useCrmAccessMine, useCrmSpaceAccess, selectMyAccess } from '@/lib/hooks/useCrmAccess'

const SPACE = 'space-1'
const ORG = 'org-1'

type Result = { data: unknown; error: unknown }

function setup(handler: (call: RecordedCall) => Result | Promise<Result>) {
  const mock = makeSupabaseMock(handler)
  mocks.client = mock.client
  return mock
}

function newClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } })
}
function wrap(qc: QueryClient) {
  return function Wrapper({ children }: { children: React.ReactNode }) {
    return <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  }
}
function deferred() {
  let resolve: (v: Result) => void = () => {}
  const promise = new Promise<Result>((r) => { resolve = r })
  return { promise, resolve }
}

describe('selectMyAccess', () => {
  const rows = [
    { space_id: 's1', can_write: true },
    { space_id: 's2', can_write: false },
  ]
  it('行があれば見られる。can_write なら編集もできる', () => {
    expect(selectMyAccess(rows, 's1')).toEqual({ canRead: true, canWrite: true })
    expect(selectMyAccess(rows, 's2')).toEqual({ canRead: true, canWrite: false })
  })
  it('行が無い・space が無いときは何もできない', () => {
    expect(selectMyAccess(rows, 's3')).toEqual({ canRead: false, canWrite: false })
    expect(selectMyAccess(rows, null)).toEqual({ canRead: false, canWrite: false })
    expect(selectMyAccess(undefined, 's1')).toEqual({ canRead: false, canWrite: false })
  })
})

describe('useCrmAccessMine — 自分のチェック', () => {
  it('自分の行だけを、組織ぶんまとめて 1 回で取る', async () => {
    const mock = setup(() => ({ data: [{ space_id: SPACE, can_write: true }], error: null }))
    const qc = newClient()
    const { result } = renderHook(() => useCrmAccessMine(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.rows).toHaveLength(1))
    expect(mock.calls).toHaveLength(1)
    expect(mock.calls[0].table).toBe('crm_space_access')
    const eqs = mock.calls[0].ops.filter((o) => o.op === 'eq').map((o) => o.args)
    expect(eqs).toContainEqual(['org_id', ORG])
    expect(eqs).toContainEqual(['user_id', 'user-me'])
  })

  it('1,000 件を超えるチェックも、space_id のカーソルで全件読む（2 ページ目の営業 space も rows に入る）', async () => {
    const all = Array.from({ length: 1001 }, (_, i) => ({ space_id: `sp-${String(i).padStart(4, '0')}`, can_write: i === 1000 }))
    // 本物の PostgREST と同じく、並びの指定に従い、gt と limit に答える（limit が無ければ 1,000 件で切る）
    const mock = setup((call) => {
      const after = opArgs(call, 'gt')?.[1] as string | undefined
      const limit = (opArgs(call, 'limit')?.[0] as number | undefined) ?? 1000
      const rows = all.filter((r) => after === undefined || r.space_id > after).slice(0, Math.min(limit, 1000))
      return { data: rows, error: null }
    })
    const qc = newClient()
    const { result } = renderHook(() => useCrmAccessMine(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.rows).toHaveLength(1001))
    expect(mock.calls).toHaveLength(2)
    expect(opArgs(mock.calls[1], 'gt')).toEqual(['space_id', 'sp-0999'])
    expect(opArgs(mock.calls[0], 'order')?.[0]).toBe('space_id')
    expect(selectMyAccess(result.current.rows, 'sp-1000')).toEqual({ canRead: true, canWrite: true })
  })

  it('途中のページが失敗したら、読めたところまでを返さず取得が失敗する', async () => {
    const first = Array.from({ length: 1000 }, (_, i) => ({ space_id: `sp-${String(i).padStart(4, '0')}`, can_write: false }))
    setup((call) => (opArgs(call, 'gt') ? { data: null, error: { code: '', message: 'down' } } : { data: first, error: null }))
    const qc = newClient()
    const { result } = renderHook(() => useCrmAccessMine(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.isError).toBe(true))
    expect(result.current.rows).toHaveLength(0)
  })

  it('許可されていない組織では取りに行かない（enabled=false）', () => {
    const mock = setup(() => ({ data: [], error: null }))
    const qc = newClient()
    renderHook(() => useCrmAccessMine(ORG, { enabled: false }), { wrapper: wrap(qc) })
    expect(mock.calls).toHaveLength(0)
  })

  it('取り直しが失敗したら、前回の rows を残したまま isError になる（再び取れたら戻る）', async () => {
    let fail = false
    setup(() => (fail ? { data: null, error: { code: '', message: 'down' } } : { data: [{ space_id: SPACE, can_write: true }], error: null }))
    const qc = newClient()
    const { result } = renderHook(() => useCrmAccessMine(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.rows).toHaveLength(1))
    expect(result.current.isError).toBe(false)

    fail = true
    await act(async () => { await result.current.refetch() })
    await waitFor(() => expect(result.current.isError).toBe(true))
    expect(result.current.rows).toHaveLength(1)

    fail = false
    await act(async () => { await result.current.refetch() })
    await waitFor(() => expect(result.current.isError).toBe(false))
  })

  it('最後に取れた時刻（dataUpdatedAt）を返す。取れる前は 0', async () => {
    setup(() => ({ data: [{ space_id: SPACE, can_write: true }], error: null }))
    const qc = newClient()
    const before = Date.now()
    const { result } = renderHook(() => useCrmAccessMine(ORG), { wrapper: wrap(qc) })
    expect(result.current.dataUpdatedAt).toBe(0)
    await waitFor(() => expect(result.current.rows).toHaveLength(1))
    expect(result.current.dataUpdatedAt).toBeGreaterThanOrEqual(before)
  })

  it('refreshOnOpen なら、開いたとき（キャッシュが新しくても）取り直す', async () => {
    const mock = setup(() => ({ data: [{ space_id: SPACE, can_write: true }], error: null }))
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
    qc.setQueryData(crmQueryKeys.accessMine(ORG), [{ space_id: SPACE, can_write: true }])
    renderHook(() => useCrmAccessMine(ORG, { refreshOnOpen: true }), { wrapper: wrap(qc) })
    await waitFor(() => expect(mock.calls).toHaveLength(1))
  })

  it('キャッシュがあれば isPending にならず、すぐ値を返す', () => {
    setup(() => new Promise(() => {}))
    const qc = newClient()
    qc.setQueryData(crmQueryKeys.accessMine(ORG), [{ space_id: SPACE, can_write: false }])
    const { result } = renderHook(() => useCrmAccessMine(ORG), { wrapper: wrap(qc) })
    expect(result.current.isPending).toBe(false)
    expect(result.current.rows).toEqual([{ space_id: SPACE, can_write: false }])
  })
})

describe('useCrmSpaceAccess — space のチェックの一覧と付け外し', () => {
  const rowsInDb = [
    { space_id: SPACE, org_id: ORG, user_id: 'user-me', can_write: true },
    { space_id: SPACE, org_id: ORG, user_id: 'user-b', can_write: false },
  ]

  it('space のチェックを読む', async () => {
    const mock = setup(() => ({ data: rowsInDb, error: null }))
    const qc = newClient()
    const { result } = renderHook(
      () => useCrmSpaceAccess({ spaceId: SPACE, orgId: ORG, meId: 'user-me' }),
      { wrapper: wrap(qc) }
    )
    await waitFor(() => expect(result.current.rows).toHaveLength(2))
    expect(opArgs(mock.calls[0], 'eq')).toEqual(['space_id', SPACE])
  })

  it('enabled=false では取りに行かない（付けられない人・許可外の組織）', () => {
    const mock = setup(() => ({ data: [], error: null }))
    const qc = newClient()
    renderHook(() => useCrmSpaceAccess({ spaceId: SPACE, orgId: ORG, meId: 'user-me', enabled: false }), { wrapper: wrap(qc) })
    expect(mock.calls).toHaveLength(0)
  })

  it('行が無い人に「見る」を付けると insert（can_write=false）。通信の前に表へ出る', async () => {
    const d = deferred()
    const mock = setup((call) => (hasOp(call, 'insert') ? d.promise : { data: rowsInDb, error: null }))
    const qc = newClient()
    const { result } = renderHook(() => useCrmSpaceAccess({ spaceId: SPACE, orgId: ORG, meId: 'user-me' }), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.rows).toHaveLength(2))

    let p: Promise<void> | undefined
    act(() => { p = result.current.setLevel('user-c', 'read') })
    await waitFor(() => expect(result.current.rows.find((r) => r.user_id === 'user-c')).toMatchObject({ can_write: false }))
    const insert = mock.calls.find((c) => hasOp(c, 'insert'))!
    expect(opArgs(insert, 'insert')![0]).toEqual({ space_id: SPACE, org_id: ORG, user_id: 'user-c', can_write: false })
    d.resolve({ data: null, error: null })
    await act(async () => { await p })
  })

  it('「編集」を付けると、行が無くても編集つきで入る', async () => {
    const mock = setup((call) => (hasOp(call, 'insert') ? { data: null, error: null } : { data: rowsInDb, error: null }))
    const qc = newClient()
    const { result } = renderHook(() => useCrmSpaceAccess({ spaceId: SPACE, orgId: ORG, meId: 'user-me' }), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.rows).toHaveLength(2))
    await act(async () => { await result.current.setLevel('user-c', 'write') })
    const insert = mock.calls.find((c) => hasOp(c, 'insert'))!
    expect((opArgs(insert, 'insert')![0] as { can_write: boolean }).can_write).toBe(true)
  })

  it('見る↔編集の切り替えは update。外すと delete（行ごと消える）', async () => {
    const mock = setup(() => ({ data: rowsInDb, error: null }))
    const qc = newClient()
    const { result } = renderHook(() => useCrmSpaceAccess({ spaceId: SPACE, orgId: ORG, meId: 'user-me' }), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.rows).toHaveLength(2))

    await act(async () => { await result.current.setLevel('user-b', 'write') })
    const upd = mock.calls.find((c) => hasOp(c, 'update'))!
    expect(opArgs(upd, 'update')![0]).toEqual({ can_write: true })
    expect(upd.ops.filter((o) => o.op === 'eq').map((o) => o.args)).toEqual([['space_id', SPACE], ['user_id', 'user-b']])

    await act(async () => { await result.current.setLevel('user-b', 'none') })
    const del = mock.calls.find((c) => hasOp(c, 'delete'))!
    expect(del.ops.filter((o) => o.op === 'eq').map((o) => o.args)).toEqual([['space_id', SPACE], ['user_id', 'user-b']])
    await waitFor(() => expect(result.current.rows.find((r) => r.user_id === 'user-b')).toBeUndefined())
  })

  it('失敗したら、その人の行だけ元に戻し、エラーを投げる', async () => {
    const d = deferred()
    setup((call) => (hasOp(call, 'delete') ? d.promise : { data: rowsInDb, error: null }))
    const qc = newClient()
    const { result } = renderHook(() => useCrmSpaceAccess({ spaceId: SPACE, orgId: ORG, meId: 'user-me' }), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.rows).toHaveLength(2))

    let p: Promise<void> | undefined
    act(() => {
      p = result.current.setLevel('user-b', 'none')
      p.catch(() => {})
    })
    await waitFor(() => expect(result.current.rows.find((r) => r.user_id === 'user-b')).toBeUndefined())
    d.resolve({ data: null, error: new Error('rls') })
    await act(async () => { await expect(p).rejects.toThrow('rls') })
    await waitFor(() => expect(result.current.rows.find((r) => r.user_id === 'user-b')).toMatchObject({ can_write: false }))
  })

  it('自分の行を変えたら、自分のチェック（mine）の表にも同時に反映する', async () => {
    setup((call) => (hasOp(call, 'update') ? { data: null, error: null } : { data: rowsInDb, error: null }))
    const qc = newClient()
    qc.setQueryData(crmQueryKeys.accessMine(ORG), [{ space_id: SPACE, can_write: true }])
    const { result } = renderHook(() => useCrmSpaceAccess({ spaceId: SPACE, orgId: ORG, meId: 'user-me' }), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.rows).toHaveLength(2))
    await act(async () => { await result.current.setLevel('user-me', 'read') })
    expect(qc.getQueryData(crmQueryKeys.accessMine(ORG))).toEqual([{ space_id: SPACE, can_write: false }])
  })

  it('使い始める: rpc_crm_enable_space を呼び、自分の編集の行が先に出る', async () => {
    const mock = setup(() => ({ data: [], error: null }))
    const rpcDone = deferred()
    mock.setRpc(() => rpcDone.promise)
    const qc = newClient()
    const { result } = renderHook(() => useCrmSpaceAccess({ spaceId: SPACE, orgId: ORG, meId: 'user-me' }), { wrapper: wrap(qc) })
    await waitFor(() => expect(mock.calls).toHaveLength(1))
    await waitFor(() => expect(result.current.isPending).toBe(false))
    expect(result.current.rows).toEqual([])

    let p: Promise<void> | undefined
    act(() => { p = result.current.enableSpace() })
    await waitFor(() => expect(result.current.rows).toEqual([{ space_id: SPACE, org_id: ORG, user_id: 'user-me', can_write: true }]))
    expect(mock.rpcCalls).toEqual([{ name: 'rpc_crm_enable_space', args: { p_space: SPACE } }])
    expect(qc.getQueryData(crmQueryKeys.accessMine(ORG))).toEqual([{ space_id: SPACE, can_write: true }])
    rpcDone.resolve({ data: null, error: null })
    await act(async () => { await p })
  })

  it('使い始めるのに失敗したら、先に出した行を取り除く', async () => {
    const mock = setup(() => ({ data: [], error: null }))
    const rpcDone = deferred()
    mock.setRpc(() => rpcDone.promise)
    const qc = newClient()
    const { result } = renderHook(() => useCrmSpaceAccess({ spaceId: SPACE, orgId: ORG, meId: 'user-me' }), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.isPending).toBe(false))
    let p: Promise<void> | undefined
    act(() => {
      p = result.current.enableSpace()
      p.catch(() => {})
    })
    await waitFor(() => expect(result.current.rows).toHaveLength(1))
    rpcDone.resolve({ data: null, error: { message: 'mfa required' } })
    await act(async () => { await expect(p).rejects.toBeTruthy() })
    await waitFor(() => expect(result.current.rows).toEqual([]))
    expect(qc.getQueryData(crmQueryKeys.accessMine(ORG))).toEqual([])
  })
})
