import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const encryptTokenMock = vi.fn()
const decryptTokenMock = vi.fn()
vi.mock('@/lib/integrations/token-crypto', () => ({
  encryptToken: (...a: unknown[]) => encryptTokenMock(...a),
  decryptToken: (...a: unknown[]) => decryptTokenMock(...a),
}))

const isCrmEnabledMock = vi.fn()
vi.mock('@/lib/crm/access', () => ({
  isCrmEnabledForOrg: (...a: unknown[]) => isCrmEnabledMock(...a),
}))

const { readSfConfig, isSameOrigin, checkSfPermission, sfDeps } = await import('@/lib/crm/sf/routeConfig')

const SPACE = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'

const ENV_KEYS = ['SF_CLIENT_ID', 'SF_CLIENT_SECRET', 'SF_REDIRECT_URI', 'OAUTH_STATE_SECRET', 'GOOGLE_STATE_SECRET'] as const
const saved: Record<string, string | undefined> = {}

function setEnv(over: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {}) {
  const base = {
    SF_CLIENT_ID: 'cid',
    SF_CLIENT_SECRET: 'csecret',
    SF_REDIRECT_URI: 'https://app.example.com/api/crm/salesforce/callback',
    OAUTH_STATE_SECRET: 'state-secret',
    GOOGLE_STATE_SECRET: undefined,
    ...over,
  }
  for (const k of ENV_KEYS) {
    const v = (base as Record<string, string | undefined>)[k]
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
}

beforeEach(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k]
  vi.clearAllMocks()
  setEnv()
})
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
})

describe('readSfConfig', () => {
  it('4 つの環境変数がそろえば設定を返し、appOrigin と secureCookie を含む', () => {
    expect(readSfConfig()).toEqual({
      clientId: 'cid',
      clientSecret: 'csecret',
      redirectUri: 'https://app.example.com/api/crm/salesforce/callback',
      stateSecret: 'state-secret',
      appOrigin: 'https://app.example.com',
      secureCookie: true,
    })
  })

  it('http の redirect URI では secureCookie が false', () => {
    setEnv({ SF_REDIRECT_URI: 'http://localhost:3000/api/crm/salesforce/callback' })
    const c = readSfConfig()
    expect(c?.secureCookie).toBe(false)
    expect(c?.appOrigin).toBe('http://localhost:3000')
  })

  it.each(['SF_CLIENT_ID', 'SF_CLIENT_SECRET', 'SF_REDIRECT_URI', 'OAUTH_STATE_SECRET'] as const)('%s が空なら null', (k) => {
    setEnv({ [k]: '' })
    expect(readSfConfig()).toBeNull()
  })

  it('OAUTH_STATE_SECRET が無く GOOGLE_STATE_SECRET だけあっても null（落とさない）', () => {
    setEnv({ OAUTH_STATE_SECRET: undefined, GOOGLE_STATE_SECRET: 'g' })
    expect(readSfConfig()).toBeNull()
  })

  it.each([
    'not a url',
    'https://app.example.com/other',
    'https://app.example.com/api/crm/salesforce/callback/x',
    'https://app.example.com/',
  ])('redirect URI が %s なら null', (uri) => {
    setEnv({ SF_REDIRECT_URI: uri })
    expect(readSfConfig()).toBeNull()
  })
})

describe('isSameOrigin', () => {
  const req = (origin?: string) => new Request('https://app.example.com/x', { headers: origin === undefined ? {} : { origin } })
  it('完全一致だけ true', () => {
    expect(isSameOrigin(req('https://app.example.com'), 'https://app.example.com')).toBe(true)
  })
  it.each([undefined, 'null', 'https://evil.example.com', 'https://app.example.com:8443', 'http://app.example.com', 'https://app.example.com/'])(
    'Origin=%s は false',
    (o) => {
      expect(isSameOrigin(req(o), 'https://app.example.com')).toBe(false)
    },
  )
})

describe('checkSfPermission', () => {
  function fakeSupabase(opts: { org?: string | null; fromError?: boolean; manage?: unknown; write?: unknown }) {
    const rpc = vi.fn(async (fn: string) => {
      if (fn === 'app_can_manage_crm') return opts.manage ?? { data: true, error: null }
      if (fn === 'app_can_write_crm') return opts.write ?? { data: true, error: null }
      throw new Error('unexpected rpc')
    })
    const maybeSingle = vi.fn(async () =>
      opts.fromError
        ? { data: null, error: { message: 'x' } }
        : { data: opts.org === null ? null : { org_id: opts.org ?? ORG }, error: null },
    )
    const eq = vi.fn(() => ({ maybeSingle }))
    const select = vi.fn(() => ({ eq }))
    const from = vi.fn(() => ({ select }))
    return { client: { from, rpc } as never, rpc, from, select, eq }
  }

  beforeEach(() => isCrmEnabledMock.mockReturnValue(true))

  it('両方 true なら ok と orgId。spaces から org_id だけ引き、rpc は本人のクライアントで呼ぶ', async () => {
    const s = fakeSupabase({})
    await expect(checkSfPermission(s.client, SPACE)).resolves.toEqual({ ok: true, orgId: ORG })
    expect(s.from).toHaveBeenCalledWith('spaces')
    expect(s.select).toHaveBeenCalledWith('org_id')
    expect(s.eq).toHaveBeenCalledWith('id', SPACE)
    expect(s.rpc).toHaveBeenCalledWith('app_can_manage_crm', { p_space: SPACE, p_org: ORG })
    expect(s.rpc).toHaveBeenCalledWith('app_can_write_crm', { p_space: SPACE, p_org: ORG })
  })

  it('space が引けなければ not_found', async () => {
    const s = fakeSupabase({ org: null })
    await expect(checkSfPermission(s.client, SPACE)).resolves.toEqual({ ok: false, reason: 'not_found' })
    expect(s.rpc).not.toHaveBeenCalled()
  })

  it('spaces の読み込みエラーは not_found にせず failed（行が無いのとは区別する）', async () => {
    const s = fakeSupabase({ fromError: true })
    await expect(checkSfPermission(s.client, SPACE)).resolves.toEqual({ ok: false, reason: 'failed' })
    expect(s.rpc).not.toHaveBeenCalled()
  })

  it('営業機能が開いていない組織は forbidden', async () => {
    isCrmEnabledMock.mockReturnValue(false)
    const s = fakeSupabase({})
    await expect(checkSfPermission(s.client, SPACE)).resolves.toEqual({ ok: false, reason: 'forbidden' })
    expect(isCrmEnabledMock).toHaveBeenCalledWith(ORG)
  })

  it.each([
    ['manage が false', { manage: { data: false, error: null } }],
    ['write が false', { write: { data: false, error: null } }],
    ['manage が true 以外', { manage: { data: 'true', error: null } }],
  ])('%s は forbidden', async (_n, opts) => {
    const s = fakeSupabase(opts)
    await expect(checkSfPermission(s.client, SPACE)).resolves.toEqual({ ok: false, reason: 'forbidden' })
  })
})

describe('checkSfPermission（確認の失敗）', () => {
  it.each([
    ['manage の rpc エラー', 'manage'],
    ['write の rpc エラー', 'write'],
  ])('%s は forbidden にせず failed', async (_n, which) => {
    const rpc = vi.fn(async (fn: string) =>
      fn === `app_can_${which}_crm` ? { data: null, error: { message: 'x' } } : { data: true, error: null },
    )
    const client = {
      from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { org_id: ORG }, error: null }) }) }) }),
      rpc,
    } as never
    isCrmEnabledMock.mockReturnValue(true)
    await expect(checkSfPermission(client, SPACE)).resolves.toEqual({ ok: false, reason: 'failed' })
  })
})

describe('sfDeps', () => {
  it('clientId・clientSecret を持ち、暗号・復号は token-crypto に渡る', async () => {
    encryptTokenMock.mockResolvedValue('enc')
    decryptTokenMock.mockResolvedValue('plain')
    const config = readSfConfig()!
    const d = sfDeps(config)
    expect(d.clientId).toBe('cid')
    expect(d.clientSecret).toBe('csecret')
    await expect(d.encrypt('rt')).resolves.toBe('enc')
    await expect(d.decrypt('enc')).resolves.toBe('plain')
    expect(encryptTokenMock).toHaveBeenCalledWith('rt')
    expect(decryptTokenMock).toHaveBeenCalledWith('enc')
  })
})
