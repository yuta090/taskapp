import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest, NextResponse } from 'next/server'

/**
 * POST /api/crm/salesforce/{fields,sync-settings,dry-run}（PR21a）
 * 共通: 設定なし 503 / Origin 403 / Bearer 401 / 未ログイン 401 / MFA / 不正 body 400 / 権限 404・403
 */

const SPACE = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const CONN = '55555555-5555-4555-8555-555555555555'
const USER = '33333333-3333-4333-8333-333333333333'
const RUN = '44444444-4444-4444-8444-444444444444'
const APP = 'https://app.example.com'

const userRpc = vi.fn()
const userDefs = { data: [] as unknown[], error: null as unknown }
const userClient = {
  tag: 'user-client',
  auth: { getUser: vi.fn() },
  rpc: (...a: unknown[]) => userRpc(...a),
  from: (table: string) => {
    if (table !== 'crm_custom_field_defs') throw new Error(`unexpected user table ${table}`)
    const b: Record<string, unknown> = {}
    b.select = () => b
    b.eq = () => b
    b.then = (r: (v: unknown) => void) => r(userDefs)
    return b
  },
}
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => userClient) }))

const mfaGuardMock = vi.fn()
vi.mock('@/lib/auth/apiMfaGuard', () => ({ mfaGuardResponse: (...a: unknown[]) => mfaGuardMock(...a) }))

const checkPermMock = vi.fn()
vi.mock('@/lib/crm/sf/routeConfig', async (orig) => {
  const actual = await orig<typeof import('@/lib/crm/sf/routeConfig')>()
  return { ...actual, checkSfPermission: (...a: unknown[]) => checkPermMock(...a) }
})

const getTokenMock = vi.fn<(...a: unknown[]) => unknown>()
vi.mock('@/lib/crm/sf/tokenStore', async (orig) => {
  const actual = await orig<typeof import('@/lib/crm/sf/tokenStore')>()
  return { ...actual, getSfAccessToken: (...a: unknown[]) => getTokenMock(...a), supabaseSfConnRepo: () => connRepo }
})
const connRepo = { read: vi.fn() }

const runDryRunMock = vi.fn<(...a: unknown[]) => Promise<void>>(async () => {})
vi.mock('@/lib/crm/sf-sync/dryRun', async (orig) => {
  const actual = await orig<typeof import('@/lib/crm/sf-sync/dryRun')>()
  return { ...actual, runDryRun: (...a: unknown[]) => runDryRunMock(...a), supabaseDryRunRepo: () => ({ tag: 'dry-repo' }) }
})

const mockAfter = vi.fn((task: () => unknown) => task())
vi.mock('next/server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('next/server')>()
  return { ...actual, after: (task: () => unknown) => mockAfter(task) }
})

vi.mock('@/lib/integrations/token-crypto', () => ({
  encryptToken: vi.fn(async (p: string) => `enc(${p})`),
  decryptToken: vi.fn(async (e: string) => e),
}))

// admin クライアント: 表ごとの結果と、書き込みの記録
const admin = {
  settings: [{ space_id: SPACE }] as unknown[],
  insertResult: { data: [{ id: RUN }], error: null } as { data: unknown; error: { code?: string } | null },
  writes: [] as Array<{ table: string; op: string; payload?: unknown }>,
}
const createAdminMock = vi.fn()
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: (...a: unknown[]) => createAdminMock(...a) }))

const fetchMock = vi.fn()
vi.stubGlobal('fetch', (...a: unknown[]) => fetchMock(...a))

const fieldsRoute = await import('@/app/api/crm/salesforce/fields/route')
const settingsRoute = await import('@/app/api/crm/salesforce/sync-settings/route')
const dryRunRoute = await import('@/app/api/crm/salesforce/dry-run/route')

const routes = {
  fields: { POST: fieldsRoute.POST, path: 'fields' },
  'sync-settings': { POST: settingsRoute.POST, path: 'sync-settings' },
  'dry-run': { POST: dryRunRoute.POST, path: 'dry-run' },
} as const
type RouteName = keyof typeof routes

function call(name: RouteName, body: unknown, opts: { origin?: string | null; authorization?: string } = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (opts.origin !== null) headers.origin = opts.origin ?? APP
  if (opts.authorization) headers.authorization = opts.authorization
  return routes[name].POST(new NextRequest(`${APP}/api/crm/salesforce/${routes[name].path}`, { method: 'POST', headers, body: JSON.stringify(body) }))
}

const validSettings = { spaceId: SPACE, direction: 'import', objects: ['Account', 'Contact'], fieldMap: { Account: ['Name'], Contact: ['LastName'] }, conflictWinner: 'salesforce' }
const bodyFor = (name: RouteName) => (name === 'sync-settings' ? validSettings : { spaceId: SPACE })

function adminClient() {
  const record = (table: string, op: string, payload?: unknown) => admin.writes.push({ table, op, payload })
  return {
    from: (table: string) => {
      const b: Record<string, unknown> = {}
      for (const op of ['select', 'eq', 'in', 'lt', 'order', 'limit']) b[op] = () => b
      b.maybeSingle = async () => ({ data: table === 'crm_sf_sync_settings' ? admin.settings[0] ?? null : null, error: null })
      b.insert = (payload: unknown) => {
        record(table, 'insert', payload)
        const ins: Record<string, unknown> = {}
        ins.select = () => Promise.resolve(admin.insertResult)
        return ins
      }
      b.update = (payload: unknown) => {
        record(table, 'update', payload)
        const upd: Record<string, unknown> = {}
        upd.eq = () => upd
        upd.in = () => upd
        upd.lt = () => upd
        upd.then = (r: (v: unknown) => void) => r({ data: null, error: null })
        return upd
      }
      b.then = (r: (v: unknown) => void) => r({ data: table === 'crm_sf_sync_settings' ? admin.settings : [], error: null })
      return b
    },
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  process.env.SF_CLIENT_ID = 'cid'
  process.env.SF_CLIENT_SECRET = 'csecret'
  process.env.SF_REDIRECT_URI = `${APP}/api/crm/salesforce/callback`
  process.env.OAUTH_STATE_SECRET = 'state-secret'
  userClient.auth.getUser.mockResolvedValue({ data: { user: { id: USER } }, error: null })
  mfaGuardMock.mockResolvedValue(null)
  checkPermMock.mockResolvedValue({ ok: true, orgId: ORG })
  userRpc.mockResolvedValue({ data: true, error: null })
  userDefs.data = []
  userDefs.error = null
  admin.settings = [{ space_id: SPACE }]
  admin.insertResult = { data: [{ id: RUN }], error: null }
  admin.writes = []
  createAdminMock.mockImplementation(() => adminClient())
  connRepo.read.mockResolvedValue({ spaceId: SPACE, connId: CONN, status: 'active', sfOrgId: '00D000000000062EAA' })
  getTokenMock.mockResolvedValue({ ok: true, accessToken: 'TOKEN', instanceUrl: 'https://acme.my.salesforce.com' })
  fetchMock.mockImplementation(async (url: string) => {
    if (String(url).includes('/describe')) {
      const obj = String(url).includes('/Contact/') ? 'Contact' : 'Account'
      const fields = obj === 'Account'
        ? [{ name: 'Id', label: 'ID', type: 'id' }, { name: 'Name', label: '取引先名', type: 'string' }, { name: 'Weird__c', label: '謎', type: 'string' }]
        : [{ name: 'LastName', label: '姓', type: 'string' }]
      return new Response(JSON.stringify({ fields }), { status: 200 })
    }
    return new Response('{}', { status: 404 })
  })
})

describe.each(Object.keys(routes) as RouteName[])('共通の入口: %s', (name) => {
  it('設定が無ければ 503', async () => {
    delete process.env.OAUTH_STATE_SECRET
    const res = await call(name, bodyFor(name))
    expect(res.status).toBe(503)
  })

  it.each([[null], ['https://evil.example.com']])('Origin=%s は 403。本人確認もしない', async (origin) => {
    const res = await call(name, bodyFor(name), { origin })
    expect(res.status).toBe(403)
    expect(userClient.auth.getUser).not.toHaveBeenCalled()
  })

  it('Bearer は 401（Cookie だけを受ける）。Cookie があっても Bearer を付けたら受けない', async () => {
    const res = await call(name, bodyFor(name), { authorization: 'Bearer abc.def.ghi' })
    expect(res.status).toBe(401)
    expect(userClient.auth.getUser).not.toHaveBeenCalled()
    expect(createAdminMock).not.toHaveBeenCalled()
  })

  it('未ログインは 401', async () => {
    userClient.auth.getUser.mockResolvedValue({ data: { user: null }, error: null })
    expect((await call(name, bodyFor(name))).status).toBe(401)
  })

  it('MFA で止まるとその応答を返し、何もしない', async () => {
    mfaGuardMock.mockResolvedValue(NextResponse.json({ error: 'mfa_required' }, { status: 403 }))
    const res = await call(name, bodyFor(name))
    expect(res.status).toBe(403)
    expect(createAdminMock).not.toHaveBeenCalled()
    expect(userRpc).not.toHaveBeenCalled()
  })

  it.each([[{ spaceId: 'x' }], [{}], [null]])('不正な body %j は 400', async (body) => {
    const res = await call(name, body)
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ error: 'invalid_body' })
  })

  it('space が無ければ 404、権限が無ければ 403、確認の失敗は 500（本人のクライアントで確認）', async () => {
    checkPermMock.mockResolvedValue({ ok: false, reason: 'not_found' })
    expect((await call(name, bodyFor(name))).status).toBe(404)
    checkPermMock.mockResolvedValue({ ok: false, reason: 'forbidden' })
    const res = await call(name, bodyFor(name))
    expect(res.status).toBe(403)
    expect(checkPermMock).toHaveBeenCalledWith(userClient, SPACE)
    checkPermMock.mockResolvedValue({ ok: false, reason: 'failed' })
    expect((await call(name, bodyFor(name))).status).toBe(500)
    expect(createAdminMock).not.toHaveBeenCalled()
  })

  it('応答はキャッシュさせない', async () => {
    const res = await call(name, bodyFor(name))
    expect(res.headers.get('cache-control')).toContain('no-store')
  })
})

describe('POST fields', () => {
  it('取引先・責任者の項目を、選べる・選べないに分けて返す（トークンは返さない）', async () => {
    userDefs.data = [{ api_name: 'Region__c', label: '地域', data_type: 'text', picklist_values: [], sort_order: 0 }]
    const res = await call('fields', { spaceId: SPACE })
    expect(res.status).toBe(200)
    const json = await res.json()
    const names = (json.fields.Account as Array<{ name: string; selectable: boolean }>).map((f) => [f.name, f.selectable])
    expect(names).toEqual([['Name', true], ['Weird__c', false]])
    expect(json.fields.Contact[0]).toMatchObject({ name: 'LastName', required: true })
    expect(JSON.stringify(json)).not.toContain('TOKEN')
  })

  it('取引先と責任者の describe は並べて取る（同時に 2 本走る）', async () => {
    let inflight = 0
    let max = 0
    const base = fetchMock.getMockImplementation() as (url: string) => Promise<Response>
    fetchMock.mockImplementation(async (url: string) => {
      inflight++
      max = Math.max(max, inflight)
      await new Promise((r) => setTimeout(r, 20))
      inflight--
      return base(url)
    })
    const res = await call('fields', { spaceId: SPACE })
    expect(res.status).toBe(200)
    expect(max).toBe(2)
  })

  it.each([
    ['not_connected', 409],
    ['needs_reauth', 409],
    ['temporary', 503],
    ['config_error', 503],
  ])('トークンが取れない（%s）→ %i', async (code, status) => {
    getTokenMock.mockResolvedValue({ ok: false, code })
    const res = await call('fields', { spaceId: SPACE })
    expect(res.status).toBe(status)
    expect(await res.json()).toEqual({ error: code })
  })

  it('SF の失敗は 502 と理由だけ。SF のエラー本文は返さない', async () => {
    fetchMock.mockResolvedValue(new Response('secret detail', { status: 500 }))
    const res = await call('fields', { spaceId: SPACE })
    expect(res.status).toBe(502)
    const text = JSON.stringify(await res.json())
    expect(text).toContain('server')
    expect(text).not.toContain('secret detail')
  })

  it('再接続の通知を付けた deps でトークンを取る', async () => {
    await call('fields', { spaceId: SPACE })
    const deps = getTokenMock.mock.calls[0][2] as { onNeedsReauth?: unknown; onConfigError?: unknown }
    expect(typeof deps.onNeedsReauth).toBe('function')
    expect(typeof deps.onConfigError).toBe('function')
  })
})

describe('POST sync-settings', () => {
  it('本人のクライアントで保存の関数を呼ぶ（引数は検査済みの値だけ）', async () => {
    const res = await call('sync-settings', validSettings)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, reset: true })
    expect(userRpc).toHaveBeenCalledWith('rpc_crm_sf_save_settings', {
      p_space: SPACE,
      p_direction: 'import',
      p_objects: ['Account', 'Contact'],
      p_field_map: { Account: ['Name'], Contact: ['LastName'] },
      p_conflict_winner: 'salesforce',
    })
    expect(createAdminMock).not.toHaveBeenCalled()
  })

  it('向きが取り込み以外・対象が不正なら 400（関数を呼ばない）', async () => {
    expect((await call('sync-settings', { ...validSettings, direction: 'both' })).status).toBe(400)
    expect((await call('sync-settings', { ...validSettings, objects: ['Lead'] })).status).toBe(400)
    expect(userRpc).not.toHaveBeenCalled()
  })

  it.each([
    ['42501', 403, 'forbidden'],
    ['22023', 400, 'invalid_body'],
    ['P0002', 409, 'not_connected'],
    ['XX000', 500, 'failed'],
  ])('関数のエラー %s → %i %s', async (code, status, error) => {
    userRpc.mockResolvedValue({ data: null, error: { code, message: 'internal detail' } })
    const res = await call('sync-settings', validSettings)
    expect(res.status).toBe(status)
    const json = await res.json()
    expect(json.error).toBe(error)
    expect(JSON.stringify(json)).not.toContain('internal detail')
  })
})

describe('POST dry-run', () => {
  it('実行の記録（queued）を作って 202 を返し、after で予行を動かす。データの表には書かない', async () => {
    const res = await call('dry-run', { spaceId: SPACE })
    expect(res.status).toBe(202)
    expect(await res.json()).toEqual({ runId: RUN })
    const inserts = admin.writes.filter((w) => w.op === 'insert')
    expect(inserts).toHaveLength(1)
    expect(inserts[0]).toMatchObject({ table: 'crm_sf_sync_runs', payload: { space_id: SPACE, org_id: ORG, mode: 'dry', state: 'queued', requested_by: USER, conn_id: CONN, sf_org_id: '00D000000000062EAA' } })
    expect(mockAfter).toHaveBeenCalledTimes(1)
    expect(runDryRunMock).toHaveBeenCalledTimes(1)
    expect(runDryRunMock.mock.calls[0][1]).toEqual({ runId: RUN, spaceId: SPACE })
    expect(admin.writes.every((w) => w.table === 'crm_sf_sync_runs')).toBe(true)
  })

  it('裏の処理は経路 connector・操作した人つきの admin クライアントで動かす', async () => {
    await call('dry-run', { spaceId: SPACE })
    expect(createAdminMock).toHaveBeenCalledWith({ channel: 'connector', actorUserId: USER })
  })

  it('同時に動いている予行があれば（23505）409 already_running。予行は動かさない', async () => {
    admin.insertResult = { data: null, error: { code: '23505' } }
    const res = await call('dry-run', { spaceId: SPACE })
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'already_running' })
    expect(runDryRunMock).not.toHaveBeenCalled()
  })

  it('記録の作成の別のエラーは 500', async () => {
    admin.insertResult = { data: null, error: { code: 'XX000' } }
    expect((await call('dry-run', { spaceId: SPACE })).status).toBe(500)
    expect(runDryRunMock).not.toHaveBeenCalled()
  })

  it('設定が保存されていなければ 409 no_settings', async () => {
    admin.settings = []
    const res = await call('dry-run', { spaceId: SPACE })
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'no_settings' })
    expect(admin.writes.filter((w) => w.op === 'insert')).toHaveLength(0)
  })

  it('接続が無い・再接続が必要なら 409', async () => {
    connRepo.read.mockResolvedValue(null)
    expect(await (await call('dry-run', { spaceId: SPACE })).json()).toEqual({ error: 'not_connected' })
    connRepo.read.mockResolvedValue({ spaceId: SPACE, status: 'needs_reauth' })
    expect(await (await call('dry-run', { spaceId: SPACE })).json()).toEqual({ error: 'needs_reauth' })
    expect(runDryRunMock).not.toHaveBeenCalled()
  })

  it('止まったまま残った古い実行（10 分以上動いていない）は abandoned にしてから作る', async () => {
    await call('dry-run', { spaceId: SPACE })
    const updates = admin.writes.filter((w) => w.op === 'update')
    expect(updates[0]).toMatchObject({ table: 'crm_sf_sync_runs', payload: { state: 'abandoned' } })
    const order = admin.writes.map((w) => w.op)
    expect(order.indexOf('update')).toBeLessThan(order.indexOf('insert'))
  })

  it('予行の getToken は再接続の通知つきの deps を使う', async () => {
    await call('dry-run', { spaceId: SPACE })
    const dryDeps = runDryRunMock.mock.calls[0][0] as { getToken: (s: string) => Promise<unknown> }
    await dryDeps.getToken(SPACE)
    const sfDeps = getTokenMock.mock.calls.at(-1)?.[2] as { onNeedsReauth?: unknown }
    expect(typeof sfDeps.onNeedsReauth).toBe('function')
  })
})
