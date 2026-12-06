import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  EVENT_SCHEMA,
  OPPORTUNITY_CONTACT_ROLE_SCHEMA,
  SF_OBJECT_NAMES,
  SF_SCHEMAS,
  findFieldBySfName,
  findFieldByLabel,
  findReadOnlyByName,
  isSfObjectName,
  type SfObjectName,
} from '@/lib/crm/sf/schema'

/** migration の rpc_crm_import から、種類ごとの書ける列と参照の鍵を読む（画面と DB の食い違いを止める） */
function readRpcAllowList(): Record<string, { table: string; cols: string[]; refs: string[] }> {
  const sql = readFileSync(
    path.resolve(process.cwd(), 'supabase/migrations/20261206102008_crm_import.sql'),
    'utf8'
  )
  const out: Record<string, { table: string; cols: string[]; refs: string[] }> = {}
  const re =
    /when '(\w+)' then\s+v_table := '(\w+)';\s+v_cols := array\[([\s\S]*?)\];\s+v_refs := array\[([\s\S]*?)\]/g
  const names = (s: string) => Array.from(s.matchAll(/'(\w+)'/g)).map((m) => m[1])
  for (const m of sql.matchAll(re)) out[m[1]] = { table: m[2], cols: names(m[3]), refs: names(m[4]) }
  return out
}

describe('SF_SCHEMAS', () => {
  it('取引先・責任者・商談・リード・ToDo の 5 種類', () => {
    expect([...SF_OBJECT_NAMES]).toEqual(['Account', 'Contact', 'Opportunity', 'Lead', 'Task'])
    expect(isSfObjectName('Account')).toBe(true)
    expect(isSfObjectName('Event')).toBe(false)
    expect(isSfObjectName(null)).toBe(false)
  })

  it('表名は DB の取り込みと同じ', () => {
    const rpc = readRpcAllowList()
    expect(Object.keys(rpc).sort()).toEqual([...SF_OBJECT_NAMES].sort())
    for (const name of SF_OBJECT_NAMES) expect(SF_SCHEMAS[name].table).toBe(rpc[name].table)
  })

  it.each(SF_OBJECT_NAMES.map((n) => [n]))('%s: 項目の列が、DB の許可リスト（書ける列・参照の鍵・id・sf_id）に入っている', (name: SfObjectName) => {
    const rpc = readRpcAllowList()[name]
    // WhatId / WhoId は種類（What.Type / Who.Type）か先頭の文字で参照の鍵を分けてから送る（fromSf.ts）。画面側だけの仮の列
    const virtual = new Set(['what_ref', 'who_ref', 'what_type', 'who_type'])
    const allowed = new Set([...rpc.cols, ...rpc.refs, 'id', 'sf_id'])
    for (const f of SF_SCHEMAS[name].fields) {
      if (virtual.has(f.column)) continue
      expect(allowed.has(f.column), `${name}.${f.sf} → ${f.column}`).toBe(true)
    }
  })

  it('DB が受ける列は、どれも画面から入れられる（OwnerId の列を含む）', () => {
    const rpc = readRpcAllowList()
    for (const name of SF_OBJECT_NAMES) {
      const columns = new Set(SF_SCHEMAS[name].fields.map((f) => f.column))
      for (const col of rpc[name].cols) {
        // Task の who_/what_ の id 列は *_ref から作る。archived_at 等は独自列として持つ
        if (name === 'Task' && /^(who|what)_.*_id$/.test(col)) continue
        if (col === 'parent_id' || col === 'account_id') continue
        expect(columns.has(col), `${name}: ${col}`).toBe(true)
      }
    }
  })

  it('SF 名は種類の中で重ならず、日本語ラベルも重ならない（自動判定が迷わない）', () => {
    for (const name of SF_OBJECT_NAMES) {
      const schema = SF_SCHEMAS[name]
      const sfNames = [...schema.fields.map((f) => f.sf), ...schema.readOnly.map((f) => f.sf)].map((s) => s.toLowerCase())
      expect(new Set(sfNames).size, `${name} の SF 名`).toBe(sfNames.length)
      const labels = [...schema.fields.map((f) => f.label), ...schema.readOnly.map((f) => f.label)]
      expect(new Set(labels).size, `${name} のラベル`).toBe(labels.length)
    }
  })

  it('TaskApp 独自の列は SF 形式（__c）で持つ', () => {
    expect(findFieldBySfName('Account', 'NameKana__c')?.column).toBe('name_kana')
    expect(findFieldBySfName('Account', 'CorporateNumber__c')?.column).toBe('corporate_number')
    expect(findFieldBySfName('Account', 'ArchivedAt__c')).toMatchObject({ column: 'archived_at', type: 'datetime' })
    expect(findFieldBySfName('Contact', 'LastNameKana__c')?.column).toBe('last_name_kana')
    expect(findFieldBySfName('Contact', 'FirstNameKana__c')?.column).toBe('first_name_kana')
    expect(findFieldBySfName('Lead', 'CompanyKana__c')?.column).toBe('company_kana')
  })

  it('既存の画面の表示名に合わせたラベル', () => {
    expect(findFieldBySfName('Account', 'Name')?.label).toBe('取引先名')
    expect(findFieldBySfName('Account', 'NameKana__c')?.label).toBe('フリガナ')
    expect(findFieldBySfName('Account', 'BillingPostalCode')?.label).toBe('郵便番号')
    expect(findFieldBySfName('Account', 'BillingStreet')?.label).toBe('番地・建物')
    expect(findFieldBySfName('Account', 'Website')?.label).toBe('Web サイト')
    expect(findFieldBySfName('Contact', 'LastName')?.label).toBe('姓')
    expect(findFieldBySfName('Contact', 'LastNameKana__c')?.label).toBe('姓（フリガナ）')
    expect(findFieldBySfName('Contact', 'MobilePhone')?.label).toBe('携帯')
    expect(findFieldBySfName('Lead', 'Company')?.label).toBe('会社名')
    expect(findFieldBySfName('Lead', 'Rating')?.label).toBe('評価')
    expect(findFieldBySfName('Opportunity', 'Name')?.label).toBe('商談名')
    expect(findFieldBySfName('Opportunity', 'CloseDate')?.label).toBe('完了予定日')
    expect(findFieldBySfName('Opportunity', 'NextStep')?.label).toBe('次のステップ')
    expect(findFieldBySfName('Task', 'Subject')?.label).toBe('件名')
    expect(findFieldBySfName('Task', 'ActivityDate')?.label).toBe('期日')
    expect(findFieldBySfName('Task', 'Priority')?.label).toBe('優先度')
  })

  it('型: 日付・数値・真偽・参照', () => {
    expect(findFieldBySfName('Opportunity', 'CloseDate')?.type).toBe('date')
    expect(findFieldBySfName('Opportunity', 'Amount')?.type).toBe('number')
    expect(findFieldBySfName('Opportunity', 'Probability')?.type).toBe('number')
    expect(findFieldBySfName('Account', 'AnnualRevenue')?.type).toBe('number')
    expect(findFieldBySfName('Task', 'IsReminderSet')?.type).toBe('boolean')
    expect(findFieldBySfName('Task', 'ReminderDateTime')?.type).toBe('datetime')
    expect(findFieldBySfName('Account', 'ParentId')?.type).toBe('ref')
    expect(findFieldBySfName('Task', 'WhatId')?.type).toBe('ref')
  })

  it('参照の鍵: DB の *_ref に合わせる', () => {
    expect(findFieldBySfName('Account', 'ParentId')?.column).toBe('parent_ref')
    expect(findFieldBySfName('Account', 'Parent.Name')?.column).toBe('parent_ref')
    expect(findFieldBySfName('Contact', 'AccountId')?.column).toBe('account_ref')
    expect(findFieldBySfName('Contact', 'Account.Name')?.column).toBe('account_ref')
    expect(findFieldBySfName('Opportunity', 'AccountId')?.column).toBe('account_ref')
    expect(findFieldBySfName('Opportunity', 'Account.Name')?.column).toBe('account_ref')
    expect(findFieldBySfName('Task', 'Account.Name')?.column).toBe('what_account_ref')
    expect(findFieldBySfName('Task', 'Opportunity.Name')?.column).toBe('what_opportunity_ref')
    expect(findFieldBySfName('Task', 'Who.Email')?.column).toBe('who_contact_ref')
    expect(findFieldBySfName('Task', 'Contact.Email')?.column).toBe('who_contact_ref')
  })

  it('読み取り専用の項目は、取り込まない一覧として持つ（項目の一覧には入れない）', () => {
    expect(findReadOnlyByName('Opportunity', 'IsClosed')).toBeTruthy()
    expect(findReadOnlyByName('Opportunity', 'IsWon')).toBeTruthy()
    expect(findReadOnlyByName('Lead', 'IsConverted')).toBeTruthy()
    expect(findReadOnlyByName('Lead', 'ConvertedAccountId')).toBeTruthy()
    expect(findReadOnlyByName('Lead', 'ConvertedDate')).toBeTruthy()
    expect(findReadOnlyByName('Task', 'IsClosed')).toBeTruthy()
    expect(findReadOnlyByName('Task', 'CompletedDateTime')).toBeTruthy()
    expect(findReadOnlyByName('Contact', 'Name')).toBeTruthy()
    for (const name of SF_OBJECT_NAMES) {
      expect(findReadOnlyByName(name, 'CreatedDate')).toBeTruthy()
      expect(findReadOnlyByName(name, 'LastModifiedDate')).toBeTruthy()
      for (const ro of SF_SCHEMAS[name].readOnly) expect(findFieldBySfName(name, ro.sf)).toBeUndefined()
    }
  })

  it('SF 名・ラベルの検索は大文字小文字と前後の空白を無視する', () => {
    expect(findFieldBySfName('Account', ' name ')?.sf).toBe('Name')
    expect(findFieldBySfName('Account', 'NAMEKANA__C')?.sf).toBe('NameKana__c')
    expect(findFieldByLabel('Account', '取引先名')?.sf).toBe('Name')
    expect(findFieldByLabel('Account', ' 取引先名 ')?.sf).toBe('Name')
    expect(findFieldBySfName('Account', 'Nope')).toBeUndefined()
  })

  it('照合の方法: 種類ごとに 1 つ。既定は取引先=名前・責任者/リード=メール・商談=名前+取引先・ToDo=件名+期日+関連先', () => {
    expect(SF_SCHEMAS.Account.match).toMatchObject({ value: 'name', label: '名前', requires: ['Name'] })
    expect(SF_SCHEMAS.Contact.match).toMatchObject({ value: 'email', requires: ['Email'] })
    expect(SF_SCHEMAS.Lead.match).toMatchObject({ value: 'email', requires: ['Email'] })
    expect(SF_SCHEMAS.Opportunity.match).toMatchObject({ value: 'name_account', label: '名前＋取引先', requires: ['Name'] })
    expect(SF_SCHEMAS.Task.match).toMatchObject({ value: 'subject_date', label: '件名＋期日＋関連先', requires: ['Subject'] })
  })

  it('照合の要る項目は、どれも項目の一覧にある', () => {
    for (const name of SF_OBJECT_NAMES) {
      for (const sf of SF_SCHEMAS[name].match.requires) expect(findFieldBySfName(name, sf), `${name}.${sf}`).toBeTruthy()
    }
  })

  it('表示名: 一覧へ戻るリンクと画面の見出しに使う', () => {
    expect(SF_SCHEMAS.Account.label).toBe('取引先')
    expect(SF_SCHEMAS.Contact.label).toBe('責任者')
    expect(SF_SCHEMAS.Opportunity.label).toBe('商談')
    expect(SF_SCHEMAS.Lead.label).toBe('リード')
    expect(SF_SCHEMAS.Task.label).toBe('ToDo')
  })
})

describe('EVENT_SCHEMA（行動。取り込みには含めない）', () => {
  it('開始・終了・終日・場所が crm_activities の列に対応する', () => {
    expect(EVENT_SCHEMA.sobject).toBe('Event')
    expect(EVENT_SCHEMA.table).toBe('crm_activities')
    const map = Object.fromEntries(EVENT_SCHEMA.fields.map((x) => [x.sf, [x.column, x.type]]))
    expect(map.StartDateTime).toEqual(['start_at', 'datetime'])
    expect(map.EndDateTime).toEqual(['end_at', 'datetime'])
    expect(map.IsAllDayEvent).toEqual(['is_all_day', 'boolean'])
    expect(map.Location).toEqual(['location', 'text'])
  })

  it('取り込みの種類（SF_OBJECT_NAMES・SF_SCHEMAS）には入っていない', () => {
    expect(isSfObjectName('Event')).toBe(false)
    expect(Object.keys(SF_SCHEMAS)).not.toContain('Event')
  })

  it('SF 名・ラベルは重ならない', () => {
    const names = [...EVENT_SCHEMA.fields.map((x) => x.sf), ...EVENT_SCHEMA.readOnly.map((x) => x.sf)].map((x) => x.toLowerCase())
    expect(new Set(names).size).toBe(names.length)
    const labels = [...EVENT_SCHEMA.fields.map((x) => x.label), ...EVENT_SCHEMA.readOnly.map((x) => x.label)]
    expect(new Set(labels).size).toBe(labels.length)
  })
})

describe('OPPORTUNITY_CONTACT_ROLE_SCHEMA（商談の責任者。取り込みには含めない）', () => {
  it('SF の OpportunityId / ContactId / Role / IsPrimary が表の列に対応する', () => {
    const s = OPPORTUNITY_CONTACT_ROLE_SCHEMA
    expect(s.sobject).toBe('OpportunityContactRole')
    expect(s.table).toBe('crm_opportunity_contact_roles')
    expect(s.fields.filter((f) => f.sf !== 'Id').map((f) => [f.sf, f.column, f.type])).toEqual([
      ['OpportunityId', 'opportunity_id', 'ref'],
      ['ContactId', 'contact_id', 'ref'],
      ['Role', 'role', 'text'],
      ['IsPrimary', 'is_primary', 'boolean'],
    ])
  })

  it('取り込みの種類（SF_OBJECT_NAMES・SF_SCHEMAS）には入っていない', () => {
    expect(isSfObjectName('OpportunityContactRole')).toBe(false)
    expect(Object.keys(SF_SCHEMAS)).not.toContain('OpportunityContactRole')
  })

  it('列は migration の表に実在する', () => {
    const dir = path.resolve(process.cwd(), 'supabase/migrations')
    const file = readdirSync(dir).find((n) => n.endsWith('_crm_opportunity_contact_roles.sql') && !n.startsWith('._'))
    expect(file).toBeDefined()
    const sql = readFileSync(path.join(dir, file as string), 'utf8')
    const body = sql.replace(/--[^\n]*/g, '')
    for (const f of OPPORTUNITY_CONTACT_ROLE_SCHEMA.fields) {
      expect(new RegExp(`\\b${f.column}\\b`).test(body), f.column).toBe(true)
    }
  })

  it('SF 名・ラベルは重ならない', () => {
    const s = OPPORTUNITY_CONTACT_ROLE_SCHEMA
    const names = [...s.fields.map((f) => f.sf), ...s.readOnly.map((f) => f.sf)].map((x) => x.toLowerCase())
    expect(new Set(names).size).toBe(names.length)
    const labels = [...s.fields.map((f) => f.label), ...s.readOnly.map((f) => f.label)]
    expect(new Set(labels).size).toBe(labels.length)
  })
})
