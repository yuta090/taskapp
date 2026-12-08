import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest, NextResponse } from 'next/server'

/**
 * POST /api/crm/salesforce/disconnect
 * 確認は connect と同じ。行を消してから revoke。revoke の失敗は revoked:false で返す。
 */

const SPACE = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const USER = '33333333-3333-4333-8333-333333333333'
const APP = 'https://app.example.com'

const userClient = { tag: 'user-client', auth: { getUser: vi.fn() } }
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => userClient) }))

const mfaGuardMock = vi.fn()
vi.mock('@/lib/auth/apiMfaGuard', () => ({
  mfaGuardResponse: (...a: unknown[]) => mfaGuardMock(...a),
}))

const checkPermMock = vi.fn()
vi.mock('@/lib/crm/sf/routeConfig', async (orig) => {
  const actual = await orig<typeof import('@/lib/crm/sf/routeConfig')>()
  return { ...actual, checkSfPermission: (...a: unknown[]) => checkPermMock(...a) }
})

vi.mock('@/lib/integrations/token-crypto', () => ({
  encryptToken: vi.fn(async (p: string) => `enc(${p})`),
  decryptToken: vi.fn(async (e: string) => e.replace(/^enc\((.*)\)$/, '$1')),
}))

const db = {
  existing: null as Record<string, unknown> | null,
  deleteCount: 1,
  deleteError: null as { code: string } | null,
}
const createAdminMock = vi.fn()
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: (...a: unknown[]) => createAdminMock(...a),
}))

const fetchMock = vi.fn()
vi.stubGlobal('fetch', (...a: unknown[]) => fetchMock(...a))

const { POST } = await import('@/app/api/crm/salesforce/disconnect/route')

function call(body: unknown, opts: { origin?: string | null } = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (opts.origin !== null) headers.origin = opts.origin ?? APP
  return POST(
    new NextRequest(`${APP}/api/crm/salesforce/disconnect`, { method: 'POST', headers, body: JSON.stringify(body) }),
  )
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
  db.existing = {
    conn_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    space_id: SPACE,
    org_id: ORG,
    sf_org_id: '00D000000000062EAA',
    sf_user_id: '005A0000000abcDIAQ',
    instance_url: 'https://acme.my.salesforce.com',
    login_host: 'login.salesforce.com',
    refresh_token_encrypted: 'enc(RT-secret)',
    status: 'active',
    last_error_code: null,
    connected_by: USER,
  }
  db.deleteCount = 1
  db.deleteError = null
  createAdminMock.mockImplementation(() => ({
    from: (t: string) => {
      if (t !== 'crm_sf_connections') throw new Error(`unexpected table ${t}`)
      return {
        select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: db.existing, error: null }) }) }),
        delete: () => {
          // space_id・conn_id・token_version と、eq がいくつ続いても受ける
          const chain: { eq: () => typeof chain; select: () => Promise<unknown> } = {
            eq: () => chain,
            select: async () => ({
              data: db.deleteCount > 0 ? [{ space_id: SPACE }] : [],
              error: db.deleteError,
            }),
          }
          return chain
        },
      }
    },
  }))
  fetchMock.mockResolvedValue(new Response('{}', { status: 200 }))
})

describe('POST /api/crm/salesforce/disconnect', () => {
  it('設定が無ければ 503', async () => {
    delete process.env.OAUTH_STATE_SECRET
    const res = await call({ spaceId: SPACE })
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ error: 'not_configured' })
  })

  it.each([[null], ['https://evil.example.com']])('Origin=%s は 403', async (origin) => {
    const res = await call({ spaceId: SPACE }, { origin })
    expect(res.status).toBe(403)
    expect(userClient.auth.getUser).not.toHaveBeenCalled()
  })

  it('未ログインは 401', async () => {
    userClient.auth.getUser.mockResolvedValue({ data: { user: null }, error: null })
    expect((await call({ spaceId: SPACE })).status).toBe(401)
  })

  it('MFA で止まるとその応答を返す', async () => {
    mfaGuardMock.mockResolvedValue(NextResponse.json({ error: 'mfa_required' }, { status: 403 }))
    const res = await call({ spaceId: SPACE })
    expect(res.status).toBe(403)
    expect(createAdminMock).not.toHaveBeenCalled()
  })

  it.each([[{ spaceId: 'x' }], [{}], [null]])('不正な body %j は 400', async (body) => {
    const res = await call(body)
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'invalid_body' })
  })

  it('space が無ければ 404、権限が無ければ 403（本人のクライアントで確認）。行には触れない', async () => {
    checkPermMock.mockResolvedValue({ ok: false, reason: 'not_found' })
    expect((await call({ spaceId: SPACE })).status).toBe(404)
    checkPermMock.mockResolvedValue({ ok: false, reason: 'forbidden' })
    const res = await call({ spaceId: SPACE })
    expect(res.status).toBe(403)
    expect(checkPermMock).toHaveBeenCalledWith(userClient, SPACE)
    expect(createAdminMock).not.toHaveBeenCalled()
  })

  it('権限確認の読み込み失敗は 500 failed（404 にしない）。行には触れない', async () => {
    checkPermMock.mockResolvedValue({ ok: false, reason: 'failed' })
    const res = await call({ spaceId: SPACE })
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: 'failed' })
    expect(createAdminMock).not.toHaveBeenCalled()
  })

  it('成功: 200 {ok:true, revoked:true}。admin は channel app・本人で作り、revoke は本文で送る', async () => {
    const res = await call({ spaceId: SPACE })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, revoked: true })
    expect(createAdminMock).toHaveBeenCalledWith({ channel: 'app', actorUserId: USER })
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('https://login.salesforce.com/services/oauth2/revoke')
    expect(url).not.toContain('RT-secret')
    expect(String(init.body)).toBe('token=RT-secret')
  })

  it('revoke が失敗しても 200 で revoked:false', async () => {
    fetchMock.mockResolvedValue(new Response('{}', { status: 400 }))
    const res = await call({ spaceId: SPACE })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, revoked: false })
  })

  it('つながっていなければ 404 not_connected', async () => {
    db.existing = null
    const res = await call({ spaceId: SPACE })
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'not_connected' })
  })

  it('読んだ後に行が変わっていれば 409 changed。revoke しない', async () => {
    db.deleteCount = 0
    const res = await call({ spaceId: SPACE })
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'changed' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('削除のエラーは 500 failed', async () => {
    db.deleteError = { code: 'XX000' }
    const res = await call({ spaceId: SPACE })
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: 'failed' })
  })
})
