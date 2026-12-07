import React, { useEffect } from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, waitFor, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider, hashKey, focusManager, onlineManager } from '@tanstack/react-query'
import { PersistQueryClientProvider } from '@tanstack/react-query-persist-client'
import type { Persister, PersistedClient } from '@tanstack/react-query-persist-client'
import { makeSupabaseMock, hasOp, opArgs, type RecordedCall } from './crmSupabaseMock'
import { crmQueryKeys } from '@/lib/crm/queryKeys'
import { isListTruncated, markTruncated } from '@/lib/crm/fetchTruncated'

const mocks = vi.hoisted(() => ({
  client: null as unknown,
  enabled: true,
}))

vi.mock('@/lib/supabase/client', () => ({ createClient: () => mocks.client }))
vi.mock('@/lib/supabase/cached-auth', () => ({
  getCachedUser: async () => ({ user: { id: 'user-me' }, error: null }),
}))
vi.mock('@/lib/crm/access', async (orig) => ({
  ...(await orig<typeof import('@/lib/crm/access')>()),
  isCrmEnabledForOrg: () => mocks.enabled,
}))

import { useCrmCrossAccounts, useCrmCompanyDetails } from '@/lib/hooks/useCrmCrossAccounts'
import { useCrmCrossSpaces } from '@/lib/hooks/useCrmCrossSpaces'
import { useCrmAccessMine } from '@/lib/hooks/useCrmAccess'

const ORG = 'org-1'
type Result = { data: unknown; error: unknown }

function acc(id: string, space: string, name: string, corporate_number: string | null = null) {
  return { id, space_id: space, name, corporate_number, archived_at: null, updated_at: '2026-12-01T00:00:00Z' }
}

type SpaceRow = { id: string; name: string; org_id: string; archived_at: string | null }
let mine: Array<{ space_id: string; can_write: boolean }> = []
let spaceRows: SpaceRow[] = []
let accountsBySpace: Record<string, unknown[]> = {}
let failAccountsFor: string | null = null
let failAccountsAll = false
/** 取引先の取得をこの space だけ、resolve するまで止める */
let holdAccountsFor: Partial<Record<string, Promise<void>>> = {}
/** 自分のチェックの取得を、resolve するまで止める・失敗させる */
let holdMine: Promise<void> | null = null
let failMine = false
/** space の名前の取得を、resolve するまで止める・失敗させる */
let holdSpaces: Promise<void> | null = null
let failSpaces = false

function setup(extra?: (call: RecordedCall) => Result | Promise<Result> | undefined) {
  const mock = makeSupabaseMock((call) => {
    const x = extra?.(call)
    if (x) return x
    if (call.table === 'crm_space_access') {
      // 応答の中身は、DB を読んだ時点（止める前）の状態で決まる
      const rows = mine.map((r) => ({ ...r }))
      const hold = holdMine
      return (async () => {
        if (hold) await hold
        if (failMine) return { data: null, error: new Error('mine boom') }
        return { data: rows, error: null }
      })()
    }
    if (call.table === 'spaces') {
      const ids = (opArgs(call, 'in') ?? [])[1] as string[]
      // 応答の中身は、DB を読んだ時点（止める前）の状態で決まる
      const rows = spaceRows.filter((r) => ids.includes(r.id)).map((r) => ({ ...r }))
      const hold = holdSpaces
      return (async () => {
        if (hold) await hold
        if (failSpaces) return { data: null, error: new Error('spaces boom') }
        return { data: rows, error: null }
      })()
    }
    if (call.table === 'crm_accounts') {
      const spaceId = (opArgs(call, 'eq') as string[])[1]
      return (async () => {
        if (holdAccountsFor[spaceId]) await holdAccountsFor[spaceId]
        if (failAccountsAll || failAccountsFor === spaceId) return { data: null, error: new Error('boom') }
        return { data: accountsBySpace[spaceId] ?? [], error: null }
      })()
    }
    return { data: [], error: null }
  })
  mocks.client = mock.client
  return mock
}

function newClient(staleTime = 0) {
  return new QueryClient({ defaultOptions: { queries: { retry: false, staleTime } } })
}
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}
const spaceRow = (id: string, name: string, org_id = ORG, archived_at: string | null = null): SpaceRow => ({ id, name, org_id, archived_at })
function wrap(qc: QueryClient) {
  return function Wrapper({ children }: { children: React.ReactNode }) {
    return <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  }
}
const accountCalls = (mock: ReturnType<typeof setup>) => mock.calls.filter((c) => c.table === 'crm_accounts')
const spaceOf = (call: RecordedCall) => (call.ops.find((o) => o.op === 'eq')?.args as string[])[1]

beforeEach(() => {
  mocks.enabled = true
  spaceRows = [spaceRow('s1', '営業A'), spaceRow('s2', '営業B'), spaceRow('s3', '営業C')]
  holdAccountsFor = {}
  holdMine = null
  failMine = false
  holdSpaces = null
  failSpaces = false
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
  failAccountsAll = false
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
    spaceRows = [spaceRow('s1', '営業A'), spaceRow('s2', '営業B', 'other-org')]
    setup()
    const qc = newClient()
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.status).toBe('ready'))
    // 取得は名前を待たずに始まるが、別の組織の space の会社は出さない
    expect(result.current.companies.flatMap((c) => c.entries.map((e) => e.spaceId))).toEqual(['s1'])
    expect(result.current.spaceCount).toBe(1)
  })

  it('space の名前は、チェックの space_id 群を 1 本の select で読む。所属（space_memberships）は読まない', async () => {
    spaceRows = [spaceRow('s1', '営業A'), spaceRow('s2', '営業B', ORG, '2026-11-01T00:00:00Z')]
    const mock = setup()
    const qc = newClient()
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.status).toBe('ready'))
    const spaceCalls = mock.calls.filter((c) => c.table === 'spaces')
    expect(spaceCalls).toHaveLength(1)
    expect(opArgs(spaceCalls[0], 'in')).toEqual(['id', ['s1', 's2']])
    expect(mock.calls.some((c) => c.table === 'space_memberships')).toBe(false)
    // アーカイブ済みは手元で除く
    expect(result.current.companies.flatMap((c) => c.entries.map((e) => e.spaceId))).toEqual(['s1'])
    expect(result.current.spaceCount).toBe(1)
  })

  it('プロジェクトに所属していなくても（所属の一覧に無くても）、チェックのある space の会社は出て、権限なしにならない', async () => {
    // 所属の一覧を経由しないので、space の行（spaces の RLS で読める）だけで名前が分かる
    const mock = setup()
    const qc = newClient()
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.companies).toHaveLength(2)
    expect(mock.calls.some((c) => c.table === 'space_memberships')).toBe(false)
  })

  it('space の名前が読み込み中でも、チェックのある space の取引先の取得は始まる（名前を待たない）', async () => {
    const gate = deferred()
    const mock = setup((call) => {
      if (call.table === 'spaces') {
        return gate.promise.then(() => ({ data: spaceRows, error: null }))
      }
      return undefined
    })
    const qc = newClient()
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(accountCalls(mock).map(spaceOf).sort()).toEqual(['s1', 's2']))
    // 名前が分かるまでは読み込み中の扱いで、会社は出さない
    await waitFor(() => expect(accountCalls(mock)).toHaveLength(2))
    expect(result.current.status).toBe('loading')
    expect(result.current.companies).toEqual([])
    expect(accountCalls(mock).map(spaceOf)).not.toContain('s3')

    gate.resolve()
    await waitFor(() => expect(result.current.status).toBe('ready'))
    await waitFor(() => expect(result.current.companies).toHaveLength(2))
    // 名前が来る前に始めた取得を、取り直さない（space ごとに 1 回）
    expect(accountCalls(mock).map(spaceOf).sort()).toEqual(['s1', 's2'])
  })

  it('先に取得を始めた space が、名前が来たらアーカイブ済みだったとき、その会社は出さない', async () => {
    spaceRows = [spaceRow('s1', '営業A'), spaceRow('s2', '営業B', ORG, '2026-11-01T00:00:00Z')]
    const gate = deferred()
    const mock = setup((call) => {
      if (call.table === 'spaces') return gate.promise.then(() => ({ data: spaceRows, error: null }))
      return undefined
    })
    const qc = newClient()
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(accountCalls(mock)).toHaveLength(2))
    gate.resolve()
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.companies.map((c) => c.name)).toEqual(['株式会社ソレカラ'])
    expect(result.current.companies[0].entries.map((e) => e.spaceId)).toEqual(['s1'])
    expect(result.current.spaceCount).toBe(1)
  })

  it('許可リストにない組織では、space の名前も所属も取りに行かない', async () => {
    mocks.enabled = false
    const mock = setup()
    const qc = newClient()
    renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await new Promise((r) => setTimeout(r, 20))
    expect(mock.calls).toHaveLength(0)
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

describe('useCrmCrossAccounts — 取り消されたチェックを復元したキャッシュから出さない', () => {
  function seedStale(qc: QueryClient) {
    // 別の端末で s2・s3 のチェックを取り消す前に、IndexedDB へ保存された手元の値
    // 復元された値の時刻は保存した時のもの（今ではない）
    const savedAt = Date.now() - 60 * 60_000
    qc.setQueryData(
      crmQueryKeys.accessMine(ORG),
      [
        { space_id: 's1', can_write: false },
        { space_id: 's2', can_write: true },
        { space_id: 's3', can_write: true },
      ],
      { updatedAt: savedAt }
    )
    qc.setQueryData(crmQueryKeys.accounts('s3'), accountsBySpace.s3, { updatedAt: savedAt })
  }

  it('チェックの取得が 1 回成功するまでは、復元したチェックと取引先の会社を出さず loading（取引先も取りに行かない）', async () => {
    mine = [{ space_id: 's1', can_write: false }]
    const gate = deferred()
    holdMine = gate.promise
    const mock = setup()
    const qc = newClient(Infinity)
    seedStale(qc)
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })

    await new Promise((r) => setTimeout(r, 30))
    expect(result.current.status).toBe('loading')
    expect(result.current.companies).toEqual([])
    expect(accountCalls(mock)).toHaveLength(0)

    gate.resolve()
    await waitFor(() => expect(result.current.status).toBe('ready'))
    // 取り消されたチェックの space は、キャッシュに取引先が残っていても出さない
    expect(result.current.companies.flatMap((c) => c.entries.map((e) => e.spaceId))).toEqual(['s1'])
    expect(JSON.stringify(result.current.companies)).not.toContain('秘密の会社')
    expect(result.current.spaceCount).toBe(1)
  })

  it('開いたあとのチェックの取得が失敗したら error。古いチェックの会社は出さない', async () => {
    failMine = true
    const mock = setup()
    const qc = newClient(Infinity)
    seedStale(qc)
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.status).toBe('error'))
    expect(result.current.companies).toEqual([])
    expect(accountCalls(mock)).toHaveLength(0)

    // 読み直して成功すれば、新しいチェックで表示する
    failMine = false
    await act(async () => {
      await result.current.retry()
    })
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.spaceCount).toBe(2)
  })

  it('取り消しで 0 件になったら、復元したチェックがあっても noAccess', async () => {
    mine = []
    setup()
    const qc = newClient(Infinity)
    seedStale(qc)
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.status).toBe('noAccess'))
    expect(result.current.companies).toEqual([])
  })
})

describe('useCrmCrossAccounts — 開いたあとに復元されたキャッシュ', () => {
  const STALE_AT = () => Date.now() - 60 * 60_000
  const staleMine = [
    { space_id: 's1', can_write: false },
    { space_id: 's2', can_write: true },
    { space_id: 's3', can_write: true },
  ]

  it('開いたあとに復元（保存時の古い時刻）が入っても、取得が成功するまで確認済みにしない（会社も取引先の取得も出さない）', async () => {
    mine = [{ space_id: 's1', can_write: false }]
    const gate = deferred()
    holdMine = gate.promise
    const mock = setup()
    const qc = newClient(Infinity)
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await new Promise((r) => setTimeout(r, 20))

    // 本番の PersistQueryClientProvider: 開いたあとで IndexedDB の値が入る（取得は止まったまま）
    act(() => {
      qc.setQueryData(crmQueryKeys.accessMine(ORG), staleMine, { updatedAt: STALE_AT() })
      qc.setQueryData(crmQueryKeys.accounts('s3'), accountsBySpace.s3, { updatedAt: STALE_AT() })
    })
    await new Promise((r) => setTimeout(r, 30))
    expect(result.current.status).toBe('loading')
    expect(result.current.companies).toEqual([])
    expect(accountCalls(mock)).toHaveLength(0)

    gate.resolve()
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.companies.flatMap((c) => c.entries.map((e) => e.spaceId))).toEqual(['s1'])
    expect(JSON.stringify(result.current.companies)).not.toContain('秘密の会社')
    expect(accountCalls(mock).map(spaceOf)).toEqual(['s1'])
  })

  it('開いたあとに復元が入り、取得が失敗したら error（古いチェックの会社は出さない）', async () => {
    failMine = true
    const gate = deferred()
    holdMine = gate.promise
    const mock = setup()
    const qc = newClient(Infinity)
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await new Promise((r) => setTimeout(r, 20))
    act(() => {
      qc.setQueryData(crmQueryKeys.accessMine(ORG), staleMine, { updatedAt: STALE_AT() })
    })
    gate.resolve()
    await waitFor(() => expect(result.current.status).toBe('error'))
    expect(result.current.companies).toEqual([])
    expect(accountCalls(mock)).toHaveLength(0)
  })

  it('組織を切り替えたら、切り替え先の復元したチェックは信じず、取り直しが成功してから出す', async () => {
    mine = [{ space_id: 's1', can_write: false }]
    const mock = setup()
    const qc = newClient(Infinity)
    const { result, rerender } = renderHook(({ org }) => useCrmCrossAccounts(org), {
      wrapper: wrap(qc),
      initialProps: { org: ORG },
    })
    await waitFor(() => expect(result.current.status).toBe('ready'))

    // 別の組織。そちらは保存時の古いチェックが手元にある
    qc.setQueryData(crmQueryKeys.accessMine('org-2'), staleMine, { updatedAt: STALE_AT() })
    mine = [{ space_id: 's2', can_write: true }]
    spaceRows = [spaceRow('s1', '営業A'), spaceRow('s2', '営業B', 'org-2')]
    rerender({ org: 'org-2' })
    await waitFor(() => expect(result.current.spaceCount).toBe(1))
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(new Set(result.current.companies.flatMap((c) => c.entries.map((e) => e.spaceId)))).toEqual(new Set(['s2']))
    expect(accountCalls(mock).map(spaceOf).sort()).toEqual(['s1', 's2'])
  })
})

describe('useCrmCrossAccounts — 開いたままチェックが変わったとき', () => {
  const spacesOf = (r: { current: ReturnType<typeof useCrmCrossAccounts> }) =>
    Array.from(new Set(r.current.companies.flatMap((c) => c.entries.map((e) => e.spaceId)))).sort()

  it('取引先のキャッシュが新しくても、フォーカス復帰相当の取り直しでチェックが消えたら、その space の会社が一覧から消える', async () => {
    const mock = setup()
    const qc = newClient(Infinity)
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.status).toBe('ready'))
    await waitFor(() => expect(spacesOf(result)).toEqual(['s1', 's2']))
    const calls = accountCalls(mock).length

    mine = [{ space_id: 's1', can_write: false }] // s2 のチェックを取り消された
    await act(async () => {
      await qc.refetchQueries({ queryKey: crmQueryKeys.accessMine(ORG) })
    })
    await waitFor(() => expect(spacesOf(result)).toEqual(['s1']))
    expect(JSON.stringify(result.current.companies)).not.toContain('ヤマダ商事')
    expect(result.current.spaceCount).toBe(1)
    expect(accountCalls(mock)).toHaveLength(calls) // 取引先は取り直さない（キャッシュは新しい）
  })

  it('チェックが増えたら、その space の会社が追加される', async () => {
    setup()
    const qc = newClient(Infinity)
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(spacesOf(result)).toEqual(['s1', 's2']))

    mine = [...mine, { space_id: 's3', can_write: false }]
    await act(async () => {
      await qc.refetchQueries({ queryKey: crmQueryKeys.accessMine(ORG) })
    })
    await waitFor(() => expect(spacesOf(result)).toEqual(['s1', 's2', 's3']))
    expect(JSON.stringify(result.current.companies)).toContain('秘密の会社')
  })

  it('チェックがすべて消えたら noAccess になる', async () => {
    setup()
    const qc = newClient(Infinity)
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(spacesOf(result)).toEqual(['s1', 's2']))

    mine = []
    await act(async () => {
      await qc.refetchQueries({ queryKey: crmQueryKeys.accessMine(ORG) })
    })
    await waitFor(() => expect(result.current.status).toBe('noAccess'))
    expect(result.current.companies).toEqual([])
  })

  it('取り直しが失敗したときは、手元の確認済みの対象のまま（失敗でチェックを消さない）', async () => {
    setup()
    const qc = newClient(Infinity)
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(spacesOf(result)).toEqual(['s1', 's2']))

    failMine = true
    await act(async () => {
      await qc.refetchQueries({ queryKey: crmQueryKeys.accessMine(ORG) })
    })
    await new Promise((r) => setTimeout(r, 40))
    expect(spacesOf(result)).toEqual(['s1', 's2'])
  })
})

describe('useCrmCrossAccounts — 権限の再確認の失敗（codex 11 回目）', () => {
  const idsOf = (r: { current: ReturnType<typeof useCrmCrossAccounts> }) =>
    Array.from(new Set(r.current.companies.flatMap((c) => c.entries.map((e) => e.spaceId)))).sort()
  const blur = async () => {
    await act(async () => {
      focusManager.setFocused(false)
      focusManager.setFocused(true)
    })
  }

  it('確認に成功したあと、フォーカス復帰の再確認だけが失敗したら、一覧は残したまま mineStatus が failed になる（初回の失敗とは別）', async () => {
    setup()
    const qc = newClient(Infinity)
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(idsOf(result)).toEqual(['s1', 's2']))
    expect(result.current.mineStatus).not.toBe('failed')

    failMine = true
    await blur()
    await waitFor(() => expect(result.current.mineStatus).toBe('failed'))
    expect(result.current.status).toBe('ready') // 初回確認の失敗（error）ではない
    expect(idsOf(result)).toEqual(['s1', 's2']) // 一覧は残す
  })

  it('読み直すで権限（mine）も取り直し、チェックが消えていれば該当の行が外れ、案内も消える', async () => {
    const mock = setup()
    const qc = newClient(Infinity)
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(idsOf(result)).toEqual(['s1', 's2']))

    mine = [{ space_id: 's1', can_write: false }] // s2 のチェックを取り消された
    failMine = true
    await blur()
    await waitFor(() => expect(result.current.mineStatus).toBe('failed'))
    expect(idsOf(result)).toEqual(['s1', 's2']) // 復帰時の取得だけ失敗したので、古い一覧のまま

    failMine = false
    const before = mock.calls.filter((c) => c.table === 'crm_space_access').length
    await act(async () => {
      await result.current.retry()
    })
    await waitFor(() => expect(idsOf(result)).toEqual(['s1']))
    expect(mock.calls.filter((c) => c.table === 'crm_space_access').length).toBeGreaterThan(before)
    expect(result.current.mineStatus).not.toBe('failed')
  })
})

describe('useCrmCrossAccounts — チェック 0 件のあとの再確認の失敗（codex 12 回目）', () => {
  it('前回の確認がチェック 0 件でも、再確認の失敗は mineStatus が failed（status は noAccess のまま）。読み直しでチェックが取れたら一覧に切り替わる', async () => {
    setup()
    mine = []
    const qc = newClient(Infinity)
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.status).toBe('noAccess'))

    failMine = true
    await act(async () => {
      focusManager.setFocused(false)
      focusManager.setFocused(true)
    })
    await waitFor(() => expect(result.current.mineStatus).toBe('failed'))
    expect(result.current.status).toBe('noAccess')

    failMine = false
    mine = [
      { space_id: 's1', can_write: false },
      { space_id: 's2', can_write: true },
    ]
    await act(async () => {
      await result.current.retry()
    })
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.mineStatus).not.toBe('failed')
    expect(result.current.companies.length).toBeGreaterThan(0)
  })
})

describe('useCrmCrossAccounts — チェック 0 件から読み直している間（codex 13 回目）', () => {
  const failRecheck = async (qc: QueryClient, result: { current: ReturnType<typeof useCrmCrossAccounts> }) => {
    await waitFor(() => expect(result.current.status).toBe('noAccess'))
    failMine = true
    await act(async () => {
      focusManager.setFocused(false)
      focusManager.setFocused(true)
    })
    await waitFor(() => expect(result.current.mineStatus).toBe('failed'))
    failMine = false
  }

  it('読み直しの応答を保留している間は 確認中（mineStatus が checking）。応答でチェックありになったら一覧に切り替わる', async () => {
    setup()
    mine = []
    const qc = newClient(Infinity)
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await failRecheck(qc, result)
    expect(result.current.mineStatus).toBe('failed')

    mine = [
      { space_id: 's1', can_write: false },
      { space_id: 's2', can_write: true },
    ]
    const gate = deferred()
    holdMine = gate.promise
    await act(async () => {
      await result.current.retry()
    })
    await waitFor(() => expect(result.current.mineStatus).toBe('checking'))
    expect(result.current.status).toBe('noAccess') // まだ「権限がある」とも「ない」とも確定していない

    holdMine = null
    gate.resolve()
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.mineStatus).toBe('confirmed')
  })

  it('読み直し中にフォーカス復帰して、直前の応答が届いても確認中のまま（今の epoch の取得が返るまで「権限がありません」にしない）', async () => {
    setup()
    mine = []
    const qc = newClient(Infinity)
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await failRecheck(qc, result)

    // 読み直し（A）。A の応答はチェック 0 件のまま（古い応答）。止めておく
    const gateA = deferred()
    holdMine = gateA.promise
    await act(async () => {
      await result.current.retry()
    })
    await waitFor(() => expect(result.current.mineStatus).toBe('checking'))

    // フォーカス復帰（B）。その間に権限が付いた。B も止めておく
    mine = [
      { space_id: 's1', can_write: false },
      { space_id: 's2', can_write: true },
    ]
    const gateB = deferred()
    holdMine = gateB.promise
    await act(async () => {
      focusManager.setFocused(false)
      focusManager.setFocused(true)
    })
    // 直前（A）の応答が届く
    await act(async () => {
      gateA.resolve()
    })
    await new Promise((r) => setTimeout(r, 40))
    expect(result.current.mineStatus).toBe('checking')
    expect(result.current.status).toBe('noAccess')

    // フォーカス後の取得（B）が返って、一覧に切り替わる
    holdMine = null
    gateB.resolve()
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.mineStatus).toBe('confirmed')
  })

  it('オフラインで読み直しが paused の間は mineStatus が paused。再接続して成功しても 0 件ならそのまま noAccess（確認中は消える）', async () => {
    setup()
    mine = []
    const qc = newClient(Infinity)
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await failRecheck(qc, result)

    onlineManager.setOnline(false)
    try {
      await act(async () => {
        await result.current.retry()
      })
      await waitFor(() => expect(result.current.mineStatus).toBe('paused'))
    } finally {
      await act(async () => {
        onlineManager.setOnline(true)
      })
    }
    await waitFor(() => expect(result.current.mineStatus).toBe('confirmed'))
    expect(result.current.status).toBe('noAccess')
  })

  it('読み直しがまた失敗したら、確認中を終えて mineStatus が failed に戻る', async () => {
    setup()
    mine = []
    const qc = newClient(Infinity)
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await failRecheck(qc, result)
    failMine = true
    await act(async () => {
      await result.current.retry()
    })
    await waitFor(() => expect(result.current.mineStatus).toBe('failed'))
  })
})

describe('useCrmCrossAccounts — 権限の状態は今の epoch だけで決める（codex 15 回目）', () => {
  const blur = async () => {
    await act(async () => {
      focusManager.setFocused(false)
      focusManager.setFocused(true)
    })
  }

  it('前回の確認が 0 件・再確認に失敗したあと、フォーカス復帰して新しい応答を待つ間は checking。0 件の成功応答が返って初めて confirmed（権限なし）', async () => {
    setup()
    mine = []
    const qc = newClient(Infinity)
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.status).toBe('noAccess'))
    failMine = true
    await blur()
    await waitFor(() => expect(result.current.mineStatus).toBe('failed'))
    failMine = false

    const gate = deferred()
    holdMine = gate.promise
    await blur() // 手動の読み直しではなくフォーカス復帰
    await waitFor(() => expect(result.current.mineStatus).toBe('checking'))
    expect(result.current.status).toBe('noAccess')

    holdMine = null
    gate.resolve()
    await waitFor(() => expect(result.current.mineStatus).toBe('confirmed'))
    expect(result.current.status).toBe('noAccess')
  })

  it('同じ状況でオフラインなら paused', async () => {
    setup()
    mine = []
    const qc = newClient(Infinity)
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.status).toBe('noAccess'))
    failMine = true
    await blur()
    await waitFor(() => expect(result.current.mineStatus).toBe('failed'))
    failMine = false

    onlineManager.setOnline(false)
    try {
      await blur()
      await waitFor(() => expect(result.current.mineStatus).toBe('paused'))
    } finally {
      await act(async () => {
        onlineManager.setOnline(true)
      })
    }
    await waitFor(() => expect(result.current.mineStatus).toBe('confirmed'))
  })

  it('確認済みの権限がまだ無い（初回の失敗）あと、オフラインで読み直すと、status は loading で mineStatus は paused', async () => {
    setup()
    failMine = true
    const qc = newClient(Infinity)
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.status).toBe('error'))
    expect(result.current.mineStatus).toBe('failed')
    failMine = false

    onlineManager.setOnline(false)
    try {
      await act(async () => {
        await result.current.retry()
      })
      await waitFor(() => expect(result.current.mineStatus).toBe('paused'))
      expect(result.current.status).toBe('loading')
    } finally {
      await act(async () => {
        onlineManager.setOnline(true)
      })
    }
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.mineStatus).toBe('confirmed')
  })

  it('一覧がある画面では、フォーカス復帰の確認中も一覧のまま（直前の確認済みの表）。mineStatus だけ checking になる', async () => {
    setup()
    const qc = newClient(Infinity)
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.status).toBe('ready'))
    const gate = deferred()
    holdMine = gate.promise
    await blur()
    await waitFor(() => expect(result.current.mineStatus).toBe('checking'))
    expect(result.current.status).toBe('ready')
    expect(result.current.companies.length).toBeGreaterThan(0)
    holdMine = null
    gate.resolve()
    await waitFor(() => expect(result.current.mineStatus).toBe('confirmed'))
  })
})

describe('useCrmCrossAccounts — 権限の取得中は確認中として扱う（codex 16 回目）', () => {
  const reconnect = async () => {
    await act(async () => {
      onlineManager.setOnline(false)
    })
    await act(async () => {
      onlineManager.setOnline(true)
    })
  }
  const blur = async () => {
    await act(async () => {
      focusManager.setFocused(false)
      focusManager.setFocused(true)
    })
  }

  it('権限 0 件の画面で、再接続の自動の再取得が応答待ちの間は checking（noAccess の確定ではない）。応答で confirmed', async () => {
    setup()
    mine = []
    const qc = newClient(0)
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.status).toBe('noAccess'))
    await waitFor(() => expect(result.current.mineStatus).toBe('confirmed'))

    const gate = deferred()
    holdMine = gate.promise
    await reconnect()
    await waitFor(() => expect(result.current.mineStatus).toBe('checking'))
    expect(result.current.status).toBe('noAccess')

    holdMine = null
    gate.resolve()
    await waitFor(() => expect(result.current.mineStatus).toBe('confirmed'))
  })

  it('前回の再確認の失敗が残っていても、再接続の再取得中は failed を引きずらず checking。応答で confirmed', async () => {
    setup()
    const qc = newClient(0)
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.status).toBe('ready'))
    failMine = true
    await blur()
    await waitFor(() => expect(result.current.mineStatus).toBe('failed'))
    failMine = false

    const gate = deferred()
    holdMine = gate.promise
    await reconnect()
    await waitFor(() => expect(result.current.mineStatus).toBe('checking'))
    expect(result.current.status).toBe('ready')

    holdMine = null
    gate.resolve()
    await waitFor(() => expect(result.current.mineStatus).toBe('confirmed'))
  })

  it('初回の確認の失敗（error 画面）も mineStatus から決まる。再接続の再取得中は error ではなく loading・checking', async () => {
    setup()
    failMine = true
    const qc = newClient(0)
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.status).toBe('error'))
    expect(result.current.mineStatus).toBe('failed')
    failMine = false

    const gate = deferred()
    holdMine = gate.promise
    await reconnect()
    await waitFor(() => expect(result.current.mineStatus).toBe('checking'))
    expect(result.current.status).toBe('loading')

    holdMine = null
    gate.resolve()
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.mineStatus).toBe('confirmed')
  })
})

describe('useCrmCrossAccounts — 再接続でも epoch を進める・プロジェクト情報の取得中は失敗画面を出さない（codex 17 回目）', () => {
  const TWO_MIN = 2 * 60 * 1000
  const reconnect = async () => {
    await act(async () => {
      onlineManager.setOnline(false)
    })
    await act(async () => {
      onlineManager.setOnline(true)
    })
  }
  const idsOf = (r: { current: ReturnType<typeof useCrmCrossAccounts> }) =>
    Array.from(new Set(r.current.companies.flatMap((c) => c.entries.map((e) => e.spaceId)))).sort()

  it('本番と同じ staleTime（2 分）でも、確認直後の再接続で権限を取り直し、チェックが外れたプロジェクトの行が消える', async () => {
    const mock = setup()
    const qc = newClient(TWO_MIN)
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(idsOf(result)).toEqual(['s1', 's2']))
    await waitFor(() => expect(result.current.mineStatus).toBe('confirmed'))
    const before = mock.calls.filter((c) => c.table === 'crm_space_access').length

    mine = [{ space_id: 's1', can_write: false }] // s2 のチェックを取り消された
    await reconnect()
    await waitFor(() => expect(idsOf(result)).toEqual(['s1']))
    // 再接続 1 回で取り直すのは 1 回（二重に取らない）
    expect(mock.calls.filter((c) => c.table === 'crm_space_access').length).toBe(before + 1)
  })

  it('再接続の再取得が応答待ちの間は、今の epoch の成功までは confirmed にならない（checking）', async () => {
    setup()
    const qc = newClient(TWO_MIN)
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.mineStatus).toBe('confirmed'))
    await waitFor(() => expect(result.current.status).toBe('ready'))

    const gate = deferred()
    holdMine = gate.promise
    await reconnect()
    await waitFor(() => expect(result.current.mineStatus).toBe('checking'))
    holdMine = null
    gate.resolve()
    await waitFor(() => expect(result.current.mineStatus).toBe('confirmed'))
  })

  it('プロジェクト情報の取得に失敗した画面（error）から再接続して再取得を保留している間は、error ではなく loading。応答で一覧', async () => {
    setup()
    failSpaces = true
    const qc = newClient(TWO_MIN)
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.status).toBe('error'))
    failSpaces = false

    const gate = deferred()
    holdSpaces = gate.promise
    await reconnect()
    await waitFor(() => expect(result.current.status).toBe('loading'))

    holdSpaces = null
    gate.resolve()
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(idsOf(result)).toEqual(['s1', 's2'])
  })

  it('プロジェクト情報の取得がオフラインで保留中の間は spacesPaused。status は loading で、再接続で一覧になる', async () => {
    setup()
    const qc = newClient(TWO_MIN)
    const gate = deferred()
    holdSpaces = gate.promise
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.mineStatus).toBe('confirmed'))
    await act(async () => {
      onlineManager.setOnline(false)
    })
    try {
      // 取得中のものはそのまま、これから始まる取得が保留になるよう、いったん応答させて取り直す
      holdSpaces = null
      gate.resolve()
      await act(async () => {
        focusManager.setFocused(false)
        focusManager.setFocused(true)
      })
      await waitFor(() => expect(result.current.spacesPaused).toBe(true))
      expect(result.current.status).not.toBe('error')
    } finally {
      await act(async () => {
        onlineManager.setOnline(true)
      })
    }
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.spacesPaused).toBe(false)
  })

  it('確認済みのプロジェクト情報があれば、再取得が失敗していても取得中は一覧を出したまま（失敗画面にしない）', async () => {
    setup()
    const qc = newClient(TWO_MIN)
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.status).toBe('ready'))
    failSpaces = true
    await act(async () => {
      focusManager.setFocused(false)
      focusManager.setFocused(true)
    })
    await waitFor(() => expect(result.current.status).toBe('error'))
    failSpaces = false

    const gate = deferred()
    holdSpaces = gate.promise
    await reconnect()
    await waitFor(() => expect(result.current.status).not.toBe('error'))
    expect(idsOf(result)).toEqual(['s1', 's2'])

    holdSpaces = null
    gate.resolve()
    await waitFor(() => expect(result.current.status).toBe('ready'))
  })
})

describe('useCrmCrossAccounts — 再接続の二重取得をなくす（codex 18 回目）', () => {
  it('オフラインで初めて開く→paused→再接続: 権限の取得は 1 回だけで、その応答で確認済みになる', async () => {
    const mock = setup()
    const qc = newClient(2 * 60 * 1000)
    onlineManager.setOnline(false)
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    try {
      await waitFor(() => expect(result.current.mineStatus).toBe('paused'))
      expect(mock.calls.filter((c) => c.table === 'crm_space_access').length).toBe(0)
    } finally {
      await act(async () => {
        onlineManager.setOnline(true)
      })
    }
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.mineStatus).toBe('confirmed')
    expect(mock.calls.filter((c) => c.table === 'crm_space_access').length).toBe(1)
  })

  it('LeftNav 相当の購読（useCrmCrossSpaces）が同居していて、stale のキャッシュで再接続: 同じキーの space 取得は 1 回だけで、一覧が確認済みになる', async () => {
    const mock = setup()
    const qc = newClient(0)
    const { result } = renderHook(
      () => ({ cross: useCrmCrossAccounts(ORG), nav: useCrmCrossSpaces(ORG, ['s1', 's2'], true) }),
      { wrapper: wrap(qc) }
    )
    await waitFor(() => expect(result.current.cross.status).toBe('ready'))
    await waitFor(() => expect(result.current.cross.mineStatus).toBe('confirmed'))
    const spacesBefore = mock.calls.filter((c) => c.table === 'spaces').length
    const mineBefore = mock.calls.filter((c) => c.table === 'crm_space_access').length

    await act(async () => {
      onlineManager.setOnline(false)
    })
    await act(async () => {
      onlineManager.setOnline(true)
    })
    await waitFor(() => expect(mock.calls.filter((c) => c.table === 'crm_space_access').length).toBeGreaterThan(mineBefore))
    await waitFor(() => expect(result.current.cross.mineStatus).toBe('confirmed'))
    await waitFor(() => expect(result.current.cross.status).toBe('ready'))
    expect(result.current.cross.spaceCount).toBe(2)
    expect(mock.calls.filter((c) => c.table === 'spaces').length).toBe(spacesBefore + 1)
    expect(mock.calls.filter((c) => c.table === 'crm_space_access').length).toBe(mineBefore + 1)
  })
})

describe('useCrmCrossAccounts — 再接続後に先に終わった取得を使い、再送しない（codex 19 回目）', () => {
  // 再接続後の応答が、横断画面の effect（act の終わりで走る）より先に終わる状況を作る
  const reconnectWithResponseFirst = async () => {
    await act(async () => {
      onlineManager.setOnline(false)
    })
    await act(async () => {
      onlineManager.setOnline(true)
      await new Promise((r) => setTimeout(r, 50))
    })
  }
  const count = (mock: ReturnType<typeof setup>, table: string) => mock.calls.filter((c) => c.table === table).length

  it('オフラインで初めて開き、再接続後の応答が先に終わっても、権限の取得は 1 回だけ', async () => {
    const mock = setup()
    const qc = newClient(2 * 60 * 1000)
    onlineManager.setOnline(false)
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.mineStatus).toBe('paused'))
    await act(async () => {
      onlineManager.setOnline(true)
      await new Promise((r) => setTimeout(r, 50))
    })
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.mineStatus).toBe('confirmed')
    expect(count(mock, 'crm_space_access')).toBe(1)
  })

  it('LeftNav 相当の権限取得（useCrmAccessMine）が同居していて、再接続後の応答が先に終わっても、権限の取得は再接続 1 回につき 1 回', async () => {
    const mock = setup()
    const qc = newClient(0)
    const { result } = renderHook(
      () => ({ cross: useCrmCrossAccounts(ORG), nav: useCrmAccessMine(ORG) }),
      { wrapper: wrap(qc) }
    )
    await waitFor(() => expect(result.current.cross.status).toBe('ready'))
    await waitFor(() => expect(result.current.cross.mineStatus).toBe('confirmed'))
    const before = count(mock, 'crm_space_access')

    await reconnectWithResponseFirst()
    await waitFor(() => expect(result.current.cross.mineStatus).toBe('confirmed'))
    expect(count(mock, 'crm_space_access')).toBe(before + 1)
  })

  it('LeftNav 相当のプロジェクト情報取得（useCrmCrossSpaces）が同居していて、再接続後の応答が先に終わっても、取得は再接続 1 回につき 1 回', async () => {
    const mock = setup()
    const qc = newClient(0)
    const { result } = renderHook(
      () => ({ cross: useCrmCrossAccounts(ORG), nav: useCrmCrossSpaces(ORG, ['s1', 's2'], true) }),
      { wrapper: wrap(qc) }
    )
    await waitFor(() => expect(result.current.cross.status).toBe('ready'))
    await waitFor(() => expect(result.current.cross.mineStatus).toBe('confirmed'))
    const spacesBefore = count(mock, 'spaces')

    await reconnectWithResponseFirst()
    await waitFor(() => expect(result.current.cross.status).toBe('ready'))
    expect(count(mock, 'spaces')).toBe(spacesBefore + 1)
  })
})

describe('useCrmCrossAccounts — space の名前（アーカイブ）の再確認', () => {
  const spacesOf = (r: { current: ReturnType<typeof useCrmCrossAccounts> }) =>
    Array.from(new Set(r.current.companies.flatMap((c) => c.entries.map((e) => e.spaceId)))).sort()
  const crossKey = () => crmQueryKeys.crossSpaces(ORG, ['s1', 's2'])
  const seedFresh = (qc: QueryClient) => {
    qc.setQueryData(crmQueryKeys.accessMine(ORG), mine)
    qc.setQueryData(crossKey(), [spaceRow('s1', '営業A'), spaceRow('s2', '営業B')]) // アーカイブ前の表（新しい）
  }
  const blur = async () => {
    await act(async () => {
      focusManager.setFocused(false)
      focusManager.setFocused(true)
    })
  }

  it('キャッシュが新しい状態で開いても、取り直しの応答でアーカイブ済みになった space の会社は消える', async () => {
    spaceRows = [spaceRow('s1', '営業A'), spaceRow('s2', '営業B', ORG, '2026-12-01T00:00:00Z')]
    const mock = setup()
    const qc = newClient(Infinity)
    seedFresh(qc)
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.status).toBe('ready'))
    await waitFor(() => expect(spacesOf(result)).toEqual(['s1']))
    expect(mock.calls.filter((c) => c.table === 'spaces').length).toBeGreaterThan(0)
  })

  it('取り直しが失敗したら（キャッシュが残っていても）error。読み直すと space の名前も取り直して ready に戻る', async () => {
    failSpaces = true
    setup()
    const qc = newClient(Infinity)
    seedFresh(qc)
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.status).toBe('error'))

    failSpaces = false
    spaceRows = [spaceRow('s1', '営業A'), spaceRow('s2', '営業B', ORG, '2026-12-01T00:00:00Z')]
    await act(async () => {
      await result.current.retry()
    })
    await waitFor(() => expect(result.current.status).toBe('ready'))
    await waitFor(() => expect(spacesOf(result)).toEqual(['s1']))
  })

  it('フォーカス復帰で、別のタブでアーカイブした space の会社が消える。取り直しが失敗したら error', async () => {
    setup()
    const qc = newClient(Infinity)
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(spacesOf(result)).toEqual(['s1', 's2']))

    spaceRows = [spaceRow('s1', '営業A'), spaceRow('s2', '営業B', ORG, '2026-12-01T00:00:00Z')]
    await blur()
    await waitFor(() => expect(spacesOf(result)).toEqual(['s1']))

    failSpaces = true
    await blur()
    await waitFor(() => expect(result.current.status).toBe('error'))
  })

  it('チェックの増減で space の名前のキーが変わっても、一覧は消えない。新しい space の会社は名前が取れてから出る', async () => {
    setup()
    const qc = newClient(Infinity)
    const history: number[] = []
    const { result } = renderHook(
      () => {
        const r = useCrmCrossAccounts(ORG)
        history.push(r.companies.length)
        return r
      },
      { wrapper: wrap(qc) }
    )
    await waitFor(() => expect(spacesOf(result)).toEqual(['s1', 's2']))
    const settled = history.length

    const gate = deferred()
    holdSpaces = gate.promise // 新しい組み合わせの名前の取得を止める
    mine = [...mine, { space_id: 's3', can_write: false }]
    await act(async () => {
      await qc.refetchQueries({ queryKey: crmQueryKeys.accessMine(ORG) })
    })
    await new Promise((r) => setTimeout(r, 60))
    expect(result.current.status).toBe('ready')
    expect(spacesOf(result)).toEqual(['s1', 's2']) // 前の表の space だけで描く（s3 はまだ出さない）
    expect(history.slice(settled).every((n) => n > 0)).toBe(true)

    holdSpaces = null
    gate.resolve()
    await waitFor(() => expect(spacesOf(result)).toEqual(['s1', 's2', 's3']))
    expect(history.slice(settled).every((n) => n > 0)).toBe(true)
  })

  it('チェックが別の space に入れ替わって名前を待つ間は、noAccess にならない', async () => {
    setup()
    const qc = newClient(Infinity)
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(spacesOf(result)).toEqual(['s1', 's2']))

    const gate = deferred()
    holdSpaces = gate.promise
    mine = [{ space_id: 's3', can_write: false }]
    await act(async () => {
      await qc.refetchQueries({ queryKey: crmQueryKeys.accessMine(ORG) })
    })
    await new Promise((r) => setTimeout(r, 60))
    expect(result.current.status).toBe('loading')

    holdSpaces = null
    gate.resolve()
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(spacesOf(result)).toEqual(['s3'])
  })
})

describe('useCrmCrossAccounts — きっかけより前に始まった取得は確認にしない', () => {
  const spacesOf = (r: { current: ReturnType<typeof useCrmCrossAccounts> }) =>
    Array.from(new Set(r.current.companies.flatMap((c) => c.entries.map((e) => e.spaceId)))).sort()
  const archivedS2 = () => [spaceRow('s1', '営業A'), spaceRow('s2', '営業B', ORG, '2026-12-01T00:00:00Z')]

  it('LeftNav が先に始めた取得（未アーカイブの応答）が進行中でも、横断画面を開いたら取り直す。古い応答では会社を出さない', async () => {
    setup()
    const qc = newClient(Infinity)
    const gate = deferred()
    holdSpaces = gate.promise
    // LeftNav: 先に space の名前の取得を始め、応答を保留する（この時点の DB は s2 が未アーカイブ）
    renderHook(() => useCrmCrossSpaces(ORG, ['s1', 's2'], true), { wrapper: wrap(qc) })
    await waitFor(() => expect(qc.isFetching({ queryKey: crmQueryKeys.crossSpacesAll })).toBe(1))

    holdSpaces = null
    spaceRows = archivedS2() // そのあと s2 がアーカイブされた
    const seen: string[][] = []
    const { result } = renderHook(
      () => {
        const r = useCrmCrossAccounts(ORG)
        seen.push(Array.from(new Set(r.companies.flatMap((c) => c.entries.map((e) => e.spaceId)))))
        return r
      },
      { wrapper: wrap(qc) }
    )
    await waitFor(() => expect(spacesOf(result)).toEqual(['s1']))
    gate.resolve() // 古い応答（未アーカイブ）が、あとから返る
    await new Promise((r) => setTimeout(r, 60))
    expect(spacesOf(result)).toEqual(['s1'])
    expect(seen.flat()).not.toContain('s2')
  })

  it('フォーカス復帰の前に始まった取得が進行中でも、フォーカス復帰で取り直す。古い応答は採用しない', async () => {
    setup()
    const qc = newClient(Infinity)
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(spacesOf(result)).toEqual(['s1', 's2']))

    const gate = deferred()
    holdSpaces = gate.promise
    act(() => {
      void qc.refetchQueries({ queryKey: crmQueryKeys.crossSpacesAll }) // フォーカス復帰の前から進行中の取得（未アーカイブ）
    })
    await waitFor(() => expect(qc.isFetching({ queryKey: crmQueryKeys.crossSpacesAll })).toBe(1))
    holdSpaces = null
    spaceRows = archivedS2()
    await act(async () => {
      focusManager.setFocused(false)
      focusManager.setFocused(true)
    })
    await waitFor(() => expect(spacesOf(result)).toEqual(['s1']))
    gate.resolve()
    await new Promise((r) => setTimeout(r, 60))
    expect(spacesOf(result)).toEqual(['s1'])
  })

  it('復元後に LeftNav が始めた権限の取得を待って確認に使う。LeftNav と同時に開いても crm_space_access は 1 回', async () => {
    const mock = setup()
    const qc = newClient(0)
    qc.setQueryData(crmQueryKeys.accessMine(ORG), mine) // 古い（stale な）権限キャッシュ
    const { result } = renderHook(
      () => {
        useCrmAccessMine(ORG) // LeftNav（自動取得に任せる）
        return useCrmCrossAccounts(ORG)
      },
      { wrapper: wrap(qc) }
    )
    await waitFor(() => expect(result.current.status).toBe('ready'))
    await new Promise((r) => setTimeout(r, 60))
    expect(mock.calls.filter((c) => c.table === 'crm_space_access')).toHaveLength(1)
  })
})

describe('useCrmCrossAccounts — 確認のきっかけより後に始まった取得だけを使う（codex 8 回目）', () => {
  const spacesOf = (r: { current: ReturnType<typeof useCrmCrossAccounts> }) =>
    Array.from(new Set(r.current.companies.flatMap((c) => c.entries.map((e) => e.spaceId)))).sort()

  it('フォーカス復帰の前から権限（mine）の取得が進行中でも、取り直す。古い応答のチェックは採用しない', async () => {
    setup()
    const qc = newClient(Infinity)
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(spacesOf(result)).toEqual(['s1', 's2']))

    const gate = deferred()
    holdMine = gate.promise
    act(() => {
      void qc.refetchQueries({ queryKey: crmQueryKeys.accessMine(ORG) }) // フォーカス復帰の前から進行中（s1・s2 のチェックがある時点の応答）
    })
    await waitFor(() => expect(qc.isFetching({ queryKey: crmQueryKeys.accessMine(ORG) })).toBe(1))
    holdMine = null
    mine = [{ space_id: 's1', can_write: false }] // そのあと s2 のチェックが外れた
    await act(async () => {
      focusManager.setFocused(false)
      focusManager.setFocused(true)
    })
    await waitFor(() => expect(spacesOf(result)).toEqual(['s1']))
    gate.resolve() // 古い応答（s1・s2）があとから返る
    await new Promise((r) => setTimeout(r, 60))
    expect(spacesOf(result)).toEqual(['s1'])
  })

  it('開く前に LeftNav が始めた space の名前の取得が、権限の確認を待つ間に完了しても、その古い応答で会社を出さない', async () => {
    setup()
    const qc = newClient(Infinity)
    // LeftNav: 開く前に space の名前を取り終える（この時点の DB は s2 が未アーカイブ）
    renderHook(() => useCrmCrossSpaces(ORG, ['s1', 's2'], true), { wrapper: wrap(qc) })
    await waitFor(() => expect(qc.getQueryData(crmQueryKeys.crossSpaces(ORG, ['s1', 's2']))).toBeDefined())

    spaceRows = [spaceRow('s1', '営業A'), spaceRow('s2', '営業B', ORG, '2026-12-01T00:00:00Z')] // そのあと s2 がアーカイブされた
    const mineGate = deferred()
    holdMine = mineGate.promise // 権限の確認を止める
    const spacesGate = deferred()
    const seen: string[][] = []
    const { result } = renderHook(
      () => {
        const r = useCrmCrossAccounts(ORG)
        seen.push(spacesOf({ current: r }))
        return r
      },
      { wrapper: wrap(qc) }
    )
    await new Promise((r) => setTimeout(r, 30))
    holdMine = null
    holdSpaces = spacesGate.promise // 開いたあとの名前の取得を止める
    mineGate.resolve()
    await new Promise((r) => setTimeout(r, 80))
    // 開いたあとの取得が返るまで、手元の（開く前の）名前で会社を出さない
    expect(result.current.companies).toEqual([])
    expect(seen.flat()).not.toContain('s2')

    holdSpaces = null
    spacesGate.resolve()
    await waitFor(() => expect(spacesOf(result)).toEqual(['s1']))
    expect(seen.flat()).not.toContain('s2')
  })

  it('チェックが増えた組み合わせの space の名前が手元にあっても、開いたあとの取得が返るまでは確認中（「まだありません」を出さない）', async () => {
    mine = [{ space_id: 's1', can_write: false }]
    accountsBySpace = { s1: [], s2: [], s3: [] }
    setup()
    const qc = newClient(Infinity)
    qc.setQueryData(crmQueryKeys.accounts('s2'), []) // 増える space の取引先は、取得済みの空
    qc.setQueryData(crmQueryKeys.crossSpaces(ORG, ['s1', 's2']), [
      { id: 's1', name: '営業A', org_id: ORG, archived_at: null },
      { id: 's2', name: '営業B', org_id: ORG, archived_at: null },
    ]) // 増えたあとの組み合わせの名前が、すでに手元にある（開いたあとの取得ではない）
    const statuses: string[] = []
    const { result } = renderHook(
      () => {
        const r = useCrmCrossAccounts(ORG)
        const entry = `${r.status}:${r.companies.length}`
        // 画面に出た描画だけを記録する（描画の途中で状態を直して捨てた描画は入れない）
        useEffect(() => {
          statuses.push(entry)
        })
        return r
      },
      { wrapper: wrap(qc) }
    )
    await waitFor(() => expect(result.current.status).toBe('ready'))
    const settled = statuses.length

    const gate = deferred()
    holdSpaces = gate.promise
    mine = [...mine, { space_id: 's2', can_write: false }]
    await act(async () => {
      await qc.refetchQueries({ queryKey: crmQueryKeys.accessMine(ORG) })
    })
    await new Promise((r) => setTimeout(r, 60))
    expect(result.current.status).toBe('loading')
    expect(statuses.slice(settled)).not.toContain('ready:0')

    holdSpaces = null
    gate.resolve()
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.spaceCount).toBe(2)
  })
})

describe('useCrmCrossAccounts — 基準時刻（epoch）以後に始まった取得の成功だけを確認にする（codex 9 回目）', () => {
  const idsOf = (r: ReturnType<typeof useCrmCrossAccounts>) =>
    Array.from(new Set(r.companies.flatMap((c) => c.entries.map((e) => e.spaceId)))).sort()
  const archivedS2 = () => [spaceRow('s1', '営業A'), spaceRow('s2', '営業B', ORG, '2026-12-01T00:00:00Z')]

  it('初回の権限確認中にタブへ戻っても（キャッシュなし）、取り消した取得で確認を確定せず、取り直しの成功で出す。エラーを出さない', async () => {
    setup()
    const qc = newClient(Infinity)
    const gate = deferred()
    holdMine = gate.promise
    const statuses: string[] = []
    const { result } = renderHook(
      () => {
        const r = useCrmCrossAccounts(ORG)
        statuses.push(`${r.status}:${idsOf(r).join('+')}`)
        return r
      },
      { wrapper: wrap(qc) }
    )
    await waitFor(() => expect(qc.isFetching({ queryKey: crmQueryKeys.accessMine(ORG) })).toBe(1))
    holdMine = null
    mine = [{ space_id: 's1', can_write: false }] // そのあと s2 のチェックが外れた
    await act(async () => {
      focusManager.setFocused(false)
      focusManager.setFocused(true)
    })
    await waitFor(() => expect(result.current.status).toBe('ready'))
    gate.resolve() // 取り消した古い取得（s1・s2）があとから返る
    await new Promise((r) => setTimeout(r, 60))
    expect(idsOf(result.current)).toEqual(['s1'])
    expect(statuses.some((x) => x.startsWith('error'))).toBe(false)
    expect(statuses.join('|')).not.toContain('s1+s2')
  })

  it('初回の権限確認中にタブへ戻っても（キャッシュあり）、取り消した取得の手元の値で確定せず、外されたチェックの顧客を出さない', async () => {
    setup()
    const qc = newClient(0)
    qc.setQueryData(crmQueryKeys.accessMine(ORG), mine) // 古い権限キャッシュ（s1・s2）
    const gate = deferred()
    holdMine = gate.promise
    const seen: string[] = []
    const { result } = renderHook(
      () => {
        const r = useCrmCrossAccounts(ORG)
        seen.push(idsOf(r).join('+'))
        return r
      },
      { wrapper: wrap(qc) }
    )
    await waitFor(() => expect(qc.isFetching({ queryKey: crmQueryKeys.accessMine(ORG) })).toBe(1))
    holdMine = null
    mine = [{ space_id: 's1', can_write: false }]
    await act(async () => {
      focusManager.setFocused(false)
      focusManager.setFocused(true)
    })
    await waitFor(() => expect(result.current.status).toBe('ready'))
    gate.resolve()
    await new Promise((r) => setTimeout(r, 60))
    expect(idsOf(result.current)).toEqual(['s1'])
    expect(seen).not.toContain('s1+s2')
  })

  it('対象が A+B → A → A+B と戻っても、最初の A+B の取得（B はそのあとアーカイブ）を確認済みとして通さない', async () => {
    setup()
    const qc = newClient(Infinity)
    const seen: string[] = []
    const { result } = renderHook(
      () => {
        const r = useCrmCrossAccounts(ORG)
        seen.push(idsOf(r).join('+'))
        return r
      },
      { wrapper: wrap(qc) }
    )
    await waitFor(() => expect(idsOf(result.current)).toEqual(['s1', 's2'])) // 最初の A+B（確認済み）

    mine = [{ space_id: 's1', can_write: false }] // A
    await act(async () => {
      await qc.refetchQueries({ queryKey: crmQueryKeys.accessMine(ORG) })
    })
    await waitFor(() => expect(idsOf(result.current)).toEqual(['s1']))

    spaceRows = archivedS2() // そのあと B がアーカイブされた
    const gate = deferred()
    holdSpaces = gate.promise // 戻った A+B の確認を止める
    const settled = seen.length
    mine = [
      { space_id: 's1', can_write: false },
      { space_id: 's2', can_write: true },
    ] // A+B に戻る
    await act(async () => {
      await qc.refetchQueries({ queryKey: crmQueryKeys.accessMine(ORG) })
    })
    await new Promise((r) => setTimeout(r, 60))
    expect(seen.slice(settled)).not.toContain('s1+s2') // 古い A+B の名前では B を出さない
    expect(result.current.status).toBe('ready')
    expect(result.current.isLoadingMore).toBe(true) // B は確認が済むまで待機

    holdSpaces = null
    gate.resolve()
    await waitFor(() => expect(result.current.isLoadingMore).toBe(false))
    expect(idsOf(result.current)).toEqual(['s1'])
    expect(seen.slice(settled)).not.toContain('s1+s2')
  })

  it('対象が A+B → A → A+B と戻り、会社が 0 件のとき、戻った組み合わせの確認中に「取引先はまだありません」を出さない', async () => {
    accountsBySpace = { s1: [], s2: [], s3: [] }
    setup()
    const qc = newClient(Infinity)
    const statuses: string[] = []
    const { result } = renderHook(
      () => {
        const r = useCrmCrossAccounts(ORG)
        const entry = `${r.status}:${r.companies.length}:${r.spaceCount}`
        useEffect(() => {
          statuses.push(entry)
        })
        return r
      },
      { wrapper: wrap(qc) }
    )
    await waitFor(() => expect(result.current.spaceCount).toBe(2))
    await waitFor(() => expect(result.current.status).toBe('ready'))

    mine = [{ space_id: 's1', can_write: false }]
    await act(async () => {
      await qc.refetchQueries({ queryKey: crmQueryKeys.accessMine(ORG) })
    })
    await waitFor(() => expect(result.current.spaceCount).toBe(1))
    await waitFor(() => expect(result.current.status).toBe('ready'))

    const gate = deferred()
    holdSpaces = gate.promise
    const settled = statuses.length
    mine = [
      { space_id: 's1', can_write: false },
      { space_id: 's2', can_write: true },
    ]
    await act(async () => {
      await qc.refetchQueries({ queryKey: crmQueryKeys.accessMine(ORG) })
    })
    await new Promise((r) => setTimeout(r, 60))
    expect(result.current.status).toBe('loading') // 会社が 0 件で待機があるので、空とは言わず読み込み中
    expect(statuses.slice(settled).some((x) => x.startsWith('ready:0'))).toBe(false)

    holdSpaces = null
    gate.resolve()
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.spaceCount).toBe(2)
  })

  it('フォーカス復帰後の権限取得で対象が A → A+B に変わったとき、LeftNav が復帰前に始めた A+B の取得に合流せず、取り直す（古い応答を採用しない）', async () => {
    mine = [{ space_id: 's1', can_write: false }]
    setup()
    const qc = newClient(Infinity)
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(idsOf(result.current)).toEqual(['s1']))

    // LeftNav: 復帰の前に A+B の名前の取得を始め、応答を保留する（この時点で B は未アーカイブ）
    const gate = deferred()
    holdSpaces = gate.promise
    renderHook(() => useCrmCrossSpaces(ORG, ['s1', 's2'], true), { wrapper: wrap(qc) })
    await waitFor(() => expect(qc.isFetching({ queryKey: crmQueryKeys.crossSpacesAll })).toBe(1))
    holdSpaces = null
    spaceRows = archivedS2() // そのあと B がアーカイブされた
    mine = [
      { space_id: 's1', can_write: false },
      { space_id: 's2', can_write: true },
    ] // 対象が A+B に増えた
    const seen: string[] = []
    await act(async () => {
      focusManager.setFocused(false)
      focusManager.setFocused(true)
    })
    await waitFor(() => expect(result.current.spaceCount).toBe(1))
    await waitFor(() => expect(result.current.isLoadingMore).toBe(false))
    gate.resolve() // 古い応答（B は未アーカイブ）があとから返る
    await new Promise((r) => setTimeout(r, 60))
    seen.push(idsOf(result.current).join('+'))
    expect(seen).toEqual(['s1'])
    expect(result.current.spaceCount).toBe(1)
  })
})

describe('useCrmCrossAccounts — オフライン・保持中の表の更新（codex 10 回目）', () => {
  const idsOf = (r: ReturnType<typeof useCrmCrossAccounts>) =>
    Array.from(new Set(r.companies.flatMap((c) => c.entries.map((e) => e.spaceId)))).sort()

  it('オフライン中に LeftNav が始めた権限の取得（paused）があっても、横断画面を開いて再接続すれば一覧まで出る', async () => {
    setup()
    const qc = newClient(Infinity)
    onlineManager.setOnline(false)
    try {
      renderHook(() => useCrmAccessMine(ORG), { wrapper: wrap(qc) }) // LeftNav: 先にオフラインのまま取得を始める（paused）
      await waitFor(() => expect(qc.getQueryCache().find({ queryKey: crmQueryKeys.accessMine(ORG) })?.state.fetchStatus).toBe('paused'))
      const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
      await new Promise((r) => setTimeout(r, 60))
      expect(result.current.status).toBe('loading')
      await act(async () => {
        onlineManager.setOnline(true)
      })
      await waitFor(() => expect(result.current.status).toBe('ready'))
      expect(idsOf(result.current)).toEqual(['s1', 's2'])
    } finally {
      onlineManager.setOnline(true)
    }
  })

  it('対象が A+B → A+C に変わって新しい表を待つ間に A をアーカイブしたら、保持中の表の変更でも A の顧客をすぐ外す', async () => {
    setup()
    const qc = newClient(Infinity)
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(idsOf(result.current)).toEqual(['s1', 's2']))

    spaceRows = [spaceRow('s1', '営業A', ORG, '2026-12-01T00:00:00Z'), spaceRow('s2', '営業B'), spaceRow('s3', '営業C')] // DB では A がアーカイブ済み
    const gate = deferred()
    holdSpaces = gate.promise // 新しい組み合わせ（A+C）の確認を止める
    mine = [
      { space_id: 's1', can_write: false },
      { space_id: 's3', can_write: false },
    ]
    await act(async () => {
      await qc.refetchQueries({ queryKey: crmQueryKeys.accessMine(ORG) })
    })
    await new Promise((r) => setTimeout(r, 60))
    expect(idsOf(result.current)).toEqual(['s1']) // 新しい表を待つ間は、直前に確認した表の A を使う

    // A をアーカイブした（アーカイブの処理は、手元の表の archived_at をその場で書き換える）
    act(() => {
      qc.setQueryData(crmQueryKeys.crossSpaces(ORG, ['s1', 's2']), [spaceRow('s1', '営業A', ORG, '2026-12-01T00:00:00Z'), spaceRow('s2', '営業B')])
    })
    await waitFor(() => expect(idsOf(result.current)).toEqual([]))

    holdSpaces = null
    gate.resolve()
    await waitFor(() => expect(idsOf(result.current)).toEqual(['s3']))
  })
})

describe('useCrmCrossAccounts — チェックが増えたあとの確認中', () => {
  it('既存の space の取引先が 0 件でチェックが増えたとき、新しい space の名前を待つ間は「まだありません」を出さず loading', async () => {
    mine = [{ space_id: 's1', can_write: false }]
    accountsBySpace = { s1: [], s2: [acc('b1', 's2', 'ソレカラ')], s3: [acc('c1', 's3', '秘密の会社')] }
    setup()
    const qc = newClient(Infinity)
    const statuses: string[] = []
    const { result } = renderHook(
      () => {
        const r = useCrmCrossAccounts(ORG)
        const entry = `${r.status}:${r.companies.length}`
        // 画面に出た描画だけを記録する（描画の途中で状態を直して捨てた描画は入れない）
        useEffect(() => {
          statuses.push(entry)
        })
        return r
      },
      { wrapper: wrap(qc) }
    )
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.companies).toEqual([]) // 0 社で確定（既存 space は空）
    const settled = statuses.length

    const gate = deferred()
    holdSpaces = gate.promise
    mine = [...mine, { space_id: 's2', can_write: false }]
    await act(async () => {
      await qc.refetchQueries({ queryKey: crmQueryKeys.accessMine(ORG) })
    })
    await new Promise((r) => setTimeout(r, 60))
    expect(result.current.status).toBe('loading')

    holdSpaces = null
    gate.resolve()
    await waitFor(() => expect(result.current.companies.length).toBeGreaterThan(0))
    expect(statuses.slice(settled)).not.toContain('ready:0') // 確認中に空の確定が一度も出ない
  })

  it('会社があるときは一覧を保ったまま、新しい space の名前を待つ間は isLoadingMore', async () => {
    setup()
    const qc = newClient(Infinity)
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.companies.length).toBeGreaterThan(0))
    await waitFor(() => expect(result.current.isLoadingMore).toBe(false))

    const gate = deferred()
    holdSpaces = gate.promise
    mine = [...mine, { space_id: 's3', can_write: false }]
    await act(async () => {
      await qc.refetchQueries({ queryKey: crmQueryKeys.accessMine(ORG) })
    })
    await new Promise((r) => setTimeout(r, 60))
    expect(result.current.status).toBe('ready')
    expect(result.current.companies.length).toBeGreaterThan(0)
    expect(result.current.isLoadingMore).toBe(true)

    holdSpaces = null
    gate.resolve()
    await waitFor(() => expect(result.current.isLoadingMore).toBe(false))
    expect(JSON.stringify(result.current.companies)).toContain('秘密の会社')
  })
})

describe('useCrmCrossAccounts — 権限キャッシュがあるときの開き方', () => {
  it('権限のキャッシュがあって開いたとき、crm_space_access へのリクエストは 1 回だけ（マウント時の自動取得と確認が重ならない）', async () => {
    const mock = setup()
    const qc = newClient(0)
    qc.setQueryData(crmQueryKeys.accessMine(ORG), mine)
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.status).toBe('ready'))
    await new Promise((r) => setTimeout(r, 60))
    expect(mock.calls.filter((c) => c.table === 'crm_space_access')).toHaveLength(1)
  })
})

describe('useCrmCrossAccounts — 実際の復元（PersistQueryClientProvider）', () => {
  const FUTURE = () => Date.now() + 24 * 60 * 60_000 // 端末の時計が戻った・保存した端末の時計が進んでいた
  const staleMine = [
    { space_id: 's1', can_write: false },
    { space_id: 's2', can_write: true },
    { space_id: 's3', can_write: true },
  ]
  function persistedClient(at: number): PersistedClient {
    const entries = [
      { queryKey: crmQueryKeys.accessMine(ORG), data: staleMine },
      { queryKey: crmQueryKeys.accounts('s3'), data: accountsBySpace.s3 },
    ]
    return {
      timestamp: Date.now(),
      buster: '',
      clientState: {
        mutations: [],
        queries: entries.map(({ queryKey, data }) => ({
          queryKey,
          queryHash: hashKey(queryKey),
          state: {
            data,
            dataUpdateCount: 1,
            dataUpdatedAt: at,
            error: null,
            errorUpdateCount: 0,
            errorUpdatedAt: 0,
            fetchFailureCount: 0,
            fetchFailureReason: null,
            fetchMeta: null,
            isInvalidated: false,
            status: 'success' as const,
            fetchStatus: 'idle' as const,
          },
        })),
      },
    }
  }
  function persistWrap(qc: QueryClient, persister: Persister) {
    return function Wrapper({ children }: { children: React.ReactNode }) {
      return (
        <PersistQueryClientProvider client={qc} persistOptions={{ persister, buster: '' }}>
          {children}
        </PersistQueryClientProvider>
      )
    }
  }
  const persisterOf = (restore: () => Promise<PersistedClient | undefined>): Persister => ({
    persistClient: async () => {},
    restoreClient: restore,
    removeClient: async () => {},
  })

  beforeEach(() => {
    mine = [{ space_id: 's1', can_write: false }]
  })

  it('保存時刻が未来の復元キャッシュ＋保留した取り直し: 会社を出さず、取引先も取りに行かない。取り直しが成功したら最新のチェックで出す', async () => {
    const restoreGate = deferred()
    const mineGate = deferred()
    holdMine = mineGate.promise
    const mock = setup()
    const qc = newClient(Infinity)
    const persister = persisterOf(async () => {
      await restoreGate.promise
      return persistedClient(FUTURE())
    })
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: persistWrap(qc, persister) })
    expect(result.current.status).toBe('loading')

    restoreGate.resolve()
    // 復元が入った（未来の時刻で、手元のチェックは s1・s2・s3 の 3 つ）
    await waitFor(() => expect(qc.getQueryData(crmQueryKeys.accessMine(ORG))).toEqual(staleMine))
    await new Promise((r) => setTimeout(r, 40))
    expect(qc.getQueryState(crmQueryKeys.accessMine(ORG))?.dataUpdatedAt).toBeGreaterThan(Date.now())
    expect(result.current.status).toBe('loading')
    expect(result.current.companies).toEqual([])
    expect(accountCalls(mock)).toHaveLength(0)

    mineGate.resolve()
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.companies.flatMap((c) => c.entries.map((e) => e.spaceId))).toEqual(['s1'])
    expect(JSON.stringify(result.current.companies)).not.toContain('秘密の会社')
    expect(accountCalls(mock).map(spaceOf)).toEqual(['s1'])
  })

  it('保存時刻が未来の復元キャッシュで、取り直しが失敗したら error（復元したチェックの会社は出さない）。読み直すと確認をやり直す', async () => {
    failMine = true
    const mock = setup()
    const qc = newClient(Infinity)
    const persister = persisterOf(async () => persistedClient(FUTURE()))
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: persistWrap(qc, persister) })
    await waitFor(() => expect(result.current.status).toBe('error'))
    expect(result.current.companies).toEqual([])
    expect(accountCalls(mock)).toHaveLength(0)

    failMine = false
    await act(async () => {
      await result.current.retry()
    })
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.companies.flatMap((c) => c.entries.map((e) => e.spaceId))).toEqual(['s1'])
    expect(accountCalls(mock).map(spaceOf)).toEqual(['s1'])
  })

  it('復元が通信より遅れても、確認に成功したあとに復元された古い（未来の時刻の）チェックで、取り消された space の取引先を出さない', async () => {
    const restoreGate = deferred()
    const mock = setup() // 取り直しはすぐ成功する（最新のチェックは s1 だけ）
    const qc = newClient(Infinity)
    const persister = persisterOf(async () => {
      await restoreGate.promise
      return persistedClient(FUTURE())
    })
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: persistWrap(qc, persister) })
    // 復元の最中は、確認の取り直しを始めない（始めて成功しても、あとの復元で値が差し替わる）
    await new Promise((r) => setTimeout(r, 60))
    expect(mock.calls.filter((c) => c.table === 'crm_space_access')).toHaveLength(0)
    expect(result.current.status).toBe('loading')

    restoreGate.resolve()
    await waitFor(() => expect(result.current.status).toBe('ready'))
    await new Promise((r) => setTimeout(r, 60))
    expect(result.current.companies.flatMap((c) => c.entries.map((e) => e.spaceId))).toEqual(['s1'])
    expect(JSON.stringify(result.current.companies)).not.toContain('秘密の会社')
    expect(accountCalls(mock).map(spaceOf)).toEqual(['s1'])
  })

  it('確認に成功した取り直しの結果の行を持つ。そのあとキャッシュのチェックが古い値に差し替わっても、対象の space は変わらない', async () => {
    const mock = setup()
    const qc = newClient(Infinity)
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(accountCalls(mock).map(spaceOf)).toEqual(['s1'])

    act(() => {
      qc.setQueryData(crmQueryKeys.accessMine(ORG), staleMine, { updatedAt: FUTURE() })
    })
    await new Promise((r) => setTimeout(r, 60))
    expect(result.current.status).toBe('ready')
    expect(result.current.spaceCount).toBe(1)
    expect(JSON.stringify(result.current.companies)).not.toContain('秘密の会社')
    expect(accountCalls(mock).map(spaceOf)).toEqual(['s1'])
  })

  it('取り直しが返る前にアンマウントしても、あとから状態を書き込まない（エラーも出ない）', async () => {
    const gate = deferred()
    holdMine = gate.promise
    setup()
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const qc = newClient(Infinity)
    const { result, unmount } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await new Promise((r) => setTimeout(r, 20))
    expect(result.current.status).toBe('loading')
    unmount()
    gate.resolve()
    await new Promise((r) => setTimeout(r, 40))
    expect(err).not.toHaveBeenCalled()
    err.mockRestore()
  })
})

describe('useCrmCrossAccounts — 手元の空のキャッシュと取り直し', () => {
  const STALE_AT = () => Date.now() - 60 * 60_000
  beforeEach(() => {
    mine = [{ space_id: 's1', can_write: false }]
  })

  it('空のキャッシュを取り直している間は「取引先はまだありません」にしない（取得中のまま）。取れたら出す', async () => {
    const gate = deferred()
    holdAccountsFor = { s1: gate.promise }
    setup()
    const qc = newClient()
    qc.setQueryData(crmQueryKeys.accounts('s1'), [], { updatedAt: STALE_AT() })
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await new Promise((r) => setTimeout(r, 40))
    expect(result.current.status).toBe('loading')
    expect(result.current.companies).toEqual([])

    gate.resolve()
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.companies.map((c) => c.name)).toEqual(['株式会社ソレカラ'])
  })

  it('空のキャッシュの取り直しが失敗したら error（空とは確定しない）。読み直せる', async () => {
    failAccountsFor = 's1'
    setup()
    const qc = newClient()
    qc.setQueryData(crmQueryKeys.accounts('s1'), [], { updatedAt: STALE_AT() })
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.status).toBe('error'))
    expect(result.current.companies).toEqual([])

    failAccountsFor = null
    await act(async () => {
      await result.current.retry()
    })
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.companies).toHaveLength(1)
  })

  it('取り直しが済んで本当に空なら、空と確定して ready（会社 0 社）', async () => {
    accountsBySpace = { s1: [] }
    setup()
    const qc = newClient()
    qc.setQueryData(crmQueryKeys.accounts('s1'), [], { updatedAt: STALE_AT() })
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.status).toBe('ready'))
    await waitFor(() => expect(result.current.isLoadingMore).toBe(false))
    expect(result.current.companies).toEqual([])
    expect(result.current.hasError).toBe(false)
  })

  it('空でないキャッシュの取り直しが失敗したら、手元の会社を出したうえで hasError（読み直せる）', async () => {
    failAccountsFor = 's1'
    setup()
    const qc = newClient()
    qc.setQueryData(crmQueryKeys.accounts('s1'), accountsBySpace.s1, { updatedAt: STALE_AT() })
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.hasError).toBe(true))
    expect(result.current.status).toBe('ready')
    expect(result.current.companies.map((c) => c.name)).toEqual(['株式会社ソレカラ'])

    failAccountsFor = null
    await act(async () => {
      await result.current.retry()
    })
    await waitFor(() => expect(result.current.hasError).toBe(false))
  })
})

describe('useCrmCrossAccounts — 取得の途中の状態', () => {
  it('片方が空で確定・片方が失敗したら、空とは言わず error（会社 0 社で失敗が残る）。読み直せる', async () => {
    accountsBySpace = { s1: [], s2: [] }
    failAccountsFor = 's2'
    setup()
    const qc = newClient()
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.status).toBe('error'))
    expect(result.current.companies).toEqual([])
    expect(result.current.hasError).toBe(true)

    failAccountsFor = null
    await act(async () => {
      await result.current.retry()
    })
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.hasError).toBe(false)
    expect(result.current.companies).toEqual([])
  })

  it('1 space が失敗しても、残りが取得中なら error にしない（全部の結果が出てから決める）', async () => {
    failAccountsFor = 's1'
    const gate = deferred()
    holdAccountsFor = { s2: gate.promise }
    setup()
    const qc = newClient()
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await new Promise((r) => setTimeout(r, 30))
    expect(result.current.status).toBe('loading')

    gate.resolve()
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.hasError).toBe(true)
    expect(result.current.companies.map((c) => c.name).sort()).toHaveLength(2)
  })

  it('全部が失敗して初めて error', async () => {
    failAccountsAll = true
    const gate = deferred()
    holdAccountsFor = { s2: gate.promise }
    setup()
    const qc = newClient()
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await new Promise((r) => setTimeout(r, 30))
    // s1 は失敗済み、s2 はまだ取得中
    expect(result.current.status).toBe('loading')
    gate.resolve()
    await waitFor(() => expect(result.current.status).toBe('error'))
  })

  it('空の space が先に返っても、残りが取得中なら「取引先はまだありません」にしない', async () => {
    accountsBySpace = { s1: [], s2: [acc('b1', 's2', 'ヤマダ商事')] }
    const gate = deferred()
    holdAccountsFor = { s2: gate.promise }
    setup()
    const qc = newClient()
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await new Promise((r) => setTimeout(r, 30))
    expect(result.current.status).toBe('loading')
    expect(result.current.companies).toEqual([])

    gate.resolve()
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.companies.map((c) => c.name)).toEqual(['ヤマダ商事'])
    expect(result.current.isLoadingMore).toBe(false)
  })

  it('1 件でも読めていて残りが取得中なら ready のまま（取得中の印を出す）', async () => {
    const gate = deferred()
    holdAccountsFor = { s2: gate.promise }
    setup()
    const qc = newClient()
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.isLoadingMore).toBe(true)
    expect(result.current.companies.map((c) => c.name)).toEqual(['株式会社ソレカラ'])

    gate.resolve()
    await waitFor(() => expect(result.current.isLoadingMore).toBe(false))
    expect(result.current.companies).toHaveLength(2)
  })
})

describe('useCrmCrossAccounts — 件数の上限', () => {
  const manyAccounts = (n: number) =>
    Array.from({ length: n }, (_, i) => acc(`x${i}`, 's1', `会社${i}`, null))

  it('取引先が 5,000 件に達した space があれば truncated。達していなければ false', async () => {
    setup()
    const qc = newClient(Infinity)
    qc.setQueryData(crmQueryKeys.accounts('s1'), manyAccounts(5000))
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.status).toBe('ready'))
    await waitFor(() => expect(result.current.isLoadingMore).toBe(false))
    expect(result.current.truncated).toBe(true)
  })

  it('ページ間の重複を除いて 4,999 件になっても、取得は 5,000 件に達していたので truncated（印は配列に付く・配列の形は変えない）', async () => {
    // 1 ページ 1,000 件 × 5 ページ。2 ページ目の先頭が 1 ページ目の末尾と同じ行（境界の重複）
    const idOf = (page: number, i: number) => (page === 0 ? i : page * 1000 + i - 1)
    mine = [{ space_id: 's1', can_write: false }]
    setup((call) => {
      if (call.table !== 'crm_accounts') return undefined
      const [from] = opArgs(call, 'range') as number[]
      const page = from / 1000
      return {
        data: Array.from({ length: 1000 }, (_, i) => acc(`x${idOf(page, i)}`, 's1', `会社${idOf(page, i)}`)),
        error: null,
      }
    })
    const qc = newClient()
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.status).toBe('ready'))
    await waitFor(() => expect(result.current.isLoadingMore).toBe(false))
    const cached = qc.getQueryData<unknown[]>(crmQueryKeys.accounts('s1'))
    expect(Array.isArray(cached)).toBe(true)
    expect(cached).toHaveLength(4999)
    // 印は取得した配列そのものに付く（配列の形・キャッシュのキーは変わらない）
    expect(isListTruncated(cached as unknown[], 5000)).toBe(true)
    expect(result.current.truncated).toBe(true)
  })

  it('印が付いた配列は、4,999 件でも truncated・5,000 件でも切れていなければ false。印が無い配列（復元したキャッシュ）は配列の長さ（5,000 件以上）で決める', async () => {
    mine = [{ space_id: 's1', can_write: false }]
    setup()
    const run = async (list: unknown[]) => {
      const qc = newClient(Infinity)
      qc.setQueryData(crmQueryKeys.accounts('s1'), list)
      const r = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
      await waitFor(() => expect(r.result.current.status).toBe('ready'))
      const truncated = r.result.current.truncated
      r.unmount()
      return truncated
    }
    expect(await run(markTruncated(manyAccounts(4999), true))).toBe(true)
    expect(await run(manyAccounts(4999))).toBe(false)
    expect(await run(manyAccounts(5000))).toBe(true)
    expect(await run(markTruncated(manyAccounts(5000), false))).toBe(false)
  })

  it('同じ中身で取り直しても、使い回される配列に印が引き継がれる（既定の共有で印が消えない）', async () => {
    const idOf = (page: number, i: number) => (page === 0 ? i : page * 1000 + i - 1)
    mine = [{ space_id: 's1', can_write: false }]
    setup((call) => {
      if (call.table !== 'crm_accounts') return undefined
      const [from] = opArgs(call, 'range') as number[]
      const page = from / 1000
      return { data: Array.from({ length: 1000 }, (_, i) => acc(`x${idOf(page, i)}`, 's1', `会社${idOf(page, i)}`)), error: null }
    })
    const qc = newClient()
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.truncated).toBe(true))
    const first = qc.getQueryData<unknown[]>(crmQueryKeys.accounts('s1'))
    await act(async () => {
      await qc.refetchQueries({ queryKey: crmQueryKeys.accounts('s1') })
    })
    const second = qc.getQueryData<unknown[]>(crmQueryKeys.accounts('s1'))
    expect(second).toHaveLength(4999)
    expect(second).toBe(first) // 同じ中身で印も同じなので前回の配列を使い回している
    expect(isListTruncated(second, 5000)).toBe(true)
    expect(result.current.truncated).toBe(true)
  })

  it('取り消された取得が遅れて完了しても、採用されない配列の印は画面に届かない（手元の配列の印のまま）', async () => {
    mine = [{ space_id: 's1', can_write: false }]
    const gate = deferred()
    let pages = 0
    setup((call) => {
      if (call.table !== 'crm_accounts') return undefined
      const [from] = opArgs(call, 'range') as number[]
      const page = from / 1000
      return (async () => {
        pages++
        await gate.promise
        return { data: Array.from({ length: 1000 }, (_, i) => acc(`n${page * 1000 + i}`, 's1', `新${page * 1000 + i}`)), error: null }
      })()
    })
    const qc = newClient()
    const local = markTruncated([acc('a1', 's1', '手元の会社')], false)
    qc.setQueryData(crmQueryKeys.accounts('s1'), local, { updatedAt: Date.now() - 3600_000 })
    const { result, rerender } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(pages).toBeGreaterThan(0))

    // 書き込みの前などに、通信中の取得を止める（useCrmAccounts の cancelInFlightList と同じ）
    await act(async () => {
      await qc.cancelQueries({ queryKey: crmQueryKeys.accounts('s1') })
    })
    gate.resolve() // 止めた取得が遅れて終わる（5,000 件・切れた扱いの配列を返す）
    await new Promise((r) => setTimeout(r, 60))
    rerender() // 遅れて終わった取得が何かを書き換えていれば、描き直した結果に出る

    expect(qc.getQueryData(crmQueryKeys.accounts('s1'))).toBe(local)
    expect(result.current.companies.map((c) => c.name)).toEqual(['手元の会社'])
    expect(result.current.truncated).toBe(false)
  })

  it('行が同じまま取り直してフラグだけ変わっても再描画される（上限 → 達していない、達していない → 上限の両方向）', async () => {
    mine = [{ space_id: 's1', can_write: false }]
    // dup=true: 5 ページ（境界で 1 件重複・取得は 5,000 件・配列は 4,999 件）。false: 重複なし 4,999 件（取得は 4,999 件）。行は同じ
    let dup = true
    setup((call) => {
      if (call.table !== 'crm_accounts') return undefined
      const [from] = opArgs(call, 'range') as number[]
      const page = from / 1000
      const ids = dup
        ? Array.from({ length: 1000 }, (_, i) => (page === 0 ? i : page * 1000 + i - 1))
        : Array.from({ length: page === 4 ? 999 : 1000 }, (_, i) => page * 1000 + i)
      return { data: ids.map((n) => acc(`x${n}`, 's1', `会社${n}`)), error: null }
    })
    const qc = newClient()
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.truncated).toBe(true))
    const first = qc.getQueryData<unknown[]>(crmQueryKeys.accounts('s1'))

    dup = false
    await act(async () => {
      await qc.refetchQueries({ queryKey: crmQueryKeys.accounts('s1') })
    })
    expect(qc.getQueryData(crmQueryKeys.accounts('s1'))).not.toBe(first) // 印が変わったので新しい配列（行は同じ）
    expect(qc.getQueryData(crmQueryKeys.accounts('s1'))).toEqual(first)
    await waitFor(() => expect(result.current.truncated).toBe(false))

    dup = true
    await act(async () => {
      await qc.refetchQueries({ queryKey: crmQueryKeys.accounts('s1') })
    })
    await waitFor(() => expect(result.current.truncated).toBe(true))
  })

  it('時計を固定して（取得の時刻が同じ）行が同じまま取り直しても、フラグの変化が画面に届く', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-08T00:00:00Z'))
    try {
      mine = [{ space_id: 's1', can_write: false }]
      let dup = true
      setup((call) => {
        if (call.table !== 'crm_accounts') return undefined
        const [from] = opArgs(call, 'range') as number[]
        const page = from / 1000
        const ids = dup
          ? Array.from({ length: 1000 }, (_, i) => (page === 0 ? i : page * 1000 + i - 1))
          : Array.from({ length: page === 4 ? 999 : 1000 }, (_, i) => page * 1000 + i)
        return { data: ids.map((n) => acc(`x${n}`, 's1', `会社${n}`)), error: null }
      })
      const qc = newClient()
      const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
      await waitFor(() => expect(result.current.truncated).toBe(true))
      const at = qc.getQueryState(crmQueryKeys.accounts('s1'))?.dataUpdatedAt

      dup = false
      await act(async () => {
        await qc.refetchQueries({ queryKey: crmQueryKeys.accounts('s1') })
      })
      expect(qc.getQueryState(crmQueryKeys.accounts('s1'))?.dataUpdatedAt).toBe(at)
      await waitFor(() => expect(result.current.truncated).toBe(false))

      dup = true
      await act(async () => {
        await qc.refetchQueries({ queryKey: crmQueryKeys.accounts('s1') })
      })
      await waitFor(() => expect(result.current.truncated).toBe(true))
    } finally {
      vi.useRealTimers()
    }
  })

  it('上限に達した space が無ければ truncated は false', async () => {
    setup()
    const qc = newClient()
    const { result } = renderHook(() => useCrmCrossAccounts(ORG), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.companies).toHaveLength(2))
    expect(result.current.truncated).toBe(false)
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

  it('商談が 10,000 件・未完了の ToDo が上限で切れた space は、見つからなくても切れた印を返す', async () => {
    setup()
    const qc = newClient(Infinity)
    qc.setQueryData(
      crmQueryKeys.opportunities('s1'),
      Array.from({ length: 10000 }, (_, i) => ({ id: `o${i}`, account_id: 'zz', is_closed: false }))
    )
    qc.setQueryData(crmQueryKeys.openActivities('s1'), { rows: [], truncated: true })
    qc.setQueryData(crmQueryKeys.opportunities('s2'), [])
    qc.setQueryData(crmQueryKeys.openActivities('s2'), { rows: [], truncated: false })
    const { result } = renderHook(() => useCrmCompanyDetails(['s1', 's2'], true), { wrapper: wrap(qc) })
    expect(result.current.get('s1')).toMatchObject({ opportunitiesTruncated: true, openActivitiesTruncated: true })
    expect(result.current.get('s2')).toMatchObject({ opportunitiesTruncated: false, openActivitiesTruncated: false })
  })

  it('商談の配列に印が付いていれば 9,999 件でも切れた扱い。印が無ければ配列の長さ（10,000 件以上）で決める', () => {
    setup()
    const qc = newClient(Infinity)
    const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `o${i}`, account_id: 'zz', is_closed: false }))
    qc.setQueryData(crmQueryKeys.opportunities('s1'), markTruncated(rows(9999), true))
    qc.setQueryData(crmQueryKeys.openActivities('s1'), { rows: [], truncated: false })
    qc.setQueryData(crmQueryKeys.opportunities('s2'), rows(9999))
    qc.setQueryData(crmQueryKeys.openActivities('s2'), { rows: [], truncated: false })
    const { result } = renderHook(() => useCrmCompanyDetails(['s1', 's2'], true), { wrapper: wrap(qc) })
    expect(result.current.get('s1')?.opportunitiesTruncated).toBe(true)
    expect(result.current.get('s2')?.opportunitiesTruncated).toBe(false)
  })

  it('商談の行が同じまま取り直してフラグだけ変わっても再描画される（両方向）', async () => {
    // dup=true: 10 ページ（境界で 1 件重複・取得は 10,000 件・配列は 9,999 件）。false: 重複なし 9,999 件。行は同じ
    let dup = true
    setup((call) => {
      if (call.table === 'crm_opportunities') {
        const [from] = opArgs(call, 'range') as number[]
        const page = from / 1000
        const ids = dup
          ? Array.from({ length: 1000 }, (_, i) => (page === 0 ? i : page * 1000 + i - 1))
          : Array.from({ length: page === 9 ? 999 : 1000 }, (_, i) => page * 1000 + i)
        return { data: ids.map((n) => ({ id: `o${n}`, space_id: 's1', account_id: 'zz', is_closed: false })), error: null }
      }
      if (call.table === 'crm_activities') return { data: [], error: null }
      return undefined
    })
    const qc = newClient()
    const { result } = renderHook(() => useCrmCompanyDetails(['s1'], true), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.get('s1')?.opportunitiesTruncated).toBe(true), { timeout: 3000 })
    const first = qc.getQueryData<unknown[]>(crmQueryKeys.opportunities('s1'))

    dup = false
    await act(async () => {
      await qc.refetchQueries({ queryKey: crmQueryKeys.opportunities('s1') })
    })
    expect(qc.getQueryData(crmQueryKeys.opportunities('s1'))).not.toBe(first)
    expect(qc.getQueryData(crmQueryKeys.opportunities('s1'))).toEqual(first)
    await waitFor(() => expect(result.current.get('s1')?.opportunitiesTruncated).toBe(false))

    dup = true
    await act(async () => {
      await qc.refetchQueries({ queryKey: crmQueryKeys.opportunities('s1') })
    })
    await waitFor(() => expect(result.current.get('s1')?.opportunitiesTruncated).toBe(true))
  })

  it('時計を固定して（取得の時刻が同じ）商談の行が同じまま取り直しても、フラグの変化が画面に届く', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-08T00:00:00Z'))
    try {
      let dup = true
      setup((call) => {
        if (call.table === 'crm_opportunities') {
          const [from] = opArgs(call, 'range') as number[]
          const page = from / 1000
          const ids = dup
            ? Array.from({ length: 1000 }, (_, i) => (page === 0 ? i : page * 1000 + i - 1))
            : Array.from({ length: page === 9 ? 999 : 1000 }, (_, i) => page * 1000 + i)
          return { data: ids.map((n) => ({ id: `o${n}`, space_id: 's1', account_id: 'zz', is_closed: false })), error: null }
        }
        if (call.table === 'crm_activities') return { data: [], error: null }
        return undefined
      })
      const qc = newClient()
      const { result } = renderHook(() => useCrmCompanyDetails(['s1'], true), { wrapper: wrap(qc) })
      await waitFor(() => expect(result.current.get('s1')?.opportunitiesTruncated).toBe(true), { timeout: 3000 })
      const at = qc.getQueryState(crmQueryKeys.opportunities('s1'))?.dataUpdatedAt

      dup = false
      await act(async () => {
        await qc.refetchQueries({ queryKey: crmQueryKeys.opportunities('s1') })
      })
      expect(qc.getQueryState(crmQueryKeys.opportunities('s1'))?.dataUpdatedAt).toBe(at)
      await waitFor(() => expect(result.current.get('s1')?.opportunitiesTruncated).toBe(false))

      dup = true
      await act(async () => {
        await qc.refetchQueries({ queryKey: crmQueryKeys.opportunities('s1') })
      })
      await waitFor(() => expect(result.current.get('s1')?.opportunitiesTruncated).toBe(true))
    } finally {
      vi.useRealTimers()
    }
  })

  it('商談を取得したとき、重複を除く前の件数が 10,000 件なら配列に印を付ける（配列は重複を除いた形のまま）', async () => {
    const idOf = (page: number, i: number) => (page === 0 ? i : page * 1000 + i - 1)
    setup((call) => {
      if (call.table === 'crm_opportunities') {
        const [from] = opArgs(call, 'range') as number[]
        const page = from / 1000
        return {
          data: Array.from({ length: 1000 }, (_, i) => ({ id: `o${idOf(page, i)}`, space_id: 's1', account_id: 'zz', is_closed: false })),
          error: null,
        }
      }
      if (call.table === 'crm_activities') return { data: [], error: null }
      return undefined
    })
    const qc = newClient()
    const { result } = renderHook(() => useCrmCompanyDetails(['s1'], true), { wrapper: wrap(qc) })
    await waitFor(() => expect(result.current.get('s1')?.isPending).toBe(false), { timeout: 3000 })
    const cached = qc.getQueryData<unknown[]>(crmQueryKeys.opportunities('s1'))
    expect(cached).toHaveLength(9999)
    expect(isListTruncated(cached, 10000)).toBe(true)
    expect(result.current.get('s1')?.opportunitiesTruncated).toBe(true)
  })

  describe('古いキャッシュが空のまま取り直している間（codex 11 回目）', () => {
    const seedEmpty = (qc: QueryClient) => {
      qc.setQueryData(crmQueryKeys.opportunities('s1'), [])
      qc.setQueryData(crmQueryKeys.openActivities('s1'), { rows: [], truncated: false })
    }

    it('空のキャッシュで取り直しを保留している間は isPending のまま（「なし」を確定させない）。応答後に実データが出る', async () => {
      const gate = deferred()
      setup((call) => {
        if (call.table === 'crm_opportunities') {
          return gate.promise.then(() => ({ data: [{ id: 'o1', space_id: 's1', account_id: 'a1', is_closed: false }], error: null }))
        }
        if (call.table === 'crm_activities') {
          return gate.promise.then(() => ({
            data: [{ id: 't1', space_id: 's1', account_id: 'a1', is_closed: false, sobject: 'Task', activity_date: null }],
            error: null,
          }))
        }
        return undefined
      })
      const qc = newClient(0)
      seedEmpty(qc)
      const { result } = renderHook(() => useCrmCompanyDetails(['s1'], true), { wrapper: wrap(qc) })
      await waitFor(() => expect(qc.getQueryCache().find({ queryKey: crmQueryKeys.opportunities('s1') })?.state.fetchStatus).toBe('fetching'))
      await new Promise((r) => setTimeout(r, 40))
      expect(result.current.get('s1')?.isPending).toBe(true)

      gate.resolve()
      await waitFor(() => expect(result.current.get('s1')?.isPending).toBe(false))
      expect(result.current.get('s1')?.opportunities).toHaveLength(1)
      expect(result.current.get('s1')?.openActivities).toHaveLength(1)
    })

    it.each([
      ['商談はキャッシュあり・ToDo が paused', crmQueryKeys.opportunities('s1'), { opportunitiesPending: false, todosPending: true }],
      ['ToDo はキャッシュあり・商談が paused', crmQueryKeys.openActivities('s1'), { opportunitiesPending: true, todosPending: false }],
    ])('片方だけ取り直し中のとき、取得状態は別々に返す（%s・codex 12 回目）', async (_name, freshKey, expected) => {
      setup()
      const qc = newClient(0)
      seedEmpty(qc)
      qc.setQueryDefaults(freshKey, { staleTime: Infinity }) // こちらは新しいキャッシュ（取り直さない）
      onlineManager.setOnline(false)
      try {
        const { result } = renderHook(() => useCrmCompanyDetails(['s1'], true), { wrapper: wrap(qc) })
        const other = expected.todosPending ? crmQueryKeys.openActivities('s1') : crmQueryKeys.opportunities('s1')
        await waitFor(() => expect(qc.getQueryCache().find({ queryKey: other })?.state.fetchStatus).toBe('paused'))
        expect(result.current.get('s1')).toMatchObject(expected)
      } finally {
        await act(async () => {
          onlineManager.setOnline(true)
        })
      }
    })

    it.each([
      ['商談は成功・ToDo は失敗', 'crm_activities', { opportunitiesError: false, todosError: true, opportunitiesPending: false, todosPending: false }],
      ['ToDo は成功・商談は失敗', 'crm_opportunities', { opportunitiesError: true, todosError: false, opportunitiesPending: false, todosPending: false }],
    ])('失敗も商談と ToDo で分けて返す（%s）。成功した方は表示できる', async (_name, failTable, expected) => {
      let failing = true
      const mock = setup((call) => {
        if (call.table === failTable && failing) return { data: null, error: new Error('detail boom') }
        if (call.table === 'crm_opportunities') return { data: [{ id: 'o1', space_id: 's1', account_id: 'a1', is_closed: false }], error: null }
        if (call.table === 'crm_activities') {
          return { data: [{ id: 't1', space_id: 's1', account_id: 'a1', is_closed: false, sobject: 'Task', activity_date: null }], error: null }
        }
        return undefined
      })
      const qc = newClient(0)
      const { result } = renderHook(() => useCrmCompanyDetails(['s1'], true), { wrapper: wrap(qc) })
      await waitFor(() => expect(result.current.get('s1')).toMatchObject(expected))
      const ok = result.current.get('s1')
      if (failTable === 'crm_activities') expect(ok?.opportunities).toHaveLength(1)
      else expect(ok?.openActivities).toHaveLength(1)

      // 失敗した項目だけ取り直せる
      failing = false
      const before = mock.calls.filter((c) => c.table === failTable).length
      await act(async () => {
        result.current.get('s1')?.retry(failTable === 'crm_activities' ? 'todos' : 'opportunities')
      })
      await waitFor(() => expect(result.current.get('s1')).toMatchObject({ opportunitiesError: false, todosError: false }))
      expect(mock.calls.filter((c) => c.table === failTable).length).toBeGreaterThan(before)
      expect(result.current.get('s1')?.opportunities).toHaveLength(1)
      expect(result.current.get('s1')?.openActivities).toHaveLength(1)
    })

    describe('失敗後の再試行（codex 13 回目）', () => {
      const todoRow = { id: 't1', space_id: 's1', account_id: 'a1', is_closed: false, sobject: 'Task', activity_date: null }
      const oppRow = { id: 'o1', space_id: 's1', account_id: 'a1', is_closed: false }
      // 古いキャッシュ（ToDo）がある状態で、ToDo の取得だけ失敗させる
      const failedTodos = async () => {
        let failing = true
        let hold: Promise<void> | null = null
        const mock = setup((call) => {
          if (call.table === 'crm_opportunities') return { data: [oppRow], error: null }
          if (call.table === 'crm_activities') {
            const h = hold
            return (async () => {
              if (h) await h
              return failing ? { data: null, error: new Error('todo boom') } : { data: [todoRow], error: null }
            })()
          }
          return undefined
        })
        const qc = newClient(0)
        qc.setQueryData(crmQueryKeys.openActivities('s1'), { rows: [todoRow], truncated: false })
        const hook = renderHook(() => useCrmCompanyDetails(['s1'], true), { wrapper: wrap(qc) })
        await waitFor(() => expect(hook.result.current.get('s1')?.todosError).toBe(true))
        return {
          ...hook,
          qc,
          mock,
          hold: (p: Promise<void>) => {
            hold = p
          },
          succeed: () => {
            failing = false
          },
        }
      }
      const todoCalls = (mock: ReturnType<typeof setup>) => mock.calls.filter((c) => c.table === 'crm_activities').length

      it('再試行を保留している間はエラーを隠して再試行中にし、連打しても進行中の取得を取り消さない（fetch は 1 回だけ）。商談は表示されたまま', async () => {
        const t = await failedTodos()
        expect(t.result.current.get('s1')?.opportunities).toHaveLength(1)
        const gate = deferred()
        t.hold(gate.promise)
        t.succeed()
        const before = todoCalls(t.mock)
        await act(async () => {
          t.result.current.get('s1')?.retry('todos')
        })
        await waitFor(() => expect(t.result.current.get('s1')?.todosRetrying).toBe(true))
        expect(t.result.current.get('s1')).toMatchObject({ todosError: false, todosPending: true, todosPaused: false })
        for (let i = 0; i < 3; i++) {
          await act(async () => {
            t.result.current.get('s1')?.retry('todos') // 連打
          })
        }
        await new Promise((r) => setTimeout(r, 40))
        expect(todoCalls(t.mock)).toBe(before + 1) // 取り消して取り直していない
        expect(t.result.current.get('s1')).toMatchObject({ opportunitiesError: false, opportunitiesPending: false })
        expect(t.result.current.get('s1')?.opportunities).toHaveLength(1)

        gate.resolve()
        await waitFor(() => expect(t.result.current.get('s1')).toMatchObject({ todosError: false, todosRetrying: false, todosPending: false }))
        expect(t.result.current.get('s1')?.openActivities).toHaveLength(1)
      })

      it('オフラインで再試行が paused の間は、エラーを隠して「接続を待っている」状態（todosPaused）にする', async () => {
        const t = await failedTodos()
        t.succeed()
        onlineManager.setOnline(false)
        try {
          await act(async () => {
            t.result.current.get('s1')?.retry('todos')
          })
          await waitFor(() => expect(t.result.current.get('s1')).toMatchObject({ todosError: false, todosRetrying: true, todosPaused: true }))
        } finally {
          await act(async () => {
            onlineManager.setOnline(true)
          })
        }
        await waitFor(() => expect(t.result.current.get('s1')).toMatchObject({ todosError: false, todosRetrying: false }))
      })
    })

    it('オフラインで取り直しが paused の間も、空のキャッシュを「なし」と確定させない', async () => {
      setup()
      const qc = newClient(0)
      seedEmpty(qc)
      onlineManager.setOnline(false)
      try {
        const { result } = renderHook(() => useCrmCompanyDetails(['s1'], true), { wrapper: wrap(qc) })
        await waitFor(() => expect(qc.getQueryCache().find({ queryKey: crmQueryKeys.opportunities('s1') })?.state.fetchStatus).toBe('paused'))
        expect(result.current.get('s1')?.isPending).toBe(true)
      } finally {
        await act(async () => {
          onlineManager.setOnline(true)
        })
      }
    })
  })
})
