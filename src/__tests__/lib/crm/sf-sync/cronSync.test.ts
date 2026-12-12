import { describe, expect, it, vi } from 'vitest'
import { MAX_SPACES_PER_CALL, runCronSync, type CronDeps } from '@/lib/crm/sf-sync/cronSync'
import { QUEUED_ABANDON_MS } from '@/lib/crm/sf-sync/runs'
import { localTimestamp } from '@/lib/crm/time'

const NOW = Date.parse('2026-12-12T03:00:00.000Z')
const ago = (ms: number) => localTimestamp(new Date(NOW - ms))
const MIN = 60_000
const sp = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const ORG = '22222222-2222-4222-8222-222222222222'
const CONN = '55555555-5555-4555-8555-555555555555'
const SF_ORG = '00D000000000062EAA'

type Op = { op: string; args: unknown[] }
type Call = { table: string; ops: Op[] }
const has = (c: Call, op: string, ...args: unknown[]) => c.ops.some((o) => o.op === op && args.every((a, i) => JSON.stringify(o.args[i]) === JSON.stringify(a)))
const arg = (c: Call, op: string) => c.ops.find((o) => o.op === op)?.args

type Result = { data?: unknown; error?: unknown }
function fakeDb(handler: (c: Call) => Result) {
  const calls: Call[] = []
  const db = {
    from: (table: string) => {
      const call: Call = { table, ops: [] }
      const b: Record<string, unknown> = {}
      for (const op of ['select', 'insert', 'update', 'eq', 'in', 'lt', 'gt', 'lte', 'gte', 'order', 'limit']) {
        b[op] = (...args: unknown[]) => {
          call.ops.push({ op, args })
          return b
        }
      }
      b.then = (resolve: (v: unknown) => void) => {
        calls.push(call)
        const r = handler(call)
        resolve({ data: r.data ?? null, error: r.error ?? null })
      }
      return b
    },
  }
  return { db: db as never, calls }
}

type Scenario = {
  stale?: unknown[]
  queued?: Array<{ id: string; space_id: string }>
  settings?: Array<{ space_id: string; org_id: string; sync_interval_minutes: number; approved_at: string | null }>
  recent?: Record<string, boolean>
  last?: Record<string, { created_at: string; stop_reason: string | null } | undefined>
  insertError?: Record<string, { code: string }>
}

function setup(s: Scenario = {}, over: Record<string, unknown> = {}) {
  let runSeq = 0
  const runs: Array<{ runId: string; spaceId: string }> = []
  const order: string[] = []
  const f = fakeDb((c) => {
    if (c.table === 'crm_sf_sync_runs') {
      if (has(c, 'update')) return { data: s.stale ?? [] }
      if (has(c, 'insert')) {
        const space = (arg(c, 'insert')?.[0] as { space_id: string }).space_id
        if (s.insertError?.[space]) return { error: s.insertError[space] }
        return { data: [{ id: `run-${++runSeq}` }] }
      }
      const spaceEq = c.ops.find((o) => o.op === 'eq' && o.args[0] === 'space_id')?.args[1] as string | undefined
      if (!spaceEq) return { data: s.queued ?? [] }
      if (has(c, 'gt')) return { data: s.recent?.[spaceEq] ? [{ id: 'recent' }] : [] }
      const last = s.last?.[spaceEq]
      return { data: last ? [last] : [] }
    }
    if (c.table === 'crm_sf_sync_settings') return { data: s.settings ?? [] }
    return { data: [] }
  })
  const run = vi.fn(async (a: { runId: string; spaceId: string }) => {
    order.push(`start:${a.spaceId}`)
    await Promise.resolve()
    order.push(`end:${a.spaceId}`)
    runs.push(a)
  })
  const deps: CronDeps = {
    db: f.db,
    readConnection: vi.fn(async () => ({ connId: CONN, sfOrgId: SF_ORG, status: 'active' as 'active' | 'needs_reauth' })) as CronDeps['readConnection'],
    run,
    isCrmEnabled: vi.fn(() => true),
    now: () => NOW,
    ...over,
  }
  return { ...f, deps, runs, order, run }
}

const settingRow = (n: number, over: Record<string, unknown> = {}) => ({ space_id: sp(n), org_id: ORG, sync_interval_minutes: 15, approved_at: ago(60 * MIN), ...over })

describe('runCronSync', () => {
  it('(1) 心拍が 10 分止まった running と、30 分たった queued を abandoned（heartbeat_lost）にする', async () => {
    const t = setup({ stale: [{ id: 'a' }, { id: 'b' }] })
    const out = await runCronSync(t.deps)
    const updates = t.calls.filter((c) => c.table === 'crm_sf_sync_runs' && has(c, 'update'))
    expect(updates).toHaveLength(2)
    const running = updates.find((c) => has(c, 'eq', 'state', 'running'))!
    const queued = updates.find((c) => has(c, 'eq', 'state', 'queued'))!
    expect(arg(running, 'update')?.[0]).toMatchObject({ state: 'abandoned', stop_reason: 'heartbeat_lost' })
    expect(arg(queued, 'update')?.[0]).toMatchObject({ state: 'abandoned', stop_reason: 'heartbeat_lost' })
    expect(has(running, 'lt', 'heartbeat_at', ago(10 * MIN))).toBe(true)
    expect(has(queued, 'lt', 'created_at', ago(QUEUED_ABANDON_MS))).toBe(true)
    expect(QUEUED_ABANDON_MS).toBe(30 * MIN)
    expect(out.abandoned).toBe(4)
  })

  it('(1b) 12 分前に作られ、心拍も 12 分前の queued は abandoned にならず、cron が引き取って動かす', async () => {
    const row = { state: 'queued', heartbeat_at: ago(12 * MIN), created_at: ago(12 * MIN) }
    const t = setup({ queued: [{ id: 'r1', space_id: sp(1) }] })
    const out = await runCronSync(t.deps)
    // 記録した絞り込みを、この行に当てて確かめる（eq・lt だけを使っている）
    const matches = (c: Call) =>
      c.ops.every((o) => {
        if (o.op === 'eq') return (row as Record<string, unknown>)[o.args[0] as string] === o.args[1]
        if (o.op === 'lt') return ((row as Record<string, unknown>)[o.args[0] as string] as string) < (o.args[1] as string)
        return true
      })
    const updates = t.calls.filter((c) => c.table === 'crm_sf_sync_runs' && has(c, 'update'))
    expect(updates.some(matches)).toBe(false)
    expect(t.runs).toEqual([{ runId: 'r1', spaceId: sp(1) }])
    expect(out.queued).toBe(1)
  })

  it('(2) 2 分以上 queued の apply の run を runSync で動かす（dry の run は動かさない）', async () => {
    const t = setup({ queued: [{ id: 'r1', space_id: sp(1) }, { id: 'r2', space_id: sp(2) }] })
    const out = await runCronSync(t.deps)
    expect(t.runs).toEqual([{ runId: 'r1', spaceId: sp(1) }, { runId: 'r2', spaceId: sp(2) }])
    const q = t.calls.find((c) => c.table === 'crm_sf_sync_runs' && !has(c, 'update') && has(c, 'eq', 'state', 'queued'))!
    expect(has(q, 'eq', 'mode', 'apply')).toBe(true)
    expect(has(q, 'lt', 'created_at', ago(2 * MIN))).toBe(true)
    expect(out.queued).toBe(2)
  })

  it('(3) confirmed の space で、直近の apply が間隔より前なら run を作って動かす（requested_by は無し・接続を固定）', async () => {
    const t = setup({ settings: [settingRow(1)] })
    const out = await runCronSync(t.deps)
    const ins = t.calls.find((c) => has(c, 'insert'))!
    expect(arg(ins, 'insert')?.[0]).toEqual({ space_id: sp(1), org_id: ORG, mode: 'apply', state: 'queued', requested_by: null, conn_id: CONN, sf_org_id: SF_ORG })
    expect(t.runs).toEqual([{ runId: 'run-1', spaceId: sp(1) }])
    expect(out.due).toBe(1)
    const settingsCall = t.calls.find((c) => c.table === 'crm_sf_sync_settings')!
    expect(has(settingsCall, 'eq', 'state', 'confirmed')).toBe(true)
    expect(has(settingsCall, 'eq', 'direction', 'import')).toBe(true)
  })

  it('間隔の判定は DB に聞く（直近の apply が間隔の中なら作らない）。基準の時刻は now − 間隔', async () => {
    const t = setup({ settings: [settingRow(1, { sync_interval_minutes: 30 }), settingRow(2)], recent: { [sp(1)]: true } })
    await runCronSync(t.deps)
    expect(t.runs.map((r) => r.spaceId)).toEqual([sp(2)])
    const recentCall = t.calls.find((c) => has(c, 'gt') && has(c, 'eq', 'space_id', sp(1)))!
    expect(has(recentCall, 'gt', 'created_at', ago(30 * MIN))).toBe(true)
  })

  it('営業機能が開いていない組織・接続が無い／再接続が必要な space は飛ばす', async () => {
    const t = setup({ settings: [settingRow(1, { org_id: 'off' }), settingRow(2), settingRow(3)] })
    t.deps.isCrmEnabled = vi.fn((org: string) => org !== 'off')
    t.deps.readConnection = vi.fn(async (space: string) =>
      space === sp(2) ? null : space === sp(3) ? { connId: CONN, sfOrgId: SF_ORG, status: 'needs_reauth' as const } : { connId: CONN, sfOrgId: SF_ORG, status: 'active' as const },
    )
    await runCronSync(t.deps)
    expect(t.runs).toEqual([])
  })

  it('同時に動いている run がある（23505）space は飛ばす。ほかの失敗でも落ちずに次へ', async () => {
    const t = setup({ settings: [settingRow(1), settingRow(2), settingRow(3)], insertError: { [sp(1)]: { code: '23505' }, [sp(2)]: { code: 'XX000' } } })
    await runCronSync(t.deps)
    expect(t.runs.map((r) => r.spaceId)).toEqual([sp(3)])
  })

  it('確定のあとで fingerprint_mismatch で止まった space は、再確定するまで作り直さない（通知を繰り返さない）', async () => {
    const t = setup({
      settings: [settingRow(1, { approved_at: ago(60 * MIN) }), settingRow(2, { approved_at: ago(60 * MIN) }), settingRow(3, { approved_at: ago(5 * MIN) })],
      last: {
        [sp(1)]: { created_at: ago(30 * MIN), stop_reason: 'fingerprint_mismatch' },
        // 再確定のあとの run は、前の止まり方を引きずらない（approved_at より前の run）
        [sp(2)]: { created_at: ago(90 * MIN), stop_reason: 'fingerprint_mismatch' },
        [sp(3)]: { created_at: ago(30 * MIN), stop_reason: 'fingerprint_mismatch' },
      },
    })
    await runCronSync(t.deps)
    expect(t.runs.map((r) => r.spaceId)).toEqual([sp(2), sp(3)])
  })

  it(`1 回の呼び出しで扱う space は ${MAX_SPACES_PER_CALL} つまで。queued の run を先に数える`, async () => {
    const queued = [{ id: 'q1', space_id: sp(1) }, { id: 'q2', space_id: sp(2) }]
    const t = setup({ queued, settings: [3, 4, 5, 6, 7, 8].map((n) => settingRow(n)) })
    const out = await runCronSync(t.deps)
    expect(MAX_SPACES_PER_CALL).toBe(5)
    expect(t.runs.map((r) => r.spaceId)).toEqual([sp(1), sp(2), sp(3), sp(4), sp(5)])
    expect(out).toMatchObject({ queued: 2, due: 3 })
  })

  it('queued の run がある space は、期限の判定では数えない（二重に動かさない）', async () => {
    const t = setup({ queued: [{ id: 'q1', space_id: sp(1) }], settings: [settingRow(1), settingRow(2)] })
    await runCronSync(t.deps)
    expect(t.runs.map((r) => r.spaceId)).toEqual([sp(1), sp(2)])
  })

  it('順番に動かす（前の run が終わってから次）。1 つが落ちても次へ進む', async () => {
    const t = setup({ queued: [{ id: 'q1', space_id: sp(1) }, { id: 'q2', space_id: sp(2) }] })
    await runCronSync(t.deps)
    expect(t.order).toEqual([`start:${sp(1)}`, `end:${sp(1)}`, `start:${sp(2)}`, `end:${sp(2)}`])
    const t2 = setup({ queued: [{ id: 'q1', space_id: sp(1) }, { id: 'q2', space_id: sp(2) }] })
    t2.deps.run = vi.fn(async (a: { runId: string; spaceId: string }) => {
      if (a.spaceId === sp(1)) throw new Error('boom')
      t2.runs.push(a)
    })
    await expect(runCronSync(t2.deps)).resolves.toBeTruthy()
    expect(t2.runs.map((r) => r.spaceId)).toEqual([sp(2)])
  })

  it('何も無ければ何も動かさない', async () => {
    const t = setup()
    expect(await runCronSync(t.deps)).toEqual({ abandoned: 0, queued: 0, due: 0 })
    expect(t.runs).toEqual([])
  })
})
