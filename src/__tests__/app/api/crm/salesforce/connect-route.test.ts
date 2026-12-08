import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest, NextResponse } from 'next/server'
import { pkceChallengeOf, verifySfState } from '@/lib/crm/sf/oauthState'

/**
 * POST /api/crm/salesforce/connect
 * 確認の順: config → Origin → ログイン → MFA → body → 権限（本人のクライアント）。
 * 成功は 200 JSON {url}（302 にしない）＋ verifier の cookie。
 */

const SPACE = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const USER = '33333333-3333-4333-8333-333333333333'
const APP = 'https://app.example.com'
const REDIRECT = `${APP}/api/crm/salesforce/callback`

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

const { POST } = await import('@/app/api/crm/salesforce/connect/route')

function call(body: unknown, opts: { origin?: string | null; raw?: string } = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (opts.origin !== null) headers.origin = opts.origin ?? APP
  return POST(
    new NextRequest(`${APP}/api/crm/salesforce/connect`, {
      method: 'POST',
      headers,
      body: opts.raw ?? JSON.stringify(body),
    }),
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  process.env.SF_CLIENT_ID = 'cid'
  process.env.SF_CLIENT_SECRET = 'csecret'
  process.env.SF_REDIRECT_URI = REDIRECT
  process.env.OAUTH_STATE_SECRET = 'state-secret'
  userClient.auth.getUser.mockResolvedValue({ data: { user: { id: USER } }, error: null })
  mfaGuardMock.mockResolvedValue(null)
  checkPermMock.mockResolvedValue({ ok: true, orgId: ORG })
})

const good = { spaceId: SPACE, loginHost: 'login.salesforce.com' }

describe('POST /api/crm/salesforce/connect', () => {
  it('設定が無ければ 503 not_configured', async () => {
    delete process.env.SF_CLIENT_SECRET
    const res = await call(good)
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ error: 'not_configured' })
  })

  it.each([[null], ['https://evil.example.com'], ['null']])('Origin=%s は 403 でログイン確認の前に止まる', async (origin) => {
    const res = await call(good, { origin })
    expect(res.status).toBe(403)
    expect(userClient.auth.getUser).not.toHaveBeenCalled()
  })

  it('未ログインは 401', async () => {
    userClient.auth.getUser.mockResolvedValue({ data: { user: null }, error: null })
    const res = await call(good)
    expect(res.status).toBe(401)
    expect(checkPermMock).not.toHaveBeenCalled()
  })

  it('MFA で止まるとその応答を返し、権限確認へ進まない', async () => {
    mfaGuardMock.mockResolvedValue(NextResponse.json({ error: 'mfa_required' }, { status: 403 }))
    const res = await call(good)
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: 'mfa_required' })
    expect(mfaGuardMock).toHaveBeenCalledWith(userClient, { id: USER })
    expect(checkPermMock).not.toHaveBeenCalled()
  })

  it.each([
    ['evil.com'],
    ['x.my.salesforce.com.evil.com'],
    ['login.salesforce.com:443'],
    ['http://login.salesforce.com'],
    [''],
    [123],
  ])('不正な loginHost %s は 400 invalid_login_host', async (loginHost) => {
    const res = await call({ spaceId: SPACE, loginHost })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'invalid_login_host' })
    expect(checkPermMock).not.toHaveBeenCalled()
  })

  it.each([[{ spaceId: 'not-uuid', loginHost: 'login.salesforce.com' }], [{ loginHost: 'login.salesforce.com' }], [null]])(
    '不正な spaceId・body %j は 400 invalid_body',
    async (body) => {
      const res = await call(body)
      expect(res.status).toBe(400)
      expect(await res.json()).toEqual({ error: 'invalid_body' })
    },
  )

  it('JSON でない body は 400', async () => {
    const res = await call(null, { raw: '{not json' })
    expect(res.status).toBe(400)
  })

  it('space が見つからなければ 404、権限が無ければ 403。権限確認は本人のクライアントで呼ぶ', async () => {
    checkPermMock.mockResolvedValue({ ok: false, reason: 'not_found' })
    expect((await call(good)).status).toBe(404)
    checkPermMock.mockResolvedValue({ ok: false, reason: 'forbidden' })
    const res = await call(good)
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: 'forbidden' })
    expect(checkPermMock).toHaveBeenCalledWith(userClient, SPACE)
    expect(res.headers.get('set-cookie')).toBeNull()
  })

  it('権限確認の読み込み失敗は 500 failed（404 にしない）', async () => {
    checkPermMock.mockResolvedValue({ ok: false, reason: 'failed' })
    const res = await call(good)
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: 'failed' })
    expect(res.headers.get('set-cookie')).toBeNull()
  })

  it('成功: 200 JSON の url・cookie・state', async () => {
    const before = Date.now()
    const res = await call({ spaceId: SPACE, loginHost: 'Acme.My.Salesforce.com' })
    expect(res.status).toBe(200)
    const { url } = (await res.json()) as { url: string }

    const u = new URL(url)
    expect(`${u.origin}${u.pathname}`).toBe('https://acme.my.salesforce.com/services/oauth2/authorize')
    expect(u.searchParams.get('response_type')).toBe('code')
    expect(u.searchParams.get('client_id')).toBe('cid')
    expect(u.searchParams.get('redirect_uri')).toBe(REDIRECT)
    expect(u.searchParams.get('scope')).toBe('api refresh_token')
    expect(u.searchParams.get('prompt')).toBe('login consent')
    expect(u.searchParams.get('code_challenge_method')).toBe('S256')
    expect(u.searchParams.has('client_secret')).toBe(false)

    const cc = u.searchParams.get('code_challenge')!
    const state = verifySfState(u.searchParams.get('state')!, 'state-secret')
    expect(state).toMatchObject({
      k: 'crm_sf',
      v: 1,
      spaceId: SPACE,
      orgId: ORG,
      userId: USER,
      loginHost: 'acme.my.salesforce.com',
      cc,
    })
    expect(state!.ts).toBeGreaterThanOrEqual(before)

    const cookie = res.cookies.get(`__Host-crm_sf_pkce_${cc.slice(0, 16)}`)
    expect(cookie).toBeDefined()
    expect(pkceChallengeOf(cookie!.value)).toBe(cc)
    const header = res.headers.get('set-cookie')!
    expect(header).toContain('HttpOnly')
    expect(header).toContain('Secure')
    expect(header).toMatch(/samesite=lax/i)
    expect(header).toContain('Path=/')
    expect(header).toContain('Max-Age=600')
    expect(header).not.toMatch(/domain=/i)
  })

  it('http の redirect URI（開発）では __Host- も Secure も付けない', async () => {
    process.env.SF_REDIRECT_URI = 'http://localhost:3000/api/crm/salesforce/callback'
    const res = await call(good, { origin: 'http://localhost:3000' })
    expect(res.status).toBe(200)
    const header = res.headers.get('set-cookie')!
    expect(header.startsWith('crm_sf_pkce_')).toBe(true)
    expect(header).not.toContain('Secure')
    expect(header).toContain('HttpOnly')
  })
})
