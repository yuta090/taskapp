import React from 'react'
import { beforeEach, describe, it, expect, vi } from 'vitest'
import { renderHook, waitFor, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { makeSupabaseMock, hasOp, opArgs, type RecordedCall } from './crmSupabaseMock'
import { crmQueryKeys } from '@/lib/crm/queryKeys'
import type { CrmActivity, CrmContact, CrmOpportunity, CrmTaskStatus } from '@/types/database'

const mocks = vi.hoisted(() => ({ client: null as unknown }))

vi.mock('@/lib/supabase/client', () => ({
  createClient: () => mocks.client,
}))

import { useCrmActivities, CRM_ACTIVITIES_MAX_ROWS, CRM_OPEN_ACTIVITIES_MAX_ROWS } from '@/lib/hooks/useCrmActivities'
import { resetRowUpdateQueuesForTest } from '@/lib/crm/rowUpdateQueue'

// 前のテストで返事の来ない保存が、同じ行の待ち列を塞がないよう空にする
beforeEach(() => resetRowUpdateQueuesForTest())

const SPACE = 'space-1'
const ORG = 'org-1'

function status(api: string, sort: number, over: Partial<CrmTaskStatus> = {}): CrmTaskStatus {
  return {
    id: `ts-${api}`,
    space_id: SPACE,
    org_id: ORG,
    created_by: null,
    updated_by: null,
    created_at: '2026-01-01T00:00:00+09:00',
    updated_at: '2026-01-01T00:00:00+09:00',
    api_name: api,
    label: api,
    sort_order: sort,
    is_default: false,
    is_closed: false,
    ...over,
  }
}
const STATUSES = [status('未着手', 1, { is_default: true }), status('進行中', 2), status('完了', 3, { is_closed: true })]

function act1(over: Partial<CrmActivity> & { id: string }): CrmActivity {
  return {
    space_id: SPACE,
    org_id: ORG,
    sf_id: null,
    custom_fields: {},
    created_by: 'user-me',
    updated_by: null,
    created_at: '2026-01-01T00:00:00+09:00',
    updated_at: '2026-01-01T00:00:00+09:00',
    sobject: 'Task',
    subject: 'ToDo',
    description: '',
    owner_id: null,
    who_contact_id: null,
    who_lead_id: null,
    what_account_id: null,
    what_opportunity_id: null,
    account_id: null,
    activity_date: '2026-12-10',
    status: '未着手',
    priority: null,
    task_subtype: null,
    call_type: null,
    is_closed: false,
    completed_at: null,
    is_reminder_set: false,
    reminder_at: null,
    start_at: null,
    end_at: null,
    is_all_day: false,
    location: null,
    ...over,
  }
}

function makeRows(n: number, from = 0): CrmActivity[] {
  return Array.from({ length: n }, (_, i) => act1({ id: `act-${from + i}`, subject: `ToDo${from + i}` }))
}

function newClient(withStatuses = true) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  if (withStatuses) qc.setQueryData(crmQueryKeys.taskStatuses(SPACE), STATUSES)
  return qc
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

function setup(handler: (call: RecordedCall) => Result | Promise<Result>) {
  const mock = makeSupabaseMock(handler)
  mocks.client = mock.client
  return mock
}

const render = (qc: QueryClient, spaceId = SPACE) =>
  renderHook(() => useCrmActivities({ spaceId, orgId: ORG, meId: 'user-me' }), { wrapper: wrap(qc) })

describe('useCrmActivities — 読み込み', () => {
  it('1000 件ずつ range で読み、全件をつなげる（作った新しい順）', async () => {
    const pages = [makeRows(1000, 0), makeRows(1000, 1000), makeRows(10, 2000)]
    const mock = setup((call) => {
      const range = opArgs(call, 'range') as [number, number]
      return { data: pages[range[0] / 1000], error: null }
    })
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.activities).toHaveLength(2010))
    expect(mock.calls).toHaveLength(3)
    expect(mock.calls[0].table).toBe('crm_activities')
    expect(opArgs(mock.calls[0], 'eq')).toEqual(['space_id', SPACE])
    expect(mock.calls[0].ops.filter((o) => o.op === 'order').map((o) => o.args[0])).toEqual(['created_at', 'id'])
  })

  it('10,000 件で打ち切る', async () => {
    const mock = setup((call) => {
      const range = opArgs(call, 'range') as [number, number]
      return { data: makeRows(1000, range[0]), error: null }
    })
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.activities).toHaveLength(CRM_ACTIVITIES_MAX_ROWS))
    expect(mock.calls).toHaveLength(10)
    expect(result.current.truncated).toBe(true)
  })

  it('ページの境目で 1 件重なって、重複を除くと 9,999 件になっても、10,000 件読んだので truncated を立てる', async () => {
    setup((call) => {
      const range = opArgs(call, 'range') as [number, number]
      // 2 ページ目からは 1 件前から返す（取得中に先頭側へ 1 件増えた）
      const start = range[0] === 0 ? 0 : range[0] - 1
      return { data: makeRows(1000, start), error: null }
    })
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.activities).toHaveLength(9999))
    expect(result.current.truncated).toBe(true)
  })

  it('キャッシュがあれば、すぐ返す。無い最初の 1 回だけ isPending', () => {
    setup(() => new Promise(() => {}))
    const qc = newClient()
    qc.setQueryData(crmQueryKeys.activities(SPACE), [act1({ id: 'cached' })])
    expect(render(qc).result.current.isPending).toBe(false)
    expect(render(newClient()).result.current.isPending).toBe(true)
  })

  it('enabled が false のときは取りに行かない', () => {
    const mock = setup(() => ({ data: [], error: null }))
    renderHook(() => useCrmActivities({ spaceId: SPACE, orgId: ORG, enabled: false }), { wrapper: wrap(newClient()) })
    expect(mock.calls).toHaveLength(0)
  })

  it('読み込み中に毎回新しい空配列を返さない', () => {
    setup(() => new Promise(() => {}))
    const { result, rerender } = render(newClient())
    const first = result.current.activities
    rerender()
    expect(result.current.activities).toBe(first)
  })
})

describe('useCrmActivities — 作る（楽観的）', () => {
  it('通信の前に先頭へ出る。状況は既定（未着手）で作り、派生の列は送らない', async () => {
    let release: (v: Result) => void = () => {}
    const mock = setup((call) => {
      if (hasOp(call, 'insert')) return new Promise((resolve) => { release = resolve })
      return { data: [act1({ id: 'old', subject: '既存' })], error: null }
    })
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.activities).toHaveLength(1))

    let promise: Promise<CrmActivity> | undefined
    act(() => {
      promise = result.current.createTodo({ subject: '電話する', what_account_id: 'acc-1', owner_id: 'user-me', activity_date: '2026-12-05' })
    })
    await waitFor(() => expect(result.current.activities.map((c) => c.subject)).toEqual(['電話する', '既存']))
    const created = result.current.activities[0]
    expect(created).toMatchObject({
      sobject: 'Task',
      status: '未着手',
      is_closed: false,
      account_id: 'acc-1',
      created_by: 'user-me',
      activity_date: '2026-12-05',
    })

    await waitFor(() => expect(mock.calls.some((c) => hasOp(c, 'insert'))).toBe(true))
    const payload = opArgs(mock.calls.find((c) => hasOp(c, 'insert'))!, 'insert')![0] as Record<string, unknown>
    expect(payload).toMatchObject({ id: created.id, space_id: SPACE, org_id: ORG, sobject: 'Task', subject: '電話する' })
    // 状況は選ばれなかったので送らない（既定は DB が入れる）
    for (const key of ['status', 'account_id', 'is_closed', 'completed_at', 'created_by', 'updated_at', 'who_lead_id']) expect(payload).not.toHaveProperty(key)

    release({ data: { ...created, updated_at: '2030-01-01T00:00:00+09:00' }, error: null })
    await act(async () => { await promise })
    await waitFor(() => expect(result.current.activities[0]).toMatchObject({ id: created.id, updated_at: '2030-01-01T00:00:00+09:00' }))
  })

  it('商談・責任者の関連先から、手元の取引先（account_id）を決める', async () => {
    setup((call) => (hasOp(call, 'insert') ? new Promise(() => {}) : { data: [], error: null }))
    const qc = newClient()
    qc.setQueryData(crmQueryKeys.opportunities(SPACE), [{ id: 'opp-1', account_id: 'acc-opp' } as CrmOpportunity])
    qc.setQueryData(crmQueryKeys.contacts(SPACE), [{ id: 'con-1', account_id: 'acc-con' } as CrmContact])
    const { result } = render(qc)
    await waitFor(() => expect(result.current.isPending).toBe(false))
    act(() => { void result.current.createTodo({ subject: 'a', what_opportunity_id: 'opp-1' }).catch(() => {}) })
    act(() => { void result.current.createTodo({ subject: 'b', who_contact_id: 'con-1' }).catch(() => {}) })
    await waitFor(() => expect(result.current.activities).toHaveLength(2))
    expect(result.current.activities.find((a) => a.subject === 'a')?.account_id).toBe('acc-opp')
    expect(result.current.activities.find((a) => a.subject === 'b')?.account_id).toBe('acc-con')
  })

  it('失敗したら一覧から取り除き、エラーを投げる', async () => {
    setup((call) => (hasOp(call, 'insert') ? { data: null, error: new Error('rls') } : { data: [act1({ id: 'old' })], error: null }))
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.activities).toHaveLength(1))
    await act(async () => {
      await expect(result.current.createTodo({ subject: 'だめ' })).rejects.toThrow('rls')
    })
    expect(result.current.activities.map((c) => c.id)).toEqual(['old'])
  })

  it('件名が空なら通信せず断る', async () => {
    const mock = setup(() => ({ data: [], error: null }))
    const { result } = render(newClient())
    await waitFor(() => expect(mock.calls).toHaveLength(1))
    await act(async () => { await expect(result.current.createTodo({ subject: '  ' })).rejects.toThrow() })
    expect(mock.calls.some((c) => hasOp(c, 'insert'))).toBe(false)
  })

  it('状況を選んだときは、その状況を送る', async () => {
    const mock = setup((call) => (hasOp(call, 'insert') ? { data: act1({ id: 'x', status: '進行中' }), error: null } : { data: [], error: null }))
    const { result } = render(newClient())
    await waitFor(() => expect(mock.calls).toHaveLength(1))
    await act(async () => { await result.current.createTodo({ subject: 'x', status: '進行中' }) })
    const payload = opArgs(mock.calls.find((c) => hasOp(c, 'insert'))!, 'insert')![0] as Record<string, unknown>
    expect(payload.status).toBe('進行中')
  })

  it('手元の既定の状況が古くても、古い既定は送らず、返ってきた行（DB が決めた既定）を画面に出す', async () => {
    // 手元は「未着手」が既定。別の人が既定を「進行中」に変えたあと
    const mock = setup((call) => (hasOp(call, 'insert') ? { data: act1({ id: 'x', status: '進行中' }), error: null } : { data: [], error: null }))
    const { result } = render(newClient())
    await waitFor(() => expect(mock.calls).toHaveLength(1))
    let created: CrmActivity | undefined
    await act(async () => { created = await result.current.createTodo({ subject: 'x' }) })
    const payload = opArgs(mock.calls.find((c) => hasOp(c, 'insert'))!, 'insert')![0] as Record<string, unknown>
    expect(payload).not.toHaveProperty('status')
    await waitFor(() => expect(result.current.activities.find((a) => a.id === payload.id)?.status).toBe('進行中'))
    expect(created?.status).toBe('進行中')
  })

  it('状況を読めていなくても、通信して作る（既定は DB が入れる）', async () => {
    const mock = setup((call) => (hasOp(call, 'insert') ? { data: act1({ id: 'x', status: '未着手' }), error: null } : { data: [], error: null }))
    const { result } = render(newClient(false))
    await waitFor(() => expect(mock.calls).toHaveLength(1))
    await act(async () => { await result.current.createTodo({ subject: 'x' }) })
    const insert = mock.calls.find((c) => hasOp(c, 'insert'))!
    const payload = opArgs(insert, 'insert')![0] as Record<string, unknown>
    expect(payload).not.toHaveProperty('status')
    await waitFor(() => expect(result.current.activities.find((a) => a.id === payload.id)?.status).toBe('未着手'))
  })

  it('返事が遅れて届いても、通信中に直した状況は上書きしない', async () => {
    const d = deferred()
    setup((call) => {
      if (hasOp(call, 'insert')) return d.promise
      if (hasOp(call, 'update')) return new Promise(() => {})
      return { data: [], error: null }
    })
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.isPending).toBe(false))
    let promise: Promise<CrmActivity> | undefined
    act(() => { promise = result.current.createTodo({ subject: 'x' }) })
    await waitFor(() => expect(result.current.activities).toHaveLength(1))
    const created = result.current.activities[0]
    act(() => { void result.current.updateActivity(created.id, { status: '完了' }).catch(() => {}) })
    await waitFor(() => expect(result.current.activities[0].status).toBe('完了'))
    d.resolve({ data: { ...created, status: '進行中', is_closed: false }, error: null })
    await act(async () => { await promise })
    expect(result.current.activities[0].status).toBe('完了')
  })

  it('空白だけの項目は null にして送り、件名は前後の空白を取る', async () => {
    const mock = setup((call) => (hasOp(call, 'insert') ? { data: act1({ id: 'x' }), error: null } : { data: [], error: null }))
    const { result } = render(newClient())
    await waitFor(() => expect(mock.calls).toHaveLength(1))
    await act(async () => { await result.current.createTodo({ subject: ' 件名 ', priority: '  ', location: ' 会議室 ' }) })
    const payload = opArgs(mock.calls.find((c) => hasOp(c, 'insert'))!, 'insert')![0] as Record<string, unknown>
    expect(payload.subject).toBe('件名')
    expect(payload.priority).toBeNull()
    expect(payload.location).toBe('会議室')
  })
})

describe('useCrmActivities — 行動（Event）を作る（楽観的）', () => {
  const START = '2026-12-08T14:00:00+09:00'
  const END = '2026-12-08T15:00:00+09:00'

  it('通信の前に先頭へ出る。状況の既定は入れず、完了にもならない。未完了の一覧には入らない', async () => {
    let release: (v: Result) => void = () => {}
    const mock = setup((call) => {
      if (hasOp(call, 'insert')) return new Promise((resolve) => { release = resolve })
      return { data: [act1({ id: 'old', subject: '既存' })], error: null }
    })
    const qc = newClient()
    qc.setQueryData(crmQueryKeys.openActivities(SPACE), { rows: [act1({ id: 'old' })], truncated: false })
    const { result } = render(qc)
    await waitFor(() => expect(result.current.activities).toHaveLength(1))

    let promise: Promise<CrmActivity> | undefined
    act(() => {
      promise = result.current.createEvent({ subject: '打ち合わせ', start_at: START, end_at: END, what_opportunity_id: 'opp-1', owner_id: 'user-me' })
    })
    await waitFor(() => expect(result.current.activities.map((c) => c.subject)).toEqual(['打ち合わせ', '既存']))
    const created = result.current.activities[0]
    expect(created).toMatchObject({
      sobject: 'Event',
      status: null,
      is_closed: false,
      completed_at: null,
      start_at: START,
      end_at: END,
      is_all_day: false,
      created_by: 'user-me',
    })
    expect(qc.getQueryData<{ rows: CrmActivity[] }>(crmQueryKeys.openActivities(SPACE))?.rows.map((r) => r.id)).toEqual(['old'])

    await waitFor(() => expect(mock.calls.some((c) => hasOp(c, 'insert'))).toBe(true))
    const payload = opArgs(mock.calls.find((c) => hasOp(c, 'insert'))!, 'insert')![0] as Record<string, unknown>
    expect(payload).toMatchObject({ id: created.id, space_id: SPACE, org_id: ORG, sobject: 'Event', subject: '打ち合わせ', start_at: START, end_at: END })
    expect(payload.status ?? null).toBeNull()
    for (const key of ['account_id', 'is_closed', 'completed_at', 'created_by', 'updated_at']) expect(payload).not.toHaveProperty(key)

    release({ data: { ...created, updated_at: '2030-01-01T00:00:00+09:00' }, error: null })
    await act(async () => { await promise })
    await waitFor(() => expect(result.current.activities[0]).toMatchObject({ id: created.id, updated_at: '2030-01-01T00:00:00+09:00' }))
  })

  it('状況の表を読めていなくても作れる（状況を要らない）', async () => {
    const mock = setup((call) => (hasOp(call, 'insert') ? { data: act1({ id: 'x', sobject: 'Event' }), error: null } : { data: [], error: null }))
    const { result } = render(newClient(false))
    await waitFor(() => expect(mock.calls).toHaveLength(1))
    await act(async () => { await result.current.createEvent({ subject: '訪問', start_at: START, end_at: END }) })
    expect(mock.calls.some((c) => hasOp(c, 'insert'))).toBe(true)
  })

  it('失敗したら一覧から取り除き、エラーを投げる', async () => {
    setup((call) => (hasOp(call, 'insert') ? { data: null, error: new Error('rls') } : { data: [act1({ id: 'old' })], error: null }))
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.activities).toHaveLength(1))
    await act(async () => {
      await expect(result.current.createEvent({ subject: 'だめ', start_at: START, end_at: END })).rejects.toThrow('rls')
    })
    expect(result.current.activities.map((c) => c.id)).toEqual(['old'])
  })

  it('件名が空・開始か終了が無いときは、通信せず断る', async () => {
    const mock = setup(() => ({ data: [], error: null }))
    const { result } = render(newClient())
    await waitFor(() => expect(mock.calls).toHaveLength(1))
    await act(async () => { await expect(result.current.createEvent({ subject: '  ', start_at: START, end_at: END })).rejects.toThrow() })
    await act(async () => { await expect(result.current.createEvent({ subject: 'a', start_at: '', end_at: END })).rejects.toThrow() })
    await act(async () => { await expect(result.current.createEvent({ subject: 'a', start_at: START, end_at: '' })).rejects.toThrow() })
    expect(mock.calls.some((c) => hasOp(c, 'insert'))).toBe(false)
  })
})

describe('useCrmActivities — 直す・消す（楽観的）', () => {
  it('完了にすると、完了・完了した時刻が通信の前に変わる。失敗したら状況ごと戻る', async () => {
    const d = deferred()
    setup((call) => {
      if (hasOp(call, 'update')) return d.promise
      return { data: [act1({ id: 'a' }), act1({ id: 'b' })], error: null }
    })
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.activities).toHaveLength(2))

    let promise: Promise<void> | undefined
    act(() => {
      promise = result.current.updateActivity('a', { status: '完了' })
      promise.catch(() => {})
    })
    await waitFor(() => expect(result.current.activities.find((x) => x.id === 'a')).toMatchObject({ status: '完了', is_closed: true }))
    expect(result.current.activities.find((x) => x.id === 'a')?.completed_at).not.toBeNull()
    // 一覧の並び（作った新しい順）は変えない
    expect(result.current.activities.map((x) => x.id)).toEqual(['a', 'b'])

    d.resolve({ data: null, error: new Error('boom') })
    await act(async () => { await expect(promise).rejects.toThrow('boom') })
    await waitFor(() => expect(result.current.activities.find((x) => x.id === 'a')).toMatchObject({ status: '未着手', is_closed: false, completed_at: null }))
  })

  it('送るのは直した項目だけ（派生の列は送らない）。返事の派生の列を手元へ取り込む', async () => {
    const mock = setup((call) =>
      hasOp(call, 'update')
        ? { data: act1({ id: 'a', status: '完了', is_closed: true, completed_at: '2026-12-04T12:00:00+09:00', updated_at: '2030-01-01T00:00:00+09:00' }), error: null }
        : { data: [act1({ id: 'a' })], error: null }
    )
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.activities).toHaveLength(1))
    await act(async () => { await result.current.updateActivity('a', { status: '完了' }) })
    const payload = opArgs(mock.calls.find((c) => hasOp(c, 'update'))!, 'update')![0] as Record<string, unknown>
    expect(payload).toEqual({ status: '完了' })
    await waitFor(() =>
      expect(result.current.activities[0]).toMatchObject({ completed_at: '2026-12-04T12:00:00+09:00', updated_at: '2030-01-01T00:00:00+09:00' })
    )
  })

  it('件名を空にする更新は通信せず断る', async () => {
    const mock = setup(() => ({ data: [act1({ id: 'a' })], error: null }))
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.activities).toHaveLength(1))
    await act(async () => { await expect(result.current.updateActivity('a', { subject: ' ' })).rejects.toThrow() })
    expect(mock.calls.some((c) => hasOp(c, 'update'))).toBe(false)
  })

  it('関連先を変えたら、手元の取引先も変える', async () => {
    setup((call) => (hasOp(call, 'update') ? new Promise(() => {}) : { data: [act1({ id: 'a', what_account_id: 'acc-1', account_id: 'acc-1' })], error: null }))
    const qc = newClient()
    qc.setQueryData(crmQueryKeys.opportunities(SPACE), [{ id: 'opp-9', account_id: 'acc-9' } as CrmOpportunity])
    const { result } = render(qc)
    await waitFor(() => expect(result.current.activities).toHaveLength(1))
    act(() => { void result.current.updateActivity('a', { what_account_id: null, what_opportunity_id: 'opp-9' }).catch(() => {}) })
    await waitFor(() => expect(result.current.activities[0]).toMatchObject({ what_opportunity_id: 'opp-9', account_id: 'acc-9' }))
  })

  it('消すと通信の前に消える。失敗したら元の位置へ戻る', async () => {
    const d = deferred()
    setup((call) => {
      if (hasOp(call, 'delete')) return d.promise
      return { data: [act1({ id: 'a' }), act1({ id: 'b' }), act1({ id: 'c' })], error: null }
    })
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.activities).toHaveLength(3))
    let promise: Promise<void> | undefined
    act(() => {
      promise = result.current.deleteActivity('b')
      promise.catch(() => {})
    })
    await waitFor(() => expect(result.current.activities.map((x) => x.id)).toEqual(['a', 'c']))
    d.resolve({ data: null, error: new Error('boom') })
    await act(async () => { await expect(promise).rejects.toThrow('boom') })
    await waitFor(() => expect(result.current.activities.map((x) => x.id)).toEqual(['a', 'b', 'c']))
  })
})

// ---------------------------------------------------------------------------
// 未完了の ToDo だけの別の読み込み（抜け漏れの判定・ToDo タブの「未完了」用）。
// 全件（作った新しい順 10,000 件）に入らない古い未完了の ToDo が落ちないように、別に読む
// ---------------------------------------------------------------------------
const isOpenQuery = (call: RecordedCall) => call.ops.some((o) => o.op === 'eq' && o.args[0] === 'is_closed')

const renderWithOpen = (qc: QueryClient) =>
  renderHook(() => useCrmActivities({ spaceId: SPACE, orgId: ORG, meId: 'user-me', withOpen: true }), { wrapper: wrap(qc) })

describe('useCrmActivities — 未完了の ToDo の別の読み込み', () => {
  it('withOpen のときだけ、未完了の Task だけを 1000 件ずつ読む（部分索引の条件で）', async () => {
    const mock = setup((call) => {
      if (isOpenQuery(call)) {
        const range = opArgs(call, 'range') as [number, number]
        return { data: range[0] === 0 ? makeRows(1000, 0) : makeRows(5, 1000), error: null }
      }
      return { data: [], error: null }
    })
    const { result } = renderWithOpen(newClient())
    await waitFor(() => expect(result.current.openActivities).toHaveLength(1005))
    const openCalls = mock.calls.filter(isOpenQuery)
    expect(openCalls).toHaveLength(2)
    const eqs = openCalls[0].ops.filter((o) => o.op === 'eq').map((o) => o.args)
    expect(eqs).toEqual(expect.arrayContaining([['space_id', SPACE], ['sobject', 'Task'], ['is_closed', false]]))
    // 部分索引（space_id, activity_date）の並びで読み、同じ日の中は id で安定させる
    expect(openCalls[0].ops.filter((o) => o.op === 'order').map((o) => o.args[0])).toEqual(['activity_date', 'id'])
    expect(result.current.openTruncated).toBe(false)
    expect(result.current.openPending).toBe(false)
  })

  it('withAll: false なら、全件は読まず、未完了の一覧だけを読む（ダッシュボード用）', async () => {
    const mock = setup((call) => ({ data: isOpenQuery(call) ? makeRows(3, 0) : [], error: null }))
    const { result } = renderHook(
      () => useCrmActivities({ spaceId: SPACE, orgId: ORG, meId: 'user-me', withOpen: true, withAll: false }),
      { wrapper: wrap(newClient()) }
    )
    await waitFor(() => expect(result.current.openActivities).toHaveLength(3))
    expect(mock.calls.filter((c) => !isOpenQuery(c))).toHaveLength(0)
    expect(result.current.isPending).toBe(false)
  })

  it('withOpen が無ければ取りに行かない', async () => {
    const mock = setup(() => ({ data: [], error: null }))
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.isPending).toBe(false))
    expect(mock.calls.filter(isOpenQuery)).toHaveLength(0)
    expect(result.current.openActivities).toEqual([])
  })

  it('10,000 件で打ち切り、openTruncated を立てる', async () => {
    const mock = setup((call) => {
      const range = opArgs(call, 'range') as [number, number]
      return { data: isOpenQuery(call) ? makeRows(1000, range[0]) : [], error: null }
    })
    const { result } = renderWithOpen(newClient())
    await waitFor(() => expect(result.current.openActivities).toHaveLength(CRM_OPEN_ACTIVITIES_MAX_ROWS))
    expect(mock.calls.filter(isOpenQuery)).toHaveLength(10)
    expect(result.current.openTruncated).toBe(true)
  })

  it('ページの境目で 1 件重なって、重複を除くと 9,999 件になっても、10,000 件読んだので openTruncated を立てる', async () => {
    setup((call) => {
      const range = opArgs(call, 'range') as [number, number]
      if (!isOpenQuery(call)) return { data: [], error: null }
      // 2 ページ目の先頭は 1 ページ目の最後と同じ行（取得中に先頭側へ 1 件増えた）
      const start = range[0] === 0 ? 0 : range[0] - 1
      return { data: makeRows(1000, start), error: null }
    })
    const { result } = renderWithOpen(newClient())
    await waitFor(() => expect(result.current.openActivities.length).toBeGreaterThan(9000))
    expect(result.current.openActivities).toHaveLength(CRM_OPEN_ACTIVITIES_MAX_ROWS - 1)
    expect(result.current.openTruncated).toBe(true)
  })

  it('上限で切れた一覧から 1 件を完了にしても（件数が 9,999 になっても）、openTruncated は true のまま。取り直したときだけ変わる', async () => {
    let refetched = false
    setup((call) => {
      if (hasOp(call, 'update')) return { data: act1({ id: 'act-0', status: '完了', is_closed: true, updated_at: '2030-01-01T00:00:00+09:00' }), error: null }
      if (isOpenQuery(call)) {
        const range = opArgs(call, 'range') as [number, number]
        return { data: refetched ? (range[0] === 0 ? makeRows(5, 0) : []) : makeRows(1000, range[0]), error: null }
      }
      return { data: [], error: null }
    })
    const qc = newClient()
    const { result } = renderWithOpen(qc)
    await waitFor(() => expect(result.current.openActivities).toHaveLength(CRM_OPEN_ACTIVITIES_MAX_ROWS))
    expect(result.current.openTruncated).toBe(true)

    await act(async () => { await result.current.updateActivity('act-0', { status: '完了' }) })
    await waitFor(() => expect(result.current.openActivities).toHaveLength(CRM_OPEN_ACTIVITIES_MAX_ROWS - 1))
    expect(result.current.openTruncated).toBe(true)

    // 一覧を取り直したときだけ、切れたかどうかも更新される
    refetched = true
    await act(async () => { await qc.refetchQueries({ queryKey: crmQueryKeys.openActivities(SPACE) }) })
    await waitFor(() => expect(result.current.openActivities).toHaveLength(5))
    expect(result.current.openTruncated).toBe(false)
  })

  it('全件の読み込みに入らない古い未完了の ToDo も、未完了の一覧には入る', async () => {
    setup((call) =>
      isOpenQuery(call) ? { data: [act1({ id: 'old-open' })], error: null } : { data: [act1({ id: 'new-1' })], error: null }
    )
    const { result } = renderWithOpen(newClient())
    await waitFor(() => expect(result.current.openActivities.map((a) => a.id)).toEqual(['old-open']))
    expect(result.current.activities.map((a) => a.id)).toEqual(['new-1'])
  })

  it('読み込みに失敗したら openLoadingError', async () => {
    setup((call) => (isOpenQuery(call) ? { data: null, error: new Error('boom') } : { data: [], error: null }))
    const { result } = renderWithOpen(newClient())
    await waitFor(() => expect(result.current.openLoadingError).toBe(true))
    expect(result.current.openPending).toBe(false)
  })

  it('作ると、全件にも未完了の一覧にも先頭付近で出る。失敗したら両方から消える', async () => {
    const d = deferred()
    setup((call) => {
      if (hasOp(call, 'insert')) return d.promise
      return { data: isOpenQuery(call) ? [act1({ id: 'open-1' })] : [act1({ id: 'open-1' })], error: null }
    })
    const { result } = renderWithOpen(newClient())
    await waitFor(() => expect(result.current.openActivities).toHaveLength(1))
    await waitFor(() => expect(result.current.activities).toHaveLength(1))

    let promise: Promise<CrmActivity> | undefined
    act(() => {
      promise = result.current.createTodo({ subject: '新しい', activity_date: '2026-12-01' })
      promise.catch(() => {})
    })
    await waitFor(() => expect(result.current.activities.map((a) => a.subject)).toEqual(['新しい', 'ToDo']))
    await waitFor(() => expect(result.current.openActivities.map((a) => a.subject)).toContain('新しい'))

    d.resolve({ data: null, error: new Error('rls') })
    await act(async () => { await expect(promise).rejects.toThrow('rls') })
    await waitFor(() => expect(result.current.openActivities.map((a) => a.id)).toEqual(['open-1']))
    expect(result.current.activities.map((a) => a.id)).toEqual(['open-1'])
  })

  it('最初の読み込み中に作って失敗したら、読み込み前に戻して取り直す（空の一覧を読み込み済みのまま残さない）', async () => {
    let listCalls = 0
    const second = deferred()
    setup((call) => {
      if (hasOp(call, 'insert')) return { data: null, error: new Error('rls') }
      if (isOpenQuery(call)) return { data: [], error: null }
      listCalls += 1
      // 1 回目の全件の取得は返事が来ない（作る前に止められる）。2 回目は待たせてから既存の 1 件を返す
      if (listCalls === 1) return new Promise(() => {})
      return second.promise
    })
    const { result } = render(newClient())
    await waitFor(() => expect(listCalls).toBe(1))
    expect(result.current.isPending).toBe(true)

    await act(async () => {
      await expect(result.current.createTodo({ subject: '新しい' })).rejects.toThrow('rls')
    })
    // 取り直しの間は読み込み中のまま（空の一覧を「活動なし」として出さない）
    await waitFor(() => expect(listCalls).toBe(2))
    expect(result.current.isPending).toBe(true)
    second.resolve({ data: [act1({ id: 'old' })], error: null })
    await waitFor(() => expect(result.current.activities.map((a) => a.id)).toEqual(['old']))
  })

  it('最初の読み込み中に 2 件作り、先の 1 件が失敗しても、あとで保存できた 1 件は取り直しで一覧に出る', async () => {
    let listCalls = 0
    let inserts = 0
    const insertB = deferred()
    const aFailRef: { current: ReturnType<typeof deferred> | null } = { current: null }
    let bSaved = false
    setup((call) => {
      if (hasOp(call, 'insert')) {
        inserts += 1
        if (inserts === 0) return aFailRef.current!.promise
        return insertB.promise
      }
      if (isOpenQuery(call)) return { data: [], error: null }
      listCalls += 1
      if (listCalls === 1) return new Promise(() => {})
      return { data: bSaved ? [act1({ id: 'b', subject: 'B' })] : [], error: null }
    })
    const { result } = render(newClient())
    await waitFor(() => expect(listCalls).toBe(1))

    const aFail = deferred()
    aFailRef.current = aFail
    inserts = -1 // 1 件目（A）の保存は aFail で待たせる
    let b: Promise<CrmActivity> | undefined
    let a: Promise<CrmActivity> | undefined
    act(() => {
      a = result.current.createTodo({ subject: 'A' })
      a.catch(() => {})
    })
    // A の保存が始まってから B を作る（読み込む前の一覧には、作った行を仮に入れない）
    await waitFor(() => expect(inserts).toBe(0))
    expect(result.current.activities).toEqual([])
    act(() => {
      b = result.current.createTodo({ subject: 'B' })
      b.catch(() => {})
    })
    await waitFor(() => expect(inserts).toBe(1))
    aFail.resolve({ data: null, error: new Error('rls') })
    await act(async () => { await expect(a).rejects.toThrow('rls') })
    // A の失敗の取り直しは、B の保存より先に終わる（B はまだ DB に無い）
    await waitFor(() => expect(result.current.isPending).toBe(false))
    bSaved = true
    insertB.resolve({ data: act1({ id: 'b', subject: 'B' }), error: null })
    await act(async () => { await b })
    await waitFor(() => expect(result.current.activities.map((a) => a.subject)).toContain('B'))
  })

  // A・B を続けて作り、A の失敗で始まった取り直しの途中で B を終わらせる。
  // insert の 1 件目（A）・2 件目（B）と、全件の取得の 2 回目（取り直し）を、それぞれ待たせる
  function setupTwoCreatesDuringFirstLoad() {
    const state = { listCalls: 0, inserts: 0, bSaved: false }
    const aInsert = deferred()
    const bInsert = deferred()
    const refetch = deferred()
    setup((call) => {
      if (hasOp(call, 'insert')) {
        state.inserts += 1
        return state.inserts === 1 ? aInsert.promise : bInsert.promise
      }
      if (isOpenQuery(call)) return { data: [], error: null }
      state.listCalls += 1
      if (state.listCalls === 1) return new Promise(() => {})
      if (state.listCalls === 2) return refetch.promise
      return { data: state.bSaved ? [act1({ id: 'b', subject: 'B' })] : [], error: null }
    })
    return { state, aInsert, bInsert, refetch }
  }

  async function startAThenB(result: { current: ReturnType<typeof useCrmActivities> }, state: { inserts: number }) {
    let a: Promise<CrmActivity> | undefined
    let b: Promise<CrmActivity> | undefined
    act(() => {
      a = result.current.createTodo({ subject: 'A' })
      a.catch(() => {})
    })
    await waitFor(() => expect(state.inserts).toBe(1))
    act(() => {
      b = result.current.createTodo({ subject: 'B' })
      b.catch(() => {})
    })
    await waitFor(() => expect(state.inserts).toBe(2))
    return { a: a!, b: b! }
  }

  it('A の失敗で始まった取り直しが B の保存前の一覧を読んでいても、B が保存できたら取り直して一覧に出す', async () => {
    const { state, aInsert, bInsert, refetch } = setupTwoCreatesDuringFirstLoad()
    const { result } = render(newClient())
    await waitFor(() => expect(state.listCalls).toBe(1))
    const { a, b } = await startAThenB(result, state)

    aInsert.resolve({ data: null, error: new Error('rls') })
    await act(async () => { await expect(a).rejects.toThrow('rls') })
    await waitFor(() => expect(state.listCalls).toBe(2))
    // 取り直しは B の保存前に一覧を読んだ。その返事が来る前に B が保存できる
    state.bSaved = true
    bInsert.resolve({ data: act1({ id: 'b', subject: 'B' }), error: null })
    await act(async () => { await b })
    refetch.resolve({ data: [], error: null })
    await waitFor(() => expect(result.current.activities.map((r) => r.subject)).toContain('B'))
  })

  it('未完了の一覧も、A の失敗で始まった取り直しが B の保存前を読んでいたら、B の保存後に取り直して B を出す', async () => {
    const state = { openCalls: 0, inserts: 0, bSaved: false }
    const aInsert = deferred()
    const bInsert = deferred()
    const openRefetch = deferred()
    setup((call) => {
      if (hasOp(call, 'insert')) {
        state.inserts += 1
        return state.inserts === 1 ? aInsert.promise : bInsert.promise
      }
      if (!isOpenQuery(call)) return { data: [], error: null }
      state.openCalls += 1
      if (state.openCalls === 1) return new Promise(() => {})
      if (state.openCalls === 2) return openRefetch.promise
      return { data: state.bSaved ? [act1({ id: 'b', subject: 'B' })] : [], error: null }
    })
    const { result } = renderWithOpen(newClient())
    await waitFor(() => expect(state.openCalls).toBe(1))
    await waitFor(() => expect(result.current.isPending).toBe(false))
    const { a, b } = await startAThenB(result, state)

    aInsert.resolve({ data: null, error: new Error('rls') })
    await act(async () => { await expect(a).rejects.toThrow('rls') })
    await waitFor(() => expect(state.openCalls).toBe(2))
    state.bSaved = true
    bInsert.resolve({ data: act1({ id: 'b', subject: 'B' }), error: null })
    await act(async () => { await b })
    openRefetch.resolve({ data: [], error: null })
    await waitFor(() => expect(result.current.openActivities.map((r) => r.subject)).toContain('B'))
  })

  it('作成の待ち中に全件が読めたら、作成が失敗してその後の取り直しが失敗しても、読めた一覧を消さない', async () => {
    const state = { listCalls: 0, inserted: false }
    const aInsert = deferred()
    setup((call) => {
      if (hasOp(call, 'insert')) {
        state.inserted = true
        return aInsert.promise
      }
      if (isOpenQuery(call)) return { data: [], error: null }
      state.listCalls += 1
      if (state.listCalls === 1) return new Promise(() => {})
      if (state.listCalls === 2) return { data: [act1({ id: 'x', subject: 'X' })], error: null }
      return { data: null, error: new Error('network') }
    })
    const qc = newClient()
    const { result } = render(qc)
    await waitFor(() => expect(state.listCalls).toBe(1))
    let a: Promise<CrmActivity> | undefined
    act(() => {
      a = result.current.createTodo({ subject: 'A' })
      a.catch(() => {})
    })
    await waitFor(() => expect(state.inserted).toBe(true))
    act(() => { void qc.invalidateQueries({ queryKey: crmQueryKeys.activities(SPACE), exact: true }) })
    await waitFor(() => expect(result.current.activities.map((r) => r.subject)).toContain('X'))
    aInsert.resolve({ data: null, error: new Error('rls') })
    await act(async () => { await expect(a!).rejects.toThrow('rls') })
    await waitFor(() => expect(state.listCalls).toBeGreaterThanOrEqual(3))
    await waitFor(() => expect(qc.getQueryState(crmQueryKeys.activities(SPACE))?.fetchStatus).toBe('idle'))
    expect(result.current.activities.map((r) => r.subject)).toEqual(['X'])
    expect(result.current.isLoadingError).toBe(false)
  })

  it('全件を読まない画面（ダッシュボード）で作っても、作った行だけの全件の一覧を作らない', async () => {
    setup((call) => {
      if (hasOp(call, 'insert')) return { data: act1({ id: 'a', subject: 'A' }), error: null }
      return { data: [], error: null }
    })
    const qc = newClient()
    const { result } = renderHook(
      () => useCrmActivities({ spaceId: SPACE, orgId: ORG, meId: 'user-me', withOpen: true, withAll: false }),
      { wrapper: wrap(qc) }
    )
    await waitFor(() => expect(result.current.openPending).toBe(false))
    await act(async () => { await result.current.createTodo({ subject: 'A' }) })
    expect(qc.getQueryData(crmQueryKeys.activities(SPACE))).toBeUndefined()
  })

  it('一覧に仮に出ている B の保存中に、保存前を読む取り直しが走っていたら、B の保存後に取り直して B を残す', async () => {
    const state = { openCalls: 0, listCalls: 0, bSaved: false }
    const bInsert = deferred()
    const openRefetch = deferred()
    const listRefetch = deferred()
    setup((call) => {
      if (hasOp(call, 'insert')) return bInsert.promise
      const saved = state.bSaved ? [act1({ id: 'b', subject: 'B' })] : []
      if (isOpenQuery(call)) {
        state.openCalls += 1
        return state.openCalls === 2 ? openRefetch.promise : { data: saved, error: null }
      }
      state.listCalls += 1
      return state.listCalls === 2 ? listRefetch.promise : { data: saved, error: null }
    })
    const qc = newClient()
    const { result } = renderWithOpen(qc)
    await waitFor(() => expect(result.current.isPending || result.current.openPending).toBe(false))
    let b: Promise<CrmActivity> | undefined
    act(() => {
      b = result.current.createTodo({ subject: 'B' })
      b.catch(() => {})
    })
    await waitFor(() => expect(result.current.openActivities.map((r) => r.subject)).toEqual(['B']))
    // B の保存前に、両方の一覧の取り直しが始まる（別の作成の失敗・画面へ戻ったときなど）
    act(() => {
      void qc.invalidateQueries({ queryKey: crmQueryKeys.openActivities(SPACE) })
      void qc.invalidateQueries({ queryKey: crmQueryKeys.activities(SPACE), exact: true })
    })
    await waitFor(() => expect(state.openCalls).toBe(2))
    await waitFor(() => expect(state.listCalls).toBe(2))
    state.bSaved = true
    bInsert.resolve({ data: act1({ id: 'b', subject: 'B' }), error: null })
    await act(async () => { await b })
    openRefetch.resolve({ data: [], error: null })
    listRefetch.resolve({ data: [], error: null })
    await waitFor(() => expect(state.openCalls).toBeGreaterThanOrEqual(3))
    await waitFor(() => expect(result.current.openActivities.map((r) => r.subject)).toEqual(['B']))
    await waitFor(() => expect(result.current.activities.map((r) => r.subject)).toEqual(['B']))
  })

  it('A の失敗で始まった取り直しの途中で B も失敗したら、読み込み中のまま（空の一覧を出さない）。取り直しが失敗したら読み込みの失敗', async () => {
    const { state, aInsert, bInsert, refetch } = setupTwoCreatesDuringFirstLoad()
    const { result } = render(newClient())
    await waitFor(() => expect(state.listCalls).toBe(1))
    const { a, b } = await startAThenB(result, state)

    aInsert.resolve({ data: null, error: new Error('rls') })
    await act(async () => { await expect(a).rejects.toThrow('rls') })
    await waitFor(() => expect(state.listCalls).toBe(2))
    bInsert.resolve({ data: null, error: new Error('rls') })
    await act(async () => { await expect(b).rejects.toThrow('rls') })
    expect(result.current.isPending).toBe(true)
    refetch.resolve({ data: null, error: new Error('network') })
    await waitFor(() => expect(result.current.isLoadingError).toBe(true))
  })

  it('完了にすると未完了の一覧から外れ、失敗したら戻る。完了から戻すと未完了の一覧へ入る', async () => {
    const d = deferred()
    setup((call) => {
      if (hasOp(call, 'update')) return d.promise
      return { data: [act1({ id: 'a' }), act1({ id: 'b' })], error: null }
    })
    const { result } = renderWithOpen(newClient())
    await waitFor(() => expect(result.current.openActivities).toHaveLength(2))
    await waitFor(() => expect(result.current.activities).toHaveLength(2))

    let promise: Promise<void> | undefined
    act(() => {
      promise = result.current.updateActivity('a', { status: '完了' })
      promise.catch(() => {})
    })
    await waitFor(() => expect(result.current.openActivities.map((x) => x.id)).toEqual(['b']))
    d.resolve({ data: null, error: new Error('boom') })
    await act(async () => { await expect(promise).rejects.toThrow('boom') })
    await waitFor(() => expect(result.current.openActivities.map((x) => x.id).sort()).toEqual(['a', 'b']))
  })

  it('完了済みの ToDo を未完了へ戻すと、未完了の一覧へ入る（期日の並びの位置へ）', async () => {
    setup((call) => {
      if (hasOp(call, 'update')) return new Promise(() => {})
      if (isOpenQuery(call)) return { data: [act1({ id: 'later', activity_date: '2026-12-20' })], error: null }
      return {
        data: [act1({ id: 'later', activity_date: '2026-12-20' }), act1({ id: 'done', status: '完了', is_closed: true, completed_at: '2026-12-01T00:00:00+09:00', activity_date: '2026-12-05' })],
        error: null,
      }
    })
    const { result } = renderWithOpen(newClient())
    await waitFor(() => expect(result.current.openActivities).toHaveLength(1))
    await waitFor(() => expect(result.current.activities).toHaveLength(2))
    act(() => { void result.current.updateActivity('done', { status: '未着手' }).catch(() => {}) })
    await waitFor(() => expect(result.current.openActivities.map((x) => x.id)).toEqual(['done', 'later']))
  })

  it('全件に入っていない古い未完了の ToDo も、直せて消せる', async () => {
    const mock = setup((call) => {
      if (hasOp(call, 'update')) return { data: act1({ id: 'old-open', status: '進行中', updated_at: '2030-01-01T00:00:00+09:00' }), error: null }
      if (hasOp(call, 'delete')) return { data: null, error: null }
      return { data: isOpenQuery(call) ? [act1({ id: 'old-open' })] : [], error: null }
    })
    const { result } = renderWithOpen(newClient())
    await waitFor(() => expect(result.current.openActivities).toHaveLength(1))
    await act(async () => { await result.current.updateActivity('old-open', { status: '進行中' }) })
    expect(mock.calls.some((c) => hasOp(c, 'update'))).toBe(true)
    await waitFor(() => expect(result.current.openActivities[0]).toMatchObject({ id: 'old-open', status: '進行中' }))
    await act(async () => { await result.current.deleteActivity('old-open') })
    await waitFor(() => expect(result.current.openActivities).toEqual([]))
  })

  it('消すと未完了の一覧からも消え、失敗したら戻る', async () => {
    const d = deferred()
    setup((call) => {
      if (hasOp(call, 'delete')) return d.promise
      return { data: [act1({ id: 'a' }), act1({ id: 'b' })], error: null }
    })
    const { result } = renderWithOpen(newClient())
    await waitFor(() => expect(result.current.openActivities).toHaveLength(2))
    await waitFor(() => expect(result.current.activities).toHaveLength(2))
    let promise: Promise<void> | undefined
    act(() => {
      promise = result.current.deleteActivity('a')
      promise.catch(() => {})
    })
    await waitFor(() => expect(result.current.openActivities.map((x) => x.id)).toEqual(['b']))
    d.resolve({ data: null, error: new Error('boom') })
    await act(async () => { await expect(promise).rejects.toThrow('boom') })
    await waitFor(() => expect(result.current.openActivities.map((x) => x.id).sort()).toEqual(['a', 'b']))
  })

  it('未完了の一覧を読んでいない（withOpen が無い）ときの書き込みは、未完了の一覧を作らない', async () => {
    setup((call) => (hasOp(call, 'insert') ? { data: act1({ id: 'x' }), error: null } : { data: [], error: null }))
    const qc = newClient()
    const { result } = render(qc)
    await waitFor(() => expect(result.current.isPending).toBe(false))
    await act(async () => { await result.current.createTodo({ subject: '作る' }) })
    expect(qc.getQueryData(crmQueryKeys.openActivities(SPACE))).toBeUndefined()
  })
})

describe('useCrmActivities — まとめて変更から呼ぶとき（requireRow）', () => {
  it('手元の一覧に無い行は、何も書かずに終わらせず、失敗にする（まとめて変更で成功と数えないように）', async () => {
    const mock = setup(() => ({ data: [], error: null }))
    const qc = newClient()
    const { result } = render(qc)
    await waitFor(() => expect(mock.calls.length).toBeGreaterThan(0))
    await expect(result.current.updateActivity('missing', { owner_id: 'u2' }, { requireRow: true })).rejects.toThrow('一覧に無い行は変えられません')
    expect(mock.calls.some((c) => hasOp(c, 'update'))).toBe(false)
  })
})

describe('useCrmActivities — 同じ行への保存の順番', () => {
  it('前の保存の返事を待ってから、まとめて変更を送る（並べて送ると、DB で後から確定した前の保存の値が残る）', async () => {
    const first = deferred()
    let updates = 0
    setup((call) => {
      if (hasOp(call, 'update')) {
        updates += 1
        return updates === 1 ? first.promise : { data: act1({ id: 'a', owner_id: 'C' }), error: null }
      }
      return { data: [act1({ id: 'a', owner_id: 'A' })], error: null }
    })
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.activities.map((r) => r.id)).toContain('a'))

    act(() => {
      result.current.updateActivity('a', { owner_id: 'B' }).catch(() => {})
    })
    await waitFor(() => expect(updates).toBe(1))
    let bulk: Promise<void> | undefined
    act(() => {
      bulk = result.current.updateActivity('a', { owner_id: 'C' }, { shouldSend: () => true })
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(updates).toBe(1)
    first.resolve({ data: act1({ id: 'a', owner_id: 'B' }), error: null })
    await act(async () => {
      await bulk
    })
    expect(updates).toBe(2)
    await waitFor(() => expect(result.current.activities.find((r) => r.id === 'a')?.owner_id).toBe('C'))
  })
})

describe('useCrmActivities — 同じ行の保存が続けて失敗したとき', () => {
  it('2 つとも失敗したら、最初の値に戻す（1 回の保存を二重に覚えない）', async () => {
    const first = deferred()
    let updates = 0
    setup((call) => {
      if (hasOp(call, 'update')) {
        updates += 1
        return updates === 1 ? first.promise : { data: null, error: new Error('boom2') }
      }
      return { data: [act1({ id: 'a', owner_id: 'A' })], error: null }
    })
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.activities.map((r) => r.id)).toContain('a'))

    let p1: Promise<void> | undefined
    let p2: Promise<void> | undefined
    act(() => {
      p1 = result.current.updateActivity('a', { owner_id: 'B' })
      p1.catch(() => {})
    })
    await waitFor(() => expect(updates).toBe(1))
    act(() => {
      p2 = result.current.updateActivity('a', { owner_id: 'C' })
      p2.catch(() => {})
    })
    await waitFor(() => expect(result.current.activities.find((r) => r.id === 'a')?.owner_id).toBe('C'))
    first.resolve({ data: null, error: new Error('boom1') })
    await act(async () => {
      await expect(p1).rejects.toThrow('boom1')
      await expect(p2).rejects.toThrow('boom2')
    })
    await waitFor(() => expect(result.current.activities.find((r) => r.id === 'a')?.owner_id).toBe('A'))
  })
})
