import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest, NextResponse } from 'next/server'
import { createHmac } from 'crypto'
import { createPkcePair, pkceCookieName, signSfState, type SfStatePayload } from '@/lib/crm/sf/oauthState'

/**
 * GET /api/crm/salesforce/callback
 * どの分岐の応答でも verifier の cookie を消す。戻り先は appOrigin＋サーバーが組んだパスだけ。
 * tokenStore は本物を使い、通信（fetch）・暗号・DB だけを差し替える。
 */

const SPACE = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const USER = '33333333-3333-4333-8333-333333333333'
const OTHER_USER = '44444444-4444-4444-8444-444444444444'
const APP = 'https://app.example.com'
const SECRET = 'state-secret'
const SF_ORG = '00D000000000062EAA'
const SF_ORG_OTHER = '00D000000000063EAA'
const ID_URL = 'https://login.salesforce.com/id/00D000000000062/005A0000000abcD'
const SETTINGS = `${APP}/${ORG}/project/${SPACE}/settings?section=crm`

const userClient = { tag: 'user-client', auth: { getUser: vi.fn() } }
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => userClient) }))

const mfaRedirectMock = vi.fn()
vi.mock('@/lib/auth/apiMfaGuard', () => ({
  mfaRedirectResponse: (...a: unknown[]) => mfaRedirectMock(...a),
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
  inserted: [] as Record<string, unknown>[],
  insertError: null as { code: string } | null,
}
const createAdminMock = vi.fn()
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: (...a: unknown[]) => createAdminMock(...a),
}))

const fetchMock = vi.fn()
vi.stubGlobal('fetch', (...a: unknown[]) => fetchMock(...a))

const { GET } = await import('@/app/api/crm/salesforce/callback/route')

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function makeState(over: Partial<SfStatePayload> = {}, secret = SECRET) {
  const pair = createPkcePair()
  const state = signSfState(
    {
      k: 'crm_sf',
      v: 1,
      spaceId: SPACE,
      orgId: ORG,
      userId: USER,
      loginHost: 'login.salesforce.com',
      cc: pair.challenge,
      ts: Date.now(),
      ...over,
    },
    secret,
  )
  return { state, ...pair, cookieName: pkceCookieName(over.cc ?? pair.challenge, true) }
}

function call(opts: { query?: Record<string, string>; cookies?: Record<string, string>; host?: string }) {
  const url = new URL(`${APP}/api/crm/salesforce/callback`)
  for (const [k, v] of Object.entries(opts.query ?? {})) url.searchParams.set(k, v)
  const headers: Record<string, string> = {}
  const cookies = opts.cookies ?? {}
  if (Object.keys(cookies).length) {
    headers.cookie = Object.entries(cookies)
      .map(([k, v]) => `${k}=${v}`)
      .join('; ')
  }
  if (opts.host) headers.host = opts.host
  return GET(new NextRequest(url, { headers }))
}

function location(res: Response): string {
  return res.headers.get('location') ?? ''
}

function tokenCalls() {
  return fetchMock.mock.calls.filter((c) => String(c[0]).endsWith('/services/oauth2/token'))
}
function revokeCalls() {
  return fetchMock.mock.calls.filter((c) => String(c[0]).endsWith('/services/oauth2/revoke'))
}

/** 応答が、指定した名前の cookie をすべて Max-Age=0 で消している */
function expectCleared(res: Response, names: string[]) {
  const set = res.headers.getSetCookie()
  for (const n of names) {
    const line = set.find((c) => c.startsWith(`${n}=`))
    expect(line, `cookie ${n} が消されていない`).toBeDefined()
    expect(line).toMatch(/Max-Age=0/i)
    expect(line).toContain('Path=/')
    expect(line).toContain('HttpOnly')
    if (n.startsWith('__Host-')) expect(line).toContain('Secure')
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  process.env.SF_CLIENT_ID = 'cid'
  process.env.SF_CLIENT_SECRET = 'csecret'
  process.env.SF_REDIRECT_URI = `${APP}/api/crm/salesforce/callback`
  process.env.OAUTH_STATE_SECRET = SECRET
  userClient.auth.getUser.mockResolvedValue({ data: { user: { id: USER } }, error: null })
  mfaRedirectMock.mockResolvedValue(null)
  checkPermMock.mockResolvedValue({ ok: true, orgId: ORG })
  db.existing = null
  db.inserted = []
  db.insertError = null
  createAdminMock.mockImplementation(() => ({
    from: (t: string) => {
      if (t !== 'crm_sf_connections') throw new Error(`unexpected table ${t}`)
      return {
        select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: db.existing, error: null }) }) }),
        insert: async (row: Record<string, unknown>) => {
          db.inserted.push(row)
          return { error: db.insertError }
        },
        update: () => {
          const chain: { eq: () => typeof chain; select: () => Promise<unknown> } = {
            eq: () => chain,
            select: async () => ({ data: [{ space_id: SPACE }], error: null }),
          }
          return chain
        },
      }
    },
  }))
  fetchMock.mockImplementation(async (url: unknown) => {
    if (String(url).endsWith('/services/oauth2/token')) {
      return json(200, {
        access_token: 'AT-secret',
        refresh_token: 'RT-secret',
        instance_url: 'https://acme.my.salesforce.com',
        id: ID_URL,
      })
    }
    return json(200, {})
  })
})

describe('GET /api/crm/salesforce/callback', () => {
  it('成功: connected。refresh_token は暗号化して insert、戻り先は設定画面で URL に秘密が載らない', async () => {
    const s = makeState()
    const res = await call({ query: { code: 'CODE-secret', state: s.state }, cookies: { [s.cookieName]: s.verifier } })

    expect(res.status).toBe(307)
    expect(location(res)).toBe(`${SETTINGS}&sf=connected`)
    expect(createAdminMock).toHaveBeenCalledWith({ channel: 'app', actorUserId: USER })
    expect(checkPermMock).toHaveBeenCalledWith(userClient, SPACE)
    // 開始から戻るまでと、交換のあと保存の直前に、権限を確かめ直す
    expect(checkPermMock).toHaveBeenCalledTimes(2)

    const [tokenUrl, init] = tokenCalls()[0] as [string, RequestInit]
    expect(tokenUrl).toBe('https://login.salesforce.com/services/oauth2/token')
    const form = new URLSearchParams(String(init.body))
    expect(form.get('code')).toBe('CODE-secret')
    expect(form.get('code_verifier')).toBe(s.verifier)
    expect(form.get('redirect_uri')).toBe(`${APP}/api/crm/salesforce/callback`)
    expect(form.get('client_id')).toBe('cid')

    expect(db.inserted).toHaveLength(1)
    expect(db.inserted[0]).toMatchObject({
      space_id: SPACE,
      org_id: ORG,
      sf_org_id: SF_ORG,
      login_host: 'login.salesforce.com',
      refresh_token_encrypted: 'enc(RT-secret)',
      status: 'active',
      connected_by: USER,
    })
    expect(JSON.stringify(db.inserted[0])).not.toContain('"RT-secret"')

    const loc = location(res)
    for (const secret of ['RT-secret', 'AT-secret', 'CODE-secret', s.state, s.verifier]) {
      expect(loc).not.toContain(secret)
    }
    expectCleared(res, [s.cookieName])
  })

  it('戻り先は appOrigin。リクエストの Host が違っても変わらない', async () => {
    const s = makeState()
    const res = await call({
      query: { code: 'c', state: s.state },
      cookies: { [s.cookieName]: s.verifier },
      host: 'evil.example.com',
    })
    expect(location(res).startsWith(`${APP}/`)).toBe(true)
  })

  it('設定が無ければ /?sf=not_configured（cookie も消す）', async () => {
    delete process.env.SF_CLIENT_ID
    const res = await call({ query: { code: 'c', state: 's' }, cookies: { '__Host-crm_sf_pkce_abc': 'v', crm_sf_pkce_def: 'v' } })
    expect(new URL(location(res)).pathname).toBe('/')
    expect(new URL(location(res)).searchParams.get('sf')).toBe('not_configured')
    // state を確かめられないので、どの cookie も消さない（10 分で切れる）
    expect(res.headers.getSetCookie()).toEqual([])
    expect(getUserCalled()).toBe(false)
  })

  it('未ログインは /login へ。cookie は消す', async () => {
    userClient.auth.getUser.mockResolvedValue({ data: { user: null }, error: null })
    const s = makeState()
    const res = await call({ query: { code: 'c', state: s.state }, cookies: { [s.cookieName]: s.verifier } })
    expect(location(res)).toBe(`${APP}/login`)
    expectCleared(res, [s.cookieName])
    expect(tokenCalls()).toHaveLength(0)
  })

  it('MFA で止まるときも cookie を消す。戻り先に callback の URL を入れない', async () => {
    mfaRedirectMock.mockResolvedValue(NextResponse.redirect(`${APP}/mfa?redirect=x`))
    const s = makeState()
    const res = await call({ query: { code: 'c', state: s.state }, cookies: { [s.cookieName]: s.verifier } })
    expect(location(res)).toBe(`${APP}/mfa?redirect=x`)
    expectCleared(res, [s.cookieName])
    expect(mfaRedirectMock).toHaveBeenCalledWith(userClient, { id: USER }, APP, `/${ORG}/project/${SPACE}/settings`)
    expect(tokenCalls()).toHaveLength(0)
  })

  it('MFA の戻り先は、state が検証できないとき /', async () => {
    mfaRedirectMock.mockResolvedValue(NextResponse.redirect(`${APP}/mfa`))
    await call({ query: { code: 'c', state: 'broken' } })
    expect(mfaRedirectMock).toHaveBeenCalledWith(userClient, { id: USER }, APP, '/')
  })

  it('別人のセッションは invalid_state。交換も保存もしない', async () => {
    const s = makeState({ userId: OTHER_USER })
    const res = await call({ query: { code: 'c', state: s.state }, cookies: { [s.cookieName]: s.verifier } })
    expect(new URL(location(res)).searchParams.get('sf')).toBe('invalid_state')
    expect(tokenCalls()).toHaveLength(0)
    expect(db.inserted).toHaveLength(0)
    expectCleared(res, [s.cookieName])
  })

  it('cookie 無しは pkce_mismatch。交換も保存もしない', async () => {
    const s = makeState()
    const res = await call({ query: { code: 'c', state: s.state } })
    expect(location(res)).toBe(`${SETTINGS}&sf=pkce_mismatch`)
    expect(tokenCalls()).toHaveLength(0)
    expect(db.inserted).toHaveLength(0)
  })

  it('cc と合わない cookie は pkce_mismatch。消すのは state の cc の cookie だけ', async () => {
    const s = makeState()
    const wrong = createPkcePair().verifier
    const res = await call({
      query: { code: 'c', state: s.state },
      cookies: { [s.cookieName]: wrong, crm_sf_pkce_old: 'x', unrelated: 'keep' },
    })
    expect(location(res)).toBe(`${SETTINGS}&sf=pkce_mismatch`)
    expect(tokenCalls()).toHaveLength(0)
    expect(db.inserted).toHaveLength(0)
    expectCleared(res, [s.cookieName])
    const set = res.headers.getSetCookie()
    expect(set.some((c) => c.startsWith('crm_sf_pkce_old='))).toBe(false)
    expect(set.some((c) => c.startsWith('unrelated='))).toBe(false)
  })

  it('state が無効なら、どの cookie も消さない', async () => {
    const good = makeState()
    const res = await call({
      query: { code: 'c', state: 'broken' },
      cookies: { [good.cookieName]: good.verifier, crm_sf_pkce_old: 'x' },
    })
    expect(location(res)).toBe(`${APP}/?sf=invalid_state`)
    expect(res.headers.getSetCookie()).toEqual([])
  })

  it('期限切れの state は invalid_state', async () => {
    const s = makeState({ ts: Date.now() - 11 * 60 * 1000 })
    const res = await call({ query: { code: 'c', state: s.state }, cookies: { [s.cookieName]: s.verifier } })
    expect(location(res)).toBe(`${APP}/?sf=invalid_state`)
    expect(tokenCalls()).toHaveLength(0)
  })

  it('改変・別の秘密で署名・未来の ts の state は invalid_state', async () => {
    const good = makeState()
    const tampered = `${good.state.slice(0, -2)}AA`
    const otherSecret = makeState({}, 'other-secret')
    const future = makeState({ ts: Date.now() + 10 * 60 * 1000 })
    for (const st of [tampered, otherSecret.state, future.state, '']) {
      const res = await call({ query: { code: 'c', state: st }, cookies: { [good.cookieName]: good.verifier } })
      expect(location(res)).toBe(`${APP}/?sf=invalid_state`)
    }
    expect(tokenCalls()).toHaveLength(0)
    expect(db.inserted).toHaveLength(0)
  })

  it('他連携形式（{payload,signature} の base64url）の state は invalid_state', async () => {
    const payload = JSON.stringify({ provider: 'notion', orgId: ORG, userId: USER, ts: Date.now() })
    const signature = createHmac('sha256', SECRET).update(payload).digest('hex')
    const state = Buffer.from(JSON.stringify({ payload, signature })).toString('base64url')
    const res = await call({ query: { code: 'c', state } })
    expect(location(res)).toBe(`${APP}/?sf=invalid_state`)
    expect(tokenCalls()).toHaveLength(0)
  })

  it('SF の error=access_denied は cancelled。error_description を URL に載せない', async () => {
    const s = makeState()
    const res = await call({
      query: { error: 'access_denied', error_description: 'end-user denied authorization SECRET-TEXT', state: s.state },
      cookies: { [s.cookieName]: s.verifier },
    })
    expect(location(res)).toBe(`${SETTINGS}&sf=cancelled`)
    expect(location(res)).not.toContain('SECRET-TEXT')
    expect(location(res)).not.toContain('denied')
    expectCleared(res, [s.cookieName])
    expect(tokenCalls()).toHaveLength(0)
  })

  it('権限を外した後は forbidden。交換も保存もしない', async () => {
    checkPermMock.mockResolvedValue({ ok: false, reason: 'forbidden' })
    const s = makeState()
    const res = await call({ query: { code: 'c', state: s.state }, cookies: { [s.cookieName]: s.verifier } })
    expect(location(res)).toBe(`${SETTINGS}&sf=forbidden`)
    expect(tokenCalls()).toHaveLength(0)
    expect(db.inserted).toHaveLength(0)
    expectCleared(res, [s.cookieName])
  })

  it('交換のあと保存の直前に権限が無くなっていたら、取得したトークンを取り消して forbidden。保存しない', async () => {
    checkPermMock.mockResolvedValueOnce({ ok: true, orgId: ORG }).mockResolvedValueOnce({ ok: false, reason: 'forbidden' })
    const s = makeState()
    const res = await call({ query: { code: 'c', state: s.state }, cookies: { [s.cookieName]: s.verifier } })
    expect(location(res)).toBe(`${SETTINGS}&sf=forbidden`)
    expect(tokenCalls()).toHaveLength(1)
    expect(revokeCalls()).toHaveLength(1)
    const [, init] = revokeCalls()[0] as [string, RequestInit]
    expect(new URLSearchParams(String(init.body)).get('token')).toBe('RT-secret')
    expect(createAdminMock).not.toHaveBeenCalled()
    expect(db.inserted).toHaveLength(0)
    expect(location(res)).not.toContain('RT-secret')
    expectCleared(res, [s.cookieName])
  })

  it('保存の直前の再確認で orgId が変わっていても、トークンを取り消して forbidden', async () => {
    checkPermMock.mockResolvedValueOnce({ ok: true, orgId: ORG }).mockResolvedValueOnce({ ok: true, orgId: OTHER_USER })
    const s = makeState()
    const res = await call({ query: { code: 'c', state: s.state }, cookies: { [s.cookieName]: s.verifier } })
    expect(location(res)).toBe(`${SETTINGS}&sf=forbidden`)
    expect(revokeCalls()).toHaveLength(1)
    expect(db.inserted).toHaveLength(0)
  })

  it('保存の直前の再確認が読み込み失敗でも、トークンを取り消して forbidden', async () => {
    checkPermMock.mockResolvedValueOnce({ ok: true, orgId: ORG }).mockResolvedValueOnce({ ok: false, reason: 'failed' })
    const s = makeState()
    const res = await call({ query: { code: 'c', state: s.state }, cookies: { [s.cookieName]: s.verifier } })
    expect(location(res)).toBe(`${SETTINGS}&sf=forbidden`)
    expect(revokeCalls()).toHaveLength(1)
    expect(db.inserted).toHaveLength(0)
  })

  it('space が消えていた（not_found）ときも forbidden', async () => {
    checkPermMock.mockResolvedValue({ ok: false, reason: 'not_found' })
    const s = makeState()
    const res = await call({ query: { code: 'c', state: s.state }, cookies: { [s.cookieName]: s.verifier } })
    expect(location(res)).toBe(`${SETTINGS}&sf=forbidden`)
  })

  it('再確認で返った orgId が state の orgId と違えば forbidden', async () => {
    checkPermMock.mockResolvedValue({ ok: true, orgId: OTHER_USER })
    const s = makeState()
    const res = await call({ query: { code: 'c', state: s.state }, cookies: { [s.cookieName]: s.verifier } })
    expect(location(res)).toBe(`${SETTINGS}&sf=forbidden`)
    expect(tokenCalls()).toHaveLength(0)
  })

  it('code が無ければ exchange_failed（交換しない）', async () => {
    const s = makeState()
    const res = await call({ query: { state: s.state }, cookies: { [s.cookieName]: s.verifier } })
    expect(location(res)).toBe(`${SETTINGS}&sf=exchange_failed`)
    expect(tokenCalls()).toHaveLength(0)
  })

  it('交換が失敗すると exchange_failed。保存しない', async () => {
    fetchMock.mockImplementation(async () => json(400, { error: 'invalid_grant', error_description: 'SECRET-TEXT' }))
    const s = makeState()
    const res = await call({ query: { code: 'c', state: s.state }, cookies: { [s.cookieName]: s.verifier } })
    expect(location(res)).toBe(`${SETTINGS}&sf=exchange_failed`)
    expect(location(res)).not.toContain('SECRET-TEXT')
    expect(db.inserted).toHaveLength(0)
  })

  it('応答の形が違えば invalid_response', async () => {
    fetchMock.mockImplementation(async (url: unknown) =>
      String(url).endsWith('/token')
        ? json(200, { refresh_token: 'RT', instance_url: 'https://evil.example.com', id: ID_URL })
        : json(200, {}),
    )
    const s = makeState()
    const res = await call({ query: { code: 'c', state: s.state }, cookies: { [s.cookieName]: s.verifier } })
    expect(location(res)).toBe(`${SETTINGS}&sf=invalid_response`)
    expect(db.inserted).toHaveLength(0)
  })

  it('既存の接続と SF の組織が違えば org_mismatch。受け取ったトークンを revoke する', async () => {
    db.existing = {
      space_id: SPACE,
      org_id: ORG,
      sf_org_id: SF_ORG_OTHER,
      sf_user_id: '005A0000000abcDIAQ',
      instance_url: 'https://old.my.salesforce.com',
      login_host: 'login.salesforce.com',
      refresh_token_encrypted: 'enc(OLD)',
      status: 'active',
      last_error_code: null,
      connected_by: USER,
    }
    const s = makeState()
    const res = await call({ query: { code: 'c', state: s.state }, cookies: { [s.cookieName]: s.verifier } })
    expect(location(res)).toBe(`${SETTINGS}&sf=org_mismatch`)
    expect(db.inserted).toHaveLength(0)
    expect(revokeCalls()).toHaveLength(1)
  })

  it('別 space との重複（23505）は duplicate_org', async () => {
    db.insertError = { code: '23505' }
    const s = makeState()
    const res = await call({ query: { code: 'c', state: s.state }, cookies: { [s.cookieName]: s.verifier } })
    expect(location(res)).toBe(`${SETTINGS}&sf=duplicate_org`)
    expect(revokeCalls()).toHaveLength(1)
    expectCleared(res, [s.cookieName])
  })

  it('保存の失敗は save_failed', async () => {
    db.insertError = { code: 'XX000' }
    const s = makeState()
    const res = await call({ query: { code: 'c', state: s.state }, cookies: { [s.cookieName]: s.verifier } })
    expect(location(res)).toBe(`${SETTINGS}&sf=save_failed`)
  })

  it('想定外の例外でも save_failed で戻り、cookie を消す', async () => {
    createAdminMock.mockImplementation(() => {
      throw new Error('boom RT-secret')
    })
    const s = makeState()
    const res = await call({ query: { code: 'c', state: s.state }, cookies: { [s.cookieName]: s.verifier } })
    expect(location(res)).toBe(`${SETTINGS}&sf=save_failed`)
    expectCleared(res, [s.cookieName])
  })
})

function getUserCalled() {
  return userClient.auth.getUser.mock.calls.length > 0
}
