import { describe, it, expect, beforeEach, vi } from 'vitest'

/**
 * crm_describe / crm_query — SF 形式で営業データを読む（読むだけ）。
 * 認可は checkAuth のあとに必ず assertCrmAccess。表は service role で読むので、行は必ず space_id で絞る。
 */

const SPACE = '00000000-0000-0000-0000-000000000010'
const KEY = '00000000-0000-0000-0000-0000000000a1'
const USER = '00000000-0000-0000-0000-0000000000b1'
const ACCOUNT = '0b7a2c1e-5d34-4a52-9f0e-3c6a1d8e4b21'

type Call = { method: string; args: unknown[] }
let calls: Call[] = []
let fromTable: string | null = null
let result: { data: unknown; error: unknown } = { data: [], error: null }
/** 表ごとに答えを変えたいとき（カスタム項目の定義の表と、本体の表） */
let resultByTable: Record<string, { data: unknown; error: unknown }> = {}
let checkAuthSpy = vi.fn()
let order: string[] = []

function makeChain(table: string) {
  const proxy: unknown = new Proxy(
    {},
    {
      get(_t, prop: string) {
        if (prop === 'then') return (resolve: (v: unknown) => void) => resolve(resultByTable[table] ?? result)
        return (...args: unknown[]) => {
          calls.push({ method: prop, args })
          if (prop === 'range') order.push('range')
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
      fromTable = table
      order.push('from')
      return makeChain(table)
    },
  }),
}))

const ctx = { keyId: KEY, userId: USER, orgId: 'o', scope: 'user', spaceId: null, allowedSpaceIds: null, allowedActions: ['read'], channel: 'cli' }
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

const { crmDescribe, crmQuery, crmTools } = await import('./crm.js')

const callsOf = (m: string) => calls.filter((c) => c.method === m).map((c) => c.args)

function accountRow(over: Record<string, unknown> = {}) {
  return {
    id: ACCOUNT,
    name: '株式会社テスト',
    phone: '03-0000-0000',
    created_at: '2026-10-01T00:00:00.000Z',
    updated_at: '2026-10-02T00:00:00.000Z',
    custom_fields: null,
    sf_id: null,
    ...over,
  }
}

beforeEach(() => {
  calls = []
  fromTable = null
  order = []
  result = { data: [], error: null }
  resultByTable = {}
  checkAuthSpy = vi.fn(async () => ({ ctx, role: 'admin' }))
  assertSpy.mockReset()
  assertSpy.mockResolvedValue(undefined)
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('crm_describe', () => {
  it('checkAuth のあとに assertCrmAccess（read）を通す', async () => {
    await crmDescribe({ spaceId: SPACE })
    expect(checkAuthSpy).toHaveBeenCalledWith(SPACE, 'read', 'crm_describe', 'crm')
    expect(assertSpy).toHaveBeenCalledWith(ctx, SPACE, 'read')
    expect(order).toEqual(['checkAuth', 'assertCrmAccess', 'from'])
  })

  it('assertCrmAccess が断ったら中身を返さない', async () => {
    assertSpy.mockRejectedValue(new Error('denied'))
    await expect(crmDescribe({ spaceId: SPACE })).rejects.toThrow('denied')
  })

  it('全部の種類・項目・演算子を返す', async () => {
    const r = await crmDescribe({ spaceId: SPACE })
    expect(r.objects.map((o) => o.name)).toEqual(['Account', 'Contact', 'Opportunity', 'Lead', 'Task'])
    const account = r.objects.find((o) => o.name === 'Account')!
    expect(account.fields.find((f) => f.name === 'Name')).toMatchObject({ type: 'text', filterable: true })
    expect(r.operators).toContain('LIKE')
    expect(r.query.maxLimit).toBe(200)
  })

  it('object で 1 つに絞れる・知らない種類は 400', async () => {
    const r = await crmDescribe({ spaceId: SPACE, object: 'Lead' })
    expect(r.objects.map((o) => o.name)).toEqual(['Lead'])
    await expect(crmDescribe({ spaceId: SPACE, object: 'Event' })).rejects.toMatchObject({ status: 400 })
  })

  it('読む表は、この space のカスタム項目の定義だけ', async () => {
    await crmDescribe({ spaceId: SPACE })
    expect(fromTable).toBe('crm_custom_field_defs')
    expect(callsOf('eq')).toContainEqual(['space_id', SPACE])
  })

  it('標準の項目は custom:false', async () => {
    const r = await crmDescribe({ spaceId: SPACE })
    const account = r.objects.find((o) => o.name === 'Account')!
    expect(account.fields.every((f) => f.custom === false)).toBe(true)
  })

  it('定義したカスタム項目を、その種類の項目の最後に足す（絞り込みには使えない）', async () => {
    resultByTable.crm_custom_field_defs = {
      data: [
        { sobject: 'Account', api_name: 'Memo__c', label: 'メモ', data_type: 'textarea', picklist_values: [], sort_order: 1 },
        { sobject: 'Account', api_name: 'Rank__c', label: 'ランク', data_type: 'picklist', picklist_values: ['A', 'B'], sort_order: 2 },
        { sobject: 'Lead', api_name: 'Lv__c', label: '温度', data_type: 'number', picklist_values: [], sort_order: 1 },
      ],
      error: null,
    }
    const r = await crmDescribe({ spaceId: SPACE })
    const account = r.objects.find((o) => o.name === 'Account')!
    const customs = account.fields.filter((f) => f.custom)
    expect(customs).toEqual([
      { name: 'Memo__c', label: 'メモ', type: 'textarea', readOnly: false, filterable: false, custom: true },
      { name: 'Rank__c', label: 'ランク', type: 'picklist', readOnly: false, filterable: false, custom: true, picklistValues: ['A', 'B'] },
    ])
    expect(account.fields[account.fields.length - 1].name).toBe('Rank__c')
    expect(r.objects.find((o) => o.name === 'Lead')!.fields.filter((f) => f.custom).map((f) => f.name)).toEqual(['Lv__c'])
    expect(r.objects.find((o) => o.name === 'Contact')!.fields.some((f) => f.custom)).toBe(false)
  })

  it('object で絞ったときは、その種類のカスタム項目だけ', async () => {
    resultByTable.crm_custom_field_defs = {
      data: [
        { sobject: 'Account', api_name: 'Rank__c', label: 'ランク', data_type: 'text', picklist_values: [], sort_order: 1 },
        { sobject: 'Lead', api_name: 'Lv__c', label: '温度', data_type: 'number', picklist_values: [], sort_order: 1 },
      ],
      error: null,
    }
    const r = await crmDescribe({ spaceId: SPACE, object: 'Lead' })
    expect(r.objects).toHaveLength(1)
    expect(r.objects[0].fields.filter((f) => f.custom).map((f) => f.name)).toEqual(['Lv__c'])
  })

  it('定義を読めなかったら、中身を隠したエラーにする', async () => {
    resultByTable.crm_custom_field_defs = { data: null, error: { code: 'XX000', message: 'internal detail' } }
    const err = (await crmDescribe({ spaceId: SPACE }).catch((e: unknown) => e)) as Error
    expect(err.message).not.toContain('internal detail')
  })
})

describe('crm_query: 認可', () => {
  it('checkAuth → assertCrmAccess → 表を読む、の順', async () => {
    await crmQuery({ spaceId: SPACE, object: 'Account' })
    expect(checkAuthSpy).toHaveBeenCalledWith(SPACE, 'read', 'crm_query', 'crm')
    expect(assertSpy).toHaveBeenCalledWith(ctx, SPACE, 'read')
    expect(order.slice(0, 3)).toEqual(['checkAuth', 'assertCrmAccess', 'from'])
  })

  it('assertCrmAccess が断ったら表に触れない', async () => {
    assertSpy.mockRejectedValue(new Error('denied'))
    await expect(crmQuery({ spaceId: SPACE, object: 'Account' })).rejects.toThrow('denied')
    expect(fromTable).toBeNull()
  })

  it('checkAuth が断ったら assertCrmAccess も表も呼ばない', async () => {
    checkAuthSpy = vi.fn(async () => {
      throw new Error('no')
    })
    await expect(crmQuery({ spaceId: SPACE, object: 'Account' })).rejects.toThrow('no')
    expect(assertSpy).not.toHaveBeenCalled()
    expect(fromTable).toBeNull()
  })

  it('入力が不正（種類・項目）なら、認可のあとで 400。表には触れない', async () => {
    await expect(crmQuery({ spaceId: SPACE, object: 'Nope' })).rejects.toMatchObject({ status: 400 })
    expect(fromTable).toBeNull()
  })
})

describe('crm_query: 読み方', () => {
  it('必ず space_id で絞る', async () => {
    await crmQuery({ spaceId: SPACE, object: 'Account' })
    expect(fromTable).toBe('crm_accounts')
    expect(callsOf('eq')).toContainEqual(['space_id', SPACE])
  })

  it('Task だけ sobject = Task でも絞る・他の種類は絞らない', async () => {
    await crmQuery({ spaceId: SPACE, object: 'Task' })
    expect(callsOf('eq')).toContainEqual(['sobject', 'Task'])
    calls = []
    await crmQuery({ spaceId: SPACE, object: 'Account' })
    expect(callsOf('eq')).not.toContainEqual(['sobject', 'Task'])
  })

  it('条件は演算子ごとに PostgREST の絞り込みになる', async () => {
    await crmQuery({
      spaceId: SPACE,
      object: 'Opportunity',
      conditions: [
        { field: 'StageName', operator: '=', value: '提案' },
        { field: 'Amount', operator: '>', value: 100 },
        { field: 'Name', operator: 'LIKE', value: '%導入%' },
        { field: 'NextStep', operator: '=', value: null },
        { field: 'Description', operator: '!=', value: null },
      ],
    })
    expect(callsOf('eq')).toContainEqual(['stage_name', '提案'])
    expect(callsOf('gt')).toContainEqual(['amount', 100])
    expect(callsOf('ilike')).toContainEqual(['name', '%導入%'])
    expect(callsOf('is')).toContainEqual(['next_step', null])
    expect(callsOf('not')).toContainEqual(['description', 'is', null])
  })

  it('並び順と範囲（1 件多く読む）を指定する', async () => {
    await crmQuery({ spaceId: SPACE, object: 'Account', order: 'Name', limit: 10 })
    expect(callsOf('order')).toEqual([
      ['name', { ascending: true }],
      ['id', { ascending: true }],
    ])
    expect(callsOf('range')).toEqual([[0, 10]])
  })

  it('1 件多く読めたら done=false で nextCursor を返し、records は limit 件まで', async () => {
    result = { data: [accountRow({ id: 'a' }), accountRow({ id: 'b' }), accountRow({ id: 'c' })], error: null }
    const r = await crmQuery({ spaceId: SPACE, object: 'Account', limit: 2 })
    expect(r.records).toHaveLength(2)
    expect(r.totalSize).toBe(2)
    expect(r.done).toBe(false)
    expect(typeof r.nextCursor).toBe('string')

    // 続きの印で、次は 2 件目から
    calls = []
    result = { data: [accountRow({ id: 'c' })], error: null }
    const next = await crmQuery({ spaceId: SPACE, object: 'Account', limit: 2, cursor: r.nextCursor })
    expect(callsOf('range')).toEqual([[2, 4]])
    expect(next.done).toBe(true)
    expect(next.nextCursor).toBeUndefined()
  })

  it('limit 件ちょうどなら done=true（続きなし）', async () => {
    result = { data: [accountRow({ id: 'a' }), accountRow({ id: 'b' })], error: null }
    const r = await crmQuery({ spaceId: SPACE, object: 'Account', limit: 2 })
    expect(r.done).toBe(true)
    expect(r.nextCursor).toBeUndefined()
  })

  it('別の検索の続きの印は 400 で、表に触れない', async () => {
    result = { data: [accountRow({ id: 'a' }), accountRow({ id: 'b' })], error: null }
    const r = await crmQuery({ spaceId: SPACE, object: 'Account', limit: 1 })
    calls = []
    fromTable = null
    await expect(crmQuery({ spaceId: SPACE, object: 'Contact', cursor: r.nextCursor })).rejects.toMatchObject({ status: 400 })
    expect(fromTable).toBeNull()
  })

  it('SF の形で返し、頼まれた項目だけに絞る', async () => {
    result = { data: [accountRow()], error: null }
    const r = await crmQuery({ spaceId: SPACE, object: 'Account', fields: ['Name'] })
    expect(r.object).toBe('Account')
    expect(r.records[0]).toMatchObject({ Id: ACCOUNT, Name: '株式会社テスト', attributes: { type: 'Account' } })
    expect(Object.keys(r.records[0]).sort()).toEqual(['Id', 'Name', 'attributes'])
    expect(r.records[0]).not.toHaveProperty('Phone')
    expect(r.records[0]).not.toHaveProperty('CreatedDate')
  })

  it('読む列は頼まれた項目の分だけ（select に全列を書かない）', async () => {
    await crmQuery({ spaceId: SPACE, object: 'Account', fields: ['Name'] })
    const select = callsOf('select')[0][0] as string
    expect(select.split(',').sort()).toEqual(['id', 'name'])
    expect(select).not.toContain('org_id')
  })

  it('DB のエラーは中身を隠す', async () => {
    result = { data: null, error: { code: '42P01', message: 'relation secret-table missing' } }
    const err = (await crmQuery({ spaceId: SPACE, object: 'Account' }).catch((e: unknown) => e)) as Error
    expect(err.message).not.toContain('secret-table')
    expect(err.message).toContain('営業データの取得に失敗しました')
  })
})

describe('crm_query: カスタム項目', () => {
  const defs = {
    data: [{ sobject: 'Account', api_name: 'Rank__c', label: 'ランク', data_type: 'text', picklist_values: [], sort_order: 1 }],
    error: null,
  }

  it('定義した項目を fields に書くと、その値を返す。値が無い行は null', async () => {
    resultByTable.crm_custom_field_defs = defs
    resultByTable.crm_accounts = {
      data: [accountRow({ id: 'a', custom_fields: { Rank__c: 'A' } }), accountRow({ id: 'b', custom_fields: null })],
      error: null,
    }
    const r = await crmQuery({ spaceId: SPACE, object: 'Account', fields: ['Name', 'Rank__c'] })
    expect(r.records[0]).toMatchObject({ Id: 'a', Name: '株式会社テスト', Rank__c: 'A' })
    expect(r.records[1]).toMatchObject({ Id: 'b', Rank__c: null })
    expect(Object.keys(r.records[0]).sort()).toEqual(['Id', 'Name', 'Rank__c', 'attributes'])
    // 定義は、この space・この種類のものだけ読む
    expect(callsOf('eq')).toContainEqual(['space_id', SPACE])
    expect(callsOf('eq')).toContainEqual(['sobject', 'Account'])
    // 本体の表からは custom_fields の列も読む
    expect(callsOf('select').some((a) => String(a[0]).split(',').includes('custom_fields'))).toBe(true)
  })

  it('綴りだけ違うキーが保存されていても、定義の名前で返す。定義の名前のキーがあればそちらの値を使う', async () => {
    resultByTable.crm_custom_field_defs = defs
    resultByTable.crm_accounts = {
      data: [
        accountRow({ id: 'a', custom_fields: { rank__c: 'lower' } }),
        accountRow({ id: 'b', custom_fields: { rank__c: 'lower', Rank__c: 'exact' } }),
        accountRow({ id: 'c', custom_fields: { Rank__c: 'exact', RANK__C: 'upper' } }),
      ],
      error: null,
    }
    const r = await crmQuery({ spaceId: SPACE, object: 'Account', fields: ['Rank__c'] })
    expect(r.records.map((x) => x.Rank__c)).toEqual(['lower', 'exact', 'exact'])
    for (const rec of r.records) expect(Object.keys(rec).sort()).toEqual(['Id', 'Rank__c', 'attributes'])
  })

  it('定義の無い __c を fields に書くと 400（標準の項目と同じ扱い）', async () => {
    resultByTable.crm_custom_field_defs = { data: [], error: null }
    await expect(crmQuery({ spaceId: SPACE, object: 'Account', fields: ['Unknown__c'] })).rejects.toMatchObject({ status: 400 })
  })

  it('条件に使うと 400「カスタム項目は絞り込みに使えません」', async () => {
    resultByTable.crm_custom_field_defs = defs
    const err = await crmQuery({
      spaceId: SPACE,
      object: 'Account',
      conditions: [{ field: 'Rank__c', operator: '=', value: 'A' }],
    }).catch((e: unknown) => e)
    expect(err).toMatchObject({ status: 400 })
    expect((err as Error).message).toContain('カスタム項目は絞り込みに使えません')
    expect(callsOf('range')).toEqual([])
  })

  it('並び順に使っても 400', async () => {
    resultByTable.crm_custom_field_defs = defs
    const err = await crmQuery({ spaceId: SPACE, object: 'Account', order: 'Rank__c desc' }).catch((e: unknown) => e)
    expect(err).toMatchObject({ status: 400 })
    expect((err as Error).message).toContain('カスタム項目は絞り込みに使えません')
  })

  it('標準の項目だけの検索では、定義の表を読まない', async () => {
    await crmQuery({ spaceId: SPACE, object: 'Account', fields: ['Name', 'NameKana__c'] })
    expect(fromTable).toBe('crm_accounts')
    expect(order.filter((o) => o === 'from')).toHaveLength(1)
  })

  it('定義を読めなかったら、中身を隠したエラーにする', async () => {
    resultByTable.crm_custom_field_defs = { data: null, error: { code: 'XX000', message: 'internal detail' } }
    const err = (await crmQuery({ spaceId: SPACE, object: 'Account', fields: ['Rank__c'] }).catch((e: unknown) => e)) as Error
    expect(err.message).not.toContain('internal detail')
  })
})

describe('crm ツールの登録', () => {
  it('読む 3 つ（describe・query・list_spaces）と書く 3 つ（upsert・convert_lead・delete）だけ', () => {
    expect(crmTools.map((t) => t.name)).toEqual([
      'crm_describe',
      'crm_query',
      'crm_list_spaces',
      'crm_upsert',
      'crm_convert_lead',
      'crm_delete',
    ])
  })
})
