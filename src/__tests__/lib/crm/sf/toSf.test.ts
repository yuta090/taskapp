import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { autoMapHeaders, convertRow } from '@/lib/crm/sf/fromSf'
import { SF_OBJECT_NAMES, SF_SCHEMAS } from '@/lib/crm/sf/schema'
import { findColumnSpec, sfColumnSpecs, toSfRecord, toSfRecords, toSfValue } from '@/lib/crm/sf/toSf'

const ID = '0b7a2c1e-5d34-4a52-9f0e-3c6a1d8e4b21'
const OTHER = '1c8b3d2f-6e45-4b63-8a1f-4d7b2e9f5c32'
const OWNER = '2d9c4e30-7f56-4c74-9b20-5e8c3fa06d43'

/** CRM の migration を全部つなげる（列名が実在するかを確かめるため） */
function crmMigrationsSql(): string {
  const dir = path.resolve(process.cwd(), 'supabase/migrations')
  return readdirSync(dir)
    .filter((f) => /crm/.test(f) && f.endsWith('.sql') && !f.startsWith('._'))
    .map((f) => readFileSync(path.join(dir, f), 'utf8'))
    .join('\n')
}

describe('toSfRecord', () => {
  it('attributes.type に種類名・Id に uuid・項目は SF の名前で出す', () => {
    const rec = toSfRecord('Account', { id: ID, name: '株式会社テスト', phone: '03-0000-0000', owner_id: OWNER })
    expect(rec).toEqual({
      attributes: { type: 'Account' },
      Id: ID,
      Name: '株式会社テスト',
      Phone: '03-0000-0000',
      OwnerId: OWNER,
    })
  })

  it('参照は *_id の列を読む（ParentId / AccountId）', () => {
    expect(toSfRecord('Account', { id: ID, parent_id: OTHER }).ParentId).toBe(OTHER)
    expect(toSfRecord('Contact', { id: ID, account_id: OTHER }).AccountId).toBe(OTHER)
    expect(toSfRecord('Opportunity', { id: ID, account_id: null }).AccountId).toBeNull()
  })

  it('日付は YYYY-MM-DD・日時は ISO 8601 の UTC にそろえる', () => {
    const opp = toSfRecord('Opportunity', { id: ID, close_date: '2026-10-05' })
    expect(opp.CloseDate).toBe('2026-10-05')

    const acc = toSfRecord('Account', { id: ID, archived_at: '2026-10-05T18:30:00+09:00' })
    expect(acc.ArchivedAt__c).toBe('2026-10-05T09:30:00.000Z')

    const task = toSfRecord('Task', { id: ID, activity_date: '2026-12-31', reminder_at: '2026-12-31T00:00:00+00:00' })
    expect(task.ActivityDate).toBe('2026-12-31')
    expect(task.ReminderDateTime).toBe('2026-12-31T00:00:00.000Z')
  })

  it('日付に時刻が付いていても日付だけにする（日本時間で 1 日ずれない）', () => {
    expect(toSfValue('date', '2026-10-05T00:00:00')).toBe('2026-10-05')
    expect(toSfValue('date', new Date(2026, 9, 5, 0, 30))).toBe('2026-10-05')
  })

  it('読めない日時は、そのまま返す', () => {
    expect(toSfValue('datetime', 'いつか')).toBe('いつか')
  })

  it('数値は number。numeric が文字で来ても number にする', () => {
    expect(toSfRecord('Opportunity', { id: ID, amount: '1500000.50', probability: 80 })).toMatchObject({
      Amount: 1500000.5,
      Probability: 80,
    })
    expect(toSfRecord('Opportunity', { id: ID, amount: null }).Amount).toBeNull()
  })

  it('行に無い列は出さない・null は null で出す', () => {
    const rec = toSfRecord('Contact', { id: ID, last_name: '山田', email: null })
    expect(Object.keys(rec).sort()).toEqual(['Email', 'Id', 'LastName', 'attributes'])
    expect(rec.Email).toBeNull()
  })

  it('読み取り専用の項目も、行にあれば出す', () => {
    const rec = toSfRecord('Opportunity', {
      id: ID,
      is_closed: true,
      is_won: false,
      created_at: '2026-10-01T01:00:00+00:00',
      updated_at: '2026-10-02T02:00:00+00:00',
      created_by: OWNER,
      updated_by: OTHER,
    })
    expect(rec).toMatchObject({
      IsClosed: true,
      IsWon: false,
      CreatedDate: '2026-10-01T01:00:00.000Z',
      CreatedById: OWNER,
      LastModifiedDate: '2026-10-02T02:00:00.000Z',
      LastModifiedById: OTHER,
      SystemModstamp: '2026-10-02T02:00:00.000Z',
    })
  })

  it('Contact / Lead の Name（生成列）・Lead の取引開始・Task の完了を出す', () => {
    expect(toSfRecord('Contact', { id: ID, name: '山田 太郎' }).Name).toBe('山田 太郎')
    expect(
      toSfRecord('Lead', {
        id: ID,
        is_converted: true,
        converted_date: '2026-11-01',
        converted_account_id: OTHER,
        converted_contact_id: null,
        converted_opportunity_id: null,
      })
    ).toMatchObject({
      IsConverted: true,
      ConvertedDate: '2026-11-01',
      ConvertedAccountId: OTHER,
      ConvertedContactId: null,
      ConvertedOpportunityId: null,
    })
    expect(
      toSfRecord('Task', { id: ID, is_closed: true, completed_at: '2026-11-02T03:04:05+00:00', account_id: OTHER })
    ).toMatchObject({ IsClosed: true, CompletedDateTime: '2026-11-02T03:04:05.000Z', AccountId: OTHER })
  })

  it('Task の WhatId は商談 → 取引先・WhoId は責任者 → リードの順に、入っているほう', () => {
    const base = { id: ID, what_account_id: null, what_opportunity_id: null, who_contact_id: null, who_lead_id: null }
    expect(toSfRecord('Task', { ...base, what_account_id: ID }).WhatId).toBe(ID)
    expect(toSfRecord('Task', { ...base, what_opportunity_id: OTHER }).WhatId).toBe(OTHER)
    expect(toSfRecord('Task', { ...base, what_account_id: ID, what_opportunity_id: OTHER }).WhatId).toBe(OTHER)
    expect(toSfRecord('Task', { ...base, who_lead_id: OWNER }).WhoId).toBe(OWNER)
    expect(toSfRecord('Task', { ...base, who_contact_id: OTHER, who_lead_id: OWNER }).WhoId).toBe(OTHER)
    expect(toSfRecord('Task', base).WhatId).toBeNull()
    expect(toSfRecord('Task', base).WhoId).toBeNull()
  })

  it('関連をたどる名前（Parent.Name など）は出さない', () => {
    const rec = toSfRecord('Account', { id: ID, name: 'A', parent_id: OTHER })
    expect(Object.keys(rec).some((k) => k.includes('.'))).toBe(false)
    for (const name of SF_OBJECT_NAMES) {
      expect(sfColumnSpecs(name).some((s) => s.sf.includes('.'))).toBe(false)
    }
  })

  it('sf_id は SfId__c・custom_fields は最上位に足す。標準の項目名・attributes と重なるものは足さない', () => {
    const rec = toSfRecord('Account', {
      id: ID,
      name: '本物',
      sf_id: '0015g00000AbCdE',
      custom_fields: { Region__c: '関東', Name: '偽物', attributes: { type: 'Evil' }, name: '偽物2' },
    })
    expect(rec.SfId__c).toBe('0015g00000AbCdE')
    expect(rec.Region__c).toBe('関東')
    expect(rec.Name).toBe('本物')
    expect(rec.attributes).toEqual({ type: 'Account' })
    expect(Object.keys(rec)).not.toContain('name')
  })

  it('custom_fields が配列・null・文字でも落ちない', () => {
    expect(() => toSfRecord('Account', { id: ID, custom_fields: null })).not.toThrow()
    expect(() => toSfRecord('Account', { id: ID, custom_fields: ['a'] })).not.toThrow()
    expect(Object.keys(toSfRecord('Account', { id: ID, custom_fields: 'x' }))).toEqual(['attributes', 'Id'])
  })

  it('space_id・org_id など、SF に無い列は出さない', () => {
    const rec = toSfRecord('Account', { id: ID, name: 'A', space_id: OTHER, org_id: OWNER, created_by_email: 'x' })
    expect(Object.keys(rec).sort()).toEqual(['Id', 'Name', 'attributes'])
  })

  it('toSfRecords は行ごとに変える', () => {
    const recs = toSfRecords('Account', [{ id: ID, name: 'A' }, { id: OTHER, name: 'B' }])
    expect(recs.map((r) => r.Name)).toEqual(['A', 'B'])
  })
})

describe('sfColumnSpecs（問い合わせで使える項目）', () => {
  it('項目名は種類ごとに重ならない', () => {
    for (const name of SF_OBJECT_NAMES) {
      const names = sfColumnSpecs(name).map((s) => s.sf)
      expect(new Set(names).size).toBe(names.length)
    }
  })

  it('schema.ts の項目（関連をたどる名前を除く）と読み取り専用の項目が入る', () => {
    const names = (n: (typeof SF_OBJECT_NAMES)[number]) => sfColumnSpecs(n).map((s) => s.sf)
    expect(names('Account')).toEqual(expect.arrayContaining(['Id', 'Name', 'ParentId', 'ArchivedAt__c', 'CreatedDate']))
    expect(names('Opportunity')).toEqual(expect.arrayContaining(['StageName', 'CloseDate', 'IsWon']))
    expect(names('Task')).toEqual(expect.arrayContaining(['WhatId', 'WhoId', 'ReminderDateTime', 'CompletedDateTime']))
    expect(names('Lead')).toEqual(expect.arrayContaining(['Company', 'ConvertedDate']))
  })

  it('Id・OwnerId は uuid として扱う（ref）', () => {
    for (const name of SF_OBJECT_NAMES) {
      expect(findColumnSpec(name, 'Id')?.type).toBe('ref')
      expect(findColumnSpec(name, 'OwnerId')?.type).toBe('ref')
    }
  })

  it('読み取り専用かどうかを持つ', () => {
    expect(findColumnSpec('Account', 'Name')?.readOnly).toBe(false)
    expect(findColumnSpec('Account', 'CreatedDate')?.readOnly).toBe(true)
    expect(findColumnSpec('Contact', 'Name')?.readOnly).toBe(true)
  })

  it('SF の項目名は大文字小文字を区別する・無い名前は undefined', () => {
    expect(findColumnSpec('Account', 'Name')).toBeDefined()
    expect(findColumnSpec('Account', 'name')).toBeUndefined()
    expect(findColumnSpec('Account', 'Parent.Name')).toBeUndefined()
    expect(findColumnSpec('Account', 'Nope')).toBeUndefined()
  })

  it('読む列は、CRM の migration に実在する名前', () => {
    const sql = crmMigrationsSql()
    for (const name of SF_OBJECT_NAMES) {
      for (const spec of sfColumnSpecs(name)) {
        for (const col of spec.columns) {
          expect(new RegExp(`\\b${col}\\b`).test(sql), `${name}.${spec.sf} → ${col}`).toBe(true)
        }
      }
    }
  })
})

describe('往復（行 → SF の形 → CSV のセル → 取り込みの行）で値が変わらない', () => {
  /** SF のレコードを CSV の 1 行（文字）にする。null は空のセル */
  function toCsv(rec: Record<string, unknown>) {
    const headers = Object.keys(rec).filter((k) => k !== 'attributes')
    const cells = headers.map((h) => (rec[h] === null ? '' : String(rec[h])))
    return { headers, cells }
  }

  /** 取り込みの行（schema.ts の column）に、元の行の値を並べたもの */
  const roundTrip = (sobject: (typeof SF_OBJECT_NAMES)[number], row: Record<string, unknown>) => {
    const { headers, cells } = toCsv(toSfRecord(sobject, row))
    return convertRow(sobject, headers, cells, autoMapHeaders(sobject, headers))
  }

  it('取引先', () => {
    const row = {
      id: ID,
      name: '株式会社テスト',
      name_kana: 'カブシキガイシャテスト',
      phone: '03-1234-5678',
      type: '顧客',
      annual_revenue: 120000000,
      number_of_employees: 45,
      parent_id: OTHER,
      billing_city: '渋谷区',
      description: '説明\n2行目',
      archived_at: '2026-10-05T09:30:00+00:00',
      owner_id: OWNER,
    }
    expect(roundTrip('Account', row)).toEqual({
      id: ID,
      name: '株式会社テスト',
      name_kana: 'カブシキガイシャテスト',
      phone: '03-1234-5678',
      type: '顧客',
      annual_revenue: 120000000,
      number_of_employees: 45,
      parent_ref: OTHER,
      billing_city: '渋谷区',
      description: '説明\n2行目',
      archived_at: '2026-10-05T09:30:00+00:00',
      owner_id: OWNER,
    })
  })

  it('商談（日付・金額・確度）', () => {
    const row = {
      id: ID,
      account_id: OTHER,
      name: '新規導入',
      stage_name: '提案',
      amount: 1500000,
      close_date: '2026-12-31',
      probability: 60,
      forecast_category: 'Pipeline',
      next_step: '見積もり提出',
    }
    expect(roundTrip('Opportunity', row)).toEqual({
      id: ID,
      account_ref: OTHER,
      name: '新規導入',
      stage_name: '提案',
      amount: 1500000,
      close_date: '2026-12-31',
      probability: 60,
      forecast_category: 'Pipeline',
      next_step: '見積もり提出',
    })
  })

  it('責任者・リード', () => {
    expect(roundTrip('Contact', { id: ID, last_name: '山田', first_name: '太郎', email: 'y@example.com', account_id: OTHER })).toEqual({
      id: ID,
      last_name: '山田',
      first_name: '太郎',
      email: 'y@example.com',
      account_ref: OTHER,
    })
    expect(roundTrip('Lead', { id: ID, last_name: '佐藤', company: '佐藤商事', status: '未対応', annual_revenue: 5000 })).toEqual({
      id: ID,
      last_name: '佐藤',
      company: '佐藤商事',
      status: '未対応',
      annual_revenue: 5000,
    })
  })

  it('ToDo（日付・日時・真偽・WhatId の向き）', () => {
    const row = {
      id: ID,
      subject: '電話する',
      activity_date: '2026-10-05',
      status: '未着手',
      priority: '高',
      is_reminder_set: true,
      reminder_at: '2026-10-05T00:00:00+00:00',
      what_opportunity_id: OTHER,
      what_account_id: null,
      who_contact_id: null,
      who_lead_id: OWNER,
    }
    expect(roundTrip('Task', row)).toEqual({
      id: ID,
      subject: '電話する',
      activity_date: '2026-10-05',
      status: '未着手',
      priority: '高',
      is_reminder_set: true,
      reminder_at: '2026-10-05T00:00:00+00:00',
      // uuid は先頭が 006 / 00Q でない限り、取り込み側では取引先・責任者として送る（schema.ts の決めごと）
      what_account_ref: OTHER,
      who_contact_ref: OWNER,
    })
  })

  it('custom_fields（__c）は、取り込みの custom_fields に戻る', () => {
    const row = { id: ID, name: 'A', custom_fields: { Region__c: '関東', Rank__c: 'S' } }
    expect(roundTrip('Account', row)).toEqual({ id: ID, name: 'A', custom_fields: { Region__c: '関東', Rank__c: 'S' } })
  })

  it('どの種類でも、出した項目は schema.ts の項目名か読み取り専用の項目か custom', () => {
    for (const name of SF_OBJECT_NAMES) {
      const known = new Set([
        ...SF_SCHEMAS[name].fields.map((f) => f.sf),
        ...SF_SCHEMAS[name].readOnly.map((r) => r.sf),
      ])
      for (const spec of sfColumnSpecs(name)) expect(known.has(spec.sf), `${name}.${spec.sf}`).toBe(true)
    }
  })
})
