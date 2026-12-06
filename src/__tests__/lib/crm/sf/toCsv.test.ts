import { describe, it, expect } from 'vitest'
import { parseCsv } from '@/lib/crm/csv'
import { toCsv, escapeCsvInjection, crmExportFileName, exportCsvFiles } from '@/lib/crm/sf/toCsv'
import { autoMapHeaders, convertRows, skipUuidColumns } from '@/lib/crm/sf/fromSf'
import { IMPORT_MAX_ROWS } from '@/lib/crm/sf/importResult'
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

  it('列は Id → 書ける項目 → 名前の列 → TaskAppSfId → カスタム項目の順。取り込めない読み取り専用の項目は出さない。uuid の列は名前の列より左', () => {
    const [headers] = parseCsv(
      toCsv('Contact', [{ id: CON1, last_name: '山田', account_id: ACC1, sf_id: '003xx', custom_fields: { Rank__c: 'A' } }])
    )
    expect(headers[0]).toBe('Id')
    expect(headers).toContain('LastName')
    expect(headers).not.toContain('CreatedDate')
    expect(headers).not.toContain('LastModifiedDate')
    expect(headers.indexOf('AccountId')).toBeLessThan(headers.indexOf('Account.Name'))
    expect(headers.slice(-2)).toEqual(['TaskAppSfId', 'Rank__c'])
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
  it('Account: id・親取引先の uuid・担当・日時・数値・カスタム項目・sf_id が戻る。親の名前の列も出る', () => {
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
    expect(cells[0][headers.indexOf('WhatId')]).toBe(ACC1)
    expect(cells[0][headers.indexOf('What.Type')]).toBe('Account')
    expect(cells[0][headers.indexOf('WhoId')]).toBe(CON1)
    expect(cells[0][headers.indexOf('Who.Type')]).toBe('Contact')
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

  it('Task: 関連先が商談なら WhatId に商談の uuid・What.Type=Opportunity を出し、同じ space では uuid で結ばれる', () => {
    const rows = [{ id: U(42), sobject: 'Task', subject: '提案', what_opportunity_id: OPP1, account_id: ACC1 }]
    const { headers, cells, imported } = roundTrip('Task', rows, { lookups: { opportunityNameById: new Map([[OPP1, '商談A']]) } })
    expect(cells[0][headers.indexOf('WhatId')]).toBe(OPP1)
    expect(cells[0][headers.indexOf('What.Type')]).toBe('Opportunity')
    expect(cells[0][headers.indexOf('Account.Name')]).toBe('')
    expect(cells[0][headers.indexOf('Opportunity.Name')]).toBe('商談A')
    expect(imported[0]).toEqual({ id: U(42), subject: '提案', what_opportunity_ref: OPP1 })
  })

  it('Task: 相手がリードなら WhoId にリードの uuid・Who.Type=Lead・Who.Email にリードのメールを出す。uuid は who_lead_ref へ', () => {
    const rows = [{ id: U(43), sobject: 'Task', subject: 'リードに連絡', who_lead_id: LEAD1 }]
    const { headers, cells, imported } = roundTrip('Task', rows, { lookups: { leadEmailById: new Map([[LEAD1, 'lead@example.com']]) } })
    expect(cells[0][headers.indexOf('WhoId')]).toBe(LEAD1)
    expect(cells[0][headers.indexOf('Who.Type')]).toBe('Lead')
    expect(cells[0][headers.indexOf('Who.Email')]).toBe('lead@example.com')
    expect(imported[0]).toEqual({ id: U(43), subject: 'リードに連絡', who_lead_ref: LEAD1 })
  })

  it('Task: 別のプロジェクトへ移す（uuid の列を外す）と、商談は名前、リードはメールで結ぶ', () => {
    const rows = [
      { id: U(42), sobject: 'Task', subject: '提案', what_opportunity_id: OPP1 },
      { id: U(43), sobject: 'Task', subject: 'リードに連絡', who_lead_id: LEAD1 },
      { id: U(44), sobject: 'Task', subject: '責任者に連絡', who_contact_id: CON1 },
    ]
    const text = toCsv('Task', rows, {
      lookups: {
        opportunityNameById: new Map([[OPP1, '商談A']]),
        leadEmailById: new Map([[LEAD1, 'lead@example.com']]),
        contactEmailById: new Map([[CON1, 'con@example.com']]),
      },
    })
    const [headers, ...cells] = parseCsv(text)
    const targets = skipUuidColumns(headers, autoMapHeaders('Task', headers))
    const imported = convertRows('Task', headers, cells, targets)
    expect(imported[0]).toEqual({ subject: '提案', what_opportunity_ref: '商談A' })
    expect(imported[1]).toEqual({ subject: 'リードに連絡', who_lead_ref: 'lead@example.com' })
    expect(imported[2]).toEqual({ subject: '責任者に連絡', who_contact_ref: 'con@example.com' })
  })

  it('参照先の名前が引けなければ、名前の列は空（uuid の列は出る）', () => {
    const { headers, cells, imported } = roundTrip('Contact', [{ id: CON1, last_name: '山田', account_id: ACC1 }])
    expect(cells[0][headers.indexOf('AccountId')]).toBe(ACC1)
    expect(cells[0][headers.indexOf('Account.Name')]).toBe('')
    expect(imported[0].account_ref).toBe(ACC1)
  })
})

describe('sf_id の列（TaskAppSfId）とカスタム項目の SfId__c', () => {
  const SF = '001xx0000000001'

  it('(a) sf_id とカスタムの SfId__c の両方を持つ行: sf_id は TaskAppSfId の列、SfId__c はカスタム列で、どちらも往復で残る', () => {
    const { headers, cells, imported } = roundTrip('Account', [
      { id: ACC1, name: 'A社', sf_id: SF, custom_fields: { SfId__c: 'custom-value', Rank__c: 'A' } },
    ])
    expect(headers.filter((h) => h === 'TaskAppSfId')).toHaveLength(1)
    expect(headers.filter((h) => h === 'SfId__c')).toHaveLength(1)
    expect(cells[0][headers.indexOf('TaskAppSfId')]).toBe(SF)
    expect(cells[0][headers.indexOf('SfId__c')]).toBe('custom-value')
    expect(imported[0]).toEqual({ id: ACC1, name: 'A社', sf_id: SF, custom_fields: { SfId__c: 'custom-value', Rank__c: 'A' } })
  })

  it('(b) カスタムの SfId__c だけの行（sf_id なし）: TaskAppSfId の列は空で、SfId__c はカスタム値のまま戻り、sf_id にならない', () => {
    const { headers, cells, imported } = roundTrip('Account', [{ id: ACC1, name: 'A社', sf_id: null, custom_fields: { SfId__c: 'custom-value' } }])
    expect(cells[0][headers.indexOf('TaskAppSfId')]).toBe('')
    expect(cells[0][headers.indexOf('SfId__c')]).toBe('custom-value')
    expect(imported[0]).toEqual({ id: ACC1, name: 'A社', custom_fields: { SfId__c: 'custom-value' } })
    expect(imported[0]).not.toHaveProperty('sf_id')
  })

  it('(c) Id・Name・SfId__c を持つ外部の CSV: SfId__c はカスタム値で、Id は uuid の id のまま（sf_id にならない）', () => {
    const headers = ['Id', 'Name', 'SfId__c']
    const imported = convertRows('Account', headers, [[ACC1, 'A社', 'external-value']], autoMapHeaders('Account', headers))
    expect(imported[0]).toEqual({ id: ACC1, name: 'A社', custom_fields: { SfId__c: 'external-value' } })
  })

  it('sf_id が uuid の形でも往復で sf_id のまま戻り、id（Id の列）とは別になる（移すときも id にならない）', () => {
    const { imported } = roundTrip('Account', [{ id: ACC1, name: 'A社', sf_id: ACC2 }])
    expect(imported[0]).toEqual({ id: ACC1, name: 'A社', sf_id: ACC2 })
    const [headers, ...cells] = parseCsv(toCsv('Account', [{ id: ACC1, name: 'A社', sf_id: ACC2 }]))
    const moved = convertRows('Account', headers, cells, skipUuidColumns(headers, autoMapHeaders('Account', headers)))
    expect(moved[0]).toEqual({ name: 'A社', sf_id: ACC2 })
  })

  it('別のプロジェクトから移すときも TaskAppSfId は残り（sf_id）、Id だけ外れる。SfId__c はカスタム値のまま', () => {
    const text = toCsv('Account', [{ id: ACC1, name: 'A社', sf_id: SF, custom_fields: { SfId__c: 'custom-value' } }])
    const [headers, ...cells] = parseCsv(text)
    const targets = skipUuidColumns(headers, autoMapHeaders('Account', headers))
    expect(convertRows('Account', headers, cells, targets)[0]).toEqual({
      name: 'A社',
      sf_id: SF,
      custom_fields: { SfId__c: 'custom-value' },
    })
  })
})

describe('カスタム項目の列', () => {
  it('定義のある項目は、行に値が無くても列を出し（定義の並び）、定義の無い __c の鍵は後ろに足す', () => {
    const defs = [def('B__c', 'text', 2), def('A__c', 'text', 1)]
    const [headers, row] = parseCsv(
      toCsv('Account', [{ id: ACC1, name: 'A', custom_fields: { Z__c: 'z', B__c: 'b', note: 'x' } }], { defs })
    )
    expect(headers.slice(-4)).toEqual(['TaskAppSfId', 'A__c', 'B__c', 'Z__c'])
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

describe('取引先は親が子より前', () => {
  const names = (text: string) => {
    const [headers, ...rows] = parseCsv(text)
    return rows.map((r) => r[headers.indexOf('Name')])
  }
  const acc = (n: number, name: string, parent: string | null = null): { id: string; name: string; parent_id: string | null } => ({ id: U(n), name, parent_id: parent })

  it('子が先に並んでいても、親を先に書き出す（ほかの順は元のまま）', () => {
    const rows = [acc(3, '孫', U(2)), acc(2, '子', U(1)), acc(9, '無関係'), acc(1, '親')]
    expect(names(toCsv('Account', rows))).toEqual(['親', '子', '孫', '無関係'])
  })

  it('親が一覧に無い行（別のページ・アーカイブ）は、そのままの位置', () => {
    expect(names(toCsv('Account', [acc(5, 'A', U(99)), acc(6, 'B')]))).toEqual(['A', 'B'])
  })

  it('循環していても止まらず、元の順のまま出す', () => {
    const rows = [acc(1, 'X', U(2)), acc(2, 'Y', U(1)), acc(3, 'Z')]
    expect(names(toCsv('Account', rows))).toEqual(['X', 'Y', 'Z'])
  })

  it('書き出した順に取り込むと、親が先に入る（取り込み側の変換では parent_ref の指す id が前の行にある）', () => {
    const rows = [acc(2, '子', U(1)), acc(1, '親')]
    const { imported } = roundTrip('Account', rows)
    expect(imported.map((r) => r.id)).toEqual([U(1), U(2)])
  })
})

describe('取り込み上限ごとに分けて書き出す', () => {
  const at = new Date(2026, 11, 6, 9, 5)
  const accounts = (n: number) => Array.from({ length: n }, (_, i): { id: string; name: string; parent_id: string | null } => ({ id: U(i + 1), name: `会社${i + 1}`, parent_id: null }))

  it('上限以内なら 1 ファイル（part の印なし）', () => {
    const files = exportCsvFiles('Account', accounts(IMPORT_MAX_ROWS), {}, at)
    expect(files.map((f) => f.fileName)).toEqual(['crm-account-20261206-0905.csv'])
    expect(parseCsv(files[0].text)).toHaveLength(IMPORT_MAX_ROWS + 1)
  })

  it('上限を超えたら、上限ずつ -part1 -part2 … に分け、どのファイルにも見出しが付く', () => {
    const files = exportCsvFiles('Account', accounts(IMPORT_MAX_ROWS * 2 + 5), {}, at)
    expect(files.map((f) => f.fileName)).toEqual([
      'crm-account-20261206-0905-part1.csv',
      'crm-account-20261206-0905-part2.csv',
      'crm-account-20261206-0905-part3.csv',
    ])
    const sizes = files.map((f) => parseCsv(f.text).length - 1)
    expect(sizes).toEqual([IMPORT_MAX_ROWS, IMPORT_MAX_ROWS, 5])
    expect(parseCsv(files[2].text)[0][0]).toBe('Id')
  })

  it('取引先は、親を先に並べ替えてから分ける（親は同じか前のファイルに入る）', () => {
    const total = IMPORT_MAX_ROWS + 2
    const rows = accounts(total)
    // 先頭の行（子）の親が、いちばん最後の行
    rows[0] = { ...rows[0], parent_id: rows[total - 1].id }
    const files = exportCsvFiles('Account', rows, {}, at)
    const firstFileIds = parseCsv(files[0].text).slice(1).map((r) => r[0])
    expect(firstFileIds.indexOf(rows[total - 1].id)).toBeLessThan(firstFileIds.indexOf(rows[0].id))
  })

  it('0 件でも見出しだけの 1 ファイル', () => {
    expect(exportCsvFiles('Lead', [], {}, at)).toHaveLength(1)
  })
})

describe('数値は指数表記にしない', () => {
  it.each([
    [1e-7, '0.0000001'],
    [1.5e-9, '0.0000000015'],
    [-2.5e-7, '-0.00000025'],
    [1e21, '1000000000000000000000'],
    [-1.2345e25, '-12345000000000000000000000'],
    [0.3333333333333333, '0.3333333333333333'],
    [0.1 + 0.2, '0.30000000000000004'],
    [123456, '123456'],
    [0.5, '0.5'],
  ])('%s は %s と出し、取り込むと同じ数に戻る', (value, text) => {
    const defs = [def('Score__c', 'number')]
    const { cells, headers, imported } = roundTrip('Account', [{ id: ACC1, name: 'A', custom_fields: { Score__c: value } }], { defs }, defs)
    expect(cells[0][headers.indexOf('Score__c')]).toBe(text)
    expect(imported[0].custom_fields).toEqual({ Score__c: value })
  })

  it('標準の数値の項目（Amount）も同じ', () => {
    const { cells, headers, imported } = roundTrip('Opportunity', [{ id: OPP1, name: '商談', amount: 1e-7 }])
    expect(cells[0][headers.indexOf('Amount')]).toBe('0.0000001')
    expect(imported[0].amount).toBe(1e-7)
  })
})

describe('CSV インジェクション（見出し・先頭の改行・全角の記号）', () => {
  it.each(['\nx', '＝1+1', '＋81', '－5', '＠SUM'])('%j で始まる文字列にも付ける', (value) => {
    expect(escapeCsvInjection(value)).toBe(`'${value}`)
  })

  it('見出しにも付け、取り込み側の見出しの読み取りで外れる（定義の無い __c の鍵が元に戻る）', () => {
    const key = '=cmd|calc__c'
    const text = toCsv('Account', [{ id: ACC1, name: 'A', custom_fields: { [key]: 'v' } }])
    const [headers, row] = parseCsv(text)
    expect(headers[headers.length - 1]).toBe(`'${key}`)
    const imported = convertRows('Account', headers, [row], autoMapHeaders('Account', headers))
    expect(imported[0].custom_fields).toEqual({ [key]: 'v' })
  })

  it('値の先頭が改行・全角の記号でも、取り込むと元に戻る', () => {
    const rows = [{ id: ACC1, name: '＝全角', description: '\n改行始まり', phone: '＋81' }]
    const { imported } = roundTrip('Account', rows)
    expect(imported[0]).toMatchObject({ name: '＝全角', description: '\n改行始まり', phone: '＋81' })
  })
})
