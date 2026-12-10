import { describe, expect, it, vi } from 'vitest'
import {
  exchangeSfCode,
  revokeSfToken,
  saveSfConnection,
  disconnectSf,
  getSfAccessToken,
  supabaseSfConnRepo,
  type SfConnKey,
  type SfConnRepo,
  type SfConnRow,
  type SfDeps,
} from '@/lib/crm/sf/tokenStore'

const CONN = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const CONN_NEW = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const SPACE = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const USER = '33333333-3333-4333-8333-333333333333'
const SF_ORG = '00D000000000062EAA'
const NEEDS_AT = '2026-12-09T00:05:00.000Z'
const SF_ORG_OTHER = '00D000000000063EAA'
const SF_USER = '005A0000000abcDIAQ'
const ID_URL = 'https://login.salesforce.com/id/00D000000000062/005A0000000abcD'

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

/** 手元の表（space ごとに 1 行）。暗号は 'enc:' を付けるだけの代役。借りは行ごとに期限（clock の ms）と持ち主を持つ */
type Lock = { until: number; owner: string } | null
type MemRepo = SfConnRepo & {
  rows: Map<string, SfConnRow>
  locks: Map<string, Lock>
  /** 送信の印（refresh_sent_at）が付いている space */
  sent: Set<string>
  clock: { now: number }
  insertError?: string
  replaceError?: string
  beginError?: string
  calls: string[]
}
function memRepo(initial?: SfConnRow): MemRepo {
  const rows = new Map<string, SfConnRow>()
  const locks = new Map<string, Lock>()
  const sent = new Set<string>()
  if (initial) {
    rows.set(initial.spaceId, { ...initial })
    locks.set(initial.spaceId, null)
  }
  /** conn_id と世代番号の両方が合う行 */
  const hit = (k: SfConnKey) => {
    const r = rows.get(k.spaceId)
    return r && r.connId === k.connId && r.tokenVersion === k.version ? r : undefined
  }
  const repo: MemRepo = {
    rows,
    locks,
    sent,
    clock: { now: Date.parse('2026-12-09T00:00:00.000Z') },
    calls: [],
    insertError: undefined,
    replaceError: undefined,
    beginError: undefined,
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
    async updateConnection(key: SfConnKey, sfOrgId: string, fields: Partial<SfConnRow>) {
      const r = hit(key)
      if (!r || r.sfOrgId !== sfOrgId) return { count: 0, error: null }
      rows.set(key.spaceId, { ...r, ...fields, connId: r.connId, tokenVersion: key.version + 1 })
      locks.set(key.spaceId, null)
      sent.delete(key.spaceId)
      return { count: 1, error: null }
    },
    async deleteConnection(key: SfConnKey) {
      if (!hit(key)) return { count: 0, error: null }
      rows.delete(key.spaceId)
      locks.delete(key.spaceId)
      sent.delete(key.spaceId)
      return { count: 1, error: null }
    },
    async markNeedsReauth(key: SfConnKey, owner: string | null, code: string) {
      repo.calls.push(`needs_reauth:${code}`)
      const r = hit(key)
      if (!r || r.status !== 'active') return { count: 0, error: null }
      if (owner !== null && locks.get(key.spaceId)?.owner !== owner) return { count: 0, error: null }
      rows.set(key.spaceId, { ...r, status: 'needs_reauth', lastErrorCode: code, needsReauthAt: NEEDS_AT })
      locks.set(key.spaceId, null)
      sent.delete(key.spaceId)
      return { count: 1, error: null }
    },
    async acquireRefreshLock(key: SfConnKey, owner: string, seconds: number) {
      repo.calls.push('acquire')
      const r = hit(key)
      const lock = locks.get(key.spaceId) ?? null
      if (!r || r.status !== 'active') return { count: 0, error: null }
      const expired = lock === null || lock.until < repo.clock.now
      if (sent.has(key.spaceId)) {
        // 送信済みの行には借りを渡さない。借りが切れていたら結果の分からない世代として needs_reauth
        if (expired) {
          rows.set(key.spaceId, { ...r, status: 'needs_reauth', lastErrorCode: 'refresh_unknown', needsReauthAt: NEEDS_AT })
          locks.set(key.spaceId, null)
          sent.delete(key.spaceId)
        }
        return { count: 0, error: null }
      }
      if (!expired) return { count: 0, error: null }
      locks.set(key.spaceId, { until: repo.clock.now + seconds * 1000, owner })
      return { count: 1, error: null }
    },
    async beginRefresh(key: SfConnKey, owner: string) {
      repo.calls.push('begin')
      if (repo.beginError) return { count: 0, error: repo.beginError }
      const r = hit(key)
      const lock = locks.get(key.spaceId) ?? null
      if (!r || r.status !== 'active' || sent.has(key.spaceId)) return { count: 0, error: null }
      if (!lock || lock.owner !== owner || lock.until < repo.clock.now) return { count: 0, error: null }
      sent.add(key.spaceId)
      return { count: 1, error: null }
    },
    async replaceToken(key: SfConnKey, owner: string, newEnc: string) {
      repo.calls.push('replace')
      if (repo.replaceError) return { count: 0, error: repo.replaceError }
      const r = hit(key)
      if (!r || locks.get(key.spaceId)?.owner !== owner) return { count: 0, error: null }
      rows.set(key.spaceId, { ...r, refreshTokenEncrypted: newEnc, tokenVersion: key.version + 1 })
      locks.set(key.spaceId, null)
      sent.delete(key.spaceId)
      return { count: 1, error: null }
    },
    async releaseRefreshLock(key: SfConnKey, owner: string) {
      repo.calls.push('release')
      if (!hit(key) || locks.get(key.spaceId)?.owner !== owner) return { count: 0, error: null }
      locks.set(key.spaceId, null)
      sent.delete(key.spaceId)
      return { count: 1, error: null }
    },
  }
  return repo
}

function row(overrides: Partial<SfConnRow> = {}): SfConnRow {
  return {
    connId: CONN,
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
    expect(repo.rows.get(SPACE)?.connId).toMatch(/^[0-9a-f-]{36}$/)
    expect(repo.rows.get(SPACE)?.tokenVersion).toBe(1)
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
    expect(r.connId).toBe(CONN) // つなぎ直しでは conn_id を変えない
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

  it('切断して作り直された行（世代番号は同じ 1 でも conn_id が違う）には書かず、新しいトークンを revoke する', async () => {
    const repo = memRepo(row())
    const origRead = repo.read
    repo.read = async (s) => {
      const r = await origRead(s)
      repo.rows.set(SPACE, row({ connId: CONN_NEW, refreshTokenEncrypted: 'enc:recreated' }))
      return r
    }
    const f = vi.fn(async () => new Response('', { status: 200 }))
    expect(await saveSfConnection(repo, input, deps(f))).toEqual({ ok: false, code: 'changed' })
    expect(repo.rows.get(SPACE)?.refreshTokenEncrypted).toBe('enc:recreated')
    expect(f).toHaveBeenCalledTimes(1)
  })

  describe('保存の成否（DB が断ったと確定できるか）', () => {
    const okFetch = () => vi.fn(async () => new Response('', { status: 200 }))
    const sentTokens = (f: ReturnType<typeof vi.fn>) =>
      f.mock.calls.map((c) => bodyOf(c[1] as RequestInit).get('token'))

    it('更新を DB が断った（SQLSTATE）なら、新しいトークンを revoke して save_failed', async () => {
      const repo = memRepo(row())
      repo.updateConnection = async () => ({ count: 0, error: '42501' })
      const f = okFetch()
      expect(await saveSfConnection(repo, input, deps(f))).toEqual({ ok: false, code: 'save_failed' })
      expect(sentTokens(f)).toEqual(['new-rt'])
    })

    it('挿入を DB が断った（SQLSTATE・PGRST）なら、新しいトークンを revoke して save_failed', async () => {
      for (const code of ['22P02', '23502', '42501', 'PGRST102', 'PGRST204']) {
        const empty = memRepo()
        empty.insertError = code
        const g = okFetch()
        expect(await saveSfConnection(empty, input, deps(g))).toEqual({ ok: false, code: 'save_failed' })
        expect(sentTokens(g)).toEqual(['new-rt'])
      }
    })

    it('接続・内部・認証のコード（08007・57P01・40003・XX000・PGRST001・PGRST111・PGRST112・PGRST301）は結果が分からないので revoke しない', async () => {
      for (const code of ['08007', '57P01', '40003', 'XX000', 'PGRST001', 'PGRST111', 'PGRST112', 'PGRST301']) {
        const empty = memRepo()
        empty.insertError = code
        const g = okFetch()
        expect(await saveSfConnection(empty, input, deps(g))).toEqual({ ok: false, code: 'save_failed' })
        expect(g).not.toHaveBeenCalled()

        const repo = memRepo(row())
        repo.updateConnection = async () => ({ count: 0, error: code })
        const f = okFetch()
        expect(await saveSfConnection(repo, input, deps(f))).toEqual({ ok: false, code: 'save_failed' })
        expect(f).not.toHaveBeenCalled()
      }
    })

    it('コードの無いエラー（通信の失敗など）は結果が分からないので revoke しない。読み直して決めない', async () => {
      const repo = memRepo(row())
      const orig = repo.updateConnection
      repo.updateConnection = async (...a) => {
        await orig(...a)
        return { count: 0, error: 'error' } // 書けたが応答が失われた
      }
      const f = okFetch()
      expect(await saveSfConnection(repo, input, deps(f))).toEqual({ ok: false, code: 'save_failed' })
      expect(f).not.toHaveBeenCalled()
      // 古いトークンも取り消さない（保存済みの新しいトークンを守る）
      expect(repo.rows.get(SPACE)?.refreshTokenEncrypted).toBe('enc:new-rt')

      const empty = memRepo()
      empty.insertError = 'error'
      const g = okFetch()
      expect(await saveSfConnection(empty, input, deps(g))).toEqual({ ok: false, code: 'save_failed' })
      expect(g).not.toHaveBeenCalled()
    })

    it('更新・挿入が例外でも結果は分からないので revoke せず save_failed', async () => {
      const repo = memRepo(row())
      repo.updateConnection = async () => {
        throw new Error('timeout')
      }
      const f = okFetch()
      expect(await saveSfConnection(repo, input, deps(f))).toEqual({ ok: false, code: 'save_failed' })
      expect(f).not.toHaveBeenCalled()

      const empty = memRepo()
      empty.insert = async () => {
        throw new Error('timeout')
      }
      const g = okFetch()
      expect(await saveSfConnection(empty, input, deps(g))).toEqual({ ok: false, code: 'save_failed' })
      expect(g).not.toHaveBeenCalled()
    })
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

  it('削除を DB が断ったと確定したとき（42501・23503・57014・40001・PGRST204）は、接続が残るので revoke せず failed', async () => {
    for (const code of ['42501', '23503', '57014', '40001', 'PGRST204']) {
      const repo = memRepo(row())
      repo.deleteConnection = async () => ({ count: 0, error: code })
      const f = vi.fn(async () => new Response('', { status: 200 }))
      expect(await disconnectSf(repo, SPACE, deps(f as unknown as typeof fetch))).toEqual({ ok: false, code: 'failed' })
      expect(f).not.toHaveBeenCalled()
    }
  })

  it('削除の結果が分からないとき（57P01・08007・40003・PGRST111・PGRST112・コードなし・例外）は、復号できたトークンを revoke してから failed を返す', async () => {
    const tokens = (f: ReturnType<typeof vi.fn>) => f.mock.calls.map((c) => bodyOf(c[1] as RequestInit).get('token'))
    for (const impl of [
      async () => ({ count: 0, error: 'error' }),
      async () => ({ count: 0, error: '57P01' }),
      async () => ({ count: 0, error: '08007' }),
      async () => ({ count: 0, error: '40003' }),
      async () => ({ count: 0, error: 'PGRST111' }),
      async () => ({ count: 0, error: 'PGRST112' }),
      async (): Promise<{ count: number; error: string | null }> => {
        throw new Error('timeout')
      },
    ]) {
      const repo = memRepo(row())
      repo.deleteConnection = impl
      const f = vi.fn(async () => new Response('', { status: 200 }))
      expect(await disconnectSf(repo, SPACE, deps(f as unknown as typeof fetch))).toEqual({ ok: false, code: 'failed' })
      expect(tokens(f)).toEqual(['old-rt'])
    }
  })

  it('削除が分からなくて、復号もできなかったら revoke は送れず failed', async () => {
    const repo = memRepo(row())
    repo.deleteConnection = async () => ({ count: 0, error: 'error' })
    const f = vi.fn()
    const d = deps(f as unknown as typeof fetch, { decrypt: async () => { throw new Error('rpc') } })
    expect(await disconnectSf(repo, SPACE, d)).toEqual({ ok: false, code: 'failed' })
    expect(f).not.toHaveBeenCalled()
  })

  it('読んだあとにつなぎ直された新しい行は消さない', async () => {
    const repo = memRepo(row())
    const origDelete = repo.deleteConnection
    repo.deleteConnection = async (k) => {
      repo.rows.set(SPACE, row({ refreshTokenEncrypted: 'enc:newer', tokenVersion: 2 }))
      return origDelete(k)
    }
    const f = vi.fn()
    expect(await disconnectSf(repo, SPACE, deps(f as unknown as typeof fetch))).toEqual({ ok: false, code: 'changed' })
    expect(repo.rows.get(SPACE)?.refreshTokenEncrypted).toBe('enc:newer')
    expect(f).not.toHaveBeenCalled()
  })

  it('切断して作り直された行（世代番号は同じ 1・conn_id が違う）は、古い行を読んだ切断では消えない', async () => {
    const repo = memRepo(row())
    const origDelete = repo.deleteConnection
    repo.deleteConnection = async (k) => {
      // 別の切断→作り直しが先に入り、世代番号が 1 に戻った行ができる
      repo.rows.set(SPACE, row({ connId: CONN_NEW, refreshTokenEncrypted: 'enc:recreated', tokenVersion: 1 }))
      return origDelete(k)
    }
    const f = vi.fn()
    expect(await disconnectSf(repo, SPACE, deps(f as unknown as typeof fetch))).toEqual({ ok: false, code: 'changed' })
    expect(repo.rows.get(SPACE)?.connId).toBe(CONN_NEW)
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
  it('更新してアクセストークンを返す（新しい refresh_token を保存する）', async () => {
    const repo = memRepo(row())
    const f = vi.fn(async () =>
      json(200, { access_token: 'at2', refresh_token: 'rt2', instance_url: 'https://acme.my.salesforce.com' }),
    )
    expect(await getSfAccessToken(repo, SPACE, deps(f))).toEqual({
      ok: true,
      accessToken: 'at2',
      instanceUrl: 'https://acme.my.salesforce.com',
    })
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://login.salesforce.com/services/oauth2/token')
    expect(bodyOf(init).get('grant_type')).toBe('refresh_token')
    expect(bodyOf(init).get('refresh_token')).toBe('old-rt')
    expect(repo.rows.get(SPACE)?.refreshTokenEncrypted).toBe('enc:rt2')
  })

  it('応答に新しい refresh_token があれば差し替えを保存する（世代番号 +1・借りを外す）', async () => {
    const repo = memRepo(row())
    const f = vi.fn(async () =>
      json(200, { access_token: 'at2', refresh_token: 'rt2', instance_url: 'https://acme.my.salesforce.com' }),
    )
    expect((await getSfAccessToken(repo, SPACE, deps(f))).ok).toBe(true)
    expect(repo.rows.get(SPACE)?.refreshTokenEncrypted).toBe('enc:rt2')
    expect(repo.rows.get(SPACE)?.tokenVersion).toBe(2)
    expect(repo.rows.get(SPACE)?.connId).toBe(CONN)
    expect(repo.locks.get(SPACE)).toBeNull()
  })

  it('更新の前に借りを取る（期限は 30 秒・持ち主つき）', async () => {
    const repo = memRepo(row())
    const f = vi.fn(async () => {
      expect(repo.locks.get(SPACE)?.until).toBe(repo.clock.now + 30_000)
      expect(repo.locks.get(SPACE)?.owner).toMatch(/^[0-9a-f-]{36}$/)
      return json(200, { access_token: 'at2', refresh_token: 'rt2', instance_url: 'https://acme.my.salesforce.com' })
    })
    expect((await getSfAccessToken(repo, SPACE, deps(f))).ok).toBe(true)
    expect(f).toHaveBeenCalledTimes(1)
    // 差し替えを保存すると借りが外れる
    expect(repo.locks.get(SPACE)).toBeNull()
    expect(repo.rows.get(SPACE)?.tokenVersion).toBe(2)
  })

  it('借りが生きている間は更新を送らず temporary、期限が切れていれば取れる', async () => {
    const repo = memRepo(row())
    repo.locks.set(SPACE, { until: repo.clock.now + 10_000, owner: 'other' })
    const f = vi.fn(async () =>
      json(200, { access_token: 'at2', refresh_token: 'rt2', instance_url: 'https://acme.my.salesforce.com' }),
    )
    expect(await getSfAccessToken(repo, SPACE, deps(f))).toEqual({ ok: false, code: 'temporary' })
    expect(f).not.toHaveBeenCalled()
    repo.clock.now += 11_000 // DB の時刻が進んで期限が切れた
    expect((await getSfAccessToken(repo, SPACE, deps(f))).ok).toBe(true)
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

  describe('送信の印（refresh_sent_at）', () => {
    const rotated = async () =>
      json(200, { access_token: 'at2', refresh_token: 'rt2', instance_url: 'https://acme.my.salesforce.com' })

    it('更新を送る直前に印を付ける（借りを取った後・復号の後）。印が付いてから送る', async () => {
      const repo = memRepo(row())
      const seen: boolean[] = []
      const f = vi.fn(async () => {
        seen.push(repo.sent.has(SPACE))
        return rotated()
      })
      expect((await getSfAccessToken(repo, SPACE, deps(f))).ok).toBe(true)
      expect(seen).toEqual([true])
      expect(repo.calls.slice(0, 2)).toEqual(['acquire', 'begin'])
    })

    it('印を付けられなかったら（false）送らず、借りを外して temporary', async () => {
      const repo = memRepo(row())
      const orig = repo.beginRefresh
      repo.beginRefresh = async (...a) => {
        repo.locks.set(SPACE, { until: repo.clock.now - 1, owner: 'x' }) // 借りの期限が切れていた
        return orig(...a)
      }
      const f = vi.fn(rotated)
      expect(await getSfAccessToken(repo, SPACE, deps(f))).toEqual({ ok: false, code: 'temporary' })
      expect(f).not.toHaveBeenCalled()
      expect(repo.sent.has(SPACE)).toBe(false)
    })

    it('印を付ける DB 呼び出しがエラー・例外でも送らず temporary', async () => {
      const repo = memRepo(row())
      repo.beginError = '57014'
      const f = vi.fn(rotated)
      expect(await getSfAccessToken(repo, SPACE, deps(f))).toEqual({ ok: false, code: 'temporary' })
      expect(f).not.toHaveBeenCalled()

      const repo2 = memRepo(row())
      repo2.beginRefresh = async () => {
        throw new Error('db')
      }
      expect(await getSfAccessToken(repo2, SPACE, deps(f))).toEqual({ ok: false, code: 'temporary' })
      expect(f).not.toHaveBeenCalled()
    })

    it('差し替えを保存できたら印も借りも外れる（replaceToken が外す）', async () => {
      const repo = memRepo(row())
      expect((await getSfAccessToken(repo, SPACE, deps(vi.fn(rotated)))).ok).toBe(true)
      expect(repo.sent.has(SPACE)).toBe(false)
      expect(repo.locks.get(SPACE)).toBeNull()
    })

    it.each([
      ['refresh_token が無い', { access_token: 'at2', instance_url: 'https://acme.my.salesforce.com' }],
      ['refresh_token が空', { access_token: 'at2', refresh_token: '', instance_url: 'https://acme.my.salesforce.com' }],
      ['refresh_token が古いものと同じ', { access_token: 'at2', refresh_token: 'old-rt', instance_url: 'https://acme.my.salesforce.com' }],
      ['本文が {}', {}],
    ])('200 で %s と、Rotation の結果が分からないので temporary・運営へ rotation_missing・印も借りも残す', async (_l, body) => {
      const repo = memRepo(row())
      const onConfigError = vi.fn()
      const f = vi.fn(async () => json(200, body))
      expect(await getSfAccessToken(repo, SPACE, deps(f, { onConfigError }))).toEqual({ ok: false, code: 'temporary' })
      expect(onConfigError).toHaveBeenCalledTimes(1)
      expect(onConfigError).toHaveBeenCalledWith('rotation_missing')
      expect(repo.sent.has(SPACE)).toBe(true)
      expect(repo.locks.get(SPACE)).not.toBeNull()
      expect(repo.calls).not.toContain('release')
      expect(repo.calls).not.toContain('replace')
      expect(repo.rows.get(SPACE)?.refreshTokenEncrypted).toBe('enc:old-rt')
      // 借りの期限が切れても古いトークンは送らず、refresh_unknown になる
      repo.clock.now += 31_000
      expect((await getSfAccessToken(repo, SPACE, deps(f, { onConfigError }))).ok).toBe(false)
      expect(f).toHaveBeenCalledTimes(1)
      expect(repo.rows.get(SPACE)?.status).toBe('needs_reauth')
      expect(repo.rows.get(SPACE)?.lastErrorCode).toBe('refresh_unknown')
    })

    it('rotation_missing の知らせが失敗しても結果は変えない', async () => {
      const repo = memRepo(row())
      const onConfigError = vi.fn(async () => {
        throw new Error('notify')
      })
      const f = vi.fn(async () => json(200, { access_token: 'at2' }))
      expect(await getSfAccessToken(repo, SPACE, deps(f, { onConfigError }))).toEqual({ ok: false, code: 'temporary' })
      expect(repo.sent.has(SPACE)).toBe(true)
    })

    it.each([
      ['429', async () => new Response('', { status: 429 })],
      ['invalid_client', async () => json(400, { error: 'invalid_client' })],
    ])('%s は SF が差し替えていないので、印も借りも外して次回に回す', async (_l, impl) => {
      const repo = memRepo(row())
      await getSfAccessToken(repo, SPACE, deps(vi.fn(impl) as unknown as typeof fetch))
      expect(repo.sent.has(SPACE)).toBe(false)
      expect(repo.locks.get(SPACE)).toBeNull()
      expect(repo.rows.get(SPACE)?.status).toBe('active')
    })

    it.each([500, 502, 503, 504])('%s は SF 側で処理済みかもしれないので、印も借りも残して temporary。次の呼び出しで古いトークンを送らない', async (status) => {
      const repo = memRepo(row())
      const f = vi.fn(async () => new Response('', { status }))
      expect(await getSfAccessToken(repo, SPACE, deps(f))).toEqual({ ok: false, code: 'temporary' })
      expect(repo.sent.has(SPACE)).toBe(true)
      expect(repo.locks.get(SPACE)).not.toBeNull()
      expect(repo.calls).not.toContain('release')
      // 借りの期限内も、期限が切れたあとも、同じ世代の古いトークンを送り直さない
      expect(await getSfAccessToken(repo, SPACE, deps(f))).toEqual({ ok: false, code: 'temporary' })
      repo.clock.now += 31_000
      expect((await getSfAccessToken(repo, SPACE, deps(f))).ok).toBe(false)
      expect(f).toHaveBeenCalledTimes(1)
      expect(repo.rows.get(SPACE)?.lastErrorCode).toBe('refresh_unknown')
    })

    it('通信の失敗・打ち切りは結果が分からないので、印も借りも残して temporary', async () => {
      const repo = memRepo(row())
      const f = vi.fn(async () => {
        throw new Error('timeout')
      })
      expect(await getSfAccessToken(repo, SPACE, deps(f as unknown as typeof fetch))).toEqual({ ok: false, code: 'temporary' })
      expect(repo.sent.has(SPACE)).toBe(true)
      expect(repo.locks.get(SPACE)).not.toBeNull()
      expect(repo.calls).not.toContain('release')
    })

    it('印が残ったまま借りが切れたら、二度と送らず needs_reauth（refresh_unknown）にする', async () => {
      const repo = memRepo(row())
      const f = vi.fn(async () => {
        throw new Error('timeout')
      })
      await getSfAccessToken(repo, SPACE, deps(f as unknown as typeof fetch))
      expect(f).toHaveBeenCalledTimes(1)
      // 借りの期限内は、ほかの更新も送らない
      expect(await getSfAccessToken(repo, SPACE, deps(f as unknown as typeof fetch))).toEqual({ ok: false, code: 'temporary' })
      expect(f).toHaveBeenCalledTimes(1)
      // 期限が切れたら、同じ世代の古いトークンは送り直さない
      repo.clock.now += 31_000
      expect((await getSfAccessToken(repo, SPACE, deps(f as unknown as typeof fetch))).ok).toBe(false)
      expect(f).toHaveBeenCalledTimes(1)
      expect(repo.rows.get(SPACE)?.status).toBe('needs_reauth')
      expect(repo.rows.get(SPACE)?.lastErrorCode).toBe('refresh_unknown')
      expect(await getSfAccessToken(repo, SPACE, deps(f as unknown as typeof fetch))).toEqual({ ok: false, code: 'needs_reauth' })
      expect(f).toHaveBeenCalledTimes(1)
    })

    it('借りの期限切れで DB が refresh_unknown にしたときも、再接続の知らせを 1 回出す（読み直した行で）', async () => {
      const repo = memRepo(row())
      const f = vi.fn(async () => {
        throw new Error('timeout')
      })
      const onNeedsReauth = vi.fn()
      await getSfAccessToken(repo, SPACE, deps(f as unknown as typeof fetch, { onNeedsReauth }))
      expect(onNeedsReauth).not.toHaveBeenCalled()
      repo.clock.now += 31_000
      expect(await getSfAccessToken(repo, SPACE, deps(f as unknown as typeof fetch, { onNeedsReauth }))).toEqual({ ok: false, code: 'needs_reauth' })
      expect(onNeedsReauth).toHaveBeenCalledTimes(1)
      expect(onNeedsReauth).toHaveBeenCalledWith(expect.objectContaining({ status: 'needs_reauth', needsReauthAt: NEEDS_AT, connId: CONN }), 'refresh_unknown')
    })

    it('借りが取れなかっただけ（別の更新が動いている）では知らせない', async () => {
      const repo = memRepo(row())
      repo.locks.set(SPACE, { until: repo.clock.now + 30_000, owner: 'other' })
      const onNeedsReauth = vi.fn()
      expect(await getSfAccessToken(repo, SPACE, deps(vi.fn() as unknown as typeof fetch, { onNeedsReauth }))).toEqual({ ok: false, code: 'temporary' })
      expect(onNeedsReauth).not.toHaveBeenCalled()
    })

    it('すでに needs_reauth の行は、呼ぶたびに知らせの口へ渡す（前の保存が失敗していても次で届くように）', async () => {
      const repo = memRepo(row({ status: 'needs_reauth', lastErrorCode: 'invalid_grant', needsReauthAt: NEEDS_AT }))
      const onNeedsReauth = vi.fn()
      const f = vi.fn()
      expect(await getSfAccessToken(repo, SPACE, deps(f as unknown as typeof fetch, { onNeedsReauth }))).toEqual({ ok: false, code: 'needs_reauth' })
      expect(await getSfAccessToken(repo, SPACE, deps(f as unknown as typeof fetch, { onNeedsReauth }))).toEqual({ ok: false, code: 'needs_reauth' })
      expect(onNeedsReauth).toHaveBeenCalledTimes(2)
      expect(onNeedsReauth).toHaveBeenCalledWith(expect.objectContaining({ needsReauthAt: NEEDS_AT }), 'invalid_grant')
      expect(f).not.toHaveBeenCalled()
    })

    it('invalid_grant で needs_reauth にしたときは、更新後の行（時刻つき）を知らせの口へ渡す', async () => {
      const repo = memRepo(row())
      const onNeedsReauth = vi.fn()
      const f = vi.fn(async () => json(400, { error: 'invalid_grant' }))
      await getSfAccessToken(repo, SPACE, deps(f, { onNeedsReauth }))
      expect(onNeedsReauth).toHaveBeenCalledTimes(1)
      expect(onNeedsReauth).toHaveBeenCalledWith(expect.objectContaining({ needsReauthAt: NEEDS_AT, status: 'needs_reauth' }), 'invalid_grant')
    })

    it('200 でも本文が読めないときは結果が分からないので、印も借りも残す', async () => {
      const repo = memRepo(row())
      const f = vi.fn(async () => new Response('not json', { status: 200 }))
      expect(await getSfAccessToken(repo, SPACE, deps(f))).toEqual({ ok: false, code: 'temporary' })
      expect(repo.sent.has(SPACE)).toBe(true)
    })
  })

  describe('受け取った新しいトークンを 2 回保存できなかったとき', () => {
    const rotatedFetch = () =>
      vi.fn(async (url: string) => {
        if (String(url).endsWith('/revoke')) return new Response('', { status: 200 })
        return json(200, { access_token: 'at2', refresh_token: 'rt2', instance_url: 'https://acme.my.salesforce.com' })
      })
    const revokedTokens = (f: ReturnType<typeof vi.fn>) =>
      f.mock.calls
        .filter((c) => String(c[0]).endsWith('/revoke'))
        .map((c) => bodyOf(c[1] as RequestInit).get('token'))

    it('保存がエラー: 1 回だけやり直し、新しいトークンを revoke し、同じ世代なら needs_reauth（rotation_save_failed）', async () => {
      const repo = memRepo(row())
      repo.replaceError = 'error'
      const f = rotatedFetch()
      const onNeedsReauth = vi.fn()
      expect(await getSfAccessToken(repo, SPACE, deps(f as unknown as typeof fetch, { onNeedsReauth }))).toEqual({
        ok: false,
        code: 'needs_reauth',
      })
      expect(repo.calls.filter((c) => c === 'replace')).toHaveLength(2)
      expect(revokedTokens(f)).toEqual(['rt2'])
      expect(repo.rows.get(SPACE)?.status).toBe('needs_reauth')
      expect(repo.rows.get(SPACE)?.lastErrorCode).toBe('rotation_save_failed')
      expect(repo.sent.has(SPACE)).toBe(false)
      expect(onNeedsReauth).toHaveBeenCalledWith(expect.anything(), 'rotation_save_failed')
    })

    it('rotation_save_failed の知らせにも、更新後の行（needs_reauth の時刻つき）を渡す。次の呼び出しで渡す行と同じ世代になる', async () => {
      const repo = memRepo(row())
      repo.replaceError = 'error'
      const onNeedsReauth = vi.fn()
      await getSfAccessToken(repo, SPACE, deps(rotatedFetch() as unknown as typeof fetch, { onNeedsReauth }))
      await getSfAccessToken(repo, SPACE, deps(vi.fn() as unknown as typeof fetch, { onNeedsReauth }))
      expect(onNeedsReauth).toHaveBeenCalledTimes(2)
      const [first, second] = onNeedsReauth.mock.calls.map((c) => c[0] as SfConnRow)
      expect(first).toMatchObject({ status: 'needs_reauth', needsReauthAt: NEEDS_AT })
      expect(first.needsReauthAt).toBe(second.needsReauthAt)
      expect(first.tokenVersion).toBe(second.tokenVersion)
    })

    it('保存が 0 件でも同じ（行は同じ世代のまま）', async () => {
      const repo = memRepo(row())
      repo.replaceToken = async () => ({ count: 0, error: null })
      const f = rotatedFetch()
      expect(await getSfAccessToken(repo, SPACE, deps(f as unknown as typeof fetch))).toEqual({ ok: false, code: 'needs_reauth' })
      expect(revokedTokens(f)).toEqual(['rt2'])
      expect(repo.rows.get(SPACE)?.lastErrorCode).toBe('rotation_save_failed')
    })

    it('持ち主だけが変わった（借りを他に取られた）ときも revoke し、行は needs_reauth（持ち主で絞らない）', async () => {
      const repo = memRepo(row())
      const f = vi.fn(async (url: string) => {
        if (String(url).endsWith('/revoke')) return new Response('', { status: 200 })
        repo.locks.set(SPACE, { until: repo.clock.now + 30_000, owner: 'other' })
        return json(200, { access_token: 'at2', refresh_token: 'rt2', instance_url: 'https://acme.my.salesforce.com' })
      })
      expect(await getSfAccessToken(repo, SPACE, deps(f as unknown as typeof fetch))).toEqual({ ok: false, code: 'needs_reauth' })
      expect(revokedTokens(f)).toEqual(['rt2'])
      expect(repo.rows.get(SPACE)?.lastErrorCode).toBe('rotation_save_failed')
      expect(repo.rows.get(SPACE)?.refreshTokenEncrypted).toBe('enc:old-rt')
    })

    it('needs_reauth にする書き込みが失敗したら、保存の有無が分からないので revoke せず temporary（印が残るので次は送られない）', async () => {
      for (const impl of [
        async () => {
          throw new Error('db')
        },
        async () => ({ count: 0, error: '57014' }),
      ]) {
        const repo = memRepo(row())
        repo.replaceError = 'error'
        repo.markNeedsReauth = impl
        const f = rotatedFetch()
        expect(await getSfAccessToken(repo, SPACE, deps(f as unknown as typeof fetch))).toEqual({ ok: false, code: 'temporary' })
        expect(revokedTokens(f)).toEqual([])
        expect(repo.sent.has(SPACE)).toBe(true)
      }
    })

    it('先に締める: 読み直しより前に needs_reauth を当てるので、遅れて届く差し替えは 0 件になり、行は rt2 に差し替わらない', async () => {
      const repo = memRepo(row())
      // 1 回目・2 回目の差し替えは応答が返らない（のちにコミットされる想定）。締めたあとに実際にコミットを試みる
      const orig = repo.replaceToken
      let late: Awaited<ReturnType<typeof orig>> | null = null
      let n = 0
      repo.replaceToken = async (...a) => (n++ < 2 ? { count: 0, error: 'error' } : orig(...a))
      const origNeeds = repo.markNeedsReauth
      repo.markNeedsReauth = async (...a) => {
        const holder = repo.locks.get(SPACE)?.owner ?? ''
        const r = await origNeeds(...a)
        late = await orig(a[0], holder, 'enc:rt2') // 遅れて届く差し替え（持ち主は同じ。借りは締めるときに外れている）
        return r
      }
      const origRead = repo.read
      let reads = 0
      repo.read = async (s) => (reads++, origRead(s))
      const f = rotatedFetch()
      expect(await getSfAccessToken(repo, SPACE, deps(f as unknown as typeof fetch))).toEqual({ ok: false, code: 'needs_reauth' })
      expect(late).toEqual({ count: 0, error: null })
      expect(repo.rows.get(SPACE)?.refreshTokenEncrypted).toBe('enc:old-rt')
      expect(repo.rows.get(SPACE)?.lastErrorCode).toBe('rotation_save_failed')
      expect(revokedTokens(f)).toEqual(['rt2'])
      // 最初の 1 回のほかは、締めたあとに知らせの世代（needs_reauth の時刻）を得る読み直しだけ。締める前には読み直さない
      expect(reads).toBe(2)
    })

    it('差し替えが先にコミットされていた（応答だけ失われた）ときは、needs_reauth を当てても 0 件で、読み直して保存済みと分かり revoke しない', async () => {
      const repo = memRepo(row())
      const orig = repo.replaceToken
      repo.replaceToken = async (...a) => {
        await orig(...a)
        return { count: 0, error: 'error' }
      }
      const f = rotatedFetch()
      expect((await getSfAccessToken(repo, SPACE, deps(f as unknown as typeof fetch))).ok).toBe(true)
      expect(repo.rows.get(SPACE)?.status).toBe('active')
      expect(repo.rows.get(SPACE)?.refreshTokenEncrypted).toBe('enc:rt2')
      expect(revokedTokens(f)).toEqual([])
    })
  })

  describe('更新の途中で保存先を失ったとき', () => {
    const rotatedFetch = (repo: MemRepo, during: () => void) =>
      vi.fn(async (url: string) => {
        if (String(url).endsWith('/revoke')) return new Response('', { status: 200 })
        during()
        return json(200, { access_token: 'at2', refresh_token: 'rt2', instance_url: 'https://acme.my.salesforce.com' })
      })
    const revokedTokens = (f: ReturnType<typeof vi.fn>) =>
      f.mock.calls
        .filter((c) => String(c[0]).endsWith('/revoke'))
        .map((c) => bodyOf(c[1] as RequestInit).get('token'))

    it('切断されたら、受け取った新しいトークンを revoke して temporary', async () => {
      const repo = memRepo(row())
      const f = rotatedFetch(repo, () => repo.rows.delete(SPACE))
      expect(await getSfAccessToken(repo, SPACE, deps(f as unknown as typeof fetch))).toEqual({ ok: false, code: 'temporary' })
      expect(revokedTokens(f)).toEqual(['rt2'])
    })

    it('つなぎ直されたら（conn_id か世代番号が違う）revoke して temporary。つなぎ直した行は触らない', async () => {
      const repo = memRepo(row())
      const f = rotatedFetch(repo, () =>
        repo.rows.set(SPACE, row({ refreshTokenEncrypted: 'enc:fresh', tokenVersion: 2 })),
      )
      expect(await getSfAccessToken(repo, SPACE, deps(f as unknown as typeof fetch))).toEqual({ ok: false, code: 'temporary' })
      expect(revokedTokens(f)).toEqual(['rt2'])
      expect(repo.rows.get(SPACE)?.refreshTokenEncrypted).toBe('enc:fresh')

      const repo2 = memRepo(row())
      const g = rotatedFetch(repo2, () =>
        repo2.rows.set(SPACE, row({ connId: CONN_NEW, refreshTokenEncrypted: 'enc:recreated', tokenVersion: 1 })),
      )
      expect(await getSfAccessToken(repo2, SPACE, deps(g as unknown as typeof fetch))).toEqual({ ok: false, code: 'temporary' })
      expect(revokedTokens(g)).toEqual(['rt2'])
    })

    it('応答だけが失われて保存は済んでいたら、成功にして revoke しない', async () => {
      const repo = memRepo(row())
      const orig = repo.replaceToken
      repo.replaceToken = async (...a) => {
        await orig(...a)
        return { count: 0, error: 'error' }
      }
      const f = rotatedFetch(repo, () => {})
      expect((await getSfAccessToken(repo, SPACE, deps(f as unknown as typeof fetch))).ok).toBe(true)
      expect(revokedTokens(f)).toEqual([])
      expect(repo.rows.get(SPACE)?.refreshTokenEncrypted).toBe('enc:rt2')
    })

    it('読み直しも失敗したら revoke せず temporary', async () => {
      const repo = memRepo(row())
      repo.replaceToken = async () => ({ count: 0, error: 'error' })
      repo.markNeedsReauth = async () => ({ count: 0, error: null })
      const origRead = repo.read
      let n = 0
      repo.read = async (s) => {
        if (n++ > 0) throw new Error('db')
        return origRead(s)
      }
      const f = rotatedFetch(repo, () => {})
      expect(await getSfAccessToken(repo, SPACE, deps(f as unknown as typeof fetch))).toEqual({ ok: false, code: 'temporary' })
      expect(revokedTokens(f)).toEqual([])
    })
  })

  it('差し替えは借りの持ち主だけができる（他が借りを取っていたら差し替えない）', async () => {
    const repo = memRepo(row())
    const f = vi.fn(async (url: string) => {
      if (String(url).endsWith('/revoke')) return new Response('', { status: 200 })
      repo.locks.set(SPACE, { until: repo.clock.now + 30_000, owner: 'other' })
      return json(200, { access_token: 'at2', refresh_token: 'rt2', instance_url: 'https://acme.my.salesforce.com' })
    })
    expect((await getSfAccessToken(repo, SPACE, deps(f as unknown as typeof fetch))).ok).toBe(false)
    expect(repo.rows.get(SPACE)?.refreshTokenEncrypted).toBe('enc:old-rt')
  })

  it('応答に instance_url が無いとき（Rotation の公式の応答例）は、行に保存済みの instanceUrl を使う', async () => {
    const repo = memRepo(row())
    const f = vi.fn(async () =>
      json(200, {
        access_token: 'at2',
        refresh_token: 'rt2',
        signature: 'sig',
        scope: 'refresh_token api',
        id: ID_URL,
        token_type: 'Bearer',
        issued_at: '1700000000000',
      }),
    )
    expect(await getSfAccessToken(repo, SPACE, deps(f))).toEqual({
      ok: true,
      accessToken: 'at2',
      instanceUrl: 'https://acme.my.salesforce.com',
    })
    expect(repo.rows.get(SPACE)?.refreshTokenEncrypted).toBe('enc:rt2')
  })

  it('instance_url があっても検査に通らなければ使わず temporary', async () => {
    const repo = memRepo(row())
    const f = vi.fn(async () => json(200, { access_token: 'at2', instance_url: 'https://evil.example.com' }))
    expect(await getSfAccessToken(repo, SPACE, deps(f))).toEqual({ ok: false, code: 'temporary' })
  })

  it('差し替えの暗号化・保存が throw しても、アクセストークンを返さず temporary', async () => {
    const f = vi.fn(async () =>
      json(200, { access_token: 'at2', refresh_token: 'rt2', instance_url: 'https://acme.my.salesforce.com' }),
    )
    const encFail = memRepo(row())
    const r1 = await getSfAccessToken(encFail, SPACE, deps(f, { encrypt: async () => { throw new Error('rpc') } }))
    expect(r1.ok).toBe(false)
    expect(encFail.rows.get(SPACE)?.refreshTokenEncrypted).toBe('enc:old-rt')
    const saveThrow = memRepo(row())
    saveThrow.replaceToken = async () => {
      throw new Error('db')
    }
    expect((await getSfAccessToken(saveThrow, SPACE, deps(f))).ok).toBe(false)
    expect(saveThrow.rows.get(SPACE)?.refreshTokenEncrypted).toBe('enc:old-rt')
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

  it('借りを外す保存が失敗しても結果は変えない（429 で release が throw しても temporary）', async () => {
    const repo = memRepo(row())
    repo.releaseRefreshLock = async () => {
      throw new Error('db')
    }
    const f = vi.fn(async () => new Response('', { status: 429 }))
    expect(await getSfAccessToken(repo, SPACE, deps(f))).toEqual({ ok: false, code: 'temporary' })
  })

  it.each([
    ['429', async () => new Response('', { status: 429 })],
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
    expect(repo.locks.get(SPACE)).toBeNull()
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

  it('needs_reauth にするのも借りの持ち主だけ（借りを他に取られていたら変えない）', async () => {
    const repo = memRepo(row())
    const onNeedsReauth = vi.fn()
    const f = vi.fn(async () => {
      repo.locks.set(SPACE, { until: repo.clock.now + 30_000, owner: 'other' })
      return json(400, { error: 'invalid_grant' })
    })
    expect(await getSfAccessToken(repo, SPACE, deps(f, { onNeedsReauth }))).toEqual({ ok: false, code: 'temporary' })
    expect(repo.rows.get(SPACE)?.status).toBe('active')
    expect(onNeedsReauth).not.toHaveBeenCalled()
  })

  it('切断→作り直し（世代番号は同じ 1）された行は needs_reauth にしない（conn_id で絞る）', async () => {
    const repo = memRepo(row())
    const f = vi.fn(async () => {
      repo.rows.set(SPACE, row({ connId: CONN_NEW, tokenVersion: 1 }))
      repo.locks.set(SPACE, null)
      return json(400, { error: 'invalid_grant' })
    })
    await getSfAccessToken(repo, SPACE, deps(f))
    expect(repo.rows.get(SPACE)?.status).toBe('active')
  })

  it('行が無ければ not_connected', async () => {
    expect(await getSfAccessToken(memRepo(), SPACE, deps(vi.fn() as unknown as typeof fetch))).toEqual({
      ok: false,
      code: 'not_connected',
    })
  })
})

describe('supabaseSfConnRepo（DB の比較条件）', () => {
  const KEY: SfConnKey = { spaceId: SPACE, connId: CONN, version: 3 }
  const OWNER = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
  /** 呼ばれた順の操作を記録する、連鎖できる代役 */
  function recorder(rpcResult: { data: unknown; error: { code?: string } | null } = { data: true, error: null }) {
    const ops: { kind: string; payload?: unknown; filters: [string, string, unknown][] }[] = []
    const rpcs: { fn: string; args: unknown }[] = []
    const builder = (kind: string, payload?: unknown) => {
      const op = { kind, payload, filters: [] as [string, string, unknown][] }
      ops.push(op)
      const b: Record<string, unknown> = {}
      b.eq = (c: string, v: unknown) => (op.filters.push([c, 'eq', v]), b)
      b.select = () => Promise.resolve({ data: [{ space_id: SPACE }], error: null })
      return b
    }
    const db = {
      from: () => ({
        update: (p: unknown) => builder('update', p),
        delete: () => builder('delete'),
        insert: (p: unknown) => {
          ops.push({ kind: 'insert', payload: p, filters: [] })
          return Promise.resolve({ error: null })
        },
      }),
      rpc: (fn: string, args: unknown) => {
        rpcs.push({ fn, args })
        return Promise.resolve(rpcResult)
      },
    }
    return { ops, rpcs, repo: supabaseSfConnRepo(db as never) }
  }

  it('条件付きの書き込みは、暗号文を使わず conn_id と世代番号の両方で絞る', async () => {
    const { ops, repo } = recorder()
    await repo.deleteConnection(KEY)
    await repo.markNeedsReauth(KEY, OWNER, 'invalid_grant')
    await repo.replaceToken(KEY, OWNER, 'enc:new')
    await repo.releaseRefreshLock(KEY, OWNER)
    await repo.updateConnection(KEY, SF_ORG, { refreshTokenEncrypted: 'enc:new' })
    expect(ops).toHaveLength(5)
    for (const op of ops) {
      expect(op.filters.map((f) => f[0])).not.toContain('refresh_token_encrypted')
      expect(op.filters).toContainEqual(['space_id', 'eq', SPACE])
      expect(op.filters).toContainEqual(['conn_id', 'eq', CONN])
      expect(op.filters).toContainEqual(['token_version', 'eq', 3])
    }
  })

  it('差し替え・借りを外す・needs_reauth は借りの持ち主でも絞る。切断・つなぎ直しは絞らない', async () => {
    const { ops, repo } = recorder()
    await repo.markNeedsReauth(KEY, OWNER, 'invalid_grant')
    await repo.replaceToken(KEY, OWNER, 'enc:new')
    await repo.releaseRefreshLock(KEY, OWNER)
    await repo.deleteConnection(KEY)
    await repo.updateConnection(KEY, SF_ORG, { refreshTokenEncrypted: 'enc:new' })
    await repo.markNeedsReauth(KEY, null, 'rotation_save_failed')
    expect(ops[5].filters.map((f) => f[0])).not.toContain('refresh_lock_owner')
    expect(ops[5].filters).toContainEqual(['conn_id', 'eq', CONN])
    expect(ops[5].filters).toContainEqual(['token_version', 'eq', 3])
    for (const op of ops.slice(0, 3)) expect(op.filters).toContainEqual(['refresh_lock_owner', 'eq', OWNER])
    for (const op of ops.slice(3, 5)) expect(op.filters.map((f) => f[0])).not.toContain('refresh_lock_owner')
  })

  it('トークンを書き換える update は世代番号を +1 し、借りと持ち主を外す。conn_id は変えない', async () => {
    const { ops, repo } = recorder()
    await repo.replaceToken(KEY, OWNER, 'enc:new')
    await repo.updateConnection(KEY, SF_ORG, { refreshTokenEncrypted: 'enc:new2' })
    expect(ops[0].payload).toEqual({
      refresh_token_encrypted: 'enc:new',
      token_version: 4,
      refresh_lock_until: null,
      refresh_lock_owner: null,
      refresh_sent_at: null,
    })
    expect(ops[1].payload).toMatchObject({
      refresh_token_encrypted: 'enc:new2',
      token_version: 4,
      refresh_lock_until: null,
      refresh_lock_owner: null,
      refresh_sent_at: null,
    })
    expect(ops[1].payload).not.toHaveProperty('conn_id')
  })

  it('作る行には conn_id を入れる', async () => {
    const { ops, repo } = recorder()
    await repo.insert(row({ connId: CONN_NEW }))
    expect(ops[0].kind).toBe('insert')
    expect(ops[0].payload).toMatchObject({ conn_id: CONN_NEW, token_version: 1 })
  })

  it('借りを外す・needs_reauth は送信の印も外す', async () => {
    const { ops, repo } = recorder()
    await repo.releaseRefreshLock(KEY, OWNER)
    await repo.markNeedsReauth(KEY, OWNER, 'invalid_grant')
    expect(ops[0].payload).toEqual({ refresh_lock_until: null, refresh_lock_owner: null, refresh_sent_at: null })
    expect(ops[1].payload).toMatchObject({ status: 'needs_reauth', refresh_sent_at: null })
  })

  it('送信の印は DB の関数で付ける。true なら 1 件、false・エラーなら 0 件', async () => {
    const t = recorder()
    expect(await t.repo.beginRefresh(KEY, OWNER)).toEqual({ count: 1, error: null })
    expect(t.rpcs).toEqual([
      { fn: 'crm_sf_begin_refresh', args: { p_space: SPACE, p_conn: CONN, p_version: 3, p_owner: OWNER } },
    ])
    expect(t.ops).toHaveLength(0)
    expect(await recorder({ data: false, error: null }).repo.beginRefresh(KEY, OWNER)).toEqual({ count: 0, error: null })
    expect(await recorder({ data: true, error: { code: '42501' } }).repo.beginRefresh(KEY, OWNER)).toEqual({
      count: 0,
      error: '42501',
    })
  })

  it('借りは DB の関数で取る（時刻は渡さない）。true なら 1 件、false・エラーなら 0 件', async () => {
    const t = recorder()
    expect(await t.repo.acquireRefreshLock(KEY, OWNER, 30)).toEqual({ count: 1, error: null })
    expect(t.rpcs).toEqual([
      {
        fn: 'crm_sf_acquire_refresh_lock',
        args: { p_space: SPACE, p_conn: CONN, p_version: 3, p_owner: OWNER, p_seconds: 30 },
      },
    ])
    expect(t.ops).toHaveLength(0)
    expect(await recorder({ data: false, error: null }).repo.acquireRefreshLock(KEY, OWNER, 30)).toEqual({ count: 0, error: null })
    expect(await recorder({ data: true, error: { code: '42501' } }).repo.acquireRefreshLock(KEY, OWNER, 30)).toEqual({
      count: 0,
      error: '42501',
    })
  })
})
