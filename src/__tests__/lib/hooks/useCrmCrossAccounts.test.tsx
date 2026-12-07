import React from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, waitFor, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { makeSupabaseMock, hasOp, opArgs, type RecordedCall } from './crmSupabaseMock'
import { crmQueryKeys } from '@/lib/crm/queryKeys'

const mocks = vi.hoisted(() => ({
  client: null as unknown,
  enabled: true,
  spaces: [] as Array<{ id: string; name: string; orgId: string; archivedAt: string | null }>,
  spacesState: { isPending: false, isLoadingError: false },
  spacesArgs: [] as unknown[],
}))

vi.mock('@/lib/supabase/client', () => ({ createClient: () => mocks.client }))
vi.mock('@/lib/supabase/cached-auth', () => ({
  getCachedUser: async () => ({ user: { id: 'user-me' }, error: null }),
}))
vi.mock('@/lib/crm/access', async (orig) => ({
  ...(await orig<typeof import('@/lib/crm/access')>()),
  isCrmEnabledForOrg: () => mocks.enabled,
}))
vi.mock('@/lib/hooks/useUserSpaces', () => ({
  useUserSpaces: (...args: unknown[]) => {
    mocks.spacesArgs.push(args[0])
    return { spaces: mocks.spacesState.isPending ? [] : mocks.spaces, refetch: vi.fn(), ...mocks.spacesState }
  },
}))

import { useCrmCrossAccounts, useCrmCompanyDetails } from '@/lib/hooks/useCrmCrossAccounts'

const ORG = 'org-1'
type Result = { data: unknown; error: unknown }

function acc(id: string, space: string, name: string, corporate_number: string | null = null) {
  return { id, space_id: space, name, corporate_number, archived_at: null, updated_at: '2026-12-01T00:00:00Z' }
}

let mine: Array<{ space_id: string; can_write: boolean }> = []
let accountsBySpace: Record<string, unknown[]> = {}
let failAccountsFor: string | null = null

function setup(extra?: (call: RecordedCall) => Result | undefined) {
  const mock = makeSupabaseMock((call) => {
    const x = extra?.(call)
    if (x) return x
    if (call.table === 'crm_space_access') return { data: mine, error: null }
    if (call.table === 'crm_accounts') {
      const spaceId = (opArgs(call, 'eq') as string[])[1]
      if (failAccountsFor === spaceId) return { data: null, error: new Error('boom') }
      return { data: accountsBySpace[spaceId] ?? [], error: null }
    }
    return { data: [], error: null }
  })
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
const accountCalls = (mock: ReturnType<typeof setup>) => mock.calls.filter((c) => c.table === 'crm_accounts')
const spaceOf = (call: RecordedCall) => (call.ops.find((o) => o.op === 'eq')?.args as string[])[1]

beforeEach(() => {
  mocks.enabled = true
  mocks.spaces = [
    { id: 's1', name: '営業A', orgId: ORG, archivedAt: null },
    { id: 's2', name: '営業B', orgId: ORG, archivedAt: null },
    { id: 's3', name: '営業C', orgId: ORG, archivedAt: null },
  ]
  mocks.spacesState = { isPending: false, isLoadingError: false }
  mocks.spacesArgs = []
  mine = [
    { space_id: 's1', can_write: false },
    { space_id: 's2', can_write: true },
  ]
  accountsBySpace = {
    s1: [acc('a1', 's1', '株式会社ソレカラ', '1234567890123')],
    s2: [acc('b1', 's2', 'ソレカラ', '1234567890123'), acc('b2', 's2', 'ヤマダ商事')],
    s3: [acc('c1', 's3', '秘密の会社')],
  }
  failAccountsFor = null
})

describe('useCrmCrossAccounts', () => {
  it('チェックのある space だけの取引先を読み、会社 1 行にまとめる（チェックの無い space は読まない）', async () => {
    const mock = setup()
    const qc = newClient()
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.status).toBe('ready'))
    await waitFor(() => expect(result.current.companies).toHaveLength(2))

    expect(accountCalls(mock).map(spaceOf).sort()).toEqual(['s1', 's2'])
    expect(JSON.stringify(mock.calls)).not.toContain('s3')
    const merged = result.current.companies.find((c) => c.by === 'corporate')
    expect(merged?.entries.map((e) => e.spaceName)).toEqual(['営業A', '営業B'])
    expect(result.current.companies.flatMap((c) => c.entries.map((e) => e.name))).not.toContain('秘密の会社')
    expect(result.current.spaceCount).toBe(2)
  })

  it('space ごとの既存のキャッシュ（crmQueryKeys.accounts）に同じ形で入る', async () => {
    setup()
    const qc = newClient()
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.companies).toHaveLength(2))
    expect(qc.getQueryData(crmQueryKeys.accounts('s1'))).toEqual(accountsBySpace.s1)
    expect(qc.getQueryData(crmQueryKeys.accounts('s3'))).toBeUndefined()
  })

  it('許可リストにない組織では何も取りに行かない', async () => {
    mocks.enabled = false
    const mock = setup()
    const qc = newClient()
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    expect(result.current.status).toBe('disabled')
    await new Promise((r) => setTimeout(r, 20))
    expect(mock.calls).toHaveLength(0)
  })

  it('チェックが 1 つも無ければ noAccess で、取引先は読まない', async () => {
    mine = []
    const mock = setup()
    const qc = newClient()
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.status).toBe('noAccess'))
    expect(accountCalls(mock)).toHaveLength(0)
    expect(result.current.companies).toEqual([])
  })

  it('別の組織の space・アーカイブ済みの space は対象にしない', async () => {
    mocks.spaces = [
      { id: 's1', name: '営業A', orgId: ORG, archivedAt: null },
      { id: 's2', name: '営業B', orgId: 'other-org', archivedAt: null },
    ]
    const mock = setup()
    const qc = newClient()
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(accountCalls(mock).map(spaceOf)).toEqual(['s1'])
  })

  it('space の一覧は LeftNav と同じキャッシュ（includeArchived: true）で読み、アーカイブ済みは手元で除く', async () => {
    mocks.spaces = [
      { id: 's1', name: '営業A', orgId: ORG, archivedAt: null },
      { id: 's2', name: '営業B', orgId: ORG, archivedAt: '2026-11-01T00:00:00Z' },
    ]
    const mock = setup()
    const qc = newClient()
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(mocks.spacesArgs.every((a) => (a as { includeArchived?: boolean })?.includeArchived === true)).toBe(true)
    expect(accountCalls(mock).map(spaceOf)).toEqual(['s1'])
    expect(result.current.spaceCount).toBe(1)
  })

  it('space の一覧が読み込み中でも、チェックのある space の取引先の取得は始まる（一覧を待たない）', async () => {
    mocks.spacesState = { isPending: true, isLoadingError: false }
    const mock = setup()
    const qc = newClient()
    const { result, rerender } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(accountCalls(mock).map(spaceOf).sort()).toEqual(['s1', 's2']))
    // 名前が分かるまでは読み込み中の扱いで、会社は出さない
    expect(result.current.status).toBe('loading')
    expect(result.current.companies).toEqual([])
    expect(accountCalls(mock).map(spaceOf)).not.toContain('s3')

    mocks.spacesState = { isPending: false, isLoadingError: false }
    rerender()
    await waitFor(() => expect(result.current.status).toBe('ready'))
    await waitFor(() => expect(result.current.companies).toHaveLength(2))
    // 一覧が来る前に始めた取得を、取り直さない（space ごとに 1 回）
    expect(accountCalls(mock).map(spaceOf).sort()).toEqual(['s1', 's2'])
  })

  it('先に取得を始めた space が、一覧が来たらアーカイブ済みだったとき、その会社は出さない', async () => {
    mocks.spacesState = { isPending: true, isLoadingError: false }
    mocks.spaces = [
      { id: 's1', name: '営業A', orgId: ORG, archivedAt: null },
      { id: 's2', name: '営業B', orgId: ORG, archivedAt: '2026-11-01T00:00:00Z' },
    ]
    const mock = setup()
    const qc = newClient()
    const { result, rerender } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(accountCalls(mock)).toHaveLength(2))
    mocks.spacesState = { isPending: false, isLoadingError: false }
    rerender()
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.companies.map((c) => c.name)).toEqual(['株式会社ソレカラ'])
    expect(result.current.companies[0].entries.map((e) => e.spaceId)).toEqual(['s1'])
    expect(result.current.spaceCount).toBe(1)
  })

  it('読み込み中は loading。読み込み中に毎回新しい配列を返さない', async () => {
    setup(() => undefined)
    const qc = newClient()
    const { result, rerender } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    expect(result.current.status).toBe('loading')
    const first = result.current.companies
    rerender()
    expect(result.current.companies).toBe(first)
  })

  it('全部の space の取得に失敗したら error。読み直すと取り直す', async () => {
    mine = [{ space_id: 's1', can_write: false }]
    failAccountsFor = 's1'
    const mock = setup()
    const qc = newClient()
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.status).toBe('error'))

    failAccountsFor = null
    await act(async () => {
      await result.current.retry()
    })
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.companies).toHaveLength(1)
    expect(accountCalls(mock).length).toBeGreaterThanOrEqual(2)
  })

  it('一部の space だけ失敗したときは、読めた分を出して hasError を立てる', async () => {
    failAccountsFor = 's2'
    setup()
    const qc = newClient()
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.hasError).toBe(true))
    expect(result.current.status).toBe('ready')
    expect(result.current.companies.map((c) => c.name)).toEqual(['株式会社ソレカラ'])
  })
})

describe('useCrmCompanyDetails', () => {
  it('enabled=false の間は取りに行かない', async () => {
    const mock = setup()
    const qc = newClient()
    renderHook(() => useCrmCompanyDetails(['s1', 's2'], false), { wrapper: wrap(qc) })
    await new Promise((r) => setTimeout(r, 20))
    expect(mock.calls).toHaveLength(0)
  })

  it('開くと、渡した space の商談と未完了の ToDo だけを既存のキーで読む', async () => {
    const mock = setup((call) => {
      if (call.table === 'crm_opportunities') {
        return { data: [{ id: 'o1', space_id: spaceOf(call), account_id: 'a1', is_closed: false }], error: null }
      }
      if (call.table === 'crm_activities') {
        expect(hasOp(call, 'eq')).toBe(true)
        return { data: [{ id: 't1', space_id: spaceOf(call), account_id: 'a1', is_closed: false, sobject: 'Task', activity_date: null }], error: null }
      }
      return undefined
    })
    const qc = newClient()
    const { result } = renderHook(() => useCrmCompanyDetails(['s1'], true), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.get('s1')?.isPending).toBe(false))
    expect(result.current.get('s1')?.opportunities).toHaveLength(1)
    expect(result.current.get('s1')?.openActivities).toHaveLength(1)
    expect(result.current.get('s2')).toBeUndefined()
    expect(JSON.stringify(mock.calls.map((c) => c.ops))).not.toContain('s2')
    expect(qc.getQueryData(crmQueryKeys.opportunities('s1'))).toBeDefined()
    expect(qc.getQueryData(crmQueryKeys.openActivities('s1'))).toMatchObject({ rows: [{ id: 't1' }] })
  })
})
