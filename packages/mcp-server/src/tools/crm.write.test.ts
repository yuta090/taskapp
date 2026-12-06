import { describe, it, expect, beforeEach, vi } from 'vitest'

/**
 * crm_upsert / crm_convert_lead / crm_delete — 営業データを 1 件ずつ書く。
 * 認可は checkAuth → assertCrmAccess(write) → 書き込みの回数の確認、の順。表は service role で書くので RLS が効かない。
 * 行は必ず space_id で絞り、作るときは created_by（持ち主）を自分で入れる。
 */

const SPACE = '00000000-0000-0000-0000-000000000010'
const ORG = '00000000-0000-0000-0000-0000000000c1'
const KEY = '00000000-0000-0000-0000-0000000000a1'
const USER = '00000000-0000-0000-0000-0000000000b1'
const OWNER = '00000000-0000-0000-0000-0000000000b2'
const ACCOUNT = '0b7a2c1e-5d34-4a52-9f0e-3c6a1d8e4b21'
const OPP = '0b7a2c1e-5d34-4a52-9f0e-3c6a1d8e4b22'
const CONTACT = '0b7a2c1e-5d34-4a52-9f0e-3c6a1d8e4b23'
const LEAD = '0b7a2c1e-5d34-4a52-9f0e-3c6a1d8e4b24'
const SF18 = '001A000000AbCdEAAA'

type Op = { method: string; args: unknown[] }
type Result = { data: unknown; error: unknown }
interface Call {
  table: string
  ops: Op[]
}
let calls: Call[] = []
let order: string[] = []
let handler: (c: Call) => Result = () => ({ data: null, error: null })
const rpc = vi.fn()

function makeChain(call: Call) {
  const proxy: unknown = new Proxy(
    {},
    {
      get(_t, prop: string) {
        if (prop === 'then') return (resolve: (v: unknown) => void) => resolve(handler(call))
        return (...args: unknown[]) => {
          call.ops.push({ method: prop, args })
          return proxy
        }
      },
    }
  )
  return proxy
}

vi.mock('../supabase/client.js', () => ({
  getSupabaseClient: () => ({
    from: (table: string) => {
      const call: Call = { table, ops: [] }
      calls.push(call)
      order.push(`from:${table}`)
      return makeChain(call)
    },
    rpc: (...a: unknown[]) => rpc(...a),
  }),
}))

const ctx = { keyId: KEY, userId: USER, orgId: ORG, scope: 'user', spaceId: null, allowedSpaceIds: null, allowedActions: ['read', 'write', 'delete'], channel: 'cli' }
const checkAuthSpy = vi.fn()
vi.mock('../auth/helpers.js', () => ({
  checkAuth: (...a: unknown[]) => {
    order.push('checkAuth')
    return checkAuthSpy(...a)
  },
}))
const assertSpy = vi.fn()
vi.mock('../auth/crmAccess.js', () => ({
  assertCrmAccess: (...a: unknown[]) => {
    order.push('assertCrmAccess')
    return assertSpy(...a)
  },
}))
const quotaSpy = vi.fn()
vi.mock('../auth/crmWriteQuota.js', () => ({
  consumeCrmWriteQuota: (...a: unknown[]) => {
    order.push('quota')
    return quotaSpy(...a)
  },
}))
const dryRunSpy = vi.fn()
const confirmSpy = vi.fn()
vi.mock('../auth/crmDelete.js', () => ({
  dryRunCrmDelete: (...a: unknown[]) => {
    order.push('dryRunDelete')
    return dryRunSpy(...a)
  },
  confirmCrmDelete: (...a: unknown[]) => {
    order.push('confirmDelete')
    return confirmSpy(...a)
  },
}))

const { crmUpsert, crmConvertLead, crmDelete } = await import('./crm.js')

const opsOf = (c: Call, m: string) => c.ops.filter((o) => o.method === m).map((o) => o.args)
const tablesOf = () => calls.map((c) => c.table)
const callsTo = (table: string) => calls.filter((c) => c.table === table)
const has = (c: Call, method: string, ...args: unknown[]) =>
  c.ops.some((o) => o.method === method && o.args.length === args.length && o.args.every((a, i) => a === args[i]))
const isWrite = (c: Call) => c.ops.some((o) => o.method === 'insert' || o.method === 'update')

/** 表ごとの答えを決める。書き込みの答えは write、読みの答えは read（表ごと） */
function script(opts: { reads?: Record<string, unknown>; write?: Result; spaces?: unknown }) {
  handler = (c) => {
    if (isWrite(c)) return opts.write ?? { data: { id: ACCOUNT, name: 'x' }, error: null }
    if (c.table === 'spaces') return { data: opts.spaces === undefined ? { org_id: ORG } : opts.spaces, error: null }
    const read = opts.reads?.[c.table]
    return { data: read === undefined ? null : read, error: null }
  }
}

const failure = async (p: Promise<unknown>) => (await p.catch((e: unknown) => e)) as Error & { status?: number }

beforeEach(() => {
  calls = []
  order = []
  handler = () => ({ data: null, error: null })
  rpc.mockReset()
  checkAuthSpy.mockReset().mockResolvedValue({ ctx, role: 'admin' })
  assertSpy.mockReset().mockResolvedValue(undefined)
  quotaSpy.mockReset().mockResolvedValue(undefined)
  dryRunSpy.mockReset()
  confirmSpy.mockReset()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('crm_upsert: 認可と回数', () => {
  it('checkAuth(write) → assertCrmAccess(write) → 回数 → 表、の順', async () => {
    script({})
    await crmUpsert({ spaceId: SPACE, object: 'Account', record: { Name: 'x' } })
    expect(checkAuthSpy).toHaveBeenCalledWith(SPACE, 'write', 'crm_upsert', 'crm')
    expect(assertSpy).toHaveBeenCalledWith(ctx, SPACE, 'write')
    expect(quotaSpy).toHaveBeenCalledWith(ctx)
    expect(order.slice(0, 4)).toEqual(['checkAuth', 'assertCrmAccess', 'quota', 'from:spaces'])
  })

  it('見るだけの鍵（assertCrmAccess が 403）は、回数も数えず表も触らない', async () => {
    assertSpy.mockRejectedValue(Object.assign(new Error('見るだけ'), { name: 'ToolUserError', status: 403 }))
    const err = await failure(crmUpsert({ spaceId: SPACE, object: 'Account', record: { Name: 'x' } }))
    expect(err.status).toBe(403)
    expect(quotaSpy).not.toHaveBeenCalled()
    expect(calls).toEqual([])
  })

  it('checkAuth が断ったら何もしない', async () => {
    checkAuthSpy.mockRejectedValue(new Error('権限エラー: 書き込みできません'))
    await expect(crmUpsert({ spaceId: SPACE, object: 'Account', record: { Name: 'x' } })).rejects.toThrow('権限エラー')
    expect(assertSpy).not.toHaveBeenCalled()
    expect(calls).toEqual([])
  })

  it('回数の上限で断られたら、表を触らない', async () => {
    quotaSpy.mockRejectedValue(Object.assign(new Error('1 分に 60 回'), { name: 'ToolUserError', status: 429 }))
    const err = await failure(crmUpsert({ spaceId: SPACE, object: 'Account', record: { Name: 'x' } }))
    expect(err.status).toBe(429)
    expect(calls).toEqual([])
  })

  it('入力の誤り（読み取り専用の項目など）は 400。表は触らない', async () => {
    const err = await failure(crmUpsert({ spaceId: SPACE, object: 'Account', record: { Name: 'x', CreatedDate: '2026-10-01' } }))
    expect(err.status).toBe(400)
    expect(calls).toEqual([])
  })
})

describe('crm_upsert: 作る', () => {
  it('Id が無ければ作る。space_id・org_id・created_by を必ず入れる', async () => {
    script({ write: { data: { id: ACCOUNT, name: '株式会社テスト', phone: '03-0000-0000', custom_fields: {}, sf_id: null }, error: null } })
    const r = await crmUpsert({ spaceId: SPACE, object: 'Account', record: { Name: '株式会社テスト', Phone: '03-0000-0000' } })

    const write = callsTo('crm_accounts')[0]
    expect(opsOf(write, 'insert')[0][0]).toEqual({
      space_id: SPACE,
      org_id: ORG,
      created_by: USER,
      name: '株式会社テスト',
      phone: '03-0000-0000',
    })
    expect(r).toMatchObject({ success: true, operation: 'created', Id: ACCOUNT })
    expect(r.record).toMatchObject({ attributes: { type: 'Account' }, Id: ACCOUNT, Name: '株式会社テスト' })
  })

  it('作るときの null は捨てる（空にする相手がいない）', async () => {
    script({})
    await crmUpsert({ spaceId: SPACE, object: 'Account', record: { Name: 'x', Phone: null, Region__c: null } })
    const payload = opsOf(callsTo('crm_accounts')[0], 'insert')[0][0] as Record<string, unknown>
    expect(payload).not.toHaveProperty('phone')
    expect(payload).not.toHaveProperty('custom_fields')
  })

  it('Task は sobject=Task で作る', async () => {
    script({})
    await crmUpsert({ spaceId: SPACE, object: 'Task', record: { Subject: '電話する' } })
    const payload = opsOf(callsTo('crm_activities')[0], 'insert')[0][0] as Record<string, unknown>
    expect(payload).toMatchObject({ sobject: 'Task', subject: '電話する', space_id: SPACE, created_by: USER })
  })

  it('独自の項目（__c）は custom_fields に入る', async () => {
    script({})
    await crmUpsert({ spaceId: SPACE, object: 'Account', record: { Name: 'x', Region__c: '関東' } })
    const payload = opsOf(callsTo('crm_accounts')[0], 'insert')[0][0] as Record<string, unknown>
    expect(payload.custom_fields).toEqual({ Region__c: '関東' })
  })

  it('Id が SF の Id で、同じ space に無ければ、その Id を sf_id にして作る', async () => {
    script({ reads: { crm_accounts: null } })
    const r = await crmUpsert({ spaceId: SPACE, object: 'Account', record: { Id: SF18, Name: 'x' } })
    const lookup = callsTo('crm_accounts')[0]
    expect(has(lookup, 'eq', 'space_id', SPACE)).toBe(true)
    expect(has(lookup, 'eq', 'sf_id', SF18)).toBe(true)
    const write = callsTo('crm_accounts')[1]
    expect((opsOf(write, 'insert')[0][0] as Record<string, unknown>).sf_id).toBe(SF18)
    expect(r.operation).toBe('created')
  })

  it('space が見つからなければ 404', async () => {
    script({ spaces: null })
    const err = await failure(crmUpsert({ spaceId: SPACE, object: 'Account', record: { Name: 'x' } }))
    expect(err.status).toBe(404)
    expect(calls.some(isWrite)).toBe(false)
  })
})

describe('crm_upsert: 更新', () => {
  it('uuid の Id は更新。探すのも書くのも space_id で絞る', async () => {
    script({ reads: { crm_accounts: { id: ACCOUNT, custom_fields: {} } } })
    const r = await crmUpsert({ spaceId: SPACE, object: 'Account', record: { Id: ACCOUNT, Phone: '03-1111-1111', AnnualRevenue: null } })
    const [lookup, write] = callsTo('crm_accounts')
    expect(has(lookup, 'eq', 'space_id', SPACE)).toBe(true)
    expect(has(lookup, 'eq', 'id', ACCOUNT)).toBe(true)
    expect(opsOf(write, 'update')[0][0]).toEqual({ phone: '03-1111-1111', annual_revenue: null })
    expect(has(write, 'eq', 'id', ACCOUNT)).toBe(true)
    expect(has(write, 'eq', 'space_id', SPACE)).toBe(true)
    expect(r.operation).toBe('updated')
  })

  it('uuid の Id が同じ space に無ければ 404（作らない）', async () => {
    script({ reads: { crm_accounts: null } })
    const err = await failure(crmUpsert({ spaceId: SPACE, object: 'Account', record: { Id: ACCOUNT, Name: 'x' } }))
    expect(err.status).toBe(404)
    expect(calls.some(isWrite)).toBe(false)
  })

  it('SF の Id が同じ space にあれば、その行を更新する', async () => {
    script({ reads: { crm_accounts: { id: ACCOUNT, custom_fields: {} } } })
    const r = await crmUpsert({ spaceId: SPACE, object: 'Account', record: { Id: SF18, Name: '新しい名前' } })
    const write = callsTo('crm_accounts')[1]
    expect(opsOf(write, 'update')[0][0]).toEqual({ name: '新しい名前' })
    expect(has(write, 'eq', 'id', ACCOUNT)).toBe(true)
    expect(r.operation).toBe('updated')
  })

  it('Task の更新は sobject=Task でも絞る（行事は触らない）', async () => {
    script({ reads: { crm_activities: { id: ACCOUNT, custom_fields: {} } } })
    await crmUpsert({ spaceId: SPACE, object: 'Task', record: { Id: ACCOUNT, Status: '完了' } })
    const [lookup, write] = callsTo('crm_activities')
    expect(has(lookup, 'eq', 'sobject', 'Task')).toBe(true)
    expect(has(write, 'eq', 'sobject', 'Task')).toBe(true)
  })

  it('取引開始済みのリードは 409 で断る', async () => {
    script({ reads: { crm_leads: { id: LEAD, custom_fields: {}, is_converted: true } } })
    const err = await failure(crmUpsert({ spaceId: SPACE, object: 'Lead', record: { Id: LEAD, Company: 'x' } }))
    expect(err.status).toBe(409)
    expect(err.message).toContain('取引開始')
    expect(calls.some(isWrite)).toBe(false)
  })

  it('未変換のリードの更新は is_converted=false でも絞る', async () => {
    script({ reads: { crm_leads: { id: LEAD, custom_fields: {}, is_converted: false } } })
    await crmUpsert({ spaceId: SPACE, object: 'Lead', record: { Id: LEAD, Company: 'x' } })
    expect(has(callsTo('crm_leads')[1], 'eq', 'is_converted', false)).toBe(true)
  })

  it('独自の項目は、今の値に重ねる（null はその項目を消す）', async () => {
    script({ reads: { crm_accounts: { id: ACCOUNT, custom_fields: { A__c: 1, B__c: 2 } } } })
    await crmUpsert({ spaceId: SPACE, object: 'Account', record: { Id: ACCOUNT, B__c: null, C__c: 3 } })
    const update = opsOf(callsTo('crm_accounts')[1], 'update')[0][0] as Record<string, unknown>
    expect(update.custom_fields).toEqual({ A__c: 1, C__c: 3 })
  })

  it('変える項目が無ければ 400', async () => {
    script({ reads: { crm_accounts: { id: ACCOUNT, custom_fields: {} } } })
    const err = await failure(crmUpsert({ spaceId: SPACE, object: 'Account', record: { Id: ACCOUNT } }))
    expect(err.status).toBe(400)
    expect(calls.some(isWrite)).toBe(false)
  })

  it('書いた行が戻らなければ（直前に消えた・変換された）404', async () => {
    script({ reads: { crm_accounts: { id: ACCOUNT, custom_fields: {} } }, write: { data: null, error: null } })
    const err = await failure(crmUpsert({ spaceId: SPACE, object: 'Account', record: { Id: ACCOUNT, Name: 'x' } }))
    expect(err.status).toBe(404)
  })
})

describe('crm_upsert: 参照は同じ space の行だけ', () => {
  it('AccountId（uuid）は同じ space の取引先を探し、見つけた id を列に入れる', async () => {
    script({ reads: { crm_accounts: { id: ACCOUNT } } })
    await crmUpsert({ spaceId: SPACE, object: 'Contact', record: { LastName: '山田', AccountId: ACCOUNT } })
    const [lookup] = callsTo('crm_accounts')
    expect(has(lookup, 'eq', 'space_id', SPACE)).toBe(true)
    expect(has(lookup, 'eq', 'id', ACCOUNT)).toBe(true)
    const payload = opsOf(callsTo('crm_contacts')[0], 'insert')[0][0] as Record<string, unknown>
    expect(payload).toMatchObject({ last_name: '山田', account_id: ACCOUNT })
  })

  it('AccountId が SF の Id なら sf_id で探す', async () => {
    script({ reads: { crm_accounts: { id: ACCOUNT } } })
    await crmUpsert({ spaceId: SPACE, object: 'Opportunity', record: { Name: '商談', AccountId: SF18 } })
    expect(has(callsTo('crm_accounts')[0], 'eq', 'sf_id', SF18)).toBe(true)
    expect((opsOf(callsTo('crm_opportunities')[0], 'insert')[0][0] as Record<string, unknown>).account_id).toBe(ACCOUNT)
  })

  it('同じ space に無い参照は 400（書かない）', async () => {
    script({ reads: { crm_accounts: null } })
    const err = await failure(crmUpsert({ spaceId: SPACE, object: 'Contact', record: { LastName: '山田', AccountId: ACCOUNT } }))
    expect(err.status).toBe(400)
    expect(err.message).toContain('AccountId')
    expect(calls.some(isWrite)).toBe(false)
  })

  it('参照を null にすると外す（更新）', async () => {
    script({ reads: { crm_contacts: { id: CONTACT, custom_fields: {} } } })
    await crmUpsert({ spaceId: SPACE, object: 'Contact', record: { Id: CONTACT, AccountId: null } })
    expect(opsOf(callsTo('crm_contacts')[1], 'update')[0][0]).toEqual({ account_id: null })
    expect(callsTo('crm_accounts')).toEqual([])
  })

  it('親取引先に自分自身は指せない', async () => {
    script({ reads: { crm_accounts: { id: ACCOUNT, custom_fields: {} } } })
    const err = await failure(crmUpsert({ spaceId: SPACE, object: 'Account', record: { Id: ACCOUNT, ParentId: ACCOUNT } }))
    expect(err.status).toBe(400)
    expect(err.message).toContain('ParentId')
  })

  it('OwnerId は、その space の営業データを使える人だけ', async () => {
    script({ reads: { crm_space_access: { user_id: OWNER } } })
    await crmUpsert({ spaceId: SPACE, object: 'Account', record: { Name: 'x', OwnerId: OWNER } })
    const access = callsTo('crm_space_access')[0]
    expect(has(access, 'eq', 'space_id', SPACE)).toBe(true)
    expect(has(access, 'eq', 'user_id', OWNER)).toBe(true)
    expect((opsOf(callsTo('crm_accounts')[0], 'insert')[0][0] as Record<string, unknown>).owner_id).toBe(OWNER)
  })

  it('チェックの無い人を OwnerId にすると 400', async () => {
    script({ reads: { crm_space_access: null } })
    const err = await failure(crmUpsert({ spaceId: SPACE, object: 'Account', record: { Name: 'x', OwnerId: OWNER } }))
    expect(err.status).toBe(400)
    expect(err.message).toContain('OwnerId')
    expect(calls.some(isWrite)).toBe(false)
  })

  it('Task の WhatId（uuid）は商談 → 取引先の順に探し、列は 2 つとも明示する', async () => {
    script({ reads: { crm_opportunities: null, crm_accounts: { id: ACCOUNT } } })
    await crmUpsert({ spaceId: SPACE, object: 'Task', record: { Subject: 't', WhatId: ACCOUNT } })
    expect(tablesOf().indexOf('crm_opportunities')).toBeLessThan(tablesOf().indexOf('crm_accounts'))
    const payload = opsOf(callsTo('crm_activities')[0], 'insert')[0][0] as Record<string, unknown>
    expect(payload).toMatchObject({ what_opportunity_id: null, what_account_id: ACCOUNT })
  })

  it('Task の WhatId が 006 で始まる SF の Id なら商談の sf_id', async () => {
    script({ reads: { crm_opportunities: { id: OPP } } })
    await crmUpsert({ spaceId: SPACE, object: 'Task', record: { Subject: 't', WhatId: '006A000000AbCdEAAA' } })
    expect(callsTo('crm_accounts')).toEqual([])
    expect(has(callsTo('crm_opportunities')[0], 'eq', 'sf_id', '006A000000AbCdEAAA')).toBe(true)
    expect(opsOf(callsTo('crm_activities')[0], 'insert')[0][0]).toMatchObject({ what_opportunity_id: OPP, what_account_id: null })
  })

  it('Task の WhoId が 00Q で始まる SF の Id ならリードの sf_id', async () => {
    script({ reads: { crm_leads: { id: LEAD } } })
    await crmUpsert({ spaceId: SPACE, object: 'Task', record: { Subject: 't', WhoId: '00QA000000AbCdEAAA' } })
    expect(callsTo('crm_contacts')).toEqual([])
    expect(opsOf(callsTo('crm_activities')[0], 'insert')[0][0]).toMatchObject({ who_lead_id: LEAD, who_contact_id: null })
  })

  it('Task の WhoId（uuid）は責任者 → リードの順に探す', async () => {
    script({ reads: { crm_contacts: null, crm_leads: { id: LEAD } } })
    await crmUpsert({ spaceId: SPACE, object: 'Task', record: { Subject: 't', WhoId: CONTACT } })
    expect(tablesOf().indexOf('crm_contacts')).toBeLessThan(tablesOf().indexOf('crm_leads'))
    expect(opsOf(callsTo('crm_activities')[0], 'insert')[0][0]).toMatchObject({ who_lead_id: LEAD, who_contact_id: null })
  })

  it('Task の WhatId を null にすると、両方の列を空にする', async () => {
    script({ reads: { crm_activities: { id: ACCOUNT, custom_fields: {} } } })
    await crmUpsert({ spaceId: SPACE, object: 'Task', record: { Id: ACCOUNT, WhatId: null } })
    expect(opsOf(callsTo('crm_activities')[1], 'update')[0][0]).toEqual({ what_opportunity_id: null, what_account_id: null })
  })
})

describe('crm_upsert: DB の断りは日本語にする', () => {
  const run = (code: string) => {
    script({ write: { data: null, error: { code, message: 'internal detail crm_accounts_pkey' } } })
    return failure(crmUpsert({ spaceId: SPACE, object: 'Account', record: { Name: 'x' } }))
  }

  it('23502（必須が空）は 400', async () => {
    const err = await run('23502')
    expect(err).toMatchObject({ name: 'ToolUserError', status: 400 })
    expect(err.message).toContain('必須')
  })

  it('23503（フェーズ・状況などの値が無い）は 400', async () => {
    const err = await run('23503')
    expect(err).toMatchObject({ name: 'ToolUserError', status: 400 })
  })

  it('23505（SF の Id が重なる）は 409', async () => {
    const err = await run('23505')
    expect(err).toMatchObject({ name: 'ToolUserError', status: 409 })
    expect(err.message).toContain('SfId__c')
  })

  it('23514・22P02・22003 などの値の誤りは 400', async () => {
    for (const code of ['23514', '22P02', '22003', '22007', '22008']) {
      expect(await run(code)).toMatchObject({ name: 'ToolUserError', status: 400 })
    }
  })

  it('リードを取引開始済みの状況へ手で変える（22023）は 400', async () => {
    const err = await run('22023')
    expect(err).toMatchObject({ name: 'ToolUserError', status: 400 })
    expect(err.message).toContain('crm_convert_lead')
  })

  it('どれにも当たらない失敗は、中身を隠した一般のエラー', async () => {
    const err = await run('XX000')
    expect(err.name).not.toBe('ToolUserError')
    expect(err.message).not.toContain('internal detail')
  })

  it('どの断りも、DB の生の文言を含まない', async () => {
    for (const code of ['23502', '23503', '23505', '23514', '22023']) {
      expect((await run(code)).message).not.toContain('crm_accounts_pkey')
    }
  })
})

describe('crm_convert_lead', () => {
  const converted = { account_id: ACCOUNT, contact_id: CONTACT, opportunity_id: OPP, account_created: true }

  it('checkAuth(write) → assertCrmAccess(write) → 回数 → リードの確認 → 変換、の順', async () => {
    script({ reads: { crm_leads: { id: LEAD } } })
    rpc.mockResolvedValue({ data: converted, error: null })
    const r = await crmConvertLead({ spaceId: SPACE, leadId: LEAD })
    expect(checkAuthSpy).toHaveBeenCalledWith(SPACE, 'write', 'crm_convert_lead', 'crm')
    expect(assertSpy).toHaveBeenCalledWith(ctx, SPACE, 'write')
    expect(order).toEqual(['checkAuth', 'assertCrmAccess', 'quota', 'from:crm_leads'])
    expect(r).toEqual({ success: true, leadId: LEAD, accountId: ACCOUNT, contactId: CONTACT, opportunityId: OPP, accountCreated: true })
  })

  it('リードが同じ space に無ければ 404。変換は呼ばない（別の space のリードを動かさない）', async () => {
    script({ reads: { crm_leads: null } })
    const err = await failure(crmConvertLead({ spaceId: SPACE, leadId: LEAD }))
    expect(err.status).toBe(404)
    expect(rpc).not.toHaveBeenCalled()
    expect(has(callsTo('crm_leads')[0], 'eq', 'space_id', SPACE)).toBe(true)
  })

  it('持ち主を p_actor にして、決まった引数で DB の変換を呼ぶ', async () => {
    script({ reads: { crm_leads: { id: LEAD } } })
    rpc.mockResolvedValue({ data: { ...converted, opportunity_id: null }, error: null })
    await crmConvertLead({ spaceId: SPACE, leadId: LEAD, accountId: ACCOUNT, createOpportunity: false, opportunityName: '商談', ownerId: OWNER })
    expect(rpc).toHaveBeenCalledWith('rpc_crm_lead_convert_as', {
      p_actor: USER,
      p_lead: LEAD,
      p_account_id: ACCOUNT,
      p_account_name: null,
      p_create_opportunity: false,
      p_opportunity_name: '商談',
      p_owner_id: OWNER,
    })
  })

  it('省略した引数は null・商談は既定で作る', async () => {
    script({ reads: { crm_leads: { id: LEAD } } })
    rpc.mockResolvedValue({ data: converted, error: null })
    await crmConvertLead({ spaceId: SPACE, leadId: LEAD, accountName: '新規の取引先' })
    expect(rpc).toHaveBeenCalledWith('rpc_crm_lead_convert_as', {
      p_actor: USER,
      p_lead: LEAD,
      p_account_id: null,
      p_account_name: '新規の取引先',
      p_create_opportunity: true,
      p_opportunity_name: null,
      p_owner_id: null,
    })
  })

  it('見るだけの鍵は回数も数えず、変換も呼ばない', async () => {
    assertSpy.mockRejectedValue(Object.assign(new Error('見るだけ'), { name: 'ToolUserError', status: 403 }))
    expect((await failure(crmConvertLead({ spaceId: SPACE, leadId: LEAD }))).status).toBe(403)
    expect(quotaSpy).not.toHaveBeenCalled()
    expect(rpc).not.toHaveBeenCalled()
  })

  it.each([
    ['42501', 403, '権限'],
    ['22023', 409, '取引開始済み'],
    ['23503', 400, '取引先'],
    ['P0002', 404, 'リード'],
  ])('DB の %s は %i の日本語にする', async (code, status, word) => {
    script({ reads: { crm_leads: { id: LEAD } } })
    rpc.mockResolvedValue({ data: null, error: { code, message: 'raw internal text' } })
    const err = await failure(crmConvertLead({ spaceId: SPACE, leadId: LEAD }))
    expect(err).toMatchObject({ name: 'ToolUserError', status })
    expect(err.message).toContain(word)
    expect(err.message).not.toContain('raw internal')
  })

  it('それ以外の失敗は中身を隠した一般のエラー', async () => {
    script({ reads: { crm_leads: { id: LEAD } } })
    rpc.mockResolvedValue({ data: null, error: { code: 'XX000', message: 'raw internal text' } })
    const err = await failure(crmConvertLead({ spaceId: SPACE, leadId: LEAD }))
    expect(err.name).not.toBe('ToolUserError')
    expect(err.message).not.toContain('raw internal')
  })

  it('leadId・accountId・ownerId は 1 件ずつの uuid（配列は受けない）', async () => {
    const { crmConvertLeadSchema } = await import('./crm.js')
    expect(crmConvertLeadSchema.safeParse({ spaceId: SPACE, leadId: [LEAD] }).success).toBe(false)
    expect(crmConvertLeadSchema.safeParse({ spaceId: SPACE, leadId: 'x' }).success).toBe(false)
    expect(crmConvertLeadSchema.safeParse({ spaceId: SPACE, leadId: LEAD }).success).toBe(true)
  })
})

describe('crm_delete', () => {
  it('下見（既定）: checkAuth(delete) → assertCrmAccess(write) → 下見。回数は数えない', async () => {
    dryRunSpy.mockResolvedValue({ object: 'Account', id: ACCOUNT, label: '株式会社テスト', confirmToken: 'tok', expiresInSeconds: 300 })
    const r = await crmDelete({ spaceId: SPACE, object: 'Account', id: ACCOUNT, dryRun: true })
    expect(checkAuthSpy).toHaveBeenCalledWith(SPACE, 'delete', 'crm_delete', 'crm', ACCOUNT)
    expect(assertSpy).toHaveBeenCalledWith(ctx, SPACE, 'write')
    expect(dryRunSpy).toHaveBeenCalledWith({ ctx, spaceId: SPACE, object: 'Account', id: ACCOUNT })
    expect(quotaSpy).not.toHaveBeenCalled()
    expect(order).toEqual(['checkAuth', 'assertCrmAccess', 'dryRunDelete'])
    expect(r).toMatchObject({ success: true, dryRun: true, confirmToken: 'tok', label: '株式会社テスト' })
    expect(r.message).toContain('確定')
  })

  it('確定: トークンが要る。回数を数えてから消す', async () => {
    confirmSpy.mockResolvedValue({ deletedCount: 1, object: 'Account', id: ACCOUNT })
    const r = await crmDelete({ spaceId: SPACE, object: 'Account', id: ACCOUNT, dryRun: false, confirmToken: 'tok' })
    expect(order).toEqual(['checkAuth', 'assertCrmAccess', 'quota', 'confirmDelete'])
    expect(confirmSpy).toHaveBeenCalledWith({ ctx, confirmToken: 'tok', id: ACCOUNT })
    expect(r).toMatchObject({ success: true, dryRun: false, object: 'Account', id: ACCOUNT, deletedCount: 1 })
  })

  it('確定なのにトークンが無ければ 400（何も呼ばない）', async () => {
    const err = await failure(crmDelete({ spaceId: SPACE, object: 'Account', id: ACCOUNT, dryRun: false }))
    expect(err.status).toBe(400)
    expect(err.message).toContain('dryRun')
    expect(confirmSpy).not.toHaveBeenCalled()
    expect(quotaSpy).not.toHaveBeenCalled()
  })

  it('知らない種類は 400', async () => {
    const err = await failure(crmDelete({ spaceId: SPACE, object: 'Event', id: ACCOUNT, dryRun: true }))
    expect(err.status).toBe(400)
    expect(dryRunSpy).not.toHaveBeenCalled()
  })

  it('見るだけの鍵は、下見も確定もできない', async () => {
    assertSpy.mockRejectedValue(Object.assign(new Error('見るだけ'), { name: 'ToolUserError', status: 403 }))
    expect((await failure(crmDelete({ spaceId: SPACE, object: 'Account', id: ACCOUNT, dryRun: true }))).status).toBe(403)
    expect(dryRunSpy).not.toHaveBeenCalled()
  })

  it('回数の上限に達していたら、確定は消さない', async () => {
    quotaSpy.mockRejectedValue(Object.assign(new Error('1 分に 60 回'), { name: 'ToolUserError', status: 429 }))
    expect((await failure(crmDelete({ spaceId: SPACE, object: 'Account', id: ACCOUNT, dryRun: false, confirmToken: 'tok' }))).status).toBe(429)
    expect(confirmSpy).not.toHaveBeenCalled()
  })

  it('id は 1 件の uuid だけ（配列・uuid でない文字は受けない）', async () => {
    const { crmDeleteSchema } = await import('./crm.js')
    expect(crmDeleteSchema.safeParse({ spaceId: SPACE, object: 'Account', id: [ACCOUNT] }).success).toBe(false)
    expect(crmDeleteSchema.safeParse({ spaceId: SPACE, object: 'Account', id: 'x' }).success).toBe(false)
    expect(crmDeleteSchema.safeParse({ spaceId: SPACE, object: 'Account', id: ACCOUNT }).data?.dryRun).toBe(true)
  })
})
