import { describe, expect, it, vi } from 'vitest'
import {
  buildByIdsSoql,
  buildDeltaSoql,
  buildWindowSoql,
  buildSelectSoql,
  countRecords,
  describeSobject,
  isSfDatetime,
  queryActiveUsers,
  queryByIds,
  queryDelta,
  queryWindow,
  queryRecords,
  SfRestError,
  type SfRestDeps,
} from '@/lib/crm/sf-sync/rest'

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

describe('isSfDatetime（SF が返した形の日時だけ）', () => {
  it.each(['2026-12-11T01:02:03.000+0000', '2026-12-11T01:02:03.000Z', '2026-12-11T01:02:03Z', '2026-12-11T10:02:03+09:00'])('%s は通す', (v) => {
    expect(isSfDatetime(v)).toBe(true)
  })
  it.each([
    "2026-12-11T01:02:03.000Z' OR Name != '",
    '2026-12-11',
    '2026-12-11T01:02:03.000Z AND IsDeleted = true',
    '2026-12-11 01:02:03Z',
    '2026-12-11T01:02:03.000Z\n',
    '',
    null,
    123,
  ])('%j は通さない', (v) => {
    expect(isSfDatetime(v)).toBe(false)
  })
})

describe('buildWindowSoql（カーソルの手前の読み直し）', () => {
  it('カーソルの時刻の 10 分前から、カーソルの時刻まで。新しい方から読む', () => {
    const q = buildWindowSoql('Account', ['Name'], { cursor: '2026-12-11T01:02:03.000+0000|001000000000001AAA', limit: 200 })
    expect(q).toBe(
      'SELECT Id, IsDeleted, SystemModstamp, CreatedDate, Name FROM Account WHERE SystemModstamp >= 2026-12-11T00:52:03.000Z AND SystemModstamp <= 2026-12-11T01:02:03.000+00:00 ORDER BY SystemModstamp DESC, Id DESC LIMIT 200',
    )
  })
  it('時差つきのカーソルでも、10 分前は UTC で組む（日付をまたいでも合う）', () => {
    const q = buildWindowSoql('Contact', [], { cursor: '2026-12-11T00:05:00+09:00', limit: 10 })
    expect(q).toContain('SystemModstamp >= 2026-12-10T14:55:00.000Z AND SystemModstamp <= 2026-12-11T00:05:00+09:00')
  })
  it('上限は 1〜200 に丸める', () => {
    expect(buildWindowSoql('Account', [], { cursor: '2026-12-11T01:02:03.000Z', limit: 99999 })).toContain('LIMIT 200')
    expect(buildWindowSoql('Account', [], { cursor: '2026-12-11T01:02:03.000Z', limit: 0 })).toContain('LIMIT 1')
  })
  it('形の違うカーソルは埋め込まず投げる', () => {
    for (const bad of ["2026-12-11T01:02:03.000Z' OR Name != '", '2026-12-11T01:02:03.000Z|001', 'x', '']) {
      expect(() => buildWindowSoql('Account', ['Name'], { cursor: bad, limit: 10 })).toThrow(SfRestError)
    }
  })
  it('項目名・オブジェクト名の形も検査する', () => {
    expect(() => buildWindowSoql('Account', ['Name FROM User--'], { cursor: '2026-12-11T01:02:03.000Z', limit: 1 })).toThrow(SfRestError)
    expect(() => buildWindowSoql('Account; DROP', ['Name'], { cursor: '2026-12-11T01:02:03.000Z', limit: 1 })).toThrow(SfRestError)
  })
})

describe('buildDeltaSoql（カーソル以降の差分）', () => {
  it('Id・SystemModstamp・CreatedDate・IsDeleted を必ず選び、カーソル以降を SystemModstamp, Id 順に読む', () => {
    const q = buildDeltaSoql('Account', ['Name'], { cursor: '2026-12-11T01:02:03.000+0000', limit: 500 })
    expect(q).toBe(
      'SELECT Id, IsDeleted, SystemModstamp, CreatedDate, Name FROM Account WHERE SystemModstamp >= 2026-12-11T01:02:03.000+00:00 ORDER BY SystemModstamp ASC, Id ASC LIMIT 500',
    )
  })
  it('カーソルが「更新時刻|Id」なら、同じ時刻の行は Id で続きから読む（同じ時刻の行が上限を超えても進む）', () => {
    const q = buildDeltaSoql('Account', ['Name'], { cursor: '2026-12-11T01:02:03.000+0000|001000000000001AAA', limit: 500 })
    expect(q).toBe(
      "SELECT Id, IsDeleted, SystemModstamp, CreatedDate, Name FROM Account WHERE (SystemModstamp > 2026-12-11T01:02:03.000+00:00 OR (SystemModstamp = 2026-12-11T01:02:03.000+00:00 AND Id > '001000000000001AAA')) ORDER BY SystemModstamp ASC, Id ASC LIMIT 500",
    )
  })
  it('「更新時刻|Id」の Id の形が違えば埋め込まず投げる', () => {
    for (const bad of ["2026-12-11T01:02:03.000Z|001' OR Name != '", '2026-12-11T01:02:03.000Z|', '2026-12-11T01:02:03.000Z|001000000000001AAA|x', 'x|001000000000001AAA']) {
      expect(() => buildDeltaSoql('Account', ['Name'], { cursor: bad, limit: 10 })).toThrow(SfRestError)
    }
  })
  it('カーソルが無ければ全件を SystemModstamp 順（WHERE なし）', () => {
    const q = buildDeltaSoql('Contact', ['LastName', 'Id', 'systemmodstamp'], { cursor: null, limit: 10 })
    expect(q).toBe('SELECT Id, IsDeleted, SystemModstamp, CreatedDate, LastName FROM Contact ORDER BY SystemModstamp ASC, Id ASC LIMIT 10')
  })
  it('上限は 1〜2000 に丸める', () => {
    expect(buildDeltaSoql('Account', [], { cursor: null, limit: 99999 })).toContain('LIMIT 2000')
    expect(buildDeltaSoql('Account', [], { cursor: null, limit: 0 })).toContain('LIMIT 1')
  })
  it('形の違うカーソル（SOQL の部品を混ぜたもの）は埋め込まず投げる', () => {
    for (const bad of ["2026-12-11T01:02:03.000Z' OR Name != '", '2026-12-11T01:02:03.000Z OR Id != null', 'x']) {
      expect(() => buildDeltaSoql('Account', ['Name'], { cursor: bad, limit: 10 })).toThrow(SfRestError)
    }
  })
  it('項目名・オブジェクト名の形も検査する', () => {
    expect(() => buildDeltaSoql('Account', ['Name FROM User--'], { cursor: null, limit: 1 })).toThrow(SfRestError)
    expect(() => buildDeltaSoql('Account; DROP', ['Name'], { cursor: null, limit: 1 })).toThrow(SfRestError)
  })
})

describe('buildByIdsSoql（ID 指定の読み直し）', () => {
  const A = '001000000000001AAA'
  it('15 / 18 桁の英数字だけを IN に入れ、必ず選ぶ項目を足す', () => {
    const q = buildByIdsSoql('Account', ['Name'], ['001000000000001', A])
    expect(q).toBe(`SELECT Id, IsDeleted, SystemModstamp, CreatedDate, Name FROM Account WHERE Id IN ('001000000000001', '${A}')`)
  })
  it.each([["001000000000001' OR Name != '"], ['001 000000000001'], ['00100000000000'], ['001000000000001AAAA'], ['001-00000000001A'], [''], ['001000000000001\n']])(
    '不正な ID %j は埋め込まず投げる',
    (bad) => {
      expect(() => buildByIdsSoql('Account', ['Name'], [A, bad])).toThrow(SfRestError)
    },
  )
  it('200 件まで。0 件・201 件は投げる', () => {
    const ids = (n: number) => Array.from({ length: n }, (_, i) => `001${String(i).padStart(12, '0')}`)
    expect(() => buildByIdsSoql('Account', ['Name'], ids(200))).not.toThrow()
    expect(() => buildByIdsSoql('Account', ['Name'], ids(201))).toThrow(SfRestError)
    expect(() => buildByIdsSoql('Account', ['Name'], [])).toThrow(SfRestError)
  })
})

describe('queryDelta / queryByIds', () => {
  it('queryDelta は queryAll（削除済みも読む）で、続きをたどって上限で止める', async () => {
    const d = deps(() => res(200, { totalSize: 2, done: true, records: [{ Id: 'a' }, { Id: 'b' }] }))
    const out = await queryDelta(d, conn, { sobject: 'Account', fields: ['Name'], cursor: '2026-12-11T01:02:03.000+0000', limit: 5 })
    expect(out.records.map((r) => r.Id)).toEqual(['a', 'b'])
    expect(out.truncated).toBe(false)
    expect(d.calls[0].url).toContain('/services/data/v62.0/queryAll?q=')
    expect(decodeURIComponent(d.calls[0].url)).toContain('WHERE SystemModstamp >= 2026-12-11T01:02:03.000+00:00')
  })
  it('queryWindow は queryAll で、カーソルの手前の窓を 200 行を上限に読む。不正なカーソルなら SF を呼ばずに投げる', async () => {
    const d = deps(() => res(200, { totalSize: 1, done: true, records: [{ Id: 'a' }] }))
    const out = await queryWindow(d, conn, { sobject: 'Account', fields: ['Name'], cursor: '2026-12-11T01:02:03.000+0000', limit: 5000 })
    expect(out.records.map((r) => r.Id)).toEqual(['a'])
    const url = decodeURIComponent(d.calls[0].url)
    expect(url).toContain('/services/data/v62.0/queryAll?q=')
    expect(url).toContain('LIMIT 200')
    const bad = deps(() => res(200, { records: [] }))
    await expect(queryWindow(bad, conn, { sobject: 'Account', fields: ['Name'], cursor: "x' OR 1=1", limit: 5 })).rejects.toBeInstanceOf(SfRestError)
    expect(bad.calls).toHaveLength(0)
  })
  it('queryDelta は上限を超える分を捨てて truncated にする', async () => {
    const d = deps(() => res(200, { totalSize: 9, done: true, records: [{ Id: 'a' }, { Id: 'b' }, { Id: 'c' }] }))
    const out = await queryDelta(d, conn, { sobject: 'Account', fields: ['Name'], cursor: null, limit: 2 })
    expect(out.records).toHaveLength(2)
    expect(out.truncated).toBe(true)
  })
  it('不正なカーソルなら SF を呼ばずに投げる', async () => {
    const d = deps(() => res(200, { records: [] }))
    await expect(queryDelta(d, conn, { sobject: 'Account', fields: ['Name'], cursor: "x' OR 1=1", limit: 5 })).rejects.toBeInstanceOf(SfRestError)
    expect(d.calls).toHaveLength(0)
  })
  it('queryByIds は queryAll で読む。ID が 0 件なら SF を呼ばない。不正な ID なら SF を呼ばずに投げる', async () => {
    const d = deps(() => res(200, { totalSize: 1, done: true, records: [{ Id: '001000000000001AAA' }] }))
    expect((await queryByIds(d, conn, { sobject: 'Account', fields: ['Name'], ids: ['001000000000001AAA'] })).records).toHaveLength(1)
    expect(d.calls[0].url).toContain('/queryAll?q=')
    expect(await queryByIds(d, conn, { sobject: 'Account', fields: ['Name'], ids: [] })).toEqual({ records: [] })
    expect(d.calls).toHaveLength(1)
    await expect(queryByIds(d, conn, { sobject: 'Account', fields: ['Name'], ids: ["x') OR (Id != null"] })).rejects.toBeInstanceOf(SfRestError)
    expect(d.calls).toHaveLength(1)
  })
})
