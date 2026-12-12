import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest, NextResponse } from 'next/server'

/**
 * POST /api/crm/salesforce/{confirm,sync-now}（PR21b）
 * 共通: 設定なし 503 / Origin 403 / Bearer 401 / 未ログイン 401 / MFA / 不正 body 400 / 権限 404・403（予行のルートと同じ入口）
 */

const SPACE = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const CONN = '55555555-5555-4555-8555-555555555555'
const USER = '33333333-3333-4333-8333-333333333333'
const RUN = '44444444-4444-4444-8444-444444444444'
const APP = 'https://app.example.com'

const userRpc = vi.fn()
const userClient = {
  tag: 'user-client',
  auth: { getUser: vi.fn() },
  rpc: (...a: unknown[]) => userRpc(...a),
}
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => userClient) }))

const mfaGuardMock = vi.fn()
vi.mock('@/lib/auth/apiMfaGuard', () => ({ mfaGuardResponse: (...a: unknown[]) => mfaGuardMock(...a) }))

const checkPermMock = vi.fn()
vi.mock('@/lib/crm/sf/routeConfig', async (orig) => {
  const actual = await orig<typeof import('@/lib/crm/sf/routeConfig')>()
  return { ...actual, checkSfPermission: (...a: unknown[]) => checkPermMock(...a) }
})

const connRepo = { read: vi.fn() }
vi.mock('@/lib/crm/sf/tokenStore', async (orig) => {
  const actual = await orig<typeof import('@/lib/crm/sf/tokenStore')>()
  return { ...actual, supabaseSfConnRepo: () => connRepo }
})

const runSyncMock = vi.fn<(...a: unknown[]) => Promise<void>>(async () => {})
vi.mock('@/lib/crm/sf-sync/sync', async (orig) => {
  const actual = await orig<typeof import('@/lib/crm/sf-sync/sync')>()
  return { ...actual, runSync: (...a: unknown[]) => runSyncMock(...a) }
})
const createSyncDepsMock = vi.fn((...a: unknown[]) => (void a, { tag: 'sync-deps' }))
vi.mock('@/lib/crm/sf-sync/syncDeps', () => ({ createSyncDeps: (...a: unknown[]) => createSyncDepsMock(...a) }))

const mockAfter = vi.fn((task: () => unknown) => task())
vi.mock('next/server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('next/server')>()
  return { ...actual, after: (task: () => unknown) => mockAfter(task) }
})

const admin = {
  settings: [{ state: 'confirmed' }] as unknown[],
  insertResult: { data: [{ id: RUN }], error: null } as { data: unknown; error: { code?: string } | null },
  writes: [] as Array<{ table: string; op: string; payload?: unknown }>,
}
const createAdminMock = vi.fn()
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: (...a: unknown[]) => createAdminMock(...a) }))

const confirmRoute = await import('@/app/api/crm/salesforce/confirm/route')
const syncNowRoute = await import('@/app/api/crm/salesforce/sync-now/route')

const routes = {
  confirm: { POST: confirmRoute.POST, path: 'confirm' },
  'sync-now': { POST: syncNowRoute.POST, path: 'sync-now' },
} as const
type RouteName = keyof typeof routes

function call(name: RouteName, body: unknown, opts: { origin?: string | null; authorization?: string } = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (opts.origin !== null) headers.origin = opts.origin ?? APP
  if (opts.authorization) headers.authorization = opts.authorization
  return routes[name].POST(new NextRequest(`${APP}/api/crm/salesforce/${routes[name].path}`, { method: 'POST', headers, body: JSON.stringify(body) }))
}
const bodyFor = (name: RouteName) => (name === 'confirm' ? { spaceId: SPACE, runId: RUN } : { spaceId: SPACE })

function adminClient() {
  const record = (table: string, op: string, payload?: unknown) => admin.writes.push({ table, op, payload })
  return {
    from: (table: string) => {
      const b: Record<string, unknown> = {}
      for (const op of ['select', 'eq', 'in', 'lt', 'order', 'limit']) b[op] = () => b
      b.insert = (payload: unknown) => {
        record(table, 'insert', payload)
        return { select: () => Promise.resolve(admin.insertResult) }
      }
      b.update = (payload: unknown) => {
        record(table, 'update', payload)
        const upd: Record<string, unknown> = {}
        for (const op of ['eq', 'in', 'lt']) upd[op] = () => upd
        upd.select = () => Promise.resolve({ data: [], error: null })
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
  userRpc.mockResolvedValue({ data: null, error: null })
  admin.settings = [{ state: 'confirmed' }]
  admin.insertResult = { data: [{ id: RUN }], error: null }
  admin.writes = []
  createAdminMock.mockImplementation(() => adminClient())
  connRepo.read.mockResolvedValue({ spaceId: SPACE, connId: CONN, status: 'active', sfOrgId: '00D000000000062EAA' })
})

describe.each(Object.keys(routes) as RouteName[])('共通の入口: %s', (name) => {
  it('設定が無ければ 503', async () => {
    delete process.env.OAUTH_STATE_SECRET
    expect((await call(name, bodyFor(name))).status).toBe(503)
  })

  it.each([[null], ['https://evil.example.com']])('Origin=%s は 403。本人確認もしない', async (origin) => {
    const res = await call(name, bodyFor(name), { origin })
    expect(res.status).toBe(403)
    expect(userClient.auth.getUser).not.toHaveBeenCalled()
  })

  it('Bearer は 401（Cookie だけを受ける）', async () => {
    const res = await call(name, bodyFor(name), { authorization: 'Bearer abc.def.ghi' })
    expect(res.status).toBe(401)
    expect(userClient.auth.getUser).not.toHaveBeenCalled()
    expect(createAdminMock).not.toHaveBeenCalled()
    expect(userRpc).not.toHaveBeenCalled()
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
    expect((await call(name, bodyFor(name))).status).toBe(403)
    expect(checkPermMock).toHaveBeenCalledWith(userClient, SPACE)
    checkPermMock.mockResolvedValue({ ok: false, reason: 'failed' })
    expect((await call(name, bodyFor(name))).status).toBe(500)
    expect(createAdminMock).not.toHaveBeenCalled()
    expect(userRpc).not.toHaveBeenCalled()
  })

  it('応答はキャッシュさせない', async () => {
    expect((await call(name, bodyFor(name))).headers.get('cache-control')).toContain('no-store')
  })
})

describe('POST confirm', () => {
  it('本人のクライアントで rpc_crm_sf_confirm を呼ぶ（admin クライアントは使わない）', async () => {
    const res = await call('confirm', { spaceId: SPACE, runId: RUN })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
    expect(userRpc).toHaveBeenCalledWith('rpc_crm_sf_confirm', { p_space: SPACE, p_run: RUN })
    expect(createAdminMock).not.toHaveBeenCalled()
  })

  it.each([[{ spaceId: SPACE }], [{ spaceId: SPACE, runId: 'x' }], [{ spaceId: SPACE, runId: 5 }]])('runId が UUID でなければ 400（関数を呼ばない）: %j', async (body) => {
    const res = await call('confirm', body)
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ error: 'invalid_body' })
    expect(userRpc).not.toHaveBeenCalled()
  })

  it.each([
    ['42501', 403, 'forbidden'],
    ['22023', 409, 'not_confirmable'],
    ['P0002', 404, 'not_found'],
    ['XX000', 500, 'failed'],
  ])('関数のエラー %s → %i %s（内部のメッセージは返さない）', async (code, status, error) => {
    userRpc.mockResolvedValue({ data: null, error: { code, message: 'internal detail' } })
    const res = await call('confirm', { spaceId: SPACE, runId: RUN })
    expect(res.status).toBe(status)
    const json = await res.json()
    expect(json.error).toBe(error)
    expect(JSON.stringify(json)).not.toContain('internal detail')
  })
})

describe('POST sync-now', () => {
  it('apply の run（queued・接続を固定・要求した人つき）を作って 202 を返し、after で runSync を動かす', async () => {
    const res = await call('sync-now', { spaceId: SPACE })
    expect(res.status).toBe(202)
    expect(await res.json()).toEqual({ runId: RUN })
    const inserts = admin.writes.filter((w) => w.op === 'insert')
    expect(inserts).toHaveLength(1)
    expect(inserts[0]).toMatchObject({
      table: 'crm_sf_sync_runs',
      payload: { space_id: SPACE, org_id: ORG, mode: 'apply', state: 'queued', requested_by: USER, conn_id: CONN, sf_org_id: '00D000000000062EAA' },
    })
    expect(mockAfter).toHaveBeenCalledTimes(1)
    expect(runSyncMock).toHaveBeenCalledTimes(1)
    expect(runSyncMock.mock.calls[0][1]).toEqual({ runId: RUN, spaceId: SPACE })
    expect(admin.writes.every((w) => w.table === 'crm_sf_sync_runs')).toBe(true)
  })

  it('裏の処理は経路 connector・操作した人つきの admin クライアントで動かす', async () => {
    await call('sync-now', { spaceId: SPACE })
    expect(createAdminMock).toHaveBeenCalledWith({ channel: 'connector', actorUserId: USER })
    expect(createSyncDepsMock).toHaveBeenCalledTimes(1)
    // 書き込み用のクライアントは、許可した人（呼び出し側が渡す id）の名前・経路 connector で作る
    const makeApply = createSyncDepsMock.mock.calls[0][2] as (actor: string) => unknown
    makeApply('approver-1')
    expect(createAdminMock).toHaveBeenCalledWith({ channel: 'connector', actorUserId: 'approver-1' })
  })

  it('確定していなければ（unconfirmed・paused・設定なし）409 not_confirmed。run は作らない', async () => {
    for (const settings of [[{ state: 'unconfirmed' }], [{ state: 'paused' }], []]) {
      admin.settings = settings
      const res = await call('sync-now', { spaceId: SPACE })
      expect(res.status).toBe(409)
      expect(await res.json()).toEqual({ error: 'not_confirmed' })
    }
    expect(admin.writes.filter((w) => w.op === 'insert')).toHaveLength(0)
    expect(runSyncMock).not.toHaveBeenCalled()
  })

  it('接続が無い・再接続が必要なら 409', async () => {
    connRepo.read.mockResolvedValue(null)
    expect(await (await call('sync-now', { spaceId: SPACE })).json()).toEqual({ error: 'not_connected' })
    connRepo.read.mockResolvedValue({ spaceId: SPACE, status: 'needs_reauth' })
    expect(await (await call('sync-now', { spaceId: SPACE })).json()).toEqual({ error: 'needs_reauth' })
    expect(runSyncMock).not.toHaveBeenCalled()
  })

  it('同時に動いている run があれば（23505）409 already_running。動かさない', async () => {
    admin.insertResult = { data: null, error: { code: '23505' } }
    const res = await call('sync-now', { spaceId: SPACE })
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'already_running' })
    expect(runSyncMock).not.toHaveBeenCalled()
  })

  it('記録の作成の別のエラーは 500', async () => {
    admin.insertResult = { data: null, error: { code: 'XX000' } }
    expect((await call('sync-now', { spaceId: SPACE })).status).toBe(500)
    expect(runSyncMock).not.toHaveBeenCalled()
  })

  it('止まったまま残った古い実行（10 分以上動いていない）を abandoned にしてから作る', async () => {
    await call('sync-now', { spaceId: SPACE })
    const order = admin.writes.map((w) => w.op)
    expect(admin.writes[0]).toMatchObject({ table: 'crm_sf_sync_runs', op: 'update', payload: { state: 'abandoned', stop_reason: 'heartbeat_lost' } })
    expect(order.indexOf('update')).toBeLessThan(order.indexOf('insert'))
  })

  it('runSync が落ちても after の外へ投げない', async () => {
    runSyncMock.mockRejectedValueOnce(new Error('boom'))
    mockAfter.mockImplementationOnce((task: () => unknown) => {
      void task()
    })
    const res = await call('sync-now', { spaceId: SPACE })
    expect(res.status).toBe(202)
  })
})
