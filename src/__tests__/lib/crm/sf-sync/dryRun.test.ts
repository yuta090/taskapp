import { describe, expect, it, vi } from 'vitest'
import { runDryRun, supabaseDryRunRepo, type DryRunRepo, type FinishPatch, type SettingsRow } from '@/lib/crm/sf-sync/dryRun'
import { computeFingerprint } from '@/lib/crm/sf-sync/fingerprint'
import { SF_LOGIC_VERSION } from '@/lib/crm/sf-sync/resolvedMap'
import { normalizeSfId } from '@/lib/crm/sf/loginHost'

const SPACE = '11111111-1111-4111-8111-111111111111'
const RUN = '22222222-2222-4222-8222-222222222222'
const SF_ORG = '00D000000000062EAA'
const CONN = '33333333-3333-4333-8333-333333333333'
const DEF_ID = '99999999-9999-4999-8999-999999999999'
const conn = { instanceUrl: 'https://example.my.salesforce.com', accessToken: 'TOKEN-SECRET' }

const acct = (n: number) => `001${String(n).padStart(12, '0')}`
const settings = (over: Partial<SettingsRow> = {}): SettingsRow => ({
  direction: 'import',
  objects: ['Account', 'Contact'],
  fieldMap: { Account: ['Name', 'Industry', 'OwnerId'], Contact: ['LastName', 'Email', 'AccountId'] },
  conflictWinner: 'salesforce',
  ...over,
})

function fakeRepo(over: Partial<DryRunRepo> = {}) {
  const finished: FinishPatch[] = []
  const repo: DryRunRepo = {
    claimRun: vi.fn(async () => ({ mode: 'dry' as const, connId: CONN, sfOrgId: SF_ORG })),
    heartbeat: vi.fn(async () => true),
    finish: vi.fn(async (_id, patch) => {
      finished.push(patch)
    }),
    loadSettings: vi.fn(async () => settings()),
    readConnection: vi.fn(async () => ({ connId: CONN, sfOrgId: SF_ORG })),
    loadCustomDefs: vi.fn(async () => []),
    loadLocalRows: vi.fn(async (_s, sobject) =>
      sobject === 'Account' ? [{ id: 'la1', sf_id: acct(1), custom_fields: {}, name: '旧名', industry: null, owner_id: null }] : [],
    ),
    loadLinkedLocalIds: vi.fn(async () => new Set<string>()),
    loadMemberEmails: vi.fn(async () => [{ userId: 'u1', email: 'taro@example.com' }]),
    ...over,
  }
  return { repo, finished }
}

function sfFetch(routes: Record<string, unknown>): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = decodeURIComponent(String(input))
    for (const [needle, body] of Object.entries(routes)) {
      if (url.includes(needle)) return new Response(JSON.stringify(body), { status: 200 })
    }
    return new Response('{}', { status: 404 })
  }) as typeof fetch
}

const describeBody = (names: string[]) => ({ fields: names.map((name) => ({ name, label: name, type: 'string' })) })

const okRoutes = {
  'sobjects/Account/describe': describeBody(['Id', 'Name', 'Industry', 'OwnerId', 'ParentId']),
  'sobjects/Contact/describe': describeBody(['Id', 'LastName', 'Email', 'AccountId']),
  'SELECT COUNT() FROM Account': { totalSize: 5000, done: true, records: [] },
  'SELECT COUNT() FROM Contact': { totalSize: 1, done: true, records: [] },
  'FROM Account WHERE IsDeleted = false ORDER BY': {
    totalSize: 5000,
    done: true,
    records: [
      { Id: acct(1), IsDeleted: false, Name: '新名', Industry: null, OwnerId: '005000000000001' },
      { Id: acct(2), IsDeleted: false, Name: '新規', Industry: 'IT', OwnerId: null },
    ],
  },
  'FROM Contact WHERE IsDeleted = false ORDER BY': {
    totalSize: 1,
    done: true,
    records: [{ Id: '003000000000001', IsDeleted: false, LastName: '山田', Email: 'y@example.com', AccountId: acct(2) }],
  },
  'FROM User WHERE IsActive': { totalSize: 1, done: true, records: [{ Id: '005000000000001', Email: 'Taro@example.com' }] },
}

const deps = (repo: DryRunRepo, routes: Record<string, unknown> = okRoutes, getToken = async () => ({ ok: true as const, ...conn })) => ({
  repo,
  getToken,
  rest: { fetch: sfFetch(routes) },
})

describe('runDryRun', () => {
  it('読んで比べ、件数を done で記録する（作る・書き換える・総数・2,000 行で切ったか）', async () => {
    const { repo, finished } = fakeRepo()
    await runDryRun(deps(repo), { runId: RUN, spaceId: SPACE })
    expect(finished).toHaveLength(1)
    const f = finished[0]
    expect(f.state).toBe('done')
    expect(f.sfOrgId).toBe(SF_ORG)
    expect(f.fingerprint).toMatch(/^[0-9a-f]{64}$/)
    expect(f.counts).toMatchObject({
      mode: 'dry',
      sfTotal: 5001,
      checked: 3,
      truncated: true,
      create: 2,
      rewrite: 1,
      users: { matched: 1 },
    })
  })

  it('完了のとき、予行が解決した対応表（resolvedMap）と照合の版（logicVersion）も run に書く', async () => {
    const { repo, finished } = fakeRepo()
    await runDryRun(deps(repo), { runId: RUN, spaceId: SPACE })
    expect(finished[0].logicVersion).toBe(SF_LOGIC_VERSION)
    expect(finished[0].resolvedMap).toEqual({
      Account: { columns: ['industry', 'name', 'owner_id'], custom: [], refs: [], sf_fields: ['Industry', 'Name', 'OwnerId'] },
      Contact: { columns: ['email', 'last_name'], custom: [], refs: ['account_id'], sf_fields: ['AccountId', 'Email', 'LastName'] },
    })
  })

  it('指紋は resolvedMap を材料に入れる（同じ関数で作る）', async () => {
    const { repo, finished } = fakeRepo()
    await runDryRun(deps(repo), { runId: RUN, spaceId: SPACE })
    expect(finished[0].fingerprint).toBe(
      computeFingerprint({
        sfOrgId: SF_ORG,
        direction: 'import',
        objects: ['Account', 'Contact'],
        fieldMap: { Account: ['Name', 'Industry', 'OwnerId'], Contact: ['LastName', 'Email', 'AccountId'] },
        resolvedMap: finished[0].resolvedMap,
        conflictWinner: 'salesforce',
      }),
    )
  })

  it('保存済みの設定にアーカイブ日時が残っていたら、使えない項目として field_missing で止まり、SF の明細は読まない', async () => {
    const { repo, finished } = fakeRepo({
      loadSettings: vi.fn(async () => settings({ objects: ['Account'], fieldMap: { Account: ['Name', 'ArchivedAt__c'] } })),
    })
    const routes = { ...okRoutes, 'sobjects/Account/describe': describeBody(['Id', 'Name', 'ArchivedAt__c']) }
    const fetchSpy = vi.fn(sfFetch(routes))
    await runDryRun({ ...deps(repo, routes), rest: { fetch: fetchSpy as unknown as typeof fetch } }, { runId: RUN, spaceId: SPACE })
    expect(finished[0]).toMatchObject({ state: 'stopped', stopReason: 'field_missing', counts: { missingFields: { Account: ['ArchivedAt__c'] } } })
    expect(fetchSpy.mock.calls.some((c) => decodeURIComponent(String(c[0])).includes('ORDER BY'))).toBe(false)
  })

  it('links（いまの組織・削除されていない）にある行は「CSV で入れた行」に数えない', async () => {
    const { repo, finished } = fakeRepo({ loadLinkedLocalIds: vi.fn(async () => new Set(['la1'])) })
    await runDryRun(deps(repo), { runId: RUN, spaceId: SPACE })
    expect(finished[0].counts).toMatchObject({ rewrite: 1, csvRewrite: 0 })
    expect(repo.loadLinkedLocalIds).toHaveBeenCalledWith(SPACE, SF_ORG, 'Account')
    expect(repo.loadLinkedLocalIds).toHaveBeenCalledWith(SPACE, SF_ORG, 'Contact')
  })

  describe('参照先の取引先の候補は、本番（crm_sf_apply）と同じ', () => {
    // 責任者だけを予行する。取引先 la1 は SF の取引先 acct(2) と同じ sf_id を持つ（CSV で入れた行）
    const contactOnly = { loadSettings: vi.fn(async () => settings({ objects: ['Contact'] })) }
    const localAcct2 = vi.fn(async (_s: string, sobject: string) =>
      sobject === 'Account' ? [{ id: 'la1', sf_id: acct(2), custom_fields: {}, name: 'CSV の会社', industry: null, owner_id: null }] : [],
    )

    it('links に結ばれていない取引先（CSV で sf_id を入れただけ）は、参照先に使わない（未解決として数える）', async () => {
      const { repo, finished } = fakeRepo({ ...contactOnly, loadLocalRows: localAcct2 })
      await runDryRun(deps(repo), { runId: RUN, spaceId: SPACE })
      expect(finished[0].counts).toMatchObject({ unresolvedRefs: 1 })
    })

    it('同じ SF 組織の links に結ばれた取引先は、参照先に使う', async () => {
      const { repo, finished } = fakeRepo({ ...contactOnly, loadLocalRows: localAcct2, loadLinkedLocalIds: vi.fn(async () => new Set(['la1'])) })
      await runDryRun(deps(repo), { runId: RUN, spaceId: SPACE })
      expect(finished[0].counts).toMatchObject({ unresolvedRefs: 0 })
    })

    it('SF 側で削除された印のある links の取引先も、本番と同じく参照先に使う（参照の候補は includeDeleted で読む）', async () => {
      const loadLinkedLocalIds = vi.fn(async (_s: string, _o: string, _x: string, opts?: { includeDeleted?: boolean }) =>
        opts?.includeDeleted ? new Set(['la1']) : new Set<string>(),
      )
      const { repo, finished } = fakeRepo({ ...contactOnly, loadLocalRows: localAcct2, loadLinkedLocalIds })
      await runDryRun(deps(repo), { runId: RUN, spaceId: SPACE })
      expect(finished[0].counts).toMatchObject({ unresolvedRefs: 0 })
      expect(loadLinkedLocalIds).toHaveBeenCalledWith(SPACE, SF_ORG, 'Account', { includeDeleted: true })
    })

    it('今回届く取引先は、同じ sf_id の未リンク行があっても参照先に使う（本番はその行に結んで書く）', async () => {
      const { repo, finished } = fakeRepo({
        loadSettings: vi.fn(async () => settings()),
        loadLocalRows: localAcct2,
      })
      await runDryRun(deps(repo), { runId: RUN, spaceId: SPACE })
      expect(finished[0].counts).toMatchObject({ unresolvedRefs: 0 })
    })
  })

  it('links に無い（CSV で入れた）行は csvRewrite に数える', async () => {
    const { repo, finished } = fakeRepo()
    await runDryRun(deps(repo), { runId: RUN, spaceId: SPACE })
    expect(finished[0].counts).toMatchObject({ rewrite: 1, csvRewrite: 1 })
  })

  it('担当者の自動対応を使って差を出す（SF の担当と TaskApp の担当が合えば同じ）', async () => {
    const { repo, finished } = fakeRepo({
      loadLocalRows: vi.fn(async (_s, sobject) =>
        sobject === 'Account' ? [{ id: 'la1', sf_id: acct(1), custom_fields: {}, name: '新名', industry: null, owner_id: 'u1' }] : [],
      ),
    })
    await runDryRun(deps(repo), { runId: RUN, spaceId: SPACE })
    expect(finished[0].counts).toMatchObject({ rewrite: 0, same: 1, ownerUnmapped: 0 })
  })

  it('結果にメール・名前・トークンを入れない', async () => {
    const { repo, finished } = fakeRepo()
    await runDryRun(deps(repo), { runId: RUN, spaceId: SPACE })
    const text = JSON.stringify(finished)
    for (const secret of ['taro@example', 'Taro@example', 'y@example', '新名', '新規', '山田', 'TOKEN-SECRET']) expect(text).not.toContain(secret)
  })

  it('他の人が先に動かしていたら（claim できない）何もしない', async () => {
    const { repo, finished } = fakeRepo({ claimRun: vi.fn(async () => null) })
    await runDryRun(deps(repo), { runId: RUN, spaceId: SPACE })
    expect(finished).toHaveLength(0)
    expect(repo.loadSettings).not.toHaveBeenCalled()
  })

  it('mode が dry でなければ実行しない（21a は予行だけ）', async () => {
    const { repo, finished } = fakeRepo({ claimRun: vi.fn(async () => ({ mode: 'apply' as const, connId: CONN, sfOrgId: SF_ORG })) })
    await runDryRun(deps(repo), { runId: RUN, spaceId: SPACE })
    expect(finished[0]).toMatchObject({ state: 'stopped', stopReason: 'mode_unsupported' })
    expect(repo.loadLocalRows).not.toHaveBeenCalled()
  })

  it.each([
    ['設定が無い', { loadSettings: vi.fn(async () => null) }, 'no_settings'],
    ['向きが取り込みだけでない', { loadSettings: vi.fn(async () => settings({ direction: 'both' })) }, 'direction_unsupported'],
  ])('%s と止まる', async (_n, over, reason) => {
    const { repo, finished } = fakeRepo(over as Partial<DryRunRepo>)
    await runDryRun(deps(repo), { runId: RUN, spaceId: SPACE })
    expect(finished[0]).toMatchObject({ state: 'stopped', stopReason: reason })
  })

  it.each([
    ['not_connected', 'not_connected'],
    ['needs_reauth', 'needs_reauth'],
    ['temporary', 'sf_unavailable'],
    ['config_error', 'config_error'],
  ] as const)('トークンが取れない（%s）→ 止まった理由 %s', async (code, reason) => {
    const { repo, finished } = fakeRepo()
    await runDryRun(deps(repo, okRoutes, (async () => ({ ok: false, code })) as never), { runId: RUN, spaceId: SPACE })
    expect(finished[0]).toMatchObject({ state: 'stopped', stopReason: reason })
    expect(repo.loadLocalRows).not.toHaveBeenCalled()
  })

  it('SF が 401・403・429・時間切れを返したら、理由を付けて止まる', async () => {
    for (const [status, reason] of [[401, 'sf_unauthorized'], [403, 'sf_forbidden'], [429, 'sf_rate_limited'], [503, 'sf_unavailable']] as const) {
      const { repo, finished } = fakeRepo()
      const d = { ...deps(repo), rest: { fetch: (async () => new Response('x', { status })) as typeof fetch } }
      await runDryRun(d, { runId: RUN, spaceId: SPACE })
      expect(finished[0]).toMatchObject({ state: 'stopped', stopReason: reason })
    }
  })

  it('想定外のエラーは failed（internal_error）で終え、例外を投げない。メッセージは記録しない', async () => {
    const { repo, finished } = fakeRepo({ loadLocalRows: vi.fn(async () => { throw new Error('db password=hunter2') }) })
    await expect(runDryRun(deps(repo), { runId: RUN, spaceId: SPACE })).resolves.toBeUndefined()
    expect(finished[0]).toMatchObject({ state: 'failed', stopReason: 'internal_error' })
    expect(JSON.stringify(finished)).not.toContain('hunter2')
  })

  it('途中で心拍を打つ', async () => {
    const { repo } = fakeRepo()
    await runDryRun(deps(repo), { runId: RUN, spaceId: SPACE })
    expect((repo.heartbeat as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThanOrEqual(2)
  })

  it('選んだオブジェクトだけ読む', async () => {
    const { repo } = fakeRepo({ loadSettings: vi.fn(async () => settings({ objects: ['Account'], fieldMap: { Account: ['Name'] } })) })
    const fetchSpy = vi.fn(sfFetch(okRoutes))
    await runDryRun({ ...deps(repo), rest: { fetch: fetchSpy as unknown as typeof fetch } }, { runId: RUN, spaceId: SPACE })
    expect(fetchSpy.mock.calls.some((c) => decodeURIComponent(String(c[0])).includes('FROM Contact'))).toBe(false)
  })
})

describe('保存した項目が解決できないときは止まる（field_missing）', () => {
  it('TaskApp 側にカスタム項目の定義が無い（消された）項目があれば、SF を読まずに止まり、項目名を残す', async () => {
    const { repo, finished } = fakeRepo({
      loadSettings: vi.fn(async () => settings({ fieldMap: { Account: ['Name', 'Gone__c'], Contact: ['LastName'] } })),
    })
    const fetchSpy = vi.fn(sfFetch({ ...okRoutes, 'sobjects/Account/describe': describeBody(['Name', 'Gone__c']) }))
    await runDryRun({ ...deps(repo), rest: { fetch: fetchSpy as unknown as typeof fetch } }, { runId: RUN, spaceId: SPACE })
    expect(finished).toHaveLength(1)
    expect(finished[0]).toMatchObject({ state: 'stopped', stopReason: 'field_missing', counts: { missingFields: { Account: ['Gone__c'] } } })
    expect(finished[0].fingerprint).toBeUndefined()
    expect(fetchSpy.mock.calls.some((c) => decodeURIComponent(String(c[0])).includes('ORDER BY'))).toBe(false)
  })

  it('Salesforce の describe に無い項目（SF 側で消された）も止まる', async () => {
    const { repo, finished } = fakeRepo()
    const routes = { ...okRoutes, 'sobjects/Account/describe': describeBody(['Id', 'Name', 'OwnerId']) }
    await runDryRun(deps(repo, routes), { runId: RUN, spaceId: SPACE })
    expect(finished[0]).toMatchObject({ state: 'stopped', stopReason: 'field_missing', counts: { missingFields: { Account: ['Industry'] } } })
  })

  it('指紋は、解決できた対応（describe の正規名）から作る。綴りの大文字小文字が違っても同じ', async () => {
    const def = { id: DEF_ID, api_name: 'My__c', label: '私', data_type: 'text', picklist_values: null, sort_order: 0 }
    const run = async (name: string) => {
      const { repo, finished } = fakeRepo({
        loadSettings: vi.fn(async () => settings({ objects: ['Account'], fieldMap: { Account: ['Name', name] } })),
        loadCustomDefs: vi.fn(async () => [def as never]),
      })
      const routes = { ...okRoutes, 'sobjects/Account/describe': describeBody(['Id', 'Name', 'My__c']) }
      await runDryRun(deps(repo, routes), { runId: RUN, spaceId: SPACE })
      return finished[0]
    }
    const a = await run('My__c')
    const b = await run('my__c')
    expect(a.state).toBe('done')
    expect(a.fingerprint).toBe(b.fingerprint)
    expect(a.fingerprint).toBe(
      computeFingerprint({
        sfOrgId: SF_ORG,
        direction: 'import',
        objects: ['Account'],
        fieldMap: { Account: ['Name', 'My__c'] },
        resolvedMap: { Account: { columns: ['name'], custom: [{ key: 'My__c', def_id: DEF_ID, type: 'text' }], refs: [], sf_fields: ['My__c', 'Name'] } },
        conflictWinner: 'salesforce',
      }),
    )
  })
})

describe('項目名は describe が返した正規の API 名で揃える（保存時の綴りで JSON キーを引かない）', () => {
  const def = { id: DEF_ID, api_name: 'My__c', label: '私', data_type: 'text', picklist_values: null, sort_order: 0 }
  const routes = {
    ...okRoutes,
    'sobjects/Account/describe': describeBody(['Id', 'Name', 'My__c']),
    'FROM Account WHERE IsDeleted = false ORDER BY': {
      totalSize: 1,
      done: true,
      // SF は JSON のキーを正規の API 名で返す
      records: [{ Id: acct(1), IsDeleted: false, Name: '新名', My__c: '東京' }],
    },
  }
  const setup = () =>
    fakeRepo({
      loadSettings: vi.fn(async () => settings({ objects: ['Account'], fieldMap: { Account: ['Name', 'my__c'] } })),
      loadCustomDefs: vi.fn(async () => [def as never]),
      loadLocalRows: vi.fn(async () => [{ id: 'la1', sf_id: acct(1), name: '新名', custom_fields: { My__c: '大阪' } }]),
    })

  it('保存が小文字 my__c でも、SOQL は正規名 My__c で選び、返った値を空と扱わず差分にする', async () => {
    const { repo, finished } = setup()
    const fetchSpy = vi.fn(sfFetch(routes))
    await runDryRun({ ...deps(repo, routes), rest: { fetch: fetchSpy as unknown as typeof fetch } }, { runId: RUN, spaceId: SPACE })
    const soql = fetchSpy.mock.calls.map((c) => decodeURIComponent(String(c[0]))).find((u) => /FROM Account WHERE IsDeleted = false ORDER BY/.test(u)) ?? ''
    expect(soql).toContain('My__c')
    expect(soql).not.toContain('my__c')
    expect(finished[0].state).toBe('done')
    expect(JSON.stringify(finished[0].counts)).toContain('"rewrite":1')
  })

  it('保存が小文字でも大文字でも、差分の結果と指紋は同じ', async () => {
    const run = async (name: string) => {
      const { repo, finished } = fakeRepo({
        loadSettings: vi.fn(async () => settings({ objects: ['Account'], fieldMap: { Account: ['Name', name] } })),
        loadCustomDefs: vi.fn(async () => [def as never]),
        loadLocalRows: vi.fn(async () => [{ id: 'la1', sf_id: acct(1), name: '新名', custom_fields: { My__c: '大阪' } }]),
      })
      await runDryRun(deps(repo, routes), { runId: RUN, spaceId: SPACE })
      return finished[0]
    }
    const a = await run('My__c')
    const b = await run('my__c')
    expect(b.counts).toEqual(a.counts)
    expect(b.fingerprint).toBe(a.fingerprint)
  })

  it('標準項目も、保存が industry でも describe の Industry で選び、値を取る', async () => {
    const r = {
      ...okRoutes,
      'FROM Account WHERE IsDeleted = false ORDER BY': {
        totalSize: 1,
        done: true,
        records: [{ Id: acct(1), IsDeleted: false, Name: '新名', Industry: 'IT' }],
      },
    }
    const { repo, finished } = fakeRepo({
      loadSettings: vi.fn(async () => settings({ objects: ['Account'], fieldMap: { Account: ['name', 'industry'] } })),
      loadLocalRows: vi.fn(async () => [{ id: 'la1', sf_id: acct(1), name: '新名', industry: '旧', custom_fields: {} }]),
    })
    const fetchSpy = vi.fn(sfFetch(r))
    await runDryRun({ ...deps(repo, r), rest: { fetch: fetchSpy as unknown as typeof fetch } }, { runId: RUN, spaceId: SPACE })
    const soql = fetchSpy.mock.calls.map((c) => decodeURIComponent(String(c[0]))).find((u) => /FROM Account WHERE IsDeleted = false ORDER BY/.test(u)) ?? ''
    expect(soql).toContain('Industry')
    expect(soql).not.toContain('industry')
    expect(finished[0].state).toBe('done')
    expect(JSON.stringify(finished[0].counts)).toContain('"rewrite":1')
  })
})

describe('読む行数の予算（取引先と責任者で 2,000 行を分け合う）', () => {
  const limitsOf = (spy: ReturnType<typeof vi.fn>) =>
    spy.mock.calls
      .map((c) => decodeURIComponent(String(c[0])))
      .filter((u) => /FROM (Account|Contact) WHERE IsDeleted = false ORDER BY/.test(u))
      .map((u) => ({ sobject: /FROM (\w+)/.exec(u)?.[1], limit: Number(/LIMIT (\d+)/.exec(u)?.[1]) }))

  const run = async (counts: { Account: number; Contact: number }) => {
    const { repo } = fakeRepo()
    const routes = {
      ...okRoutes,
      'SELECT COUNT() FROM Account': { totalSize: counts.Account, done: true, records: [] },
      'SELECT COUNT() FROM Contact': { totalSize: counts.Contact, done: true, records: [] },
    }
    const fetchSpy = vi.fn(sfFetch(routes))
    await runDryRun({ ...deps(repo, routes), rest: { fetch: fetchSpy as unknown as typeof fetch } }, { runId: RUN, spaceId: SPACE })
    return limitsOf(fetchSpy)
  }

  it('両方が多いときは 1,000 ずつ', async () => {
    expect(await run({ Account: 5000, Contact: 5000 })).toEqual([
      { sobject: 'Account', limit: 1000 },
      { sobject: 'Contact', limit: 1000 },
    ])
  })

  it('責任者が少なければ、余りは取引先に回る（取引先 2,500・責任者 50 → 1,950 + 50）', async () => {
    expect(await run({ Account: 2500, Contact: 50 })).toEqual([
      { sobject: 'Account', limit: 1950 },
      { sobject: 'Contact', limit: 50 },
    ])
  })

  it('取引先が少なければ、余りは責任者に回る（取引先 30・責任者 9,000 → 30 + 1,970）', async () => {
    expect(await run({ Account: 30, Contact: 9000 })).toEqual([
      { sobject: 'Account', limit: 30 },
      { sobject: 'Contact', limit: 1970 },
    ])
  })

  it('総数が 0 の対象は明細を読まず、全枠をもう一方へ（取引先 0・責任者 2,000 → 0 + 2,000）', async () => {
    expect(await run({ Account: 0, Contact: 2000 })).toEqual([{ sobject: 'Contact', limit: 2000 }])
  })

  it('総数が 0 の対象があっても、結果は done（その対象は 0 件の差分）', async () => {
    const { repo, finished } = fakeRepo({ loadLocalRows: vi.fn(async () => []) })
    const routes = { ...okRoutes, 'SELECT COUNT() FROM Account': { totalSize: 0, done: true, records: [] } }
    await runDryRun(deps(repo, routes), { runId: RUN, spaceId: SPACE })
    expect(finished[0].state).toBe('done')
  })

  it('1 つだけ選ぶと、そのオブジェクトが 2,000 まで（総数が多いとき）', async () => {
    const { repo } = fakeRepo({ loadSettings: vi.fn(async () => settings({ objects: ['Contact'], fieldMap: { Contact: ['LastName'] } })) })
    const routes = { ...okRoutes, 'SELECT COUNT() FROM Contact': { totalSize: 9000, done: true, records: [] } }
    const fetchSpy = vi.fn(sfFetch(routes))
    await runDryRun({ ...deps(repo, routes), rest: { fetch: fetchSpy as unknown as typeof fetch } }, { runId: RUN, spaceId: SPACE })
    expect(limitsOf(fetchSpy)).toEqual([{ sobject: 'Contact', limit: 2000 }])
  })

  it('総数（COUNT）も、読む明細も、削除済みを除く（IsDeleted = false）', async () => {
    const { repo } = fakeRepo()
    const fetchSpy = vi.fn(sfFetch(okRoutes))
    await runDryRun({ ...deps(repo), rest: { fetch: fetchSpy as unknown as typeof fetch } }, { runId: RUN, spaceId: SPACE })
    const urls = fetchSpy.mock.calls.map((c) => decodeURIComponent(String(c[0]))).filter((u) => /FROM (Account|Contact)/.test(u))
    expect(urls.length).toBe(4)
    expect(urls.every((u) => u.includes('WHERE IsDeleted = false'))).toBe(true)
  })
})

describe('接続の固定（切断・再接続が重なっても、旧組織の結果を新組織の指紋で残さない）', () => {
  const NEW_CONN = '44444444-4444-4444-8444-444444444444'

  it('開始時に固定した接続と、いまの接続が違えば、SF を読まずに connection_changed で止まる', async () => {
    const { repo, finished } = fakeRepo({ readConnection: vi.fn(async () => ({ connId: NEW_CONN, sfOrgId: SF_ORG })) })
    const fetchSpy = vi.fn(sfFetch(okRoutes))
    await runDryRun({ ...deps(repo), rest: { fetch: fetchSpy as unknown as typeof fetch } }, { runId: RUN, spaceId: SPACE })
    expect(finished).toEqual([{ state: 'stopped', stopReason: 'connection_changed' }])
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('同じ接続 ID でも組織 ID が違えば止まる', async () => {
    const { repo, finished } = fakeRepo({ readConnection: vi.fn(async () => ({ connId: CONN, sfOrgId: '00D000000000099EAA' })) })
    await runDryRun(deps(repo), { runId: RUN, spaceId: SPACE })
    expect(finished[0]).toMatchObject({ state: 'stopped', stopReason: 'connection_changed' })
  })

  it('SF を読んでいる間に接続が差し替わったら、done にせず止まる（完了の直前にも照合する）', async () => {
    let n = 0
    const readConnection = vi.fn(async () => {
      n++
      // 最後の照合だけ新しい接続（読んでいる間に切断・再接続された）
      return n >= 4 ? { connId: NEW_CONN, sfOrgId: '00D000000000099EAA' } : { connId: CONN, sfOrgId: SF_ORG }
    })
    const { repo, finished } = fakeRepo({ readConnection })
    await runDryRun(deps(repo), { runId: RUN, spaceId: SPACE })
    expect(readConnection.mock.calls.length).toBeGreaterThanOrEqual(4)
    expect(finished).toHaveLength(1)
    expect(finished[0]).toMatchObject({ state: 'stopped', stopReason: 'connection_changed' })
    expect(finished[0].fingerprint).toBeUndefined()
    expect(finished[0].counts).toBeUndefined()
  })

  it('接続が消えていたら（切断された）止まる', async () => {
    const { repo, finished } = fakeRepo({ readConnection: vi.fn(async () => null) })
    await runDryRun(deps(repo), { runId: RUN, spaceId: SPACE })
    expect(finished[0]).toMatchObject({ state: 'stopped', stopReason: 'connection_changed' })
  })

  it('run の行に固定した接続が無ければ（開始時に固定されていない）動かさない', async () => {
    const { repo, finished } = fakeRepo({ claimRun: vi.fn(async () => ({ mode: 'dry' as const, connId: null, sfOrgId: null })) })
    await runDryRun(deps(repo), { runId: RUN, spaceId: SPACE })
    expect(finished[0]).toMatchObject({ state: 'stopped', stopReason: 'connection_changed' })
    expect(repo.loadSettings).not.toHaveBeenCalled()
  })

  it('指紋と記録する組織 ID は、開始時に固定した値を使う', async () => {
    const { repo, finished } = fakeRepo()
    await runDryRun(deps(repo), { runId: RUN, spaceId: SPACE })
    expect(finished[0].sfOrgId).toBe(SF_ORG)
  })
})

describe('心拍・止まった実行の扱い（時間切れで画面から復旧できなくならない）', () => {
  it('SF を呼ぶたびに心拍を打つ（長い読み取りの間も生きている印を残す）', async () => {
    const { repo } = fakeRepo()
    const fetchSpy = vi.fn(sfFetch(okRoutes))
    await runDryRun({ ...deps(repo), rest: { fetch: fetchSpy as unknown as typeof fetch } }, { runId: RUN, spaceId: SPACE })
    const beats = (repo.heartbeat as ReturnType<typeof vi.fn>).mock.calls.length
    expect(beats).toBeGreaterThanOrEqual(fetchSpy.mock.calls.length)
  })

  it('心拍が「もう running でない」と返したら（心拍切れで abandoned にされた）、続きを読まず、結果も書かない', async () => {
    const heartbeat = vi.fn(async () => false)
    const { repo, finished } = fakeRepo({ heartbeat })
    const fetchSpy = vi.fn(sfFetch(okRoutes))
    await runDryRun({ ...deps(repo), rest: { fetch: fetchSpy as unknown as typeof fetch } }, { runId: RUN, spaceId: SPACE })
    expect(finished).toHaveLength(0)
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})

describe('担当者 ID の鍵', () => {
  it('テストの SF ユーザー ID は 18 桁にできる形', () => {
    expect(normalizeSfId('005000000000001', '005')).not.toBeNull()
  })
})

// ---------------------------------------------------------------------------
// supabase を使う repo: 書くのは crm_sf_sync_runs の update だけ
// ---------------------------------------------------------------------------

type Op = { table: string; op: string; args: unknown[] }
function spyDb(selectData: Record<string, unknown[]> = {}) {
  const ops: Op[] = []
  const rpcs: string[] = []
  const makeBuilder = (table: string) => {
    const state = { table }
    const builder: Record<string, unknown> = {}
    const chain = (op: string) => (...args: unknown[]) => {
      ops.push({ table: state.table, op, args })
      return builder
    }
    for (const op of ['select', 'insert', 'update', 'upsert', 'delete', 'eq', 'in', 'order', 'range', 'limit', 'is', 'maybeSingle', 'single']) builder[op] = chain(op)
    builder.then = (resolve: (v: unknown) => void) => resolve({ data: selectData[table] ?? [], error: null, count: 1 })
    return builder
  }
  const db = {
    from: (table: string) => makeBuilder(table),
    rpc: (name: string) => {
      rpcs.push(name)
      return Promise.resolve({ data: null, error: null })
    },
    auth: { admin: { getUserById: vi.fn(async () => ({ data: { user: { email: 'a@example.com' } } })) } },
  }
  return { db, ops, rpcs }
}

describe('supabaseDryRunRepo', () => {
  it('claim・心拍・finish は crm_sf_sync_runs の update だけ。他の表は読むだけで、書かない・rpc も呼ばない', async () => {
    const { db, ops, rpcs } = spyDb({ crm_sf_sync_settings: [{ direction: 'import', objects: ['Account'], field_map: {}, conflict_winner: 'salesforce' }], crm_space_access: [{ user_id: 'u1' }] })
    const repo = supabaseDryRunRepo(db as never)
    await repo.claimRun(RUN)
    await repo.heartbeat(RUN)
    await repo.finish(RUN, { state: 'done', counts: { mode: 'dry' } })
    await repo.loadSettings(SPACE)
    await repo.readConnection(SPACE)
    await repo.loadCustomDefs(SPACE, 'Account')
    await repo.loadLocalRows(SPACE, 'Account', ['name'])
    await repo.loadLinkedLocalIds(SPACE, SF_ORG, 'Account')
    await repo.loadMemberEmails(SPACE)
    const writes = ops.filter((o) => ['insert', 'update', 'upsert', 'delete'].includes(o.op))
    expect(writes.length).toBeGreaterThan(0)
    expect(writes.every((w) => w.table === 'crm_sf_sync_runs' && w.op === 'update')).toBe(true)
    expect(rpcs).toEqual([])
  })

  it('links の読み取りは、いまの組織・削除されていない行だけ（local_id の集合を返す）', async () => {
    const { db, ops } = spyDb({ crm_sf_links: [{ local_id: 'l1' }, { local_id: 'l2' }] })
    const out = await supabaseDryRunRepo(db as never).loadLinkedLocalIds(SPACE, SF_ORG, 'Contact')
    expect([...out].sort()).toEqual(['l1', 'l2'])
    const eqs = ops.filter((o) => o.table === 'crm_sf_links' && o.op === 'eq').map((o) => o.args)
    expect(eqs).toContainEqual(['space_id', SPACE])
    expect(eqs).toContainEqual(['sf_org_id', SF_ORG])
    expect(eqs).toContainEqual(['sobject', 'Contact'])
    expect(eqs).toContainEqual(['sf_deleted', false])
  })

  it('includeDeleted を付けると、削除の印のある links も読む（sf_deleted で絞らない）', async () => {
    const { db, ops } = spyDb({ crm_sf_links: [{ local_id: 'l1' }] })
    const out = await supabaseDryRunRepo(db as never).loadLinkedLocalIds(SPACE, SF_ORG, 'Account', { includeDeleted: true })
    expect([...out]).toEqual(['l1'])
    const eqs = ops.filter((o) => o.table === 'crm_sf_links' && o.op === 'eq').map((o) => o.args)
    expect(eqs).toContainEqual(['sobject', 'Account'])
    expect(eqs.some((a) => a[0] === 'sf_deleted')).toBe(false)
  })

  it('完了のとき resolved_map と logic_version も run の update に入れる', async () => {
    const { db, ops } = spyDb()
    await supabaseDryRunRepo(db as never).finish(RUN, { state: 'done', resolvedMap: { Account: {} }, logicVersion: 2 })
    const upd = ops.find((o) => o.table === 'crm_sf_sync_runs' && o.op === 'update')?.args[0] as Record<string, unknown>
    expect(upd.resolved_map).toEqual({ Account: {} })
    expect(upd.logic_version).toBe(2)
  })

  it('カスタム項目の定義は id も読む（承認する対応表に入れる）', async () => {
    const { db, ops } = spyDb()
    await supabaseDryRunRepo(db as never).loadCustomDefs(SPACE, 'Account')
    const sel = ops.find((o) => o.table === 'crm_custom_field_defs' && o.op === 'select')?.args[0] as string
    expect(sel.split(',').map((x) => x.trim())).toContain('id')
  })

  it('完了・失敗の更新は、この run の running の行だけに効く（遅れて戻った処理が abandoned を上書きしない）', async () => {
    const { db, ops } = spyDb()
    const repo = supabaseDryRunRepo(db as never)
    await repo.finish(RUN, { state: 'done', counts: { mode: 'dry' } })
    const eqs = ops.filter((o) => o.table === 'crm_sf_sync_runs' && o.op === 'eq').map((o) => o.args)
    expect(eqs).toContainEqual(['id', RUN])
    expect(eqs).toContainEqual(['state', 'running'])
  })

  it('心拍は running の行だけを更新し、行が無ければ false（もう running でない）を返す', async () => {
    const live = spyDb({ crm_sf_sync_runs: [{ id: RUN }] })
    expect(await supabaseDryRunRepo(live.db as never).heartbeat(RUN)).toBe(true)
    expect(live.ops.filter((o) => o.op === 'eq').map((o) => o.args)).toContainEqual(['state', 'running'])
    const gone = spyDb({ crm_sf_sync_runs: [] })
    expect(await supabaseDryRunRepo(gone.db as never).heartbeat(RUN)).toBe(false)
  })
})
