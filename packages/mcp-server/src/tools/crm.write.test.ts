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
const SF15 = '001A000000AbCdE'
/** SF の Id は先頭 15 文字で探す（15 文字のものも 18 文字のものも同じ行に当たる） */
const sfOr = (id: string) => `sf_id.eq.${id.slice(0, 15)},sf_id.like.${id.slice(0, 15)}___`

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
  // 更新は DB の関数（crm_update_record）が 1 回で書く。その答えも write で決める
  rpc.mockImplementation(async (name: string) =>
    name === 'crm_update_record' ? (opts.write ?? { data: { id: ACCOUNT, name: 'x' }, error: null }) : { data: null, error: null }
  )
}

/** crm_update_record に渡した引数（呼んでいなければ undefined） */
const updateArgs = () => rpc.mock.calls.find((c) => c[0] === 'crm_update_record')?.[1] as Record<string, unknown> | undefined
const updateCalls = () => rpc.mock.calls.filter((c) => c[0] === 'crm_update_record')

const failure = async (p: Promise<unknown>) => (await p.catch((e: unknown) => e)) as Error & { status?: number }

beforeEach(() => {
  calls = []
  order = []
  handler = () => ({ data: null, error: null })
  rpc.mockReset().mockResolvedValue({ data: null, error: null })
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
      owner_id: USER,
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

  it('OwnerId を省略すると、作った人（鍵の持ち主）を担当者にする', async () => {
    script({})
    await crmUpsert({ spaceId: SPACE, object: 'Contact', record: { LastName: '山田' } })
    expect((opsOf(callsTo('crm_contacts')[0], 'insert')[0][0] as Record<string, unknown>).owner_id).toBe(USER)
  })

  it('OwnerId を null で渡して作っても、作った人を担当者にする（作るときの null は無視）', async () => {
    script({})
    await crmUpsert({ spaceId: SPACE, object: 'Account', record: { Name: 'x', OwnerId: null } })
    expect((opsOf(callsTo('crm_accounts')[0], 'insert')[0][0] as Record<string, unknown>).owner_id).toBe(USER)
    expect(rpc).not.toHaveBeenCalled()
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
    // 検査は表の trigger が行う。事前の検査の呼び出しは無い
    expect(rpc).not.toHaveBeenCalled()
  })

  it('作るときに、表の trigger が独自の項目の型違いを断ったら 400（理由をそのまま返す）', async () => {
    const message = 'custom_field_invalid: Rank__c: 数で渡してください'
    script({ write: { data: null, error: { code: '22023', message } } })
    const err = await failure(crmUpsert({ spaceId: SPACE, object: 'Account', record: { Name: 'x', Rank__c: '文字' } }))
    expect(err).toMatchObject({ name: 'ToolUserError', status: 400 })
    expect(err.message).toBe(message)
    expect(rpc).not.toHaveBeenCalled()
  })

  it('Id が SF の Id で、同じ space に無ければ、その Id を sf_id にして作る', async () => {
    script({ reads: { crm_accounts: null } })
    const r = await crmUpsert({ spaceId: SPACE, object: 'Account', record: { Id: SF18, Name: 'x' } })
    const lookup = callsTo('crm_accounts')[0]
    expect(has(lookup, 'eq', 'space_id', SPACE)).toBe(true)
    expect(has(lookup, 'or', sfOr(SF18))).toBe(true)
    const write = callsTo('crm_accounts')[1]
    expect((opsOf(write, 'insert')[0][0] as Record<string, unknown>).sf_id).toBe(SF18)
    expect(r.operation).toBe('created')
  })

  it('15 文字の Id でも 18 文字の Id でも、同じ 15 文字の条件で探す（取り込み済みの行を二重に作らない）', async () => {
    script({ reads: { crm_accounts: { id: ACCOUNT } } })
    await crmUpsert({ spaceId: SPACE, object: 'Account', record: { Id: SF15, Name: 'a' } })
    await crmUpsert({ spaceId: SPACE, object: 'Account', record: { Id: SF18, Name: 'b' } })
    const [l15, l18] = callsTo('crm_accounts')
    expect(has(l15, 'or', sfOr(SF15))).toBe(true)
    expect(has(l18, 'or', sfOr(SF18))).toBe(true)
    expect(sfOr(SF15)).toBe(sfOr(SF18))
    expect(calls.filter((c) => c.ops.some((o) => o.method === 'insert'))).toEqual([])
  })

  it('同じ 15 文字の行が 2 つ以上あって決められなければ 409（どれも書かない）', async () => {
    handler = (c) =>
      c.table === 'crm_accounts' && !isWrite(c)
        ? { data: null, error: { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' } }
        : { data: null, error: null }
    const err = await failure(crmUpsert({ spaceId: SPACE, object: 'Account', record: { Id: SF18, Name: 'x' } }))
    expect(err).toMatchObject({ name: 'ToolUserError', status: 409 })
    expect(err.message).toContain('SfId__c')
    expect(calls.some(isWrite)).toBe(false)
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
    const [lookup] = callsTo('crm_accounts')
    expect(has(lookup, 'eq', 'space_id', SPACE)).toBe(true)
    expect(has(lookup, 'eq', 'id', ACCOUNT)).toBe(true)
    expect(updateArgs()).toEqual({
      p_space: SPACE,
      p_object: 'Account',
      p_id: ACCOUNT,
      p_std: { phone: '03-1111-1111', annual_revenue: null },
      p_set: {},
      p_remove: [],
    })
    // 表への直接の書き込みは無い（DB の関数が 1 回で書く）
    expect(calls.some(isWrite)).toBe(false)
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
    const [lookup] = callsTo('crm_accounts')
    expect(has(lookup, 'or', sfOr(SF18))).toBe(true)
    expect(updateArgs()).toMatchObject({ p_space: SPACE, p_id: ACCOUNT, p_std: { name: '新しい名前' } })
    expect(r.operation).toBe('updated')
  })

  it('Task の探すところは sobject=Task で絞る。書くのは Task 用の更新（行事は DB の関数が触らない）', async () => {
    script({ reads: { crm_activities: { id: ACCOUNT, custom_fields: {} } } })
    await crmUpsert({ spaceId: SPACE, object: 'Task', record: { Id: ACCOUNT, Status: '完了' } })
    const [lookup] = callsTo('crm_activities')
    expect(has(lookup, 'eq', 'sobject', 'Task')).toBe(true)
    expect(updateArgs()).toMatchObject({ p_object: 'Task', p_id: ACCOUNT, p_std: { status: '完了' } })
  })

  it('取引開始済みのリードは 409 で断る', async () => {
    script({ reads: { crm_leads: { id: LEAD, custom_fields: {}, is_converted: true } } })
    const err = await failure(crmUpsert({ spaceId: SPACE, object: 'Lead', record: { Id: LEAD, Company: 'x' } }))
    expect(err.status).toBe(409)
    expect(err.message).toContain('取引開始')
    expect(calls.some(isWrite)).toBe(false)
  })

  it('未変換のリードは Lead 用の更新を呼ぶ（取引開始済みの除外は DB の関数の中）', async () => {
    script({ reads: { crm_leads: { id: LEAD, custom_fields: {}, is_converted: false } } })
    await crmUpsert({ spaceId: SPACE, object: 'Lead', record: { Id: LEAD, Company: 'x' } })
    expect(updateArgs()).toMatchObject({ p_object: 'Lead', p_id: LEAD, p_std: { company: 'x' } })
  })

  it('独自の項目の足し合わせは DB に任せる（読んでから書き戻さない）。null はその項目を消す', async () => {
    script({ reads: { crm_accounts: { id: ACCOUNT } } })
    rpc.mockResolvedValue({ data: { id: ACCOUNT, name: 'x', custom_fields: { A__c: 1, C__c: 3 } }, error: null })
    const r = await crmUpsert({ spaceId: SPACE, object: 'Account', record: { Id: ACCOUNT, B__c: null, C__c: 3 } })
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(rpc).toHaveBeenCalledWith('crm_update_record', {
      p_space: SPACE,
      p_object: 'Account',
      p_id: ACCOUNT,
      p_std: {},
      p_set: { C__c: 3 },
      p_remove: ['B__c'],
    })
    // 表への直接の書き込みは無い。今の値を読みもしない
    expect(calls.some(isWrite)).toBe(false)
    expect(opsOf(callsTo('crm_accounts')[0], 'select')[0][0]).toBe('id')
    expect(r).toMatchObject({ operation: 'updated', Id: ACCOUNT })
    expect(r.record).toMatchObject({ C__c: 3 })
  })

  it('列と独自の項目を一緒に書くときも、DB の関数を 1 回だけ呼ぶ（事前の検査も、列だけの更新も、足し合わせも呼ばない）', async () => {
    script({ reads: { crm_accounts: { id: ACCOUNT } } })
    rpc.mockResolvedValue({ data: { id: ACCOUNT, name: 'y', custom_fields: { C__c: 3 } }, error: null })
    const r = await crmUpsert({ spaceId: SPACE, object: 'Account', record: { Id: ACCOUNT, Name: 'y', C__c: 3 } })
    expect(rpc.mock.calls.map((c) => c[0])).toEqual(['crm_update_record'])
    expect(updateArgs()).toMatchObject({ p_std: { name: 'y' }, p_set: { C__c: 3 }, p_remove: [] })
    expect(calls.some(isWrite)).toBe(false)
    expect(r.record).toMatchObject({ Name: 'y', C__c: 3 })
  })

  it('独自の項目が型に合わないときは、DB の関数が断った 400 をそのまま返す（標準の項目も書かれない）', async () => {
    const message = 'custom_field_invalid: Rank__c: 数で渡してください'
    script({ reads: { crm_accounts: { id: ACCOUNT } }, write: { data: null, error: { code: '22023', message } } })
    const err = await failure(crmUpsert({ spaceId: SPACE, object: 'Account', record: { Id: ACCOUNT, Name: '新しい名前', Rank__c: '文字' } }))
    expect(err).toMatchObject({ name: 'ToolUserError', status: 400 })
    expect(err.message).toBe(message)
    expect(updateCalls()).toHaveLength(1)
    expect(rpc.mock.calls.map((c) => c[0])).toEqual(['crm_update_record'])
    expect(calls.some(isWrite)).toBe(false)
  })

  it('独自の項目を消すだけ（null）のときも、同じ関数を呼ぶ', async () => {
    script({ reads: { crm_accounts: { id: ACCOUNT } } })
    rpc.mockResolvedValue({ data: { id: ACCOUNT, name: 'x', custom_fields: {} }, error: null })
    await crmUpsert({ spaceId: SPACE, object: 'Account', record: { Id: ACCOUNT, B__c: null } })
    expect(rpc).toHaveBeenCalledWith('crm_update_record', expect.objectContaining({ p_set: {}, p_remove: ['B__c'] }))
  })

  it('足し合わせの対象が無ければ（直前に消えた・変換された）404', async () => {
    script({ reads: { crm_accounts: { id: ACCOUNT } } })
    rpc.mockResolvedValue({ data: null, error: null })
    const err = await failure(crmUpsert({ spaceId: SPACE, object: 'Account', record: { Id: ACCOUNT, C__c: 3 } }))
    expect(err.status).toBe(404)
  })

  it('足し合わせの失敗は中身を隠した日本語・一般のエラーにする', async () => {
    script({ reads: { crm_accounts: { id: ACCOUNT } } })
    rpc.mockResolvedValue({ data: null, error: { code: 'XX000', message: 'raw internal text' } })
    const err = await failure(crmUpsert({ spaceId: SPACE, object: 'Account', record: { Id: ACCOUNT, C__c: 3 } }))
    expect(err.name).not.toBe('ToolUserError')
    expect(err.message).not.toContain('raw internal')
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
    expect(has(callsTo('crm_accounts')[0], 'or', sfOr(SF18))).toBe(true)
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
    expect(updateArgs()).toMatchObject({ p_object: 'Contact', p_std: { account_id: null } })
    expect(callsTo('crm_accounts')).toEqual([])
  })

  it('親取引先に自分自身は指せない', async () => {
    script({ reads: { crm_accounts: { id: ACCOUNT, custom_fields: {} } } })
    const err = await failure(crmUpsert({ spaceId: SPACE, object: 'Account', record: { Id: ACCOUNT, ParentId: ACCOUNT } }))
    expect(err.status).toBe(400)
    expect(err.message).toContain('ParentId')
  })

  it('OwnerId は、その space の営業データを使える人（今も社内）だけ。DB の判定で確かめる', async () => {
    script({})
    rpc.mockResolvedValue({ data: true, error: null })
    await crmUpsert({ spaceId: SPACE, object: 'Account', record: { Name: 'x', OwnerId: OWNER } })
    expect(rpc).toHaveBeenCalledWith('crm_owner_eligible', { p_space: SPACE, p_user: OWNER })
    expect((opsOf(callsTo('crm_accounts')[0], 'insert')[0][0] as Record<string, unknown>).owner_id).toBe(OWNER)
  })

  it('チェックの無い人・今は社内でない人を OwnerId にすると 400', async () => {
    script({})
    rpc.mockResolvedValue({ data: false, error: null })
    const err = await failure(crmUpsert({ spaceId: SPACE, object: 'Account', record: { Name: 'x', OwnerId: OWNER } }))
    expect(err.status).toBe(400)
    expect(err.message).toContain('OwnerId')
    expect(calls.some(isWrite)).toBe(false)
  })

  it('OwnerId の確認に失敗したら、中身を隠した一般のエラー（書かない）', async () => {
    script({})
    rpc.mockResolvedValue({ data: null, error: { code: 'XX000', message: 'raw internal text' } })
    const err = await failure(crmUpsert({ spaceId: SPACE, object: 'Account', record: { Name: 'x', OwnerId: OWNER } }))
    expect(err.message).not.toContain('raw internal')
    expect(calls.some(isWrite)).toBe(false)
  })

  it('OwnerId を null にして更新すると、担当者を外す（確認は呼ばない）', async () => {
    script({ reads: { crm_accounts: { id: ACCOUNT } } })
    await crmUpsert({ spaceId: SPACE, object: 'Account', record: { Id: ACCOUNT, OwnerId: null } })
    expect(updateArgs()).toMatchObject({ p_object: 'Account', p_std: { owner_id: null }, p_set: {}, p_remove: [] })
    expect(rpc.mock.calls.map((c) => c[0])).toEqual(['crm_update_record'])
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
    expect(has(callsTo('crm_opportunities')[0], 'or', sfOr('006A000000AbCdEAAA'))).toBe(true)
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
    expect(updateArgs()).toMatchObject({ p_object: 'Task', p_std: { what_opportunity_id: null, what_account_id: null } })
  })
})

describe('crm_upsert: DB の断りは日本語にする', () => {
  const run = (code: string, message = 'internal detail crm_accounts_pkey') => {
    script({ write: { data: null, error: { code, message } } })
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

  it('リードを取引開始済みの状況へ手で変える（22023・状況と変換済みの食い違い）は 400。crm_convert_lead を案内する', async () => {
    const err = await run('22023', 'crm_leads: status 取引開始済み does not match is_converted (false)')
    expect(err).toMatchObject({ name: 'ToolUserError', status: 400 })
    expect(err.message).toContain('crm_convert_lead')
    expect(err.message).not.toContain('does not match')
  })

  it('無効なフェーズを指定した（22023・stage is not active）は 400。有効なフェーズを指定するよう案内し、DB の文は出さない', async () => {
    const err = await run('22023', 'crm_opportunities: stage 提案 is not active')
    expect(err).toMatchObject({ name: 'ToolUserError', status: 400 })
    expect(err.message).toBe('このフェーズは無効です。有効なフェーズを指定してください')
    expect(err.message).not.toContain('is not active')
  })

  it('取引開始済みのリードに ToDo を付ける（22023・lead already converted）は 409。状況の案内は出さない', async () => {
    const err = await run('22023', 'lead already converted')
    expect(err).toMatchObject({ name: 'ToolUserError', status: 409 })
    expect(err.message).toContain('取引開始済み')
    expect(err.message).toContain('ToDo')
    expect(err.message).not.toContain('crm_convert_lead')
    expect(err.message).not.toContain('lead already converted')
  })

  it('カスタム項目の値の誤り（22023・custom_field_invalid）は 400。DB の理由をそのまま返す', async () => {
    const message = 'custom_field_invalid: Rank__c: 数で渡してください'
    const err = await run('22023', message)
    expect(err).toMatchObject({ name: 'ToolUserError', status: 400 })
    expect(err.message).toBe(message)
  })

  it('更新（crm_update_record）の中で断られたときも、同じ 400', async () => {
    const message = 'custom_field_invalid: Stage__c: 選択肢（A / B 社）のどれかにしてください'
    script({ reads: { crm_accounts: { id: ACCOUNT } }, write: { data: null, error: { code: '22023', message } } })
    const err = await failure(crmUpsert({ spaceId: SPACE, object: 'Account', record: { Id: ACCOUNT, Stage__c: 'C' } }))
    expect(err).toMatchObject({ name: 'ToolUserError', status: 400 })
    expect(err.message).toBe(message)
  })

  it('原因の分からない 22023 は、状況の案内を出さず、中身を隠した一般のエラー', async () => {
    const err = await run('22023', 'something unexpected')
    expect(err.name).not.toBe('ToolUserError')
    expect(err.message).not.toContain('something unexpected')
    expect(err.message).not.toContain('crm_convert_lead')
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
  it('下見（既定）: checkAuth(delete) → assertCrmAccess(write) → 回数 → 下見。下見も書き込みの枠を使う', async () => {
    dryRunSpy.mockResolvedValue({ object: 'Account', id: ACCOUNT, label: '株式会社テスト', confirmToken: 'tok', expiresInSeconds: 300 })
    const r = await crmDelete({ spaceId: SPACE, object: 'Account', id: ACCOUNT, dryRun: true })
    expect(checkAuthSpy).toHaveBeenCalledWith(SPACE, 'delete', 'crm_delete', 'crm', ACCOUNT)
    expect(assertSpy).toHaveBeenCalledWith(ctx, SPACE, 'write')
    expect(dryRunSpy).toHaveBeenCalledWith({ ctx, spaceId: SPACE, object: 'Account', id: ACCOUNT })
    expect(quotaSpy).toHaveBeenCalledWith(ctx)
    expect(order).toEqual(['checkAuth', 'assertCrmAccess', 'quota', 'dryRunDelete'])
    expect(r).toMatchObject({ success: true, dryRun: true, confirmToken: 'tok', label: '株式会社テスト' })
    expect(r.message).toContain('確定')
  })

  it('確定: トークンが要る。回数を数えてから消す', async () => {
    confirmSpy.mockResolvedValue({ deletedCount: 1, object: 'Account', id: ACCOUNT })
    const r = await crmDelete({ spaceId: SPACE, object: 'Account', id: ACCOUNT, dryRun: false, confirmToken: 'tok' })
    expect(order).toEqual(['checkAuth', 'assertCrmAccess', 'quota', 'confirmDelete'])
    expect(confirmSpy).toHaveBeenCalledWith({ ctx, confirmToken: 'tok', spaceId: SPACE, object: 'Account', id: ACCOUNT })
    expect(r).toMatchObject({ success: true, dryRun: false, object: 'Account', id: ACCOUNT, deletedCount: 1 })
  })

  it('確定なのにトークンが無ければ 400（何も呼ばない）', async () => {
    const err = await failure(crmDelete({ spaceId: SPACE, object: 'Account', id: ACCOUNT, dryRun: false }))
    expect(err.status).toBe(400)
    expect(err.message).toContain('dryRun')
    expect(confirmSpy).not.toHaveBeenCalled()
    expect(quotaSpy).not.toHaveBeenCalled()
  })

  it('知らない種類は 400（回数も数えない）', async () => {
    const err = await failure(crmDelete({ spaceId: SPACE, object: 'Event', id: ACCOUNT, dryRun: true }))
    expect(err.status).toBe(400)
    expect(dryRunSpy).not.toHaveBeenCalled()
    expect(quotaSpy).not.toHaveBeenCalled()
  })

  it('回数の上限に達していたら、下見も出さない（下見の数え忘れで上限を迂回させない）', async () => {
    quotaSpy.mockRejectedValue(Object.assign(new Error('1 分に 60 回'), { name: 'ToolUserError', status: 429 }))
    expect((await failure(crmDelete({ spaceId: SPACE, object: 'Account', id: ACCOUNT, dryRun: true }))).status).toBe(429)
    expect(dryRunSpy).not.toHaveBeenCalled()
  })

  it('確定でも、この鍵の範囲の space か（checkAuth）・営業データの権限か（assertCrmAccess）を、その space で確かめてから消す', async () => {
    const outside = '00000000-0000-0000-0000-0000000000ff'
    checkAuthSpy.mockRejectedValue(Object.assign(new Error('この鍵では使えない space'), { name: 'ToolUserError', status: 403 }))
    expect((await failure(crmDelete({ spaceId: outside, object: 'Account', id: ACCOUNT, dryRun: false, confirmToken: 'tok' }))).status).toBe(403)
    expect(checkAuthSpy).toHaveBeenCalledWith(outside, 'delete', 'crm_delete', 'crm', ACCOUNT)
    expect(confirmSpy).not.toHaveBeenCalled()
    expect(quotaSpy).not.toHaveBeenCalled()

    checkAuthSpy.mockResolvedValue({ ctx, role: 'admin' })
    assertSpy.mockRejectedValue(Object.assign(new Error('その space の営業データは使えない'), { name: 'ToolUserError', status: 403 }))
    expect((await failure(crmDelete({ spaceId: outside, object: 'Account', id: ACCOUNT, dryRun: false, confirmToken: 'tok' }))).status).toBe(403)
    expect(assertSpy).toHaveBeenCalledWith(ctx, outside, 'write')
    expect(confirmSpy).not.toHaveBeenCalled()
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
