import React from 'react'
import { describe, it, expect, vi } from 'vitest'
import { renderHook, act, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { makeSupabaseMock, type MockResult } from './crmSupabaseMock'
import { crmQueryKeys } from '@/lib/crm/queryKeys'
import type { PicklistKind } from '@/lib/crm/picklistSettings'

const mocks = vi.hoisted(() => ({ client: null as unknown }))

vi.mock('@/lib/supabase/client', () => ({
  createClient: () => mocks.client,
}))

import { useCrmPicklistSettings } from '@/lib/hooks/useCrmPicklistSettings'

const SPACE = 'space-1'

type Row = Record<string, unknown> & { id: string; api_name: string; label: string; sort_order: number; is_default: boolean }

const stage = (id: string, order: number, over: Partial<Row> = {}): Row => ({
  id,
  space_id: SPACE,
  api_name: id,
  label: id,
  sort_order: order,
  is_active: true,
  is_closed: false,
  is_won: false,
  is_post_win: false,
  is_default: false,
  default_probability: 50,
  forecast_category: 'Pipeline',
  updated_at: 't0',
  ...over,
})

/** 設定画面だけが読み書く一覧のキー */
const KEYS: Record<PicklistKind, (s: string) => readonly unknown[]> = {
  stage: (s) => crmQueryKeys.picklistSettings('stage', s),
  lead_status: (s) => crmQueryKeys.picklistSettings('lead_status', s),
  task_status: (s) => crmQueryKeys.picklistSettings('task_status', s),
}

/** ほかの画面（商談・リード・ToDo）が読む一覧のキー。設定画面は書き換えず、保存が通ったら取り直すだけ */
const SHARED_KEYS: Record<PicklistKind, (s: string) => readonly unknown[]> = {
  stage: crmQueryKeys.opportunityStages,
  lead_status: crmQueryKeys.leadStatuses,
  task_status: crmQueryKeys.taskStatuses,
}

function setup(kind: PicklistKind, rows: Row[], extra: (qc: QueryClient) => void = () => {}, enabled = false, seed = true) {
  // db: 「DB の今の中身」（一覧の取得・並べ替えの前の並びの読み取りは、ここから返す）
  // failList: 一覧の取得（select('*')）だけを失敗させる。並びの読み取り（select('id')）は通す
  const db = { rows, failList: false, listGate: null as Promise<void> | null }
  const mock = makeSupabaseMock(async (call) => {
    const isList = call.ops.some((o) => o.op === 'select' && o.args[0] === '*')
    if (isList && db.listGate) await db.listGate
    return db.failList && isList
      ? { data: null, error: { message: 'down' } }
      : ({ data: [...db.rows].sort((x, y) => x.sort_order - y.sort_order || (x.api_name < y.api_name ? -1 : x.api_name > y.api_name ? 1 : 0)), error: null })
  })
  mocks.client = mock.client
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  if (seed) {
    qc.setQueryData(KEYS[kind](SPACE), rows)
    // ほかの画面が読むキャッシュ（設定画面が書き換えないことを確かめる。中身は別の配列）
    qc.setQueryData(SHARED_KEYS[kind](SPACE), rows.map((r) => ({ ...r })))
  }
  extra(qc)
  const wrapper = ({ children }: { children: React.ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  const { result, rerender } = renderHook(({ k }: { k: PicklistKind }) => useCrmPicklistSettings({ spaceId: SPACE, kind: k, enabled }), {
    wrapper,
    initialProps: { k: kind },
  })
  const cached = () => qc.getQueryData<Row[]>(KEYS[kind](SPACE)) ?? []
  const shared = () => qc.getQueryData<Row[]>(SHARED_KEYS[kind](SPACE)) ?? []
  const sharedAtStart = rows.map((r) => ({ ...r }))
  const order = () => [...cached()].sort((a, b) => a.sort_order - b.sort_order).map((r) => r.id)
  return { mock, qc, result, rerender, cached, shared, sharedAtStart, order, db }
}

/** 非同期の続きが進むまで、マイクロタスクを何回か回す */
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

/**
 * 「DB」を真似る RPC の受け口。足す・消す・並べ替えを db.rows に反映する。
 * 並べ替えは、渡された p_prev_ids が DB の今の並びと違えば 40001 を返す（本物と同じ）。
 * hold した RPC は、release するまで返事を返さない。
 */
function installFakeDb(mock: ReturnType<typeof setup>['mock'], db: { rows: Row[] }) {
  const gates = new Map<string, { promise: Promise<void>; open: () => void }>()
  const sorted = () => [...db.rows].sort((x, y) => x.sort_order - y.sort_order || (x.api_name < y.api_name ? -1 : x.api_name > y.api_name ? 1 : 0))
  const renumber = (rows: Row[]) => rows.map((r, i) => ({ ...r, sort_order: i + 1 }))
  mock.setRpc(async (name, rawArgs) => {
    const gate = gates.get(name)
    if (gate) await gate.promise
    const args = rawArgs as Record<string, unknown>
    if (name === 'rpc_crm_stage_create') {
      // 本物と同じ: 追加した行の順位は、今の最大値 + 1
      const row = stage('d', Math.max(0, ...db.rows.map((r) => r.sort_order)) + 1)
      db.rows = [...db.rows, row]
      return { data: row, error: null }
    }
    if (name === 'rpc_crm_stage_update') {
      const target = db.rows.find((r) => r.id === args.p_id) as Row
      // 渡された（null でない）列だけ書き換える（DB の更新と同じ）
      const changed = Object.fromEntries(
        Object.entries(args)
          .filter(([key, value]) => key !== 'p_id' && value !== null && value !== undefined)
          .map(([key, value]) => [key.slice(2), value])
      )
      const updated = { ...target, ...changed }
      db.rows = db.rows.map((r) => (r.id === updated.id ? updated : r))
      return { data: updated, error: null }
    }
    if (name === 'rpc_crm_stage_delete') {
      db.rows = renumber(sorted().filter((r) => r.id !== args.p_id))
      return { data: null, error: null }
    }
    if (name === 'rpc_crm_stage_reorder') {
      const current = sorted().map((r) => r.id)
      if (JSON.stringify(args.p_prev_ids) !== JSON.stringify(current)) {
        return { data: null, error: { code: '40001', message: 'picklist: ほかの操作で並びが変わっています' } }
      }
      db.rows = renumber((args.p_ids as string[]).map((id) => db.rows.find((r) => r.id === id) as Row))
      return { data: [], error: null }
    }
    return { data: null, error: null }
  })
  return {
    hold(name: string) {
      let open!: () => void
      const promise = new Promise<void>((resolve) => (open = resolve))
      gates.set(name, { promise, open })
    },
    release(name: string) {
      gates.get(name)?.open()
      gates.delete(name)
    },
  }
}

const stages = () => [stage('a', 1, { is_default: true }), stage('b', 2), stage('c', 3)]

describe('useCrmPicklistSettings.moveRow', () => {
  it('並べ替えの RPC を 1 回だけ、全部の id を新しい順で渡して呼ぶ', async () => {
    const { mock, result, order } = setup('stage', stages())
    await act(async () => {
      await result.current.moveRow('b', 'up', 'a')
    })
    expect(mock.rpcCalls).toEqual([{ name: 'rpc_crm_stage_reorder', args: { p_space: SPACE, p_ids: ['b', 'a', 'c'], p_prev_ids: ['a', 'b', 'c'] } }])
    expect(order()).toEqual(['b', 'a', 'c'])
  })

  it('リード状況・ToDo の状況はそれぞれの RPC を呼ぶ', async () => {
    const lead = setup('lead_status', stages())
    await act(async () => {
      await lead.result.current.moveRow('b', 'down', 'c')
    })
    expect(lead.mock.rpcCalls[0]).toEqual({ name: 'rpc_crm_lead_status_reorder', args: { p_space: SPACE, p_ids: ['a', 'c', 'b'], p_prev_ids: ['a', 'b', 'c'] } })
    const task = setup('task_status', stages())
    await act(async () => {
      await task.result.current.moveRow('a', 'down', 'b')
    })
    expect(task.mock.rpcCalls[0]).toEqual({ name: 'rpc_crm_task_status_reorder', args: { p_space: SPACE, p_ids: ['b', 'a', 'c'], p_prev_ids: ['a', 'b', 'c'] } })
  })

  it('先に画面へ反映し、失敗したら例外を投げて、保存が終わったとき一覧を取り直す（前の並びへは戻さない）', async () => {
    const { mock, qc, result, order } = setup('stage', stages())
    const invalidate = vi.spyOn(qc, 'invalidateQueries')
    let settle!: (r: MockResult) => void
    mock.setRpc(() => new Promise<MockResult>((resolve) => (settle = resolve)))
    let promise!: Promise<void>
    await act(async () => {
      promise = result.current.moveRow('c', 'up', 'b')
      await flush()
    })
    expect(order()).toEqual(['a', 'c', 'b'])
    const caught = promise.catch((e) => e)
    await act(async () => {
      settle({ data: null, error: { code: '42501', message: 'denied' } })
      await caught
    })
    expect(await caught).toMatchObject({ code: '42501' })
    expect(invalidate).toHaveBeenCalledWith({ queryKey: KEYS.stage(SPACE) })
  })
  it('今の並びが読んだ並びと違えば（40001）、例外を投げて、一覧を取り直す', async () => {
    const { mock, qc, result } = setup('stage', stages())
    const invalidate = vi.spyOn(qc, 'invalidateQueries')
    mock.setRpc(() => ({ data: null, error: { code: '40001', message: 'picklist: ほかの操作で並びが変わっています。読み込み直してからもう一度並べ替えてください' } }))
    let caught: unknown
    await act(async () => {
      await result.current.moveRow('c', 'up', 'b').catch((e) => (caught = e))
    })
    expect(caught).toMatchObject({ code: '40001' })
    expect(invalidate).toHaveBeenCalledWith({ queryKey: KEYS.stage(SPACE) })
  })

  it('続けて 2 回並べ替えると、画面はどちらもすぐ動き、2 回目は 1 回目が済んだあとの DB の並びを「読んだ並び」として渡す（1 つずつ送る）', async () => {
    const { mock, db, result, order } = setup('stage', stages())
    const fake = installFakeDb(mock, db)
    fake.hold('rpc_crm_stage_reorder')
    let first!: Promise<void>
    let second!: Promise<void>
    await act(async () => {
      first = result.current.moveRow('c', 'up', 'b')
      second = result.current.moveRow('c', 'up', 'a')
      await flush()
    })
    // 画面は 2 回ともすぐ動く。送るのは 1 つずつ
    expect(order()).toEqual(['c', 'a', 'b'])
    expect(mock.rpcCalls).toHaveLength(1)
    expect(mock.rpcCalls[0].args).toEqual({ p_space: SPACE, p_ids: ['a', 'c', 'b'], p_prev_ids: ['a', 'b', 'c'] })
    await act(async () => {
      fake.release('rpc_crm_stage_reorder')
      await first
      await flush()
    })
    expect(mock.rpcCalls).toHaveLength(2)
    expect(mock.rpcCalls[1].args).toEqual({ p_space: SPACE, p_ids: ['c', 'a', 'b'], p_prev_ids: ['a', 'c', 'b'] })
    await act(async () => {
      await second
    })
    expect(db.rows.sort((x, y) => x.sort_order - y.sort_order).map((r) => r.id)).toEqual(['c', 'a', 'b'])
  })

  it('足す通信の返事を待っている間に「並べ替え → 消す」と押しても、並べ替えは消す前の DB の並び（足した行・消す行を含む）で送る（40001 にならない）', async () => {
    const { mock, db, result, order } = setup('stage', stages())
    const fake = installFakeDb(mock, db)
    fake.hold('rpc_crm_stage_create')
    let create!: Promise<unknown>
    let move!: Promise<void>
    let del!: Promise<void>
    await act(async () => {
      create = result.current.createRow({ apiName: 'd', label: 'd' })
      move = result.current.moveRow('c', 'up', 'b')
      del = result.current.deleteRow('b')
      await flush()
    })
    // 画面は、並べ替えも消すもすぐ反映する（まだ何も DB に届いていない）
    expect(mock.rpcCalls.map((c) => c.name)).toEqual(['rpc_crm_stage_create'])
    expect(order()).toEqual(['a', 'c'])
    await act(async () => {
      fake.release('rpc_crm_stage_create')
      await create
      await move
      await del
    })
    expect(mock.rpcCalls.map((c) => c.name)).toEqual(['rpc_crm_stage_create', 'rpc_crm_stage_reorder', 'rpc_crm_stage_delete'])
    expect(mock.rpcCalls[1].args).toEqual({ p_space: SPACE, p_ids: ['a', 'c', 'b', 'd'], p_prev_ids: ['a', 'b', 'c', 'd'] })
    expect(db.rows.sort((x, y) => x.sort_order - y.sort_order).map((r) => r.id)).toEqual(['a', 'c', 'd'])
  })

  it('並べ替えが失敗しても（別の人が先に並べ替えていた）、次の並べ替えは失敗した並びではなく、DB の今の並びで送る', async () => {
    const { mock, db, result } = setup('stage', stages())
    const fake = installFakeDb(mock, db)
    fake.hold('rpc_crm_stage_reorder')
    let first!: Promise<void>
    let second!: Promise<void>
    let caught: unknown
    await act(async () => {
      first = result.current.moveRow('c', 'up', 'b').catch((e) => {
        caught = e
      })
      second = result.current.moveRow('a', 'down', 'c')
      await flush()
    })
    // 通信の途中で、別の人が a と b を入れ替えた（DB は b, a, c になる）
    db.rows = [stage('b', 1), stage('a', 2, { is_default: true }), stage('c', 3)]
    await act(async () => {
      fake.release('rpc_crm_stage_reorder')
      await first
      await flush()
    })
    expect(caught).toMatchObject({ code: '40001' })
    // 2 回目は DB の今の並び（b, a, c）を読み、画面で見えていた相手（c）と入れ替える
    expect(mock.rpcCalls).toHaveLength(2)
    expect(mock.rpcCalls[1].args).toEqual({ p_space: SPACE, p_ids: ['b', 'c', 'a'], p_prev_ids: ['b', 'a', 'c'] })
    await act(async () => {
      await second
    })
    expect(db.rows.sort((x, y) => x.sort_order - y.sort_order).map((r) => r.id)).toEqual(['b', 'c', 'a'])
  })

  it('画面で見えていた相手が、DB では隣にいなければ、別の行と入れ替えず RPC を送らない（競合として扱う）', async () => {
    // 画面は A,B,C,D。「B を下へ」を押した時点の相手は C。ところが DB は A,C,B,D になっていた
    const rows = [stage('a', 1), stage('b', 2), stage('c', 3), stage('d', 4)]
    const { mock, db, result } = setup('stage', rows)
    installFakeDb(mock, db)
    db.rows = [stage('a', 1), stage('c', 2), stage('b', 3), stage('d', 4)]
    let caught: unknown
    await act(async () => {
      await result.current.moveRow('b', 'down', 'c').catch((e) => {
        caught = e
      })
    })
    expect(mock.rpcCalls).toHaveLength(0)
    expect(caught).toMatchObject({ code: '40001' })
    expect((caught as Error).message).toContain('ほかの人が並びを変えました')
  })

  it('画面で見えていた相手が、DB でも隣にいれば、その相手と入れ替えて送る（前の並びは読み直した順）', async () => {
    const rows = [stage('a', 1), stage('b', 2), stage('c', 3), stage('d', 4)]
    const { mock, db, result } = setup('stage', rows)
    installFakeDb(mock, db)
    // DB では a が末尾へ動いたが、b と c は隣のまま
    db.rows = [stage('b', 1), stage('c', 2), stage('d', 3), stage('a', 4)]
    await act(async () => {
      await result.current.moveRow('b', 'down', 'c')
    })
    expect(mock.rpcCalls).toEqual([{ name: 'rpc_crm_stage_reorder', args: { p_space: SPACE, p_ids: ['c', 'b', 'd', 'a'], p_prev_ids: ['b', 'c', 'd', 'a'] } }])
  })

  it('画面が描いた並びの相手だけを使う: 描き直す前にキャッシュだけ A,B,D,C に変わっても、「B を下へ」で D と入れ替えない（競合にする）', async () => {
    const rows = [stage('a', 1), stage('b', 2), stage('c', 3), stage('d', 4)]
    const { mock, db, result, qc } = setup('stage', rows)
    installFakeDb(mock, db)
    // 画面は A,B,C,D のまま。裏の取得で、キャッシュと DB だけ A,B,D,C になった
    db.rows = [stage('a', 1), stage('b', 2), stage('d', 3), stage('c', 4)]
    qc.setQueryData(KEYS.stage(SPACE), db.rows)
    let caught: unknown
    await act(async () => {
      // 画面が描いた並びでの B の下は C
      await result.current.moveRow('b', 'down', 'c').catch((e) => {
        caught = e
      })
    })
    expect(mock.rpcCalls).toHaveLength(0)
    expect(caught).toMatchObject({ code: '40001' })
  })

  it('同じ順位の行は、取得した順（DB の order by sort_order, api_name）のまま見せる', async () => {
    // 大文字は小文字より前（コードポイント順）。localeCompare なら a が先になる
    const tied = [stage('B', 1), stage('a', 1), stage('c', 2)]
    const { result, qc } = setup('stage', tied, () => {}, true)
    await waitFor(() => expect(qc.isFetching()).toBe(0))
    expect(result.current.rows.map((r) => r.id)).toEqual(['B', 'a', 'c'])
  })

  it('競合のあと「最新の並びを表示しました」と言えるのは、一覧の取り直しが成功してから（そのとき画面は DB の並び）', async () => {
    const rows = [stage('a', 1), stage('b', 2), stage('c', 3), stage('d', 4)]
    const { mock, db, result, order, qc } = setup('stage', rows, () => {}, true)
    installFakeDb(mock, db)
    await waitFor(() => expect(qc.isFetching()).toBe(0))
    db.rows = [stage('a', 1), stage('c', 2), stage('d', 3), stage('b', 4)]
    let seenAtThrow: string[] = []
    let caught: unknown
    await act(async () => {
      await result.current.moveRow('b', 'down', 'c').catch((e) => {
        caught = e
        seenAtThrow = order()
      })
    })
    expect(caught).toMatchObject({ code: '40001' })
    expect(seenAtThrow).toEqual(['a', 'c', 'd', 'b'])
  })

  it('競合のあと、一覧の取り直しが失敗したら、「最新の並びを表示しました」とは言わず、一覧を隠してやり直せる', async () => {
    const rows = [stage('a', 1), stage('b', 2), stage('c', 3), stage('d', 4)]
    const { mock, db, result, order, qc } = setup('stage', rows, () => {}, true)
    installFakeDb(mock, db)
    await waitFor(() => expect(qc.isFetching()).toBe(0))
    db.rows = [stage('a', 1), stage('c', 2), stage('d', 3), stage('b', 4)]
    db.failList = true
    let caught: unknown
    await act(async () => {
      await result.current.moveRow('b', 'down', 'c').catch((e) => {
        caught = e
      })
    })
    expect(caught).toBeDefined()
    expect((caught as { code?: string }).code).not.toBe('40001')
    await waitFor(() => expect(result.current.isRefetchError).toBe(true))
    db.failList = false
    await act(async () => {
      result.current.refetch()
    })
    await waitFor(() => expect(result.current.isRefetchError).toBe(false))
    expect(order()).toEqual(['a', 'c', 'd', 'b'])
  })

  it('並べ替えが失敗したあと、キューが終わった自動の取り直しも失敗したら、一覧を隠し、再試行で DB の並びに戻る', async () => {
    const rows = [stage('a', 1), stage('b', 2), stage('c', 3), stage('d', 4)]
    const { mock, db, result, order, qc } = setup('stage', rows, () => {}, true)
    const fake = installFakeDb(mock, db)
    await waitFor(() => expect(qc.isFetching()).toBe(0))
    fake.hold('rpc_crm_stage_reorder')
    let move!: Promise<void>
    await act(async () => {
      move = result.current.moveRow('b', 'down', 'c').catch(() => {})
      await flush()
    })
    // 通信の途中で、別の人が並びを変え（RPC は 40001 になる）、通信も落ちた
    db.rows = [stage('a', 1), stage('d', 2), stage('b', 3), stage('c', 4)]
    db.failList = true
    await act(async () => {
      fake.release('rpc_crm_stage_reorder')
      await move
    })
    await waitFor(() => expect(result.current.isRefetchError).toBe(true))
    // 再試行: 通信が戻れば、DB の並びに戻る
    db.failList = false
    await act(async () => {
      result.current.refetch()
    })
    await waitFor(() => expect(result.current.isRefetchError).toBe(false))
    expect(order()).toEqual(['a', 'd', 'b', 'c'])
  })

  it('同じ順位の行でも楽観更新で画面が動き、続けて押しても競合にならない（A(1), B(1), C(2) →「B を上へ」→「C を上へ」）', async () => {
    const rows = [stage('a', 1), stage('b', 1), stage('c', 2)]
    const { mock, db, result, order, cached } = setup('stage', rows)
    const fake = installFakeDb(mock, db)
    fake.hold('rpc_crm_stage_reorder')
    let first!: Promise<void>
    let second!: Promise<void>
    await act(async () => {
      first = result.current.moveRow('b', 'up', 'a')
      await flush()
    })
    // 1 つ目の保存を待つ間も、画面は B, A, C に動き、順位は 1 から振り直される
    expect(order()).toEqual(['b', 'a', 'c'])
    expect(cached().map((r) => [r.id, r.sort_order])).toEqual([['a', 2], ['b', 1], ['c', 3]])
    await act(async () => {
      // 画面は B, A, C。C の上は A
      second = result.current.moveRow('c', 'up', 'a')
      await flush()
    })
    expect(order()).toEqual(['b', 'c', 'a'])
    await act(async () => {
      fake.release('rpc_crm_stage_reorder')
      await first
      await second
    })
    expect(mock.rpcCalls.map((c) => c.args)).toEqual([
      { p_space: SPACE, p_ids: ['b', 'a', 'c'], p_prev_ids: ['a', 'b', 'c'] },
      { p_space: SPACE, p_ids: ['b', 'c', 'a'], p_prev_ids: ['b', 'a', 'c'] },
    ])
  })

  it('既存の画面（商談のフェーズの一覧）が入れたキャッシュからの最初の操作でも、同じ順位の行を競合にしない', async () => {
    const { fetchPicklistRows } = await import('@/lib/crm/picklistFetch')
    const tied = [stage('a', 1), stage('b', 1), stage('c', 2)]
    const { mock, db, result, qc } = setup('stage', tied)
    installFakeDb(mock, db)
    // 既存の画面と同じ取得（order by sort_order, api_name）で入ったキャッシュ
    qc.setQueryData(KEYS.stage(SPACE), await fetchPicklistRows(mock.client as never, 'stage', SPACE))
    await act(async () => {
      await result.current.moveRow('b', 'up', 'a')
    })
    expect(mock.rpcCalls).toEqual([{ name: 'rpc_crm_stage_reorder', args: { p_space: SPACE, p_ids: ['b', 'a', 'c'], p_prev_ids: ['a', 'b', 'c'] } }])
    expect(mock.calls.some((c) => c.ops.filter((o) => o.op === 'order').map((o) => o.args[0]).join() === 'sort_order,api_name')).toBe(true)
  })

  it('競合のあと、後ろに保存が残っているときは「最新の並びを表示しました」と言わない', async () => {
    const rows = [stage('a', 1), stage('b', 2), stage('c', 3), stage('d', 4)]
    const { mock, db, result, qc } = setup('stage', rows, () => {}, true)
    const fake = installFakeDb(mock, db)
    await waitFor(() => expect(qc.isFetching()).toBe(0))
    db.rows = [stage('a', 1), stage('c', 2), stage('d', 3), stage('b', 4)]
    fake.hold('rpc_crm_stage_update')
    let conflicted: unknown
    let move!: Promise<void>
    let later!: Promise<void>
    await act(async () => {
      move = result.current.moveRow('b', 'down', 'c').catch((e) => {
        conflicted = e
      })
      later = result.current.updateRow('a', { label: 'x' })
      await flush()
    })
    await act(async () => {
      await move
    })
    expect(conflicted).toMatchObject({ code: '40001' })
    expect((conflicted as Error).message).not.toContain('最新の並びを表示しました')
    await act(async () => {
      fake.release('rpc_crm_stage_update')
      await later
    })
  })

  it('競合のあとの取り直しの最中に次の保存が入ったら、取り直しは取り消され、「最新の並びを表示しました」と言わない。次の保存の画面も上書きしない', async () => {
    const rows = [stage('a', 1), stage('b', 2), stage('c', 3), stage('d', 4)]
    const { mock, db, result, qc, cached } = setup('stage', rows, () => {}, true)
    installFakeDb(mock, db)
    await waitFor(() => expect(qc.isFetching()).toBe(0))
    db.rows = [stage('a', 1), stage('c', 2), stage('d', 3), stage('b', 4)]
    // 一覧の取り直しを、開けるまで止める
    let openList!: () => void
    db.listGate = new Promise<void>((resolve) => (openList = resolve))
    let conflicted: unknown
    let move!: Promise<void>
    await act(async () => {
      move = result.current.moveRow('b', 'down', 'c').catch((e) => {
        conflicted = e
      })
      await flush()
    })
    // 取り直しの最中（止まっている）に、次の保存（ラベルの変更）が入る
    let later!: Promise<void>
    await act(async () => {
      later = result.current.updateRow('a', { label: '次の保存' })
      await move
    })
    expect(conflicted).toMatchObject({ code: '40001' })
    expect((conflicted as Error).message).not.toContain('最新の並びを表示しました')
    // 取り直しの結果が遅れて着いても、次の保存の楽観更新（ラベル）を古い値で上書きしない
    expect(cached().find((r) => r.id === 'a')?.label).toBe('次の保存')
    await act(async () => {
      openList()
      await later
    })
  })

  it('追加の応答を待つ間に並べ替えても、追加した行は画面の並びの末尾に入る（A,B,C がすべて順位 1 → D を追加 → B を上へ）', async () => {
    const rows = [stage('a', 1), stage('b', 1), stage('c', 1)]
    const { mock, db, result, order, cached } = setup('stage', rows)
    const fake = installFakeDb(mock, db)
    fake.hold('rpc_crm_stage_create')
    let create!: Promise<unknown>
    let move!: Promise<void>
    await act(async () => {
      create = result.current.createRow({ apiName: 'd', label: 'd' })
      move = result.current.moveRow('b', 'up', 'a')
      await flush()
    })
    expect(order()).toEqual(['b', 'a', 'c'])
    await act(async () => {
      fake.release('rpc_crm_stage_create')
      await create
      await move
    })
    // DB は B, A, C, D。画面も同じで、追加した行の順位は画面の最大値 + 1
    expect(cached().map((r) => [r.id, r.sort_order]).sort((x, y) => (x[1] as number) - (y[1] as number))).toEqual([['b', 1], ['a', 2], ['c', 3], ['d', 4]])
    // 画面の並びのまま「C を下へ」（相手は D）が競合にならない
    let caught: unknown
    await act(async () => {
      await result.current.moveRow('c', 'down', 'd').catch((e) => {
        caught = e
      })
    })
    expect(caught).toBeUndefined()
    expect(mock.rpcCalls.at(-1)?.args).toEqual({ p_space: SPACE, p_ids: ['b', 'a', 'd', 'c'], p_prev_ids: ['b', 'a', 'c', 'd'] })
  })

  it('ほかの画面の共有キャッシュ（古い並びが残っていても）は読まない。最初の操作は、設定画面が DB から読んだ順で行われる', async () => {
    // 共有キャッシュ（IndexedDB から戻る古い並び）に B,A,C が入っている。DB は A,B,C
    const rows = [stage('a', 1), stage('b', 2), stage('c', 3)]
    const { mock, db, result } = setup(
      'stage',
      rows,
      (client) => {
        client.setQueryData(crmQueryKeys.opportunityStages(SPACE), [stage('b', 1), stage('a', 2), stage('c', 3)])
      },
      true,
      false
    )
    installFakeDb(mock, db)
    await waitFor(() => expect(result.current.rows.map((r) => r.id)).toEqual(['a', 'b', 'c']))
    await act(async () => {
      await result.current.moveRow('b', 'down', 'c')
    })
    expect(mock.rpcCalls).toEqual([{ name: 'rpc_crm_stage_reorder', args: { p_space: SPACE, p_ids: ['a', 'c', 'b'], p_prev_ids: ['a', 'b', 'c'] } }])
  })
})

describe('useCrmPicklistSettings.updateRow', () => {
  it('変える列だけを null でない値で渡し、先に画面へ反映する', async () => {
    const { mock, result, cached } = setup('stage', stages())
    let settle!: (r: MockResult) => void
    mock.setRpc(() => new Promise<MockResult>((resolve) => (settle = resolve)))
    let promise!: Promise<void>
    await act(async () => {
      promise = result.current.updateRow('b', { label: '提案', defaultProbability: 40 })
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(cached().find((r) => r.id === 'b')).toMatchObject({ label: '提案', default_probability: 40 })
    await act(async () => {
      settle({ data: { ...stage('b', 2), label: '提案', default_probability: 40, updated_at: 't1' }, error: null })
      await promise
    })
    expect(mock.rpcCalls[0]).toEqual({
      name: 'rpc_crm_stage_update',
      args: {
        p_id: 'b',
        p_api_name: null,
        p_label: '提案',
        p_is_active: null,
        p_is_closed: null,
        p_is_won: null,
        p_is_post_win: null,
        p_is_default: null,
        p_default_probability: 40,
        p_forecast_category: null,
      },
    })
    expect(cached().find((r) => r.id === 'b')?.updated_at).toBe('t1')
  })

  it('既定にすると、設定画面の一覧はすぐ今の既定が外れる（DB が入れ替える）。ほかの画面の共有キャッシュは保存が通るまで変えない', async () => {
    const { mock, qc, result, cached, shared, sharedAtStart } = setup('stage', stages())
    const invalidate = vi.spyOn(qc, 'invalidateQueries')
    let settle!: (r: MockResult) => void
    mock.setRpc(() => new Promise<MockResult>((resolve) => (settle = resolve)))
    let promise!: Promise<void>
    await act(async () => {
      promise = result.current.updateRow('b', { isDefault: true })
      await flush()
    })
    expect(cached().filter((r) => r.is_default).map((r) => r.id)).toEqual(['b'])
    expect(shared()).toEqual(sharedAtStart)
    expect(invalidate).not.toHaveBeenCalledWith({ queryKey: crmQueryKeys.opportunityStages(SPACE) })
    await act(async () => {
      settle({ data: { ...stage('b', 2), is_default: true }, error: null })
      await promise
    })
    // 共有キャッシュには書かず、取り直させるだけ
    expect(shared()).toEqual(sharedAtStart)
    expect(invalidate).toHaveBeenCalledWith({ queryKey: crmQueryKeys.opportunityStages(SPACE) })
  })

  it('既定にする保存が断られたら、設定画面の一覧は元に戻る。共有キャッシュは触らず、取り直させもしない', async () => {
    const { mock, qc, result, cached, shared, sharedAtStart } = setup('stage', stages())
    const invalidate = vi.spyOn(qc, 'invalidateQueries')
    mock.setRpc(() => ({ data: null, error: { code: '22023', message: 'picklist: 既定にできません' } }))
    await act(async () => {
      await result.current.updateRow('b', { isDefault: true }).catch(() => undefined)
    })
    expect(cached().filter((r) => r.is_default).map((r) => r.id)).toEqual(['a'])
    expect(shared()).toEqual(sharedAtStart)
    expect(invalidate).not.toHaveBeenCalledWith({ queryKey: crmQueryKeys.opportunityStages(SPACE) })
  })

  it('有効・無効（is_active）・表示名も、保存の途中は共有キャッシュを変えない。設定画面の一覧にはすぐ出る', async () => {
    const { mock, result, cached, shared, sharedAtStart } = setup('stage', stages())
    let settle!: (r: MockResult) => void
    mock.setRpc(() => new Promise<MockResult>((resolve) => (settle = resolve)))
    let promise!: Promise<void>
    await act(async () => {
      promise = result.current.updateRow('b', { isActive: false, label: '提案' })
      await flush()
    })
    expect(cached().find((r) => r.id === 'b')).toMatchObject({ is_active: false, label: '提案' })
    expect(shared()).toEqual(sharedAtStart)
    await act(async () => {
      settle({ data: { ...stage('b', 2), is_active: false, label: '提案' }, error: null })
      await promise
    })
    expect(shared()).toEqual(sharedAtStart)
  })

  it('失敗したら、この更新で変えた列だけ戻して例外を投げる（既定の入れ替えも戻る）', async () => {
    const { mock, result, cached } = setup('stage', stages())
    mock.setRpc(() => ({ data: null, error: { code: '22023', message: 'picklist: 既定は外せません' } }))
    let caught: unknown
    await act(async () => {
      await result.current.updateRow('b', { isDefault: true, label: '提案' }).catch((e) => (caught = e))
    })
    expect(caught).toMatchObject({ code: '22023' })
    expect(cached().find((r) => r.id === 'b')).toMatchObject({ label: 'b', is_default: false })
    expect(cached().find((r) => r.id === 'a')?.is_default).toBe(true)
  })

  it('リード状況・ToDo の状況は、その種類の引数名で呼ぶ', async () => {
    const lead = setup('lead_status', stages())
    await act(async () => {
      await lead.result.current.updateRow('b', { isConverted: true })
    })
    expect(lead.mock.rpcCalls[0]).toEqual({
      name: 'rpc_crm_lead_status_update',
      args: { p_id: 'b', p_api_name: null, p_label: null, p_is_default: null, p_is_converted: true },
    })
    const task = setup('task_status', stages())
    await act(async () => {
      await task.result.current.updateRow('b', { isClosed: true })
    })
    expect(task.mock.rpcCalls[0]).toEqual({
      name: 'rpc_crm_task_status_update',
      args: { p_id: 'b', p_api_name: null, p_label: null, p_is_default: null, p_is_closed: true },
    })
  })
})

describe('useCrmPicklistSettings.updateRow（名前の変更）', () => {
  const opp = (id: string, stageName: string, probability: number) => ({ id, stage_name: stageName, probability, forecast_category: 'Commit' })

  it('名前の変更の途中も、商談・リード・ToDo の手元の一覧は書き換えない。通ったあとに取り直す（商談）', async () => {
    const { mock, result, qc } = setup('stage', stages(), (client) => {
      client.setQueryData(crmQueryKeys.opportunities(SPACE), [opp('o1', 'b', 77), opp('o2', 'c', 20)])
    })
    const invalidate = vi.spyOn(qc, 'invalidateQueries')
    let settle!: (r: MockResult) => void
    mock.setRpc(() => new Promise<MockResult>((resolve) => (settle = resolve)))
    let promise!: Promise<void>
    await act(async () => {
      promise = result.current.updateRow('b', { apiName: '見積提示' })
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(qc.getQueryData(crmQueryKeys.opportunities(SPACE))).toEqual([opp('o1', 'b', 77), opp('o2', 'c', 20)])
    expect(invalidate).not.toHaveBeenCalledWith({ queryKey: crmQueryKeys.opportunities(SPACE) })
    await act(async () => {
      settle({ data: { ...stage('b', 2), api_name: '見積提示' }, error: null })
      await promise
    })
    expect(qc.getQueryData(crmQueryKeys.opportunities(SPACE))).toEqual([opp('o1', 'b', 77), opp('o2', 'c', 20)])
    expect(invalidate).toHaveBeenCalledWith({ queryKey: crmQueryKeys.opportunities(SPACE) })
  })

  it('リード状況の名前の変更が通ったら、リード（未変換・取引開始済み）の一覧を取り直す', async () => {
    const { result, qc } = setup('lead_status', stages(), (client) => {
      client.setQueryData(crmQueryKeys.leads(SPACE), [{ id: 'l1', status: 'b' }])
    })
    const invalidate = vi.spyOn(qc, 'invalidateQueries')
    await act(async () => {
      await result.current.updateRow('b', { apiName: '対応中' })
    })
    expect(qc.getQueryData(crmQueryKeys.leads(SPACE))).toEqual([{ id: 'l1', status: 'b' }])
    expect(invalidate).toHaveBeenCalledWith({ queryKey: crmQueryKeys.leadsAll(SPACE) })
  })

  it('ToDo の状況の名前の変更が通ったら、全件と未完了の ToDo の一覧を取り直す', async () => {
    const { result, qc } = setup('task_status', stages())
    const invalidate = vi.spyOn(qc, 'invalidateQueries')
    await act(async () => {
      await result.current.updateRow('b', { apiName: '進行中' })
    })
    expect(invalidate).toHaveBeenCalledWith({ queryKey: crmQueryKeys.activities(SPACE) })
    expect(invalidate).toHaveBeenCalledWith({ queryKey: crmQueryKeys.openActivities(SPACE) })
  })

  it('API 名を変えたら、その種類の検索結果（サーバー検索）のキャッシュも取り直す（フェーズ → 商談、リード状況 → リード）', async () => {
    const stage = setup('stage', stages())
    const stageInvalidate = vi.spyOn(stage.qc, 'invalidateQueries')
    await act(async () => {
      await stage.result.current.updateRow('b', { apiName: '調査' })
    })
    expect(stageInvalidate).toHaveBeenCalledWith({ queryKey: crmQueryKeys.searchOf('opportunities', SPACE) })
    const lead = setup('lead_status', stages())
    const leadInvalidate = vi.spyOn(lead.qc, 'invalidateQueries')
    await act(async () => {
      await lead.result.current.updateRow('b', { apiName: '対応中' })
    })
    expect(leadInvalidate).toHaveBeenCalledWith({ queryKey: crmQueryKeys.searchOf('leads', SPACE) })
  })

  it('フェーズの名前を変えたら、横断検索（商談の stage_name を出す）のキャッシュも取り直す', async () => {
    const { result, qc } = setup('stage', stages())
    const invalidate = vi.spyOn(qc, 'invalidateQueries')
    await act(async () => {
      await result.current.updateRow('b', { apiName: '調査' })
    })
    expect(invalidate).toHaveBeenCalledWith({ queryKey: crmQueryKeys.globalSearchAll(SPACE) })
  })

  it('名前の変更が重複で失敗しても、一覧の名前は元に戻り、商談の一覧は触らず取り直さない', async () => {
    const { mock, result, qc, cached } = setup('stage', stages(), (client) => {
      client.setQueryData(crmQueryKeys.opportunities(SPACE), [opp('o1', 'b', 77)])
    })
    const invalidate = vi.spyOn(qc, 'invalidateQueries')
    mock.setRpc(() => ({ data: null, error: { code: '23505', message: 'picklist: 「c」は既にあります' } }))
    let caught: unknown
    await act(async () => {
      await result.current.updateRow('b', { apiName: 'c' }).catch((e) => (caught = e))
    })
    expect(caught).toMatchObject({ code: '23505' })
    expect(cached().find((r) => r.id === 'b')?.api_name).toBe('b')
    expect(qc.getQueryData(crmQueryKeys.opportunities(SPACE))).toEqual([opp('o1', 'b', 77)])
    expect(invalidate).not.toHaveBeenCalledWith({ queryKey: crmQueryKeys.opportunities(SPACE) })
    expect(invalidate).toHaveBeenCalledWith({ queryKey: KEYS.stage(SPACE) })
    expect(invalidate).not.toHaveBeenCalledWith({ queryKey: crmQueryKeys.opportunityStages(SPACE) })
  })

  it('名前が同じなら商談の一覧は取り直さない', async () => {
    const { result, qc } = setup('stage', stages())
    const invalidate = vi.spyOn(qc, 'invalidateQueries')
    await act(async () => {
      await result.current.updateRow('b', { apiName: 'b', label: '提案' })
    })
    expect(invalidate).not.toHaveBeenCalledWith({ queryKey: crmQueryKeys.opportunities(SPACE) })
  })
})

describe('useCrmPicklistSettings（続けて保存する）', () => {
  it('Bを既定にし、すぐ続けてCを既定にすると、通信は 1 つずつ B → C の順で、最後の画面は C だけが既定', async () => {
    const { mock, result, cached } = setup('stage', stages())
    const settles: Array<(r: MockResult) => void> = []
    mock.setRpc(() => new Promise<MockResult>((resolve) => settles.push(resolve)))
    let first!: Promise<void>
    let second!: Promise<void>
    await act(async () => {
      first = result.current.updateRow('b', { isDefault: true })
      second = result.current.updateRow('c', { isDefault: true })
      await Promise.resolve()
      await Promise.resolve()
    })
    // 画面は先に C が既定。通信はまだ B の 1 つだけ
    expect(cached().filter((r) => r.is_default).map((r) => r.id)).toEqual(['c'])
    expect(mock.rpcCalls.map((c) => (c.args as { p_id: string }).p_id)).toEqual(['b'])
    await act(async () => {
      settles[0]({ data: { ...stage('b', 2), is_default: true }, error: null })
      await first
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(mock.rpcCalls.map((c) => (c.args as { p_id: string }).p_id)).toEqual(['b', 'c'])
    expect(cached().filter((r) => r.is_default).map((r) => r.id)).toEqual(['c'])
    await act(async () => {
      settles[1]({ data: { ...stage('c', 3), is_default: true }, error: null })
      await second
    })
    expect(cached().filter((r) => r.is_default).map((r) => r.id)).toEqual(['c'])
  })

  it('Bの保存が失敗しても、あとから出したCの画面は戻さない（Cが通れば C だけが既定）', async () => {
    const { mock, result, cached } = setup('stage', stages())
    const settles: Array<(r: MockResult) => void> = []
    mock.setRpc(() => new Promise<MockResult>((resolve) => settles.push(resolve)))
    let first!: Promise<void>
    let second!: Promise<void>
    await act(async () => {
      first = result.current.updateRow('b', { isDefault: true }).catch(() => undefined)
      second = result.current.updateRow('c', { isDefault: true })
      await Promise.resolve()
      await Promise.resolve()
    })
    await act(async () => {
      settles[0]({ data: null, error: { code: '22023', message: 'picklist: 失敗' } })
      await first
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(cached().filter((r) => r.is_default).map((r) => r.id)).toEqual(['c'])
    await act(async () => {
      settles[1]({ data: { ...stage('c', 3), is_default: true }, error: null })
      await second
    })
    expect(cached().filter((r) => r.is_default).map((r) => r.id)).toEqual(['c'])
  })

  it('保存が 1 つ済むたびに（成功でも失敗でも）、選択肢の一覧を取り直して DB に合わせる', async () => {
    const { mock, result, qc } = setup('stage', stages())
    const invalidate = vi.spyOn(qc, 'invalidateQueries')
    await act(async () => {
      await result.current.updateRow('b', { label: '提案' })
    })
    // 通ったので、設定画面の一覧（DB に合わせ直す）とほかの画面の共有キャッシュ（取り直させる）を 1 回ずつ
    expect(invalidate).toHaveBeenCalledTimes(2)
    expect(invalidate).toHaveBeenCalledWith({ queryKey: KEYS.stage(SPACE) })
    expect(invalidate).toHaveBeenCalledWith({ queryKey: crmQueryKeys.opportunityStages(SPACE) })
    mock.setRpc(() => ({ data: null, error: { code: '22023', message: 'picklist: 失敗' } }))
    await act(async () => {
      await result.current.updateRow('b', { label: '別' }).catch(() => undefined)
      await result.current.deleteRow('c').catch(() => undefined)
      await result.current.createRow({ apiName: 'x', label: 'x' }).catch(() => undefined)
    })
    // 失敗した 3 回は、設定画面の一覧だけ取り直す（共有キャッシュは書き換えていないので、そのまま）
    expect(invalidate).toHaveBeenCalledTimes(5)
  })
})

describe('useCrmPicklistSettings.deleteRow', () => {
  it('先に画面から消し、失敗したら戻して例外を投げる', async () => {
    const { mock, result, order } = setup('stage', stages())
    mock.setRpc(() => ({ data: null, error: { code: '22023', message: 'picklist: 「b」は商談で使われているので消せません。無効にしてください' } }))
    let caught: unknown
    await act(async () => {
      await result.current.deleteRow('b').catch((e) => (caught = e))
    })
    expect(mock.rpcCalls[0]).toEqual({ name: 'rpc_crm_stage_delete', args: { p_id: 'b' } })
    expect(caught).toMatchObject({ code: '22023' })
    expect(order()).toEqual(['a', 'b', 'c'])
  })

  it('通ったら手元から消えたまま', async () => {
    const { result, order } = setup('lead_status', stages())
    await act(async () => {
      await result.current.deleteRow('c')
    })
    expect(order()).toEqual(['a', 'b'])
  })
})

describe('useCrmPicklistSettings.createRow', () => {
  it('フェーズを足す RPC を呼び、返ってきた行を一覧に足す', async () => {
    const { mock, result, order } = setup('stage', stages())
    const created = stage('d', 4, { api_name: '新規' })
    mock.setRpc(() => ({ data: created, error: null }))
    await act(async () => {
      await result.current.createRow({ apiName: '新規', label: '新規', defaultProbability: 30, forecastCategory: 'Pipeline' })
    })
    expect(mock.rpcCalls[0]).toEqual({
      name: 'rpc_crm_stage_create',
      args: {
        p_space: SPACE,
        p_api_name: '新規',
        p_label: '新規',
        p_default_probability: 30,
        p_is_closed: null,
        p_is_won: null,
        p_is_post_win: null,
        p_forecast_category: 'Pipeline',
        p_is_default: null,
        p_is_active: null,
      },
    })
    expect(order()).toEqual(['a', 'b', 'c', 'd'])
  })

  it('既定で足すと、手元の今の既定は外れる', async () => {
    const { mock, result, cached } = setup('task_status', stages())
    mock.setRpc(() => ({ data: stage('d', 4, { is_default: true }), error: null }))
    await act(async () => {
      await result.current.createRow({ apiName: 'd', label: 'd', isDefault: true, isClosed: false })
    })
    expect(mock.rpcCalls[0]).toEqual({
      name: 'rpc_crm_task_status_create',
      args: { p_space: SPACE, p_api_name: 'd', p_label: 'd', p_is_closed: false, p_is_default: true },
    })
    expect(cached().filter((r) => r.is_default).map((r) => r.id)).toEqual(['d'])
  })

  it('失敗したら例外を投げ、一覧は変えない', async () => {
    const { mock, result, order } = setup('lead_status', stages())
    mock.setRpc(() => ({ data: null, error: { code: '23505', message: 'picklist: 「d」は既にあります' } }))
    let caught: unknown
    await act(async () => {
      await result.current.createRow({ apiName: 'd', label: 'd' }).catch((e) => (caught = e))
    })
    expect(caught).toMatchObject({ code: '23505' })
    expect(order()).toEqual(['a', 'b', 'c'])
  })
})

describe('useCrmPicklistSettings（ほかの種類の先読み）', () => {
  const render = (options: { enabled?: boolean; prefetchOthers?: boolean }) => {
    const mock = makeSupabaseMock(() => ({ data: stages(), error: null }))
    mocks.client = mock.client
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const wrapper = ({ children }: { children: React.ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    renderHook(() => useCrmPicklistSettings({ spaceId: SPACE, kind: 'stage', ...options }), { wrapper })
    return { qc }
  }

  it('prefetchOthers なら、開いている種類のほかの 2 種類も先に取っておく', async () => {
    const { qc } = render({ prefetchOthers: true })
    await waitFor(() => expect(qc.getQueryData(KEYS.lead_status(SPACE))).toBeDefined())
    await waitFor(() => expect(qc.getQueryData(KEYS.task_status(SPACE))).toBeDefined())
    expect(qc.getQueryData(KEYS.stage(SPACE))).toBeDefined()
    // ほかの画面の共有キャッシュには入れない
    expect(qc.getQueryData(crmQueryKeys.leadStatuses(SPACE))).toBeUndefined()
  })

  it('既定では先読みしない。取りに行かない（enabled が false）ときも先読みしない', async () => {
    const plain = render({})
    const disabled = render({ enabled: false, prefetchOthers: true })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(plain.qc.getQueryData(KEYS.lead_status(SPACE))).toBeUndefined()
    expect(disabled.qc.getQueryData(KEYS.lead_status(SPACE))).toBeUndefined()
  })
})

describe('useCrmPicklistSettings（設定画面専用のキャッシュ）', () => {
  const operations = [
    ['改名', (r: ReturnType<typeof setup>['result']['current']) => r.updateRow('b', { apiName: '調査' }), 'rpc_crm_stage_update'],
    ['削除', (r: ReturnType<typeof setup>['result']['current']) => r.deleteRow('b'), 'rpc_crm_stage_delete'],
    ['既定の変更', (r: ReturnType<typeof setup>['result']['current']) => r.updateRow('b', { isDefault: true }), 'rpc_crm_stage_update'],
    ['追加', (r: ReturnType<typeof setup>['result']['current']) => r.createRow({ apiName: 'd', label: 'd' }), 'rpc_crm_stage_create'],
    ['並べ替え', (r: ReturnType<typeof setup>['result']['current']) => r.moveRow('c', 'up', 'b'), 'rpc_crm_stage_reorder'],
  ] as const

  it.each(operations)('%sの保存中も、ほかの画面が読む共有キャッシュの中身は変わらない。通ったあとは書き換えず、取り直させる', async (_name, run, rpc) => {
    const { mock, db, qc, result, shared, sharedAtStart } = setup('stage', stages())
    const fake = installFakeDb(mock, db)
    fake.hold(rpc)
    const invalidate = vi.spyOn(qc, 'invalidateQueries')
    let promise!: Promise<unknown>
    await act(async () => {
      promise = run(result.current)
      await flush()
    })
    expect(shared()).toEqual(sharedAtStart)
    expect(invalidate).not.toHaveBeenCalledWith({ queryKey: crmQueryKeys.opportunityStages(SPACE) })
    await act(async () => {
      fake.release(rpc)
      await promise
    })
    expect(shared()).toEqual(sharedAtStart)
    expect(invalidate).toHaveBeenCalledWith({ queryKey: crmQueryKeys.opportunityStages(SPACE) })
  })

  it('設定画面の楽観更新（並び・名前・追加・削除）は、設定画面の一覧にだけ入る', async () => {
    const { mock, db, result, cached, shared, sharedAtStart } = setup('stage', stages())
    installFakeDb(mock, db)
    await act(async () => {
      await result.current.updateRow('b', { label: '提案' })
      await result.current.moveRow('c', 'up', 'b')
      await result.current.deleteRow('a')
    })
    expect(cached().map((r) => r.id).sort()).toEqual(['b', 'c'])
    expect(cached().find((r) => r.id === 'b')?.label).toBe('提案')
    expect(shared()).toEqual(sharedAtStart)
  })
})

describe('useCrmPicklistSettings（同じ順位の行の改名と、並べ替えの停止）', () => {
  const tied = () => [stage('a', 1), stage('b', 1), stage('c', 1)]
  type Setup = ReturnType<typeof setup>
  const settled = async (qc: Setup['qc']) => waitFor(() => expect(qc.isFetching()).toBe(0))

  it('改名を出した時点（RPC を送る前）から止まり、止まっている間の並べ替えは何も送らない。取り直すと解け、DB の順で並べ替えられる', async () => {
    const { mock, db, qc, result } = setup('stage', tied(), () => {}, true)
    const fake = installFakeDb(mock, db)
    await settled(qc)
    expect(result.current.moveBlocked).toBe(false)
    // 前の保存（追加）の返事を待つ間に、改名を出す。改名の RPC はまだ送られていない
    fake.hold('rpc_crm_stage_create')
    let create!: Promise<unknown>
    let rename!: Promise<void>
    await act(async () => {
      create = result.current.createRow({ apiName: 'd', label: 'd' })
      rename = result.current.updateRow('a', { apiName: 'z' })
      await flush()
    })
    expect(mock.rpcCalls.map((c) => c.name)).toEqual(['rpc_crm_stage_create'])
    expect(result.current.moveBlocked).toBe(true)
    // 止まっている間に押しても、何も送られず、画面も動かない
    const shownBefore = result.current.rows.map((r) => r.id)
    await act(async () => {
      await result.current.moveRow('b', 'up', 'a')
    })
    expect(mock.rpcCalls.map((c) => c.name)).toEqual(['rpc_crm_stage_create'])
    expect(result.current.rows.map((r) => r.id)).toEqual(shownBefore)
    await act(async () => {
      fake.release('rpc_crm_stage_create')
      await create
      await rename
    })
    // DB の順（b, c, z, d）で取り直されて解ける
    await waitFor(() => expect(result.current.moveBlocked).toBe(false))
    expect(result.current.rows.map((r) => r.id)).toEqual(['b', 'c', 'a', 'd'])
    // 解けたあとの並べ替え 1 回は、DB の順で送られ、通る
    let caught: unknown
    await act(async () => {
      await result.current.moveRow('c', 'up', 'b').catch((e) => (caught = e))
    })
    expect(caught).toBeUndefined()
    expect(mock.rpcCalls.at(-1)).toEqual({
      name: 'rpc_crm_stage_reorder',
      args: { p_space: SPACE, p_ids: ['c', 'b', 'a', 'd'], p_prev_ids: ['b', 'c', 'a', 'd'] },
    })
    expect(db.rows.sort((x, y) => x.sort_order - y.sort_order).map((r) => r.id)).toEqual(['c', 'b', 'a', 'd'])
  })

  it('改名の RPC の返事を待つ間も止まっている（RPC の成功を待たずに止める）', async () => {
    const { mock, db, qc, result } = setup('stage', tied(), () => {}, true)
    const fake = installFakeDb(mock, db)
    await settled(qc)
    fake.hold('rpc_crm_stage_update')
    let rename!: Promise<void>
    await act(async () => {
      rename = result.current.updateRow('a', { apiName: 'z' })
      await flush()
    })
    expect(result.current.moveBlocked).toBe(true)
    await act(async () => {
      await result.current.moveRow('c', 'up', 'b')
    })
    expect(mock.rpcCalls.map((c) => c.name)).toEqual(['rpc_crm_stage_update'])
    await act(async () => {
      fake.release('rpc_crm_stage_update')
      await rename
    })
    await waitFor(() => expect(result.current.moveBlocked).toBe(false))
  })

  it('改名が失敗しても、DB の順で取り直すまでは止まっている。取り直したら解ける', async () => {
    const { mock, db, qc, result } = setup('stage', tied(), () => {}, true)
    installFakeDb(mock, db)
    await settled(qc)
    mock.setRpc(() => ({ data: null, error: { code: '23505', message: 'picklist: 「z」は既にあります' } }))
    let openList!: () => void
    db.listGate = new Promise<void>((resolve) => (openList = resolve))
    await act(async () => {
      await result.current.updateRow('a', { apiName: 'z' }).catch(() => undefined)
    })
    expect(result.current.moveBlocked).toBe(true)
    await act(async () => {
      db.listGate = null
      openList()
    })
    await waitFor(() => expect(result.current.moveBlocked).toBe(false))
  })

  it('順位が違う行の改名や、改名でない更新では、並べ替えを止めない', async () => {
    const { mock, db, result, qc } = setup('stage', [stage('a', 1), stage('b', 2), stage('c', 3)], () => {}, true)
    installFakeDb(mock, db)
    await settled(qc)
    let during = false
    await act(async () => {
      const first = result.current.updateRow('a', { apiName: 'z' })
      const second = result.current.updateRow('b', { label: '提案' })
      during = result.current.moveBlocked
      await Promise.all([first, second])
    })
    expect(during).toBe(false)
    expect(result.current.moveBlocked).toBe(false)
  })

  it('タブを切り替えて戻っても止まったまま。戻ったときの自動の取り直しで解ける（切り替えた先のタブは止まらない）', async () => {
    const { mock, db, qc, result, rerender } = setup('stage', tied(), () => {}, true)
    const fake = installFakeDb(mock, db)
    await settled(qc)
    fake.hold('rpc_crm_stage_update')
    let rename!: Promise<void>
    await act(async () => {
      rename = result.current.updateRow('a', { apiName: 'z' })
      await flush()
    })
    await act(async () => {
      rerender({ k: 'lead_status' })
    })
    await settled(qc)
    expect(result.current.moveBlocked).toBe(false)
    // 切り替えている間に改名が通る（フェーズの一覧は見えていないので、取り直されないまま古くなる）
    await act(async () => {
      fake.release('rpc_crm_stage_update')
      await rename
    })
    let openList!: () => void
    db.listGate = new Promise<void>((resolve) => (openList = resolve))
    await act(async () => {
      rerender({ k: 'stage' })
    })
    expect(result.current.moveBlocked).toBe(true)
    await act(async () => {
      db.listGate = null
      openList()
    })
    await waitFor(() => expect(result.current.moveBlocked).toBe(false))
    expect(result.current.rows.map((r) => r.id)).toEqual(['b', 'c', 'a'])
  })

  it('前の並べ替えが競合で送られなかったあとでも、あとの改名が済んで取り直せたら解ける', async () => {
    const { mock, db, qc, result } = setup('stage', tied(), () => {}, true)
    const fake = installFakeDb(mock, db)
    await settled(qc)
    fake.hold('rpc_crm_stage_create')
    let create!: Promise<unknown>
    let conflicted: unknown
    let move!: Promise<void>
    let rename!: Promise<void>
    await act(async () => {
      create = result.current.createRow({ apiName: 'd', label: 'd' })
      move = result.current.moveRow('b', 'down', 'c').catch((e) => (conflicted = e))
      rename = result.current.updateRow('a', { apiName: 'z' })
      await flush()
    })
    // 通信の途中で、別の人が c を先頭へ動かした（画面の「b の下は c」は、DB では成り立たない）
    db.rows = [stage('c', 0), stage('a', 1), stage('b', 1)]
    await act(async () => {
      fake.release('rpc_crm_stage_create')
      await create
      await move
      await rename
    })
    expect(conflicted).toMatchObject({ code: '40001' })
    expect(mock.rpcCalls.map((c) => c.name)).toEqual(['rpc_crm_stage_create', 'rpc_crm_stage_update'])
    await waitFor(() => expect(result.current.moveBlocked).toBe(false))
    expect(result.current.rows.map((r) => r.id)).toEqual(['c', 'b', 'a', 'd'])
  })

  it('取り直しに失敗している間は止まったまま。再試行で取り直せたら解ける', async () => {
    const { mock, db, qc, result } = setup('stage', tied(), () => {}, true)
    installFakeDb(mock, db)
    await settled(qc)
    db.failList = true
    await act(async () => {
      await result.current.updateRow('a', { apiName: 'z' })
    })
    await waitFor(() => expect(result.current.isRefetchError).toBe(true))
    expect(result.current.moveBlocked).toBe(true)
    await act(async () => {
      await result.current.moveRow('c', 'up', 'b')
    })
    expect(mock.rpcCalls.map((c) => c.name)).toEqual(['rpc_crm_stage_update'])
    db.failList = false
    await act(async () => {
      result.current.refetch()
    })
    await waitFor(() => expect(result.current.isRefetchError).toBe(false))
    await waitFor(() => expect(result.current.moveBlocked).toBe(false))
    expect(result.current.rows.map((r) => r.id)).toEqual(['b', 'c', 'a'])
  })
})
