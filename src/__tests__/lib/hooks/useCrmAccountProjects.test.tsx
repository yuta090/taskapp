import React, { useEffect } from 'react'
import { afterEach, describe, it, expect, vi } from 'vitest'
import { renderHook, render as renderUi, screen, waitFor, act, fireEvent } from '@testing-library/react'
import { QueryClient, QueryClientProvider, onlineManager, useQuery } from '@tanstack/react-query'
import { makeSupabaseMock, hasOp, opArgs, type RecordedCall } from './crmSupabaseMock'
import { crmQueryKeys } from '@/lib/crm/queryKeys'
import { beginCandidateCheck, discardUnlinkedProject, getUnlinkedProject, isCheckingCandidates as storeChecking, subscribeAccountProjectsStore } from '@/lib/crm/accountProjectsStore'
import { AccountProjectsSection } from '@/components/crm/AccountProjectsSection'
import type { CrmAccountProject } from '@/types/database'

const mocks = vi.hoisted(() => ({ client: null as unknown }))

vi.mock('@/lib/supabase/client', () => ({
  createClient: () => mocks.client,
}))

import { useCrmAccountProjects, useCrmAccountProjectsByProject } from '@/lib/hooks/useCrmAccountProjects'

const SPACE = 'space-sales'
const ORG = 'org-1'
const ACC = 'acc-1'

function link(over: Partial<CrmAccountProject> & { id: string }): CrmAccountProject {
  return {
    space_id: SPACE,
    org_id: ORG,
    account_id: ACC,
    project_space_id: `proj-${over.id}`,
    created_by: 'user-me',
    updated_by: null,
    created_at: '2026-01-01T00:00:00+09:00',
    updated_at: '2026-01-01T00:00:00+09:00',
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

/**
 * 呼ばれた回ごとに行集合を変えられる、ページ読みのモック。サーバーと同じく id の昇順に並べ、
 * range（オフセット）にも gt + limit（id のカーソル）にも答える（ページ間で先頭側の行が消える状況を、読み方によらず再現する）
 */
function pagedReader<T extends { id: string }>(rowsAt: (callNo: number) => T[]) {
  let callNo = 0
  return (call: RecordedCall): Result => {
    callNo += 1
    const rows = [...rowsAt(callNo)].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    const range = opArgs(call, 'range') as [number, number] | undefined
    if (range) return { data: rows.slice(range[0], range[1] + 1), error: null }
    const after = opArgs(call, 'gt')?.[1] as string | undefined
    const limit = (opArgs(call, 'limit')?.[0] as number | undefined) ?? 1000
    return { data: rows.filter((r) => after === undefined || r.id > after).slice(0, limit), error: null }
  }
}

const isRead = (call: RecordedCall) => hasOp(call, 'select') && !hasOp(call, 'insert') && !hasOp(call, 'delete')

function setup(rows: CrmAccountProject[], write: (call: RecordedCall) => Result | Promise<Result> = () => ({ data: null, error: null })) {
  const mock = makeSupabaseMock((call) => (isRead(call) ? { data: rows, error: null } : write(call)))
  mocks.client = mock.client
  return mock
}

/**
 * DB の中身を持つモック。insert は行を足し、delete は行を消す（確定後の取り直しが、DB の今の状態を返す）。
 * write が値を返した呼び出しは、それに従う（DB の中身 db は write からも書き換えられる）
 */
function setupDb(initial: CrmAccountProject[], write?: (call: RecordedCall, db: CrmAccountProject[]) => Result | Promise<Result> | undefined) {
  const db = [...initial]
  const mock = makeSupabaseMock((call) => {
    if (isRead(call)) return { data: db.map((r) => ({ ...r })), error: null }
    const custom = write?.(call, db)
    if (custom) return custom
    if (hasOp(call, 'insert')) {
      // 結んだ行は、先にあった行より新しい（一覧は created_at の昇順なので、後ろに並ぶ）
      const stored = link({ ...(opArgs(call, 'insert')?.[0] as CrmAccountProject), created_at: '2026-06-01T00:00:00+00:00' })
      db.push(stored)
      return { data: stored, error: null }
    }
    if (hasOp(call, 'delete')) {
      const id = opArgs(call, 'eq')?.[1] as string
      const i = db.findIndex((r) => r.id === id)
      if (i >= 0) db.splice(i, 1)
      return { data: i >= 0 ? [{ id }] : [], error: null }
    }
    return { data: null, error: null }
  })
  mocks.client = mock.client
  return { mock, db }
}

const render = (qc: QueryClient, accountId = ACC, enabled = true) =>
  renderHook(() => useCrmAccountProjects({ spaceId: SPACE, orgId: ORG, accountId, meId: 'user-me', enabled }), {
    wrapper: wrap(qc),
  })

const writes = (mock: ReturnType<typeof setup>) => mock.calls.filter((c) => !isRead(c))
const cached = (qc: QueryClient) => qc.getQueryData<CrmAccountProject[]>(crmQueryKeys.accountProjects(SPACE, ACC)) ?? []

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('useCrmAccountProjects — 読み込み', () => {
  it('取引先 1 件ぶんだけを、space と取引先の id で絞って読む', async () => {
    const mock = setup([link({ id: 'a' }), link({ id: 'b' })])
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.links).toHaveLength(2))
    expect(mock.calls).toHaveLength(1)
    expect(mock.calls[0].table).toBe('crm_account_projects')
    const eqs = mock.calls[0].ops.filter((o) => o.op === 'eq').map((o) => o.args)
    expect(eqs).toEqual([['space_id', SPACE], ['account_id', ACC]])
  })

  it('1,000 件を超える結びつきも 1,000 件ずつ全ページ読む（1,001 件目の行が一覧に出る）。2 ページ目は前ページ末尾の id を起点にする', async () => {
    const all = Array.from({ length: 1001 }, (_, i) => link({ id: `r${String(i).padStart(4, '0')}` }))
    const mock = makeSupabaseMock(pagedReader(() => all))
    mocks.client = mock.client
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.links).toHaveLength(1001))
    expect(result.current.links.some((r) => r.id === 'r1000')).toBe(true)
    expect(mock.calls).toHaveLength(2)
    expect(mock.calls.map((c) => opArgs(c, 'limit'))).toEqual([[1000], [1000]])
    expect(mock.calls.map((c) => opArgs(c, 'gt'))).toEqual([undefined, ['id', 'r0999']])
    expect(mock.calls.every((c) => !hasOp(c, 'range'))).toBe(true)
    expect(mock.calls[0].ops.filter((o) => o.op === 'order').map((o) => o.args[0])).toEqual(['id'])
  })

  it('1 ページ目を読んだあとに先頭側の行が 1 件消えても、1,001 件目の行を取りこぼさない', async () => {
    const all = Array.from({ length: 1001 }, (_, i) => link({ id: `r${String(i).padStart(4, '0')}` }))
    // 1 回目の読みのあと、先頭の行が外される
    const mock = makeSupabaseMock(pagedReader((n) => (n === 1 ? all : all.slice(1))))
    mocks.client = mock.client
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.isPending).toBe(false))
    expect(result.current.links).toHaveLength(1001)
    expect(result.current.links.some((r) => r.id === 'r1000')).toBe(true)
  })

  it('サーバーは id の順で返すが、一覧は created_at, id の昇順に並べて返す', async () => {
    const rows = [
      link({ id: 'a', created_at: '2026-01-03T00:00:00+00:00' }),
      link({ id: 'b', created_at: '2026-01-01T00:00:00+00:00' }),
      link({ id: 'c', created_at: '2026-01-02T00:00:00+00:00' }),
      link({ id: 'd', created_at: '2026-01-02T00:00:00+00:00' }),
    ]
    mocks.client = makeSupabaseMock(pagedReader(() => rows)).client
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.links).toHaveLength(4))
    expect(result.current.links.map((r) => r.id)).toEqual(['b', 'c', 'd', 'a'])
  })

  it('途中のページが失敗したら、読めたところまでを返さず一覧の取得が失敗する', async () => {
    const all = Array.from({ length: 1001 }, (_, i) => link({ id: `r${String(i).padStart(4, '0')}` }))
    const read = pagedReader(() => all)
    const mock = makeSupabaseMock((call) =>
      hasOp(call, 'gt') ? { data: null, error: { code: '', message: 'page2 down' } } : read(call)
    )
    mocks.client = mock.client
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.isLoadingError).toBe(true))
    expect(result.current.links).toEqual([])
  })

  it('取得に失敗したあと refetch を呼ぶと、取り直して一覧が出る', async () => {
    let failing = true
    mocks.client = makeSupabaseMock(() =>
      failing ? { data: null, error: { code: '', message: 'down' } } : { data: [link({ id: 'a' })], error: null }
    ).client
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.isLoadingError).toBe(true))
    failing = false
    await act(async () => { await result.current.refetch() })
    await waitFor(() => expect(result.current.links.map((r) => r.id)).toEqual(['a']))
    expect(result.current.isLoadingError).toBe(false)
  })

  it('取引先が無い・enabled が false の間は取りに行かない', () => {
    const mock = setup([])
    render(newClient(), '')
    render(newClient(), ACC, false)
    expect(mock.calls).toHaveLength(0)
  })
})

describe('useCrmAccountProjects — 結ぶ（楽観的）', () => {
  it('通信の前に末尾へ出る。DB の列だけ返事で差し替わり、組織の一覧を古くする', async () => {
    const d = deferred()
    const { mock } = setupDb([link({ id: 'a' })], (call, db) =>
      hasOp(call, 'insert') ? d.promise.then((r) => { db.push(r.data as CrmAccountProject); return r }) : undefined
    )
    const qc = newClient()
    const byOrg = crmQueryKeys.accountProjectsByProject(ORG, 'proj-x')
    qc.setQueryData(byOrg, [])
    const { result } = render(qc)
    await waitFor(() => expect(result.current.links).toHaveLength(1))

    let p: Promise<unknown> = Promise.resolve()
    act(() => { p = result.current.linkProject('proj-new') })
    await waitFor(() => expect(result.current.links).toHaveLength(2))
    const added = result.current.links[1]
    expect(added).toMatchObject({ project_space_id: 'proj-new', space_id: SPACE, org_id: ORG, account_id: ACC, created_by: 'user-me' })

    await act(async () => {
      d.resolve({ data: { ...added, updated_at: '2026-02-02T00:00:00+09:00', created_by: 'srv' }, error: null })
      await p
    })
    await waitFor(() => expect(result.current.links[1].updated_at).toBe('2026-02-02T00:00:00+09:00'))
    const w = writes(mock)[0]
    expect(w.table).toBe('crm_account_projects')
    expect(opArgs(w, 'insert')?.[0]).toEqual({
      id: added.id, space_id: SPACE, org_id: ORG, account_id: ACC, project_space_id: 'proj-new',
    })
    expect(qc.getQueryState(byOrg)?.isInvalidated).toBe(true)
  })

  it('失敗したら行を消して、エラーを投げる', async () => {
    setup([link({ id: 'a' })], () => ({ data: null, error: { code: '42501', message: 'rls' } }))
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.links).toHaveLength(1))
    let thrown: unknown
    await act(async () => { await result.current.linkProject('proj-new').catch((e) => { thrown = e }) })
    expect(thrown).toBeTruthy()
    await waitFor(() => expect(result.current.links.map((r) => r.id)).toEqual(['a']))
  })

  it('すでに結んだプロジェクトは通信せずに断る', async () => {
    const mock = setup([link({ id: 'a', project_space_id: 'proj-1' })])
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.links).toHaveLength(1))
    await act(async () => { await expect(result.current.linkProject('proj-1')).rejects.toThrow() })
    expect(writes(mock)).toHaveLength(0)
  })
})

describe('useCrmAccountProjects — 返事を待つ間に一覧が取り直されたとき', () => {
  it('楽観行が DB の一覧で置き換わって消えていたら、INSERT が通ったあとに取り直す', async () => {
    const d = deferred()
    const mock = setup([link({ id: 'a' })], () => d.promise)
    const qc = newClient()
    const { result } = render(qc)
    await waitFor(() => expect(result.current.links).toHaveLength(1))

    let p: Promise<unknown> = Promise.resolve()
    act(() => { p = result.current.linkProject('proj-new') })
    await waitFor(() => expect(result.current.links).toHaveLength(2))
    const added = result.current.links[1]
    // 開き直しなどで取り直しが走り、楽観行が DB の一覧（まだ新しい行が無い）で置き換わった
    act(() => { qc.setQueryData(crmQueryKeys.accountProjects(SPACE, ACC), [link({ id: 'a' })]) })
    const readsBefore = mock.calls.filter(isRead).length

    await act(async () => {
      d.resolve({ data: { ...added }, error: null })
      await p
    })
    await waitFor(() => expect(mock.calls.filter(isRead).length).toBeGreaterThan(readsBefore))
  })
})

describe('useCrmAccountProjects — 書き込みの確定前に始まった取得が、確定のあとに届いても戻さない', () => {
  it('結ぶ: 結ぶ最中に始まった取得（結ぶ前の一覧）が、INSERT の返事のあとに届いても、結んだ行は消えない', async () => {
    const insert = deferred()
    const staleRead = deferred()
    let reads = 0
    let insertedId = ''
    const mock = makeSupabaseMock((call) => {
      if (isRead(call)) {
        reads += 1
        if (reads === 2) return staleRead.promise
        return { data: insertedId ? [link({ id: 'a' }), link({ id: insertedId, project_space_id: 'proj-new', created_at: '2026-06-01T00:00:00+00:00' })] : [link({ id: 'a' })], error: null }
      }
      insertedId = (opArgs(call, 'insert')?.[0] as { id: string }).id
      return insert.promise
    })
    mocks.client = mock.client
    const qc = newClient()
    const { result } = render(qc)
    await waitFor(() => expect(result.current.links).toHaveLength(1))

    let p: Promise<unknown> = Promise.resolve()
    act(() => { p = result.current.linkProject('proj-new') })
    await waitFor(() => expect(result.current.links).toHaveLength(2))
    const added = result.current.links[1]
    // 結ぶ最中に取り直しが始まる（フォーカス復帰など）。DB はまだ結ぶ前の一覧を返す
    act(() => { void qc.refetchQueries({ queryKey: crmQueryKeys.accountProjects(SPACE, ACC) }) })
    await waitFor(() => expect(reads).toBe(2))

    await act(async () => { insert.resolve({ data: { ...added }, error: null }); await p })
    // INSERT の返事のあとで、結ぶ前の一覧が届く
    await act(async () => { staleRead.resolve({ data: [link({ id: 'a' })], error: null }); await Promise.resolve() })
    await waitFor(() => expect(cached(qc).map((r) => r.id)).toEqual(['a', added.id]))
    expect(result.current.pendingIds.size).toBe(0)
  })

  it('外す: 外す最中に始まった取得（外す前の一覧）が、DELETE の返事のあとに届いても、外した行は戻らない', async () => {
    const del = deferred()
    const staleRead = deferred()
    let reads = 0
    let deleted = false
    const mock = makeSupabaseMock((call) => {
      if (isRead(call)) {
        reads += 1
        if (reads === 2) return staleRead.promise
        return { data: deleted ? [link({ id: 'b' })] : [link({ id: 'a' }), link({ id: 'b' })], error: null }
      }
      deleted = true
      return del.promise
    })
    mocks.client = mock.client
    const qc = newClient()
    const { result } = render(qc)
    await waitFor(() => expect(result.current.links).toHaveLength(2))

    let p: Promise<void> = Promise.resolve()
    act(() => { p = result.current.unlinkProject('a') })
    await waitFor(() => expect(result.current.links.map((r) => r.id)).toEqual(['b']))
    act(() => { void qc.refetchQueries({ queryKey: crmQueryKeys.accountProjects(SPACE, ACC) }) })
    await waitFor(() => expect(reads).toBe(2))

    await act(async () => { del.resolve({ data: [{ id: 'a' }], error: null }); await p })
    await act(async () => { staleRead.resolve({ data: [link({ id: 'a' }), link({ id: 'b' })], error: null }); await Promise.resolve() })
    await waitFor(() => expect(cached(qc).map((r) => r.id)).toEqual(['b']))
  })
})

describe('useCrmAccountProjects — 確定した書き込みは、どの順で取得が届いても戻らない', () => {
  it('外す: 外す最中の取得（外す前の一覧）が DELETE の返事より先に届いても、返事のあとに外した行は消える', async () => {
    const del = deferred()
    const earlyRead = deferred()
    const first = [link({ id: 'a' }), link({ id: 'b' })]
    let reads = 0
    const mock = makeSupabaseMock((call) => {
      if (isRead(call)) {
        reads += 1
        if (reads === 1) return { data: first, error: null }
        if (reads === 2) return earlyRead.promise
        return { data: [link({ id: 'b' })], error: null }
      }
      return del.promise
    })
    mocks.client = mock.client
    const qc = newClient()
    const { result } = render(qc)
    await waitFor(() => expect(result.current.links).toHaveLength(2))

    let p: Promise<void> = Promise.resolve()
    act(() => { p = result.current.unlinkProject('a') })
    await waitFor(() => expect(cached(qc).map((r) => r.id)).toEqual(['b']))
    act(() => { void qc.refetchQueries({ queryKey: crmQueryKeys.accountProjects(SPACE, ACC) }) })
    await waitFor(() => expect(reads).toBe(2))
    // DELETE の返事より先に、外す前の一覧が届いて、外した行が戻る
    await act(async () => { earlyRead.resolve({ data: first, error: null }); await Promise.resolve() })
    await waitFor(() => expect(cached(qc).map((r) => r.id)).toEqual(['a', 'b']))

    await act(async () => { del.resolve({ data: [{ id: 'a' }], error: null }); await p })
    expect(cached(qc).map((r) => r.id)).toEqual(['b'])
  })

  it('結ぶ: 結ぶ最中の取得（結ぶ前の一覧）が INSERT の返事より先に届いて楽観行が消えても、返事のあとに結んだ行が戻る', async () => {
    const insert = deferred()
    const earlyRead = deferred()
    let reads = 0
    let inserted: CrmAccountProject | null = null
    const mock = makeSupabaseMock((call) => {
      if (isRead(call)) {
        reads += 1
        if (reads === 2) return earlyRead.promise
        return { data: inserted ? [link({ id: 'a' }), inserted] : [link({ id: 'a' })], error: null }
      }
      return insert.promise
    })
    mocks.client = mock.client
    const qc = newClient()
    const { result } = render(qc)
    await waitFor(() => expect(result.current.links).toHaveLength(1))

    let p: Promise<unknown> = Promise.resolve()
    act(() => { p = result.current.linkProject('proj-new') })
    await waitFor(() => expect(result.current.links).toHaveLength(2))
    const added = result.current.links[1]
    act(() => { void qc.refetchQueries({ queryKey: crmQueryKeys.accountProjects(SPACE, ACC) }) })
    await waitFor(() => expect(reads).toBe(2))
    // INSERT の返事より先に、結ぶ前の一覧が届いて、楽観行が消える
    await act(async () => { earlyRead.resolve({ data: [link({ id: 'a' })], error: null }); await Promise.resolve() })
    await waitFor(() => expect(cached(qc).map((r) => r.id)).toEqual(['a']))

    // 返事のあとは、確定した行を足し、確定後の取り直しで DB と一致する
    inserted = { ...added }
    await act(async () => { insert.resolve({ data: { ...added }, error: null }); await p })
    await waitFor(() => expect(reads).toBeGreaterThanOrEqual(3))
    await waitFor(() => expect(cached(qc).map((r) => r.id)).toEqual(['a', added.id]))
  })

  it('結ぶ: 取得が確定のあとに始まったなら、その結果（他の人が外した行を含まない）をそのまま使う。外された行を足し戻さない', async () => {
    const { db } = setupDb([link({ id: 'a' })])
    const qc = newClient()
    const { result } = render(qc)
    await waitFor(() => expect(result.current.links).toHaveLength(1))

    await act(async () => { await result.current.linkProject('proj-new') })
    await waitFor(() => expect(cached(qc).map((r) => r.project_space_id)).toEqual(['proj-a', 'proj-new']))
    // そのあとで別の利用者が、結んだ行を外した。確定後に始まる取得は、DB の今の状態を返す
    db.splice(db.findIndex((r) => r.project_space_id === 'proj-new'), 1)
    await act(async () => { await qc.refetchQueries({ queryKey: crmQueryKeys.accountProjects(SPACE, ACC) }) })
    expect(cached(qc).map((r) => r.project_space_id)).toEqual(['proj-a'])
  })

  it('外す: 取得が確定のあとに始まったなら、その結果（他の人が足した行を含む）をそのまま使う', async () => {
    const { db } = setupDb([link({ id: 'a' }), link({ id: 'b' })])
    const qc = newClient()
    const { result } = render(qc)
    await waitFor(() => expect(result.current.links).toHaveLength(2))

    await act(async () => { await result.current.unlinkProject('a') })
    await waitFor(() => expect(cached(qc).map((r) => r.id)).toEqual(['b']))
    db.push(link({ id: 'c' }))
    await act(async () => { await qc.refetchQueries({ queryKey: crmQueryKeys.accountProjects(SPACE, ACC) }) })
    expect(cached(qc).map((r) => r.id)).toEqual(['b', 'c'])
  })
})

describe('useCrmAccountProjects — 結果が分からない結びの照合は、そのプロジェクトの行だけを取り込む', () => {
  function setupConfirm() {
    const confirmRead = deferred()
    let reads = 0
    let inserts = 0
    // 1 回目の INSERT は DB に入ったあとで応答を失う（通信例外）。照合の取得（2 回目の読み）は、止めたまま古い一覧を返す
    const db = [link({ id: 'a' })]
    const mock = makeSupabaseMock((call) => {
      if (isRead(call)) {
        reads += 1
        if (reads === 2) return confirmRead.promise
        return { data: db.map((r) => ({ ...r })), error: null }
      }
      if (hasOp(call, 'delete')) {
        const i = db.findIndex((r) => r.id === 'a')
        if (i >= 0) db.splice(i, 1)
        return { data: [{ id: 'a' }], error: null }
      }
      inserts += 1
      const row = opArgs(call, 'insert')?.[0] as { id: string }
      if (inserts === 1) {
        db.push(link({ id: 'srv-1', project_space_id: 'proj-new' }))
        return Promise.reject(new Error('network down'))
      }
      const stored = link({ id: row.id, project_space_id: 'proj-b' })
      db.push(stored)
      return { data: { ...stored }, error: null }
    })
    mocks.client = mock.client
    return { confirmRead }
  }

  it('照合の取得を待つ間に別の結びが確定しても、その行は消えない（照合の取得は古い一覧）', async () => {
    const { confirmRead } = setupConfirm()
    const qc = newClient()
    const { result } = render(qc)
    await waitFor(() => expect(result.current.links).toHaveLength(1))

    let p1: Promise<void> = Promise.resolve()
    act(() => { p1 = result.current.linkProject('proj-new') })
    await waitFor(() => expect(result.current.links).toHaveLength(2))
    await act(async () => { await result.current.linkProject('proj-b') })
    expect(cached(qc).map((r) => r.project_space_id)).toContain('proj-b')

    await act(async () => {
      confirmRead.resolve({ data: [link({ id: 'a' }), link({ id: 'srv-1', project_space_id: 'proj-new' })], error: null })
      await p1
    })
    // 照合の取得は古い一覧だが、確定した行だけを取り込み、確定後の取り直しで DB と一致する
    await waitFor(() => expect(cached(qc).map((r) => r.project_space_id).sort()).toEqual(['proj-a', 'proj-b', 'proj-new'].sort()))
  })

  it('照合の取得を待つ間に別の行を外していても、その行は復活しない', async () => {
    const { confirmRead } = setupConfirm()
    const qc = newClient()
    const { result } = render(qc)
    await waitFor(() => expect(result.current.links).toHaveLength(1))

    let p1: Promise<void> = Promise.resolve()
    act(() => { p1 = result.current.linkProject('proj-new') })
    await waitFor(() => expect(result.current.links).toHaveLength(2))
    await act(async () => { await result.current.unlinkProject('a') })
    expect(cached(qc).map((r) => r.id)).not.toContain('a')

    await act(async () => {
      confirmRead.resolve({ data: [link({ id: 'a' }), link({ id: 'srv-1', project_space_id: 'proj-new' })], error: null })
      await p1
    })
    // 外した行は、照合の古い一覧からは戻らず、確定後の取り直しで DB と一致する
    await waitFor(() => expect(cached(qc).map((r) => r.id)).toEqual(['srv-1']))
  })
})

describe('useCrmAccountProjectsByProject — 初回の取得中に結んだら、古い応答でメニューを残さない', () => {
  it('キャッシュが空のまま先行の取得が走っていても、確定後に取り直し、先行の（結ぶ前の）応答が後から届いても新しい行が出る', async () => {
    const staleByProject = deferred()
    let byProjectReads = 0
    const byProjectRow = {
      id: 'srv-new', space_id: SPACE, account_id: ACC, project_space_id: 'proj-new', crm_accounts: { name: '株式会社A' },
    }
    const mock = makeSupabaseMock((call) => {
      // プロジェクト側の読みは、取引先の名前を埋め込んだ select（取引先ごとの一覧の読みと見分ける）
      if (String(opArgs(call, 'select')?.[0]).includes('crm_accounts')) {
        byProjectReads += 1
        if (byProjectReads === 1) return staleByProject.promise
        return { data: [byProjectRow], error: null }
      }
      if (isRead(call)) return { data: [], error: null }
      return { data: { ...link({ id: 'srv-new', project_space_id: 'proj-new' }) }, error: null }
    })
    mocks.client = mock.client
    const qc = newClient()
    const both = renderHook(
      () => ({
        list: useCrmAccountProjects({ spaceId: SPACE, orgId: ORG, accountId: ACC, meId: 'user-me' }),
        nav: useCrmAccountProjectsByProject(ORG, 'proj-new'),
      }),
      { wrapper: wrap(qc) }
    )
    await waitFor(() => expect(both.result.current.list.isPending).toBe(false))
    await waitFor(() => expect(byProjectReads).toBe(1))

    await act(async () => { await both.result.current.list.linkProject('proj-new') })
    // 結ぶ前に始まった取得の応答が、確定のあとに届く
    await act(async () => { staleByProject.resolve({ data: [], error: null }); await Promise.resolve() })
    await waitFor(() => expect(both.result.current.nav.rows.map((r) => r.id)).toEqual(['srv-new']))
    expect(byProjectReads).toBeGreaterThanOrEqual(2)
  })
})

describe('useCrmAccountProjects — 結んだ結果が分からないとき（応答が無い・一意制約違反）は DB を見て決める', () => {
  const dbHasLink = () => [link({ id: 'a' }), link({ id: 'srv-1', project_space_id: 'proj-new' })]

  it('INSERT が通信例外で落ちても、DB に同じ取引先とプロジェクトの組があれば成功。一覧にその行が残り、組織の一覧も古くする', async () => {
    let inserted = false
    const mock = makeSupabaseMock((call) => {
      if (isRead(call)) return { data: inserted ? dbHasLink() : [link({ id: 'a' })], error: null }
      inserted = true
      return Promise.reject(new Error('network down'))
    })
    mocks.client = mock.client
    const qc = newClient()
    const byOrg = crmQueryKeys.accountProjectsByOrg(ORG)
    qc.setQueryData(byOrg, [])
    const { result } = render(qc)
    await waitFor(() => expect(result.current.links.map((r) => r.id)).toEqual(['a']))
    let thrown: unknown = null
    await act(async () => { await result.current.linkProject('proj-new').catch((e) => { thrown = e }) })
    expect(thrown).toBeNull()
    await waitFor(() => expect(cached(qc).map((r) => r.project_space_id)).toContain('proj-new'))
    expect(cached(qc).filter((r) => r.project_space_id === 'proj-new')).toHaveLength(1)
    expect(result.current.pendingIds.size).toBe(0)
    expect(qc.getQueryState(byOrg)?.isInvalidated).toBe(true)
  })

  it('結果の確認は一覧を読まず、営業 space・取引先・プロジェクトを指定した 1 行だけを取る（一覧が 1,000 件を超えていても登録済みと分かる）', async () => {
    const many = Array.from({ length: 1005 }, (_, i) => link({ id: `r${String(i).padStart(4, '0')}` }))
    const target = link({ id: 'zsrv-1', project_space_id: 'proj-new' })
    let inserted = false
    const mock = makeSupabaseMock((call) => {
      if (isRead(call)) {
        if (hasOp(call, 'maybeSingle')) {
          const eqs = call.ops.filter((o) => o.op === 'eq').map((o) => o.args as [string, unknown])
          const row = inserted ? target : null
          return { data: row && eqs.every(([c, v]) => (row as unknown as Record<string, unknown>)[c] === v) ? row : null, error: null }
        }
        // 結べていた行は一覧の 1,006 件目（1 ページ目には入らない）
        return pagedReader(() => (inserted ? [...many, target] : many))(call)
      }
      inserted = true
      return Promise.reject(new Error('network down'))
    })
    mocks.client = mock.client
    const qc = newClient()
    const { result } = render(qc)
    await waitFor(() => expect(result.current.links).toHaveLength(1005))
    let thrown: unknown = null
    await act(async () => { await result.current.linkProject('proj-new').catch((e) => { thrown = e }) })
    expect(thrown).toBeNull()
    const checks = mock.calls.filter((c) => isRead(c) && hasOp(c, 'maybeSingle'))
    expect(checks).toHaveLength(1)
    expect(checks[0].ops.filter((o) => o.op === 'eq').map((o) => o.args)).toEqual([
      ['space_id', SPACE],
      ['account_id', ACC],
      ['project_space_id', 'proj-new'],
    ])
    expect(hasOp(checks[0], 'range')).toBe(false)
    await waitFor(() => expect(cached(qc).filter((r) => r.project_space_id === 'proj-new')).toHaveLength(1))
    expect(cached(qc)).toHaveLength(1006)
    expect(result.current.pendingIds.size).toBe(0)
  })

  it('一意制約違反（23505）でも、DB に同じ組があれば成功として扱う（結び直しで二重に失敗表示しない）', async () => {
    let attempted = false
    const mock = makeSupabaseMock((call) => {
      if (isRead(call)) return { data: attempted ? dbHasLink() : [link({ id: 'a' })], error: null }
      attempted = true
      return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint' } }
    })
    mocks.client = mock.client
    const qc = newClient()
    const { result } = render(qc)
    await waitFor(() => expect(result.current.links).toHaveLength(1))
    let thrown: unknown = null
    await act(async () => { await result.current.linkProject('proj-new').catch((e) => { thrown = e }) })
    expect(thrown).toBeNull()
    await waitFor(() => expect(cached(qc).filter((r) => r.project_space_id === 'proj-new')).toHaveLength(1))
    expect(cached(qc).some((r) => (r as { __pending?: boolean }).__pending)).toBe(false)
  })

  it('応答が無く（エラーに DB のコードが無い）、DB にも組が無ければ、行を戻してエラーを投げる', async () => {
    let attempted = false
    const mock = makeSupabaseMock((call) => {
      if (isRead(call)) return { data: [link({ id: 'a' })], error: null }
      attempted = true
      return { data: null, error: { code: '', message: 'TypeError: Failed to fetch' } }
    })
    mocks.client = mock.client
    const qc = newClient()
    const { result } = render(qc)
    await waitFor(() => expect(result.current.links).toHaveLength(1))
    let thrown: unknown = null
    await act(async () => { await result.current.linkProject('proj-new').catch((e) => { thrown = e }) })
    expect(attempted).toBe(true)
    expect(thrown).toBeTruthy()
    await waitFor(() => expect(cached(qc).map((r) => r.id)).toEqual(['a']))
  })

  it('DB の確認も失敗したら、確認できないまま行を戻してエラーを投げる', async () => {
    const mock = makeSupabaseMock((call) => {
      if (isRead(call)) return mock.calls.filter(isRead).length === 1 ? { data: [link({ id: 'a' })], error: null } : { data: null, error: { code: '', message: 'down' } }
      return Promise.reject(new Error('network down'))
    })
    mocks.client = mock.client
    const qc = newClient()
    const { result } = render(qc)
    await waitFor(() => expect(result.current.links).toHaveLength(1))
    let thrown: unknown = null
    await act(async () => { await result.current.linkProject('proj-new').catch((e) => { thrown = e }) })
    expect(thrown).toBeTruthy()
    await waitFor(() => expect(cached(qc).map((r) => r.id)).toEqual(['a']))
    expect(result.current.pendingIds.size).toBe(0)
  })
})

describe('useCrmAccountProjects — 初回の読み込み中に結んで失敗したら、空にせず取り直す', () => {
  async function failDuringFirstLoad(insert: () => Result | Promise<Result>) {
    const first = deferred()
    let reads = 0
    const mock = makeSupabaseMock((call) => {
      if (isRead(call)) {
        reads += 1
        return reads === 1 ? first.promise : { data: [link({ id: 'a' })], error: null }
      }
      return insert()
    })
    mocks.client = mock.client
    const qc = newClient()
    const { result } = render(qc)
    await waitFor(() => expect(mock.calls.filter(isRead)).toHaveLength(1))
    // 初回の取得はまだ返っていない
    expect(result.current.isPending).toBe(true)
    let thrown: unknown
    await act(async () => { await result.current.linkProject('proj-new').catch((e) => { thrown = e }) })
    return { result, qc, mock, thrown }
  }

  it('INSERT がエラーを返したとき: 楽観行を戻し、取得を再開して DB の結びつきを出す（空配列を確定させない）', async () => {
    const { result, mock, thrown } = await failDuringFirstLoad(() => ({ data: null, error: { code: '42501', message: 'rls' } }))
    expect(thrown).toBeTruthy()
    await waitFor(() => expect(result.current.links.map((r) => r.id)).toEqual(['a']))
    expect(mock.calls.filter(isRead).length).toBeGreaterThanOrEqual(2)
    expect(result.current.pendingIds.size).toBe(0)
  })

  it('INSERT が通信例外で落ちたとき: 同じく楽観行を戻し、取得を再開する', async () => {
    const { result, mock, thrown } = await failDuringFirstLoad(() => Promise.reject(new Error('network down')))
    expect(thrown).toBeInstanceOf(Error)
    await waitFor(() => expect(result.current.links.map((r) => r.id)).toEqual(['a']))
    expect(mock.calls.filter(isRead).length).toBeGreaterThanOrEqual(2)
    expect(result.current.pendingIds.size).toBe(0)
  })

  it('一覧を読めたあとの失敗（DB が断った）でも、行を戻したあとに取り直して DB と一致させる', async () => {
    const mock = setup([link({ id: 'a' })], () => ({ data: null, error: { code: '42501', message: 'rls' } }))
    const qc = newClient()
    const { result } = render(qc)
    await waitFor(() => expect(result.current.links).toHaveLength(1))
    const readsBefore = mock.calls.filter(isRead).length
    await act(async () => { await result.current.linkProject('proj-new').catch(() => {}) })
    expect(result.current.links.map((r) => r.id)).toEqual(['a'])
    await waitFor(() => expect(mock.calls.filter(isRead).length).toBeGreaterThan(readsBefore))
    expect(result.current.links.map((r) => r.id)).toEqual(['a'])
  })
})

describe('useCrmAccountProjects — 一覧を一度も読めていない間は、書き込みの取り消しのあとも取得失敗と再読み込みを出す', () => {
  const DOWN: Result = { data: null, error: { code: '', message: 'down' } }
  const REJECTED: Result = { data: null, error: { code: '42501', message: 'rls' } }

  it('初回の取得が失敗 → 追加が失敗 → 直後の再取得も失敗しても、取得失敗の印が立ち続け、空の一覧を「読めた」ことにしない。refetch で読める', async () => {
    let readFails = true
    const mock = makeSupabaseMock((call) => (isRead(call) ? (readFails ? DOWN : { data: [link({ id: 'a' })], error: null }) : REJECTED))
    mocks.client = mock.client
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.isLoadingError).toBe(true))
    const readsBefore = mock.calls.filter(isRead).length

    await act(async () => { await result.current.linkProject('proj-new').catch(() => {}) })
    await waitFor(() => expect(mock.calls.filter(isRead).length).toBeGreaterThan(readsBefore))
    await waitFor(() => expect(result.current.error).toBeTruthy())

    expect(result.current.links).toEqual([])
    expect(result.current.isLoadingError).toBe(true)

    readFails = false
    await act(async () => { await result.current.refetch() })
    await waitFor(() => expect(result.current.links.map((r) => r.id)).toEqual(['a']))
    expect(result.current.isLoadingError).toBe(false)
  })

  it('画面（AccountProjectsSection）にも「読み込めませんでした」と「もう一度読み込む」が出続け、「まだありません」には戻らない', async () => {
    const mock = makeSupabaseMock((call) => (isRead(call) ? DOWN : REJECTED))
    mocks.client = mock.client
    const apiRef: { current: ReturnType<typeof useCrmAccountProjects> | null } = { current: null }
    function Harness() {
      const r = useCrmAccountProjects({ spaceId: SPACE, orgId: ORG, accountId: ACC, meId: 'user-me' })
      // 描画のたびに最新の結果を外へ渡す（テストが linkProject・error を読むため）
      useEffect(() => {
        apiRef.current = r
      })
      return (
        <AccountProjectsSection
          items={r.links.map((l) => ({ id: l.id, name: l.project_space_id, href: null }))}
          isPending={r.isPending}
          isLoadingError={r.isLoadingError}
          onReload={() => void r.refetch()}
          onLink={r.linkProject}
          canEdit
        />
      )
    }
    renderUi(<QueryClientProvider client={newClient()}><Harness /></QueryClientProvider>)
    await screen.findByText('結んだプロジェクトを読み込めませんでした')
    const readsBefore = mock.calls.filter(isRead).length

    await act(async () => { await apiRef.current!.linkProject('proj-new').catch(() => {}) })
    await waitFor(() => expect(mock.calls.filter(isRead).length).toBeGreaterThan(readsBefore))
    await waitFor(() => expect(apiRef.current!.error).toBeTruthy())

    expect(screen.getByRole('alert')).toHaveTextContent('結んだプロジェクトを読み込めませんでした')
    expect(screen.getByRole('button', { name: 'もう一度読み込む' })).toBeInTheDocument()
    expect(screen.queryByText('結んだプロジェクトはまだありません')).toBeNull()
  })

  it('初回の取得の途中で結んで失敗し、取り直しも失敗したときも、失敗の印が立つ（空配列を「読めた」ことにしない）', async () => {
    const first = deferred()
    let reads = 0
    mocks.client = makeSupabaseMock((call) => {
      if (isRead(call)) {
        reads += 1
        return reads === 1 ? first.promise : DOWN
      }
      return REJECTED
    }).client
    const { result } = render(newClient())
    await waitFor(() => expect(reads).toBe(1))
    await act(async () => { await result.current.linkProject('proj-new').catch(() => {}) })
    await waitFor(() => expect(result.current.error).toBeTruthy())
    expect(result.current.links).toEqual([])
    expect(result.current.isLoadingError).toBe(true)
  })

  it('一度サーバーから読めたあとの再取得の失敗では、読めた一覧を出したまま（失敗の印は立てない）', async () => {
    let readFails = false
    const mock = makeSupabaseMock((call) => (isRead(call) ? (readFails ? DOWN : { data: [link({ id: 'a' })], error: null }) : REJECTED))
    mocks.client = mock.client
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.links.map((r) => r.id)).toEqual(['a']))
    readFails = true
    const readsBefore = mock.calls.filter(isRead).length

    await act(async () => { await result.current.linkProject('proj-new').catch(() => {}) })
    await waitFor(() => expect(mock.calls.filter(isRead).length).toBeGreaterThan(readsBefore))
    await waitFor(() => expect(result.current.error).toBeTruthy())

    expect(result.current.links.map((r) => r.id)).toEqual(['a'])
    expect(result.current.isLoadingError).toBe(false)
  })

  it('サーバーから読めた結果が空のときは、「まだありません」でよい（失敗の印は立てない）', async () => {
    setup([])
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.isPending).toBe(false))
    expect(result.current.links).toEqual([])
    expect(result.current.isLoadingError).toBe(false)
  })

  /** 画面（AccountProjectsSection）と、最新のフックの結果を外へ渡す入れ物 */
  function mountSection(qc: QueryClient) {
    const apiRef: { current: ReturnType<typeof useCrmAccountProjects> | null } = { current: null }
    function Harness() {
      const r = useCrmAccountProjects({ spaceId: SPACE, orgId: ORG, accountId: ACC, meId: 'user-me' })
      useEffect(() => {
        apiRef.current = r
      })
      return (
        <AccountProjectsSection
          items={r.links.map((l) => ({ id: l.id, name: l.project_space_id, href: null }))}
          isPending={r.isPending}
          isLoadingError={r.isLoadingError}
          onReload={() => void r.refetch()}
          onLink={r.linkProject}
          canEdit
        />
      )
    }
    renderUi(<QueryClientProvider client={qc}><Harness /></QueryClientProvider>)
    return apiRef
  }

  it('初回の取得が失敗 → オフライン中に結ぶのも失敗 → 取り消し → 再取得が paused の間も、「まだありません」を出さず、失敗と再読み込みを出す。再接続で読めたら一覧が出る', async () => {
    let readFails = true
    const mock = makeSupabaseMock((call) => (isRead(call) ? (readFails ? DOWN : { data: [link({ id: 'a' })], error: null }) : REJECTED))
    mocks.client = mock.client
    const apiRef = mountSection(newClient())
    await screen.findByText('結んだプロジェクトを読み込めませんでした')

    onlineManager.setOnline(false)
    try {
      await act(async () => { await apiRef.current!.linkProject('proj-new').catch(() => {}) })
      // 取り消しのあと、再取得は paused のまま（fetchStatus が paused になるまで待つ）
      await waitFor(() => expect(apiRef.current!.error).toBeNull())
      expect(screen.queryByText('結んだプロジェクトはまだありません')).toBeNull()
      expect(screen.getByRole('alert')).toHaveTextContent('結んだプロジェクトを読み込めませんでした')
      expect(screen.getByRole('button', { name: 'もう一度読み込む' })).toBeInTheDocument()
      expect(apiRef.current!.isLoadingError).toBe(true)
      expect(apiRef.current!.links).toEqual([])
    } finally {
      readFails = false
      await act(async () => { onlineManager.setOnline(true) })
    }
    await screen.findByTestId('crm-account-project-row-a')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByText('結んだプロジェクトはまだありません')).toBeNull()
  })

  it('初回の取得が終わる前に結ぶと、INSERT の応答待ちの間も、応答待ちの行と「読み込めませんでした」（＋もう一度読み込む）が両方出る', async () => {
    const firstRead = deferred()
    const insertHold = deferred()
    const mock = makeSupabaseMock((call) => (isRead(call) ? firstRead.promise : insertHold.promise))
    mocks.client = mock.client
    const apiRef = mountSection(newClient())
    await waitFor(() => expect(mock.calls.filter(isRead).length).toBe(1))

    let linking: Promise<void> | undefined
    await act(async () => { linking = apiRef.current!.linkProject('proj-new').catch(() => {}) })
    await waitFor(() => expect(mock.calls.some((c) => hasOp(c, 'insert'))).toBe(true))

    expect(apiRef.current!.links.map((r) => r.project_space_id)).toEqual(['proj-new'])
    expect(apiRef.current!.isLoadingError).toBe(true)
    expect(screen.getByText('proj-new')).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('結んだプロジェクトを読み込めませんでした')
    expect(screen.getByRole('button', { name: 'もう一度読み込む' })).toBeInTheDocument()
    expect(screen.queryByText('結んだプロジェクトはまだありません')).toBeNull()

    insertHold.resolve({ data: null, error: { code: '42501', message: 'rls' } })
    firstRead.resolve({ data: [], error: null })
    await act(async () => { await linking })
  })

  it('初回の取得を中断 → 結ぶ（INSERT 保留）→ もう一度読み込む → 取得が空で成功しても、応答待ちの行は出たまま外せず、「まだありません」は出ない。INSERT 成功後は行が 1 件だけ', async () => {
    const firstRead = deferred()
    const insertHold = deferred()
    let reads = 0
    let dbRows: CrmAccountProject[] = []
    const mock = makeSupabaseMock((call) => {
      if (!isRead(call)) return insertHold.promise
      reads += 1
      return reads === 1 ? firstRead.promise : { data: dbRows.map((r) => ({ ...r })), error: null }
    })
    mocks.client = mock.client
    const apiRef: { current: ReturnType<typeof useCrmAccountProjects> | null } = { current: null }
    function Harness() {
      const r = useCrmAccountProjects({ spaceId: SPACE, orgId: ORG, accountId: ACC, meId: 'user-me' })
      useEffect(() => {
        apiRef.current = r
      })
      return (
        <AccountProjectsSection
          items={r.links.map((l) => ({ id: l.id, name: l.project_space_id, href: null, pending: r.pendingIds.has(l.id) }))}
          isPending={r.isPending}
          isLoadingError={r.isLoadingError}
          onReload={() => void r.refetch()}
          onLink={r.linkProject}
          onUnlink={r.unlinkProject}
          canEdit
        />
      )
    }
    renderUi(<QueryClientProvider client={newClient()}><Harness /></QueryClientProvider>)
    await waitFor(() => expect(mock.calls.filter(isRead).length).toBe(1))

    let linking: Promise<void> | undefined
    await act(async () => { linking = apiRef.current!.linkProject('proj-new').catch(() => {}) })
    await waitFor(() => expect(mock.calls.some((c) => hasOp(c, 'insert'))).toBe(true))
    await screen.findByRole('button', { name: 'もう一度読み込む' })

    // INSERT の応答が来る前に、もう一度読み込む。取得は空で成功する（INSERT はまだ DB に入っていない）
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'もう一度読み込む' })) })
    await waitFor(() => expect(apiRef.current!.isLoadingError).toBe(false))
    expect(reads).toBe(2)
    expect(screen.queryByText('結んだプロジェクトはまだありません')).toBeNull()
    expect(apiRef.current!.links.map((r) => r.project_space_id)).toEqual(['proj-new'])
    expect(screen.getByRole('button', { name: 'proj-newを外す' })).toBeDisabled()

    // INSERT が成功する。再取得は DB の今（INSERT 済み）を返し、行は 1 件だけ（重複しない）
    const inserted = link({ id: 'real', project_space_id: 'proj-new' })
    dbRows = [inserted]
    insertHold.resolve({ data: inserted, error: null })
    await act(async () => { await linking })
    await waitFor(() => expect(apiRef.current!.links.map((r) => r.project_space_id)).toEqual(['proj-new']))
    expect(screen.getAllByText('proj-new')).toHaveLength(1)
    expect(screen.getByRole('button', { name: 'proj-newを外す' })).toBeEnabled()
    firstRead.resolve({ data: [], error: null })
  })

  it('サーバーから一度も読めていない一覧は、取り消しのあとの再取得の間も「まだありません」を出さない（取得中は読み込み中）', async () => {
    const hold = deferred()
    let holdReads = false
    const mock = makeSupabaseMock((call) => (isRead(call) ? (holdReads ? hold.promise : DOWN) : REJECTED))
    mocks.client = mock.client
    const apiRef = mountSection(newClient())
    await screen.findByText('結んだプロジェクトを読み込めませんでした')
    // 次の取得を止めておく（取り消しの再取得が走っている間の表示を見る）
    holdReads = true

    const seen: string[] = []
    const observer = new MutationObserver(() => {
      if (screen.queryByText('結んだプロジェクトはまだありません')) seen.push('empty')
    })
    observer.observe(document.body, { childList: true, subtree: true, characterData: true })
    try {
      await act(async () => { await apiRef.current!.linkProject('proj-new').catch(() => {}) })
      await waitFor(() => expect(screen.getByText('読み込み中…')).toBeInTheDocument())
      expect(screen.queryByText('結んだプロジェクトはまだありません')).toBeNull()
      expect(seen).toEqual([])
    } finally {
      observer.disconnect()
      hold.resolve({ data: [], error: null })
    }
    await screen.findByText('結んだプロジェクトはまだありません')
  })
})

describe('useCrmAccountProjects — 外す（楽観的）', () => {
  it('通信の前に消える。delete を id で送る', async () => {
    const d = deferred()
    const mock = setup([link({ id: 'a' }), link({ id: 'b' })], () => d.promise)
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.links).toHaveLength(2))
    let p: Promise<void> = Promise.resolve()
    act(() => { p = result.current.unlinkProject('a') })
    await waitFor(() => expect(result.current.links.map((r) => r.id)).toEqual(['b']))
    await act(async () => { d.resolve({ data: null, error: null }); await p })
    const w = writes(mock)[0]
    expect(hasOp(w, 'delete')).toBe(true)
    expect(opArgs(w, 'eq')).toEqual(['id', 'a'])
  })

  it('失敗したら元の位置へ戻して、エラーを投げる', async () => {
    setup([link({ id: 'a' }), link({ id: 'b' }), link({ id: 'c' })], () => ({ data: null, error: { message: 'ng' } }))
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.links).toHaveLength(3))
    let thrown: unknown
    await act(async () => { await result.current.unlinkProject('b').catch((e) => { thrown = e }) })
    expect(thrown).toBeTruthy()
    await waitFor(() => expect(result.current.links.map((r) => r.id)).toEqual(['a', 'b', 'c']))
  })
})

describe('useCrmAccountProjects — 追加の反映中は外せない・0 行の削除は取り直す', () => {
  it('追加が DB に入るまで、その行は外せない（pendingIds に入り、delete も送らない）。入ったら外せる', async () => {
    const d = deferred()
    const mock = setup([link({ id: 'a' })], (call) => (hasOp(call, 'insert') ? d.promise : { data: [{ id: 'x' }], error: null }))
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.links).toHaveLength(1))

    let p: Promise<unknown> = Promise.resolve()
    act(() => { p = result.current.linkProject('proj-new') })
    await waitFor(() => expect(result.current.links).toHaveLength(2))
    const added = result.current.links[1]
    expect(result.current.pendingIds.has(added.id)).toBe(true)
    expect(result.current.pendingIds.has('a')).toBe(false)

    await act(async () => { await expect(result.current.unlinkProject(added.id)).rejects.toThrow() })
    expect(writes(mock).filter((c) => hasOp(c, 'delete'))).toHaveLength(0)
    expect(result.current.links.map((r) => r.id)).toEqual(['a', added.id])

    await act(async () => { d.resolve({ data: added, error: null }); await p })
    await waitFor(() => expect(result.current.pendingIds.has(added.id)).toBe(false))
    await act(async () => { await result.current.unlinkProject(added.id) })
    expect(writes(mock).filter((c) => hasOp(c, 'delete'))).toHaveLength(1)
  })

  it('追加の返事を待つ間にフックを作り直しても（別の CRM ページへ行って同じ取引先を開き直す）、その行は外せない。delete も送らない', async () => {
    const d = deferred()
    const mock = setup([link({ id: 'a' })], (call) => (hasOp(call, 'insert') ? d.promise : { data: [{ id: 'x' }], error: null }))
    // 開き直しで取り直しが走らない（キャッシュが新しい）ときの話。取り直しが走れば、楽観行は DB の一覧で置き換わる
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
    const first = render(qc)
    await waitFor(() => expect(first.result.current.links).toHaveLength(1))

    let p: Promise<unknown> = Promise.resolve()
    act(() => { p = first.result.current.linkProject('proj-new') })
    await waitFor(() => expect(first.result.current.links).toHaveLength(2))
    const added = first.result.current.links[1]
    first.unmount()

    // 同じ QueryClient で、同じ取引先を開き直す（別のインスタンス）
    const second = render(qc)
    await waitFor(() => expect(second.result.current.links).toHaveLength(2))
    expect(second.result.current.pendingIds.has(added.id)).toBe(true)
    await act(async () => { await expect(second.result.current.unlinkProject(added.id)).rejects.toThrow() })
    expect(writes(mock).filter((c) => hasOp(c, 'delete'))).toHaveLength(0)
    expect(cached(qc).map((r) => r.id)).toEqual(['a', added.id])

    // 返事が来れば（フックが作り直されていても）印は外れ、外せる
    await act(async () => { d.resolve({ data: added, error: null }); await p })
    await waitFor(() => expect(second.result.current.pendingIds.has(added.id)).toBe(false))
    await act(async () => { await second.result.current.unlinkProject(added.id) })
    expect(writes(mock).filter((c) => hasOp(c, 'delete'))).toHaveLength(1)
  })

  it('追加が失敗しても pendingIds から外れる', async () => {
    setup([], () => ({ data: null, error: { message: 'ng' } }))
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.isPending).toBe(false))
    await act(async () => { await result.current.linkProject('proj-new').catch(() => {}) })
    expect(result.current.pendingIds.size).toBe(0)
  })

  it('delete が 0 行（権限が変わった・先に消えた）なら、一覧を取り直して DB に合わせる', async () => {
    const dbRows = [link({ id: 'a' }), link({ id: 'b' })]
    const mock = makeSupabaseMock((call) => (isRead(call) ? { data: dbRows, error: null } : { data: [], error: null }))
    mocks.client = mock.client
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.links).toHaveLength(2))
    const readsBefore = mock.calls.filter(isRead).length

    await act(async () => { await result.current.unlinkProject('a') })
    // 取り直しの結果（DB には a が残っている）で、画面の行が戻る
    await waitFor(() => expect(mock.calls.filter(isRead).length).toBeGreaterThan(readsBefore))
    await waitFor(() => expect(result.current.links.map((r) => r.id)).toEqual(['a', 'b']))
  })

  it('delete が 1 行消したときも、確定のあとに取り直す（確定後に始まる取得が DB の今の状態を返す）', async () => {
    const { mock } = setupDb([link({ id: 'a' }), link({ id: 'b' })])
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.links).toHaveLength(2))
    const readsBefore = mock.calls.filter(isRead).length
    await act(async () => { await result.current.unlinkProject('a') })
    await waitFor(() => expect(mock.calls.filter(isRead).length).toBeGreaterThan(readsBefore))
    await waitFor(() => expect(result.current.links.map((r) => r.id)).toEqual(['b']))
  })
})

describe('useCrmAccountProjects — 同じ取引先×プロジェクトの応答待ちがあれば、もう一度結ばない', () => {
  it('応答待ちの間に同じ組で linkProject を呼んでも INSERT は 1 回だけ。links に同じプロジェクトが 1 件だけ', async () => {
    const d = deferred()
    const { mock, db } = setupDb([], (call) => (hasOp(call, 'insert') ? d.promise : undefined))
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.isPending).toBe(false))

    let first: Promise<unknown> = Promise.resolve()
    act(() => { first = result.current.linkProject('proj-A') })
    await waitFor(() => expect(result.current.links).toHaveLength(1))

    // 2 本目は黙って成功にせず、1 本目の結果を待つ（INSERT は送らない）
    let secondDone = false
    let second: Promise<unknown> = Promise.resolve()
    act(() => { second = result.current.linkProject('proj-A').then(() => { secondDone = true }) })
    await new Promise((r) => setTimeout(r, 20))
    expect(secondDone).toBe(false)
    expect(writes(mock).filter((c) => hasOp(c, 'insert'))).toHaveLength(1)
    expect(result.current.links.filter((r) => r.project_space_id === 'proj-A')).toHaveLength(1)

    await act(async () => {
      const inserted = link({ id: 'a', project_space_id: 'proj-A' })
      db.push(inserted)
      d.resolve({ data: inserted, error: null })
      await first
      await second
    })
    expect(secondDone).toBe(true)
    await waitFor(() => expect(result.current.pendingIds.size).toBe(0))
    expect(result.current.links.filter((r) => r.project_space_id === 'proj-A')).toHaveLength(1)
    expect(writes(mock).filter((c) => hasOp(c, 'insert'))).toHaveLength(1)
  })

  it('別のプロジェクトの応答待ちは止めない（同じ組だけ止める）', async () => {
    const d = deferred()
    const { mock } = setupDb([], (call) => (hasOp(call, 'insert') && (opArgs(call, 'insert')?.[0] as CrmAccountProject).project_space_id === 'proj-A' ? d.promise : undefined))
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.isPending).toBe(false))
    let first: Promise<unknown> = Promise.resolve()
    act(() => { first = result.current.linkProject('proj-A') })
    await waitFor(() => expect(result.current.links).toHaveLength(1))
    await act(async () => { await result.current.linkProject('proj-B') })
    expect(writes(mock).filter((c) => hasOp(c, 'insert'))).toHaveLength(2)
    await act(async () => { d.resolve({ data: null, error: { code: '42501', message: 'rls' } }); await first.catch(() => {}) })
  })
})

describe('useCrmAccountProjects — 追加の応答待ちは一覧と独立に持つ（別の書き込みの取り直しで一覧に出ても外せない）', () => {
  it('追加 A の応答待ちの間に、別の結び付け B の確定で取り直しが走り A が一覧に出ても、A は外せない。応答を処理したあとは外せる', async () => {
    const d = deferred()
    const { mock, db } = setupDb([], (call, store) => {
      if (hasOp(call, 'insert') && (opArgs(call, 'insert')?.[0] as CrmAccountProject).project_space_id === 'proj-A') {
        // DB には入ったが、応答だけが遅れている
        store.push(link(opArgs(call, 'insert')?.[0] as CrmAccountProject))
        return d.promise
      }
      return undefined
    })
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.isPending).toBe(false))

    let pA: Promise<unknown> = Promise.resolve()
    act(() => { pA = result.current.linkProject('proj-A') })
    await waitFor(() => expect(result.current.links).toHaveLength(1))
    const a = result.current.links[0]

    // 別の結び付け B が確定して、一覧が DB から取り直される（A は DB にあるので、印の無い行として出てくる）
    await act(async () => { await result.current.linkProject('proj-B') })
    await waitFor(() => expect(result.current.links.map((r) => r.project_space_id).sort()).toEqual(['proj-A', 'proj-B']))
    expect(db.map((r) => r.project_space_id).sort()).toEqual(['proj-A', 'proj-B'])
    expect(result.current.pendingIds.has(a.id)).toBe(true)

    await act(async () => { await expect(result.current.unlinkProject(a.id)).rejects.toThrow() })
    expect(writes(mock).filter((c) => hasOp(c, 'delete'))).toHaveLength(0)

    // 応答を処理し終えたら外せる
    await act(async () => { d.resolve({ data: db.find((r) => r.id === a.id), error: null }); await pA })
    await waitFor(() => expect(result.current.pendingIds.has(a.id)).toBe(false))
    await act(async () => { await result.current.unlinkProject(a.id) })
    expect(writes(mock).filter((c) => hasOp(c, 'delete'))).toHaveLength(1)
  })

  it('一覧に出た A の行（別の id でも同じ取引先×プロジェクト）も、応答待ちの間は外せない', async () => {
    const d = deferred()
    const { mock, db } = setupDb([], (call, store) => {
      if (hasOp(call, 'insert') && (opArgs(call, 'insert')?.[0] as CrmAccountProject).project_space_id === 'proj-A') {
        store.push(link({ ...(opArgs(call, 'insert')?.[0] as CrmAccountProject), id: 'server-id-A' }))
        return d.promise
      }
      return undefined
    })
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.isPending).toBe(false))
    let pA: Promise<unknown> = Promise.resolve()
    act(() => { pA = result.current.linkProject('proj-A') })
    await waitFor(() => expect(result.current.links).toHaveLength(1))
    await act(async () => { await result.current.linkProject('proj-B') })
    await waitFor(() => expect(result.current.links.some((r) => r.id === 'server-id-A')).toBe(true))
    expect(result.current.pendingIds.has('server-id-A')).toBe(true)
    await act(async () => { await expect(result.current.unlinkProject('server-id-A')).rejects.toThrow() })
    expect(writes(mock).filter((c) => hasOp(c, 'delete'))).toHaveLength(0)

    await act(async () => { d.resolve({ data: db.find((r) => r.id === 'server-id-A'), error: null }); await pA })
    await waitFor(() => expect(result.current.pendingIds.has('server-id-A')).toBe(false))
  })
})

describe('useCrmAccountProjects — 取得中に書いたとき、遅れて届いた取得結果で戻さない', () => {
  it('読み込みの途中で外しても、外す前に始まった取得の一覧（遅れて届く）で復活しない。確定後の取り直しで DB と一致する', async () => {
    const read = deferred()
    let reads = 0
    const mock = makeSupabaseMock((call) => {
      if (isRead(call)) {
        reads += 1
        // 外す前に始まった取得は止めておき、確定後に始まる取得は DB の今の状態（a は消えた）を返す
        return reads === 1 ? read.promise : { data: [link({ id: 'b' })], error: null }
      }
      return { data: [{ id: 'a' }], error: null }
    })
    mocks.client = mock.client
    const qc = newClient()
    qc.setQueryData(crmQueryKeys.accountProjects(SPACE, ACC), [link({ id: 'a' }), link({ id: 'b' })])
    qc.invalidateQueries({ queryKey: crmQueryKeys.accountProjects(SPACE, ACC) })
    const { result } = render(qc)
    await act(async () => { await result.current.unlinkProject('a') })
    await act(async () => { read.resolve({ data: [link({ id: 'a' }), link({ id: 'b' })], error: null }); await Promise.resolve() })
    await waitFor(() => expect(reads).toBeGreaterThanOrEqual(2))
    await waitFor(() => expect(cached(qc).map((r) => r.id)).toEqual(['b']))
  })
})

function stubCreateApi(status: number, body: unknown) {
  const fetchMock = vi.fn(async () => ({ ok: status >= 200 && status < 300, status, json: async () => body }))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

describe('useCrmAccountProjects — プロジェクトを作って結ぶ', () => {
  it('blank で作る API を呼んでから結ぶ。名前の前後の空白は除き、space の一覧を古くする', async () => {
    const fetchMock = stubCreateApi(200, { space: { id: 'proj-new', name: '開発' } })
    const { mock } = setupDb([])
    const qc = newClient()
    const spacesKey = ['userSpaces', 'user-me', true]
    qc.setQueryData(spacesKey, [])
    const { result } = render(qc)
    await waitFor(() => expect(result.current.isPending).toBe(false))

    let out: unknown
    await act(async () => { out = await result.current.createProjectAndLink('  開発  ') })
    expect(out).toEqual({ ok: true, project: { id: 'proj-new', name: '開発' } })

    const calls = fetchMock.mock.calls as unknown as Array<[string, { method: string; body: string }]>
    expect(calls).toHaveLength(1)
    expect(calls[0][0]).toBe('/api/spaces/create-with-preset')
    expect(calls[0][1].method).toBe('POST')
    expect(JSON.parse(calls[0][1].body)).toEqual({ name: '開発', presetGenre: 'blank', orgId: ORG })
    expect(opArgs(writes(mock)[0], 'insert')?.[0]).toMatchObject({ project_space_id: 'proj-new', account_id: ACC })
    expect(qc.getQueryState(spacesKey)?.isInvalidated).toBe(true)
    await waitFor(() => expect(result.current.links.map((l) => l.project_space_id)).toEqual(['proj-new']))
  })

  it('作れたが結べなかったときは、プロジェクトの名前と結び直しの案内を返す（プロジェクトは消さない）', async () => {
    const fetchMock = stubCreateApi(200, { space: { id: 'proj-new', name: '開発' } })
    setup([], () => ({ data: null, error: { code: '42501', message: 'rls' } }))
    const qc = newClient()
    const spacesKey = ['userSpaces', 'user-me', true]
    qc.setQueryData(spacesKey, [])
    const { result } = render(qc)
    await waitFor(() => expect(result.current.isPending).toBe(false))

    let out: { ok: boolean; message?: string } = { ok: true }
    await act(async () => { out = await result.current.createProjectAndLink('開発') })
    expect(out.ok).toBe(false)
    expect(out.message).toContain('開発')
    expect(out.message).toContain('結べませんでした。取引先のプロジェクトの節から結び直してください')
    // 作ったプロジェクトは space の一覧に出すため、結べなくても一覧は古くする
    expect(qc.getQueryState(spacesKey)?.isInvalidated).toBe(true)
    // 削除の API は呼ばない（作る API の 1 回だけ）
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(result.current.links).toHaveLength(0)
  })

  it('上限（402 project_limit_reached）と権限なし（403）は別の文で、結ばない', async () => {
    const mock = setup([])
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.isPending).toBe(false))

    stubCreateApi(402, { error: 'x', code: 'project_limit_reached' })
    let limit: { ok: boolean; message?: string } = { ok: true }
    await act(async () => { limit = await result.current.createProjectAndLink('開発') })
    stubCreateApi(403, { error: 'not_org_member' })
    let forbidden: { ok: boolean; message?: string } = { ok: true }
    await act(async () => { forbidden = await result.current.createProjectAndLink('開発') })

    expect(limit.ok).toBe(false)
    expect(forbidden.ok).toBe(false)
    expect(limit.message).toContain('上限')
    expect(forbidden.message).toContain('権限')
    expect(limit.message).not.toBe(forbidden.message)
    expect(writes(mock)).toHaveLength(0)
  })

  it('応答が無かったとき（作れたか不明）は、space の一覧を古くして、作られた可能性と候補から選んで結ぶ案内を返す。結びには行かない', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network') }))
    const mock = setup([])
    const qc = newClient()
    const spacesKey = ['userSpaces', 'user-me', true]
    qc.setQueryData(spacesKey, [])
    const { result } = render(qc)
    await waitFor(() => expect(result.current.isPending).toBe(false))
    let out: { ok: boolean; message?: string; createdProject?: unknown } = { ok: true }
    await act(async () => { out = await result.current.createProjectAndLink('開発') })
    expect(out.ok).toBe(false)
    expect(out.message).toContain('プロジェクトが作られた可能性があります')
    expect(out.message).toContain('候補にあれば選んで結んでください')
    expect(out.createdProject).toBeUndefined()
    expect(qc.getQueryState(spacesKey)?.isInvalidated).toBe(true)
    expect(writes(mock)).toHaveLength(0)
  })

  it('サーバーが断った（HTTP の 4xx）ときは、作られた可能性の案内にしない（space の一覧も古くしない）', async () => {
    stubCreateApi(400, { error: 'x' })
    setup([])
    const qc = newClient()
    const spacesKey = ['userSpaces', 'user-me', true]
    qc.setQueryData(spacesKey, [])
    const { result } = render(qc)
    await waitFor(() => expect(result.current.isPending).toBe(false))
    let out: { ok: boolean; message?: string } = { ok: true }
    await act(async () => { out = await result.current.createProjectAndLink('開発') })
    expect(out).toEqual({ ok: false, message: 'プロジェクトを作れませんでした' })
    expect(qc.getQueryState(spacesKey)?.isInvalidated).toBeFalsy()
  })

  it('HTTP 500 も結果不明として扱う（DB が作ったあとに応答が失われた場合も 500 になる）。space の一覧を古くして、結ばない', async () => {
    stubCreateApi(500, { error: 'x' })
    const mock = setup([])
    const qc = newClient()
    const spacesKey = ['userSpaces', 'user-me', true]
    qc.setQueryData(spacesKey, [])
    const { result } = render(qc)
    await waitFor(() => expect(result.current.isPending).toBe(false))
    let out: { ok: boolean; message?: string; createdProject?: unknown } = { ok: true }
    await act(async () => { out = await result.current.createProjectAndLink('開発') })
    expect(out.ok).toBe(false)
    expect(out.message).toContain('プロジェクトが作られた可能性があります')
    expect(out.createdProject).toBeUndefined()
    expect(qc.getQueryState(spacesKey)?.isInvalidated).toBe(true)
    expect(writes(mock)).toHaveLength(0)
  })

  it('HTTP は成功なのに本文が読めない（受信が途切れた）ときも結果不明として扱う。space の一覧を古くして、結ばない', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => { throw new Error('body cut') } })))
    const mock = setup([])
    const qc = newClient()
    const spacesKey = ['userSpaces', 'user-me', true]
    qc.setQueryData(spacesKey, [])
    const { result } = render(qc)
    await waitFor(() => expect(result.current.isPending).toBe(false))
    let out: { ok: boolean; message?: string; createdProject?: unknown } = { ok: true }
    await act(async () => { out = await result.current.createProjectAndLink('開発') })
    expect(out.ok).toBe(false)
    expect(out.message).toContain('プロジェクトが作られた可能性があります')
    expect(out.createdProject).toBeUndefined()
    expect(qc.getQueryState(spacesKey)?.isInvalidated).toBe(true)
    expect(writes(mock)).toHaveLength(0)
  })

  it('HTTP は成功なのに作成した id が取れないときも結果不明として扱う', async () => {
    stubCreateApi(200, {})
    const mock = setup([])
    const qc = newClient()
    const spacesKey = ['userSpaces', 'user-me', true]
    qc.setQueryData(spacesKey, [])
    const { result } = render(qc)
    await waitFor(() => expect(result.current.isPending).toBe(false))
    let out: { ok: boolean; message?: string } = { ok: true }
    await act(async () => { out = await result.current.createProjectAndLink('開発') })
    expect(out.ok).toBe(false)
    expect(out.message).toContain('プロジェクトが作られた可能性があります')
    expect(qc.getQueryState(spacesKey)?.isInvalidated).toBe(true)
    expect(writes(mock)).toHaveLength(0)
  })

  it('作っている最中の 2 回目は、API を呼ばずに同じ結果を待つ（二重に作らない）', async () => {
    let release: (v: unknown) => void = () => {}
    const fetchMock = vi.fn(() => new Promise((r) => { release = r }))
    vi.stubGlobal('fetch', fetchMock)
    setup([])
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.isPending).toBe(false))

    let a: Promise<unknown> = Promise.resolve()
    let b: Promise<unknown> = Promise.resolve()
    act(() => {
      a = result.current.createProjectAndLink('開発')
      b = result.current.createProjectAndLink('開発')
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await act(async () => {
      release({ ok: true, status: 200, json: async () => ({ space: { id: 'proj-new', name: '開発' } }) })
      await Promise.all([a, b])
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('useCrmAccountProjects — 作れたか分からないとき、候補を取り直すまで「作る」を止める', () => {
  const SPACES_KEY = ['userSpaces', 'user-me', true]
  type Spaces = Array<{ id: string }>

  /** 候補（['userSpaces']）の取得を、テストから止めたり流したりできる形で一緒に描く */
  function renderWithSpaces(qc: QueryClient) {
    const fetches: Array<{ resolve: (v: Spaces) => void; reject: (e: Error) => void; signalAborted: () => boolean }> = []
    const queryFn = ({ signal }: { signal: AbortSignal }) =>
      new Promise<Spaces>((resolve, reject) => {
        fetches.push({ resolve, reject, signalAborted: () => signal.aborted })
      })
    const hook = renderHook(
      () => {
        useQuery({ queryKey: SPACES_KEY, queryFn })
        return useCrmAccountProjects({ spaceId: SPACE, orgId: ORG, accountId: ACC, meId: 'user-me', enabled: true })
      },
      { wrapper: wrap(qc) }
    )
    return { ...hook, fetches }
  }

  const unknownCases: Array<[string, () => void]> = [
    ['通信の例外', () => { vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network') })) }],
    ['本文が無い（2xx）', () => { stubCreateApi(200, null) }],
    ['作った id が無い（2xx）', () => { stubCreateApi(200, {}) }],
    ['500', () => { stubCreateApi(500, {}) }],
    ['502', () => { stubCreateApi(502, {}) }],
    ['503', () => { stubCreateApi(503, {}) }],
    ['504', () => { stubCreateApi(504, {}) }],
  ]

  it.each(unknownCases)('%s: 先に走っていた候補の取得を取り消して取り直し、成功するまで isCheckingCandidates が続く', async (_label, stub) => {
    stub()
    setup([])
    const qc = newClient()
    const { result, fetches } = renderWithSpaces(qc)
    await waitFor(() => expect(result.current.isPending).toBe(false))
    await waitFor(() => expect(fetches).toHaveLength(1))
    expect(result.current.isCheckingCandidates).toBe(false)

    let out: { ok: boolean; message?: string } = { ok: true }
    await act(async () => { out = await result.current.createProjectAndLink('開発') })
    expect(out.ok).toBe(false)
    expect(out.message).toContain('プロジェクトが作られた可能性があります')
    // 作る前に始まっていた取得（1 回目）は取り消され、新しい取得（2 回目）が始まる
    await waitFor(() => expect(fetches).toHaveLength(2))
    expect(fetches[0].signalAborted()).toBe(true)
    expect(result.current.isCheckingCandidates).toBe(true)

    // 取り消された古い取得が届いても解けない
    await act(async () => { fetches[0].resolve([]); await Promise.resolve() })
    expect(result.current.isCheckingCandidates).toBe(true)

    await act(async () => { fetches[1].resolve([{ id: 'proj-new' }]); await Promise.resolve() })
    await waitFor(() => expect(result.current.isCheckingCandidates).toBe(false))
  })

  it('取り直しが失敗している間は止めたまま。setQueryData では解けない。確認の開始後に始まった同じキーの取得が成功したら、開き直さずに解ける', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network') }))
    setup([])
    const qc = newClient()
    const { result, fetches } = renderWithSpaces(qc)
    await waitFor(() => expect(result.current.isPending).toBe(false))
    await waitFor(() => expect(fetches).toHaveLength(1))

    await act(async () => { await result.current.createProjectAndLink('開発') })
    await waitFor(() => expect(fetches).toHaveLength(2))
    await act(async () => { fetches[1].reject(new Error('down')); await Promise.resolve() })
    await waitFor(() => expect(qc.getQueryState(SPACES_KEY)?.status).toBe('error'))
    expect(result.current.isCheckingCandidates).toBe(true)

    // 候補の正確なキーへ手で書き込んでも、解けない
    await act(async () => { qc.setQueryData(SPACES_KEY, [{ id: 'proj-new' }]); await Promise.resolve() })
    expect(result.current.isCheckingCandidates).toBe(true)
    // 確認のあとに始まった通常の取り直し（refetchQueries）が成功したら、解ける
    await act(async () => { void qc.refetchQueries({ queryKey: SPACES_KEY }) })
    await waitFor(() => expect(fetches).toHaveLength(3))
    await act(async () => { fetches[2].resolve([]); await Promise.resolve() })
    await waitFor(() => expect(result.current.isCheckingCandidates).toBe(false))
  })

  it('確認の開始より前に始まった取得の成功では解けない（確認の世代が進んだあとに、取り消されないまま終わった古い取得）', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network') }))
    setup([])
    const qc = newClient()
    const { result, fetches } = renderWithSpaces(qc)
    await waitFor(() => expect(result.current.isPending).toBe(false))
    await waitFor(() => expect(fetches).toHaveLength(1))
    // 1 回目の確認の取得（fetches[1]）を、保留したまま動かしておく
    await act(async () => { await result.current.createProjectAndLink('開発') })
    await waitFor(() => expect(fetches).toHaveLength(2))
    expect(result.current.isCheckingCandidates).toBe(true)

    // その取得を保留したまま、確認の世代を進める（取り消しは通さない。取り消されずに残った古い取得の想定）
    act(() => { beginCandidateCheck(qc, 'user-me') })
    expect(fetches[1].signalAborted()).toBe(false)

    // 古い取得（世代が進む前に始まった）が成功しても、確認は数えない
    await act(async () => { fetches[1].resolve([{ id: 'proj-new' }]); await Promise.resolve() })
    await waitFor(() => expect(qc.getQueryState(SPACES_KEY)?.fetchStatus).toBe('idle'))
    expect(qc.getQueryState(SPACES_KEY)?.status).toBe('success')
    expect(result.current.isCheckingCandidates).toBe(true)

    // 世代が進んだあとに始まった取得が成功したら、解ける
    await act(async () => { void qc.refetchQueries({ queryKey: SPACES_KEY }) })
    await waitFor(() => expect(fetches).toHaveLength(3))
    await act(async () => { fetches[2].resolve([{ id: 'proj-new' }]); await Promise.resolve() })
    await waitFor(() => expect(result.current.isCheckingCandidates).toBe(false))
  })

  it('確認の取得が失敗したら isCandidatesCheckFailed が立つ。recheckCandidates で確認をやり直し、成功したら解ける', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network') }))
    setup([])
    const qc = newClient()
    const { result, fetches } = renderWithSpaces(qc)
    await waitFor(() => expect(result.current.isPending).toBe(false))
    await waitFor(() => expect(fetches).toHaveLength(1))
    await act(async () => { await result.current.createProjectAndLink('開発') })
    await waitFor(() => expect(fetches).toHaveLength(2))
    // 取得の最中は、失敗ではない
    expect(result.current.isCandidatesCheckFailed).toBe(false)

    await act(async () => { fetches[1].reject(new Error('down')); await Promise.resolve() })
    await waitFor(() => expect(result.current.isCandidatesCheckFailed).toBe(true))
    expect(result.current.isCheckingCandidates).toBe(true)

    // 「もう一度確認する」: 取得をやり直す。やり直している間は失敗の表示を消す
    await act(async () => { await result.current.recheckCandidates() })
    await waitFor(() => expect(fetches).toHaveLength(3))
    expect(result.current.isCandidatesCheckFailed).toBe(false)
    expect(result.current.isCheckingCandidates).toBe(true)

    await act(async () => { fetches[2].resolve([{ id: 'proj-new' }]); await Promise.resolve() })
    await waitFor(() => expect(result.current.isCheckingCandidates).toBe(false))
    expect(result.current.isCandidatesCheckFailed).toBe(false)
  })

  it('やり直しも失敗したら、また isCandidatesCheckFailed が立つ', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network') }))
    setup([])
    const qc = newClient()
    const { result, fetches } = renderWithSpaces(qc)
    await waitFor(() => expect(result.current.isPending).toBe(false))
    await waitFor(() => expect(fetches).toHaveLength(1))
    await act(async () => { await result.current.createProjectAndLink('開発') })
    await waitFor(() => expect(fetches).toHaveLength(2))
    await act(async () => { fetches[1].reject(new Error('down')); await Promise.resolve() })
    await waitFor(() => expect(result.current.isCandidatesCheckFailed).toBe(true))

    await act(async () => { await result.current.recheckCandidates() })
    await waitFor(() => expect(fetches).toHaveLength(3))
    await act(async () => { fetches[2].reject(new Error('down')); await Promise.resolve() })
    await waitFor(() => expect(result.current.isCandidatesCheckFailed).toBe(true))
    expect(result.current.isCheckingCandidates).toBe(true)
  })

  it('別のキー（includeArchived: false など）の成功・setQueryData では解けない', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network') }))
    setup([])
    const qc = newClient()
    const { result, fetches } = renderWithSpaces(qc)
    await waitFor(() => expect(result.current.isPending).toBe(false))
    await waitFor(() => expect(fetches).toHaveLength(1))

    await act(async () => { await result.current.createProjectAndLink('開発') })
    await waitFor(() => expect(fetches).toHaveLength(2))
    expect(result.current.isCheckingCandidates).toBe(true)

    const otherKey = ['userSpaces', 'user-me', false]
    await act(async () => { await qc.fetchQuery({ queryKey: otherKey, queryFn: async () => [] }) })
    await act(async () => { qc.setQueryData(['userSpaces', 'user-other', true], []) })
    expect(result.current.isCheckingCandidates).toBe(true)

    // 正確なキーの確認の取得が成功して、はじめて解ける
    await act(async () => { fetches[1].resolve([]); await Promise.resolve() })
    await waitFor(() => expect(result.current.isCheckingCandidates).toBe(false))
  })

  it('確認中にフックを作り直しても（別の画面へ行って戻る）止まったまま。作り直したあとの取得が成功したら解ける', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network') }))
    setup([])
    const qc = newClient()
    const first = renderWithSpaces(qc)
    await waitFor(() => expect(first.result.current.isPending).toBe(false))
    await waitFor(() => expect(first.fetches).toHaveLength(1))
    await act(async () => { await first.result.current.createProjectAndLink('開発') })
    await waitFor(() => expect(first.fetches).toHaveLength(2))
    // 確認の取得は失敗する
    await act(async () => { first.fetches[1].reject(new Error('down')); await Promise.resolve() })
    await waitFor(() => expect(qc.getQueryState(SPACES_KEY)?.status).toBe('error'))
    first.unmount()

    // 同じ QueryClient で、同じ取引先を開き直す。確認は消えず、もう一度サーバーから取り直す
    const second = renderWithSpaces(qc)
    expect(second.result.current.isCheckingCandidates).toBe(true)
    await waitFor(() => expect(second.fetches.length + first.fetches.length).toBeGreaterThanOrEqual(3))
    expect(second.result.current.isCheckingCandidates).toBe(true)
    const all = [...first.fetches, ...second.fetches]
    await act(async () => { all[all.length - 1].resolve([{ id: 'proj-new' }]); await Promise.resolve() })
    await waitFor(() => expect(second.result.current.isCheckingCandidates).toBe(false))
  })

  it('確認の取得が進行中のまま開き直しても、取得を重ねない', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network') }))
    setup([])
    const qc = newClient()
    const fetches: unknown[] = []
    // 左メニュー相当: 候補を読み続ける（画面を移っても残る）
    renderHook(() => useQuery({ queryKey: SPACES_KEY, queryFn: () => { fetches.push(1); return new Promise<Spaces>(() => {}) } }), { wrapper: wrap(qc) })
    const first = render(qc)
    await waitFor(() => expect(first.result.current.isPending).toBe(false))
    await waitFor(() => expect(fetches).toHaveLength(1))
    await act(async () => { await first.result.current.createProjectAndLink('開発') })
    await waitFor(() => expect(fetches).toHaveLength(2))
    first.unmount()

    const second = render(qc)
    await act(async () => { await Promise.resolve() })
    expect(fetches).toHaveLength(2)
    expect(second.result.current.isCheckingCandidates).toBe(true)
  })

  it('確認している間の「作る」は API を呼ばずに断る。結ぶだけの再試行は止めない', async () => {
    const fetchMock = vi.fn(async () => { throw new Error('network') })
    vi.stubGlobal('fetch', fetchMock)
    setupDb([])
    const qc = newClient()
    const { result, fetches } = renderWithSpaces(qc)
    await waitFor(() => expect(result.current.isPending).toBe(false))
    await waitFor(() => expect(fetches).toHaveLength(1))
    await act(async () => { await result.current.createProjectAndLink('開発') })
    await waitFor(() => expect(result.current.isCheckingCandidates).toBe(true))
    expect(fetchMock).toHaveBeenCalledTimes(1)

    let blocked: { ok: boolean; message?: string } = { ok: true }
    await act(async () => { blocked = await result.current.createProjectAndLink('開発') })
    expect(blocked.ok).toBe(false)
    expect(blocked.message).toContain('候補を確認しています')
    expect(fetchMock).toHaveBeenCalledTimes(1)

    let retry: { ok: boolean } = { ok: false }
    await act(async () => { retry = await result.current.createProjectAndLink('開発', { id: 'proj-x', name: '開発' }) })
    expect(retry.ok).toBe(true)
  })

  it('作れたと分かったとき（2xx で id あり）は止めない', async () => {
    stubCreateApi(200, { space: { id: 'proj-new', name: '開発' } })
    setupDb([])
    const qc = newClient()
    const { result, fetches } = renderWithSpaces(qc)
    await waitFor(() => expect(result.current.isPending).toBe(false))
    await waitFor(() => expect(fetches).toHaveLength(1))
    await act(async () => { await result.current.createProjectAndLink('開発') })
    expect(result.current.isCheckingCandidates).toBe(false)
  })
})

describe('useCrmAccountProjects — 確認の世代（取り消された古い取得で解除しない）', () => {
  const SPACES_KEY = ['userSpaces', 'user-me', true]
  type Spaces = Array<{ id: string }>

  function renderTwo(qc: QueryClient) {
    const fetches: Array<{ resolve: (v: Spaces) => void; reject: (e: Error) => void }> = []
    const queryFn = () => new Promise<Spaces>((resolve, reject) => { fetches.push({ resolve, reject }) })
    const hook = renderHook(
      () => {
        useQuery({ queryKey: SPACES_KEY, queryFn })
        const a = useCrmAccountProjects({ spaceId: SPACE, orgId: ORG, accountId: 'acc-a', meId: 'user-me', enabled: true })
        const b = useCrmAccountProjects({ spaceId: SPACE, orgId: ORG, accountId: 'acc-b', meId: 'user-me', enabled: true })
        return { a, b }
      },
      { wrapper: wrap(qc) }
    )
    return { ...hook, fetches }
  }

  it('結果不明が 2 回続き、1 回目の確認の取得が取り消されても（キャッシュ値で解決しても）解除しない。最新の取得の成功で解除する', async () => {
    const releases: Array<(v: unknown) => void> = []
    vi.stubGlobal('fetch', vi.fn(() => new Promise((r) => { releases.push(r) })))
    setup([])
    const qc = newClient()
    const { result, fetches } = renderTwo(qc)
    await waitFor(() => expect(fetches).toHaveLength(1))
    // 候補のキャッシュがある状態（取り消した取得が、このキャッシュ値で解決する）
    await act(async () => { fetches[0].resolve([{ id: 'old' }]); await Promise.resolve() })
    await waitFor(() => expect(qc.getQueryData(SPACES_KEY)).toEqual([{ id: 'old' }]))

    // 別々の取引先で、作る操作が同時に走っている（どちらも確認が始まる前に押された）
    let pa: Promise<unknown> = Promise.resolve()
    let pb: Promise<unknown> = Promise.resolve()
    act(() => {
      pa = result.current.a.createProjectAndLink('A')
      pb = result.current.b.createProjectAndLink('B')
    })
    expect(releases).toHaveLength(2)
    // 1 つ目が結果不明で返る → 確認の取得（2 本目）が始まる
    await act(async () => { releases[0]({ ok: false, status: 503, json: async () => ({}) }); await pa })
    await waitFor(() => expect(fetches).toHaveLength(2))
    // 2 つ目も結果不明で返る → 1 つ目の確認の取得を取り消し、取り直す（3 本目）
    await act(async () => { releases[1]({ ok: false, status: 503, json: async () => ({}) }); await pb })
    await waitFor(() => expect(fetches).toHaveLength(3))
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
    // 取り消された取得はキャッシュ値で解決するが、それは確認の成功ではない
    expect(result.current.a.isCheckingCandidates).toBe(true)

    await act(async () => { fetches[2].resolve([{ id: 'proj-new' }]); await new Promise((r) => setTimeout(r, 0)) })
    await waitFor(() => expect(result.current.a.isCheckingCandidates).toBe(false))
  })
})

describe('useCrmAccountProjects — 購読なしで結果不明になっても確認待ちを残す', () => {
  const SPACES_KEY = ['userSpaces', 'user-me', true]
  type Spaces = Array<{ id: string }>

  function mountSpaces(qc: QueryClient, fetches: Array<{ resolve: (v: Spaces) => void; reject: (e: Error) => void }>) {
    const queryFn = () => new Promise<Spaces>((resolve, reject) => { fetches.push({ resolve, reject }) })
    return renderHook(() => useQuery({ queryKey: SPACES_KEY, queryFn }), { wrapper: wrap(qc) })
  }

  it('候補の初回取得中に作成 → 購読をすべて外す → 結果不明: 確認待ちを記録し、先行取得が終わっても解除せず、再 mount の確認成功で解除する', async () => {
    const releases: Array<(v: unknown) => void> = []
    vi.stubGlobal('fetch', vi.fn(() => new Promise((r) => { releases.push(r) })))
    setup([])
    const qc = newClient()
    const fetches: Array<{ resolve: (v: Spaces) => void; reject: (e: Error) => void }> = []
    const spaces = mountSpaces(qc, fetches)
    const first = render(qc)
    await waitFor(() => expect(first.result.current.isPending).toBe(false))
    await waitFor(() => expect(fetches).toHaveLength(1))

    let p: Promise<unknown> = Promise.resolve()
    act(() => { p = first.result.current.createProjectAndLink('開発') })
    // 画面を離れる（候補の購読もすべて外れる）
    spaces.unmount()
    first.unmount()

    await act(async () => { releases[0]({ ok: false, status: 503, json: async () => ({}) }); await p })
    expect(storeChecking(qc, 'user-me')).toBe(true)

    // 先に走っていた取得が終わっても、解除しない
    await act(async () => { fetches[0].resolve([]); await new Promise((r) => setTimeout(r, 0)) })
    expect(storeChecking(qc, 'user-me')).toBe(true)
    // その場で取り直す取得も、失敗したままなら残る
    await waitFor(() => expect(fetches.length).toBeGreaterThanOrEqual(2))
    await act(async () => { fetches[fetches.length - 1].reject(new Error('down')); await new Promise((r) => setTimeout(r, 0)) })
    expect(storeChecking(qc, 'user-me')).toBe(true)

    // 開き直す（フックの mount）。そこでの確認の取得が成功したら解除する
    const before = fetches.length
    const spaces2 = mountSpaces(qc, fetches)
    const second = render(qc)
    expect(second.result.current.isCheckingCandidates).toBe(true)
    await waitFor(() => expect(fetches.length).toBeGreaterThan(before))
    await act(async () => { fetches[fetches.length - 1].resolve([{ id: 'proj-new' }]); await new Promise((r) => setTimeout(r, 0)) })
    await waitFor(() => expect(second.result.current.isCheckingCandidates).toBe(false))
    spaces2.unmount()
  })

  it('候補の取得そのものが無い（誰も読んだことがない）ときも確認待ちを記録する。あとで候補を読む画面が mount されたら、取り直して解除する', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network') }))
    setup([])
    const qc = newClient()
    const first = render(qc)
    await waitFor(() => expect(first.result.current.isPending).toBe(false))
    await act(async () => { await first.result.current.createProjectAndLink('開発') })
    first.unmount()
    expect(storeChecking(qc, 'user-me')).toBe(true)

    const fetches: Array<{ resolve: (v: Spaces) => void; reject: (e: Error) => void }> = []
    const spaces = mountSpaces(qc, fetches)
    await waitFor(() => expect(fetches.length).toBeGreaterThanOrEqual(1))
    const second = render(qc)
    expect(second.result.current.isCheckingCandidates).toBe(true)
    await act(async () => { fetches[fetches.length - 1].resolve([{ id: 'proj-new' }]); await new Promise((r) => setTimeout(r, 0)) })
    await waitFor(() => expect(second.result.current.isCheckingCandidates).toBe(false))
    spaces.unmount()
  })
})

describe('useCrmAccountProjects — 作成済みで結び付け失敗は画面をまたいで残す', () => {
  it('応答の前に画面を外し、結び付けが失敗しても、開き直すと「結び直す」の元（作成済みのプロジェクト）が復元され、「作る」は API を呼ばずに断る', async () => {
    let release: (v: unknown) => void = () => {}
    const fetchMock = vi.fn(() => new Promise((r) => { release = r }))
    vi.stubGlobal('fetch', fetchMock)
    let failInsert = true
    const mock = setup([], (call) => (hasOp(call, 'insert') && failInsert ? { data: null, error: { code: '42501', message: 'rls' } } : { data: null, error: null }))
    const qc = newClient()
    const first = render(qc)
    await waitFor(() => expect(first.result.current.isPending).toBe(false))
    expect(first.result.current.unlinkedProject).toBeNull()
    let p: Promise<unknown> = Promise.resolve()
    act(() => { p = first.result.current.createProjectAndLink('開発') })
    first.unmount()
    await act(async () => { release({ ok: true, status: 200, json: async () => ({ space: { id: 'proj-new', name: '開発' } }) }); await p })

    const second = render(qc)
    await waitFor(() => expect(second.result.current.isPending).toBe(false))
    expect(second.result.current.unlinkedProject).toEqual({ id: 'proj-new', name: '開発' })
    // 「作る」は通らない（別のプロジェクトを作らせない）。結び直すための情報を返す
    let blocked: Awaited<ReturnType<typeof second.result.current.createProjectAndLink>> = { ok: true, project: { id: '', name: '' } }
    await act(async () => { blocked = await second.result.current.createProjectAndLink('開発') })
    expect(blocked).toMatchObject({ ok: false, createdProject: { id: 'proj-new', name: '開発' } })
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // 結び直しが成功したら消える
    failInsert = false
    await act(async () => { await second.result.current.createProjectAndLink('開発', { id: 'proj-new', name: '開発' }) })
    await waitFor(() => expect(second.result.current.unlinkedProject).toBeNull())
    expect(writes(mock).filter((c) => hasOp(c, 'insert'))).toHaveLength(2)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('別の取引先には出ない（取引先ごとに持つ）', async () => {
    stubCreateApi(200, { space: { id: 'proj-new', name: '開発' } })
    setup([], (call) => (hasOp(call, 'insert') ? { data: null, error: { code: '42501', message: 'rls' } } : { data: null, error: null }))
    const qc = newClient()
    const a = render(qc, 'acc-a')
    await waitFor(() => expect(a.result.current.isPending).toBe(false))
    await act(async () => { await a.result.current.createProjectAndLink('開発') })
    expect(a.result.current.unlinkedProject).toEqual({ id: 'proj-new', name: '開発' })
    const b = render(qc, 'acc-b')
    await waitFor(() => expect(b.result.current.isPending).toBe(false))
    expect(b.result.current.unlinkedProject).toBeNull()
  })
})

describe('useCrmAccountProjects — 結び直しの記録は確定した行だけで解く', () => {
  const REJECT = { code: '42501', message: 'rls' }

  /** 作成は成功・結び付けは失敗して、結び直しの記録（proj-new）が残った状態にする */
  async function withUnlinked(insertResult: () => Result | Promise<Result>) {
    const fetchMock = stubCreateApi(200, { space: { id: 'proj-new', name: '開発' } })
    let failFirst = true
    const mock = setup([], (call) => {
      if (!hasOp(call, 'insert')) return { data: null, error: null }
      if (failFirst) { failFirst = false; return { data: null, error: REJECT } }
      return insertResult()
    })
    const qc = newClient()
    const hook = render(qc)
    await waitFor(() => expect(hook.result.current.isPending).toBe(false))
    await act(async () => { await hook.result.current.createProjectAndLink('開発') })
    expect(hook.result.current.unlinkedProject).toEqual({ id: 'proj-new', name: '開発' })
    return { qc, hook, mock, fetchMock }
  }

  it('取引先 Inspector の手動の結び付けが応答待ちの間（楽観行が一覧にある間）も、失敗したあとも、「結び直す」の記録は残る', async () => {
    const d = deferred()
    const { qc, hook, fetchMock } = await withUnlinked(() => d.promise)

    let manual: Promise<unknown> = Promise.resolve()
    act(() => { manual = hook.result.current.linkProject('proj-new').catch((e) => e) })
    await waitFor(() => expect(hook.result.current.links.map((l) => l.project_space_id)).toEqual(['proj-new']))
    expect(hook.result.current.pendingIds.size).toBe(1)
    expect(hook.result.current.unlinkedProject).toEqual({ id: 'proj-new', name: '開発' })

    await act(async () => { d.resolve({ data: null, error: REJECT }); await manual })
    expect(hook.result.current.links).toHaveLength(0)
    expect(hook.result.current.unlinkedProject).toEqual({ id: 'proj-new', name: '開発' })

    // 商談を開き直しても「作る」は通らず、結び直しへ戻る
    const again = render(qc)
    await waitFor(() => expect(again.result.current.isPending).toBe(false))
    let out: Awaited<ReturnType<typeof again.result.current.createProjectAndLink>> = { ok: true, project: { id: '', name: '' } }
    await act(async () => { out = await again.result.current.createProjectAndLink('別の名前') })
    expect(out).toMatchObject({ ok: false, createdProject: { id: 'proj-new', name: '開発' } })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('応答待ちの楽観行は「すでに結んである」にならない。同じ組の応答待ちがある間の結び直しは、INSERT を送らずその結果を待ち、失敗なら ok: false を返して記録を残す', async () => {
    const d = deferred()
    const { hook, mock } = await withUnlinked(() => d.promise)
    let manual: Promise<unknown> = Promise.resolve()
    act(() => { manual = hook.result.current.linkProject('proj-new').catch((e) => e) })
    await waitFor(() => expect(hook.result.current.pendingIds.size).toBe(1))

    // 楽観行だけで成功を返さない。同じ組の応答待ちがあるので INSERT は送らず（応答待ちの 1 本のまま）、その結果を待つ
    let out: Awaited<ReturnType<typeof hook.result.current.createProjectAndLink>> = { ok: true, project: { id: '', name: '' } }
    let retry: Promise<unknown> = Promise.resolve()
    act(() => { retry = hook.result.current.createProjectAndLink('開発', { id: 'proj-new', name: '開発' }).then((r) => { out = r }) })
    await new Promise((r) => setTimeout(r, 20))
    expect(out).toMatchObject({ ok: true })
    expect(writes(mock).filter((c) => hasOp(c, 'insert'))).toHaveLength(2)
    await act(async () => { d.resolve({ data: null, error: REJECT }); await manual; await retry })
    expect(out).toMatchObject({ ok: false, createdProject: { id: 'proj-new', name: '開発' } })
    expect(writes(mock).filter((c) => hasOp(c, 'insert'))).toHaveLength(2)
    expect(hook.result.current.unlinkedProject).toEqual({ id: 'proj-new', name: '開発' })
  })

  it('同じ組の応答待ちが成功したら、結び直しも ok: true になり、記録が消える。INSERT は増えない', async () => {
    const d = deferred()
    const { hook, mock } = await withUnlinked(() => d.promise)
    let manual: Promise<unknown> = Promise.resolve()
    act(() => { manual = hook.result.current.linkProject('proj-new').catch((e) => e) })
    await waitFor(() => expect(hook.result.current.pendingIds.size).toBe(1))
    let retry: Promise<Awaited<ReturnType<typeof hook.result.current.createProjectAndLink>>> = Promise.resolve({ ok: false, message: '' })
    act(() => { retry = hook.result.current.createProjectAndLink('開発', { id: 'proj-new', name: '開発' }) })
    let out: Awaited<ReturnType<typeof hook.result.current.createProjectAndLink>> = { ok: false, message: '' }
    await act(async () => { d.resolve({ data: { id: 'x' }, error: null }); await manual; out = await retry })
    expect(out).toEqual({ ok: true, project: { id: 'proj-new', name: '開発' } })
    expect(hook.result.current.unlinkedProject).toBeNull()
    expect(writes(mock).filter((c) => hasOp(c, 'insert'))).toHaveLength(2)
  })

  it('結び付けの INSERT が確定したら、画面が外れていても（どの経路からでも）記録を消す', async () => {
    const d = deferred()
    const { qc, hook } = await withUnlinked(() => d.promise)
    let manual: Promise<unknown> = Promise.resolve()
    act(() => { manual = hook.result.current.linkProject('proj-new') })
    await waitFor(() => expect(hook.result.current.pendingIds.size).toBe(1))
    hook.unmount()
    expect(getUnlinkedProject(qc, 'user-me', SPACE, ACC)).not.toBeNull()
    await act(async () => { d.resolve({ data: { id: 'x' }, error: null }); await manual })
    expect(getUnlinkedProject(qc, 'user-me', SPACE, ACC)).toBeNull()
  })
})

describe('useCrmAccountProjects — 結び直しの取りやめ', () => {
  async function failedLink(error: { code?: string; message: string }) {
    const fetchMock = stubCreateApi(200, { space: { id: 'proj-new', name: '開発' } })
    setup([], (call) => (hasOp(call, 'insert') ? { data: null, error } : { data: null, error: null }))
    const qc = newClient()
    const hook = render(qc)
    await waitFor(() => expect(hook.result.current.isPending).toBe(false))
    let out: Awaited<ReturnType<typeof hook.result.current.createProjectAndLink>> = { ok: true, project: { id: '', name: '' } }
    await act(async () => { out = await hook.result.current.createProjectAndLink('開発') })
    return { qc, hook, fetchMock, out }
  }

  it('discardUnlinked で記録が消え、「作る」に戻る（作る API をもう一度呼べる）。作ったプロジェクトは消さない', async () => {
    const { hook, fetchMock } = await failedLink({ code: '23503', message: 'fk' })
    expect(hook.result.current.unlinkedProject).not.toBeNull()
    act(() => hook.result.current.discardUnlinked())
    expect(hook.result.current.unlinkedProject).toBeNull()
    await act(async () => { await hook.result.current.createProjectAndLink('開発 2') })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('readUnlinkedProject は、描画を待たず共有ストアの今の記録を返す。discardUnlinked のあとは null', async () => {
    const { hook } = await failedLink({ code: '23503', message: 'fk' })
    expect(hook.result.current.readUnlinkedProject()).toEqual({ id: 'proj-new', name: '開発' })
    act(() => hook.result.current.discardUnlinked())
    expect(hook.result.current.readUnlinkedProject()).toBeNull()
  })

  it('DB が断った（プロジェクトが無い 23503・メンバーでない 42501）ときは linkRejected を返す。通信の失敗（コード無し）・一意制約違反では付けず、記録も残す', async () => {
    for (const code of ['23503', '42501']) {
      const { out } = await failedLink({ code, message: 'x' })
      expect(out).toMatchObject({ ok: false, linkRejected: true, linkRejectedCode: code, createdProject: { id: 'proj-new' } })
    }
    for (const code of ['', '23505']) {
      const { out, hook } = await failedLink({ code, message: 'x' })
      expect((out as { linkRejected?: boolean }).linkRejected).toBeUndefined()
      expect(hook.result.current.unlinkedProject).toEqual({ id: 'proj-new', name: '開発' })
    }
  })
})

describe('useCrmAccountProjects — 結び直しの応答待ちの間は取りやめられない', () => {
  const REJECT = { code: '42501', message: 'rls' }

  async function relinkInFlight() {
    const d = deferred()
    stubCreateApi(200, { space: { id: 'proj-new', name: '開発' } })
    let n = 0
    setup([], (call) => {
      if (!hasOp(call, 'insert')) return { data: null, error: null }
      n += 1
      return n === 1 ? { data: null, error: REJECT } : d.promise
    })
    const qc = newClient()
    const first = render(qc)
    await waitFor(() => expect(first.result.current.isPending).toBe(false))
    await act(async () => { await first.result.current.createProjectAndLink('開発') })
    expect(first.result.current.unlinkedProject).toEqual({ id: 'proj-new', name: '開発' })
    let retry: Promise<unknown> = Promise.resolve()
    act(() => { retry = first.result.current.createProjectAndLink('開発', { id: 'proj-new', name: '開発' }) })
    await waitFor(() => expect(first.result.current.pendingIds.size).toBe(1))
    return { qc, first, d, retry: () => retry }
  }

  it('応答待ちで閉じて開き直すと isRelinking が true で、discardUnlinked は記録を消さない。応答失敗後は記録が残り、取りやめられる', async () => {
    const { qc, first, d, retry } = await relinkInFlight()
    expect(first.result.current.isRelinking).toBe(true)
    first.unmount()

    const again = render(qc)
    await waitFor(() => expect(again.result.current.isPending).toBe(false))
    expect(again.result.current.isRelinking).toBe(true)
    act(() => again.result.current.discardUnlinked())
    expect(again.result.current.unlinkedProject).toEqual({ id: 'proj-new', name: '開発' })

    await act(async () => { d.resolve({ data: null, error: REJECT }); await retry() })
    expect(again.result.current.unlinkedProject).toEqual({ id: 'proj-new', name: '開発' })
    expect(again.result.current.isRelinking).toBe(false)
    act(() => again.result.current.discardUnlinked())
    expect(again.result.current.unlinkedProject).toBeNull()
  })

  it('取りやめ済みの記録は、結び直しの失敗の処理で復活させない', async () => {
    const { qc, first, d, retry } = await relinkInFlight()
    // 画面の取りやめ以外の経路（ストア直接）で記録が消えたあとに、失敗の応答が届く
    act(() => discardUnlinkedProject(qc, 'user-me', SPACE, ACC))
    expect(first.result.current.unlinkedProject).toBeNull()
    await act(async () => { d.resolve({ data: null, error: REJECT }); await retry() })
    expect(getUnlinkedProject(qc, 'user-me', SPACE, ACC)).toBeNull()
  })
})

describe('useCrmAccountProjects — 作成に成功したら、先行している候補の取得を取り消して取り直す', () => {
  it('候補の初回取得が進行中のとき、作成前の応答は最新扱いにならず、取り直しで新しいプロジェクトが入る', async () => {
    stubCreateApi(200, { space: { id: 'proj-new', name: '開発' } })
    setupDb([])
    const qc = newClient()
    const fetches: Array<(v: Array<{ id: string }>) => void> = []
    const queryFn = () => new Promise<Array<{ id: string }>>((resolve) => { fetches.push(resolve) })
    const spaces = renderHook(() => useQuery({ queryKey: ['userSpaces', 'user-me', true], queryFn }), { wrapper: wrap(qc) })
    const hook = render(qc)
    await waitFor(() => expect(hook.result.current.isPending).toBe(false))
    await waitFor(() => expect(fetches).toHaveLength(1))

    await act(async () => { await hook.result.current.createProjectAndLink('開発') })
    // 作成前に始まった取得は取り消され、取り直しが始まる
    await waitFor(() => expect(fetches).toHaveLength(2))
    await act(async () => {
      fetches[0]([])
      fetches[1]([{ id: 'proj-new' }])
      await new Promise((r) => setTimeout(r, 0))
    })
    await waitFor(() => expect(spaces.result.current.data).toEqual([{ id: 'proj-new' }]))
  })
})

describe('useCrmAccountProjects — 別の取引先の作成成功で、確認待ちの取得を巻き込まない', () => {
  it('取引先 A の結果不明の確認中に、取引先 B の作成が成功しても、A の確認は最終的に解除される', async () => {
    // 2 つの取引先の POST が重なる（A は応答が無く、B は成功する）
    const posts: Array<{ resolve: (v: unknown) => void; reject: (e: Error) => void }> = []
    const fetchMock = vi.fn(() => new Promise((resolve, reject) => { posts.push({ resolve, reject }) }))
    vi.stubGlobal('fetch', fetchMock)
    setupDb([])
    const qc = newClient()
    const fetches: Array<(v: Array<{ id: string }>) => void> = []
    const queryFn = () => new Promise<Array<{ id: string }>>((resolve) => { fetches.push(resolve) })
    renderHook(() => useQuery({ queryKey: ['userSpaces', 'user-me', true], queryFn }), { wrapper: wrap(qc) })
    const a = render(qc, 'acc-a')
    const b = render(qc, 'acc-b')
    await waitFor(() => expect(a.result.current.isPending).toBe(false))
    await waitFor(() => expect(b.result.current.isPending).toBe(false))
    await waitFor(() => expect(fetches).toHaveLength(1))

    let pa: Promise<unknown> = Promise.resolve()
    let pb: Promise<unknown> = Promise.resolve()
    act(() => { pa = a.result.current.createProjectAndLink('開発A') })
    act(() => { pb = b.result.current.createProjectAndLink('開発B') })
    expect(posts).toHaveLength(2)

    await act(async () => { posts[0].reject(new Error('network')); await pa })
    await waitFor(() => expect(a.result.current.isCheckingCandidates).toBe(true))
    await waitFor(() => expect(fetches).toHaveLength(2))

    await act(async () => {
      posts[1].resolve({ ok: true, status: 200, json: async () => ({ space: { id: 'proj-b', name: '開発B' } }) })
      await pb
    })
    // 確認の取得は取り消され、新しい確認として取り直される。どの取得が届いても、最終的に解除される
    await waitFor(() => expect(fetches.length).toBeGreaterThanOrEqual(3))
    await act(async () => {
      for (let i = 0; i < 5; i++) {
        fetches.forEach((f) => f([{ id: 'proj-b' }]))
        await new Promise((r) => setTimeout(r, 0))
      }
    })
    await waitFor(() => expect(a.result.current.isCheckingCandidates).toBe(false))
    expect(storeChecking(qc, 'user-me')).toBe(false)
  })

  it('確認待ちが無いときの作成成功は、従来どおり取り直すだけ（確認待ちは作らない）', async () => {
    stubCreateApi(200, { space: { id: 'proj-new', name: '開発' } })
    setupDb([])
    const qc = newClient()
    const fetches: Array<(v: Array<{ id: string }>) => void> = []
    const queryFn = () => new Promise<Array<{ id: string }>>((resolve) => { fetches.push(resolve) })
    renderHook(() => useQuery({ queryKey: ['userSpaces', 'user-me', true], queryFn }), { wrapper: wrap(qc) })
    const hook = render(qc)
    await waitFor(() => expect(hook.result.current.isPending).toBe(false))
    await waitFor(() => expect(fetches).toHaveLength(1))
    await act(async () => { await hook.result.current.createProjectAndLink('開発') })
    expect(hook.result.current.isCheckingCandidates).toBe(false)
    expect(storeChecking(qc, 'user-me')).toBe(false)
  })
})

describe('useCrmAccountProjects — 進行中の作成は画面をまたいで共有する', () => {
  it('作成の応答を待つ間にフックを作り直しても（同じ取引先を開き直す）、2 本目の POST を出さない', async () => {
    let release: (v: unknown) => void = () => {}
    const fetchMock = vi.fn(() => new Promise((r) => { release = r }))
    vi.stubGlobal('fetch', fetchMock)
    setup([])
    const qc = newClient()
    const first = render(qc)
    await waitFor(() => expect(first.result.current.isPending).toBe(false))
    let a: Promise<unknown> = Promise.resolve()
    act(() => { a = first.result.current.createProjectAndLink('開発') })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    first.unmount()

    const second = render(qc)
    await waitFor(() => expect(second.result.current.isPending).toBe(false))
    let b: Promise<unknown> = Promise.resolve()
    act(() => { b = second.result.current.createProjectAndLink('開発') })
    expect(fetchMock).toHaveBeenCalledTimes(1)

    await act(async () => {
      release({ ok: true, status: 200, json: async () => ({ space: { id: 'proj-new', name: '開発' } }) })
      await Promise.all([a, b])
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // 応答を処理したあとは解除される（失敗後の作り直しは通る）
    const third = render(qc)
    await waitFor(() => expect(third.result.current.isPending).toBe(false))
    act(() => { void third.result.current.createProjectAndLink('別の開発') })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})

describe('useCrmAccountProjects — 作る操作は取引先ごと・作成済みのプロジェクトへは結ぶだけ', () => {
  it('作っている最中に別の取引先で作ると、前の取引先の結果は返さず、別に作る', async () => {
    const releases: Array<(v: unknown) => void> = []
    const fetchMock = vi.fn(() => new Promise((r) => { releases.push(r) }))
    vi.stubGlobal('fetch', fetchMock)
    const mock = setup([])
    const { result, rerender } = renderHook(
      ({ accountId }) => useCrmAccountProjects({ spaceId: SPACE, orgId: ORG, accountId, meId: 'user-me' }),
      { wrapper: wrap(newClient()), initialProps: { accountId: 'acc-1' } }
    )
    await waitFor(() => expect(result.current.isPending).toBe(false))

    let first: Promise<unknown> = Promise.resolve()
    act(() => { first = result.current.createProjectAndLink('開発A') })
    rerender({ accountId: 'acc-2' })
    await waitFor(() => expect(result.current.isPending).toBe(false))
    let second: Promise<unknown> = Promise.resolve()
    act(() => { second = result.current.createProjectAndLink('開発B') })
    expect(fetchMock).toHaveBeenCalledTimes(2)

    await act(async () => {
      releases[0]({ ok: true, status: 200, json: async () => ({ space: { id: 'proj-a', name: '開発A' } }) })
      releases[1]({ ok: true, status: 200, json: async () => ({ space: { id: 'proj-b', name: '開発B' } }) })
      await Promise.all([first, second])
    })
    await expect(first).resolves.toEqual({ ok: true, project: { id: 'proj-a', name: '開発A' } })
    await expect(second).resolves.toEqual({ ok: true, project: { id: 'proj-b', name: '開発B' } })
    const inserts = writes(mock).map((c) => opArgs(c, 'insert')?.[0])
    expect(inserts).toEqual([
      expect.objectContaining({ account_id: 'acc-1', project_space_id: 'proj-a' }),
      expect.objectContaining({ account_id: 'acc-2', project_space_id: 'proj-b' }),
    ])
  })

  it('作れたが結べなかったときは、作ったプロジェクトを結果に含める。そのプロジェクトへ結ぶだけの再試行は API を呼ばない', async () => {
    const fetchMock = stubCreateApi(200, { space: { id: 'proj-new', name: '開発' } })
    let failInsert = true
    const mock = setup([], (call) => (hasOp(call, 'insert') && failInsert ? { data: null, error: { code: '42501', message: 'rls' } } : { data: null, error: null }))
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.isPending).toBe(false))

    let first: Awaited<ReturnType<typeof result.current.createProjectAndLink>> = { ok: true, project: { id: '', name: '' } }
    await act(async () => { first = await result.current.createProjectAndLink('開発') })
    expect(first).toMatchObject({ ok: false, createdProject: { id: 'proj-new', name: '開発' } })

    failInsert = false
    let retry: unknown
    await act(async () => { retry = await result.current.createProjectAndLink('開発', { id: 'proj-new', name: '開発' }) })
    expect(retry).toEqual({ ok: true, project: { id: 'proj-new', name: '開発' } })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(writes(mock).filter((c) => hasOp(c, 'insert'))).toHaveLength(2)
  })

  it('作成済みのプロジェクトがすでに結ばれていたら、結び直さずに成功を返す', async () => {
    const fetchMock = stubCreateApi(200, { space: { id: 'x', name: 'x' } })
    const mock = setup([link({ id: 'a', project_space_id: 'proj-new' })])
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.links).toHaveLength(1))
    let out: unknown
    await act(async () => { out = await result.current.createProjectAndLink('開発', { id: 'proj-new', name: '開発' }) })
    expect(out).toEqual({ ok: true, project: { id: 'proj-new', name: '開発' } })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(writes(mock)).toHaveLength(0)
  })
})

describe('useCrmAccountProjects — 作って結ぶの途中で同じ組を手動で結んだら、その結果を待って返す', () => {
  const REJECT = { code: '42501', message: 'rls' }

  /** 作る API の応答を保留する。手動の INSERT も保留し、どちらも手元から解く */
  async function raceSetup() {
    const apiGate = (() => {
      let resolve: () => void = () => {}
      const promise = new Promise<void>((r) => { resolve = r })
      return { promise, resolve }
    })()
    const fetchMock = vi.fn(async () => {
      await apiGate.promise
      return { ok: true, status: 200, json: async () => ({ space: { id: 'proj-new', name: '開発' } }) }
    })
    vi.stubGlobal('fetch', fetchMock)
    const insertGate = deferred()
    const { mock, db } = setupDb([], (call) => (hasOp(call, 'insert') ? insertGate.promise : undefined))
    const qc = newClient()
    const hook = render(qc)
    await waitFor(() => expect(hook.result.current.isPending).toBe(false))

    let create: Promise<Awaited<ReturnType<typeof hook.result.current.createProjectAndLink>>> = Promise.resolve({ ok: true, project: { id: '', name: '' } })
    act(() => { create = hook.result.current.createProjectAndLink('開発') })
    // 作る API の応答が遅れている間に、候補に出た同じプロジェクトを取引先 Inspector から手動で結ぶ
    let manual: Promise<unknown> = Promise.resolve()
    act(() => { manual = hook.result.current.linkProject('proj-new').catch((e) => e) })
    await waitFor(() => expect(hook.result.current.pendingIds.size).toBe(1))
    return { hook, mock, db, apiGate, insertGate, getCreate: () => create, getManual: () => manual }
  }

  it('手動の INSERT が失敗したら、作って結ぶも失敗（ok: false・createdProject 付き）を返し、結び直しの記録を残す。INSERT は 1 回だけ', async () => {
    const { hook, mock, apiGate, insertGate, getCreate, getManual } = await raceSetup()

    // 作る API が返っても、手動の INSERT の結果が出るまで作って結ぶは返らない
    let settled = false
    void getCreate().then(() => { settled = true })
    await act(async () => { apiGate.resolve() })
    await new Promise((r) => setTimeout(r, 20))
    expect(settled).toBe(false)

    let out: Awaited<ReturnType<typeof hook.result.current.createProjectAndLink>> = { ok: true, project: { id: '', name: '' } }
    await act(async () => {
      insertGate.resolve({ data: null, error: REJECT })
      await getManual()
      out = await getCreate()
    })
    expect(out).toMatchObject({ ok: false, createdProject: { id: 'proj-new', name: '開発' }, linkRejected: true, linkRejectedCode: '42501' })
    expect(hook.result.current.unlinkedProject).toEqual({ id: 'proj-new', name: '開発' })
    expect(hook.result.current.links).toHaveLength(0)
    expect(writes(mock).filter((c) => hasOp(c, 'insert'))).toHaveLength(1)
  })

  it('手動の INSERT が成功したら、作って結ぶも ok: true。INSERT は 1 回だけで、links に同じプロジェクトが 1 件だけ', async () => {
    const { hook, mock, db, apiGate, insertGate, getCreate, getManual } = await raceSetup()
    let out: Awaited<ReturnType<typeof hook.result.current.createProjectAndLink>> = { ok: false, message: '' }
    await act(async () => {
      apiGate.resolve()
      const inserted = link({ id: 'a', project_space_id: 'proj-new' })
      db.push(inserted)
      insertGate.resolve({ data: inserted, error: null })
      await getManual()
      out = await getCreate()
    })
    expect(out).toEqual({ ok: true, project: { id: 'proj-new', name: '開発' } })
    expect(hook.result.current.unlinkedProject).toBeNull()
    expect(writes(mock).filter((c) => hasOp(c, 'insert'))).toHaveLength(1)
    await waitFor(() => expect(hook.result.current.links.filter((r) => r.project_space_id === 'proj-new')).toHaveLength(1))
  })

  it('手動の INSERT が作る API の応答より先に確定していたら、作って結ぶは ok: true。INSERT は 1 回だけ・結び直しの記録は無い', async () => {
    const { hook, mock, db, apiGate, insertGate, getCreate, getManual } = await raceSetup()
    // 手動の INSERT が先に成功して確定する
    await act(async () => {
      const inserted = link({ id: 'a', project_space_id: 'proj-new' })
      db.push(inserted)
      insertGate.resolve({ data: inserted, error: null })
      await getManual()
    })
    await waitFor(() => expect(hook.result.current.links.filter((r) => r.project_space_id === 'proj-new')).toHaveLength(1))
    expect(hook.result.current.pendingIds.size).toBe(0)

    // そのあとで作る API の応答が返る
    let out: Awaited<ReturnType<typeof hook.result.current.createProjectAndLink>> = { ok: false, message: '' }
    await act(async () => {
      apiGate.resolve()
      out = await getCreate()
    })
    expect(out).toEqual({ ok: true, project: { id: 'proj-new', name: '開発' } })
    expect(hook.result.current.unlinkedProject).toBeNull()
    expect(writes(mock).filter((c) => hasOp(c, 'insert'))).toHaveLength(1)
    expect(hook.result.current.links.filter((r) => r.project_space_id === 'proj-new')).toHaveLength(1)
  })
})

describe('useCrmAccountProjects — 応答待ちの登録は、処理の前で例外が出ても残らない', () => {
  it('doLink の try に入る前（id の生成）で例外が出ても、同じ組の 2 回目は新しく INSERT を送って成功する', async () => {
    const { mock } = setupDb([])
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.isPending).toBe(false))

    const spy = vi.spyOn(crypto, 'randomUUID').mockImplementationOnce(() => { throw new Error('uuid down') })
    try {
      let first: unknown
      await act(async () => { first = await result.current.linkProject('proj-x').catch((e) => e) })
      expect(first).toBeInstanceOf(Error)
      expect((first as Error).message).toBe('uuid down')
      expect(writes(mock).filter((c) => hasOp(c, 'insert'))).toHaveLength(0)

      await act(async () => { await result.current.linkProject('proj-x') })
      expect(writes(mock).filter((c) => hasOp(c, 'insert'))).toHaveLength(1)
      await waitFor(() => expect(result.current.links.filter((r) => r.project_space_id === 'proj-x')).toHaveLength(1))
    } finally {
      spy.mockRestore()
    }
  })
})

describe('useCrmAccountProjects — 応答待ちの登録は、処理を始める前に済ませる', () => {
  it('ストア購読者への同期通知の中から同じ組の linkProject を呼んでも、INSERT は 1 回だけで、両方が同じ結果になる', async () => {
    const insertGate = deferred()
    const { mock } = setupDb([], (call) => (hasOp(call, 'insert') ? insertGate.promise : undefined))
    const qc = newClient()
    const { result } = render(qc)
    await waitFor(() => expect(result.current.isPending).toBe(false))

    // 最初の応答待ちが始まった通知（doLink の最初の await より前）の中から、同じ組をもう一度結ぶ
    let second: Promise<unknown> = Promise.resolve()
    let called = false
    const unsubscribe = subscribeAccountProjectsStore(qc, () => {
      if (called) return
      called = true
      second = result.current.linkProject('proj-x').then(() => 'ok', (e) => e)
    })
    let first: Promise<unknown> = Promise.resolve()
    act(() => { first = result.current.linkProject('proj-x').then(() => 'ok', (e) => e) })
    unsubscribe()
    expect(called).toBe(true)

    await act(async () => {
      insertGate.resolve({ data: link({ id: 'a', project_space_id: 'proj-x' }), error: null })
      await Promise.all([first, second])
    })
    await expect(first).resolves.toBe('ok')
    await expect(second).resolves.toBe('ok')
    expect(writes(mock).filter((c) => hasOp(c, 'insert'))).toHaveLength(1)
  })

  it('INSERT が失敗したときも、同期通知の中から呼んだ側は同じ失敗を受け取る（INSERT は 1 回だけ）', async () => {
    const insertGate = deferred()
    const { mock } = setupDb([], (call) => (hasOp(call, 'insert') ? insertGate.promise : undefined))
    const qc = newClient()
    const { result } = render(qc)
    await waitFor(() => expect(result.current.isPending).toBe(false))

    let second: Promise<unknown> = Promise.resolve()
    let called = false
    const unsubscribe = subscribeAccountProjectsStore(qc, () => {
      if (called) return
      called = true
      second = result.current.linkProject('proj-x').then(() => 'ok', (e) => e)
    })
    let first: Promise<unknown> = Promise.resolve()
    act(() => { first = result.current.linkProject('proj-x').then(() => 'ok', (e) => e) })
    unsubscribe()

    await act(async () => {
      insertGate.resolve({ data: null, error: { code: '42501', message: 'rls' } })
      await Promise.all([first, second])
    })
    expect(await first).toBeInstanceOf(Error)
    expect(await second).toBe(await first)
    expect(writes(mock).filter((c) => hasOp(c, 'insert'))).toHaveLength(1)
  })
})

describe('useCrmAccountProjectsByProject — 展開中のプロジェクトの結びつき（LeftNav 用）', () => {
  const row = (id: string, projectId: string, name: string | null, createdAt = '2026-01-01T00:00:00+00:00') => ({
    id,
    created_at: createdAt,
    space_id: SPACE,
    account_id: `acc-${id}`,
    project_space_id: projectId,
    crm_accounts: name === null ? null : { name },
  })

  it('組織とプロジェクトの id で絞って 1 回読む（組織全体は読まない）。取引先の名前は外部キー名を指定して埋め込む', async () => {
    const mock = makeSupabaseMock(() => ({ data: [row('1', 'p1', '株式会社A')], error: null }))
    mocks.client = mock.client
    const { result } = renderHook(() => useCrmAccountProjectsByProject(ORG, 'p1'), { wrapper: wrap(newClient()) })
    await waitFor(() => expect(result.current.rows).toHaveLength(1))
    expect(mock.calls).toHaveLength(1)
    expect(mock.calls[0].table).toBe('crm_account_projects')
    expect(mock.calls[0].ops.filter((o) => o.op === 'eq').map((o) => o.args)).toEqual([['org_id', ORG], ['project_space_id', 'p1']])
    expect(opArgs(mock.calls[0], 'limit')).toEqual([1000])
    expect(opArgs(mock.calls[0], 'order')).toEqual(['id', { ascending: true }])
    expect(hasOp(mock.calls[0], 'range')).toBe(false)
    expect(String(opArgs(mock.calls[0], 'select')?.[0])).toContain('crm_accounts!crm_account_projects_account_fkey(name)')
    expect(result.current.rows[0]).toEqual({
      id: '1', spaceId: SPACE, accountId: 'acc-1', projectSpaceId: 'p1', accountName: '株式会社A',
    })
  })

  it('取引先の名前が取れない行は、名前を空にして残す（行ごと消さない）', async () => {
    mocks.client = makeSupabaseMock(() => ({ data: [row('1', 'p1', null)], error: null })).client
    const { result } = renderHook(() => useCrmAccountProjectsByProject(ORG, 'p1'), { wrapper: wrap(newClient()) })
    await waitFor(() => expect(result.current.rows).toHaveLength(1))
    expect(result.current.rows[0].accountName).toBe('')
  })

  it('enabled が false・組織が無い間は取りに行かない。キャッシュがあれば読み込み中にしない', () => {
    const mock = makeSupabaseMock(() => ({ data: [], error: null }))
    mocks.client = mock.client
    renderHook(() => useCrmAccountProjectsByProject(ORG, 'p1', { enabled: false }), { wrapper: wrap(newClient()) })
    renderHook(() => useCrmAccountProjectsByProject(null, 'p1'), { wrapper: wrap(newClient()) })
    expect(mock.calls).toHaveLength(0)

    const qc = newClient()
    qc.setQueryData(crmQueryKeys.accountProjectsByProject(ORG, 'p1'), [
      { id: 'c', spaceId: SPACE, accountId: 'a', projectSpaceId: 'p', accountName: 'X' },
    ])
    const { result } = renderHook(() => useCrmAccountProjectsByProject(ORG, 'p1'), { wrapper: wrap(qc) })
    expect(result.current.isPending).toBe(false)
    expect(result.current.rows).toHaveLength(1)
  })

  it('プロジェクトが無い間は取りに行かない', () => {
    const mock = makeSupabaseMock(() => ({ data: [], error: null }))
    mocks.client = mock.client
    renderHook(() => useCrmAccountProjectsByProject(ORG, null), { wrapper: wrap(newClient()) })
    expect(mock.calls).toHaveLength(0)
  })

  it('1000 件ちょうどなら次のページも読み、1000 件ずつ id のカーソルで全件を集める', async () => {
    const all = Array.from({ length: 1003 }, (_, i) => row(`r${String(i).padStart(4, '0')}`, 'p1', `取引先${i}`))
    const mock = makeSupabaseMock(pagedReader(() => all))
    mocks.client = mock.client
    const { result } = renderHook(() => useCrmAccountProjectsByProject(ORG, 'p1'), { wrapper: wrap(newClient()) })
    await waitFor(() => expect(result.current.rows).toHaveLength(1003))
    expect(mock.calls.map((c) => opArgs(c, 'gt'))).toEqual([undefined, ['id', 'r0999']])
    expect(mock.calls.every((c) => !hasOp(c, 'range'))).toBe(true)
    expect(result.current.rows[1002].id).toBe('r1002')
  })

  it('1 ページ目を読んだあとに先頭側の行が 1 件消えても、1,001 件目の取引先を取りこぼさない', async () => {
    const all = Array.from({ length: 1001 }, (_, i) => row(`r${String(i).padStart(4, '0')}`, 'p1', `取引先${i}`))
    const mock = makeSupabaseMock(pagedReader((n) => (n === 1 ? all : all.slice(1))))
    mocks.client = mock.client
    const { result } = renderHook(() => useCrmAccountProjectsByProject(ORG, 'p1'), { wrapper: wrap(newClient()) })
    await waitFor(() => expect(result.current.isPending).toBe(false))
    expect(result.current.rows).toHaveLength(1001)
    expect(result.current.rows.some((r) => r.id === 'r1000')).toBe(true)
  })

  it('サーバーは id の順で返すが、一覧は created_at, id の昇順に並べて返す', async () => {
    const rows = [
      row('a', 'p1', 'A', '2026-01-03T00:00:00+00:00'),
      row('b', 'p1', 'B', '2026-01-01T00:00:00+00:00'),
      row('c', 'p1', 'C', '2026-01-02T00:00:00+00:00'),
      row('d', 'p1', 'D', '2026-01-02T00:00:00+00:00'),
    ]
    mocks.client = makeSupabaseMock(pagedReader(() => rows)).client
    const { result } = renderHook(() => useCrmAccountProjectsByProject(ORG, 'p1'), { wrapper: wrap(newClient()) })
    await waitFor(() => expect(result.current.rows).toHaveLength(4))
    expect(result.current.rows.map((r) => r.id)).toEqual(['b', 'c', 'd', 'a'])
  })

  it('途中のページが失敗したら、読めたところまでを返さず取得が失敗する', async () => {
    const all = Array.from({ length: 1001 }, (_, i) => row(`r${String(i).padStart(4, '0')}`, 'p1', `取引先${i}`))
    const read = pagedReader(() => all)
    mocks.client = makeSupabaseMock((call) =>
      hasOp(call, 'gt') ? { data: null, error: { code: '', message: 'page2 down' } } : read(call)
    ).client
    const { result } = renderHook(() => useCrmAccountProjectsByProject(ORG, 'p1'), { wrapper: wrap(newClient()) })
    await waitFor(() => expect(result.current.isLoadingError).toBe(true))
    expect(result.current.rows).toEqual([])
  })
})
