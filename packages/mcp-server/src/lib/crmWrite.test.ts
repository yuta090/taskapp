import { describe, it, expect } from 'vitest'
import { planCrmWrite, CRM_WRITE_MAX_KEYS, CRM_WRITE_MAX_STRING } from './crmWrite.js'
import { CRM_OBJECTS, CRM_OBJECT_NAMES } from './crmSf.js'

/**
 * crm_upsert の入力 1 件を「どの列に何を書くか」の計画にする純関数。DB は触らない。
 * 参照（OwnerId・AccountId など）は、同じ space の行かどうかを呼び出し側が DB で確かめるので、ここでは要求として返すだけ。
 */

const UUID = '0b7a2c1e-5d34-4a52-9f0e-3c6a1d8e4b21'
const SF15 = '001A000000AbCdE'
const SF18 = '001A000000AbCdEAAA'

const badRequest = (fn: () => unknown, re: RegExp) => {
  try {
    fn()
  } catch (e) {
    expect((e as Error).name).toBe('ToolUserError')
    expect((e as { status: number }).status).toBe(400)
    expect((e as Error).message).toMatch(re)
    return
  }
  throw new Error('例外が出ませんでした')
}

describe('planCrmWrite: 項目の対応', () => {
  it('SF の項目名を表の列に直す', () => {
    const p = planCrmWrite('Account', { Name: '株式会社テスト', Phone: '03-0000-0000', AnnualRevenue: 1000, NumberOfEmployees: '30' })
    expect(p.columns).toEqual({ name: '株式会社テスト', phone: '03-0000-0000', annual_revenue: 1000, number_of_employees: 30 })
    expect(p.refs).toEqual([])
    expect(p.id).toBeUndefined()
    expect(p.sfIdKey).toBeUndefined()
  })

  it('知らない項目（__c 以外）は 400。使える項目を知る手がかりを添える', () => {
    badRequest(() => planCrmWrite('Account', { Name: 'x', Foo: 'y' }), /Foo.*crm_describe/)
  })

  it('読み取り専用の項目は書けない（400）', () => {
    badRequest(() => planCrmWrite('Account', { Name: 'x', CreatedDate: '2026-10-01T00:00:00Z' }), /CreatedDate.*読み取り専用/)
    badRequest(() => planCrmWrite('Contact', { LastName: 'x', Name: 'y' }), /Name.*読み取り専用/)
    badRequest(() => planCrmWrite('Opportunity', { Name: 'x', IsWon: true }), /IsWon.*読み取り専用/)
    badRequest(() => planCrmWrite('Lead', { LastName: 'x', IsConverted: true }), /IsConverted.*読み取り専用/)
    badRequest(() => planCrmWrite('Task', { Subject: 'x', AccountId: UUID }), /AccountId.*読み取り専用/)
  })

  it('読み取り専用の項目は、全部の種類で 1 つ残らず断る', () => {
    for (const name of CRM_OBJECT_NAMES) {
      for (const f of CRM_OBJECTS[name].fields.filter((x) => x.readOnly)) {
        badRequest(() => planCrmWrite(name, { [f.sf]: null }), new RegExp(f.sf))
      }
    }
  })

  it('知らない種類は 400', () => {
    badRequest(() => planCrmWrite('Event', { Subject: 'x' }), /Account.*Task/)
  })

  it('attributes は付けない（レコードの形はスカラーだけ）。値が配列・オブジェクトなら 400', () => {
    badRequest(() => planCrmWrite('Account', { Name: ['a'] as unknown as string }), /Name/)
    badRequest(() => planCrmWrite('Account', { Name: { a: 1 } as unknown as string }), /Name/)
  })

  it('項目数と文字数に上限がある', () => {
    const many: Record<string, string> = {}
    for (let i = 0; i <= CRM_WRITE_MAX_KEYS; i += 1) many[`K${i}__c`] = 'x'
    badRequest(() => planCrmWrite('Account', many), /項目/)
    badRequest(() => planCrmWrite('Account', { Name: 'x'.repeat(CRM_WRITE_MAX_STRING + 1) }), /Name.*長/)
  })
})

describe('planCrmWrite: 型', () => {
  it('文字の項目は文字だけ（数・真偽は 400）', () => {
    badRequest(() => planCrmWrite('Account', { Name: 123 as unknown as string }), /Name.*文字/)
    badRequest(() => planCrmWrite('Account', { Name: true as unknown as string }), /Name.*文字/)
  })

  it('数の項目は数か数の文字。読めなければ 400', () => {
    expect(planCrmWrite('Opportunity', { Name: 'x', Amount: '1500.5' }).columns.amount).toBe(1500.5)
    expect(planCrmWrite('Opportunity', { Name: 'x', Amount: 0 }).columns.amount).toBe(0)
    badRequest(() => planCrmWrite('Opportunity', { Name: 'x', Amount: '百万円' }), /Amount.*数/)
    badRequest(() => planCrmWrite('Opportunity', { Name: 'x', Amount: Number.NaN }), /Amount.*数/)
    badRequest(() => planCrmWrite('Opportunity', { Name: 'x', Amount: true as unknown as number }), /Amount.*数/)
  })

  it('真偽の項目は真偽か "true" / "false"', () => {
    expect(planCrmWrite('Task', { Subject: 'x', IsReminderSet: true }).columns.is_reminder_set).toBe(true)
    expect(planCrmWrite('Task', { Subject: 'x', IsReminderSet: 'FALSE' }).columns.is_reminder_set).toBe(false)
    badRequest(() => planCrmWrite('Task', { Subject: 'x', IsReminderSet: 'はい' }), /IsReminderSet.*true.*false/)
    badRequest(() => planCrmWrite('Task', { Subject: 'x', IsReminderSet: 1 as unknown as boolean }), /IsReminderSet/)
  })

  it('日付は YYYY-MM-DD だけ（実在する日）', () => {
    expect(planCrmWrite('Opportunity', { Name: 'x', CloseDate: '2026-10-05' }).columns.close_date).toBe('2026-10-05')
    badRequest(() => planCrmWrite('Opportunity', { Name: 'x', CloseDate: '2026/10/05' }), /CloseDate.*YYYY-MM-DD/)
    badRequest(() => planCrmWrite('Opportunity', { Name: 'x', CloseDate: '2026-02-30' }), /CloseDate/)
    badRequest(() => planCrmWrite('Opportunity', { Name: 'x', CloseDate: '2026-10-05T00:00:00Z' }), /CloseDate/)
  })

  it('日時は ISO 8601。時差が無ければ日本時間（+09:00）として読む', () => {
    const at = (v: string) => planCrmWrite('Task', { Subject: 'x', ReminderDateTime: v }).columns.reminder_at
    expect(at('2026-10-05T09:00:00Z')).toBe('2026-10-05T09:00:00+00:00')
    expect(at('2026-10-05T09:00:00+0900')).toBe('2026-10-05T09:00:00+09:00')
    expect(at('2026-10-05T09:00')).toBe('2026-10-05T09:00:00+09:00')
    expect(at('2026-10-05 09:00:30.123')).toBe('2026-10-05T09:00:30+09:00')
    expect(at('2026-10-05')).toBe('2026-10-05T00:00:00+09:00')
    badRequest(() => at('明日の朝'), /ReminderDateTime.*ISO 8601/)
    badRequest(() => at('2026-10-05T25:00:00Z'), /ReminderDateTime/)
  })

  it('null は「空にする」。そのまま返す（作るときは呼び出し側が捨てる）', () => {
    const p = planCrmWrite('Account', { Phone: null, AnnualRevenue: null })
    expect(p.columns).toEqual({ phone: null, annual_revenue: null })
  })

  it('説明（Description）を null にすると空文字にする（列が not null のため）', () => {
    expect(planCrmWrite('Account', { Description: null }).columns.description).toBe('')
  })
})

describe('planCrmWrite: Id', () => {
  it('uuid の Id は id（小文字にそろえる）', () => {
    const p = planCrmWrite('Account', { Id: UUID.toUpperCase(), Name: 'x' })
    expect(p.id).toBe(UUID)
    expect(p.sfIdKey).toBeUndefined()
  })

  it('15 / 18 文字の SF の Id は sf_id として探す鍵になる', () => {
    expect(planCrmWrite('Account', { Id: SF15, Name: 'x' }).sfIdKey).toBe(SF15)
    expect(planCrmWrite('Account', { Id: SF18, Name: 'x' }).sfIdKey).toBe(SF18)
    expect(planCrmWrite('Account', { Id: SF18, Name: 'x' }).id).toBeUndefined()
  })

  it('それ以外の形の Id は 400', () => {
    badRequest(() => planCrmWrite('Account', { Id: 'abc', Name: 'x' }), /Id.*uuid.*15/)
    badRequest(() => planCrmWrite('Account', { Id: 123 as unknown as string, Name: 'x' }), /Id/)
  })

  it('Id が null・空なら無いものとして扱う（作る）', () => {
    expect(planCrmWrite('Account', { Id: null, Name: 'x' }).id).toBeUndefined()
    expect(planCrmWrite('Account', { Id: '', Name: 'x' }).sfIdKey).toBeUndefined()
  })

  it('SfId__c は sf_id の列に入る。Id の SF の Id と食い違えば 400', () => {
    expect(planCrmWrite('Account', { Name: 'x', SfId__c: SF18 }).columns.sf_id).toBe(SF18)
    expect(planCrmWrite('Account', { Id: SF18, Name: 'x', SfId__c: SF18 }).columns.sf_id).toBe(SF18)
    badRequest(() => planCrmWrite('Account', { Id: SF18, Name: 'x', SfId__c: SF15 }), /SfId__c/)
  })
})

describe('planCrmWrite: __c（独自の項目）', () => {
  it('標準に無い __c は custom_fields へ', () => {
    const p = planCrmWrite('Account', { Name: 'x', Region__c: '関東', Score__c: 5, Vip__c: false })
    expect(p.customFields).toEqual({ Region__c: '関東', Score__c: 5, Vip__c: false })
    expect(p.columns).toEqual({ name: 'x' })
  })

  it('標準の __c（NameKana__c など）は列へ。custom_fields には入れない', () => {
    const p = planCrmWrite('Account', { NameKana__c: 'テスト', CorporateNumber__c: '1234567890123' })
    expect(p.columns).toEqual({ name_kana: 'テスト', corporate_number: '1234567890123' })
    expect(p.customFields).toEqual({})
  })

  it('__c の値はスカラーだけ・名前の形は決まっている', () => {
    badRequest(() => planCrmWrite('Account', { Region__c: ['a'] as unknown as string }), /Region__c/)
    badRequest(() => planCrmWrite('Account', { '1bad__c': 'x' }), /1bad__c/)
    badRequest(() => planCrmWrite('Account', { 'a b__c': 'x' }), /a b__c/)
  })

  it('null は、その独自の項目を消す印として残す', () => {
    expect(planCrmWrite('Account', { Region__c: null }).customFields).toEqual({ Region__c: null })
  })
})

describe('planCrmWrite: 参照', () => {
  it('OwnerId・ParentId・AccountId は参照の要求になる（列には直接入れない）', () => {
    const a = planCrmWrite('Account', { Name: 'x', OwnerId: UUID, ParentId: SF18 })
    expect(a.columns).toEqual({ name: 'x' })
    expect(a.refs).toEqual([
      { sf: 'OwnerId', target: 'owner', column: 'owner_id', value: UUID },
      { sf: 'ParentId', target: 'account', column: 'parent_id', value: SF18 },
    ])
    const o = planCrmWrite('Opportunity', { Name: 'x', AccountId: UUID })
    expect(o.refs).toEqual([{ sf: 'AccountId', target: 'account', column: 'account_id', value: UUID }])
  })

  it('参照を空にする（null）も要求として返す', () => {
    expect(planCrmWrite('Contact', { AccountId: null }).refs).toEqual([
      { sf: 'AccountId', target: 'account', column: 'account_id', value: null },
    ])
  })

  it('OwnerId は uuid だけ（SF の Id は 400）', () => {
    badRequest(() => planCrmWrite('Account', { Name: 'x', OwnerId: SF18 }), /OwnerId.*uuid/)
    planCrmWrite('Account', { Name: 'x', OwnerId: null })
  })

  it('参照の値が文字でなければ 400', () => {
    badRequest(() => planCrmWrite('Contact', { LastName: 'x', AccountId: 5 as unknown as string }), /AccountId/)
    badRequest(() => planCrmWrite('Contact', { LastName: 'x', AccountId: 'short' }), /AccountId.*uuid.*15/)
  })

  it('Task の WhatId / WhoId は what / who の要求になる', () => {
    const p = planCrmWrite('Task', { Subject: 'x', WhatId: SF18, WhoId: UUID })
    expect(p.refs).toEqual([
      { sf: 'WhatId', target: 'what', column: null, value: SF18 },
      { sf: 'WhoId', target: 'who', column: null, value: UUID },
    ])
  })
})

describe('planCrmWrite: 副作用が無い', () => {
  it('渡したレコードを書き換えない', () => {
    const record = { Name: 'x', Phone: null, Region__c: 'a' }
    const copy = JSON.parse(JSON.stringify(record))
    planCrmWrite('Account', record)
    expect(record).toEqual(copy)
  })
})
