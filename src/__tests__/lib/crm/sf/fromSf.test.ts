import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  CUSTOM_TARGET,
  SKIP_TARGET,
  autoMapHeader,
  autoMapHeaders,
  convertRow,
  convertRowChecked,
  convertRows,
  fieldTarget,
  losesNumberPrecision,
  normalizeBoolean,
  normalizeDate,
  normalizeDatetime,
  normalizeNumber,
  skipUuidColumns,
  unescapeCsvInjection,
  MOVE_NO_DEFINITION_MESSAGE,
  MOVE_RESERVED_NAME_MESSAGE,
  SFID_TARGET,
  type CustomDefs,
  type MappingTarget,
} from '@/lib/crm/sf/fromSf'
import { plainNumberText } from '@/lib/crm/sf/numberText'
import { SF_OBJECT_NAMES, SF_SCHEMAS } from '@/lib/crm/sf/schema'

const UUID = '0b7a2c1e-5d34-4a52-9f0e-3c6a1d8e4b21'

/** 見出しをそのまま自動判定の結果で変換する */
function convertAuto(sobject: Parameters<typeof autoMapHeaders>[0], headers: string[], cells: string[]) {
  return convertRow(sobject, headers, cells, autoMapHeaders(sobject, headers))
}

describe('normalizeDate', () => {
  it.each([
    ['2026/10/5', '2026-10-05'],
    ['2026-10-05', '2026-10-05'],
    ['2026年10月5日', '2026-10-05'],
    ['2026年1月31日', '2026-01-31'],
    ['２０２６／１０／５', '2026-10-05'],
    ['2026.10.5', '2026-10-05'],
    ['20261005', '2026-10-05'],
    ['2026-10-05T09:00:00.000+0000', '2026-10-05'],
    ['2026/10/05 9:30', '2026-10-05'],
    [' 2026/10/5 ', '2026-10-05'],
  ])('%s → %s', (input, expected) => {
    expect(normalizeDate(input)).toBe(expected)
  })

  it('存在しない日付・読めない値は、そのまま返す（DB が「値の形が違います」で断る）', () => {
    expect(normalizeDate('2026/02/30')).toBe('2026/02/30')
    expect(normalizeDate('2026/13/01')).toBe('2026/13/01')
    expect(normalizeDate('来月')).toBe('来月')
  })

  it('うるう年の 2/29 は通す', () => {
    expect(normalizeDate('2028/2/29')).toBe('2028-02-29')
    expect(normalizeDate('2027/2/29')).toBe('2027/2/29')
  })
})

describe('normalizeDatetime', () => {
  it('SF の形（+0000）は時差にコロンを付ける', () => {
    expect(normalizeDatetime('2026-10-05T09:00:00.000+0000')).toBe('2026-10-05T09:00:00+00:00')
    expect(normalizeDatetime('2026-10-05T09:00:00Z')).toBe('2026-10-05T09:00:00+00:00')
    expect(normalizeDatetime('2026-10-05T09:00:00+09:00')).toBe('2026-10-05T09:00:00+09:00')
  })
  it('小数秒は残す（.123Z を落とさない）。全部 0 の .000 は値が変わらないので落とす', () => {
    expect(normalizeDatetime('2026-10-05T09:00:00.123Z')).toBe('2026-10-05T09:00:00.123+00:00')
    expect(normalizeDatetime('2026-10-05T09:00:00.120+0900')).toBe('2026-10-05T09:00:00.120+09:00')
    expect(normalizeDatetime('2026-10-05T09:00:00.000000Z')).toBe('2026-10-05T09:00:00+00:00')
    expect(normalizeDatetime('2026-10-05 09:00:00.5')).toBe('2026-10-05T09:00:00.5+09:00')
  })
  it('時差が無いものは日本時間として読む', () => {
    expect(normalizeDatetime('2026/10/5 9:30')).toBe('2026-10-05T09:30:00+09:00')
    expect(normalizeDatetime('2026年10月5日')).toBe('2026-10-05T00:00:00+09:00')
  })
  it('読めない値はそのまま返す', () => {
    expect(normalizeDatetime('そのうち')).toBe('そのうち')
    expect(normalizeDatetime('2026/10/5 25:00')).toBe('2026/10/5 25:00')
  })
})

describe('losesNumberPrecision', () => {
  it.each([
    ['9007199254740993', true],
    ['9007199254740992', false],
    ['9007199254740991', false],
    ['-9007199254740993', true],
    ['12345678901234567890', true],
    ['1000000000000000000000', false],
    ['1,000,000', false],
    ['１２３', false],
    ['0.1', false],
    ['123456789012.345', false],
    // 16・17 桁でも、JavaScript が最短の表記で戻せる数（画面で保存できる数）は落ちない
    ['1234567890.123456', false],
    ['0.1234567890123456', false],
    ['0.3333333333333333', false],
    ['0.6666666666666666', false],
    ['0.30000000000000004', false],
    ['0.123456789012345', false],
    // 戻せない桁（Number にすると別の数になる）は落ちる
    ['0.33333333333333333', true],
    ['0.12345678901234567', true],
    ['3.14159265358979323846', true],
    ['1.50000000000000000000', false],
    ['+5', false],
    ['-0', false],
    ['.5', false],
    ['abc', false],
    ['', false],
  ])('%s → %s', (value, expected) => {
    expect(losesNumberPrecision(value)).toBe(expected)
  })

  it('書き出した数（指数表記なし）は、どれも取り込みで落ちない', () => {
    for (const n of [0.3333333333333333, 1 / 3, 2 / 3, 0.1 + 0.2, 1e-7, 1.5e-9, 1e21, -1.2345e25, 123456.789, Number.MAX_SAFE_INTEGER, 5e-324]) {
      expect(losesNumberPrecision(plainNumberText(n)), String(n)).toBe(false)
      expect(normalizeNumber(plainNumberText(n))).toBe(n)
    }
  })
})

describe('normalizeNumber', () => {
  it.each([
    ['1,200,000', 1200000],
    ['¥1,200,000', 1200000],
    ['￥３００円', 300],
    ['1200000円', 1200000],
    ['１２３', 123],
    ['-5', -5],
    ['−5', -5],
    ['12.5', 12.5],
    ['50%', 50],
    ['0', 0],
  ])('%s → %s', (input, expected) => {
    expect(normalizeNumber(input)).toBe(expected)
  })
  it('数に読めない値はそのまま返す', () => {
    expect(normalizeNumber('未定')).toBe('未定')
    expect(normalizeNumber('1.2.3')).toBe('1.2.3')
  })
})

describe('normalizeBoolean', () => {
  it.each(['true', 'TRUE', '1', 'はい', '○', '〇', 'yes'])('%s → true', (v) => {
    expect(normalizeBoolean(v)).toBe(true)
  })
  it.each(['false', 'FALSE', '0', 'いいえ', '×', 'no'])('%s → false', (v) => {
    expect(normalizeBoolean(v)).toBe(false)
  })
  it('読めない値はそのまま返す', () => {
    expect(normalizeBoolean('たぶん')).toBe('たぶん')
  })
})

describe('autoMapHeader（対応表の自動判定）', () => {
  it('SF の項目名（大文字小文字は無視）で判定する', () => {
    expect(autoMapHeader('Account', 'Name')).toEqual(fieldTarget('Name'))
    expect(autoMapHeader('Account', 'name')).toEqual(fieldTarget('Name'))
    expect(autoMapHeader('Account', 'BILLINGCITY')).toEqual(fieldTarget('BillingCity'))
    expect(autoMapHeader('Opportunity', 'Account.Name')).toEqual(fieldTarget('Account.Name'))
  })
  it('日本語ラベルで判定する', () => {
    expect(autoMapHeader('Account', '取引先名')).toEqual(fieldTarget('Name'))
    expect(autoMapHeader('Contact', '姓（フリガナ）')).toEqual(fieldTarget('LastNameKana__c'))
    expect(autoMapHeader('Opportunity', '完了予定日')).toEqual(fieldTarget('CloseDate'))
    expect(autoMapHeader('Task', '件名')).toEqual(fieldTarget('Subject'))
  })
  it('ToDo の相手のメールは、いまの見出しも、以前の見出し「責任者のメール」も Who.Email に割り当てる', () => {
    expect(autoMapHeader('Task', '責任者・リードのメール')).toEqual(fieldTarget('Who.Email'))
    expect(autoMapHeader('Task', '責任者のメール')).toEqual(fieldTarget('Who.Email'))
    expect(autoMapHeaders('Task', ['件名', '責任者のメール'])).toEqual([fieldTarget('Subject'), fieldTarget('Who.Email')])
    // 責任者の取り込みの「責任者のメール」は、これまでどおり Email
    expect(autoMapHeader('Contact', 'メール')).not.toEqual(SKIP_TARGET)
  })
  it('前後の空白と BOM は無視する', () => {
    expect(autoMapHeader('Account', ' Name ')).toEqual(fieldTarget('Name'))
    expect(autoMapHeader('Account', '﻿Id')).toEqual(fieldTarget('Id'))
  })
  it('読み取り専用の項目は取り込まない', () => {
    expect(autoMapHeader('Opportunity', 'IsClosed')).toEqual(SKIP_TARGET)
    expect(autoMapHeader('Lead', 'ConvertedDate')).toEqual(SKIP_TARGET)
    expect(autoMapHeader('Contact', 'Name')).toEqual(SKIP_TARGET)
    expect(autoMapHeader('Account', 'CreatedDate')).toEqual(SKIP_TARGET)
  })
  it('知らない見出しで __c で終わるものは、カスタム項目として保存する', () => {
    expect(autoMapHeader('Account', 'Region__c')).toEqual(CUSTOM_TARGET)
    expect(autoMapHeader('Account', 'region__C')).toEqual(CUSTOM_TARGET)
  })
  it('それ以外の知らない見出しは取り込まない', () => {
    expect(autoMapHeader('Account', 'Foo')).toEqual(SKIP_TARGET)
    expect(autoMapHeader('Account', '')).toEqual(SKIP_TARGET)
  })
  it('ほかの種類の項目は判定しない（Account に Company は無い）', () => {
    expect(autoMapHeader('Account', 'Company')).toEqual(SKIP_TARGET)
    expect(autoMapHeader('Lead', 'Company')).toEqual(fieldTarget('Company'))
  })
  it('見出しの配列を順に判定する', () => {
    expect(autoMapHeaders('Account', ['Id', 'Name', 'X__c', 'IsDeleted'])).toEqual([
      fieldTarget('Id'),
      fieldTarget('Name'),
      CUSTOM_TARGET,
      SKIP_TARGET,
    ])
  })
})

describe('convertRow: Id', () => {
  it('uuid は id、それ以外の空でない値は sf_id', () => {
    expect(convertAuto('Account', ['Id', 'Name'], [UUID, 'A'])).toEqual({ id: UUID, name: 'A' })
    expect(convertAuto('Account', ['Id', 'Name'], [UUID.toUpperCase(), 'A'])).toEqual({ id: UUID, name: 'A' })
    expect(convertAuto('Account', ['Id', 'Name'], ['0015g00000AbCdEAAV', 'A'])).toEqual({ sf_id: '0015g00000AbCdEAAV', name: 'A' })
  })
  it('空の Id は鍵ごと落とす', () => {
    expect(convertAuto('Account', ['Id', 'Name'], ['', 'A'])).toEqual({ name: 'A' })
  })
})

describe('convertRow: 空のセルと値の整え方', () => {
  it('空のセル・空白だけのセルは、鍵ごと落とす（既存の値を上書きしない）', () => {
    expect(convertAuto('Account', ['Name', 'Phone', 'Industry'], ['A', '', '  '])).toEqual({ name: 'A' })
  })
  it('文字は前後の空白を取る', () => {
    expect(convertAuto('Account', ['Name'], ['  株式会社A　'])).toEqual({ name: '株式会社A' })
  })
  it('日付・数値・真偽・日時を型に合わせて整える', () => {
    expect(
      convertAuto(
        'Opportunity',
        ['Name', 'Amount', 'CloseDate', 'Probability'],
        ['案件', '¥1,200,000', '2026/10/5', '50%']
      )
    ).toEqual({ name: '案件', amount: 1200000, close_date: '2026-10-05', probability: 50 })
    expect(convertAuto('Task', ['Subject', 'IsReminderSet', 'ReminderDateTime'], ['電話', 'はい', '2026/10/5 9:30'])).toEqual({
      subject: '電話',
      is_reminder_set: true,
      reminder_at: '2026-10-05T09:30:00+09:00',
    })
  })
  it('読めない日付・数値はそのまま送る（DB が行ごとに断る）', () => {
    expect(convertAuto('Opportunity', ['Name', 'Amount', 'CloseDate'], ['案件', '未定', '来月'])).toEqual({
      name: '案件',
      amount: '未定',
      close_date: '来月',
    })
  })
  it('全部空の行は空のオブジェクト', () => {
    expect(convertAuto('Account', ['Name', 'Phone'], ['', ''])).toEqual({})
  })
  it('セルが足りない行も読める', () => {
    expect(convertAuto('Account', ['Name', 'Phone'], ['A'])).toEqual({ name: 'A' })
  })
})

describe('convertRow: 担当（OwnerId）', () => {
  it('uuid なら owner_id', () => {
    expect(convertAuto('Account', ['Name', 'OwnerId'], ['A', UUID])).toEqual({ name: 'A', owner_id: UUID })
  })
  it('uuid でなければ custom_fields.OwnerId__orig に残す', () => {
    expect(convertAuto('Account', ['Name', 'OwnerId'], ['A', '0055g00000XyZ12AAB'])).toEqual({
      name: 'A',
      custom_fields: { OwnerId__orig: '0055g00000XyZ12AAB' },
    })
  })
})

describe('convertRow: 参照', () => {
  it('取引先: ParentId / Parent.Name → parent_ref', () => {
    expect(convertAuto('Account', ['Name', 'ParentId'], ['A', '0015g00000AbCdEAAV'])).toEqual({ name: 'A', parent_ref: '0015g00000AbCdEAAV' })
    expect(convertAuto('Account', ['Name', 'Parent.Name'], ['A', '親社'])).toEqual({ name: 'A', parent_ref: '親社' })
  })
  it('責任者・商談: AccountId / Account.Name → account_ref', () => {
    expect(convertAuto('Contact', ['LastName', 'AccountId'], ['山田', UUID])).toEqual({ last_name: '山田', account_ref: UUID })
    expect(convertAuto('Contact', ['LastName', 'Account.Name'], ['山田', '株式会社A'])).toEqual({ last_name: '山田', account_ref: '株式会社A' })
    expect(convertAuto('Opportunity', ['Name', 'AccountId'], ['案件', '0015g00000AbCdEAAV'])).toEqual({
      name: '案件',
      account_ref: '0015g00000AbCdEAAV',
    })
    expect(convertAuto('Opportunity', ['Name', 'Account.Name'], ['案件', '株式会社A'])).toEqual({ name: '案件', account_ref: '株式会社A' })
  })
  it('ToDo の WhatId: 先頭 006 は商談、それ以外は取引先', () => {
    expect(convertAuto('Task', ['Subject', 'WhatId'], ['電話', '0065g00000OppAAAZ'])).toEqual({
      subject: '電話',
      what_opportunity_ref: '0065g00000OppAAAZ',
    })
    expect(convertAuto('Task', ['Subject', 'WhatId'], ['電話', '0015g00000AbCdEAAV'])).toEqual({
      subject: '電話',
      what_account_ref: '0015g00000AbCdEAAV',
    })
  })
  it('ToDo の WhatId が uuid なら、先頭が 006 でも取引先として送る', () => {
    expect(convertAuto('Task', ['Subject', 'WhatId'], ['電話', '006a2c1e-5d34-4a52-9f0e-3c6a1d8e4b21'])).toEqual({
      subject: '電話',
      what_account_ref: '006a2c1e-5d34-4a52-9f0e-3c6a1d8e4b21',
    })
  })
  it('ToDo の WhoId: 先頭 00Q はリード、それ以外は責任者', () => {
    expect(convertAuto('Task', ['Subject', 'WhoId'], ['電話', '00Q5g00000LeadAAA'])).toEqual({
      subject: '電話',
      who_lead_ref: '00Q5g00000LeadAAA',
    })
    expect(convertAuto('Task', ['Subject', 'WhoId'], ['電話', '0035g00000ConAAAZ'])).toEqual({
      subject: '電話',
      who_contact_ref: '0035g00000ConAAAZ',
    })
  })
  it('ToDo の Account.Name / Opportunity.Name / Who.Email / Contact.Email', () => {
    expect(convertAuto('Task', ['Subject', 'Account.Name'], ['電話', '株式会社A'])).toEqual({ subject: '電話', what_account_ref: '株式会社A' })
    expect(convertAuto('Task', ['Subject', 'Opportunity.Name'], ['電話', '案件'])).toEqual({ subject: '電話', what_opportunity_ref: '案件' })
    expect(convertAuto('Task', ['Subject', 'Who.Email'], ['電話', 'a@example.com'])).toEqual({ subject: '電話', who_contact_ref: 'a@example.com' })
    expect(convertAuto('Task', ['Subject', 'Contact.Email'], ['電話', 'a@example.com'])).toEqual({ subject: '電話', who_contact_ref: 'a@example.com' })
  })
  it('同じ参照の鍵に当たる列が複数あるときは、先に出た空でない列を使う', () => {
    expect(convertAuto('Contact', ['LastName', 'AccountId', 'Account.Name'], ['山田', '', '株式会社A'])).toEqual({
      last_name: '山田',
      account_ref: '株式会社A',
    })
    expect(convertAuto('Contact', ['LastName', 'AccountId', 'Account.Name'], ['山田', UUID, '株式会社A'])).toEqual({
      last_name: '山田',
      account_ref: UUID,
    })
  })
})

describe('convertRow: カスタム項目と取り込まない列', () => {
  it('知らない __c の列は custom_fields へ（キーはそのまま）', () => {
    expect(convertAuto('Account', ['Name', 'Region__c', 'Rank__c'], ['A', '関東', ''])).toEqual({
      name: 'A',
      custom_fields: { Region__c: '関東' },
    })
  })
  it('画面で「カスタム項目として保存」を選んだ列も custom_fields へ', () => {
    const targets: MappingTarget[] = [fieldTarget('Name'), CUSTOM_TARGET]
    expect(convertRow('Account', ['Name', '地域'], ['A', '関東'], targets)).toEqual({
      name: 'A',
      custom_fields: { 地域: '関東' },
    })
  })
  it('「取り込まない」は落とす', () => {
    const targets: MappingTarget[] = [fieldTarget('Name'), SKIP_TARGET]
    expect(convertRow('Account', ['Name', 'Phone'], ['A', '03-0000'], targets)).toEqual({ name: 'A' })
  })
  it('OwnerId__orig と custom_fields が同時にあっても 1 つのオブジェクトにまとめる', () => {
    expect(convertAuto('Account', ['Name', 'OwnerId', 'Region__c'], ['A', '0055g00000XyZ12AAB', '関東'])).toEqual({
      name: 'A',
      custom_fields: { OwnerId__orig: '0055g00000XyZ12AAB', Region__c: '関東' },
    })
  })
  it('画面で別の項目に割り当て直せる（見出しが SF 名でなくても）', () => {
    const targets: MappingTarget[] = [fieldTarget('Name'), fieldTarget('Phone')]
    expect(convertRow('Account', ['会社', 'TEL'], ['A', '03-1111-2222'], targets)).toEqual({ name: 'A', phone: '03-1111-2222' })
  })
})

describe('convertRow: 定義のあるカスタム項目は、定義の型にして送る', () => {
  const def = (api_name: string, data_type: string, picklist_values: string[] = []) => ({
    api_name,
    label: api_name,
    data_type: data_type as never,
    picklist_values,
    sort_order: 1,
  })
  const defs = [
    def('Num__c', 'number'),
    def('Cur__c', 'currency'),
    def('Pct__c', 'percent'),
    def('Flag__c', 'checkbox'),
    def('Day__c', 'date'),
    def('At__c', 'datetime'),
    def('Pick__c', 'picklist', ['A', 'B 社']),
    def('Txt__c', 'text'),
  ]
  const row = (headers: string[], cells: string[]) => convertRow('Account', headers, cells, autoMapHeaders('Account', headers), defs)

  it('数の列の "42" は 42（数）で送る', () => {
    expect(row(['Name', 'Num__c'], ['A', '42'])).toEqual({ name: 'A', custom_fields: { Num__c: 42 } })
  })
  it('通貨・割合は、カンマ・円・% を除いて数にする', () => {
    expect(row(['Cur__c', 'Pct__c'], ['¥1,500,000', '33.3%'])).toEqual({ custom_fields: { Cur__c: 1500000, Pct__c: 33.3 } })
  })
  it('チェックは true / false / 1 / 0 を真偽にする', () => {
    expect(row(['Flag__c'], ['true'])).toEqual({ custom_fields: { Flag__c: true } })
    expect(row(['Flag__c'], ['0'])).toEqual({ custom_fields: { Flag__c: false } })
    expect(row(['Flag__c'], ['1'])).toEqual({ custom_fields: { Flag__c: true } })
  })
  it('日付は YYYY-MM-DD、日時は時差つきにそろえる', () => {
    expect(row(['Day__c', 'At__c'], ['2026/10/5', '2026-10-05T09:00:00.000+0000'])).toEqual({
      custom_fields: { Day__c: '2026-10-05', At__c: '2026-10-05T09:00:00+00:00' },
    })
  })
  it('文字・選択リストは文字のまま。見出しの大文字小文字が違っても、定義の API 名で送る', () => {
    expect(row(['TXT__c', 'pick__C'], ['x', 'B 社'])).toEqual({ custom_fields: { Txt__c: 'x', Pick__c: 'B 社' } })
  })
  it('定義の無い列は文字のまま（数に見えても変えない）', () => {
    expect(row(['Nodef__c'], ['42'])).toEqual({ custom_fields: { Nodef__c: '42' } })
  })
  it('定義を渡さなければ、今までどおり文字のまま', () => {
    expect(convertAuto('Account', ['Num__c'], ['42'])).toEqual({ custom_fields: { Num__c: '42' } })
  })
})

describe('convertRowChecked: 送る前に変えられないセルを行のエラーにする', () => {
  const defs = [
    { api_name: 'Num__c', label: '数', data_type: 'number' as const, picklist_values: [], sort_order: 1 },
    { api_name: 'Flag__c', label: 'フラグ', data_type: 'checkbox' as const, picklist_values: [], sort_order: 2 },
    { api_name: 'Day__c', label: '日', data_type: 'date' as const, picklist_values: [], sort_order: 3 },
    { api_name: 'Pick__c', label: '選択', data_type: 'picklist' as const, picklist_values: ['A', 'B'], sort_order: 4 },
  ]
  const check = (headers: string[], cells: string[]) =>
    convertRowChecked('Account', headers, cells, autoMapHeaders('Account', headers), defs)

  it('変えられたら、エラーは無い', () => {
    expect(check(['Num__c', 'Flag__c'], ['42', 'false'])).toEqual({ row: { custom_fields: { Num__c: 42, Flag__c: false } }, errors: [] })
  })
  it('数に読めないセルは、見出し・理由つきのエラー', () => {
    const r = check(['Num__c'], ['abc'])
    expect(r.errors).toEqual([{ header: 'Num__c', message: '数で渡してください' }])
  })
  it('真偽・日付・選択肢に合わないセルもエラー（複数あれば全部）', () => {
    const r = check(['Flag__c', 'Day__c', 'Pick__c'], ['たぶん', '2026-02-30', 'C'])
    expect(r.errors.map((e) => e.header)).toEqual(['Flag__c', 'Day__c', 'Pick__c'])
    expect(r.errors[2].message).toContain('選択肢')
  })
  it('空のセルは落とすので、エラーにしない', () => {
    expect(check(['Num__c'], ['']).errors).toEqual([])
  })
  it('数にすると桁が落ちる値は、行のエラーにする（9007199254740993 は 9007199254740992 になる）', () => {
    const r = check(['Num__c'], ['9007199254740993'])
    expect(r.errors).toHaveLength(1)
    expect(r.errors[0]).toMatchObject({ header: 'Num__c' })
    expect(r.errors[0].message).toContain('桁数が多く')
    expect(check(['Num__c'], ['0.33333333333333333']).errors).toHaveLength(1)
    // 画面で保存できる 16 桁の数は、書き出して取り込める
    expect(check(['Num__c'], ['0.3333333333333333']).row).toEqual({ custom_fields: { Num__c: 0.3333333333333333 } })
  })
  it('桁が落ちない値は、そのまま数にする', () => {
    expect(check(['Num__c'], ['9007199254740991'])).toEqual({ row: { custom_fields: { Num__c: 9007199254740991 } }, errors: [] })
    expect(check(['Num__c'], ['123456789012.345']).errors).toEqual([])
    expect(check(['Num__c'], ['1,234,567.50']).row).toEqual({ custom_fields: { Num__c: 1234567.5 } })
  })
  it('定義の無い列・標準の項目の読めない値は、エラーにしない（今までどおり DB が断る）', () => {
    const r = convertRowChecked('Account', ['Nodef__c', 'AnnualRevenue'], ['abc', 'abc'], autoMapHeaders('Account', ['Nodef__c', 'AnnualRevenue']), defs)
    expect(r.errors).toEqual([])
    expect(r.row).toMatchObject({ custom_fields: { Nodef__c: 'abc' }, annual_revenue: 'abc' })
  })
})

describe('convertRowChecked: 別のプロジェクトから移す（move）', () => {
  const OPP = '1b7a2c1e-5d34-4a52-9f0e-3c6a1d8e4b21'
  const CON = '3b7a2c1e-5d34-4a52-9f0e-3c6a1d8e4b21'
  const move = (headers: string[], cells: string[], defs: CustomDefs = []) => {
    const targets = skipUuidColumns(headers, autoMapHeaders('Task', headers))
    return convertRowChecked('Task', headers, cells, targets, defs, { move: true })
  }

  it('元の WhoId があるのに Who.Email が空なら、相手が外れるので行のエラー', () => {
    const r = move(['Subject', 'WhoId', 'Who.Type', 'Who.Email'], ['電話', CON, 'Contact', ''])
    expect(r.errors).toEqual([{ header: 'WhoId', message: expect.stringContaining('Who.Email'), kind: 'reference' }])
  })

  it('元の WhatId があるのに Account.Name・Opportunity.Name が両方空なら、行のエラー', () => {
    const r = move(['Subject', 'WhatId', 'What.Type', 'Account.Name', 'Opportunity.Name'], ['提案', OPP, 'Opportunity', '', ''])
    expect(r.errors).toEqual([{ header: 'WhatId', message: expect.stringContaining('Opportunity.Name'), kind: 'reference' }])
  })

  it('引き直す列に値があれば、エラーにしない', () => {
    const r = move(
      ['Subject', 'WhatId', 'What.Type', 'Opportunity.Name', 'WhoId', 'Who.Type', 'Who.Email'],
      ['提案', OPP, 'Opportunity', '商談A', CON, 'Lead', 'lead@example.com']
    )
    expect(r.errors).toEqual([])
    expect(r.row).toEqual({ subject: '提案', what_opportunity_ref: '商談A', who_lead_ref: 'lead@example.com' })
  })

  it('元の WhatId / WhoId がもともと空の行は、エラーにしない', () => {
    expect(move(['Subject', 'WhatId', 'WhoId', 'Who.Email'], ['メモ', '', '', '']).errors).toEqual([])
  })

  it('move でなければ（同じ space の取り込み）、これまでどおりエラーにしない', () => {
    const headers = ['Subject', 'WhoId', 'Who.Email']
    const r = convertRowChecked('Task', headers, ['電話', CON, ''], autoMapHeaders('Task', headers), [])
    expect(r.errors).toEqual([])
  })

  it('取引先は、元の ParentId があるのに Parent.Name が空なら、親が外れるので行のエラー', () => {
    const headers = ['Name', 'ParentId', 'Parent.Name']
    const targets = skipUuidColumns(headers, autoMapHeaders('Account', headers))
    const r = convertRowChecked('Account', headers, ['子会社', OPP, ''], targets, [], { move: true })
    expect(r.errors).toEqual([{ header: 'ParentId', message: expect.stringContaining('Parent.Name'), kind: 'reference' }])
    const ok = convertRowChecked('Account', headers, ['子会社', OPP, '親会社'], targets, [], { move: true })
    expect(ok.errors).toEqual([])
    expect(ok.row).toEqual({ name: '子会社', parent_ref: '親会社' })
    // 親がもともと無い行は出さない
    expect(convertRowChecked('Account', headers, ['親会社', '', ''], targets, [], { move: true }).errors).toEqual([])
  })

  it.each([
    ['Contact', ['LastName', 'AccountId', 'Account.Name'], ['山田', OPP, '']],
    ['Opportunity', ['Name', 'AccountId', 'Account.Name'], ['案件', OPP, '']],
  ] as const)('%s は、元の AccountId があるのに Account.Name が空なら、取引先が外れるので行のエラー', (sobject, headers, cells) => {
    const targets = skipUuidColumns(headers, autoMapHeaders(sobject, headers))
    const r = convertRowChecked(sobject, headers, cells, targets, [], { move: true })
    expect(r.errors).toEqual([{ header: 'AccountId', message: expect.stringContaining('Account.Name'), kind: 'reference' }])
    const filled: string[] = [...cells]
    filled[2] = '株式会社A'
    const ok = convertRowChecked(sobject, headers, filled, targets, [], { move: true })
    expect(ok.errors).toEqual([])
    expect(ok.row).toMatchObject({ account_ref: '株式会社A' })
    // move でなければ、これまでどおりエラーにしない
    expect(convertRowChecked(sobject, headers, cells, autoMapHeaders(sobject, headers), []).errors).toEqual([])
  })

  it('ToDo の参照のエラーにも、参照の印（kind）が付く。カスタム項目のエラーには付かない', () => {
    const r = move(['Subject', 'WhoId', 'Who.Email'], ['電話', CON, ''])
    expect(r.errors[0].kind).toBe('reference')
    const headers = ['Name', 'Memo__c']
    const custom = convertRowChecked('Account', headers, ['A社', 'メモ'], autoMapHeaders('Account', headers), [], { move: true })
    expect(custom.errors[0].kind).toBeUndefined()
  })

  it('移す先に定義の無い __c 列に値がある行は、行のエラー（値が空なら出さない）', () => {
    const headers = ['Name', 'Rank__c', 'Memo__c']
    const targets = autoMapHeaders('Account', headers)
    const defs: CustomDefs = [{ api_name: 'Rank__c', label: 'R', data_type: 'text', picklist_values: [], sort_order: 1 }]
    const r = convertRowChecked('Account', headers, ['A社', 'S', 'メモ'], targets, defs, { move: true })
    expect(r.errors).toEqual([{ header: 'Memo__c', message: MOVE_NO_DEFINITION_MESSAGE }])
    expect(convertRowChecked('Account', headers, ['A社', 'S', ''], targets, defs, { move: true }).errors).toEqual([])
    // 同じ space の取り込みは変えない
    expect(convertRowChecked('Account', headers, ['A社', 'S', 'メモ'], targets, defs).errors).toEqual([])
  })
})

describe('convertRows', () => {
  it('行ごとに変換する', () => {
    const headers = ['Name', 'Phone']
    const targets = autoMapHeaders('Account', headers)
    expect(
      convertRows('Account', headers, [['A', '1'], ['B', '2']], targets)
    ).toEqual([
      { name: 'A', phone: '1' },
      { name: 'B', phone: '2' },
    ])
  })
})

describe('全項目: 出力の鍵が DB の許可リストに入る', () => {
  function allowList(): Record<string, { cols: string[]; refs: string[] }> {
    const sql = readFileSync(path.resolve(process.cwd(), 'supabase/migrations/20261206102008_crm_import.sql'), 'utf8')
    const out: Record<string, { cols: string[]; refs: string[] }> = {}
    const re = /when '(\w+)' then\s+v_table := '(\w+)';\s+v_cols := array\[([\s\S]*?)\];\s+v_refs := array\[([\s\S]*?)\]/g
    const names = (s: string) => Array.from(s.matchAll(/'(\w+)'/g)).map((m) => m[1])
    for (const m of sql.matchAll(re)) out[m[1]] = { cols: names(m[3]), refs: names(m[4]) }
    return out
  }
  const sample: Record<string, string> = {
    text: 'x',
    number: '10',
    date: '2026/10/5',
    datetime: '2026/10/5 9:00',
    boolean: 'はい',
    ref: 'x',
  }
  it.each(SF_OBJECT_NAMES.map((n) => [n]))('%s', (name) => {
    const allowed = new Set([...allowList()[name].cols, ...allowList()[name].refs, 'id', 'sf_id', 'custom_fields'])
    for (const field of SF_SCHEMAS[name].fields) {
      // 種類の列は WhatId / WhoId の行き先を決めるだけで、行には何も載せない
      if (field.column === 'what_type' || field.column === 'who_type') continue
      const value = field.sf === 'Id' || field.sf === 'OwnerId' ? UUID : sample[field.type]
      const row = convertRow(name, [field.sf], [value], [fieldTarget(field.sf)])
      expect(Object.keys(row).length, `${name}.${field.sf}`).toBeGreaterThan(0)
      for (const key of Object.keys(row)) expect(allowed.has(key), `${name}.${field.sf} → ${key}`).toBe(true)
    }
  })
})

describe('CSV インジェクション対策の取り込み側（書き出しで付けた先頭の \' を外す）', () => {
  it.each([
    ["'=1+1", '=1+1'],
    ["'+81-3", '+81-3'],
    ["'-5", '-5'],
    ["'@a", '@a'],
    ["'\tx", '\tx'],
    ["'\rx", '\rx'],
    ["''=x", "'=x"],
    ["'''-x", "''-x"],
  ])('%j → %j', (input, expected) => {
    expect(unescapeCsvInjection(input)).toBe(expected)
  })

  it('それ以外の \' で始まる値・ふつうの値は変えない', () => {
    expect(unescapeCsvInjection("'abc")).toBe("'abc")
    expect(unescapeCsvInjection("'")).toBe("'")
    expect(unescapeCsvInjection('=1')).toBe('=1')
    expect(unescapeCsvInjection('')).toBe('')
  })

  it('標準の項目・参照・カスタム項目（定義あり・なし）のどのセルでも外す', () => {
    const headers = ['Name', 'Account.Name', 'Memo__c', 'Seat__c']
    const row = convertRowChecked(
      'Opportunity',
      headers,
      ["'=名前", "'-取引先", "'+メモ", "'-3"],
      autoMapHeaders('Opportunity', headers),
      [{ api_name: 'Seat__c', label: 'S', data_type: 'text', picklist_values: [], sort_order: 1 }]
    )
    expect(row.row).toEqual({
      name: '=名前',
      account_ref: '-取引先',
      custom_fields: { Memo__c: '+メモ', Seat__c: '-3' },
    })
  })

  it('先頭の空白を取ったあとで判定する', () => {
    expect(convertAuto('Account', ['Name'], ["  '=x  "])).toEqual({ name: '=x' })
  })
})

describe('Task の関連先・相手の種類（What.Type / Who.Type）', () => {
  const OPP = '1b7a2c1e-5d34-4a52-9f0e-3c6a1d8e4b21'
  const LEAD = '2b7a2c1e-5d34-4a52-9f0e-3c6a1d8e4b21'
  it('WhatId の uuid は What.Type で商談か取引先かを決める（列が右にあっても効く）', () => {
    expect(convertAuto('Task', ['WhatId', 'What.Type'], [OPP, 'Opportunity'])).toEqual({ what_opportunity_ref: OPP })
    expect(convertAuto('Task', ['WhatId', 'What.Type'], [OPP, 'Account'])).toEqual({ what_account_ref: OPP })
    expect(convertAuto('Task', ['What.Type', 'WhatId'], ['opportunity', OPP])).toEqual({ what_opportunity_ref: OPP })
  })

  it('WhoId の uuid は Who.Type でリードか責任者かを決める', () => {
    expect(convertAuto('Task', ['WhoId', 'Who.Type'], [LEAD, 'Lead'])).toEqual({ who_lead_ref: LEAD })
    expect(convertAuto('Task', ['WhoId', 'Who.Type'], [LEAD, 'Contact'])).toEqual({ who_contact_ref: LEAD })
  })

  it('Who.Type がリードなら、Who.Email のメールはリードを探す', () => {
    expect(convertAuto('Task', ['Who.Type', 'Who.Email'], ['Lead', 'l@example.com'])).toEqual({ who_lead_ref: 'l@example.com' })
    expect(convertAuto('Task', ['Who.Type', 'Who.Email'], ['Contact', 'c@example.com'])).toEqual({ who_contact_ref: 'c@example.com' })
    expect(convertAuto('Task', ['Who.Email'], ['c@example.com'])).toEqual({ who_contact_ref: 'c@example.com' })
  })

  it('種類の列が無いときは、これまでどおり SF の Id の先頭の文字で分ける', () => {
    expect(convertAuto('Task', ['WhatId', 'WhoId'], ['0065g00000OppAAAZ', '00Q5g00000LeadAAA'])).toEqual({
      what_opportunity_ref: '0065g00000OppAAAZ',
      who_lead_ref: '00Q5g00000LeadAAA',
    })
  })

  it('種類の列だけでは行に何も載らない', () => {
    expect(convertAuto('Task', ['What.Type', 'Who.Type'], ['Account', 'Lead'])).toEqual({})
  })
})

describe('見出しの先頭の \' を外す（書き出しが見出しにも付ける）', () => {
  it('定義の無い __c の鍵が元に戻る', () => {
    const headers = ["'=x__c"]
    expect(convertRow('Account', headers, ['v'], autoMapHeaders('Account', headers))).toEqual({ custom_fields: { '=x__c': 'v' } })
  })
})

describe('全角の記号・先頭の改行の取り込み側', () => {
  it.each([
    ["'＝1", '＝1'],
    ["'＋81", '＋81'],
    ["'－5", '－5'],
    ["'＠a", '＠a'],
    ["'\nx", '\nx'],
  ])('%j → %j', (input, expected) => {
    expect(unescapeCsvInjection(input)).toBe(expected)
  })
})

describe('TaskAppSfId（書き出しの sf_id の列）と SfId__c', () => {
  it('TaskAppSfId は外部 ID（sf_id）の項目に対応づける（大文字小文字は無視）', () => {
    expect(autoMapHeaders('Account', ['Id', 'TaskAppSfId'])).toEqual([fieldTarget('Id'), SFID_TARGET])
    expect(autoMapHeaders('Account', ['Name', 'taskappsfid'])).toEqual([fieldTarget('Name'), SFID_TARGET])
  })

  it('値が uuid の形でも sf_id に入れ、id には入れない（MCP は uuid の形の sf_id も保存できる）', () => {
    expect(convertAuto('Account', ['TaskAppSfId'], [UUID])).toEqual({ sf_id: UUID })
    // 同じ space（Id の列もある）: Id の uuid は id、TaskAppSfId の uuid の形は sf_id。列の並びに左右されない
    const other = '1c8b3d2f-6e45-4b63-8a1f-4d7b2e9f5c32'
    expect(convertAuto('Account', ['Id', 'TaskAppSfId'], [UUID, other])).toEqual({ id: UUID, sf_id: other })
    expect(convertAuto('Account', ['TaskAppSfId', 'Id'], [other, UUID])).toEqual({ id: UUID, sf_id: other })
    // 別のプロジェクトから移す（Id の列は取り込まない）: 移行先の内部 id と一致しても id にならない
    const headers = ['Id', 'Name', 'TaskAppSfId']
    const moved = convertRow('Account', headers, [UUID, 'A社', UUID], skipUuidColumns(headers, autoMapHeaders('Account', headers)))
    expect(moved).toEqual({ name: 'A社', sf_id: UUID })
    expect(moved).not.toHaveProperty('id')
  })

  it('SF の通常の Id 列（uuid でない値）は、これまでどおり sf_id になる。uuid の値は id', () => {
    expect(convertAuto('Account', ['Id'], ['0015g00000AbCdEAAV'])).toEqual({ sf_id: '0015g00000AbCdEAAV' })
    expect(convertAuto('Account', ['Id'], [UUID])).toEqual({ id: UUID })
  })

  it('SfId__c は Id 列の有無にかかわらず、これまでどおり常にカスタム項目（sf_id として照合に使わない）', () => {
    expect(autoMapHeader('Account', 'SfId__c')).toEqual(CUSTOM_TARGET)
    expect(autoMapHeaders('Account', ['Name', 'SfId__c'])).toEqual([fieldTarget('Name'), CUSTOM_TARGET])
    expect(autoMapHeaders('Account', ['Id', 'SfId__c'])).toEqual([fieldTarget('Id'), CUSTOM_TARGET])
    const row = convertAuto('Account', ['Id', 'Name', 'SfId__c'], [UUID, 'A社', 'x'])
    expect(row).toEqual({ id: UUID, name: 'A社', custom_fields: { SfId__c: 'x' } })
    expect(row).not.toHaveProperty('sf_id')
  })

  it('移すモードで Id 列を外しても TaskAppSfId は残り、SfId__c はカスタム項目のまま。オフに戻した（自動の対応をやり直した）ときも同じ', () => {
    const headers = ['Id', 'Name', 'TaskAppSfId', 'SfId__c']
    const auto = autoMapHeaders('Account', headers)
    expect(skipUuidColumns(headers, auto)).toEqual([SKIP_TARGET, fieldTarget('Name'), SFID_TARGET, CUSTOM_TARGET])
    expect(autoMapHeaders('Account', headers)).toEqual([fieldTarget('Id'), fieldTarget('Name'), SFID_TARGET, CUSTOM_TARGET])
  })

  it('移すときの SfId__c（予約名なので定義を作れない）は、見出しを変えて定義を作るよう案内する。予約されていない名前には従来の案内', () => {
    const headers = ['Name', 'SfId__c', 'Memo__c']
    const r = convertRowChecked('Account', headers, ['A社', 'x', 'メモ'], autoMapHeaders('Account', headers), [], { move: true })
    expect(r.errors).toEqual([
      { header: 'SfId__c', message: MOVE_RESERVED_NAME_MESSAGE },
      { header: 'Memo__c', message: MOVE_NO_DEFINITION_MESSAGE },
    ])
    expect(MOVE_RESERVED_NAME_MESSAGE).toContain('予約されていない API 名に変え')
    expect(MOVE_RESERVED_NAME_MESSAGE).not.toContain('先に設定で作って')
  })
})

describe('skipUuidColumns（別のプロジェクトから移す）', () => {
  it('Id と、uuid の参照列（ParentId / AccountId / WhatId / WhoId）を「取り込まない」にする。名前の列・TaskAppSfId・OwnerId は残す', () => {
    const headers = ['Id', 'Name', 'ParentId', 'Parent.Name', 'TaskAppSfId', 'OwnerId', 'Memo__c']
    const targets = autoMapHeaders('Account', headers)
    expect(skipUuidColumns(headers, targets)).toEqual([
      SKIP_TARGET,
      fieldTarget('Name'),
      SKIP_TARGET,
      fieldTarget('Parent.Name'),
      SFID_TARGET,
      fieldTarget('OwnerId'),
      CUSTOM_TARGET,
    ])
  })

  it('商談の責任者の ContactId / OpportunityId も対象にする（見出しで判定する）', () => {
    const headers = ['ContactId', 'OpportunityId']
    const targets = [fieldTarget('ContactId'), fieldTarget('OpportunityId')]
    expect(skipUuidColumns(headers, targets)).toEqual([SKIP_TARGET, SKIP_TARGET])
  })

  it('大文字小文字・前後の空白・BOM は無視し、Task の WhatId / WhoId も対象', () => {
    const headers = ['﻿ id ', 'ACCOUNTID', 'WhatId', 'whoid']
    expect(skipUuidColumns(headers, autoMapHeaders('Task', headers))).toEqual([SKIP_TARGET, SKIP_TARGET, SKIP_TARGET, SKIP_TARGET])
  })

  it('もとの配列は書き換えない。オフに戻すときは autoMapHeaders をやり直す', () => {
    const headers = ['Id', 'Name']
    const targets = autoMapHeaders('Account', headers)
    skipUuidColumns(headers, targets)
    expect(targets).toEqual([fieldTarget('Id'), fieldTarget('Name')])
  })

  it('移した結果、行は新規になり、名前の列で結ばれる', () => {
    const headers = ['Id', 'AccountId', 'Account.Name', 'LastName']
    const targets = skipUuidColumns(headers, autoMapHeaders('Contact', headers))
    expect(convertRow('Contact', headers, [UUID, UUID, '株式会社A', '山田'], targets)).toEqual({
      account_ref: '株式会社A',
      last_name: '山田',
    })
  })
})
