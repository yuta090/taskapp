import { describe, expect, it, vi } from 'vitest'
import { canonicalizePlans, planFields } from '@/lib/crm/sf-sync/fields'
import { resolveMapAndFingerprint } from '@/lib/crm/sf-sync/resolvedMap'
import { runSync, supabaseSyncRepo, type SyncRepo, type SyncSettings, type SyncStopNotice } from '@/lib/crm/sf-sync/sync'
import { normalizeSfId } from '@/lib/crm/sf/loginHost'

const SPACE = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const RUN = '33333333-3333-4333-8333-333333333333'
const TOKEN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const APPROVER = '44444444-4444-4444-8444-444444444444'
const CONN = '55555555-5555-4555-8555-555555555555'
const DEF_ID = '99999999-9999-4999-8999-999999999999'
const SF_ORG = '00D000000000062EAA'
const conn = { instanceUrl: 'https://example.my.salesforce.com', accessToken: 'TOKEN-SECRET' }

const a15 = (n: number) => `001${String(n).padStart(12, '0')}`
const c15 = (n: number) => `003${String(n).padStart(12, '0')}`
const id18 = (id: string, prefix: string) => normalizeSfId(id, prefix) as string
const MOD = '2026-12-11T01:00:00.000+0000'
const MOD2 = '2026-12-11T02:00:00.000+0000'
const CREATED = '2026-12-01T00:00:00.000+0000'

const FIELD_MAP = { Account: ['Name', 'Industry', 'OwnerId', 'ParentId'], Contact: ['LastName', 'Email', 'AccountId'] }
const DESCRIBED = {
  Account: ['Id', 'Name', 'Industry', 'OwnerId', 'ParentId', 'Region__c'],
  Contact: ['Id', 'LastName', 'Email', 'AccountId'],
}
const defRow = { id: DEF_ID, api_name: 'Region__c', label: '地域', data_type: 'text', picklist_values: [], sort_order: 0 }

/** 承認した指紋（予行と同じ関数で作る） */
function fingerprintFor(fieldMap: Record<string, string[]>, objects: Array<'Account' | 'Contact'>, defs: unknown[] = [], winner: 'salesforce' | 'taskapp' = 'salesforce') {
  const plansByObject: Record<string, ReturnType<typeof planFields>> = {}
  for (const o of objects) plansByObject[o] = canonicalizePlans(planFields(o, fieldMap[o] ?? [], defs as never), DESCRIBED[o])
  const out = resolveMapAndFingerprint({ sfOrgId: SF_ORG, direction: 'import', conflictWinner: winner, objects, plansByObject })
  if (!out.ok) throw new Error('test setup')
  return out.fingerprint
}

const settings = (over: Partial<SyncSettings> = {}): SyncSettings => ({
  orgId: ORG,
  state: 'confirmed',
  direction: 'import',
  objects: ['Account', 'Contact'],
  fieldMap: FIELD_MAP,
  conflictWinner: 'salesforce',
  approvedBy: APPROVER,
  approvedFingerprint: fingerprintFor(FIELD_MAP, ['Account', 'Contact']),
  cursors: {},
  retryIds: {},
  ...over,
})

type Finished = { runId: string; token: string; patch: Record<string, unknown> }
type Row = { sobject: string; sf_id: string; modstamp: string; values: Record<string, unknown>; refs: Record<string, unknown>; base: Record<string, unknown>; [k: string]: unknown }
type Applied = {
  actorUserId: string
  runId: string
  token: string
  payload: { rows: Row[]; cursors: Record<string, string>; reread: Record<string, string[]>; [k: string]: unknown }
}

function fakeRepo(over: Partial<SyncRepo> = {}) {
  const finished: Finished[] = []
  const applied: Applied[] = []
  const merged: Array<Record<string, unknown>> = []
  const repo: SyncRepo = {
    claim: vi.fn(async () => true),
    readRun: vi.fn(async () => ({ mode: 'apply' as const, connId: CONN, sfOrgId: SF_ORG })),
    heartbeat: vi.fn(async () => true),
    finish: vi.fn(async (runId, token, patch) => {
      finished.push({ runId, token, patch: patch as Record<string, unknown> })
    }),
    loadSettings: vi.fn(async () => settings()),
    readConnection: vi.fn(async () => ({ connId: CONN, sfOrgId: SF_ORG })),
    loadCustomDefs: vi.fn(async () => []),
    loadMemberEmails: vi.fn(async () => [{ userId: 'u1', email: 'taro@example.com' }]),
    apply: vi.fn(async (a) => {
      applied.push(a as Applied)
      return { status: 'done' as const, counts: { created: 1 } }
    }),
    mergeCounts: vi.fn(async (_r, _t, counts) => {
      merged.push(counts)
    }),
    ...over,
  }
  return { repo, finished, applied, merged }
}

const describeBody = (names: string[]) => ({ fields: names.map((name) => ({ name, label: name, type: 'string' })) })
const page = (records: unknown[], totalSize = records.length) => ({ totalSize, done: true, records })

const acctRec = (n: number, over: Record<string, unknown> = {}) => ({
  Id: a15(n),
  IsDeleted: false,
  SystemModstamp: MOD,
  CreatedDate: CREATED,
  Name: `名前${n}`,
  Industry: 'IT',
  OwnerId: '005000000000001',
  ParentId: null,
  ...over,
})
const contactRec = (n: number, over: Record<string, unknown> = {}) => ({
  Id: c15(n),
  IsDeleted: false,
  SystemModstamp: MOD2,
  CreatedDate: CREATED,
  LastName: `姓${n}`,
  Email: `c${n}@example.com`,
  AccountId: a15(1),
  ...over,
})

type Routes = Array<[string, unknown]>
const baseRoutes = (): Routes => [
  ['sobjects/Account/describe', describeBody(DESCRIBED.Account)],
  ['sobjects/Contact/describe', describeBody(DESCRIBED.Contact)],
  ['FROM User WHERE IsActive', page([{ Id: '005000000000001', Email: 'Taro@example.com' }])],
  ['FROM Account ', page([acctRec(1)])],
  ['FROM Contact ', page([contactRec(1)])],
]

function sfFetch(routes: Routes) {
  const calls: string[] = []
  const fn = (async (input: RequestInfo | URL) => {
    const url = decodeURIComponent(String(input))
    calls.push(url)
    for (const [needle, body] of routes) if (url.includes(needle)) return new Response(JSON.stringify(body), { status: 200 })
    return new Response('{}', { status: 404 })
  }) as unknown as typeof fetch
  return { fn, calls }
}

function setup(over: { repo?: Partial<SyncRepo>; routes?: Routes; getToken?: unknown } = {}) {
  const r = fakeRepo(over.repo)
  const sf = sfFetch(over.routes ?? baseRoutes())
  const notices: SyncStopNotice[] = []
  const deps = {
    repo: r.repo,
    getToken: (over.getToken ?? (async () => ({ ok: true as const, ...conn }))) as never,
    rest: { fetch: sf.fn },
    notifyStopped: vi.fn(async (n: SyncStopNotice) => {
      notices.push(n)
    }),
    newToken: () => TOKEN,
  }
  const run = () => runSync(deps, { runId: RUN, spaceId: SPACE })
  return { ...r, sf, notices, deps, run }
}

describe('runSync: 取り出しと前提', () => {
  it('claim できなければ何もしない（設定も SF も読まない・書かない）', async () => {
    const t = setup({ repo: { claim: vi.fn(async () => false) } })
    await t.run()
    expect(t.repo.claim).toHaveBeenCalledWith(RUN, TOKEN)
    expect(t.repo.readRun).not.toHaveBeenCalled()
    expect(t.repo.loadSettings).not.toHaveBeenCalled()
    expect(t.repo.apply).not.toHaveBeenCalled()
    expect(t.sf.calls).toHaveLength(0)
    expect(t.finished).toHaveLength(0)
  })

  it('mode が apply でなければ止まる（書き込みの関数は呼ばない）', async () => {
    const t = setup({ repo: { readRun: vi.fn(async () => ({ mode: 'dry' as const, connId: CONN, sfOrgId: SF_ORG })) } })
    await t.run()
    expect(t.finished[0]).toMatchObject({ runId: RUN, token: TOKEN, patch: { state: 'stopped', stopReason: 'mode_unsupported' } })
    expect(t.repo.apply).not.toHaveBeenCalled()
  })

  it('run の行に固定した接続が無ければ止まる', async () => {
    const t = setup({ repo: { readRun: vi.fn(async () => ({ mode: 'apply' as const, connId: null, sfOrgId: null })) } })
    await t.run()
    expect(t.finished[0].patch).toMatchObject({ state: 'stopped', stopReason: 'connection_changed' })
    expect(t.repo.loadSettings).not.toHaveBeenCalled()
  })

  it.each([
    ['設定が無い', { loadSettings: vi.fn(async () => null) }],
    ['確定していない', { loadSettings: vi.fn(async () => settings({ state: 'unconfirmed' })) }],
    ['止めている（paused）', { loadSettings: vi.fn(async () => settings({ state: 'paused' })) }],
    ['許可者がいない', { loadSettings: vi.fn(async () => settings({ approvedBy: null })) }],
    ['承認した指紋が無い', { loadSettings: vi.fn(async () => settings({ approvedFingerprint: null })) }],
  ])('%s と not_confirmed で止まる（SF は読まない）', async (_n, over) => {
    const t = setup({ repo: over as Partial<SyncRepo> })
    await t.run()
    expect(t.finished[0].patch).toMatchObject({ state: 'stopped', stopReason: 'not_confirmed' })
    expect(t.sf.calls).toHaveLength(0)
    expect(t.repo.apply).not.toHaveBeenCalled()
  })

  it('向きが取り込みでなければ止まる', async () => {
    const t = setup({ repo: { loadSettings: vi.fn(async () => settings({ direction: 'both' })) } })
    await t.run()
    expect(t.finished[0].patch).toMatchObject({ stopReason: 'direction_unsupported' })
  })

  it('開始時に固定した接続と、いまの接続が違えば、SF を読まずに止まる', async () => {
    const t = setup({ repo: { readConnection: vi.fn(async () => ({ connId: CONN, sfOrgId: '00D000000000099EAA' })) } })
    await t.run()
    expect(t.finished[0].patch).toMatchObject({ stopReason: 'connection_changed' })
    expect(t.sf.calls).toHaveLength(0)
  })

  it('書く直前に接続が差し替わっていたら、書き込みの関数を呼ばない', async () => {
    let n = 0
    const readConnection = vi.fn(async () => {
      n++
      return n >= 5 ? { connId: CONN, sfOrgId: '00D000000000099EAA' } : { connId: CONN, sfOrgId: SF_ORG }
    })
    const t = setup({ repo: { readConnection } })
    await t.run()
    expect(t.repo.apply).not.toHaveBeenCalled()
    expect(t.finished[0].patch).toMatchObject({ state: 'stopped', stopReason: 'connection_changed' })
  })

  it.each([
    ['not_connected', 'not_connected'],
    ['needs_reauth', 'needs_reauth'],
    ['temporary', 'sf_unavailable'],
    ['config_error', 'config_error'],
  ] as const)('トークンが取れない（%s）→ %s', async (code, reason) => {
    const t = setup({ getToken: async () => ({ ok: false, code }) })
    await t.run()
    expect(t.finished[0].patch).toMatchObject({ state: 'stopped', stopReason: reason })
    expect(t.repo.apply).not.toHaveBeenCalled()
  })
})

describe('runSync: 指紋', () => {
  it('作り直した指紋が承認した指紋と違えば、書かずに fingerprint_mismatch で止まり、通知する', async () => {
    const t = setup({ repo: { loadSettings: vi.fn(async () => settings({ approvedFingerprint: 'f'.repeat(64) })) } })
    await t.run()
    expect(t.repo.apply).not.toHaveBeenCalled()
    expect(t.finished).toHaveLength(1)
    expect(t.finished[0].patch).toMatchObject({ state: 'stopped', stopReason: 'fingerprint_mismatch' })
    expect(t.notices).toEqual([{ runId: RUN, spaceId: SPACE, orgId: ORG, reason: 'fingerprint_mismatch', approvedBy: APPROVER }])
    // 明細（差分）は読まない
    expect(t.sf.calls.some((u) => u.includes('SystemModstamp'))).toBe(false)
  })

  it('カスタム項目の定義が作り直されていたら（定義 id が違う）指紋が変わり、止まる', async () => {
    const fm = { Account: ['Name', 'Region__c'], Contact: ['LastName'] }
    const approved = fingerprintFor(fm, ['Account', 'Contact'], [defRow])
    const routes = baseRoutes()
    routes[0] = ['sobjects/Account/describe', describeBody(DESCRIBED.Account)]
    const t = setup({
      routes,
      repo: {
        loadSettings: vi.fn(async () => settings({ fieldMap: fm, approvedFingerprint: approved })),
        loadCustomDefs: vi.fn(async (_s, o) => (o === 'Account' ? [{ ...defRow, id: '88888888-8888-4888-8888-888888888888' } as never] : [])),
      },
    })
    await t.run()
    expect(t.finished[0].patch).toMatchObject({ stopReason: 'fingerprint_mismatch' })
    expect(t.repo.apply).not.toHaveBeenCalled()
  })

  it('保存済みの設定にアーカイブ日時が残っていたら、使えない項目として field_missing で止まる', async () => {
    const fm = { Account: ['Name', 'ArchivedAt__c'], Contact: ['LastName'] }
    const routes = baseRoutes()
    routes[0] = ['sobjects/Account/describe', describeBody(['Id', 'Name', 'ArchivedAt__c'])]
    const t = setup({ routes, repo: { loadSettings: vi.fn(async () => settings({ fieldMap: fm })) } })
    await t.run()
    expect(t.finished[0].patch).toMatchObject({ stopReason: 'field_missing', counts: { missingFields: { Account: ['ArchivedAt__c'] } } })
    expect(t.repo.apply).not.toHaveBeenCalled()
  })

  it('SF の describe に無い項目なら field_missing で止まる（項目名だけ残す）', async () => {
    const routes = baseRoutes()
    routes[0] = ['sobjects/Account/describe', describeBody(['Id', 'Name', 'OwnerId', 'ParentId'])]
    const t = setup({ routes })
    await t.run()
    expect(t.finished[0].patch).toMatchObject({ state: 'stopped', stopReason: 'field_missing', counts: { missingFields: { Account: ['Industry'] } } })
    expect(t.repo.apply).not.toHaveBeenCalled()
  })
})

describe('runSync: 読んで書き込みの関数に渡す', () => {
  it('取引先・責任者を変換して crm_sf_apply に渡す（許可者の名前で・指紋・接続・カーソル・読み直しつき）', async () => {
    const t = setup()
    await t.run()
    expect(t.applied).toHaveLength(1)
    const a = t.applied[0]
    expect(a).toMatchObject({ actorUserId: APPROVER, runId: RUN, token: TOKEN })
    expect(a.payload.fingerprint).toBe(settings().approvedFingerprint)
    expect(a.payload.sf_org_id).toBe(SF_ORG)
    expect(a.payload.conn_id).toBe(CONN)
    expect(a.payload.cursors).toEqual({ Account: `${MOD}|${a15(1)}`, Contact: `${MOD2}|${c15(1)}` })
    expect(a.payload.reread).toEqual({ Account: [], Contact: [] })
    expect(a.payload.rows).toEqual([
      {
        sobject: 'Account',
        sf_id: id18(a15(1), '001'),
        modstamp: MOD,
        created: CREATED,
        deleted: false,
        values: { name: '名前1', industry: 'IT', owner_id: 'u1' },
        custom: {},
        refs: { parent_id: null },
        base: { Name: '名前1', Industry: 'IT', OwnerId: '005000000000001', ParentId: null },
      },
      {
        sobject: 'Contact',
        sf_id: id18(c15(1), '003'),
        modstamp: MOD2,
        created: CREATED,
        deleted: false,
        values: { last_name: '姓1', email: 'c1@example.com' },
        custom: {},
        refs: { account_id: id18(a15(1), '001') },
        base: { LastName: '姓1', Email: 'c1@example.com', AccountId: a15(1) },
      },
    ])
    expect(t.finished).toHaveLength(0)
    expect(t.notices).toHaveLength(0)
  })

  it('書き込みの前に、カーソルがあれば差分の読み取りに使う（SOQL: SystemModstamp >= カーソル）', async () => {
    const t = setup({ repo: { loadSettings: vi.fn(async () => settings({ cursors: { Account: '2026-12-10T00:00:00.000+0000' } })) } })
    await t.run()
    const delta = t.sf.calls.find((u) => u.includes('FROM Account ') && u.includes('SystemModstamp >='))
    expect(delta).toContain('SystemModstamp >= 2026-12-10T00:00:00.000+00:00')
    expect(delta).toMatch(/SELECT Id, IsDeleted, SystemModstamp, CreatedDate, /)
    // 責任者はカーソル無し（全件）
    const contact = t.sf.calls.find((u) => u.includes('FROM Contact '))
    expect(contact).not.toContain('WHERE')
  })

  it('カーソルが「更新時刻|Id」なら、同じ時刻の行は Id で続きから読む', async () => {
    const cur = `2026-12-10T00:00:00.000+0000|${id18(a15(3), '001')}`
    const t = setup({ repo: { loadSettings: vi.fn(async () => settings({ cursors: { Account: cur } })) } })
    await t.run()
    const delta = t.sf.calls.find((u) => u.includes('FROM Account ') && u.includes('SystemModstamp >'))
    expect(delta).toContain(`(SystemModstamp > 2026-12-10T00:00:00.000+00:00 OR (SystemModstamp = 2026-12-10T00:00:00.000+00:00 AND Id > '${id18(a15(3), '001')}'))`)
  })

  it('形の違うカーソルが入っていたら SOQL に入れずに止まる', async () => {
    const t = setup({ repo: { loadSettings: vi.fn(async () => settings({ cursors: { Account: "x' OR Name != '" } })) } })
    await t.run()
    expect(t.finished[0].patch).toMatchObject({ state: 'stopped', stopReason: 'cursor_invalid' })
    expect(t.sf.calls.some((u) => u.includes('OR Name'))).toBe(false)
    expect(t.repo.apply).not.toHaveBeenCalled()
  })

  describe('カーソルの手前の読み直し（SF 側でコミットが遅れた行を取りこぼさない）', () => {
    const CUR = '2026-12-10T00:00:00.000+0000'
    const LATE = '2026-12-09T23:55:00.000+0000'
    const onlyAccount = (cursors: Record<string, string>) =>
      settings({ objects: ['Account'], approvedFingerprint: fingerprintFor(FIELD_MAP, ['Account']), cursors })
    const windowRoute = (records: unknown[]): [string, unknown] => ['SystemModstamp <=', page(records)]

    it('カーソルがあれば、カーソルの 10 分前〜カーソルの時刻を、200 行を上限に読み直し、遅れてコミットされた行も渡す', async () => {
      const routes: Routes = [windowRoute([acctRec(9, { SystemModstamp: LATE })]), ['FROM Account ', page([])], ...baseRoutes()]
      const t = setup({ routes, repo: { loadSettings: vi.fn(async () => onlyAccount({ Account: CUR })) } })
      await t.run()
      const win = t.sf.calls.find((u) => u.includes('SystemModstamp <='))!
      expect(win).toContain('SystemModstamp >= 2026-12-09T23:50:00.000Z AND SystemModstamp <= 2026-12-10T00:00:00.000+00:00')
      expect(win).toContain('LIMIT 200')
      expect(t.applied[0].payload.rows.map((r: Row) => r.sf_id)).toEqual([id18(a15(9), '001')])
    })

    it('カーソルは動かさない（読み直しの行では進めず、差分で読み終えた位置だけ）', async () => {
      const routes: Routes = [windowRoute([acctRec(9, { SystemModstamp: LATE })]), ['FROM Account ', page([])], ...baseRoutes()]
      const t = setup({ routes, repo: { loadSettings: vi.fn(async () => onlyAccount({ Account: CUR })) } })
      await t.run()
      expect(t.applied[0].payload.cursors).toEqual({})
      const routes2: Routes = [windowRoute([acctRec(9, { SystemModstamp: LATE })]), ['FROM Account ', page([acctRec(1, { SystemModstamp: MOD })])], ...baseRoutes()]
      const t2 = setup({ routes: routes2, repo: { loadSettings: vi.fn(async () => onlyAccount({ Account: CUR })) } })
      await t2.run()
      expect(t2.applied[0].payload.cursors).toEqual({ Account: `${MOD}|${a15(1)}` })
    })

    it('カーソルが無い初回は読み直さない', async () => {
      const t = setup()
      await t.run()
      expect(t.sf.calls.some((u) => u.includes('SystemModstamp <='))).toBe(false)
    })

    it('差分と同じ行が来たら 1 行にする（新しい modstamp の方）', async () => {
      const routes: Routes = [
        windowRoute([acctRec(1, { SystemModstamp: LATE, Name: '古い' })]),
        ['FROM Account ', page([acctRec(1, { SystemModstamp: MOD, Name: '新しい' })])],
        ...baseRoutes(),
      ]
      const t = setup({ routes, repo: { loadSettings: vi.fn(async () => onlyAccount({ Account: CUR })) } })
      await t.run()
      const rows = t.applied[0].payload.rows
      expect(rows).toHaveLength(1)
      expect(rows[0].values.name).toBe('新しい')
    })

    it('1 回 2,000 行の内数。差分で枠が埋まれば読まず、残りが 200 より少なければ残りだけ読む', async () => {
      const many = (n: number) => Array.from({ length: n }, (_, i) => acctRec(i + 1))
      const full = setup({
        routes: [windowRoute([]), ['FROM Account ', page(many(2000), 2500)], ...baseRoutes()],
        repo: { loadSettings: vi.fn(async () => onlyAccount({ Account: CUR })) },
      })
      await full.run()
      expect(full.sf.calls.some((u) => u.includes('SystemModstamp <='))).toBe(false)
      expect(full.applied[0].payload.rows).toHaveLength(2000)

      const part = setup({
        routes: [windowRoute([]), ['FROM Account ', page(many(1900))], ...baseRoutes()],
        repo: { loadSettings: vi.fn(async () => onlyAccount({ Account: CUR })) },
      })
      await part.run()
      const win = part.sf.calls.find((u) => u.includes('SystemModstamp <='))!
      expect(win).toContain('LIMIT 100')
    })

    it('責任者の差分の枠を先に確保する（読み直しは、すべての対象の差分のあと）', async () => {
      const t = setup({
        routes: [windowRoute([]), ...baseRoutes()],
        repo: { loadSettings: vi.fn(async () => settings({ cursors: { Account: CUR, Contact: CUR } })) },
      })
      await t.run()
      const order = t.sf.calls.filter((u) => u.includes('ORDER BY SystemModstamp')).map((u) => (u.includes('SystemModstamp <=') ? 'window' : u.includes('FROM Account') ? 'Account' : 'Contact'))
      expect(order).toEqual(['Account', 'Contact', 'window', 'window'])
    })
  })

  it('retry_ids は ID 指定で読み直す。不正な ID は SOQL に入れず、reread には残す（DB 側で外す）', async () => {
    const retry = id18(a15(5), '001')
    const routes: Routes = [['FROM Account WHERE Id IN', page([acctRec(5)])], ...baseRoutes()]
    const t = setup({ routes, repo: { loadSettings: vi.fn(async () => settings({ retryIds: { Account: [retry, "001' OR Name != '"] } })) } })
    await t.run()
    const reread = t.sf.calls.find((u) => u.includes('WHERE Id IN'))
    expect(reread).toContain(`'${retry}'`)
    expect(t.sf.calls.some((u) => u.includes('OR Name'))).toBe(false)
    expect(t.applied[0].payload.reread.Account).toEqual([retry, "001' OR Name != '"])
    expect(t.applied[0].payload.rows.some((r: Row) => r.sf_id === retry)).toBe(true)
  })

  it('読み直しと差分で同じ行が来たら 1 行にする（新しい modstamp の方）', async () => {
    const routes: Routes = [
      ['FROM Account WHERE Id IN', page([acctRec(1, { SystemModstamp: MOD2, Name: '新しい' })])],
      ['FROM Account ORDER BY', page([acctRec(1, { SystemModstamp: MOD, Name: '古い' })])],
      ...baseRoutes(),
    ]
    const t = setup({ routes, repo: { loadSettings: vi.fn(async () => settings({ objects: ['Account'], retryIds: { Account: [id18(a15(1), '001')] }, approvedFingerprint: fingerprintFor(FIELD_MAP, ['Account']) })) } })
    await t.run()
    const rows = t.applied[0].payload.rows.filter((r: Row) => r.sobject === 'Account')
    expect(rows).toHaveLength(1)
    expect(rows[0].values.name).toBe('新しい')
  })

  it('カーソルは、実際に読み終えた最後の行の「SystemModstamp|Id」（行が無ければ送らない）', async () => {
    const routes: Routes = [
      ['FROM Account ', page([acctRec(1, { SystemModstamp: MOD }), acctRec(2, { SystemModstamp: MOD2 })])],
      ['FROM Contact ', page([])],
      ...baseRoutes(),
    ]
    const t = setup({ routes })
    await t.run()
    expect(t.applied[0].payload.cursors).toEqual({ Account: `${MOD2}|${a15(2)}` })
  })

  it('1 回に渡す行は合計 2,000 まで。読み直しの分を引いた残りを差分の上限にする。枠が尽きた対象は読まない', async () => {
    const t = setup()
    await t.run()
    const limits = t.sf.calls.filter((u) => u.includes('ORDER BY SystemModstamp')).map((u) => Number(/LIMIT (\d+)/.exec(u)?.[1]))
    // 取引先は 2,000。取引先が 1 行返ったので、責任者は残りの 1,999
    expect(limits).toEqual([2000, 1999])

    const many = Array.from({ length: 2000 }, (_, i) => acctRec(i + 1))
    const routes: Routes = [['FROM Account ', page(many, 2500)], ...baseRoutes()]
    const t2 = setup({ routes })
    await t2.run()
    expect(t2.applied[0].payload.rows).toHaveLength(2000)
    expect(t2.sf.calls.some((u) => u.includes('FROM Contact '))).toBe(false)
    // 2,000 行がすべて同じ時刻でも、Id つきなので次は続きから読める
    expect(t2.applied[0].payload.cursors).toEqual({ Account: `${MOD}|${a15(2000)}` })
    expect(t2.applied[0].payload.reread).toEqual({ Account: [], Contact: [] })
  })

  it('読み直しの行を先に確保し、差分の上限は残りだけ', async () => {
    const retry = [id18(a15(7), '001'), id18(a15(8), '001')]
    const routes: Routes = [['FROM Account WHERE Id IN', page([acctRec(7), acctRec(8)])], ...baseRoutes()]
    const t = setup({ routes, repo: { loadSettings: vi.fn(async () => settings({ retryIds: { Account: retry } })) } })
    await t.run()
    const limits = t.sf.calls.filter((u) => u.includes('ORDER BY SystemModstamp')).map((u) => Number(/LIMIT (\d+)/.exec(u)?.[1]))
    // 取引先: 2000 - 読み直し 2 = 1998。責任者: 残り（読み直し 2 + 差分 1 のあと）
    expect(limits[0]).toBe(1998)
    expect(t.applied[0].payload.rows.length).toBeLessThanOrEqual(2000)
  })

  it('選んだオブジェクトだけ読む', async () => {
    const t = setup({ repo: { loadSettings: vi.fn(async () => settings({ objects: ['Account'], approvedFingerprint: fingerprintFor(FIELD_MAP, ['Account']) })) } })
    await t.run()
    expect(t.sf.calls.some((u) => u.includes('FROM Contact'))).toBe(false)
    expect(t.applied[0].payload.cursors).toEqual({ Account: `${MOD}|${a15(1)}` })
  })

  it('担当者が対応できなければ、そのキーを入れない（空ならヌルを入れる）', async () => {
    const routes: Routes = [
      ['FROM Account ', page([acctRec(1, { OwnerId: '005000000000999' }), acctRec(2, { OwnerId: null })])],
      ...baseRoutes(),
    ]
    const t = setup({ routes })
    await t.run()
    const [r1, r2] = t.applied[0].payload.rows
    expect(r1.values).not.toHaveProperty('owner_id')
    expect(r2.values.owner_id).toBeNull()
  })

  it('SF の削除済みの行は、削除の印だけ（値は渡さない）。base は渡す', async () => {
    const routes: Routes = [['FROM Account ', page([acctRec(1, { IsDeleted: true })])], ...baseRoutes()]
    const t = setup({ routes })
    await t.run()
    const row = t.applied[0].payload.rows[0]
    expect(row).toMatchObject({ deleted: true, values: {}, custom: {}, refs: {} })
    expect(row.base).toMatchObject({ Name: '名前1' })
  })

  it('カスタム項目は custom に、参照が空なら null', async () => {
    const fm = { Account: ['Name', 'Region__c'], Contact: ['LastName'] }
    const routes = baseRoutes()
    routes[0] = ['sobjects/Account/describe', describeBody(['Id', 'Name', 'Region__c'])]
    routes[3] = ['FROM Account ', page([{ Id: a15(1), IsDeleted: false, SystemModstamp: MOD, CreatedDate: CREATED, Name: '甲', Region__c: '東京' }])]
    const t = setup({
      routes,
      repo: {
        loadSettings: vi.fn(async () => settings({ fieldMap: fm, approvedFingerprint: fingerprintFor(fm, ['Account', 'Contact'], [defRow]) })),
        loadCustomDefs: vi.fn(async (_s, o) => (o === 'Account' ? [defRow as never] : [])),
      },
    })
    await t.run()
    expect(t.applied[0].payload.rows[0]).toMatchObject({ values: { name: '甲' }, custom: { Region__c: '東京' }, refs: {} })
  })

  it('変換できない行は送らず、件数だけ run の counts に足す（顧客の値は入れない）', async () => {
    const routes: Routes = [
      [
        'FROM Account ',
        page([
          acctRec(1),
          { ...acctRec(2), Name: null },
          { ...acctRec(3), Id: 'not-an-id' },
          { ...acctRec(4), SystemModstamp: "2026' OR 1=1" },
          { ...acctRec(5), Name: '秘密\u0000' },
          { ...acctRec(6), ParentId: 'bad' },
        ]),
      ],
      ...baseRoutes(),
    ]
    const t = setup({ routes })
    await t.run()
    expect(t.applied[0].payload.rows.filter((r: Row) => r.sobject === 'Account')).toHaveLength(1)
    expect(t.merged).toEqual([{ created: 1, unconvertible: 5 }])
    expect(JSON.stringify(t.merged)).not.toContain('秘密')
  })

  it('sf_id・参照は normalizeSfId で 18 桁にそろえたものだけを送る（15 桁は 18 桁にして送る。末尾 3 文字が合わない 18 桁は送らず数える）', async () => {
    const good18 = id18(a15(1), '001')
    // 数字だけの ID の正しい末尾は AAA。ZZZ は合わない
    const badSuffix = `${a15(2)}ZZZ`
    const routes: Routes = [
      [
        'FROM Account ',
        page([
          acctRec(1),
          { ...acctRec(2), Id: badSuffix },
          { ...acctRec(3), ParentId: `${a15(9)}ZZZ` },
          { ...acctRec(4), ParentId: a15(1) },
        ]),
      ],
      ...baseRoutes(),
    ]
    const t = setup({ routes })
    await t.run()
    const rows = t.applied[0].payload.rows.filter((r: Row) => r.sobject === 'Account')
    expect(rows.map((r: Row) => r.sf_id)).toEqual([good18, id18(a15(4), '001')])
    expect(rows.every((r: Row) => /^[A-Za-z0-9]{18}$/.test(r.sf_id))).toBe(true)
    expect(rows[1].refs.parent_id).toBe(good18)
    expect(t.merged[0]).toMatchObject({ unconvertible: 2 })
  })

  it('modstamp が無い・null・文字列でない行は送らない（DB は 22023 で全体を断るため）', async () => {
    const { SystemModstamp: _drop, ...noMod } = acctRec(3)
    void _drop
    const routes: Routes = [
      ['FROM Account ', page([acctRec(1), { ...acctRec(2), SystemModstamp: null }, noMod, { ...acctRec(4), SystemModstamp: 12345 }])],
      ...baseRoutes(),
    ]
    const t = setup({ routes })
    await t.run()
    const rows = t.applied[0].payload.rows.filter((r: Row) => r.sobject === 'Account')
    expect(rows).toHaveLength(1)
    expect(rows.every((r: Row) => typeof r.modstamp === 'string' && r.modstamp.length > 0)).toBe(true)
    expect(t.merged[0]).toMatchObject({ unconvertible: 3 })
  })

  it('crm_sf_apply には claim で使ったトークンを必ず渡す', async () => {
    const t = setup()
    await t.run()
    expect(t.applied[0].token).toBe(TOKEN)
    expect(t.repo.claim).toHaveBeenCalledWith(RUN, TOKEN)
    expect(TOKEN).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('base が大きすぎる行（DB の 16KB 制限）は送らない', async () => {
    const routes: Routes = [['FROM Account ', page([acctRec(1, { Industry: 'x'.repeat(13_000) }), acctRec(2)])], ...baseRoutes()]
    const t = setup({ routes })
    await t.run()
    expect(t.applied[0].payload.rows.filter((r: Row) => r.sobject === 'Account').map((r: Row) => r.values.name)).toEqual(['名前2'])
  })

  it('変換できない行がなければ counts は足さない', async () => {
    const t = setup()
    await t.run()
    expect(t.merged).toEqual([])
  })
})

describe('runSync: 書き込みの結果', () => {
  it('done なら run には何も書かない（DB が done にする）・通知しない', async () => {
    const t = setup()
    await t.run()
    expect(t.finished).toHaveLength(0)
    expect(t.notices).toHaveLength(0)
  })

  it.each(['safety_valve', 'approval_revoked', 'too_many_unmappable', 'custom_def_changed'])('stopped（%s）は受信トレイに通知する。run は DB が書いたので TS は書かない', async (reason) => {
    const t = setup({ repo: { apply: vi.fn(async () => ({ status: 'stopped' as const, reason, counts: {} })) } })
    await t.run()
    expect(t.notices).toEqual([{ runId: RUN, spaceId: SPACE, orgId: ORG, reason, approvedBy: APPROVER }])
    expect(t.finished).toHaveLength(0)
  })

  it('知らない理由で stopped でも落ちない（通知しない）', async () => {
    const t = setup({ repo: { apply: vi.fn(async () => ({ status: 'stopped' as const, reason: 'something_else', counts: {} })) } })
    await expect(t.run()).resolves.toBeUndefined()
    expect(t.notices).toHaveLength(0)
  })

  it('書き込みが例外なら run を failed にする（claim_token つき）。メッセージは記録しない・通知しない', async () => {
    const t = setup({ repo: { apply: vi.fn(async () => { throw new Error('db password=hunter2') }) } })
    await expect(t.run()).resolves.toBeUndefined()
    expect(t.finished).toHaveLength(1)
    expect(t.finished[0]).toMatchObject({ runId: RUN, token: TOKEN, patch: { state: 'failed', stopReason: 'apply_failed' } })
    expect(JSON.stringify(t.finished)).not.toContain('hunter2')
    expect(t.notices).toHaveLength(0)
  })

  it('想定外のエラー（読み取りの途中）は failed / internal_error', async () => {
    const t = setup({ repo: { loadMemberEmails: vi.fn(async () => { throw new Error('boom') }) } })
    await t.run()
    expect(t.finished[0].patch).toMatchObject({ state: 'failed', stopReason: 'internal_error' })
    expect(t.repo.apply).not.toHaveBeenCalled()
  })

  it.each([[401, 'sf_unauthorized'], [403, 'sf_forbidden'], [429, 'sf_rate_limited'], [503, 'sf_unavailable']] as const)('SF が %i を返したら %s で止まる', async (status, reason) => {
    const t = setup()
    t.deps.rest.fetch = (async () => new Response('x', { status })) as typeof fetch
    await t.run()
    expect(t.finished[0].patch).toMatchObject({ state: 'stopped', stopReason: reason })
    expect(t.repo.apply).not.toHaveBeenCalled()
  })

  it('心拍が「もう running でない」と返したら（abandoned にされた）続きを読まず、結果も書かない', async () => {
    const t = setup({ repo: { heartbeat: vi.fn(async () => false) } })
    await t.run()
    expect(t.finished).toHaveLength(0)
    expect(t.repo.apply).not.toHaveBeenCalled()
    expect(t.sf.calls).toHaveLength(0)
  })

  it('SF を呼ぶたびに心拍を打つ（token つき）', async () => {
    const t = setup()
    await t.run()
    const beats = (t.repo.heartbeat as ReturnType<typeof vi.fn>).mock.calls
    expect(beats.length).toBeGreaterThanOrEqual(t.sf.calls.length)
    expect(beats.every((c) => c[0] === RUN && c[1] === TOKEN)).toBe(true)
  })

  it('通知に失敗しても例外を投げない', async () => {
    const t = setup({ repo: { apply: vi.fn(async () => ({ status: 'stopped' as const, reason: 'safety_valve', counts: {} })) } })
    t.deps.notifyStopped = vi.fn(async () => { throw new Error('x') })
    await expect(t.run()).resolves.toBeUndefined()
  })

  it('run・ログ・通知に、名前・メール・トークンを入れない', async () => {
    const t = setup({ repo: { apply: vi.fn(async () => ({ status: 'stopped' as const, reason: 'safety_valve', counts: { limit: 100 } })) } })
    await t.run()
    const text = JSON.stringify([t.finished, t.notices, t.merged])
    for (const secret of ['名前1', 'c1@example', 'taro@example', 'TOKEN-SECRET']) expect(text).not.toContain(secret)
  })
})

// ---------------------------------------------------------------------------
// supabase 版
// ---------------------------------------------------------------------------

type Op = { table: string; op: string; args: unknown[] }
function spyDb(selectData: Record<string, unknown[]> = {}, rpcResult: { data: unknown; error: unknown } = { data: true, error: null }) {
  const ops: Op[] = []
  const rpcs: Array<{ name: string; args: unknown }> = []
  const makeBuilder = (table: string) => {
    const builder: Record<string, unknown> = {}
    const chain = (op: string) => (...args: unknown[]) => {
      ops.push({ table, op, args })
      return builder
    }
    for (const op of ['select', 'insert', 'update', 'upsert', 'delete', 'eq', 'in', 'order', 'range', 'limit', 'is']) builder[op] = chain(op)
    builder.then = (resolve: (v: unknown) => void) => resolve({ data: selectData[table] ?? [], error: null })
    return builder
  }
  const db = {
    from: (table: string) => makeBuilder(table),
    rpc: (name: string, args: unknown) => {
      rpcs.push({ name, args })
      return Promise.resolve(rpcResult)
    },
    auth: { admin: { getUserById: vi.fn(async () => ({ data: { user: { email: 'a@example.com' } } })) } },
  }
  return { db, ops, rpcs }
}

describe('supabaseSyncRepo', () => {
  it('claim は rpc crm_sf_claim_run（run の id とトークン）。true のときだけ取れた', async () => {
    const ok = spyDb({}, { data: true, error: null })
    expect(await supabaseSyncRepo(ok.db as never, () => ok.db as never).claim(RUN, TOKEN)).toBe(true)
    expect(ok.rpcs).toEqual([{ name: 'crm_sf_claim_run', args: { p_run: RUN, p_token: TOKEN } }])
    const no = spyDb({}, { data: false, error: null })
    expect(await supabaseSyncRepo(no.db as never, () => no.db as never).claim(RUN, TOKEN)).toBe(false)
    const err = spyDb({}, { data: null, error: { code: 'XX000' } })
    expect(await supabaseSyncRepo(err.db as never, () => err.db as never).claim(RUN, TOKEN)).toBe(false)
  })

  it('心拍・終わりの書き込みは claim_token と running を条件にする。書く表は crm_sf_sync_runs の update だけ', async () => {
    const live = spyDb({ crm_sf_sync_runs: [{ id: RUN }] })
    const repo = supabaseSyncRepo(live.db as never, () => live.db as never)
    expect(await repo.heartbeat(RUN, TOKEN)).toBe(true)
    await repo.finish(RUN, TOKEN, { state: 'failed', stopReason: 'apply_failed' })
    await repo.mergeCounts(RUN, TOKEN, { created: 1, unconvertible: 2 })
    const eqs = live.ops.filter((o) => o.op === 'eq').map((o) => o.args)
    expect(eqs.filter((a) => a[0] === 'claim_token' && a[1] === TOKEN)).toHaveLength(3)
    expect(eqs).toContainEqual(['state', 'running'])
    const writes = live.ops.filter((o) => ['insert', 'update', 'upsert', 'delete'].includes(o.op))
    expect(writes.every((w) => w.table === 'crm_sf_sync_runs' && w.op === 'update')).toBe(true)
    const gone = spyDb({ crm_sf_sync_runs: [] })
    expect(await supabaseSyncRepo(gone.db as never, () => gone.db as never).heartbeat(RUN, TOKEN)).toBe(false)
  })

  it('終わりの書き込みの行に claim_token・revision・世代は入れない', async () => {
    const t = spyDb()
    await supabaseSyncRepo(t.db as never, () => t.db as never).finish(RUN, TOKEN, { state: 'stopped', stopReason: 'not_confirmed' })
    const upd = t.ops.find((o) => o.op === 'update')?.args[0] as Record<string, unknown>
    expect(upd).toMatchObject({ state: 'stopped', stop_reason: 'not_confirmed' })
    for (const k of ['claim_token', 'settings_revision', 'generation']) expect(upd).not.toHaveProperty(k)
  })

  it('apply は許可者の名前の admin クライアントで crm_sf_apply を呼ぶ。エラーは投げる', async () => {
    const t = spyDb({}, { data: { status: 'done', counts: { created: 1 } }, error: null })
    const made: string[] = []
    const repo = supabaseSyncRepo(spyDb().db as never, (actor) => {
      made.push(actor)
      return t.db as never
    })
    const out = await repo.apply({ actorUserId: APPROVER, runId: RUN, token: TOKEN, payload: { rows: [] } })
    expect(made).toEqual([APPROVER])
    expect(t.rpcs).toEqual([{ name: 'crm_sf_apply', args: { p_run: RUN, p_token: TOKEN, p_payload: { rows: [] } } }])
    expect(out).toEqual({ status: 'done', counts: { created: 1 } })
    const bad = spyDb({}, { data: null, error: { code: '22023', message: 'secret' } })
    await expect(supabaseSyncRepo(spyDb().db as never, () => bad.db as never).apply({ actorUserId: APPROVER, runId: RUN, token: TOKEN, payload: { rows: [] } })).rejects.toThrow('apply_failed')
    const weird = spyDb({}, { data: { status: 'x' }, error: null })
    await expect(supabaseSyncRepo(spyDb().db as never, () => weird.db as never).apply({ actorUserId: APPROVER, runId: RUN, token: TOKEN, payload: { rows: [] } })).rejects.toThrow('apply_failed')
  })

  it('apply はトークンが空なら呼ばずに投げる（DB は null を 22023 で断る）', async () => {
    const t = spyDb({}, { data: { status: 'done', counts: {} }, error: null })
    const repo = supabaseSyncRepo(spyDb().db as never, () => t.db as never)
    await expect(repo.apply({ actorUserId: APPROVER, runId: RUN, token: '', payload: { rows: [] } })).rejects.toThrow('apply_failed')
    expect(t.rpcs).toEqual([])
  })

  it('設定の読み取り: カーソルは文字列だけ・retry_ids は文字列の配列だけ', async () => {
    const t = spyDb({
      crm_sf_sync_settings: [
        {
          org_id: ORG,
          state: 'confirmed',
          direction: 'import',
          objects: ['Account'],
          field_map: { Account: ['Name'] },
          conflict_winner: 'salesforce',
          approved_by: APPROVER,
          approved_fingerprint: 'f'.repeat(64),
          cursors: { Account: MOD, Contact: 5, Lead: 'x' },
          retry_ids: { Account: ['001000000000001AAA', 7], Contact: 'x' },
        },
      ],
    })
    const s = await supabaseSyncRepo(t.db as never, () => t.db as never).loadSettings(SPACE)
    expect(s).toMatchObject({ orgId: ORG, state: 'confirmed', approvedBy: APPROVER, cursors: { Account: MOD }, retryIds: { Account: ['001000000000001AAA'] } })
    const none = spyDb()
    expect(await supabaseSyncRepo(none.db as never, () => none.db as never).loadSettings(SPACE)).toBeNull()
  })

  it('run の読み取りは claim_token も条件にする', async () => {
    const t = spyDb({ crm_sf_sync_runs: [{ mode: 'apply', conn_id: CONN, sf_org_id: SF_ORG }] })
    const out = await supabaseSyncRepo(t.db as never, () => t.db as never).readRun(RUN, SPACE, TOKEN)
    expect(out).toEqual({ mode: 'apply', connId: CONN, sfOrgId: SF_ORG })
    const eqs = t.ops.filter((o) => o.op === 'eq').map((o) => o.args)
    expect(eqs).toContainEqual(['claim_token', TOKEN])
    expect(eqs).toContainEqual(['space_id', SPACE])
  })
})
