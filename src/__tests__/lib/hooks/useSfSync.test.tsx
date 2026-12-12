import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { makeSupabaseMock, opArgs, type RecordedCall } from './crmSupabaseMock'
import { crmQueryKeys } from '@/lib/crm/queryKeys'

const mocks = vi.hoisted(() => ({ client: null as unknown }))
vi.mock('@/lib/supabase/client', () => ({ createClient: () => mocks.client }))

import { runPollInterval, useSfSync } from '@/lib/hooks/useSfSync'

const SPACE = '11111111-1111-4111-8111-111111111111'
const SF_ORG = '00D000000000062EAA'

const catalogResponse = {
  fields: {
    Account: [
      { name: 'Name', label: '取引先名', type: 'string', selectable: true, required: true, mapping: 'standard', defaultSelected: true },
      { name: 'Phone', label: '電話', type: 'phone', selectable: true, required: false, mapping: 'standard', defaultSelected: true },
    ],
    Contact: [{ name: 'LastName', label: '姓', type: 'string', selectable: true, required: true, mapping: 'standard', defaultSelected: true }],
  },
}

type Db = { settings: Record<string, unknown> | null; run: Record<string, unknown> | null; apply?: Record<string, unknown> | null }

function setup(db: Db, fetchImpl: (path: string, body: Record<string, unknown>) => { status: number; json: unknown }) {
  const mock = makeSupabaseMock((call: RecordedCall) => {
    if (call.table === 'crm_sf_sync_settings') return { data: db.settings, error: null }
    if (call.table === 'crm_sf_sync_runs') {
      const mode = call.ops.find((o) => o.op === 'eq' && o.args[0] === 'mode')?.args[1]
      const row = mode === 'apply' ? db.apply ?? null : db.run
      return { data: row ? [row] : [], error: null }
    }
    return { data: null, error: { code: 'unexpected' } }
  })
  mocks.client = mock.client
  const calls: Array<{ path: string; body: Record<string, unknown> }> = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (path: string, init: { body: string }) => {
      const body = JSON.parse(init.body) as Record<string, unknown>
      calls.push({ path, body })
      const r = fetchImpl(path, body)
      return new Response(JSON.stringify(r.json), { status: r.status })
    }),
  )
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrapper = ({ children }: { children: React.ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  const { result } = renderHook(() => useSfSync({ spaceId: SPACE, sfOrgId: SF_ORG }), { wrapper })
  return { mock, qc, result, calls }
}

const okFetch = (path: string) => {
  if (path.endsWith('/fields')) return { status: 200, json: catalogResponse }
  if (path.endsWith('/sync-settings')) return { status: 200, json: { ok: true, reset: false } }
  if (path.endsWith('/dry-run')) return { status: 202, json: { runId: 'run-1' } }
  if (path.endsWith('/confirm')) return { status: 200, json: { ok: true } }
  if (path.endsWith('/sync-now')) return { status: 202, json: { runId: 'apply-1' } }
  return { status: 404, json: {} }
}

afterEach(() => vi.unstubAllGlobals())

describe('useSfSync の読み込み', () => {
  it('設定と最後の予行は、秘密でない列を指定して読む（select * を使わない）', async () => {
    const { mock, result } = setup({ settings: null, run: null }, okFetch)
    await waitFor(() => expect(result.current.isPending).toBe(false))
    const settingsCall = mock.calls.find((c) => c.table === 'crm_sf_sync_settings')!
    const runsCall = mock.calls.find((c) => c.table === 'crm_sf_sync_runs')!
    expect(String(opArgs(settingsCall, 'select')?.[0])).not.toContain('*')
    expect(String(opArgs(runsCall, 'select')?.[0])).not.toContain('*')
    expect(opArgs(runsCall, 'eq')).toEqual(['space_id', SPACE])
    expect(opArgs(runsCall, 'order')?.[0]).toBe('created_at')
  })

  it('設定が未保存なら、項目の一覧から作った既定を effective に出す', async () => {
    const { result } = setup({ settings: null, run: null }, okFetch)
    await waitFor(() => expect(result.current.catalogs).not.toBeNull())
    expect(result.current.settings).toBeNull()
    expect(result.current.effective.fieldMap).toEqual({ Account: ['Name', 'Phone'], Contact: ['LastName'] })
  })

  it('保存済みの設定を読む', async () => {
    const { result } = setup(
      { settings: { direction: 'import', objects: ['Account'], field_map: { Account: ['Name'] }, conflict_winner: 'salesforce', state: 'unconfirmed' }, run: null },
      okFetch,
    )
    await waitFor(() => expect(result.current.settings).not.toBeNull())
    expect(result.current.effective.objects).toEqual(['Account'])
  })

  it('項目の一覧が取れないときは理由の列挙を出す', async () => {
    const { result } = setup({ settings: null, run: null }, (p) => (p.endsWith('/fields') ? { status: 409, json: { error: 'needs_reauth' } } : okFetch(p)))
    await waitFor(() => expect(result.current.fieldsError).toBe('needs_reauth'))
  })
})

describe('useSfSync の保存（保存ボタンなし・すぐ反映）', () => {
  it('押した瞬間に画面の値を変え、サーバーへ送る', async () => {
    const { result, calls, qc } = setup({ settings: null, run: null }, okFetch)
    await waitFor(() => expect(result.current.catalogs).not.toBeNull())
    const next = { ...result.current.effective, objects: ['Account' as const], fieldMap: { Account: ['Name'] } }
    await act(async () => {
      void result.current.saveSettings(next)
    })
    expect(qc.getQueryData<{ view: unknown }>(crmQueryKeys.sfSyncSettings(SPACE))?.view).toEqual(next)
    await waitFor(() => expect(calls.some((c) => c.path.endsWith('/sync-settings'))).toBe(true))
    const sent = calls.find((c) => c.path.endsWith('/sync-settings'))!.body
    expect(sent).toMatchObject({ spaceId: SPACE, direction: 'import', objects: ['Account'] })
  })

  it('続けて押した保存は、押した順に 1 本ずつ送る', async () => {
    const order: string[] = []
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => (release = r))
    const { result, calls } = setup({ settings: null, run: null }, okFetch)
    await waitFor(() => expect(result.current.catalogs).not.toBeNull())
    const orig = globalThis.fetch
    vi.stubGlobal('fetch', async (path: string, init: { body: string }) => {
      if (path.endsWith('/sync-settings')) {
        order.push(`start:${(JSON.parse(init.body) as { objects: string[] }).objects.join(',')}`)
        if (order.length === 1) await gate
        order.push('end')
      }
      return (orig as unknown as (p: string, i: unknown) => Promise<Response>)(path, init)
    })
    const a = { ...result.current.effective, objects: ['Account' as const] }
    const b = { ...result.current.effective, objects: ['Contact' as const] }
    let pa: Promise<void> = Promise.resolve()
    let pb: Promise<void> = Promise.resolve()
    await act(async () => {
      pa = result.current.saveSettings(a)
      pb = result.current.saveSettings(b)
    })
    expect(order).toEqual(['start:Account'])
    release()
    await act(async () => {
      await Promise.all([pa, pb])
    })
    expect(order).toEqual(['start:Account', 'end', 'start:Contact', 'end'])
    expect(calls.length).toBeGreaterThan(0)
  })

  it('失敗したら読み直して、理由を例外で返す', async () => {
    const { result, qc } = setup({ settings: null, run: null }, (p) => (p.endsWith('/sync-settings') ? { status: 403, json: { error: 'forbidden' } } : okFetch(p)))
    await waitFor(() => expect(result.current.catalogs).not.toBeNull())
    const spy = vi.spyOn(qc, 'invalidateQueries')
    await expect(act(async () => result.current.saveSettings({ ...result.current.effective, objects: ['Account'] }))).rejects.toThrow('forbidden')
    expect(spy).toHaveBeenCalledWith({ queryKey: crmQueryKeys.sfSyncSettings(SPACE) })
  })
})

describe('useSfSync の保存の結果と予行の開始条件', () => {
  const failSave = (p: string) => (p.endsWith('/sync-settings') ? { status: 403, json: { error: 'forbidden' } } : okFetch(p))
  const saved = { direction: 'import', objects: ['Account'], field_map: { Account: ['Name'] }, conflict_winner: 'salesforce', state: 'unconfirmed' }

  it('保存に失敗したら、そのあとの予行は始めない（古い設定のまま動かさない）。理由は saveError に残る', async () => {
    const { result, calls } = setup({ settings: saved, run: null }, failSave)
    await waitFor(() => expect(result.current.settings).not.toBeNull())
    await act(async () => {
      await result.current.saveSettings({ ...result.current.effective, objects: ['Contact'], fieldMap: { Contact: ['LastName'] } }).catch(() => {})
    })
    expect(result.current.saveError).toBe('forbidden')
    await expect(act(async () => result.current.startDryRun())).rejects.toThrow('forbidden')
    expect(calls.some((c) => c.path.endsWith('/dry-run'))).toBe(false)
  })

  it('保存の最中は saving。終われば false', async () => {
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => (release = r))
    const { result } = setup({ settings: saved, run: null }, okFetch)
    await waitFor(() => expect(result.current.settings).not.toBeNull())
    const orig = globalThis.fetch
    vi.stubGlobal('fetch', async (path: string, init: unknown) => {
      if (path.endsWith('/sync-settings')) await gate
      return (orig as unknown as (p: string, i: unknown) => Promise<Response>)(path, init)
    })
    let p: Promise<void> = Promise.resolve()
    await act(async () => {
      p = result.current.saveSettings({ ...result.current.effective, objects: ['Contact'], fieldMap: { Contact: ['LastName'] } })
    })
    expect(result.current.saving).toBe(true)
    release()
    await act(async () => {
      await p
    })
    expect(result.current.saving).toBe(false)
    expect(result.current.saveError).toBeNull()
  })

  it('失敗のあとで保存し直して成功すれば、予行を始められる', async () => {
    let fail = true
    const { result, calls } = setup({ settings: saved, run: null }, (p) => (p.endsWith('/sync-settings') && fail ? { status: 500, json: { error: 'save_failed' } } : okFetch(p)))
    await waitFor(() => expect(result.current.settings).not.toBeNull())
    const next = { ...result.current.effective, objects: ['Contact' as const], fieldMap: { Contact: ['LastName'] } }
    await act(async () => {
      await result.current.saveSettings(next).catch(() => {})
    })
    expect(result.current.saveError).toBe('save_failed')
    fail = false
    await act(async () => {
      await result.current.saveSettings(next)
    })
    expect(result.current.saveError).toBeNull()
    await act(async () => {
      await result.current.startDryRun()
    })
    expect(calls.some((c) => c.path.endsWith('/dry-run'))).toBe(true)
  })
})

describe('useSfSync の接続の取り違え防止', () => {
  it('最後の予行は、いまの接続の組織（sf_org_id）で絞って読む（旧組織の結果を出さない）', async () => {
    const { mock, result } = setup({ settings: null, run: null }, okFetch)
    await waitFor(() => expect(result.current.isPending).toBe(false))
    const runsCall = mock.calls.find((c) => c.table === 'crm_sf_sync_runs')!
    const eqs = runsCall.ops.filter((o) => o.op === 'eq').map((o) => o.args)
    expect(eqs).toContainEqual(['sf_org_id', SF_ORG])
  })

  it('キャッシュのキーに組織 ID が入る（つなぎ直して組織が変わったら別の入れ物になる）', () => {
    expect(crmQueryKeys.sfSyncLastRun(SPACE, SF_ORG)).not.toEqual(crmQueryKeys.sfSyncLastRun(SPACE, '00D000000000099EAA'))
    expect(crmQueryKeys.sfFields(SPACE, SF_ORG)).not.toEqual(crmQueryKeys.sfFields(SPACE, '00D000000000099EAA'))
  })
})

describe('runPollInterval（読み直しの間隔）', () => {
  const NOW = Date.parse('2026-12-10T12:00:00+09:00')
  const run = (state: string, heartbeat_at: string | null) => ({ state, heartbeat_at }) as never

  it('動いている間は 3 秒ごと', () => {
    expect(runPollInterval(run('running', new Date(NOW - 30_000).toISOString()), NOW)).toBe(3000)
    expect(runPollInterval(run('queued', null), NOW)).toBe(3000)
  })

  it('心拍が止まった実行は読み直さない（止まった予行で 3 秒ごとに問い合わせ続けない）', () => {
    expect(runPollInterval(run('running', new Date(NOW - 11 * 60_000).toISOString()), NOW)).toBe(false)
  })

  it('終わった実行・記録なしも読み直さない', () => {
    expect(runPollInterval(run('done', null), NOW)).toBe(false)
    expect(runPollInterval(null, NOW)).toBe(false)
  })
})

describe('useSfSync の予行', () => {
  it('設定が未保存なら先に既定を保存してから始め、押した瞬間に「待っている」を出す', async () => {
    // 本物ではサーバーが記録を作ってから 202 を返す。読み直しで消えないよう、記録のある状態を真似る
    const db: Db = { settings: null, run: null }
    const { result, calls, qc } = setup(db, (path) => {
      if (path.endsWith('/dry-run')) {
        db.run = { id: 'run-1', mode: 'dry', state: 'queued', counts: {}, stop_reason: null, created_at: 'x', started_at: null, finished_at: null }
      }
      return okFetch(path)
    })
    await waitFor(() => expect(result.current.catalogs).not.toBeNull())
    await act(async () => {
      await result.current.startDryRun()
    })
    const paths = calls.map((c) => c.path.split('/').pop())
    expect(paths.indexOf('sync-settings')).toBeLessThan(paths.indexOf('dry-run'))
    expect(qc.getQueryData<{ id: string; state: string }>(crmQueryKeys.sfSyncLastRun(SPACE, SF_ORG))).toMatchObject({ id: 'run-1', state: 'queued' })
  })

  it('動いている間は running。止まったら false', async () => {
    const { result } = setup({ settings: null, run: { id: 'r', mode: 'dry', state: 'running', counts: {}, stop_reason: null, created_at: 'x', started_at: null, finished_at: null } }, okFetch)
    await waitFor(() => expect(result.current.running).toBe(true))
  })

  it('心拍が 10 分以上止まった running は、動いているものにしない（画面から押し直せる）', async () => {
    const old = new Date(Date.now() - 11 * 60 * 1000).toISOString()
    const { result } = setup({ settings: null, run: { id: 'r', mode: 'dry', state: 'running', heartbeat_at: old, counts: {}, stop_reason: null, created_at: 'x', started_at: null, finished_at: null } }, okFetch)
    await waitFor(() => expect(result.current.lastRun).not.toBeNull())
    expect(result.current.running).toBe(false)
    expect(result.current.stale).toBe(true)
  })

  it('心拍が新しい running は running のまま', async () => {
    const fresh = new Date(Date.now() - 30 * 1000).toISOString()
    const { result } = setup({ settings: null, run: { id: 'r', mode: 'dry', state: 'running', heartbeat_at: fresh, counts: {}, stop_reason: null, created_at: 'x', started_at: null, finished_at: null } }, okFetch)
    await waitFor(() => expect(result.current.running).toBe(true))
    expect(result.current.stale).toBe(false)
  })

  it('すでに実行中（409）は例外で返し、最後の予行を読み直す', async () => {
    const { result, qc } = setup({ settings: { direction: 'import', objects: ['Account'], field_map: { Account: ['Name'] }, conflict_winner: 'salesforce', state: 'unconfirmed' }, run: null }, (p) =>
      p.endsWith('/dry-run') ? { status: 409, json: { error: 'already_running' } } : okFetch(p),
    )
    await waitFor(() => expect(result.current.settings).not.toBeNull())
    const spy = vi.spyOn(qc, 'invalidateQueries')
    await expect(act(async () => result.current.startDryRun())).rejects.toThrow('already_running')
    expect(spy).toHaveBeenCalledWith({ queryKey: crmQueryKeys.sfSyncLastRun(SPACE, SF_ORG) })
  })
})

const SAVED = { direction: 'import', objects: ['Account'], field_map: { Account: ['Name'] }, conflict_winner: 'salesforce' }
const doneDry = (over: Record<string, unknown> = {}) => ({
  id: 'dry-9', mode: 'dry', state: 'done', heartbeat_at: null, started_at: null, finished_at: null, stop_reason: null,
  created_at: new Date().toISOString(),
  counts: { sfTotal: 1, checked: 1, truncated: false, create: 1, rewrite: 0, csvRewrite: 0, same: 0, deleted: 0, unmappable: 0, ownerUnmapped: 0, unresolvedRefs: 0 },
  ...over,
})

describe('useSfSync の確定の状態（PR21b）', () => {
  it('設定の行から確定の状態を読む（確定した予行・時刻・止まった時刻・間隔）', async () => {
    const { result, mock } = setup(
      { settings: { ...SAVED, state: 'confirmed', approved_run_id: 'dry-1', approved_at: '2026-12-13T10:00:00+09:00', paused_at: null, sync_interval_minutes: 15 }, run: null },
      okFetch,
    )
    await waitFor(() => expect(result.current.approval).not.toBeNull())
    expect(result.current.approval).toMatchObject({ state: 'confirmed', approvedRunId: 'dry-1', intervalMinutes: 15 })
    const settingsCall = mock.calls.find((c) => c.table === 'crm_sf_sync_settings')!
    expect(String(opArgs(settingsCall, 'select')?.[0])).toContain('approved_run_id')
  })

  it('設定が未保存なら approval は null', async () => {
    const { result } = setup({ settings: null, run: null }, okFetch)
    await waitFor(() => expect(result.current.isPending).toBe(false))
    expect(result.current.approval).toBeNull()
  })

  it('設定を変えた瞬間に「未確定」にする（サーバーも変えたら確定を外す）', async () => {
    const { result } = setup({ settings: { ...SAVED, state: 'confirmed', approved_run_id: 'dry-1' }, run: null }, okFetch)
    await waitFor(() => expect(result.current.approval?.state).toBe('confirmed'))
    await act(async () => {
      await result.current.saveSettings({ ...result.current.effective, fieldMap: { Account: ['Name', 'Phone'] } })
    })
    expect(result.current.approval).toMatchObject({ state: 'unconfirmed', approvedRunId: null })
  })
})

describe('useSfSync の確定（PR21b）', () => {
  it('予行の id を送って確定し、押した瞬間に「確定済み」にする', async () => {
    // 本物ではサーバーが確定してから 200 を返す。読み直しで戻らないよう、確定後の行を真似る
    const db: Db = { settings: { ...SAVED, state: 'unconfirmed' }, run: doneDry() }
    const { result, calls } = setup(db, (p) => {
      if (p.endsWith('/confirm')) db.settings = { ...SAVED, state: 'confirmed', approved_run_id: 'dry-9', approved_at: '2026-12-13T12:00:00+09:00' }
      return okFetch(p)
    })
    await waitFor(() => expect(result.current.lastRun?.id).toBe('dry-9'))
    await waitFor(() => expect(result.current.approval?.state).toBe('unconfirmed'))
    await act(async () => {
      await result.current.confirm('dry-9')
    })
    expect(calls.find((c) => c.path === '/api/crm/salesforce/confirm')?.body).toEqual({ spaceId: SPACE, runId: 'dry-9' })
    await waitFor(() => expect(result.current.approval).toMatchObject({ state: 'confirmed', approvedRunId: 'dry-9' }))
  })

  it('断られたら理由を例外で返し、設定を読み直す', async () => {
    const { result, qc } = setup({ settings: { ...SAVED, state: 'unconfirmed' }, run: doneDry() }, (p) =>
      p.endsWith('/confirm') ? { status: 409, json: { error: 'not_confirmable' } } : okFetch(p),
    )
    await waitFor(() => expect(result.current.approval).not.toBeNull())
    const spy = vi.spyOn(qc, 'invalidateQueries')
    await expect(act(async () => result.current.confirm('dry-9'))).rejects.toThrow('not_confirmable')
    expect(spy).toHaveBeenCalledWith({ queryKey: crmQueryKeys.sfSyncSettings(SPACE) })
  })
})

describe('useSfSync の今すぐ同期と最後の同期（PR21b）', () => {
  it('最後の同期は mode=apply を、いまの組織で絞って読む', async () => {
    const apply = { id: 'a1', mode: 'apply', state: 'done', heartbeat_at: null, started_at: null, finished_at: null, counts: { created: 1, updated: 0, unchanged: 0 }, stop_reason: null, created_at: 'x' }
    const { result, mock } = setup({ settings: { ...SAVED, state: 'confirmed' }, run: doneDry(), apply }, okFetch)
    await waitFor(() => expect(result.current.lastApply?.id).toBe('a1'))
    expect(result.current.lastRun?.id).toBe('dry-9')
    const applyCall = mock.calls.find((c) => c.table === 'crm_sf_sync_runs' && c.ops.some((o) => o.op === 'eq' && o.args[1] === 'apply'))!
    const eqs = applyCall.ops.filter((o) => o.op === 'eq').map((o) => o.args)
    expect(eqs).toContainEqual(['sf_org_id', SF_ORG])
    expect(eqs).toContainEqual(['space_id', SPACE])
  })

  it('押すと sync-now を呼び、押した瞬間に「待っている」を出す', async () => {
    const db: Db = { settings: { ...SAVED, state: 'confirmed' }, run: null, apply: null }
    const { result, calls, qc } = setup(db, (p) => {
      if (p.endsWith('/sync-now')) db.apply = { id: 'apply-1', mode: 'apply', state: 'queued', counts: {}, stop_reason: null, created_at: 'x', started_at: null, finished_at: null, heartbeat_at: null }
      return okFetch(p)
    })
    await waitFor(() => expect(result.current.approval?.state).toBe('confirmed'))
    await act(async () => {
      await result.current.startSyncNow()
    })
    expect(calls.find((c) => c.path === '/api/crm/salesforce/sync-now')?.body).toEqual({ spaceId: SPACE })
    expect(qc.getQueryData<{ id: string; state: string }>(crmQueryKeys.sfSyncLastApply(SPACE, SF_ORG))).toMatchObject({ id: 'apply-1', state: 'queued' })
    await waitFor(() => expect(result.current.applyRunning).toBe(true))
  })

  it('すでに実行中（409）は例外で返し、最後の同期を読み直す', async () => {
    const { result, qc } = setup({ settings: { ...SAVED, state: 'confirmed' }, run: null }, (p) =>
      p.endsWith('/sync-now') ? { status: 409, json: { error: 'already_running' } } : okFetch(p),
    )
    await waitFor(() => expect(result.current.approval).not.toBeNull())
    const spy = vi.spyOn(qc, 'invalidateQueries')
    await expect(act(async () => result.current.startSyncNow())).rejects.toThrow('already_running')
    expect(spy).toHaveBeenCalledWith({ queryKey: crmQueryKeys.sfSyncLastApply(SPACE, SF_ORG) })
  })

  it('同期が動いている間に終わったら、設定（止まったかどうか）を読み直す', async () => {
    const db: Db = {
      settings: { ...SAVED, state: 'confirmed' },
      run: null,
      apply: { id: 'a1', mode: 'apply', state: 'running', heartbeat_at: new Date().toISOString(), counts: {}, stop_reason: null, created_at: 'x', started_at: null, finished_at: null },
    }
    const { result, qc } = setup(db, okFetch)
    await waitFor(() => expect(result.current.applyRunning).toBe(true))
    const spy = vi.spyOn(qc, 'invalidateQueries')
    db.apply = { ...db.apply!, state: 'stopped', stop_reason: 'safety_valve' }
    db.settings = { ...SAVED, state: 'paused', paused_at: '2026-12-13T10:00:00+09:00' }
    await act(async () => {
      await qc.invalidateQueries({ queryKey: crmQueryKeys.sfSyncLastApply(SPACE, SF_ORG) })
    })
    await waitFor(() => expect(result.current.applyRunning).toBe(false))
    await waitFor(() => expect(spy).toHaveBeenCalledWith({ queryKey: crmQueryKeys.sfSyncSettings(SPACE) }))
    await waitFor(() => expect(result.current.approval?.state).toBe('paused'))
  })
})
