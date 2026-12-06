import { describe, it, expect } from 'vitest'
import { parseCsv } from '@/lib/crm/csv'
import { toCsv, escapeCsvInjection, crmExportFileName } from '@/lib/crm/sf/toCsv'
import { autoMapHeaders, convertRows } from '@/lib/crm/sf/fromSf'
import type { CustomFieldDefShape } from '@/lib/crm/customFields'
import type { SfObjectName } from '@/lib/crm/sf/schema'

/**
 * CSV の書き出し。書き出したものを取り込み側（parseCsv → autoMapHeaders → convertRows）に通すと、
 * 元の行と同じ値（id・参照の uuid・カスタム項目・日付）に戻る。
 */

const BOM = '﻿'
const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

const ACC1 = U(1)
const ACC2 = U(2)
const CON1 = U(11)
const OPP1 = U(21)
const LEAD1 = U(31)
const OWNER = U(91)

/** 書き出した文字列を、取り込み側と同じ道で行に戻す */
function roundTrip(
  sobject: SfObjectName,
  rows: readonly object[],
  options: Parameters<typeof toCsv>[2] = {},
  defs?: readonly CustomFieldDefShape[]
) {
  const text = toCsv(sobject, rows, options)
  const [headers, ...cells] = parseCsv(text)
  const targets = autoMapHeaders(sobject, headers)
  return { text, headers, cells, imported: convertRows(sobject, headers, cells, targets, defs) }
}

const def = (api_name: string, data_type: CustomFieldDefShape['data_type'], sort_order = 1): CustomFieldDefShape => ({
  api_name,
  label: api_name,
  data_type,
  picklist_values: [],
  sort_order,
})

describe('toCsv の形式', () => {
  it('先頭に BOM、改行は CRLF、末尾も CRLF', () => {
    const text = toCsv('Account', [{ id: ACC1, name: '株式会社A' }])
    expect(text.startsWith(BOM)).toBe(true)
    expect(text.endsWith('\r\n')).toBe(true)
    expect(text.slice(1).split('\r\n')).toHaveLength(3) // 見出し・1 行・末尾の空
    expect(text).not.toMatch(/[^\r]\n/)
  })

  it('カンマ・改行・引用符を含むセルは引用符で囲み、" は "" にする（RFC 4180）', () => {
    const text = toCsv('Account', [{ id: ACC1, name: 'A,B', description: '1 行目\n"2 行目"' }])
    expect(text).toContain('"A,B"')
    expect(text).toContain('"1 行目\n""2 行目"""')
    const [headers, row] = parseCsv(text)
    expect(row[headers.indexOf('Name')]).toBe('A,B')
    expect(row[headers.indexOf('Description')]).toBe('1 行目\n"2 行目"')
  })

  it('0 件でも見出しだけの CSV になる', () => {
    const [headers, ...rows] = parseCsv(toCsv('Lead', []))
    expect(headers[0]).toBe('Id')
    expect(rows).toHaveLength(0)
  })

  it('列は Id → 書ける項目 → 名前の列 → SfId__c → カスタム項目の順。取り込めない読み取り専用の項目は出さない。uuid の列は名前の列より左', () => {
    const [headers] = parseCsv(
      toCsv('Contact', [{ id: CON1, last_name: '山田', account_id: ACC1, sf_id: '003xx', custom_fields: { Rank__c: 'A' } }])
    )
    expect(headers[0]).toBe('Id')
    expect(headers).toContain('LastName')
    expect(headers).not.toContain('CreatedDate')
    expect(headers).not.toContain('LastModifiedDate')
    expect(headers.indexOf('AccountId')).toBeLessThan(headers.indexOf('Account.Name'))
    expect(headers.slice(-2)).toEqual(['SfId__c', 'Rank__c'])
  })

  it('日付は YYYY-MM-DD、日時は ISO の UTC、真偽は true / false', () => {
    const [headers, row] = parseCsv(
      toCsv('Task', [
        {
          id: U(41),
          sobject: 'Task',
          subject: 'ToDo',
          activity_date: '2026-10-05',
          reminder_at: '2026-10-05T09:00:00+09:00',
          is_reminder_set: true,
          is_closed: false,
          created_at: '2026-10-01T00:00:00+00:00',
        },
      ])
    )
    expect(row[headers.indexOf('ActivityDate')]).toBe('2026-10-05')
    expect(row[headers.indexOf('ReminderDateTime')]).toBe('2026-10-05T00:00:00.000Z')
    expect(row[headers.indexOf('IsReminderSet')]).toBe('true')
    // 読み取り専用の項目（取り込めない）は出さない
    expect(headers).not.toContain('IsClosed')
    expect(headers).not.toContain('CreatedDate')
  })
})

describe('CSV インジェクション対策', () => {
  it.each(['=1+1', '+81-3-0000-0000', '-5', '@SUM(A1)', '\tx', '\rx'])('「%s」で始まる文字列には先頭に \' を付ける', (value) => {
    expect(escapeCsvInjection(value)).toBe(`'${value}`)
  })

  it('\' を挟んでそれらの文字が続くときも付ける（取り込み側が 1 つ外しても元に戻るように）', () => {
    expect(escapeCsvInjection("'=x")).toBe("''=x")
    expect(escapeCsvInjection("''-x")).toBe("'''-x")
  })

  it('ふつうの文字列と、\' の後ろがそれ以外の文字列はそのまま', () => {
    expect(escapeCsvInjection('株式会社')).toBe('株式会社')
    expect(escapeCsvInjection("'abc")).toBe("'abc")
    expect(escapeCsvInjection('')).toBe('')
  })

  it('セルに出す文字列は付け、number 型の数値（負の数も）はそのまま出す', () => {
    const [headers, row] = parseCsv(
      toCsv('Opportunity', [{ id: U(51), name: '=HYPERLINK("x")', amount: '-1500.5', probability: 10, description: '+81 3' }])
    )
    expect(row[headers.indexOf('Name')]).toBe(`'=HYPERLINK("x")`)
    expect(row[headers.indexOf('Amount')]).toBe('-1500.5')
    expect(row[headers.indexOf('Probability')]).toBe('10')
    expect(row[headers.indexOf('Description')]).toBe("'+81 3")
  })

  it('カスタム項目の文字列にも付け、数値には付けない', () => {
    const [headers, row] = parseCsv(toCsv('Account', [{ id: ACC1, name: 'A', custom_fields: { Memo__c: '-メモ', Score__c: -3 } }]))
    expect(row[headers.indexOf('Memo__c')]).toBe("'-メモ")
    expect(row[headers.indexOf('Score__c')]).toBe('-3')
  })

  it('取り込み直すと、付けた \' が外れて元の値に戻る', () => {
    const rows = [
      { id: ACC1, name: '=cmd', phone: '+81-3-1234-5678', description: "'=本当に \' で始まる", annual_revenue: '-100' },
    ]
    const { imported } = roundTrip('Account', rows)
    expect(imported[0]).toMatchObject({
      id: ACC1,
      name: '=cmd',
      phone: '+81-3-1234-5678',
      description: "'=本当に ' で始まる",
      annual_revenue: -100,
    })
  })
})

describe('往復（書き出し → 取り込み側の変換）', () => {
  it('Account: id・親取引先の uuid・担当・日時・数値・カスタム項目・SfId__c が戻る。親の名前の列も出る', () => {
    const rows = [
      {
        id: ACC1,
        name: '親会社',
        parent_id: null,
        owner_id: OWNER,
        annual_revenue: '1000000',
        archived_at: '2026-10-05T09:00:00+00:00',
        sf_id: '001xx0000000001',
        custom_fields: { Rank__c: 'A', Score__c: 7, Active__c: true },
      },
      { id: ACC2, name: '子会社', parent_id: ACC1, custom_fields: {} },
    ]
    const defs = [def('Rank__c', 'text', 1), def('Score__c', 'number', 2), def('Active__c', 'checkbox', 3)]
    const { headers, cells, imported } = roundTrip(
      'Account',
      rows,
      { defs, lookups: { accountNameById: new Map([[ACC1, '親会社']]) } },
      defs
    )
    expect(headers.indexOf('ParentId')).toBeLessThan(headers.indexOf('Parent.Name'))
    expect(cells[1][headers.indexOf('Parent.Name')]).toBe('親会社')
    expect(imported[0]).toEqual({
      id: ACC1,
      name: '親会社',
      owner_id: OWNER,
      annual_revenue: 1000000,
      archived_at: '2026-10-05T09:00:00+00:00',
      sf_id: '001xx0000000001',
      custom_fields: { Rank__c: 'A', Score__c: 7, Active__c: true },
    })
    // uuid の列が先なので、名前の列があっても親は uuid で結ばれる
    expect(imported[1]).toEqual({ id: ACC2, name: '子会社', parent_ref: ACC1 })
  })

  it('Contact: 取引先の uuid（AccountId）と名前（Account.Name）の両方が出て、uuid が使われる', () => {
    const rows = [{ id: CON1, last_name: '山田', first_name: '太郎', email: 'y@example.com', account_id: ACC1, owner_id: OWNER, name: '山田 太郎' }]
    const { headers, cells, imported } = roundTrip('Contact', rows, { lookups: { accountNameById: new Map([[ACC1, '株式会社A']]) } })
    expect(cells[0][headers.indexOf('Account.Name')]).toBe('株式会社A')
    expect(imported[0]).toEqual({
      id: CON1,
      last_name: '山田',
      first_name: '太郎',
      email: 'y@example.com',
      account_ref: ACC1,
      owner_id: OWNER,
    })
  })

  it('Opportunity: 取引先の uuid・金額・完了予定日・カスタム項目（日付・数）が戻る', () => {
    const rows = [
      {
        id: OPP1,
        name: '商談A',
        account_id: ACC1,
        stage_name: 'Prospecting',
        amount: '1200000',
        close_date: '2026-12-31',
        probability: 50,
        custom_fields: { Due__c: '2026-11-30', Seats__c: 12 },
      },
    ]
    const defs = [def('Due__c', 'date', 1), def('Seats__c', 'number', 2)]
    const { imported } = roundTrip('Opportunity', rows, { defs, lookups: { accountNameById: new Map([[ACC1, '株式会社A']]) } }, defs)
    expect(imported[0]).toEqual({
      id: OPP1,
      name: '商談A',
      account_ref: ACC1,
      stage_name: 'Prospecting',
      amount: 1200000,
      close_date: '2026-12-31',
      probability: 50,
      custom_fields: { Due__c: '2026-11-30', Seats__c: 12 },
    })
  })

  it('Lead: 標準の項目・カスタム項目・日付が戻る', () => {
    const rows = [
      {
        id: LEAD1,
        last_name: '佐藤',
        company: '株式会社B',
        email: 's@example.com',
        status: 'Open',
        number_of_employees: 30,
        owner_id: OWNER,
        custom_fields: { Memo__c: 'メモ,カンマ\n改行' },
      },
    ]
    const { imported } = roundTrip('Lead', rows)
    expect(imported[0]).toEqual({
      id: LEAD1,
      last_name: '佐藤',
      company: '株式会社B',
      email: 's@example.com',
      status: 'Open',
      number_of_employees: 30,
      owner_id: OWNER,
      custom_fields: { Memo__c: 'メモ,カンマ\n改行' },
    })
  })

  it('Task: 関連先が取引先なら WhatId と Account.Name、責任者なら WhoId と Who.Email が出て、uuid が使われる', () => {
    const rows = [
      {
        id: U(41),
        sobject: 'Task',
        subject: '電話する',
        activity_date: '2026-10-05',
        status: 'NotStarted',
        what_account_id: ACC1,
        who_contact_id: CON1,
        owner_id: OWNER,
        is_reminder_set: true,
        reminder_at: '2026-10-05T00:00:00+00:00',
        custom_fields: { Memo__c: '要確認' },
      },
    ]
    const { headers, cells, imported } = roundTrip('Task', rows, {
      lookups: { accountNameById: new Map([[ACC1, '株式会社A']]), contactEmailById: new Map([[CON1, 'y@example.com']]) },
    })
    expect(headers.indexOf('WhatId')).toBeLessThan(headers.indexOf('Account.Name'))
    expect(headers.indexOf('WhoId')).toBeLessThan(headers.indexOf('Who.Email'))
    expect(cells[0][headers.indexOf('Account.Name')]).toBe('株式会社A')
    expect(cells[0][headers.indexOf('Opportunity.Name')]).toBe('')
    expect(cells[0][headers.indexOf('Who.Email')]).toBe('y@example.com')
    expect(imported[0]).toEqual({
      id: U(41),
      subject: '電話する',
      activity_date: '2026-10-05',
      status: 'NotStarted',
      what_account_ref: ACC1,
      who_contact_ref: CON1,
      owner_id: OWNER,
      is_reminder_set: true,
      reminder_at: '2026-10-05T00:00:00+00:00',
      custom_fields: { Memo__c: '要確認' },
    })
  })

  it('Task: 関連先が商談なら Opportunity.Name だけを出す（WhatId の uuid は取引先として読まれて失敗するため出さない）', () => {
    const rows = [{ id: U(42), sobject: 'Task', subject: '提案', what_opportunity_id: OPP1, account_id: ACC1 }]
    const { headers, cells, imported } = roundTrip('Task', rows, { lookups: { opportunityNameById: new Map([[OPP1, '商談A']]) } })
    expect(cells[0][headers.indexOf('WhatId')]).toBe('')
    expect(cells[0][headers.indexOf('Account.Name')]).toBe('')
    expect(cells[0][headers.indexOf('Opportunity.Name')]).toBe('商談A')
    expect(imported[0]).toEqual({ id: U(42), subject: '提案', what_opportunity_ref: '商談A' })
  })

  it('Task: 相手がリードのときは WhoId を出さない（取り込みは責任者として探して失敗するため）', () => {
    const rows = [{ id: U(43), sobject: 'Task', subject: 'リードに連絡', who_lead_id: LEAD1 }]
    const { headers, cells, imported } = roundTrip('Task', rows)
    expect(cells[0][headers.indexOf('WhoId')]).toBe('')
    expect(cells[0][headers.indexOf('Who.Email')]).toBe('')
    expect(imported[0]).toEqual({ id: U(43), subject: 'リードに連絡' })
  })

  it('参照先の名前が引けなければ、名前の列は空（uuid の列は出る）', () => {
    const { headers, cells, imported } = roundTrip('Contact', [{ id: CON1, last_name: '山田', account_id: ACC1 }])
    expect(cells[0][headers.indexOf('AccountId')]).toBe(ACC1)
    expect(cells[0][headers.indexOf('Account.Name')]).toBe('')
    expect(imported[0].account_ref).toBe(ACC1)
  })
})

describe('カスタム項目の列', () => {
  it('定義のある項目は、行に値が無くても列を出し（定義の並び）、定義の無い __c の鍵は後ろに足す', () => {
    const defs = [def('B__c', 'text', 2), def('A__c', 'text', 1)]
    const [headers, row] = parseCsv(
      toCsv('Account', [{ id: ACC1, name: 'A', custom_fields: { Z__c: 'z', B__c: 'b', note: 'x' } }], { defs })
    )
    expect(headers.slice(-4)).toEqual(['SfId__c', 'A__c', 'B__c', 'Z__c'])
    expect(row[headers.indexOf('A__c')]).toBe('')
    expect(row[headers.indexOf('B__c')]).toBe('b')
    expect(row[headers.indexOf('Z__c')]).toBe('z')
    expect(headers).not.toContain('note')
  })

  it('綴りの大文字小文字が違う鍵も、定義の列に入れる', () => {
    const [headers, row] = parseCsv(toCsv('Account', [{ id: ACC1, name: 'A', custom_fields: { rank__c: 'A' } }], { defs: [def('Rank__c', 'text')] }))
    expect(headers.filter((h) => h.toLowerCase() === 'rank__c')).toEqual(['Rank__c'])
    expect(row[headers.indexOf('Rank__c')]).toBe('A')
  })
})

describe('ファイル名', () => {
  it('crm-<種類の英名の小文字>-<YYYYMMDD-HHmm>.csv（ローカル時刻）', () => {
    const at = new Date(2026, 11, 6, 9, 5)
    expect(crmExportFileName('Account', at)).toBe('crm-account-20261206-0905.csv')
    expect(crmExportFileName('Opportunity', at)).toBe('crm-opportunity-20261206-0905.csv')
    expect(crmExportFileName('Task', at)).toBe('crm-task-20261206-0905.csv')
  })
})
