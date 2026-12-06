import { describe, it, expect } from 'vitest'
import { CRM_QUERY_DEFAULT_LIMIT, CRM_QUERY_MAX_CONDITIONS, CRM_QUERY_MAX_LIMIT, encodeCursor, planCrmQuery } from './crmQuery.js'

const SPACE = '00000000-0000-0000-0000-000000000010'
const UUID = '0b7a2c1e-5d34-4a52-9f0e-3c6a1d8e4b21'

const plan = (input: Parameters<typeof planCrmQuery>[1]) => planCrmQuery(SPACE, input)
const fails = (input: Parameters<typeof planCrmQuery>[1]) => {
  try {
    plan(input)
  } catch (e) {
    return e as Error & { status?: number; name: string }
  }
  throw new Error('断られるはずが通った')
}

describe('planCrmQuery: 種類・項目', () => {
  it('種類が SF の 5 つ以外なら 400', () => {
    expect(fails({ object: 'Event' })).toMatchObject({ name: 'ToolUserError', status: 400 })
    expect(fails({ object: 'account' })).toMatchObject({ status: 400 })
    expect(fails({ object: '' })).toMatchObject({ status: 400 })
  })

  it('項目を省略すると全項目・表名と読む列が決まる', () => {
    const p = plan({ object: 'Account' })
    expect(p.table).toBe('crm_accounts')
    expect(p.fields).toContain('Name')
    expect(p.fields).toContain('CreatedDate')
    expect(p.columns).toEqual(expect.arrayContaining(['id', 'name', 'created_at']))
    expect(p.limit).toBe(CRM_QUERY_DEFAULT_LIMIT)
    expect(p.offset).toBe(0)
  })

  it('fields を指定すると、Id と指定した項目だけ読む', () => {
    const p = plan({ object: 'Opportunity', fields: ['Name', 'Amount', 'Name'] })
    expect(p.fields).toEqual(['Id', 'Name', 'Amount'])
    expect([...p.columns].sort()).toEqual(['amount', 'id', 'name'])
  })

  it('schema.ts に無い項目名は 400（大文字小文字も違えば 400）', () => {
    expect(fails({ object: 'Account', fields: ['Nope'] })).toMatchObject({ status: 400 })
    expect(fails({ object: 'Account', fields: ['name'] })).toMatchObject({ status: 400 })
    expect(fails({ object: 'Account', fields: ['Parent.Name'] })).toMatchObject({ status: 400 })
    // 別の種類の項目
    expect(fails({ object: 'Account', fields: ['StageName'] })).toMatchObject({ status: 400 })
  })

  it('表の列名そのもの（space_id・org_id など）は項目として使えない', () => {
    for (const name of ['space_id', 'org_id', 'custom_fields', 'sf_id', 'created_by']) {
      expect(fails({ object: 'Account', fields: [name] })).toMatchObject({ status: 400 })
      expect(fails({ object: 'Account', conditions: [{ field: name, operator: '=', value: 'x' }] })).toMatchObject({ status: 400 })
    }
  })

  it('WhatId / WhoId は表示できるが、条件・並び順には使えない', () => {
    const p = plan({ object: 'Task', fields: ['WhatId', 'WhoId'] })
    expect(p.columns).toEqual(expect.arrayContaining(['what_opportunity_id', 'what_account_id', 'who_contact_id', 'who_lead_id']))
    expect(fails({ object: 'Task', conditions: [{ field: 'WhatId', operator: '=', value: UUID }] })).toMatchObject({ status: 400 })
    expect(fails({ object: 'Task', order: 'WhoId' })).toMatchObject({ status: 400 })
  })
})

describe('planCrmQuery: 条件', () => {
  it('演算子ごとに列・種類が決まる', () => {
    const p = plan({
      object: 'Opportunity',
      conditions: [
        { field: 'StageName', operator: '=', value: '提案' },
        { field: 'Amount', operator: '>=', value: 1000 },
        { field: 'Amount', operator: '<', value: '5000' },
        { field: 'CloseDate', operator: '<=', value: '2026-12-31' },
        { field: 'Name', operator: 'like', value: '%導入%' },
        { field: 'NextStep', operator: '!=', value: '' },
      ],
    })
    expect(p.filters).toEqual([
      { column: 'stage_name', op: 'eq', value: '提案' },
      { column: 'amount', op: 'gte', value: 1000 },
      { column: 'amount', op: 'lt', value: 5000 },
      { column: 'close_date', op: 'lte', value: '2026-12-31' },
      { column: 'name', op: 'ilike', value: '%導入%' },
      { column: 'next_step', op: 'neq', value: '' },
    ])
  })

  it('null は = で「空」・!= で「空でない」。それ以外の演算子は 400', () => {
    expect(plan({ object: 'Account', conditions: [{ field: 'Phone', operator: '=', value: null }] }).filters).toEqual([
      { column: 'phone', op: 'is_null' },
    ])
    expect(plan({ object: 'Account', conditions: [{ field: 'Phone', operator: '!=', value: null }] }).filters).toEqual([
      { column: 'phone', op: 'not_null' },
    ])
    expect(fails({ object: 'Account', conditions: [{ field: 'Phone', operator: '>', value: null }] })).toMatchObject({ status: 400 })
  })

  it('使えない演算子（IN・SQL の断片など）は 400', () => {
    for (const operator of ['IN', 'NOT IN', 'INCLUDES', '; drop table', 'eq', '']) {
      expect(fails({ object: 'Account', conditions: [{ field: 'Name', operator, value: 'x' }] })).toMatchObject({ status: 400 })
    }
  })

  it('値が項目の型に合わなければ 400', () => {
    const bad = (field: string, value: string | number | boolean, object: 'Opportunity' | 'Task' | 'Account' = 'Opportunity') =>
      fails({ object, conditions: [{ field, operator: '=', value }] })
    expect(bad('Amount', 'たくさん')).toMatchObject({ status: 400 })
    expect(bad('CloseDate', '2026/12/31')).toMatchObject({ status: 400 })
    expect(bad('CloseDate', '2026-02-30')).toMatchObject({ status: 400 })
    expect(bad('Name', 5)).toMatchObject({ status: 400 })
    expect(bad('IsClosed', 'たぶん')).toMatchObject({ status: 400 })
    expect(bad('OwnerId', 'not-a-uuid', 'Account')).toMatchObject({ status: 400 })
    expect(bad('ReminderDateTime', '2026-10-05', 'Task')).toMatchObject({ status: 400 })
  })

  it('日時は ISO 8601 の UTC にそろえる・真偽は文字の true / false も通す・uuid は小文字にする', () => {
    expect(
      plan({ object: 'Task', conditions: [{ field: 'ReminderDateTime', operator: '>=', value: '2026-10-05T18:00:00+09:00' }] }).filters
    ).toEqual([{ column: 'reminder_at', op: 'gte', value: '2026-10-05T09:00:00.000Z' }])
    expect(plan({ object: 'Opportunity', conditions: [{ field: 'IsWon', operator: '=', value: 'true' }] }).filters).toEqual([
      { column: 'is_won', op: 'eq', value: true },
    ])
    expect(plan({ object: 'Account', conditions: [{ field: 'OwnerId', operator: '=', value: UUID.toUpperCase() }] }).filters).toEqual([
      { column: 'owner_id', op: 'eq', value: UUID },
    ])
  })

  it('LIKE は文字の項目だけ・空や長すぎる値は 400', () => {
    expect(fails({ object: 'Opportunity', conditions: [{ field: 'Amount', operator: 'LIKE', value: '1%' }] })).toMatchObject({ status: 400 })
    expect(fails({ object: 'Account', conditions: [{ field: 'Name', operator: 'LIKE', value: '' }] })).toMatchObject({ status: 400 })
    expect(fails({ object: 'Account', conditions: [{ field: 'Name', operator: 'LIKE', value: 'a'.repeat(201) }] })).toMatchObject({ status: 400 })
  })

  it(`条件は ${CRM_QUERY_MAX_CONDITIONS} 個まで`, () => {
    const conditions = Array.from({ length: CRM_QUERY_MAX_CONDITIONS + 1 }, () => ({ field: 'Name', operator: '=', value: 'x' }))
    expect(fails({ object: 'Account', conditions })).toMatchObject({ status: 400 })
    expect(plan({ object: 'Account', conditions: conditions.slice(0, CRM_QUERY_MAX_CONDITIONS) }).filters).toHaveLength(CRM_QUERY_MAX_CONDITIONS)
  })
})

describe('planCrmQuery: 並び・件数・続き', () => {
  it('並びを省略すると更新が新しい順 + id で確定させる', () => {
    expect(plan({ object: 'Account' }).order).toEqual([
      { column: 'updated_at', ascending: false },
      { column: 'id', ascending: true },
    ])
  })

  it('order は「項目名」「項目名 desc」', () => {
    expect(plan({ object: 'Opportunity', order: 'CloseDate desc' }).order).toEqual([
      { column: 'close_date', ascending: false },
      { column: 'id', ascending: true },
    ])
    expect(plan({ object: 'Opportunity', order: 'Amount' }).order[0]).toEqual({ column: 'amount', ascending: true })
    expect(plan({ object: 'Opportunity', order: 'Id desc' }).order).toEqual([{ column: 'id', ascending: false }])
  })

  it('order に項目名以外（SQL の断片・カンマ）を入れると 400', () => {
    expect(fails({ object: 'Account', order: 'Name; drop table x' })).toMatchObject({ status: 400 })
    expect(fails({ object: 'Account', order: 'Name, Phone' })).toMatchObject({ status: 400 })
    expect(fails({ object: 'Account', order: 'Name sideways' })).toMatchObject({ status: 400 })
    expect(fails({ object: 'Account', order: 'Nope' })).toMatchObject({ status: 400 })
  })

  it(`limit は 1〜${CRM_QUERY_MAX_LIMIT} の整数`, () => {
    expect(plan({ object: 'Account', limit: CRM_QUERY_MAX_LIMIT }).limit).toBe(CRM_QUERY_MAX_LIMIT)
    for (const limit of [0, -1, 1.5, CRM_QUERY_MAX_LIMIT + 1, Number.NaN]) {
      expect(fails({ object: 'Account', limit })).toMatchObject({ status: 400 })
    }
  })

  it('続きの印は、同じ検索のときだけ開始位置として使える', () => {
    const first = plan({ object: 'Account', order: 'Name', limit: 10 })
    const cursor = encodeCursor(10, first.signature)
    expect(plan({ object: 'Account', order: 'Name', limit: 10, cursor }).offset).toBe(10)
    // 件数を変えても使える（指紋に件数は含めない）
    expect(plan({ object: 'Account', order: 'Name', limit: 20, cursor }).offset).toBe(10)
  })

  it('別の検索・別の space の印は 400', () => {
    const first = plan({ object: 'Account', order: 'Name' })
    const cursor = encodeCursor(10, first.signature)
    expect(fails({ object: 'Account', order: 'Phone', cursor })).toMatchObject({ status: 400 })
    expect(fails({ object: 'Contact', cursor })).toMatchObject({ status: 400 })
    expect(() => planCrmQuery('00000000-0000-0000-0000-000000000099', { object: 'Account', order: 'Name', cursor })).toThrow()
  })

  it('壊れた印・負の位置・巨大な位置は 400', () => {
    const sig = plan({ object: 'Account' }).signature
    for (const cursor of ['', '###', Buffer.from('{"o":-1,"s":"x"}').toString('base64url'), encodeCursor(10_000_000, sig), encodeCursor(1.5, sig)]) {
      if (cursor === '') continue // 空は「印なし」と同じ
      expect(fails({ object: 'Account', cursor })).toMatchObject({ status: 400 })
    }
  })
})
