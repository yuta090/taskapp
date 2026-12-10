import { describe, expect, it, vi } from 'vitest'
import { buildSelectSoql, countRecords, describeSobject, queryActiveUsers, queryRecords, SfRestError, type SfRestDeps } from '@/lib/crm/sf-sync/rest'

const conn = { instanceUrl: 'https://example.my.salesforce.com', accessToken: 'TOKEN-SECRET' }

function res(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers })
}

function deps(handler: (url: string, init: RequestInit) => Response | Promise<Response>): SfRestDeps & { calls: Array<{ url: string; init: RequestInit }> } {
  const calls: Array<{ url: string; init: RequestInit }> = []
  return {
    calls,
    fetch: vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} })
      return handler(String(input), init ?? {})
    }) as unknown as typeof fetch,
  }
}

describe('buildSelectSoql', () => {
  it('Id・IsDeleted・SystemModstamp を足し、並びと上限を付ける', () => {
    const q = buildSelectSoql('Account', ['Name', 'Industry'], { limit: 2000 })
    expect(q).toBe('SELECT Id, IsDeleted, SystemModstamp, Name, Industry FROM Account WHERE IsDeleted = false ORDER BY SystemModstamp ASC, Id ASC LIMIT 2000')
  })
  it('同じ項目は 1 回だけ（大文字小文字を除く）', () => {
    expect(buildSelectSoql('Contact', ['id', 'LastName', 'lastname'], { limit: 10 })).toContain('SELECT Id, IsDeleted, SystemModstamp, LastName FROM Contact')
  })
  it('API 名の形でない項目・オブジェクトは断る（SOQL を作らない）', () => {
    expect(() => buildSelectSoql('Account', ['Name FROM User--'], { limit: 1 })).toThrow(SfRestError)
    expect(() => buildSelectSoql('Account; DROP', ['Name'], { limit: 1 })).toThrow(SfRestError)
  })
  it('上限は 1〜2000 に収める', () => {
    expect(buildSelectSoql('Account', ['Name'], { limit: 99999 })).toContain('LIMIT 2000')
    expect(buildSelectSoql('Account', ['Name'], { limit: 0 })).toContain('LIMIT 1')
  })
})

describe('describeSobject', () => {
  it('項目名・ラベル・種類を返す（長さなど、ほかの値は持たない）', async () => {
    const d = deps(() => res(200, { name: 'Account', fields: [{ name: 'Name', label: '取引先名', type: 'string', length: 255 }, { name: 'Bad', label: 1 }] }))
    const out = await describeSobject(d, conn, 'Account')
    expect(out).toEqual([{ name: 'Name', label: '取引先名', type: 'string' }])
    expect(d.calls[0].url).toBe('https://example.my.salesforce.com/services/data/v62.0/sobjects/Account/describe')
  })
})

describe('describeSobject の選択肢（picklistValues）', () => {
  it('active・value・label を型を確かめて読む。形の違うものは捨てる', async () => {
    const d = deps(() =>
      res(200, {
        fields: [
          {
            name: 'Industry',
            label: '業種',
            type: 'picklist',
            picklistValues: [
              { active: true, value: 'IT', label: 'IT業' },
              { active: false, value: 'Old', label: '旧' },
              { active: true, value: 'NoLabel' },
              { value: 'NoActive', label: 'x' },
              { active: 'true', value: 'Str', label: 'x' },
              null,
            ],
          },
          { name: 'Name', label: '名', type: 'string', picklistValues: [] },
          { name: 'Plain', label: '素', type: 'string' },
        ],
      }),
    )
    const out = await describeSobject(d, conn, 'Account')
    expect(out[0].picklistValues).toEqual([
      { active: true, value: 'IT', label: 'IT業' },
      { active: false, value: 'Old', label: '旧' },
    ])
    expect(out[1].picklistValues).toEqual([])
    expect('picklistValues' in out[2]).toBe(false)
  })
})

describe('通信の決めごと', () => {
  it('トークンは Authorization に入れ、redirect は手動・キャッシュ無し・時間切れ付き', async () => {
    const d = deps(() => res(200, { totalSize: 3, done: true, records: [] }))
    await countRecords(d, conn, 'Account')
    const init = d.calls[0].init
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer TOKEN-SECRET')
    expect(init.redirect).toBe('manual')
    expect(init.cache).toBe('no-store')
    expect(init.signal).toBeDefined()
    expect(d.calls[0].url).not.toContain('TOKEN-SECRET')
  })
  it.each([
    [401, 'unauthorized'],
    [403, 'forbidden'],
    [429, 'rate_limited'],
    [500, 'server'],
    [503, 'server'],
    [302, 'redirect'],
    [404, 'bad_response'],
  ])('HTTP %i は %s', async (status, code) => {
    const d = deps(() => res(status, 'x'))
    await expect(countRecords(d, conn, 'Account')).rejects.toMatchObject({ name: 'SfRestError', code })
  })
  it('エラーの文にトークンを入れない', async () => {
    const d = deps(() => res(401, { message: 'TOKEN-SECRET is bad' }))
    const err = await countRecords(d, conn, 'Account').catch((e) => e)
    expect(String(err.message)).not.toContain('TOKEN-SECRET')
  })
  it('時間切れ・通信失敗は timeout / network', async () => {
    const t = deps(() => {
      throw Object.assign(new Error('x'), { name: 'TimeoutError' })
    })
    await expect(countRecords(t, conn, 'Account')).rejects.toMatchObject({ code: 'timeout' })
    const n = deps(() => {
      throw new TypeError('fetch failed')
    })
    await expect(countRecords(n, conn, 'Account')).rejects.toMatchObject({ code: 'network' })
  })
  it('instanceUrl が SF のホストの形でなければ通信しない', async () => {
    const d = deps(() => res(200, {}))
    await expect(countRecords(d, { instanceUrl: 'https://evil.example.com', accessToken: 't' }, 'Account')).rejects.toMatchObject({ code: 'bad_response' })
    expect(d.calls).toHaveLength(0)
  })
  it('JSON でない 200 は bad_response', async () => {
    const d = deps(() => res(200, '<html>'))
    await expect(countRecords(d, conn, 'Account')).rejects.toMatchObject({ code: 'bad_response' })
  })
})

describe('countRecords', () => {
  it('SELECT COUNT() の totalSize を返す', async () => {
    const d = deps(() => res(200, { totalSize: 1234, done: true, records: [] }))
    expect(await countRecords(d, conn, 'Contact')).toBe(1234)
    expect(decodeURIComponent(d.calls[0].url)).toContain('/query?q=SELECT COUNT() FROM Contact WHERE IsDeleted = false')
  })
})

describe('queryRecords', () => {
  it('queryAll で読み、続きの URL をたどって上限で止める', async () => {
    const page = (ids: string[], next?: string) => ({ totalSize: 5, done: !next, records: ids.map((Id) => ({ Id })), ...(next ? { nextRecordsUrl: next } : {}) })
    const d = deps((url) => (url.includes('/queryAll') ? res(200, page(['a', 'b'], '/services/data/v62.0/query/01gXX-2000')) : res(200, page(['c', 'd', 'e']))))
    const out = await queryRecords(d, conn, { sobject: 'Account', fields: ['Name'], limit: 4 })
    expect(out.records.map((r) => r.Id)).toEqual(['a', 'b', 'c', 'd'])
    expect(out.totalSize).toBe(5)
    expect(out.truncated).toBe(true)
    expect(d.calls[0].url).toContain('/services/data/v62.0/queryAll?q=')
    expect(d.calls[1].url).toBe('https://example.my.salesforce.com/services/data/v62.0/query/01gXX-2000')
  })
  it('続きの URL が /services/data/ で始まらなければ止める（別ホストへ行かない）', async () => {
    const d = deps(() => res(200, { totalSize: 5, done: false, records: [{ Id: 'a' }], nextRecordsUrl: 'https://evil.example.com/x' }))
    await expect(queryRecords(d, conn, { sobject: 'Account', fields: ['Name'], limit: 10 })).rejects.toMatchObject({ code: 'bad_response' })
  })
  it('全部読めたら truncated は false', async () => {
    const d = deps(() => res(200, { totalSize: 1, done: true, records: [{ Id: 'a' }] }))
    const out = await queryRecords(d, conn, { sobject: 'Account', fields: ['Name'], limit: 2000 })
    expect(out.truncated).toBe(false)
  })
})

describe('queryActiveUsers', () => {
  it('有効なユーザーの Id と Email だけを返す（queryAll ではなく query）', async () => {
    const d = deps(() => res(200, { totalSize: 2, done: true, records: [{ Id: '005000000000001', Email: 'a@x.com', Name: '隠す' }, { Id: 7 }] }))
    const out = await queryActiveUsers(d, conn)
    expect(out).toEqual([{ id: '005000000000001', email: 'a@x.com' }])
    expect(decodeURIComponent(d.calls[0].url)).toContain('/query?q=SELECT Id, Email FROM User WHERE IsActive = true')
  })
})
