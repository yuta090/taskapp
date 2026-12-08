import { describe, expect, it, vi } from 'vitest'
import {
  exchangeSfCode,
  revokeSfToken,
  saveSfConnection,
  disconnectSf,
  getSfAccessToken,
  supabaseSfConnRepo,
  type SfConnRepo,
  type SfConnRow,
  type SfDeps,
} from '@/lib/crm/sf/tokenStore'

const SPACE = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const USER = '33333333-3333-4333-8333-333333333333'
const SF_ORG = '00D000000000062EAA'
const SF_ORG_OTHER = '00D000000000063EAA'
const SF_USER = '005A0000000abcDIAQ'
const ID_URL = 'https://login.salesforce.com/id/00D000000000062/005A0000000abcD'

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

/** 手元の表（space ごとに 1 行）。暗号は 'enc:' を付けるだけの代役。借りの期限は行ごとに持つ */
type MemRepo = SfConnRepo & {
  rows: Map<string, SfConnRow>
  locks: Map<string, string | null>
  insertError?: string
  replaceError?: string
  calls: string[]
}
function memRepo(initial?: SfConnRow): MemRepo {
  const rows = new Map<string, SfConnRow>()
  const locks = new Map<string, string | null>()
  if (initial) {
    rows.set(initial.spaceId, { ...initial })
    locks.set(initial.spaceId, null)
  }
  const repo: MemRepo = {
    rows,
    locks,
    calls: [],
    insertError: undefined,
    replaceError: undefined,
    async read(spaceId: string) {
      const r = rows.get(spaceId)
      return r ? { ...r } : null
    },
    async insert(row: SfConnRow) {
      if (repo.insertError) return { error: repo.insertError }
      if (rows.has(row.spaceId)) return { error: '23505' }
      for (const r of rows.values()) {
        if (r.orgId === row.orgId && r.sfOrgId === row.sfOrgId) return { error: '23505' }
      }
      rows.set(row.spaceId, { ...row })
      locks.set(row.spaceId, null)
      return { error: null }
    },
    async updateConnection(spaceId: string, sfOrgId: string, version: number, fields: Partial<SfConnRow>) {
      const r = rows.get(spaceId)
      if (!r || r.sfOrgId !== sfOrgId || r.tokenVersion !== version) return { count: 0, error: null }
      rows.set(spaceId, { ...r, ...fields, tokenVersion: version + 1 })
      locks.set(spaceId, null)
      return { count: 1, error: null }
    },
    async deleteIfVersion(spaceId: string, version: number) {
      const r = rows.get(spaceId)
      if (!r || r.tokenVersion !== version) return { count: 0, error: null }
      rows.delete(spaceId)
      locks.delete(spaceId)
      return { count: 1, error: null }
    },
    async markNeedsReauth(spaceId: string, version: number, code: string) {
      const r = rows.get(spaceId)
      if (!r || r.status !== 'active' || r.tokenVersion !== version) return { count: 0, error: null }
      rows.set(spaceId, { ...r, status: 'needs_reauth', lastErrorCode: code })
      locks.set(spaceId, null)
      return { count: 1, error: null }
    },
    async acquireRefreshLock(spaceId: string, version: number, untilIso: string, nowIso: string) {
      repo.calls.push('claim')
      const r = rows.get(spaceId)
      const lock = locks.get(spaceId) ?? null
      if (!r || r.status !== 'active' || r.tokenVersion !== version) return { count: 0, error: null }
      if (lock !== null && !(lock < nowIso)) return { count: 0, error: null }
      locks.set(spaceId, untilIso)
      return { count: 1, error: null }
    },
    async replaceToken(spaceId: string, version: number, newEnc: string) {
      repo.calls.push('replace')
      if (repo.replaceError) return { count: 0, error: repo.replaceError }
      const r = rows.get(spaceId)
      if (!r || r.tokenVersion !== version) return { count: 0, error: null }
      rows.set(spaceId, { ...r, refreshTokenEncrypted: newEnc, tokenVersion: version + 1 })
      locks.set(spaceId, null)
      return { count: 1, error: null }
    },
    async releaseRefreshLock(spaceId: string, version: number) {
      repo.calls.push('release')
      const r = rows.get(spaceId)
      if (!r || r.tokenVersion !== version) return { count: 0, error: null }
      locks.set(spaceId, null)
      return { count: 1, error: null }
    },
  }
  return repo
}

function row(overrides: Partial<SfConnRow> = {}): SfConnRow {
  return {
    spaceId: SPACE,
    orgId: ORG,
    sfOrgId: SF_ORG,
    sfUserId: SF_USER,
    instanceUrl: 'https://acme.my.salesforce.com',
    loginHost: 'login.salesforce.com',
    refreshTokenEncrypted: 'enc:old-rt',
    status: 'active',
    lastErrorCode: null,
    connectedBy: USER,
    tokenVersion: 1,
    ...overrides,
  }
}

function deps(fetchImpl: typeof fetch, overrides: Partial<SfDeps> = {}): SfDeps {
  return {
    fetch: fetchImpl,
    encrypt: async (p: string) => `enc:${p}`,
    decrypt: async (e: string) => (e.startsWith('enc:') ? e.slice(4) : null),
    clientId: 'cid',
    clientSecret: 'csecret',
    sleep: async () => {},
    ...overrides,
  }
}

function bodyOf(init: RequestInit | undefined): URLSearchParams {
  return new URLSearchParams(String(init?.body ?? ''))
}

describe('revokeSfToken', () => {
  it('本文で token を送り、リダイレクトを追わない', async () => {
    const f = vi.fn(async () => new Response('', { status: 200 }))
    expect(await revokeSfToken('login.salesforce.com', 'rt', deps(f))).toBe(true)
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://login.salesforce.com/services/oauth2/revoke')
    expect(url).not.toContain('rt')
    expect(init.method).toBe('POST')
    expect(init.redirect).toBe('manual')
    expect(init.signal).toBeDefined()
    expect(bodyOf(init).get('token')).toBe('rt')
  })

  it('通信の失敗・5xx は 1 回だけやり直し、だめなら false', async () => {
    const f = vi.fn(async () => {
      throw new Error('network')
    })
    expect(await revokeSfToken('login.salesforce.com', 'rt', deps(f))).toBe(false)
    expect(f).toHaveBeenCalledTimes(2)

    const g = vi.fn(async () => new Response('', { status: 503 }))
    expect(await revokeSfToken('login.salesforce.com', 'rt', deps(g))).toBe(false)
    expect(g).toHaveBeenCalledTimes(2)
  })

  it('400 はやり直さず false', async () => {
    const f = vi.fn(async () => json(400, { error: 'unsupported_token_type' }))
    expect(await revokeSfToken('login.salesforce.com', 'rt', deps(f))).toBe(false)
    expect(f).toHaveBeenCalledTimes(1)
  })

  it('検査に通らないログイン先には送らない', async () => {
    const f = vi.fn()
    expect(await revokeSfToken('evil.com', 'rt', deps(f as unknown as typeof fetch))).toBe(false)
    expect(f).not.toHaveBeenCalled()
  })
})

describe('exchangeSfCode', () => {
  const args = { loginHost: 'login.salesforce.com', code: 'the-code', codeVerifier: 'ver', redirectUri: 'https://app/cb' }

  it('code・verifier・secret を本文で送り、18 桁の ID と instance_url を返す', async () => {
    const f = vi.fn(async () =>
      json(200, { access_token: 'at', refresh_token: 'rt', instance_url: 'https://acme.my.salesforce.com', id: ID_URL }),
    )
    const r = await exchangeSfCode(args, deps(f))
    expect(r).toEqual({
      ok: true,
      refreshToken: 'rt',
      instanceUrl: 'https://acme.my.salesforce.com',
      sfOrgId: SF_ORG,
      sfUserId: SF_USER,
    })
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://login.salesforce.com/services/oauth2/token')
    expect(init.redirect).toBe('manual')
    const b = bodyOf(init)
    expect(b.get('grant_type')).toBe('authorization_code')
    expect(b.get('code')).toBe('the-code')
    expect(b.get('code_verifier')).toBe('ver')
    expect(b.get('client_id')).toBe('cid')
    expect(b.get('client_secret')).toBe('csecret')
    expect(b.get('redirect_uri')).toBe('https://app/cb')
  })

  it('SF が断れば exchange_failed（エラー文は返さない）', async () => {
    const f = vi.fn(async () => json(400, { error: 'invalid_grant', error_description: 'secret detail' }))
    const r = await exchangeSfCode(args, deps(f))
    expect(r).toEqual({ ok: false, code: 'exchange_failed' })
  })

  it('instance_url か id が検査に通らなければ保存せず、受け取ったトークンを revoke する', async () => {
    for (const bad of [
      { instance_url: 'https://evil.com', id: ID_URL },
      { instance_url: 'https://acme.my.salesforce.com', id: 'https://evil.com/id/00D000000000062/005A0000000abcD' },
    ]) {
      const f = vi.fn(async (url: string) =>
        url.endsWith('/token') ? json(200, { access_token: 'at', refresh_token: 'rt', ...bad }) : new Response('', { status: 200 }),
      )
      const r = await exchangeSfCode(args, deps(f as unknown as typeof fetch))
      expect(r).toEqual({ ok: false, code: 'invalid_response' })
      const revoke = f.mock.calls.find((c) => String(c[0]).endsWith('/revoke'))
      expect(revoke).toBeDefined()
    }
  })

  it('refresh_token が無ければ invalid_response', async () => {
    const f = vi.fn(async () => json(200, { access_token: 'at', instance_url: 'https://acme.my.salesforce.com', id: ID_URL }))
    expect(await exchangeSfCode(args, deps(f))).toEqual({ ok: false, code: 'invalid_response' })
  })

  it('通信の失敗は exchange_failed', async () => {
    const f = vi.fn(async () => {
      throw new Error('net')
    })
    expect(await exchangeSfCode(args, deps(f))).toEqual({ ok: false, code: 'exchange_failed' })
  })
})

describe('saveSfConnection', () => {
  const input = {
    spaceId: SPACE,
    orgId: ORG,
    userId: USER,
    loginHost: 'login.salesforce.com',
    refreshToken: 'new-rt',
    instanceUrl: 'https://acme.my.salesforce.com',
    sfOrgId: SF_ORG,
    sfUserId: SF_USER,
  }

  it('行が無ければ作る', async () => {
    const repo = memRepo()
    const f = vi.fn()
    expect(await saveSfConnection(repo, input, deps(f as unknown as typeof fetch))).toEqual({ ok: true })
    expect(repo.rows.get(SPACE)?.refreshTokenEncrypted).toBe('enc:new-rt')
    expect(repo.rows.get(SPACE)?.status).toBe('active')
    expect(f).not.toHaveBeenCalled()
  })

  it('同じ SF 組織へのつなぎ直しは、保存してから古いトークンを revoke する', async () => {
    const repo = memRepo(row({ status: 'needs_reauth', lastErrorCode: 'invalid_grant' }))
    const order: string[] = []
    const f = vi.fn(async (_url: string, init?: RequestInit) => {
      order.push(`revoke:${bodyOf(init).get('token')}:${repo.rows.get(SPACE)?.refreshTokenEncrypted}`)
      return new Response('', { status: 200 })
    })
    expect(await saveSfConnection(repo, input, deps(f as unknown as typeof fetch))).toEqual({ ok: true })
    const r = repo.rows.get(SPACE)!
    expect(r.refreshTokenEncrypted).toBe('enc:new-rt')
    expect(r.status).toBe('active')
    expect(r.lastErrorCode).toBeNull()
    expect(r.tokenVersion).toBe(2)
    expect(order).toEqual(['revoke:old-rt:enc:new-rt'])
  })

  it('読んだあとに別の更新が入っていたら（世代番号が違う）成功にせず、新しいトークンを revoke し、古いトークンは取り消さない', async () => {
    const repo = memRepo(row())
    const origRead = repo.read
    repo.read = async (s) => {
      const r = await origRead(s)
      // 読んだ直後に、更新（Rotation の差し替え）が先に入る
      repo.rows.set(SPACE, { ...repo.rows.get(SPACE)!, refreshTokenEncrypted: 'enc:rotated', tokenVersion: 2 })
      return r
    }
    const f = vi.fn(async () => new Response('', { status: 200 }))
    expect(await saveSfConnection(repo, input, deps(f))).toEqual({ ok: false, code: 'changed' })
    expect(repo.rows.get(SPACE)?.refreshTokenEncrypted).toBe('enc:rotated')
    expect(f).toHaveBeenCalledTimes(1)
    const [, init] = f.mock.calls[0] as unknown as [string, RequestInit]
    expect(bodyOf(init).get('token')).toBe('new-rt')
  })

  it('2 つのつなぎ直しが同じ版を読んだとき、片方だけ成功する。負けた方は自分の新トークンを revoke し、古いトークンの revoke は勝った方だけが 1 回送る', async () => {
    const repo = memRepo(row())
    // 2 つとも読み終えてから、書き込みへ進む
    const origRead = repo.read
    let reads = 0
    let release!: () => void
    const bothRead = new Promise<void>((r) => (release = r))
    repo.read = async (s) => {
      const r = await origRead(s)
      if (++reads === 2) release()
      await bothRead
      return r
    }
    const sent: string[] = []
    const f = vi.fn(async (_url: string, init?: RequestInit) => {
      sent.push(bodyOf(init).get('token') ?? '')
      return new Response('', { status: 200 })
    })
    const [a, b] = await Promise.all([
      saveSfConnection(repo, { ...input, refreshToken: 'rt-a' }, deps(f as unknown as typeof fetch)),
      saveSfConnection(repo, { ...input, refreshToken: 'rt-b' }, deps(f as unknown as typeof fetch)),
    ])
    expect([a, b].filter((r) => r.ok)).toHaveLength(1)
    expect([a, b].filter((r) => !r.ok)).toEqual([{ ok: false, code: 'changed' }])
    const winner = a.ok ? 'rt-a' : 'rt-b'
    const loser = a.ok ? 'rt-b' : 'rt-a'
    expect(repo.rows.get(SPACE)?.refreshTokenEncrypted).toBe(`enc:${winner}`)
    expect(repo.rows.get(SPACE)?.tokenVersion).toBe(2)
    // 負けた方の新トークンと、勝った方が置き換えた古いトークンが 1 回ずつ
    expect([...sent].sort()).toEqual([loser, 'old-rt'].sort())
  })

  it('行が無くて 23505 のとき、同じ space に先に入っていれば changed（新しいトークンを revoke）', async () => {
    const repo = memRepo()
    repo.read = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(row())
    repo.insert = async () => ({ error: '23505' })
    const f = vi.fn(async () => new Response('', { status: 200 }))
    expect(await saveSfConnection(repo, input, deps(f))).toEqual({ ok: false, code: 'changed' })
    expect(f).toHaveBeenCalledTimes(1)
    const [, init] = f.mock.calls[0] as unknown as [string, RequestInit]
    expect(bodyOf(init).get('token')).toBe('new-rt')
  })

  it('古いトークンの revoke が失敗しても成功のまま', async () => {
    const repo = memRepo(row())
    const f = vi.fn(async () => {
      throw new Error('net')
    })
    expect(await saveSfConnection(repo, input, deps(f as unknown as typeof fetch))).toEqual({ ok: true })
  })

  it('SF 組織が前と違えば断り、新しいトークンを revoke する', async () => {
    const repo = memRepo(row({ sfOrgId: SF_ORG_OTHER }))
    const f = vi.fn(async () => new Response('', { status: 200 }))
    expect(await saveSfConnection(repo, input, deps(f))).toEqual({ ok: false, code: 'org_mismatch' })
    expect(repo.rows.get(SPACE)?.refreshTokenEncrypted).toBe('enc:old-rt')
    const [, init] = f.mock.calls[0] as unknown as [string, RequestInit]
    expect(bodyOf(init).get('token')).toBe('new-rt')
  })

  it('同じ組織の別 space がつないでいれば 23505 で断り、新しいトークンを revoke する', async () => {
    const repo = memRepo(row({ spaceId: '44444444-4444-4444-8444-444444444444' }))
    const f = vi.fn(async () => new Response('', { status: 200 }))
    expect(await saveSfConnection(repo, input, deps(f))).toEqual({ ok: false, code: 'duplicate_org' })
    expect(f).toHaveBeenCalledTimes(1)
  })

  it('暗号化に失敗したら保存せず、新しいトークンを revoke する', async () => {
    const repo = memRepo()
    const f = vi.fn(async () => new Response('', { status: 200 }))
    const d = deps(f, { encrypt: async () => { throw new Error('rpc') } })
    expect(await saveSfConnection(repo, input, d)).toEqual({ ok: false, code: 'save_failed' })
    expect(repo.rows.size).toBe(0)
    expect(f).toHaveBeenCalledTimes(1)
  })

  it('読んだあとに行が消えていたら成功にせず、新しいトークンを revoke する（作り直さない）', async () => {
    const repo = memRepo(row())
    const origUpdate = repo.updateConnection
    repo.updateConnection = async (...a) => {
      repo.rows.delete(SPACE)
      return origUpdate(...a)
    }
    const f = vi.fn(async () => new Response('', { status: 200 }))
    expect(await saveSfConnection(repo, input, deps(f))).toEqual({ ok: false, code: 'changed' })
    expect(repo.rows.has(SPACE)).toBe(false)
    expect(f).toHaveBeenCalledTimes(1)
  })
})

describe('disconnectSf', () => {
  it('行を消してから revoke する', async () => {
    const repo = memRepo(row())
    const seen: boolean[] = []
    const f = vi.fn(async () => {
      seen.push(repo.rows.has(SPACE))
      return new Response('', { status: 200 })
    })
    expect(await disconnectSf(repo, SPACE, deps(f))).toEqual({ ok: true, revoked: true })
    expect(seen).toEqual([false])
  })

  it('revoke が失敗しても行は消え、revoked: false', async () => {
    const repo = memRepo(row())
    const f = vi.fn(async () => new Response('', { status: 500 }))
    expect(await disconnectSf(repo, SPACE, deps(f))).toEqual({ ok: true, revoked: false })
    expect(repo.rows.has(SPACE)).toBe(false)
  })

  it('復号に失敗しても行は消す（revoke は送れない）', async () => {
    const repo = memRepo(row())
    const f = vi.fn()
    const d = deps(f as unknown as typeof fetch, { decrypt: async () => { throw new Error('rpc') } })
    expect(await disconnectSf(repo, SPACE, d)).toEqual({ ok: true, revoked: false })
    expect(repo.rows.has(SPACE)).toBe(false)
    expect(f).not.toHaveBeenCalled()
  })

  it('読んだあとにつなぎ直された新しい行は消さない', async () => {
    const repo = memRepo(row())
    const origDelete = repo.deleteIfVersion
    repo.deleteIfVersion = async (s, v) => {
      repo.rows.set(SPACE, row({ refreshTokenEncrypted: 'enc:newer', tokenVersion: 2 }))
      return origDelete(s, v)
    }
    const f = vi.fn()
    expect(await disconnectSf(repo, SPACE, deps(f as unknown as typeof fetch))).toEqual({ ok: false, code: 'changed' })
    expect(repo.rows.get(SPACE)?.refreshTokenEncrypted).toBe('enc:newer')
    expect(f).not.toHaveBeenCalled()
  })

  it('行が無ければ not_connected', async () => {
    expect(await disconnectSf(memRepo(), SPACE, deps(vi.fn() as unknown as typeof fetch))).toEqual({
      ok: false,
      code: 'not_connected',
    })
  })
})

describe('getSfAccessToken', () => {
  it('更新してアクセストークンを返す（Rotation でなければ保存し直さない）', async () => {
    const repo = memRepo(row())
    const f = vi.fn(async () => json(200, { access_token: 'at2', instance_url: 'https://acme.my.salesforce.com' }))
    expect(await getSfAccessToken(repo, SPACE, deps(f))).toEqual({
      ok: true,
      accessToken: 'at2',
      instanceUrl: 'https://acme.my.salesforce.com',
    })
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://login.salesforce.com/services/oauth2/token')
    expect(bodyOf(init).get('grant_type')).toBe('refresh_token')
    expect(bodyOf(init).get('refresh_token')).toBe('old-rt')
    expect(repo.rows.get(SPACE)?.refreshTokenEncrypted).toBe('enc:old-rt')
  })

  it('応答に新しい refresh_token があれば差し替えを保存する（世代番号 +1・借りを外す）', async () => {
    const repo = memRepo(row())
    const f = vi.fn(async () =>
      json(200, { access_token: 'at2', refresh_token: 'rt2', instance_url: 'https://acme.my.salesforce.com' }),
    )
    expect((await getSfAccessToken(repo, SPACE, deps(f))).ok).toBe(true)
    expect(repo.rows.get(SPACE)?.refreshTokenEncrypted).toBe('enc:rt2')
    expect(repo.rows.get(SPACE)?.tokenVersion).toBe(2)
    expect(repo.locks.get(SPACE)).toBeNull()
  })

  it('更新の前に借りを取る（期限は 30 秒）', async () => {
    const repo = memRepo(row())
    const now = Date.parse('2026-12-09T00:00:00.000Z')
    const f = vi.fn(async () => {
      expect(repo.locks.get(SPACE)).toBe('2026-12-09T00:00:30.000Z')
      return json(200, { access_token: 'at2', instance_url: 'https://acme.my.salesforce.com' })
    })
    expect((await getSfAccessToken(repo, SPACE, deps(f, { now: () => now }))).ok).toBe(true)
    expect(f).toHaveBeenCalledTimes(1)
    // Rotation で新しいトークンが来なかった場合は、借りだけ外す
    expect(repo.locks.get(SPACE)).toBeNull()
    expect(repo.rows.get(SPACE)?.tokenVersion).toBe(1)
  })

  it('借りが生きている間は更新を送らず temporary、期限が切れていれば取れる', async () => {
    const now = Date.parse('2026-12-09T00:00:00.000Z')
    const repo = memRepo(row())
    repo.locks.set(SPACE, '2026-12-09T00:00:10.000Z')
    const f = vi.fn(async () => json(200, { access_token: 'at2', instance_url: 'https://acme.my.salesforce.com' }))
    expect(await getSfAccessToken(repo, SPACE, deps(f, { now: () => now }))).toEqual({ ok: false, code: 'temporary' })
    expect(f).not.toHaveBeenCalled()
    expect((await getSfAccessToken(repo, SPACE, deps(f, { now: () => now + 11_000 }))).ok).toBe(true)
    expect(f).toHaveBeenCalledTimes(1)
  })

  it('同じ接続を 2 本が同時に更新しようとしても、更新を送るのは 1 本だけ', async () => {
    const repo = memRepo(row())
    let open!: () => void
    const gate = new Promise<void>((r) => {
      open = r
    })
    const f = vi.fn(async () => {
      await gate
      return json(200, { access_token: 'at2', refresh_token: 'rt2', instance_url: 'https://acme.my.salesforce.com' })
    })
    const d = deps(f)
    const p1 = getSfAccessToken(repo, SPACE, d)
    const p2 = getSfAccessToken(repo, SPACE, d)
    const second = await p2
    open()
    const first = await p1
    expect(f).toHaveBeenCalledTimes(1)
    expect(first.ok).toBe(true)
    expect(second).toEqual({ ok: false, code: 'temporary' })
    expect(repo.rows.get(SPACE)?.refreshTokenEncrypted).toBe('enc:rt2')
  })

  it('差し替えの保存が失敗しても成功を返さない（1 回だけやり直し、だめなら temporary）', async () => {
    const repo = memRepo(row())
    repo.replaceError = 'error'
    const f = vi.fn(async () =>
      json(200, { access_token: 'at2', refresh_token: 'rt2', instance_url: 'https://acme.my.salesforce.com' }),
    )
    expect(await getSfAccessToken(repo, SPACE, deps(f))).toEqual({ ok: false, code: 'temporary' })
    expect(repo.calls.filter((c) => c === 'replace')).toHaveLength(2)
  })

  it('差し替えの保存が 0 件でも成功を返さない', async () => {
    const repo = memRepo(row())
    repo.replaceToken = async () => ({ count: 0, error: null })
    const f = vi.fn(async () =>
      json(200, { access_token: 'at2', refresh_token: 'rt2', instance_url: 'https://acme.my.salesforce.com' }),
    )
    expect(await getSfAccessToken(repo, SPACE, deps(f))).toEqual({ ok: false, code: 'temporary' })
  })

  it('差し替えの暗号化・保存が throw しても、アクセストークンを返さず temporary', async () => {
    const f = vi.fn(async () =>
      json(200, { access_token: 'at2', refresh_token: 'rt2', instance_url: 'https://acme.my.salesforce.com' }),
    )
    const encFail = memRepo(row())
    const r1 = await getSfAccessToken(encFail, SPACE, deps(f, { encrypt: async () => { throw new Error('rpc') } }))
    expect(r1).toEqual({ ok: false, code: 'temporary' })
    expect(encFail.rows.get(SPACE)?.refreshTokenEncrypted).toBe('enc:old-rt')
    const saveThrow = memRepo(row())
    saveThrow.replaceToken = async () => {
      throw new Error('db')
    }
    expect(await getSfAccessToken(saveThrow, SPACE, deps(f))).toEqual({ ok: false, code: 'temporary' })
  })

  it('差し替えの保存が 1 回目で失敗しても、やり直しで通れば成功', async () => {
    const repo = memRepo(row())
    const orig = repo.replaceToken
    let n = 0
    repo.replaceToken = async (...a) => (n++ === 0 ? { count: 0, error: 'error' } : orig(...a))
    const f = vi.fn(async () =>
      json(200, { access_token: 'at2', refresh_token: 'rt2', instance_url: 'https://acme.my.salesforce.com' }),
    )
    expect((await getSfAccessToken(repo, SPACE, deps(f))).ok).toBe(true)
    expect(repo.rows.get(SPACE)?.refreshTokenEncrypted).toBe('enc:rt2')
  })

  it('refresh_token が同じなら差し替えず、借りだけ外す', async () => {
    const repo = memRepo(row())
    const f = vi.fn(async () =>
      json(200, { access_token: 'at2', refresh_token: 'old-rt', instance_url: 'https://acme.my.salesforce.com' }),
    )
    expect((await getSfAccessToken(repo, SPACE, deps(f))).ok).toBe(true)
    expect(repo.calls).not.toContain('replace')
    expect(repo.locks.get(SPACE)).toBeNull()
  })

  it('借りを外す保存が失敗しても結果は変えない', async () => {
    const repo = memRepo(row())
    repo.releaseRefreshLock = async () => {
      throw new Error('db')
    }
    const f = vi.fn(async () => json(200, { access_token: 'at2', instance_url: 'https://acme.my.salesforce.com' }))
    expect((await getSfAccessToken(repo, SPACE, deps(f))).ok).toBe(true)
  })

  it.each([
    ['5xx', async () => new Response('', { status: 503 })],
    ['通信の失敗', async () => { throw new Error('net') }],
    ['invalid_client', async () => json(400, { error: 'invalid_client' })],
    ['invalid_grant', async () => json(400, { error: 'invalid_grant' })],
  ])('%s でも借りを外す', async (_l, impl) => {
    const repo = memRepo(row())
    await getSfAccessToken(repo, SPACE, deps(vi.fn(impl) as unknown as typeof fetch))
    expect(repo.locks.get(SPACE)).toBeNull()
  })

  it('invalid_grant で needs_reauth にし、1 回知らせる', async () => {
    const repo = memRepo(row())
    const onNeedsReauth = vi.fn()
    const f = vi.fn(async () => json(400, { error: 'invalid_grant' }))
    expect(await getSfAccessToken(repo, SPACE, deps(f, { onNeedsReauth }))).toEqual({ ok: false, code: 'needs_reauth' })
    expect(repo.rows.get(SPACE)?.status).toBe('needs_reauth')
    expect(repo.rows.get(SPACE)?.lastErrorCode).toBe('invalid_grant')
    expect(onNeedsReauth).toHaveBeenCalledTimes(1)
  })

  it('復号結果が空なら needs_reauth', async () => {
    const repo = memRepo(row({ refreshTokenEncrypted: 'broken' }))
    const f = vi.fn()
    const r = await getSfAccessToken(repo, SPACE, deps(f as unknown as typeof fetch))
    expect(r).toEqual({ ok: false, code: 'needs_reauth' })
    expect(repo.rows.get(SPACE)?.lastErrorCode).toBe('decrypt_empty')
    expect(f).not.toHaveBeenCalled()
  })

  it.each([
    ['5xx', async () => new Response('', { status: 503 })],
    ['429', async () => new Response('', { status: 429 })],
    ['通信の失敗', async () => { throw new Error('net') }],
  ])('%s では何も変えず temporary', async (_l, impl) => {
    const repo = memRepo(row())
    const r = await getSfAccessToken(repo, SPACE, deps(vi.fn(impl) as unknown as typeof fetch))
    expect(r).toEqual({ ok: false, code: 'temporary' })
    expect(repo.rows.get(SPACE)?.status).toBe('active')
  })

  it('復号の RPC が失敗したら何も変えず temporary', async () => {
    const repo = memRepo(row())
    const d = deps(vi.fn() as unknown as typeof fetch, { decrypt: async () => { throw new Error('rpc') } })
    expect(await getSfAccessToken(repo, SPACE, d)).toEqual({ ok: false, code: 'temporary' })
    expect(repo.rows.get(SPACE)?.status).toBe('active')
  })

  it('invalid_client は何も変えず、運営へ知らせる', async () => {
    const repo = memRepo(row())
    const onConfigError = vi.fn()
    const f = vi.fn(async () => json(400, { error: 'invalid_client' }))
    expect(await getSfAccessToken(repo, SPACE, deps(f, { onConfigError }))).toEqual({ ok: false, code: 'config_error' })
    expect(repo.rows.get(SPACE)?.status).toBe('active')
    expect(onConfigError).toHaveBeenCalledWith('invalid_client')
  })

  it('needs_reauth の行は試さない', async () => {
    const repo = memRepo(row({ status: 'needs_reauth' }))
    const f = vi.fn()
    expect(await getSfAccessToken(repo, SPACE, deps(f as unknown as typeof fetch))).toEqual({ ok: false, code: 'needs_reauth' })
    expect(f).not.toHaveBeenCalled()
  })

  it('直前につなぎ直された行は needs_reauth にしない（世代番号で条件を付ける）', async () => {
    const repo = memRepo(row())
    const onNeedsReauth = vi.fn()
    const f = vi.fn(async () => {
      repo.rows.set(SPACE, row({ refreshTokenEncrypted: 'enc:fresh', tokenVersion: 2 }))
      return json(400, { error: 'invalid_grant' })
    })
    await getSfAccessToken(repo, SPACE, deps(f, { onNeedsReauth }))
    expect(repo.rows.get(SPACE)?.status).toBe('active')
    expect(onNeedsReauth).not.toHaveBeenCalled()
  })

  it('行が無ければ not_connected', async () => {
    expect(await getSfAccessToken(memRepo(), SPACE, deps(vi.fn() as unknown as typeof fetch))).toEqual({
      ok: false,
      code: 'not_connected',
    })
  })
})

describe('supabaseSfConnRepo（DB の比較条件）', () => {
  /** 呼ばれた順の操作を記録する、連鎖できる代役 */
  function recorder() {
    const ops: { kind: string; payload?: unknown; filters: [string, string, unknown][] }[] = []
    const builder = (kind: string, payload?: unknown) => {
      const op = { kind, payload, filters: [] as [string, string, unknown][] }
      ops.push(op)
      const b: Record<string, unknown> = {}
      b.eq = (c: string, v: unknown) => (op.filters.push([c, 'eq', v]), b)
      b.or = (v: string) => (op.filters.push(['or', 'or', v]), b)
      b.select = () => Promise.resolve({ data: [{ space_id: SPACE }], error: null })
      return b
    }
    const db = {
      from: () => ({
        update: (p: unknown) => builder('update', p),
        delete: () => builder('delete'),
      }),
    }
    return { ops, repo: supabaseSfConnRepo(db as never) }
  }

  it('暗号文を条件に使わず、世代番号で比べる（URL に載せない）', async () => {
    const { ops, repo } = recorder()
    await repo.deleteIfVersion(SPACE, 3)
    await repo.markNeedsReauth(SPACE, 3, 'invalid_grant')
    await repo.replaceToken(SPACE, 3, 'enc:new')
    await repo.releaseRefreshLock(SPACE, 3)
    await repo.updateConnection(SPACE, SF_ORG, 3, { refreshTokenEncrypted: 'enc:new' })
    await repo.acquireRefreshLock(SPACE, 3, '2026-12-09T00:00:30.000Z', '2026-12-09T00:00:00.000Z')
    expect(ops).toHaveLength(6)
    for (const op of ops) {
      expect(op.filters.map((f) => f[0])).not.toContain('refresh_token_encrypted')
      expect(op.filters).toContainEqual(['token_version', 'eq', 3])
    }
  })

  it('トークンを書き換える update は世代番号を +1 し、借りを外す', async () => {
    const { ops, repo } = recorder()
    await repo.replaceToken(SPACE, 3, 'enc:new')
    await repo.updateConnection(SPACE, SF_ORG, 3, { refreshTokenEncrypted: 'enc:new2' })
    expect(ops[0].payload).toEqual({ refresh_token_encrypted: 'enc:new', token_version: 4, refresh_lock_until: null })
    expect(ops[1].payload).toMatchObject({ refresh_token_encrypted: 'enc:new2', token_version: 4, refresh_lock_until: null })
  })

  it('借りは active・世代番号・借り無しか期限切れの行だけに付く', async () => {
    const { ops, repo } = recorder()
    expect(await repo.acquireRefreshLock(SPACE, 3, 'U', 'N')).toEqual({ count: 1, error: null })
    expect(ops[0].payload).toEqual({ refresh_lock_until: 'U' })
    expect(ops[0].filters).toContainEqual(['status', 'eq', 'active'])
    expect(ops[0].filters).toContainEqual(['or', 'or', 'refresh_lock_until.is.null,refresh_lock_until.lt.N'])
  })
})
